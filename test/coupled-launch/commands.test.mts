import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
// The go-v2 commands end to end: the terminal controller, the local account and journal, the driver and the
// synthetic native executables, against the pinned launch server.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type { CliContext } from '../../src/context.ts';
import { EXIT } from '../../src/exit-codes.ts';
import { TransportError } from '../../src/http.ts';
import { LaunchAccounts, launchAccountFile } from '../../src/launch/accounts.ts';
import { resultsFolderWorkflow } from '../../src/launch/results.ts';
import { routeCheckFile } from '../../src/launch/route-check.ts';
import {
  LAUNCH_CONTRIBUTION_VERSION,
  launchCommand,
  type LaunchCommand,
  type LaunchOptions,
  type LaunchPrompts,
} from '../../src/launch/commands.ts';
import { LaunchJournal, launchJournalRoot } from '../../src/launch/journal.ts';
import { noveltyIndexFile, type NoveltyIndexEntry } from '../../src/launch/novelty-index.ts';
import type { LaunchTask } from '../../src/launch/session.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';
import { PromptCancelled } from '../../src/ui/local.ts';
import {
  loginResponseSchema,
  researchContractRevision,
  weeklyUsagePlans,
  weeklyUsageText,
} from '@coldharvest/contracts/go-v2';
import type { SetupPrompts } from '../../src/workflow/setup.ts';
import {
  addDiscipline,
  addInventory,
  inventoryPartId,
  inventoryTitle,
  withLaunchCoupled,
  type LaunchFixture,
} from '../helpers/launch-coupled.mts';
import {
  packagedScenario,
  providerNatives,
  rankedScout,
  roleScenario,
  writeUsageReport,
} from '../helpers/launch-native.mts';

// #92 B2: an attempt with a result ends on a card titled by its outcome; one without, by how it ended.
const ended =
  /(?:Attempt complete\.|(?:Solved|Refuted) as stated · |Partial progress — |Claimed (?:solved|refuted) as stated, not confirmed — |\b(?:Not solved|Inconclusive)\n)/;
const later: LaunchPrompts = {
  targetText: async () => null,
  confirmTarget: async () => null,
  continueSearch: async () => null,
  restartOrWithdraw: async () => null,
  routeCheck: async () => null,
  closeAttempt: async () => null,
};
/**
 * A command that died of a fault the client does not know (here: the synthetic network faults). It is shown
 * as one line, never as a stack trace, and exits with the internal-error status.
 */
async function died(run: Promise<{ code: number; output: string }>, cause: RegExp) {
  const result = await run;
  assert.equal(result.code, EXIT.internal, result.output);
  assert.match(result.output, /ColdHarvest failed unexpectedly\./);
  // The cause is named, as one line of text.
  assert.match(result.output, cause);
  assert.doesNotMatch(result.output, /\n\s+at /);
  return result;
}
/** The service's own refusal of one request, as it arrives on the wire. */
const refusal = (status: number, code: string, message = 'Synthetic.', retryAfterSeconds: number | null = null) => ({
  status,
  mediaType: 'application/json',
  requestIdHeader: null,
  body: new TextEncoder().encode(
    JSON.stringify({
      protocol: 'go-v2',
      error: { code, message, retryAfterSeconds, currentRevision: null },
      requestId: '00000000-0000-4000-8000-0000000000aa',
    })
  ),
});
const setupAnswers: SetupPrompts = {
  notice: async () => {},
  consent: async () => true,
  mode: async () => 'subscription',
  defaultProvider: async () => 'openai',
  key: async () => null,
  acknowledgeByok: async () => true,
  solverSeed: async () => false,
};
/** One client: its own state directory, account file and synthetic executables under `home`. */
async function client(f: LaunchFixture, home = f.scratch, sharedNative?: Awaited<ReturnType<typeof providerNatives>>) {
  await fs.mkdir(home, { recursive: true });
  const native = sharedNative ?? (await providerNatives(home));
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    NO_COLOR: '1',
  };
  let output = '';
  const place: { cwd: string | null } = { cwd: home };
  const context = (): CliContext => ({
    invocationCwd: place.cwd,
    commandName: 'ch',
    version: '0.0.0-coupled-fixture',
    profile: LOCAL_DEVELOPMENT,
    env,
    stdout: { write: (text: string) => void (output += text) },
    stderr: { write: (text: string) => void (output += text) },
  });
  const accounts = new LaunchAccounts(path.join(home, 'config', 'launch-accounts.json'));
  /** `terminal: false` runs the command as outside an interactive terminal: no setup answers at all. */
  const run = async (command: LaunchCommand, change: Partial<LaunchOptions> = {}, { terminal = true } = {}) => {
    output = '';
    const code = await launchCommand(command, context(), {
      platform: 'linux',
      httpClient: f.http,
      accounts,
      signal: f.signal,
      executor: (task, root) => native.executor(task, root),
      native: (root) => native.native(root),
      prompts: later,
      // A fixture reader answers the same when asked again.
      lookupRetryMs: null,
      ...(terminal ? { setupPrompts: setupAnswers } : {}),
      ...change,
    });
    return { code, output };
  };
  /** The active account's journal, every attempt whole (one compacted is read back from its archive). */
  const journal = async () => {
    const j = new LaunchJournal(launchJournalRoot(env));
    const id = (await accounts.active())!.accountId;
    const stored = await j.load(id);
    return { ...stored, invocations: await Promise.all(stored.invocations.map((entry) => j.restore(id, entry))) };
  };
  /** The invocation `resume` continues: the newest one whose start the service did not refuse. */
  const latest = async () => (await journal()).invocations.findLast((entry) => !entry.startRejected)!;
  const newest = async () => (await journal()).invocations.at(-1)!;
  const indexRows = async (): Promise<NoveltyIndexEntry[]> =>
    (await fs.readFile(noveltyIndexFile(env), 'utf8'))
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return {
    indexRows,
    run,
    native,
    accounts,
    journal,
    latest,
    newest,
    place,
    env,
    accountFile: path.join(home, 'config', 'launch-accounts.json'),
  };
}

test('E2 (go-v2.31): a participant without the admin role is pointed at go in one plain line by target', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    const row = (await f.collection('participants').findOne({ handleKey: { $exists: true } }))!;
    await f.collection('participants').updateOne({ _id: row._id }, { $set: { roles: ['participant'] } });
    const audit = await c.native.audits();
    const result = await c.run(
      { kind: 'target' },
      { prompts: { ...later, targetText: async () => 'Synthetic target text.' } }
    );
    assert.equal(result.code, EXIT.setup, result.output);
    assert.match(
      result.output,
      /\nThis command isn't available yet\. Use ch go \(or ch go --choose to pick a candidate\)\.\n/
    );
    assert.doesNotMatch(result.output, /FORBIDDEN|Research request failed/);
    assert.deepEqual(await c.native.audits(), audit);
  });
});

test('HW-C (go-v2.39): a participant’s run reads its preview first; a repeat is warned about, a 5-star target is not started unasked outside a terminal', {
  timeout: 300000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    await c.run({ kind: 'setup' });
    const row = (await f.collection('participants').findOne({ handleKey: { $exists: true } }))!;
    await f.collection('participants').updateOne({ _id: row._id }, { $set: { roles: ['participant'] } });
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const targetId = (await c.latest()).workflow!.selection!.targetId;
    const paths = (from: number) =>
      f.exchanges
        .slice(from)
        .map((exchange) => exchange.path)
        .filter((at) => /\/run-preview$|\/selected-runs$/.test(at));
    // The same configuration of current models already tried it: the service's warning is printed, once, before the
    // start; outside an interactive terminal a repeat is only warned about, and the run goes on.
    f.advance(1000);
    let from = f.exchanges.length;
    const repeat = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(repeat.code, EXIT.ok, repeat.output);
    assert.deepEqual(
      paths(from).map((at) => at.replace(/^.*\/(run-preview|selected-runs)$/, '$1')),
      ['run-preview', 'selected-runs']
    );
    assert.match(
      repeat.output,
      /This configuration \(.+\) has tried this statement once:\n- \d{4}-\d\d-\d\d, run \d+: /
    );
    assert.match(repeat.output, /These are warnings: they do not block the run\./);
    assert.doesNotMatch(repeat.output, /isn't available yet|Tried before on this exact statement|Run anyway\?/);
    assert.match(repeat.output, ended);
    // Rated 5 stars: outside an interactive terminal it is not started, and nothing is allocated.
    const version = (await f.collection('targets').findOne({ _id: targetId })).currentVersionId;
    await f.collection('ratings').updateMany({ targetVersionId: version, phase: 'selection' }, { $set: { stars: 5 } });
    const invocations = (await c.newest()).invocationId;
    from = f.exchanges.length;
    const rated = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(rated.code, EXIT.ok, rated.output);
    assert.match(rated.output, /A scout rated it 5 of 5 stars: likely beyond what current models solve\./);
    assert(
      rated.output.includes(`Nothing was started. Run ch run ${targetId} --yes to start it anyway.`),
      rated.output
    );
    assert.deepEqual(
      paths(from).map((at) => at.replace(/^.*\//, '')),
      ['run-preview']
    );
    assert.equal((await c.newest()).invocationId, invocations);
    // A proof on record (its results become a proof the critic supported for the exact target, as H08's case makes
    // one): the start would be refused, so the preview says so, asks nothing and starts nothing.
    await f.collection('results').updateMany({ targetId }, { $set: { outcome: 'standard_met' } });
    from = f.exchanges.length;
    const proved = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(proved.code, EXIT.ok, proved.output);
    // RC1 (go-v2.50): a proof on record is a warning like the others; outside a terminal it starts nothing without
    // --yes, and says so.
    assert.match(proved.output, /A result solved as stated is already on record for this target\.\n/);
    assert.match(proved.output, /These are warnings: they do not block the run\./);
    assert(
      proved.output.includes(`Nothing was started. Run ch run ${targetId} --yes to start it anyway.`),
      proved.output
    );
    assert.deepEqual(
      paths(from).map((at) => at.replace(/^.*\//, '')),
      ['run-preview']
    );
    assert.equal((await c.newest()).invocationId, invocations);
    // With --yes the warnings are printed and the run starts and ends as any other.
    f.advance(1000);
    from = f.exchanges.length;
    const anyway = await c.run({ kind: 'run', target: targetId, fresh: false, yes: true });
    assert.equal(anyway.code, EXIT.ok, anyway.output);
    assert.match(anyway.output, /A result solved as stated is already on record for this target\.\n/);
    assert.deepEqual(
      paths(from).map((at) => at.replace(/^.*\//, '')),
      ['run-preview', 'selected-runs']
    );
    assert.match(anyway.output, ended);
  });
});

test('RC1 (go-v2.50): ch run CH-N starts a numbered catalog problem never put on a scout menu; an unknown number says so', {
  timeout: 300000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    await c.run({ kind: 'setup' });
    // A seed part numbered in the catalog with no target yet, as the server's catalog numbering leaves one: nothing
    // has put it on a scout menu.
    const part = (await f.collection('inventory').findOne({}))!;
    assert.equal(await f.collection('targets').countDocuments(), 0);
    const unpromoted = 900;
    const now = new Date();
    await f.collection('catalog_numbers').insertOne({
      _id: randomUUID(),
      schemaVersion: 1,
      createdAt: now,
      number: unpromoted,
      partId: part._id,
      targetId: null,
      block: 'open',
      planSha256: 'a'.repeat(64),
      updatedAt: now,
    });
    // The catalog is numbered: the mark the server's numbering writes once it has assigned every entry a number.
    await f.collection('counters').insertOne({ _id: 'catalog_numbering', value: unpromoted } as never);
    const numbers = [unpromoted];
    const promoted: number[] = [];
    const direct = await c.run({ kind: 'run', target: unpromoted, fresh: false });
    assert.equal(direct.code, EXIT.ok, direct.output);
    assert.doesNotMatch(direct.output, /No catalog problem/);
    assert.match(direct.output, ended);
    const target = await f.collection('targets').findOne({ targetNo: unpromoted });
    assert.ok(target, direct.output);
    assert.equal((await c.latest()).workflow!.selection!.targetId, target._id);
    // A number nothing in the catalog holds.
    const missing = Math.max(...numbers, ...promoted) + 1000;
    const unknown = await c.run({ kind: 'run', target: missing, fresh: false });
    assert.equal(unknown.code, EXIT.usage, unknown.output);
    assert.match(
      unknown.output,
      new RegExp(`\\nCH-${missing} is not a catalog problem that can be run\\. Nothing was started\\.\\n`)
    );
  });
});

test('go-v2.56 (#148): a partial run of mathematics or another discipline recommends one next step, continuing it', {
  timeout: 300000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    await c.run({ kind: 'setup' });
    await addDiscipline(f, 'physics', 'Physics');
    await addInventory(f, [31], 'Physics');
    // Two seed parts numbered in the catalog, one Mathematics (the fixture's) and one Physics, each run directly.
    const math = (await f.collection('inventory').findOne({ 'content.fields.keys': 'mathematics' }))!;
    const physics = (await f.collection('inventory').findOne({ 'content.fields.keys': 'physics' }))!;
    const now = new Date();
    await f.collection('catalog_numbers').insertMany(
      [
        [910, math._id],
        [911, physics._id],
      ].map(([number, partId]) => ({
        _id: randomUUID(),
        schemaVersion: 1,
        createdAt: now,
        number,
        partId,
        targetId: null,
        block: 'open',
        planSha256: 'a'.repeat(64),
        updatedAt: now,
      }))
    );
    await f.collection('counters').insertOne({ _id: 'catalog_numbering', value: 911 } as never);
    const next = (output: string) => /\nNext: ([^\n]*)\n/.exec(output)?.[1];
    const lean = await c.run({ kind: 'run', target: 910, fresh: false });
    assert.equal(lean.code, EXIT.ok, lean.output);
    // 0.1.9 (the owner's c-cli-ux): one recommendation; a partial result's is to continue it (go-output.ts runAction).
    assert.equal(next(lean.output), 'ch run CH-910');
    const other = await c.run({ kind: 'run', target: 911, fresh: false });
    assert.equal(other.code, EXIT.ok, other.output);
    assert.equal(next(other.output), 'ch run CH-911');
    // The run index does not keep the hint, so a go-v2.55 client sharing it can still read every row.
    const rows = await c.indexRows();
    assert.deepEqual(rows.map((row) => row.problem.target).sort(), ['CH-910', 'CH-911']);
    for (const row of rows) assert.equal(Object.hasOwn(row, 'leanDiscipline'), false);
  });
});

test('go-v2.46: a hinted run sends its hint, asks no repeat question, gives the hint to every solve and critique and says so on its end card', {
  timeout: 300000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    await c.run({ kind: 'setup' });
    const row = (await f.collection('participants').findOne({ handleKey: { $exists: true } }))!;
    await f.collection('participants').updateOne({ _id: row._id }, { $set: { roles: ['participant'] } });
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const targetId = (await c.latest()).workflow!.selection!.targetId;
    const idea = path.join(f.scratch, 'idea.md');
    await fs.writeFile(idea, 'Try induction on n.\n\tThen\fsplit the cases.\r\n');
    // The terminal's answers: a folder is refused and the question asked again with that answer, then the file.
    const asked: string[] = [];
    const prompts: LaunchPrompts = {
      ...later,
      runHint: async (initial) => {
        asked.push('hint:' + initial);
        return asked.length === 1 ? f.scratch : idea;
      },
      runAnyway: async () => {
        asked.push('run anyway');
        return false;
      },
    };
    f.advance(1000);
    let from = f.exchanges.length;
    const hinted = await c.run({ kind: 'run', target: targetId, fresh: false }, { prompts });
    assert.equal(hinted.code, EXIT.ok, hinted.output);
    // The same configuration tried it: the warning is printed, but a hinted run is not the models' own repeat.
    assert.match(hinted.output, /has tried this statement once/);
    assert.match(hinted.output, /is a folder\. A hint file is one text file\./);
    assert.deepEqual(asked, ['hint:', 'hint:' + f.scratch]);
    const hint = { text: '', file: { name: 'idea.md', content: 'Try induction on n.\n\tThen\fsplit the cases.\r\n' } };
    const start = f.exchanges.slice(from).find((exchange) => exchange.path.endsWith('/selected-runs'));
    assert.deepEqual((start?.body as { hint?: unknown } | null)?.hint, hint);
    const entry = await c.latest();
    assert.equal((await f.collection('runs').findOne({ _id: entry.workflow!.runId }))?.hinted, true);
    // Every solve and critique input carries the hint verbatim, from the server's plan; the critique is asked about it.
    const account = (await c.accounts.active())!.accountId;
    const roles: string[] = [];
    for (const execution of entry.executions) {
      const prepared = JSON.parse(
        await fs.readFile(
          path.join(
            path.dirname(launchJournalRoot(c.env)),
            'launch-work',
            account,
            entry.invocationId,
            'executions',
            execution.clientExecutionId,
            'prepared.json'
          ),
          'utf8'
        )
      );
      const { kind } = prepared.request.task;
      const user: string = prepared.request.user;
      roles.push(kind);
      const given = kind === 'solve' || kind === 'solve_preparation' || kind === 'critique';
      assert.equal(user.includes('Human hint (JSON).'), given, kind);
      assert.equal(user.includes(JSON.stringify(hint)), given, kind);
      assert.equal(user.includes('say whether the hint did the hard part'), kind === 'critique', kind);
    }
    assert.ok(roles.includes('solve') && roles.includes('critique'), roles.join(', '));
    assert.match(hinted.output, /Hinted: yes · file idea\.md \(a provided hint, published with the run\)/);
    // A 5-star target is still confirmed, hint or not; declining starts nothing.
    const version = (await f.collection('targets').findOne({ _id: targetId })).currentVersionId;
    await f.collection('ratings').updateMany({ targetVersionId: version, phase: 'selection' }, { $set: { stars: 5 } });
    asked.length = 0;
    const invocation = (await c.newest()).invocationId;
    from = f.exchanges.length;
    const rated = await c.run(
      { kind: 'run', target: targetId, fresh: false, hint: { text: 'Look at n = 0 first.', file: null } },
      { prompts }
    );
    assert.equal(rated.code, EXIT.ok, rated.output);
    assert.deepEqual(asked, ['run anyway']);
    assert.match(rated.output, /Nothing was started\./);
    assert.equal((await c.newest()).invocationId, invocation);
    // A hint file that cannot be sent starts nothing and asks the service nothing.
    const binary = path.join(f.scratch, 'scan.pdf');
    await fs.writeFile(binary, '%PDF-1.7\n');
    from = f.exchanges.length;
    const refused = await c.run(
      { kind: 'run', target: targetId, fresh: false, hint: { text: null, file: binary } },
      { prompts }
    );
    assert.equal(refused.code, EXIT.usage, refused.output);
    assert.match(refused.output, /is not a text file\..*Nothing was started\./s);
    // It is refused before the session, setup or the service is touched.
    assert.equal(f.exchanges.length, from);
  });
});

test('Intel macOS refuses fresh research before any service or provider call', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    const exchanges = f.exchanges.length;
    const audit = await c.native.audits();
    const commands: LaunchCommand[] = [
      { kind: 'go', path: null },
      { kind: 'run', target: 7, fresh: false },
      { kind: 'target' },
    ];
    for (const command of commands) {
      const result = await c.run(command, { platform: 'darwin', arch: 'x64' });
      assert.equal(result.code, EXIT.setup);
      assert.match(result.output, /Solves need Linux, WSL2, or Apple silicon macOS/);
      assert.equal(f.exchanges.length, exchanges);
      assert.deepEqual(await c.native.audits(), audit);
      // #58: WSL1 reports linux, and is refused by its kernel release before anything is sent.
      const wsl1 = await c.run(command, { platform: 'linux', release: '4.4.0-19041-Microsoft' });
      assert.equal(wsl1.code, EXIT.setup);
      assert.match(wsl1.output, /Solves need Linux, WSL2, or Apple silicon macOS/);
      assert.match(wsl1.output, /This is WSL1\. Convert the distribution with wsl --set-version <distro> 2\./);
      assert.equal(f.exchanges.length, exchanges);
      assert.deepEqual(await c.native.audits(), audit);
    }
  });
});

test('a host that cannot solve delivers saved receipts on resume and starts no new provider work (#57, #58)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const intel: Partial<LaunchOptions> = { platform: 'darwin', arch: 'x64' };
    const wsl1: Partial<LaunchOptions> = { platform: 'linux', release: '4.4.0-19041-Microsoft' };
    // With nothing to resume, no fresh command that would refuse here is suggested.
    const empty = await c.run({ kind: 'resume' }, intel);
    assert.equal(empty.code, EXIT.ok, empty.output);
    assert.match(empty.output, /Nothing to resume\./);
    assert.doesNotMatch(empty.output, /Start with/);
    assert.match(empty.output, /Solves need Linux, WSL2, or Apple silicon macOS/);
    c.native.state.scenario = () => ({ mode: 'hang' });
    // The participant interrupts the running scout, and the service cannot be told what it left.
    const interrupt = new AbortController();
    const interrupting: LaunchOptions['executor'] = (task, root) => {
      const inner = c.native.executor(task, root);
      return {
        ...inner,
        dispatchLaunch: (...args: Parameters<typeof inner.dispatchLaunch>) => {
          setTimeout(() => interrupt.abort(), 500);
          return inner.dispatchLaunch(...args);
        },
      };
    };
    f.failBefore((exchange) => exchange.method === 'POST' && /\/(complete|failure)$/.test(exchange.path));
    const go = await c.run(
      { kind: 'go', path: null },
      { executor: interrupting, signal: AbortSignal.any([interrupt.signal, f.signal]) }
    );
    f.failBefore(null);
    assert.equal(go.code, EXIT.interrupted, go.output);
    assert.match(go.output, /1 provider receipt is retained on this machine and not yet delivered/);
    c.native.state.scenario = roleScenario;
    const dispatches = async () => (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    const calls = await dispatches();
    const leases = () => f.exchanges.filter((exchange) => exchange.path.endsWith('/resume')).length;
    const leased = leases();
    // The retained receipt is delivered from a WSL1 host; nothing new is dispatched and no lease is asked for.
    const retained = await c.run({ kind: 'resume' }, wsl1);
    assert.equal(retained.code, EXIT.setup, retained.output);
    assert.match(retained.output, /This is WSL1/);
    assert.match(retained.output, /starts no new provider work/);
    assert.match(retained.output, /Saved provider receipts were delivered/);
    assert.match(retained.output, /OpenAI scout: stopped \(participant_interrupted\)\./);
    assert.match(retained.output, /Use ch sync to write available results, or ch close/);
    assert.ok((await c.latest()).executions.some((execution) => execution.delivered !== null));
    assert.equal(await dispatches(), calls);
    assert.equal(leases(), leased);
    // Again on Intel macOS: nothing is left to deliver, and still nothing new starts.
    const again = await c.run({ kind: 'resume' }, intel);
    assert.equal(again.code, EXIT.setup, again.output);
    assert.match(again.output, /No saved provider receipt was delivered/);
    assert.equal(await dispatches(), calls);
    assert.equal(leases(), leased);
    // A supported host continues the attempt.
    const resumed = await c.run({ kind: 'resume' });
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.match(resumed.output, ended);
    // A finished attempt is reported as finished on a host that cannot solve, and still nothing is dispatched.
    const finishedCalls = await dispatches();
    const finished = await c.run({ kind: 'resume' }, intel);
    assert.equal(finished.code, EXIT.ok, finished.output);
    assert.doesNotMatch(finished.output, /starts no new provider work|discard the open attempt/);
    assert.equal(await dispatches(), finishedCalls);
  });
});

test('login, setup and go: the attempt runs to completion and reports what happened', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.deepEqual([(await c.run({ kind: 'go', path: null })).code], [EXIT.setup]);
    // Outside an interactive terminal, login saves the receipt and points at setup.
    const login = await c.run({ kind: 'login' }, {}, { terminal: false });
    assert.equal(login.code, EXIT.ok);
    assert.match(login.output, /LOCAL DEVELOPMENT — not a GitHub session/);
    assert.match(login.output, /Run ch setup in an interactive terminal to configure providers and disclosures\./);
    // Research starts only after the contribution notice was accepted in setup. Outside an interactive terminal
    // go says to run setup (#134: in one, it finishes setup inline).
    const early = await c.run({ kind: 'go', path: null }, {}, { terminal: false });
    assert.deepEqual([early.code, /Run ch setup/.test(early.output)], [EXIT.setup, true]);
    // Ctrl+C during a request is a cancellation, not an unreachable service.
    assert.equal((await c.run({ kind: 'setup' }, { signal: AbortSignal.abort() })).code, EXIT.interrupted);
    // A setup whose settings request fails is not complete: the accepted notice is saved only with the
    // settings the service acknowledged.
    f.failBefore((exchange) => exchange.method !== 'GET' && exchange.path === '/v2/settings');
    await died(c.run({ kind: 'setup' }), /Cause: Synthetic interruption/);
    f.failBefore(null);
    const unsaved = await c.run({ kind: 'go', path: null }, {}, { terminal: false });
    assert.deepEqual(
      [unsaved.code, /Run ch setup to acknowledge the contribution policy/.test(unsaved.output)],
      [EXIT.setup, true]
    );
    const notices: string[] = [];
    const setup = await c.run(
      { kind: 'setup' },
      { setupPrompts: { ...setupAnswers, notice: async (text) => void notices.push(text) } }
    );
    assert.equal(setup.code, EXIT.ok);
    // The notice says what go-v2 does: prompts and inputs are public, not private.
    assert.equal(notices.length, 1);
    assert.match(
      notices[0]!,
      /Everything a run uses and produces is archived and public by default: its exact prompts and model inputs/
    );
    assert.doesNotMatch(notices[0]!, /stay private/);
    assert.deepEqual((await c.accounts.active())!.settings.preferences.providers, [
      { provider: 'openai', mode: 'subscription' },
      { provider: 'anthropic', mode: 'subscription' },
    ]);
    c.native.state.scenario = (task) => {
      const scenario = roleScenario(task);
      if (task.profile.role !== 'scout') return scenario;
      const research = rankedScout(2);
      return { ...scenario, research, submissions: [research] };
    };
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    // #92 B2: each phase is one step; the scout's candidates are listed once and screened in rank order. #157: the
    // scout ranks the fixture's seed inventory.
    // A tool-count update can arrive between the initial working line and the return.
    assert.match(
      go.output,
      /Ranking 4 candidates…\nRanking 4 candidates · OpenAI: working\n(?:Ranking 4 candidates · OpenAI: working · (?:1 search|(?:[2-9]|[1-9]\d+) searches)\n)*Ranking 4 candidates · OpenAI: returned\nScouted 2 candidates\nScreening 2 candidates…\nScreening 2 candidates · 1 {2}CH-\d+ {2}.+: screening\n/
    );
    assert.equal((go.output.match(/Scouted 2 candidates/g) ?? []).length, 1, go.output);
    // The selected target is shown once the screen passed, before the solves start, as a short card.
    assert.match(go.output, /Selected CH-(\d+) · candidate 1 of 2\nCH-\1 · .+\n(?:.+\n)*?Status: /);
    assert.match(
      go.output,
      /Full text: saved as target\.md in the results folder; if no folder can be written, shown here when the command\s+ends/
    );
    assert.doesNotMatch(go.output, /Exact statement:/);
    assert(go.output.indexOf('Selected CH-') < go.output.indexOf('Solving…'), go.output);
    const solving = /\nSolving…\n((?:Solving · [^\n]+\n)+)Solver finished\n/u.exec(go.output);
    assert.ok(solving, go.output);
    const lanes = { OpenAI: [] as string[], Anthropic: [] as string[] };
    for (const line of solving[1]!.trimEnd().split('\n')) {
      const status = /^Solving · (OpenAI|Anthropic): (working|returned|working · (?:1 search|1 command))$/u.exec(line);
      assert.ok(status, line);
      lanes[status[1] as keyof typeof lanes].push(status[2]!);
    }
    for (const [provider, states] of Object.entries(lanes)) {
      assert.equal(states.at(0), 'working', provider);
      assert.equal(states.at(-1), 'returned', provider);
      assert.ok(
        states
          .slice(1, -1)
          .every((state) => state === (provider === 'OpenAI' ? 'working · 1 search' : 'working · 1 command')),
        states.join('\n')
      );
    }
    assert.match(go.output, ended);
    const first = (await c.latest()).workflow!;
    assert.equal(first.calls.dispatches, 7);
    assert.deepEqual(
      first.results.map((result) => [result.review, result.targetMatch]),
      [
        ['supports', 'exact'],
        ['supports', 'exact'],
      ]
    );
    assert.match(go.output, /\nResults: .+\nFiles: \d+\n/);
    assert.doesNotMatch(go.output, /Results path:|Results folder:/);
    // No token counts or running/returned crawl on screen; the attempt ends with what it added to the target's
    // record: its findings counted by standing after review. A first attempt shows no record line.
    assert.doesNotMatch(go.output, /tokens:|running…|scout: returned/);
    assert.match(go.output, /\nFindings: \d+ [a-z ]+ supported.* — full list in README\.md\n/);
    assert.doesNotMatch(go.output, /\nRecord: /);
    assert.match(go.output, /\nTime: .+ \(this command\)\n/);
    const initial = await c.indexRows();
    assert.equal(initial.length, 1);
    assert.equal(initial[0]!.attemptId, first.id);
    assert.ok(initial[0]!.eligibleResultId);
    assert.equal(initial[0]!.resultsPath, (await c.latest()).workspace!.path);
    // Nothing is left to resume except the finished attempt, which runs nothing.
    const again = await c.run({ kind: 'resume' });
    assert.deepEqual([again.code, ended.test(again.output)], [EXIT.ok, true]);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 7);
    // A second attempt on the same target, fresh: the first request is journaled exactly as sent.
    const target = (await c.latest()).workflow!.selection!.targetId;
    // The service counts runs begun strictly before this one as earlier attempts; its clock is frozen here.
    f.advance(1000);
    const rerun = await c.run({ kind: 'run', target, fresh: true });
    assert.equal(rerun.code, EXIT.ok, rerun.output);
    const request = (await c.latest()).startRequest as { target: string; fresh: boolean };
    assert.deepEqual([request.target, request.fresh], [target, true]);
    assert.match(rerun.output, ended);
    // Before any model worked on it, the attempt was shown what was on record: the earlier attempt and its
    // findings, and that a fresh attempt is not given them.
    const shown = rerun.output.slice(0, rerun.output.indexOf('Screening for earlier resolution…'));
    assert.match(shown, /On record for this target: 1 attempt, /);
    assert.match(shown, /Findings on record: \d+ [a-z ]+ \(supported by the critic\)/);
    assert.match(shown, /Earlier findings:\n  - /);
    assert.match(shown, /Earlier attempts:\n  - \d{4}-\d\d-\d\d go: completed, 2 results/);
    assert.match(shown, /Starting fresh\. The solvers skip earlier work and subfield lessons\./);
    // HW-C (go-v2.39): the run's preview warned that this configuration tried it before, in the service's words,
    // once; the start's own warning is not printed again.
    assert.match(shown, /This configuration \(.+\) has tried this statement once:/);
    assert.equal(shown.split('These are warnings: they do not block the run.').length, 2);
    assert.doesNotMatch(shown, /Tried before on this exact statement/);
    // At its end the record counts both attempts.
    assert.match(rerun.output, /\nRecord: 2 attempts on this target; standing outcome: /);
    const second = (await c.latest()).workflow!;
    assert.deepEqual((await c.indexRows()).map((row) => row.attemptId).sort(), [first.id, second.id].sort());
    await fs.unlink(noveltyIndexFile(c.env));
    const restarted = await c.run({ kind: 'sync', path: null });
    assert.equal(restarted.code, EXIT.ok, restarted.output);
    assert.equal((await c.indexRows()).find((row) => row.attemptId === first.id)!.resultsPath, initial[0]!.resultsPath);

    const elsewhere = await client(f, path.join(f.scratch, 'another-home'), c.native);
    await elsewhere.run({ kind: 'login' });
    await elsewhere.run({ kind: 'setup' });
    await assert.rejects(fs.access(noveltyIndexFile(elsewhere.env)), { code: 'ENOENT' });
    const backfill = await elsewhere.run({ kind: 'sync', path: null });
    assert.equal(backfill.code, EXIT.ok, backfill.output);
    assert.match(backfill.output, /No attempt was started from this machine/);
    assert.deepEqual(
      (await elsewhere.indexRows()).map((row) => [row.attemptId, row.resultsPath]).sort(),
      [
        [first.id, null],
        [second.id, null],
      ].sort()
    );
  });
});

test('target: nothing is confirmed outside a decision, and the confirmed target is attempted', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    // No terminal to type the description in: nothing is submitted.
    const none = await c.run({ kind: 'target' });
    assert.deepEqual([none.code, /No target was submitted/.test(none.output)], [EXIT.ok, true]);
    const text = { ...later, targetText: async () => 'Synthetic target text.' };
    const proposed = await c.run({ kind: 'target' }, { prompts: text });
    assert.equal(proposed.code, EXIT.ok, proposed.output);
    assert.match(proposed.output, /Resolver outcome: resolved/);
    // Yes binds the whole proposal: every defining field is on screen before the question.
    const shown = (await c.latest()).workflow!.proposal!;
    assert(shown);
    for (const label of [
      'Exact statement:',
      'Assumptions:',
      'Resolution criteria:',
      'Success standard:',
      'Scope:',
      'Status on record:',
      'Where the question appears:',
      'Source (original):',
    ])
      assert(proposed.output.includes(label), `${label}\n${proposed.output}`);
    assert.match(proposed.output, /waiting for your decision\. Run ch resume/);
    // The description is echoed exactly as it was sent, before the request.
    assert.match(proposed.output, /Submitted \(1 line, 22 bytes\)/);
    assert(proposed.output.indexOf('Submitted (') < proposed.output.indexOf('Resolver outcome'), proposed.output);
    // Revising opens the editor on the description typed last, and echoes the new one before sending it.
    const offered: (string | undefined)[] = [];
    const revise: LaunchPrompts = {
      ...later,
      confirmTarget: async () => (offered.length ? null : 'revise'),
      targetText: async (initial) => (offered.push(initial), 'Synthetic target text, revised.'),
    };
    const revised = await c.run({ kind: 'resume' }, { prompts: revise });
    assert.equal(revised.code, EXIT.ok, revised.output);
    assert.deepEqual([...offered], ['Synthetic target text.']);
    assert.match(revised.output, /Submitted \(1 line, 31 bytes\)/);
    assert.match(revised.output, /waiting for your decision/);
    // A later command still offers the latest text, from the journal.
    const again: LaunchPrompts = {
      ...later,
      confirmTarget: async () => 'revise',
      targetText: async (initial) => (offered.push(initial), null),
    };
    await c.run({ kind: 'resume' }, { prompts: again });
    assert.equal(offered[1], 'Synthetic target text, revised.');
    const confirmed = await c.run({ kind: 'resume' }, { prompts: { ...later, confirmTarget: async () => 'confirm' } });
    assert.equal(confirmed.code, EXIT.ok, confirmed.output);
    assert.match(confirmed.output, ended);
  });
});

test('an exhausted search asks before it continues, and a refused output is shown by path and rule', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      let scouts = 0;
      // #157: every cycle ranks a menu of up to 60 seed inventory parts and an answered part is not offered again in
      // the attempt, so the fixture holds enough parts for every cycle (inventory: 250).
      c.native.state.scenario = (task: LaunchTask) => {
        if (task.profile.role !== 'scout') return roleScenario(task);
        const research = roleScenario(task).research as Record<string, any>;
        // The first scout returns an output the contract refuses; the others find nothing.
        if (scouts++ === 0) {
          const invalid = structuredClone(research);
          delete invalid.retrieval;
          return { research: invalid };
        }
        return { research: { ...research, outcome: { kind: 'no_target', reason: 'Synthetic: nothing suitable.' } } };
      };
      const go = await c.run({ kind: 'go', path: null, slot: 2 });
      assert.equal(go.code, EXIT.ok, go.output);
      assert.match(go.output, /OpenAI scout: stopped \(output_contract\)\./);
      assert.match(go.output, /the output was refused: retrieval: invalid_type/);
      assert.match(go.output, /used its 3 authorized cycles/);
      assert.match(go.output, /waiting for your decision/);
      // An explicit start in this same slot is refused, and never hides the open attempt from `resume`.
      const second = await c.run({ kind: 'go', path: 'results', slot: 2 });
      assert.deepEqual(
        [
          second.code,
          /An attempt is already open in slot 2, and it may be running on another machine\./.test(second.output),
        ],
        [EXIT.setup, true]
      );
      // go-v2.78: a signed-in account is offered the next slot before resume, and close comes last.
      assert.match(
        second.output,
        /If your account can use numbered slots, use --slot 3 instead to start another beside it\.[\s\S]*resume --slot 2 to continue that attempt here\. [^\n]*close --slot 2 discards it, including any work running elsewhere\./
      );
      assert.match(second.output, /Results folder for this attempt:/);
      assert.equal((await c.newest()).startRejected, true);
      // Deciding later changes nothing; the search still waits.
      const waiting = await c.run({ kind: 'resume' });
      assert.match(waiting.output, /waiting for your decision/);
      assert.equal((await c.latest()).workflow!.cycles.allowed, 3);
      c.native.state.scenario = roleScenario;
      const continued = await c.run({ kind: 'resume' }, { prompts: { ...later, continueSearch: async () => true } });
      assert.equal(continued.code, EXIT.ok, continued.output);
      assert.match(continued.output, ended);
    },
    { inventory: 250 }
  );
});

test('stopping an exhausted search closes the attempt, and a new one can start', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      c.native.state.scenario = (task: LaunchTask) => {
        const research = roleScenario(task).research as Record<string, any>;
        return task.profile.role === 'scout'
          ? { research: { ...research, outcome: { kind: 'no_target', reason: 'Synthetic: nothing suitable.' } } }
          : roleScenario(task);
      };
      const go = await c.run({ kind: 'go', path: null });
      assert.match(go.output, /waiting for your decision/);
      const calls = (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
      const stopped = await c.run({ kind: 'resume' }, { prompts: { ...later, continueSearch: async () => false } });
      assert.equal(stopped.code, EXIT.ok, stopped.output);
      assert.match(stopped.output, /Attempt closed: you closed it; its evidence is kept and nothing was repeated\./);
      assert.equal((await c.latest()).workflow!.status, 'closed');
      // Stopping called no provider.
      assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, calls);
      c.native.state.scenario = roleScenario;
      const next = await c.run({ kind: 'go', path: null });
      assert.equal(next.code, EXIT.ok, next.output);
      assert.match(next.output, ended);
    },
    { inventory: 250 }
  );
});

test('#134: an interactive go finishes missing setup inline, asking only for what is missing, then starts', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' }, {}, { terminal: false });
    const keyed: SetupPrompts = {
      ...setupAnswers,
      mode: async (provider) => (provider === 'anthropic' ? 'api_key' : 'subscription'),
      key: async () => 'sk-synthetic-not-a-real-key-000000000000',
    };
    assert.equal((await c.run({ kind: 'setup' }, { setupPrompts: keyed })).code, EXIT.ok);
    const held = (await c.accounts.active())!;
    const settings = held.settings;
    // This machine lost the key: only the key is missing.
    await c.accounts.update(held.accountId, { keys: { openai: null, anthropic: null } });
    const asked: string[] = [];
    const spy: SetupPrompts = {
      notice: async () => void asked.push('notice'),
      consent: async () => (asked.push('consent'), true),
      mode: async () => (asked.push('mode'), 'subscription'),
      defaultProvider: async () => (asked.push('defaultProvider'), 'openai'),
      key: async (provider, stored) => (
        asked.push(`key ${provider} ${stored}`), 'sk-synthetic-not-a-real-key-111111111111'
      ),
      acknowledgeByok: async () => (asked.push('byok'), true),
      solverSeed: async () => (asked.push('solverSeed'), false),
    };
    const go = await c.run({ kind: 'go', path: null }, { setupPrompts: spy });
    assert.match(go.output, /Let’s set up ColdHarvest on this machine\./);
    assert.deepEqual(asked, ['key anthropic false']);
    const after = (await c.accounts.active())!;
    assert.equal(after.keys.anthropic, 'sk-synthetic-not-a-real-key-111111111111');
    assert.deepEqual(after.settings.preferences, settings.preferences);
    // The command went on into go: the attempt was started.
    assert.ok(await c.newest(), go.output);
  });
});

test('#134: inline setup installs a missing harness with confirmation, hands it to sign-in and returns to go', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' }, {}, { terminal: false });
    // Codex is missing until the (stubbed) install puts it on PATH; Claude Code is installed and in range.
    let codex: { installed: false } | { installed: true; version: string } = { installed: false };
    const ran: string[][] = [];
    const asked: string[] = [];
    const native = (root: string) => {
      const real = c.native.native(root);
      return Object.assign(Object.create(real), {
        // Claude Code is at the version setup offers: no upgrade is offered.
        harnessStatus: async (provider: 'openai' | 'anthropic') =>
          provider === 'openai' ? codex : { installed: true, version: '2.1.314' },
      });
    };
    const runner = async (argv: readonly string[]) => {
      ran.push([...argv]);
      if (argv[0] === 'npm') codex = { installed: true, version: '0.177.1' };
      return { code: 0, error: null };
    };
    const harness = {
      install: async (provider: string, _found: unknown, command: string) => (
        asked.push(`install ${provider}: ${command}`), true
      ),
      afterFailure: async () => 'skip' as const,
      signIn: async (provider: string, command: string) => (asked.push(`sign-in ${provider}: ${command}`), true),
    };
    // c#153: a harness folder others can read (or a link) is never used for a probe, install or sign-in.
    const probeRoot = path.join(path.dirname(launchJournalRoot(c.env)), 'harness-probe');
    await fs.mkdir(probeRoot, { recursive: true });
    await fs.chmod(probeRoot, 0o755);
    const shared = await c.run(
      { kind: 'go', path: null },
      { native, harnessRunner: runner, setupPrompts: { ...setupAnswers, harness } }
    );
    assert.equal(shared.code, EXIT.setup, shared.output);
    assert.match(shared.output, /The harness check folder .*harness-probe is not private to this account/);
    assert.deepEqual([asked, ran, await c.newest()], [[], [], undefined]);
    // A file (or dangling link) in its place is to be removed, not a storage failure.
    await fs.rm(probeRoot, { recursive: true });
    await fs.symlink(path.join(probeRoot, '..', 'nowhere'), probeRoot);
    const occupied = await c.run(
      { kind: 'go', path: null },
      { native, harnessRunner: runner, setupPrompts: { ...setupAnswers, harness } }
    );
    assert.equal(occupied.code, EXIT.setup, occupied.output);
    assert.match(occupied.output, /harness-probe is not private to this account .*Remove it/);
    assert.deepEqual([asked, ran, await c.newest()], [[], [], undefined]);
    await fs.rm(probeRoot);
    const go = await c.run(
      { kind: 'go', path: null },
      { native, harnessRunner: runner, setupPrompts: { ...setupAnswers, harness } }
    );
    assert.match(go.output, /Codex isn't installed or isn't on PATH/);
    assert.deepEqual(asked, [
      'install openai: npm install --global @openai/codex@0.177.1',
      'sign-in openai: codex login',
    ]);
    assert.deepEqual(ran, [
      ['npm', 'install', '--global', '@openai/codex@0.177.1'],
      ['codex', 'login'],
    ]);
    assert.deepEqual((await c.accounts.active())!.settings.preferences.providers, [
      { provider: 'openai', mode: 'subscription' },
      { provider: 'anthropic', mode: 'subscription' },
    ]);
    assert.ok(await c.newest(), go.output);
    // A second go finds setup complete: nothing is asked again.
    asked.length = 0;
    await c.run(
      { kind: 'go', path: null },
      { native, setupPrompts: { ...setupAnswers, consent: async () => (asked.push('consent'), true) } }
    );
    assert.deepEqual(asked, []);
  });
});

test('nothing is started on an API-key route without its key here, or without an invocation directory', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    const keyed: SetupPrompts = {
      ...setupAnswers,
      mode: async (provider) => (provider === 'anthropic' ? 'api_key' : 'subscription'),
      key: async () => 'sk-synthetic-not-a-real-key-000000000000',
    };
    assert.equal((await c.run({ kind: 'setup' }, { setupPrompts: keyed })).code, EXIT.ok);
    // With the key stored and its notice accepted, such an account is ready.
    assert.match((await c.run({ kind: 'login' }, {}, { terminal: false })).output, /Stored setup is ready/);
    // The key is this machine's: the same account without it here (another machine, a cleared store)
    // cannot run the route.
    const held = (await c.accounts.active())!;
    await c.accounts.update(held.accountId, { keys: { openai: null, anthropic: null } });
    const refused = await c.run({ kind: 'go', path: null }, {}, { terminal: false });
    assert.deepEqual(
      [refused.code, /API-key route is not set up on this machine \(Anthropic\)/.test(refused.output)],
      [EXIT.setup, true],
      refused.output
    );
    // Nothing was journaled or sent: the participant can change setup and start.
    assert.equal(await c.newest(), undefined);
    // `login` does not call such an account ready: it leads into setup.
    const login = await c.run({ kind: 'login' }, {}, { terminal: false });
    assert.doesNotMatch(login.output, /Stored setup is ready/);
    assert.match(login.output, /Run ch setup in an interactive terminal/);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    // With the backend down, the advice names the whole command to type again.
    const down: NonNullable<LaunchOptions['httpClient']> = {
      request: async () => {
        throw new TransportError('refused');
      },
    };
    const unreachable = await c.run({ kind: 'run', target: 7, fresh: true }, { httpClient: down });
    assert.equal(unreachable.code, EXIT.connectivity, unreachable.output);
    assert.match(unreachable.output, /Could not connect to the local backend\./);
    assert.match(unreachable.output, /then retry ch run 7 --fresh\. No automatic retry was made\./);
    assert.equal(await c.newest(), undefined);
    // The directory the command was run from no longer exists.
    c.place.cwd = null;
    const nowhere = await c.run({ kind: 'go', path: 'results' });
    assert.deepEqual(
      [nowhere.code, /current directory no longer exists/.test(nowhere.output)],
      [EXIT.usage, true],
      nowhere.output
    );
    assert.equal(await c.newest(), undefined);
    c.place.cwd = f.scratch;
    // A cache ahead of the service (a development database that was recreated) is replaced by the session
    // read every command starts with; it does not refuse every start for good.
    const stored = JSON.parse(await fs.readFile(c.accountFile, 'utf8'));
    const revision = stored.accounts[0].settings.revision;
    stored.accounts[0].settings.revision = revision + 5;
    await fs.writeFile(c.accountFile, JSON.stringify(stored));
    assert.equal(
      (await c.run({ kind: 'target' }, { prompts: { ...later, targetText: async () => 'Synthetic target text.' } }))
        .code,
      EXIT.ok
    );
    assert.equal((await c.accounts.active())!.settings.revision, revision);
  });
});

test("resume continues the account's latest attempt, and says so when it was started elsewhere", {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const here = await client(f, path.join(f.scratch, 'here'));
    await here.run({ kind: 'login' });
    await here.run({ kind: 'setup' });
    const empty = await here.run({ kind: 'resume' });
    assert.match(empty.output, /Nothing to resume/);
    // A start that never reached the service is not sent by `resume`: resume starts nothing.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-requests');
    await died(here.run({ kind: 'go', path: null }), /Cause: Synthetic interruption/);
    f.failBefore(null);
    const unsent = await here.run({ kind: 'resume' });
    assert.deepEqual(
      [unsent.code, /never reached the service\. Nothing was started/.test(unsent.output)],
      [EXIT.ok, true],
      unsent.output
    );
    assert.equal((await here.newest()).workflow, null);
    assert.equal((await here.native.audits()).length, 0);
    const go = await here.run({ kind: 'go', path: null });
    assert.match(go.output, ended);
    // A later start that never reached the service is reported beside the attempt that is resumed.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-requests');
    await died(here.run({ kind: 'go', path: null }), /Cause: Synthetic interruption/);
    f.failBefore(null);
    const both = await here.run({ kind: 'resume' });
    assert.match(both.output, /never reached the service\. Nothing was started/);
    assert.match(both.output, ended);
    // The same account on another machine starts a newer attempt and leaves it waiting.
    const there = await client(f, path.join(f.scratch, 'there'));
    await there.run({ kind: 'login' });
    await there.run({ kind: 'setup' });
    const text = { ...later, targetText: async () => 'Synthetic target text.' };
    const proposed = await there.run({ kind: 'target' }, { prompts: text });
    assert.match(proposed.output, /waiting for your decision/);
    // This machine's older, finished attempt is not reported in its place.
    const elsewhere = await here.run({ kind: 'resume' });
    assert.deepEqual(
      [elsewhere.code, /was not started from this machine's state/.test(elsewhere.output)],
      [EXIT.setup, true],
      elsewhere.output
    );
    assert.doesNotMatch(elsewhere.output, ended);
    // With the latest attempt started elsewhere, nothing is claimed about the unacknowledged start.
    assert.match(elsewhere.output, /whether it ran cannot be told from this machine/);
    assert.doesNotMatch(elsewhere.output, /Nothing was started/);
    const confirmed = await there.run(
      { kind: 'resume' },
      { prompts: { ...later, confirmTarget: async () => 'confirm' } }
    );
    assert.match(confirmed.output, ended);
  });
});

test('#164: API outages cost nothing: a result returned while the API is down, and a solve outlasting the lease, are delivered and the run finishes', {
  timeout: 480000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      // The scout and the solve are each held at their provider until released.
      let scouting!: () => void;
      const scoutStarted = new Promise<void>((resolve) => (scouting = resolve));
      let releaseScout!: () => void;
      const scoutReleased = new Promise<void>((resolve) => (releaseScout = resolve));
      let solving!: () => void;
      const started = new Promise<void>((resolve) => (solving = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const dispatched = new Map<string, number>();
      const executor: LaunchOptions['executor'] = (task, root) => {
        const inner = c.native.executor(task, root);
        return {
          ...inner,
          dispatchLaunch: async (...args) => {
            dispatched.set(task.id, (dispatched.get(task.id) ?? 0) + 1);
            if (task.profile.role === 'scout') {
              scouting();
              await scoutReleased;
            }
            if (task.profile.role === 'solve') {
              solving();
              await released;
            }
            return inner.dispatchLaunch(...args);
          },
        };
      };
      const run = c.run({ kind: 'go', path: null }, { executor, reconnect: { firstDelayMs: 500, maxDelayMs: 2000 } });
      await scoutStarted;
      // A second command on this machine finds the attempt running and leaves it alone: nothing is reconciled.
      const other = await client(f, f.scratch, c.native);
      const busy = await other.run({ kind: 'resume' });
      assert.equal(busy.code, EXIT.setup, busy.output);
      assert.equal(
        busy.output.trimEnd().split('\n').at(-1),
        `This attempt is still running in another terminal (pid ${process.pid}). Let it finish; it will tell you when to resume.`
      );
      assert.doesNotMatch(busy.output, /unknown outcome|Continue this attempt/);
      // The scout returns while the API is down, well inside the lease: its delivery fails, its result is kept, and it
      // is delivered once the API answers again.
      await f.stop();
      releaseScout();
      await delay(15_000);
      await f.serve();
      await started;
      // A short restart within the lease: heartbeats are retried and nothing is lost or said.
      await f.stop();
      await delay(5000);
      await f.serve();
      await delay(2000);
      // A restart longer than the 90-second lease, while the solve still runs.
      await f.stop();
      await delay(100_000);
      await f.serve();
      release();
      const result = await run;
      assert.equal(result.code, EXIT.ok, result.output);
      assert.match(result.output, ended);
      // Said once per outage that ended a drive, each followed by the attempt being taken back.
      const said = [
        ...result.output.matchAll(
          /Lost contact with the service\.|The service answers again\. Delivering what was kept and continuing this attempt\./g
        ),
      ].map((m) => m[0].slice(0, 4));
      assert.deepEqual(said, ['Lost', 'The ', 'Lost', 'The '], result.output);
      assert.doesNotMatch(result.output, /Run ch resume/);
      const workflow = (await c.latest()).workflow!;
      assert.equal(workflow.status, 'completed');
      // Nothing was redone or replaced: each task reached its provider once.
      assert.ok(
        [...dispatched.values()].every((count) => count === 1),
        JSON.stringify([...dispatched])
      );
      assert.equal(workflow.tasks.filter((task) => task.state === 'closed').length, 0, JSON.stringify(workflow.tasks));
    },
    { wallClock: true }
  );
});

test('#164 hosted: while the website answers that the API is away (503 MONGO_UNAVAILABLE), a result is kept and delivered once it is back', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      let scouting!: () => void;
      const scoutStarted = new Promise<void>((resolve) => (scouting = resolve));
      let releaseScout!: () => void;
      const scoutReleased = new Promise<void>((resolve) => (releaseScout = resolve));
      const dispatched = new Map<string, number>();
      const executor: LaunchOptions['executor'] = (task, root) => {
        const inner = c.native.executor(task, root);
        return {
          ...inner,
          dispatchLaunch: async (...args) => {
            dispatched.set(task.id, (dispatched.get(task.id) ?? 0) + 1);
            if (task.profile.role === 'scout') {
              scouting();
              await scoutReleased;
            }
            return inner.dispatchLaunch(...args);
          },
        };
      };
      // The website's answer for every research request while its API does not answer (apps/web/server/app.ts): the
      // API itself keeps running, so only that answer can end the drive.
      // Then reads answer again before writes do (a database failing over): a refused write after the command took
      // the attempt back is the same outage, waited out again.
      let away: 'all' | 'writes' | false = false;
      const answered: string[] = [];
      let writesRefused = 0;
      const website: NonNullable<LaunchOptions['httpClient']> = {
        request: async (url, message, signal) => {
          if (!away || (away === 'writes' && message.method === 'GET')) return f.http.request(url, message, signal);
          if (away === 'writes') writesRefused++;
          answered.push(`${message.method} ${url.pathname}`);
          return refusal(503, 'MONGO_UNAVAILABLE', 'The research service is unavailable.', 1);
        },
      };
      const run = c.run(
        { kind: 'go', path: null },
        { executor, httpClient: website, reconnect: { firstDelayMs: 500, maxDelayMs: 2000 } }
      );
      await scoutStarted;
      away = 'all';
      releaseScout();
      // The API stays away until a delivery was refused and the command then asked again twice (its reconnect reads).
      const probesAfterDelivery = () => {
        const delivery = answered.findIndex((request) => !request.startsWith('GET '));
        return delivery < 0 ? 0 : answered.slice(delivery + 1).filter((request) => request.startsWith('GET ')).length;
      };
      for (let waited = 0; probesAfterDelivery() < 2; waited += 250) {
        assert.ok(waited < 120_000, answered.join(' '));
        await delay(250);
      }
      away = 'writes';
      for (let waited = 0; writesRefused < 2; waited += 250) {
        assert.ok(waited < 120_000, answered.join(' '));
        await delay(250);
      }
      away = false;
      const result = await run;
      assert.equal(result.code, EXIT.ok, result.output);
      assert.match(result.output, ended);
      const said = [
        ...result.output.matchAll(
          /Lost contact with the service\.|The service answers again\. Delivering what was kept and continuing this attempt\./g
        ),
      ].map((m) => m[0].slice(0, 4));
      // Lost once; taken back after each wait (the refused writes after the first one included), never left for resume.
      assert.equal(said[0], 'Lost', result.output);
      assert.ok(said.filter((line) => line === 'The ').length >= 2, result.output);
      assert.equal(said.at(-1), 'The ', result.output);
      assert.doesNotMatch(result.output, /Run ch resume|MONGO_UNAVAILABLE/);
      assert.equal((await c.latest()).workflow!.status, 'completed');
      assert.ok(
        [...dispatched.values()].every((count) => count === 1),
        JSON.stringify([...dispatched])
      );
    },
    { wallClock: true }
  );
});

test('#164 hosted: limits reached on both sides of an outage are both said, after the kept sibling is delivered first', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3600;
      const limited = (task: LaunchTask) =>
        task.profile.role === 'solve' && task.profile.model.provider === 'anthropic' && !task.retryOfTaskId;
      // The sibling solve stops at its OpenAI allowance; its receipt is kept through the outage.
      c.native.state.scenario = (task) =>
        limited(task)
          ? { mode: 'native_limit', limitResetsAt: resetsAt }
          : task.profile.role === 'solve' && !task.retryOfTaskId
            ? { ...roleScenario(task), mode: 'allowance' }
            : roleScenario(task);
      const solves: string[] = [];
      let limitTask = '';
      let limitDelivered!: () => void;
      const limitLanded = new Promise<void>((resolve) => (limitDelivered = resolve));
      // The website: the stopped solve's report lands, then the API goes away just as its sibling delivers.
      let away = false;
      const answered: string[] = [];
      const website: NonNullable<LaunchOptions['httpClient']> = {
        request: async (url, message, signal) => {
          if (away) {
            answered.push(`${message.method} ${url.pathname}`);
            return refusal(503, 'MONGO_UNAVAILABLE', 'The research service is unavailable.', 1);
          }
          const reply = await f.http.request(url, message, signal);
          if (limitTask && url.pathname === `/v2/tasks/${limitTask}/failure` && reply.status < 300) limitDelivered();
          return reply;
        },
      };
      const executor: LaunchOptions['executor'] = (task, root) => {
        const inner = c.native.executor(task, root);
        return {
          ...inner,
          dispatchLaunch: async (...args) => {
            if (task.profile.role !== 'solve') return inner.dispatchLaunch(...args);
            solves.push(task.id);
            if (limited(task)) limitTask = task.id;
            else {
              await limitLanded;
              away = true;
            }
            return inner.dispatchLaunch(...args);
          },
        };
      };
      const run = c.run(
        { kind: 'go', path: null },
        { executor, httpClient: website, reconnect: { firstDelayMs: 500, maxDelayMs: 2000 } }
      );
      // Back after the sibling's delivery was refused and the command asked twice: well inside its lease.
      const probesAfterDelivery = () => {
        const delivery = answered.findIndex((request) => !request.startsWith('GET '));
        return delivery < 0 ? 0 : answered.slice(delivery + 1).filter((request) => request.startsWith('GET ')).length;
      };
      for (let waited = 0; probesAfterDelivery() < 2; waited += 250) {
        assert.ok(waited < 120_000, answered.join(' '));
        await delay(250);
      }
      away = false;
      const result = await run;
      // The kept receipt was delivered first, and nothing new started; both stops are said, each once.
      assert.equal(result.code, EXIT.setup, result.output);
      assert.match(result.output, /Paused · Work saved/);
      assert.match(result.output, /Anthropic usage limit · resets [^\n]+ local time/);
      assert.match(result.output, /OpenAI usage limit · reset time unknown/);
      assert.equal(result.output.match(/Next: \S+ resume\n/g)?.length, 1);
      assert.equal(result.output.match(/Anthropic usage limit/g)?.length, 1, result.output);
      assert.equal(solves.length, 2, JSON.stringify(solves));
      const paused = (await c.latest()).workflow!;
      assert.deepEqual([paused.status, paused.pauseReason], ['paused', 'usage_exhausted']);
    },
    { wallClock: true }
  );
});

test('a session that ends mid-run loses nothing: login and resume deliver the retained output', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    let expired = false;
    const go = await c.run(
      { kind: 'go', path: null },
      {
        executor: (task, root) => {
          const inner = c.native.executor(task, root);
          return {
            ...inner,
            // The session ends while the scout's provider is running.
            dispatchLaunch: async (...args) => {
              const outcome = await inner.dispatchLaunch(...args);
              if (!expired) {
                expired = true;
                await f.collection('sessions').updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
                f.advance(1000);
              }
              return outcome;
            },
          };
        },
      }
    );
    assert.equal(go.code, EXIT.setup, go.output);
    // #164: the next command is the last line, and says what is saved and what resume does.
    assert.match(
      go.output.trimEnd().split('\n').at(-1)!,
      /^Your sign-in ended\. Finished provider work is saved on this machine\. Run ch login, then ch resume: it delivers that work and continues, and nothing is redone or paid for twice\.$/
    );
    const blocked = await c.run({ kind: 'resume' });
    assert.deepEqual(
      [blocked.code, /Run ch login to begin\. The service rejected this development session/.test(blocked.output)],
      [EXIT.setup, true]
    );
    await c.run({ kind: 'login' });
    // The dead command's lease is still live for a while; the service says so, and nothing is lost.
    f.advance(100000);
    const resumed = await c.run({ kind: 'resume' });
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.match(resumed.output, ended);
    const finishedId = (await c.latest()).workflow!.id;
    assert.equal(
      (await c.indexRows()).some((row) => row.attemptId === finishedId),
      true
    );
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 7);
  });
});

test('Ctrl+C while the selected target is being read for display still pauses and reports the attempt', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    t.after(() => void process.off('unhandledRejection', record));
    // The participant interrupts exactly when the selected target's card is requested for display.
    const interrupt = new AbortController();
    const stop = AbortSignal.any([interrupt.signal, f.signal]);
    let card: string | null = null,
      interrupted = false,
      outage = false;
    const http: NonNullable<LaunchOptions['httpClient']> = {
      async request(url, message, signal) {
        if (card && message.method === 'GET' && url.pathname.includes(card) && !interrupted) {
          interrupted = true;
          interrupt.abort();
        }
        // In the second half of this test the service cannot be told about the pause.
        if (outage && interrupted && message.method === 'POST' && url.pathname.endsWith('/pause'))
          throw new Error('Synthetic outage at the pause.');
        const reply = await f.http.request(url, message, signal);
        if (!card && message.method === 'GET' && reply.mediaType === 'application/json') {
          const body = JSON.parse(Buffer.from(reply.body).toString()) as {
            workflow?: { targetCard?: { id: string } | null };
          };
          card = body.workflow?.targetCard?.id ?? null;
        }
        return reply;
      },
    };
    const go = await c.run({ kind: 'go', path: null }, { httpClient: http, signal: stop });
    assert.equal(interrupted, true);
    assert.equal(go.code, EXIT.interrupted, go.output);
    assert.match(go.output, /Stopped\. Your work is saved: run ch resume to continue, or ch close to end it\./);
    // The pause and the lease release finished: nothing was left to an unhandled rejection.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal((await c.latest()).workflow!.status, 'paused');
    // Interrupted again at the same point, now with the pause request failing: nothing is claimed that the
    // service did not acknowledge.
    card = null;
    interrupted = false;
    outage = true;
    const again = new AbortController();
    // Only the read for display while the resumed attempt runs: on WSL, resume first reads the card to check the
    // attempt's default results folder (the GO already has a run), before anything is resumed.
    let resumedAttempt = false;
    const second: NonNullable<LaunchOptions['httpClient']> = {
      request: (url, message, signal) => {
        if (message.method === 'POST') resumedAttempt = true;
        if (resumedAttempt && card && message.method === 'GET' && url.pathname.includes(card) && !again.signal.aborted)
          again.abort();
        return http.request(url, message, signal);
      },
    };
    const unpaused = await c.run(
      { kind: 'resume' },
      { httpClient: second, signal: AbortSignal.any([again.signal, f.signal]) }
    );
    assert.equal(unpaused.code, EXIT.interrupted, unpaused.output);
    assert.match(unpaused.output, /The service did not confirm the state of the attempt/);
    assert.doesNotMatch(unpaused.output, /The attempt is paused/);
    assert.deepEqual(unhandled, []);
    // The lease that could not be given back lapses; resume then continues to the end.
    f.advance(100000);
    const resumed = await c.run({ kind: 'resume' });
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.match(resumed.output, /\nCH-\d+ · .+\n(?:.+\n)*?Status: /);
    assert.match(resumed.output, ended);
  });
});

test('the close prompt says so when a result is retained here but could not be delivered', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    // The scout returns; its completion never reaches the service, and the command dies.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/complete'));
    await died(c.run({ kind: 'go', path: null }), /Cause: Synthetic interruption/);
    f.failBefore(null);
    const entry = await c.latest();
    const account = (await c.accounts.active())!.accountId;
    const execution = entry.executions[0]!;
    await fs.writeFile(
      path.join(
        path.dirname(launchJournalRoot(c.env)),
        'launch-work',
        account,
        entry.invocationId,
        'executions',
        execution.clientExecutionId,
        'prepared.json'
      ),
      '{"truncated":'
    );
    f.advance(100000);
    const declined = await c.run({ kind: 'close' });
    assert.match(declined.output, /This machine has undelivered work/);
    assert.match(declined.output, /Closing gives up adopting it permanently/);
    assert.match(declined.output, /left open/);
    const asked = await c.run({ kind: 'resume' });
    assert.equal(asked.code, EXIT.ok, asked.output);
    assert.match(asked.output, /retained on this machine but could not be delivered \(unreadable_preparation\)/);
    assert.match(asked.output, /Closing gives up adopting what it holds for good; deciding later keeps it/);
    assert.doesNotMatch(asked.output, /nothing is retained/);
    // #164: with no terminal to ask in, the command says so (and names no answer it did not offer); last line.
    assert.equal(
      asked.output.trimEnd().split('\n').at(-1),
      'The attempt is waiting for your decision. Run ch resume in an interactive terminal to decide.'
    );
    assert.doesNotMatch(asked.output, /choose Wait/);
    assert.equal((await c.latest()).workflow!.status, 'paused');
  });
});

test('closing uncertain work warns that the provider call is not cancelled, and closes only on an explicit choice', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    // The command dies as the provider is started: the start is journaled and nothing is retained.
    const crashing: LaunchOptions['executor'] = (task, root) => ({
      ...c.native.executor(task, root),
      dispatchLaunch: async () => {
        throw new Error('Synthetic crash at provider start.');
      },
    });
    await died(c.run({ kind: 'go', path: null }, { executor: crashing }), /Cause: Synthetic crash at provider start\./);
    f.advance(100000);
    const asked = await c.run({ kind: 'resume' });
    assert.equal(asked.code, EXIT.ok, asked.output);
    assert.match(asked.output, /unknown outcome and nothing is retained for it on this machine/);
    assert.match(asked.output, /may still be running or may have been billed without a visible result/);
    assert.match(asked.output, /does not cancel or repeat a provider call/);
    // #164: with no terminal to ask in, the command says so (and names no answer it did not offer); last line.
    assert.equal(
      asked.output.trimEnd().split('\n').at(-1),
      'The attempt is waiting for your decision. Run ch resume in an interactive terminal to decide.'
    );
    assert.doesNotMatch(asked.output, /choose Wait/);
    assert.notEqual((await c.latest()).workflow!.status, 'closed');
    // A local record that cannot be read establishes no result: nothing is called retained, and the
    // warning about the provider call stays.
    const entry = await c.latest();
    await fs.writeFile(
      path.join(
        path.dirname(launchJournalRoot(c.env)),
        'launch-work',
        (await c.accounts.active())!.accountId,
        entry.invocationId,
        'executions',
        entry.executions[0]!.clientExecutionId,
        'prepared.json'
      ),
      '{"truncated":'
    );
    const unreadable = await c.run({ kind: 'resume' });
    assert.match(
      unreadable.output,
      /could not be used \(unreadable_preparation\)\. Whether it left a receipt is not known/
    );
    assert.match(unreadable.output, /nothing is retained for it on this machine/);
    assert.match(unreadable.output, /may still be running or may have been billed/);
    assert.doesNotMatch(unreadable.output, /retained on this machine but could not be delivered/);
    const closed = await c.run({ kind: 'resume' }, { prompts: { ...later, closeAttempt: async () => true } });
    assert.equal(closed.code, EXIT.ok, closed.output);
    assert.match(closed.output, /Attempt closed: you closed it; its evidence is kept and nothing was repeated\./);
  });
});

test('U1b: after a crash, continuing replaces the unknown call with a new session and runs the attempt to the end', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const crashing: LaunchOptions['executor'] = (task, root) => ({
      ...c.native.executor(task, root),
      dispatchLaunch: async () => {
        throw new Error('Synthetic crash at provider start.');
      },
    });
    await died(c.run({ kind: 'go', path: null }, { executor: crashing }), /Cause: Synthetic crash at provider start\./);
    f.advance(100000);
    let asked = 0;
    const continued = await c.run(
      { kind: 'resume' },
      {
        prompts: {
          ...later,
          unknownOutcome: async () => (asked++, 'continue'),
          closeAttempt: async () => assert.fail('only closing was offered'),
        },
      }
    );
    assert.equal(continued.code, EXIT.ok, continued.output);
    assert.equal(asked, 1);
    assert.match(continued.output, /in-session reasoning can't be recovered/);
    const workflow = (await c.latest()).workflow!;
    assert.equal(workflow.status, 'completed', continued.output);
    // The unknown call closed as replaced; its slot's replacement ran from the same accepted input.
    const replaced = workflow.tasks.filter((task) => task.state === 'closed');
    assert.equal(replaced.length, 1, JSON.stringify(workflow.tasks));
  });
});

test('a start whose reply was lost is recovered by resume, which never drives as the worker the start named', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    // The service accepts the start; the command dies before it reads the reply.
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-requests');
    await died(c.run({ kind: 'go', path: null }), /Cause: Synthetic lost response/);
    assert.equal((await c.newest()).workflow, null);
    // The replay of that start is refused for a while (the service is short of something). The start is
    // not recorded as refused: the service already applied it, and the journal must still adopt it.
    const unavailable: NonNullable<LaunchOptions['httpClient']> = {
      request: async (url, message, signal) =>
        message.method === 'POST' && url.pathname === '/v2/target-requests'
          ? refusal(503, 'POLICY_UNAVAILABLE', 'No active research policy is published.')
          : f.http.request(url, message, signal),
    };
    const refused = await c.run({ kind: 'resume' }, { httpClient: unavailable });
    assert.equal(refused.code, EXIT.connectivity, refused.output);
    // C2: the service's own words, with the code they answer.
    assert.match(refused.output, /No active research policy is published\. \(POLICY_UNAVAILABLE\)/);
    assert.doesNotMatch(refused.output, /nothing was started/);
    assert.deepEqual([(await c.newest()).startRejected, (await c.newest()).workflow], [false, null]);
    // Interrupted while it asks for the lease, which the start's own worker still holds: the command gave
    // nothing back and stopped nothing, and says so.
    const interrupt = new AbortController();
    const asking: NonNullable<LaunchOptions['httpClient']> = {
      request: (url, message, signal) => {
        if (message.method === 'POST' && url.pathname.endsWith('/resume')) interrupt.abort();
        return f.http.request(url, message, signal);
      },
    };
    const stopped = await c.run(
      { kind: 'resume' },
      { httpClient: asking, signal: AbortSignal.any([interrupt.signal, f.signal]) }
    );
    assert.equal(stopped.code, EXIT.interrupted, stopped.output);
    assert.match(stopped.output, /running under another run of this account, which this command did not stop/);
    assert.doesNotMatch(stopped.output, /is paused/);
    const first = await c.run({ kind: 'resume' });
    const entry = await c.newest();
    // The start was replayed as itself and its workflow adopted.
    assert.equal(entry.workflow?.invocationId, entry.invocationId);
    // The lease the start granted belongs to the worker it named. This command drives as a new worker, so
    // it is told the work is active elsewhere instead of taking that lease for its own.
    assert.equal(entry.workflow!.lease?.workerId, entry.workerId);
    assert.deepEqual(
      [first.code, /This work is active elsewhere/.test(first.output)],
      [EXIT.setup, true],
      first.output
    );
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
    f.advance(100000);
    const resumed = await c.run({ kind: 'resume' });
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.match(resumed.output, ended);
  });
});

test('a pending login the service has since expired is replaced, and login works again', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    // The service creates the session; the command dies before it reads the reply.
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path === '/v2/dev/login');
    await died(c.run({ kind: 'login' }), /Cause: Synthetic lost response/);
    assert.equal(await c.accounts.active(), null);
    // More than a session's lifetime later the saved request can never succeed again.
    f.advance(25 * 60 * 60 * 1000);
    const login = await c.run({ kind: 'login' });
    assert.equal(login.code, EXIT.ok, login.output);
    assert.match(login.output, /Development receipt saved\./);
    assert.notEqual(await c.accounts.active(), null);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
  });
});

test('a Claude model-not-found diagnostic survives a rejected failure delivery', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const key = 'sk-SYNTHETIC-NATIVE-claude';
      const native = await providerNatives(
        f.scratch,
        (task) => ({
          ...roleScenario(task),
          nativeApiKey: task.profile.model.mode === 'api_key',
          mode: 'model_not_found_terminal_status',
        }),
        () => key
      );
      const c = await client(f, f.scratch, native);
      await c.run({ kind: 'login' });
      assert.equal(
        (
          await c.run(
            { kind: 'setup' },
            {
              setupPrompts: {
                ...setupAnswers,
                mode: async (provider) => (provider === 'anthropic' ? 'api_key' : 'subscription'),
                defaultProvider: async () => 'anthropic',
                key: async () => key,
              },
            }
          )
        ).code,
        EXIT.ok
      );
      let rejected = 0;
      let model = '';
      const result = await c.run(
        { kind: 'go', path: null },
        {
          executor: (task, root) => {
            if (task.profile.role === 'scout') model = task.profile.model.modelId;
            return native.executor(task, root);
          },
          httpClient: {
            request: async (url, message, signal) => {
              if (message.method === 'POST' && url.pathname.endsWith('/failure')) {
                rejected++;
                return refusal(409, 'WORKFLOW_ACTIVE');
              }
              return f.http.request(url, message, signal);
            },
          },
        }
      );
      assert.ok(model);
      assert.ok(rejected > 0, result.output);
      assert.ok(
        result.output.includes('Anthropic scout · ' + model + ' (API key) · HTTP 404 (model_not_found)'),
        result.output
      );
      assert.doesNotMatch(result.output, /sk-SYNTHETIC-NATIVE/);
    },
    {
      routes: [
        { provider: 'anthropic', mode: 'api_key' },
        { provider: 'openai', mode: 'subscription' },
      ],
    }
  );
});

for (const codexMode of ['managed_approval_forced', 'signed_out', 'signed_out_after_prepare'])
  test('parallel solve lanes each show their own native preflight diagnostic: ' + codexMode, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
      const dispatchSignOut = codexMode === 'signed_out_after_prepare';
      c.native.state.scenario = (task) =>
        task.profile.role === 'solve' && task.profile.model.provider === 'openai' && !dispatchSignOut
          ? { ...roleScenario(task), mode: codexMode }
          : roleScenario(task);
      let ready = 0;
      const gate = new EventEmitter();
      let rejected = 0;
      const result = await c.run(
        { kind: 'go', path: null },
        {
          httpClient: {
            request: async (url, message, signal) => {
              if (dispatchSignOut && message.method === 'POST' && url.pathname.endsWith('/failure')) {
                rejected++;
                return refusal(409, 'WORKFLOW_ACTIVE');
              }
              return f.http.request(url, message, signal);
            },
          },
          executor: (task, root) => {
            const native = c.native.executor(task, root);
            if (task.profile.role !== 'solve') return native;
            return {
              ...native,
              // #192: a solve's first readiness check is its sandbox check, run with its own request: both lanes
              // reach it before either goes on.
              async solveSandbox(...args) {
                if (++ready === 2) gate.emit('ready');
                else await once(gate, 'ready', { signal: args[1] });
                return native.solveSandbox(...args);
              },
              async dispatchLaunch(...args) {
                const provider = task.profile.model.provider;
                if (provider === 'anthropic' || dispatchSignOut) {
                  // Pass preparation, then change the diagnostic after dispatch was registered.
                  const scenarioPath = path.join(f.scratch, 'native-' + provider, 'bin', 'scenario.json');
                  const scenario = JSON.parse(await fs.readFile(scenarioPath, 'utf8'));
                  if (provider === 'anthropic')
                    scenario.sandboxMode = process.platform === 'darwin' ? 'active_mismatch' : 'unavailable';
                  else scenario.mode = 'signed_out';
                  await fs.writeFile(scenarioPath, JSON.stringify(scenario));
                }
                return native.dispatchLaunch(...args);
              },
            };
          },
        }
      );
      assert.equal(ready, 2, result.output);
      if (dispatchSignOut) assert.ok(rejected > 0, result.output);
      assert.match(
        result.output,
        /Anthropic solve · [^\n]+(?:native sandbox prerequisites|effective Claude sandbox policy)/
      );
      assert.match(
        result.output,
        codexMode === 'managed_approval_forced'
          ? /OpenAI solve · [^\n]+config control approval_policy/
          : /OpenAI solve · [^\n]+ · authentication/
      );
      // #192: a capability refusal from the emulator's Codex (older than the supported version) names the update
      // once; a sign-out says nothing about the version.
      assert.equal(
        (
          result.output.match(
            /Codex 0\.164\.0 is older than the supported version, 0\.177\.1, which may be why\. To update it: npm install --global @openai\/codex@0\.177\.1\n/g
          ) ?? []
        ).length,
        codexMode === 'managed_approval_forced' ? 1 : 0,
        result.output
      );
    });
  });

test('0.1.26: a web page in place of the service’s reply to an upload says so, for go and resume; resume then finishes', {
  timeout: 300000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    // Something in front of the service (a site firewall) answers every chunk with a 403 page.
    let refused = 0;
    const edge = {
      httpClient: {
        request: async (url: URL, message: Parameters<typeof f.http.request>[1], signal: AbortSignal) => {
          if (message.method === 'PUT' && /^\/v2\/artifacts\/[^/]+\/chunks\//u.test(url.pathname)) {
            refused += 1;
            return {
              status: 403,
              mediaType: 'text/html',
              requestIdHeader: null,
              body: new TextEncoder().encode('<html><body>Forbidden</body></html>'),
            };
          }
          return f.http.request(url, message, signal);
        },
      },
    };
    const said =
      /The site answered HTTP 403 before ColdHarvest did \(a web page, not the service's reply\), so this upload never reached it\.\nRetained work is kept\. Run ch resume to reconcile it\.\n/u;
    const go = await c.run({ kind: 'go', path: null, yes: true, json: true }, edge, { terminal: false });
    assert.ok(refused > 0, go.output);
    assert.equal(go.code, EXIT.connectivity, go.output);
    assert.match(go.output, said);
    assert.doesNotMatch(go.output, /INVALID_RESPONSE/u);
    assert.equal(JSON.parse(go.output.trimEnd().split('\n').at(-1)!).edgeStatus, 403);
    // resume says the same while the page answers, and finishes the retained work once the upload gets through.
    const blocked = await c.run({ kind: 'resume' }, edge, { terminal: false });
    assert.equal(blocked.code, EXIT.connectivity, blocked.output);
    assert.match(blocked.output, said);
    const resumed = await c.run({ kind: 'resume' }, {}, { terminal: false });
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.doesNotMatch(resumed.output, /The site answered/u);
  });
});

test('#192: go --yes without a terminal stops for a person: an account’s new contribution policy, and providers it is not set up to use', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    // Set up in a terminal with both providers; a new contribution policy has been published since.
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    const account = (await c.accounts.active())!;
    await c.accounts.update(account.accountId, { disclosures: { ...account.disclosures, contribution: null } });
    const summarized = async (command: LaunchCommand) => {
      const run = await c.run(command, {}, { terminal: false });
      return { ...run, summary: JSON.parse(run.output.trimEnd().split('\n').at(-1)!) };
    };
    const audited = (await c.native.audits()).length;
    const terms = await summarized({ kind: 'go', path: null, yes: true, json: true });
    assert.equal(terms.code, EXIT.setup, terms.output);
    // `--yes` never accepts: the summary asks for a person and offers no command that accepts for them.
    assert.deepEqual(
      [terms.summary.outcome, terms.summary.action, terms.summary.next, terms.summary.identity],
      ['needs_terms', 'ask_human', null, 'account']
    );
    assert.equal(terms.summary.terms.contributionPolicy, LAUNCH_CONTRIBUTION_VERSION);
    assert.doesNotMatch(terms.output, /accept-terms/);
    // #192 W8: `--json` alone asks nothing either, and its summary says the same.
    const jsonOnly = await summarized({ kind: 'go', path: null, json: true });
    assert.equal(jsonOnly.code, EXIT.setup, jsonOnly.output);
    assert.deepEqual(
      [jsonOnly.summary.outcome, jsonOnly.summary.action, jsonOnly.summary.next],
      ['needs_terms', 'ask_human', null]
    );
    // Setup without a terminal is `--yes`'s: the summary says the retry needs it, and an acceptance given without it
    // is not mistaken for a missing one.
    assert.match(jsonOnly.summary.message, /also needs --yes/);
    const acceptedOnly = await summarized({ kind: 'go', path: null, json: true, acceptTerms: true });
    assert.equal(acceptedOnly.code, EXIT.setup, acceptedOnly.output);
    assert.deepEqual([acceptedOnly.summary.outcome, acceptedOnly.summary.next], ['needs_setup', null]);
    assert.match(acceptedOnly.summary.message, /needs --yes: it applies --accept-terms/);
    assert.equal((await c.accounts.active())!.disclosures.contribution, null);
    // No provider process ran and nothing was journaled before the person's answers.
    assert.equal((await c.native.audits()).length, audited);
    assert.equal(await c.newest(), undefined);
    // The person accepted, and named the providers this machine uses: the go runs.
    const ran = await summarized({
      kind: 'go',
      path: null,
      yes: true,
      json: true,
      acceptTerms: true,
      providers: ['openai', 'anthropic'],
    });
    assert.equal(ran.code, EXIT.ok, ran.output);
    assert.equal((await c.accounts.active())!.disclosures.contribution, LAUNCH_CONTRIBUTION_VERSION);
    assert.match(ran.summary.outcome, /^(?:completed|closed|open)$/);
  });
});

test('go-v2.63: naming some of the saved providers runs with only those and saves nothing; one not set up stops', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    // Set up in a terminal with both providers.
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    const before = (await c.accounts.active())!.settings;
    assert.deepEqual(before.preferences.providers.map(({ provider }) => provider).sort(), ['anthropic', 'openai']);
    const summarized = async (command: LaunchCommand) => {
      const run = await c.run(command, {}, { terminal: false });
      return { ...run, summary: JSON.parse(run.output.trimEnd().split('\n').at(-1)!) };
    };
    // The provider named is not the saved default, so the service plans its default and screening from it.
    const named = before.preferences.defaultProvider === 'openai' ? 'anthropic' : 'openai';
    const other = named === 'openai' ? 'anthropic' : 'openai';
    const label = { openai: 'OpenAI', anthropic: 'Anthropic' } as const;
    const audited = (await c.native.audits()).length;
    const ran = await summarized({ kind: 'go', path: null, yes: true, json: true, providers: [named] });
    assert.equal(ran.code, EXIT.ok, ran.output);
    assert.match(
      ran.output,
      new RegExp(
        `This go uses ${label[named]} only, as named\\. This machine is also set up to use ${label[other]}; that is not changed\\.`
      )
    );
    assert.deepEqual(ran.summary.providerSubset, { used: [named], savedNotUsed: [other] });
    assert.ok(ran.summary.lanes.length > 0, ran.output);
    for (const lane of ran.summary.lanes) assert.equal(lane.provider, named, ran.output);
    // Its next command keeps the narrowing: a novelty check on the one provider, or a run naming it.
    assert.ok(ran.summary.next, ran.output);
    assert.match(
      ran.summary.next,
      new RegExp(`^ch (?:novelty \\S+ --formalizer ${named}|run CH-\\d+ --provider ${named}|login)$`),
      ran.output
    );
    // The service's plan records the saved provider it did not route; that is not called unavailable.
    assert.doesNotMatch(ran.output, /Not available any more/);
    assert.ok((await c.native.audits()).length > audited);
    // Nothing was saved: the account is set up as before, on this machine and on the service.
    const after = (await c.accounts.active())!.settings;
    assert.deepEqual(
      [after.preferences.providers, after.preferences.defaultProvider, after.revision],
      [before.preferences.providers, before.preferences.defaultProvider, before.revision]
    );

    // Setup finished inline for a narrowed go (the terms accepted again) checks only the named provider's harness: one
    // not installed stops before anything is saved, naming the saved one installed here.
    const renew = async () => {
      const account = (await c.accounts.active())!;
      await c.accounts.update(account.accountId, { disclosures: { ...account.disclosures, contribution: null } });
    };
    await renew();
    const native = (root: string) =>
      Object.assign(Object.create(c.native.native(root)), {
        harnessStatus: async (provider: 'openai' | 'anthropic') =>
          provider === named ? { installed: false } : { installed: true, version: '2.1.314' },
      });
    const narrowedRenew = { kind: 'go', path: null, yes: true, json: true, acceptTerms: true } as const;
    const missing = await c.run(
      { ...narrowedRenew, providers: [named] },
      { native, harnessRunner: async () => assert.fail('--yes installs nothing') },
      { terminal: false }
    );
    assert.equal(missing.code, EXIT.setup, missing.output);
    assert.match(
      missing.output,
      new RegExp(
        `${label[named]} is chosen, but its harness is not installed on this machine \\(installed here: ${label[other]}\\)\\. Install it, or name only providers installed here; nothing was saved\\. Nothing was started\\.`
      )
    );
    const missingSummary = JSON.parse(missing.output.trimEnd().split('\n').at(-1)!);
    assert.deepEqual(missingSummary.providers, [{ provider: other, label: label[other] }]);
    const unchanged = (await c.accounts.active())!;
    assert.deepEqual([unchanged.settings, unchanged.disclosures.contribution], [after, null]);
    // With it installed, the inline setup saves the settings as they were and spends nothing on the provider left
    // out (no model-access check of Anthropic for an OpenAI-only go).
    const renewed = await c.run({ ...narrowedRenew, providers: ['openai'] }, {}, { terminal: false });
    assert.equal(renewed.code, EXIT.ok, renewed.output);
    assert.doesNotMatch(renewed.output, /your Claude plan includes/);
    const resaved = (await c.accounts.active())!.settings;
    assert.deepEqual(
      [resaved.preferences.providers, resaved.preferences.defaultProvider],
      [before.preferences.providers, before.preferences.defaultProvider]
    );

    // Set up with one provider, naming the other stops: none is added, and the summary says what is installed here.
    const one = await c.run(
      { kind: 'setup' },
      {
        setupPrompts: {
          ...setupAnswers,
          select: async (question, _options, initial) =>
            question === 'access' ? ['openai:subscription'] : [...initial],
        },
      }
    );
    assert.equal(one.code, EXIT.ok, one.output);
    const stopped = await summarized({ kind: 'go', path: null, yes: true, json: true, providers: ['anthropic'] });
    assert.equal(stopped.code, EXIT.setup, stopped.output);
    assert.match(
      stopped.output,
      /This machine is set up to use OpenAI\. Installed here: OpenAI\. Name only providers it is set up to use \(naming some of them uses only those, for this command\), or run ch setup to change which providers ColdHarvest uses\. Nothing was started\./
    );
    assert.deepEqual(
      [stopped.summary.outcome, stopped.summary.action, stopped.summary.providers],
      ['needs_provider', 'ask_human', [{ provider: 'openai', label: 'OpenAI', installedHere: true }]]
    );
    assert.deepEqual(
      (await c.accounts.active())!.settings.preferences.providers.map(({ provider }) => provider),
      ['openai']
    );
  });
});

test('#192: go --yes never drops a provider the person named: one not installed stops setup with nothing saved', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' }, {}, { terminal: false });
    const before = (await c.accounts.active())!.settings;
    // Codex is not installed here; Claude Code is.
    const native = (root: string) =>
      Object.assign(Object.create(c.native.native(root)), {
        harnessStatus: async (provider: 'openai' | 'anthropic') =>
          provider === 'openai' ? { installed: false } : { installed: true, version: '2.1.314' },
      });
    const ran: string[][] = [];
    const runner = async (argv: readonly string[]) => (ran.push([...argv]), { code: 0, error: null });
    const both = {
      kind: 'go',
      path: null,
      yes: true,
      json: true,
      acceptTerms: true,
      providers: ['openai', 'anthropic'],
    } as const;
    for (const attempt of [1, 2]) {
      const stopped = await c.run(both, { native, harnessRunner: runner }, { terminal: false });
      assert.equal(stopped.code, EXIT.setup, stopped.output);
      assert.match(
        stopped.output,
        /OpenAI is chosen, but its harness is not installed on this machine \(installed here: Anthropic\)\. Install it, or run ch setup to choose again\. Nothing was started\./
      );
      const summary = JSON.parse(stopped.output.trimEnd().split('\n').at(-1)!);
      assert.deepEqual(
        [summary.outcome, summary.action, summary.next],
        ['needs_provider', 'ask_human', null],
        `${attempt}`
      );
      assert.deepEqual(summary.providers, [{ provider: 'anthropic', label: 'Anthropic' }]);
      // The acceptance this command carried was not kept either, and nothing offers to give it for the person.
      assert.match(summary.message, /Their acceptance of the terms was not saved either/);
      assert.doesNotMatch(stopped.output, /accept-terms/);
      // Nothing was installed, saved or started: the same command stops the same way again.
      const account = (await c.accounts.active())!;
      assert.deepEqual([ran, account.settings, account.disclosures.contribution], [[], before, null]);
      assert.equal(await c.newest(), undefined);
    }
  });
});

test('#192 (go-v2.61): a start without a terminal says so, and while the operator closes those it is refused in the service’s words', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    const store = f.store as {
      access?: { prelaunch: boolean; signupsPaused: boolean; nonInteractiveClosed?: boolean };
    };
    store.access = { prelaunch: false, signupsPaused: false, nonInteractiveClosed: true };
    // The API reads its site access when it is served, as a hosted one reads its configuration.
    await f.restart();
    const refused = await c.run({ kind: 'go', path: null, json: true });
    assert.equal(refused.code, EXIT.setup, refused.output);
    assert.match(
      refused.output,
      /isn't accepting runs started without a terminal right now\. Run ch in a terminal\. Nothing was started\.\n/
    );
    // `--json`: the summary, the last line, names the refusal.
    const summary = JSON.parse(refused.output.trimEnd().split('\n').at(-1)!);
    assert.deepEqual(
      [summary.outcome, summary.refusal, summary.identity],
      [
        'refused',
        {
          code: 'NONINTERACTIVE_CLOSED',
          message: "ColdHarvest isn't accepting runs started without a terminal right now. Run ch in a terminal.",
        },
        'account',
      ]
    );
    // The start was sent marked as one without a terminal, was refused, and allocated nothing.
    const rejected = await c.newest();
    assert.deepEqual(
      [rejected.startRejected, (rejected.startRequest as { interaction?: string }).interaction, rejected.workflow],
      [true, 'non_interactive', null]
    );
    assert.equal(await f.collection('runs').countDocuments({ ownerParticipantId: f.account.participant.id }), 0);
  });
});

test('#192: a machine that cannot start the Codex sandbox runs that solve without computation and says so', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    // Bubblewrap cannot build its network namespace here, as in a Docker container; Claude Code's sandbox starts.
    c.native.state.scenario = (task) => {
      const scenario = roleScenario(task);
      if (task.profile.role !== 'solve' || task.profile.model.provider !== 'openai') return scenario;
      // Without the sandbox the solve is an inline solve: it answers with the result itself, and with no files to
      // cite, its findings name none.
      const captured = scenario.research as { result: { findings: Record<string, unknown>[] } };
      const research = {
        ...captured.result,
        findings: captured.result.findings.map((finding) => ({ ...finding, evidencePaths: [] })),
      };
      return { ...scenario, sandboxMode: 'namespace_refused', execCommands: [], research, submissions: [research] };
    };
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    assert.match(
      go.output,
      /OpenAI solve · runs without computation: this machine cannot start the computation sandbox \(Codex [^\n]+: missing or mismatched native sandbox startup \(codex sandbox\)\)\. The sandbox is never skipped; the run records no computation\./
    );
    assert.equal((go.output.match(/runs without computation/g) ?? []).length, 1, go.output);
    assert.match(go.output, /Solving · OpenAI: returned\n/);
    assert.doesNotMatch(go.output, /OpenAI solve: stopped/);
    assert.match(go.output, /Computation:? +none for the OpenAI solve \(sandbox unavailable on this machine\)/);
    // The OpenAI solve is delivered with no computation record; the Claude solve computed as usual.
    const observations = await f.server
      .launchCollection(f.store, 'execution_observations')
      .find({ role: 'solve' })
      .toArray();
    assert.deepEqual(observations.map((o: any) => [o.provider, o.counts.commands === null]).sort(), [
      ['anthropic', false],
      ['openai', true],
    ]);
    // go-v2.60: the delivered observation says why, and the service marks that one execution for the run page.
    const marked = await f.server.launchCollection(f.store, 'run_events').find({ kind: 'computation_off' }).toArray();
    assert.deepEqual(
      marked.map((event: any) => event.executionId),
      observations.filter((o: any) => o.provider === 'openai').map((o: any) => o.executionId)
    );
    // The bwrap refusal was found by one readiness check, never by the solve itself: no computation sandbox ran.
    const sandboxes = (await c.native.audits()).filter((row) => row.kind === 'sandbox' && row.profile);
    assert.equal(sandboxes.length, 1);
  });
});

test('an interrupt whose delivery fails reports the retained receipt, and resume delivers it', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const formerCwd = path.join(f.scratch, 'old-wsl-attempt');
    await fs.mkdir(formerCwd);
    c.place.cwd = formerCwd;
    c.native.state.scenario = () => ({ mode: 'hang' });
    // The participant interrupts the running scout, and the service cannot be told what it left.
    const interrupt = new AbortController();
    const interrupting: LaunchOptions['executor'] = (task, root) => {
      const inner = c.native.executor(task, root);
      return {
        ...inner,
        dispatchLaunch: (...args: Parameters<typeof inner.dispatchLaunch>) => {
          setTimeout(() => interrupt.abort(), 500);
          return inner.dispatchLaunch(...args);
        },
      };
    };
    f.failBefore((exchange) => exchange.method === 'POST' && /\/(complete|failure)$/.test(exchange.path));
    const go = await c.run(
      { kind: 'go', path: null },
      { executor: interrupting, signal: AbortSignal.any([interrupt.signal, f.signal]) }
    );
    c.place.cwd = f.scratch;
    f.failBefore(null);
    assert.equal(go.code, EXIT.interrupted, go.output);
    // The stopped call left a receipt, which the journal names: it is retained, not "no known outcome".
    assert.match(go.output, /1 provider receipt is retained on this machine and not yet delivered/);
    assert.doesNotMatch(go.output, /no known outcome/);
    assert.doesNotMatch(go.output, /Completed work was delivered/);
    c.native.state.scenario = roleScenario;
    if (process.platform === 'linux') {
      c.env.WSL_DISTRO_NAME = 'Fixture';
      let mounted = formerCwd;
      const readFile = fs.readFile;
      const stub = t.mock.method(fs, 'readFile', (...args: Parameters<typeof fs.readFile>) => {
        if (args[0] !== '/proc/self/mountinfo') return readFile(...args);
        const mount = mounted.replaceAll(' ', '\\040');
        return Promise.resolve('1 0 8:1 / / rw - ext4 /dev/sda rw\n2 1 0:72 / ' + mount + ' rw - drvfs C: rw');
      });
      syncBuiltinESMExports();
      try {
        const calls = (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
        const { workspace, invocationId } = await c.latest();
        const accountId = (await c.accounts.active())!.accountId;
        mounted = path.join(
          path.dirname(launchJournalRoot(c.env)),
          'launch-work',
          accountId,
          invocationId,
          'evidence',
          accountId,
          invocationId,
          'blobs'
        );
        assert.ok((await fs.stat(mounted)).isDirectory());
        for (const command of [{ kind: 'resume' }, { kind: 'check' }] as const) {
          const blocked = await c.run(command);
          assert.equal(blocked.code, EXIT.setup, blocked.output);
          assert.match(blocked.output, /private files must live on the WSL Linux filesystem/);
        }
        assert.ok((await c.latest()).executions.every((execution) => execution.delivered === null));
        mounted = formerCwd;
        const retained = await c.run({ kind: 'resume' });
        assert.equal(retained.code, EXIT.setup, retained.output);
        assert.match(retained.output, /Saved provider receipts were delivered/);
        assert.match(retained.output, /OpenAI scout: stopped \(participant_interrupted\)\./);
        assert.ok((await c.latest()).executions.some((execution) => execution.delivered !== null));
        assert.deepEqual((await c.latest()).workspace, workspace);
        assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, calls);
      } finally {
        stub.mock.restore();
        syncBuiltinESMExports();
        delete c.env.WSL_DISTRO_NAME;
      }
    }
    const resumed = await c.run({ kind: 'resume' });
    assert.doesNotMatch(resumed.output, /could not be delivered|nothing is retained/);
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    if (process.platform !== 'linux')
      assert.match(resumed.output, /OpenAI scout: stopped \(participant_interrupted\)\./);
    assert.match(resumed.output, ended);
  });
});

// #92 B2: a target shown as a short card still has its exact statement on screen when the command ends without a
// results folder, however it ends.
test('an interrupt after the target was revealed still shows its exact statement', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    c.native.state.scenario = (task) => (task.profile.role === 'solve' ? { mode: 'hang' } : roleScenario(task));
    const interrupt = new AbortController();
    const interrupting: LaunchOptions['executor'] = (task, root) => {
      const inner = c.native.executor(task, root);
      return {
        ...inner,
        dispatchLaunch: (...args: Parameters<typeof inner.dispatchLaunch>) => {
          if (task.profile.role === 'solve') setTimeout(() => interrupt.abort(), 500);
          return inner.dispatchLaunch(...args);
        },
      };
    };
    const go = await c.run(
      { kind: 'go', path: null },
      { executor: interrupting, signal: AbortSignal.any([interrupt.signal, f.signal]) }
    );
    assert.equal(go.code, EXIT.interrupted, go.output);
    assert.match(
      go.output,
      /Full text: saved as target\.md in the results folder; if no folder can be written, shown here when the command\s+ends/
    );
    // The interrupted solves were delivered as stopped; then the statement, and (#164) the next step as the last line.
    const fallback = go.output.indexOf('The selected target, as no results folder holds its target.md:');
    assert(fallback > go.output.indexOf('Solving · stopped'), go.output);
    assert(go.output.indexOf('Exact statement:') > fallback, go.output);
    assert.equal((go.output.match(/Exact statement:/g) ?? []).length, 1);
    assert.equal(
      go.output.trimEnd().split('\n').at(-1),
      'Stopped. Your work is saved: run ch resume to continue, or ch close to end it.'
    );
  });
});

test('#164: a sign-in that ends during a solve says the next step last, after the selected target', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    let expired = false;
    const go = await c.run(
      { kind: 'go', path: null },
      {
        executor: (task, root) => {
          const inner = c.native.executor(task, root);
          return {
            ...inner,
            // The session ends while the solve's provider is running; the provider still returns.
            dispatchLaunch: async (...args) => {
              const outcome = await inner.dispatchLaunch(...args);
              if (task.profile.role === 'solve' && !expired) {
                expired = true;
                await f.collection('sessions').updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
                f.advance(1000);
              }
              return outcome;
            },
          };
        },
      }
    );
    assert.equal(go.code, EXIT.setup, go.output);
    const fallback = go.output.indexOf('The selected target, as no results folder holds its target.md:');
    assert(fallback >= 0, go.output);
    assert.equal(
      go.output.trimEnd().split('\n').at(-1),
      'Your sign-in ended. Finished provider work is saved on this machine. Run ch login, then ch resume: it delivers that work and continues, and nothing is redone or paid for twice.'
    );
  });
});

test('a decision cancelled after it took the lease again gives the lease back', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const text = { ...later, targetText: async () => 'Synthetic target text.' };
    await c.run({ kind: 'target' }, { prompts: text });
    const confirm = { ...later, confirmTarget: async () => 'confirm' as const };
    // Ctrl+C as the confirmation is sent: the lease was taken again for it just before.
    const interrupt = new AbortController();
    const leases: string[] = [];
    const cancelling: NonNullable<LaunchOptions['httpClient']> = {
      request: (url, message, signal) => {
        if (message.method === 'POST' && url.pathname.endsWith('/resume')) leases.push(url.pathname);
        if (message.method === 'POST' && url.pathname.endsWith('/target-confirmation')) interrupt.abort();
        return f.http.request(url, message, signal);
      },
    };
    const cancelled = await c.run(
      { kind: 'resume' },
      { prompts: confirm, httpClient: cancelling, signal: AbortSignal.any([interrupt.signal, f.signal]) }
    );
    assert.equal(cancelled.code, EXIT.interrupted, cancelled.output);
    assert(leases.length >= 1);
    assert.equal((await c.latest()).workflow!.lease, null);
    // At once, with no lease left to lapse: the next command is not told the work is active elsewhere.
    const next = await c.run({ kind: 'resume' }, { prompts: confirm });
    assert.doesNotMatch(next.output, /active elsewhere/);
    assert.equal(next.code, EXIT.ok, next.output);
    assert.match(next.output, ended);
  });
});

test('a choice refused only because the work is active elsewhere ends as busy, after one question', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    // The resolver returns an answer the contract refuses: the target waits on Restart or Withdraw.
    c.native.state.scenario = (task: LaunchTask) => {
      const research = roleScenario(task).research as Record<string, unknown>;
      return { research: { ...research, outcome: 'ambiguous' } };
    };
    const text = { ...later, targetText: async () => 'Synthetic target text.' };
    const failed = await c.run({ kind: 'target' }, { prompts: text });
    assert.match(failed.output, /The target resolver failed and produced no proposal\./);
    // The service answers the Restart as it does while another attempt holds the target.
    const active: NonNullable<LaunchOptions['httpClient']> = {
      request: async (url, message, signal) =>
        message.method === 'POST' && url.pathname.endsWith('/target-restart')
          ? refusal(409, 'WORKFLOW_ACTIVE')
          : f.http.request(url, message, signal),
    };
    let asked = 0;
    const restart: LaunchPrompts = { ...later, restartOrWithdraw: async () => (asked++, 'restart') };
    const busy = await c.run({ kind: 'resume' }, { prompts: restart, httpClient: active });
    assert.equal(asked, 1, busy.output);
    assert.equal(busy.code, EXIT.setup, busy.output);
    assert.match(busy.output, /That choice was not applied because this work is active elsewhere/);
    assert.match(busy.output, /This work is active elsewhere .* Try ch resume shortly\./);
    // Nothing was decided: the target still waits, and Withdraw ends it without a provider call.
    const calls = (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    const withdrawn = await c.run(
      { kind: 'resume' },
      { prompts: { ...later, restartOrWithdraw: async () => 'withdraw' } }
    );
    assert.equal(withdrawn.code, EXIT.ok, withdrawn.output);
    assert.match(withdrawn.output, /Attempt closed: you withdrew the target request before a target was confirmed\./);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, calls);
  });
});

test('a leased choice refused because the work is active elsewhere gives its lease back', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    const text = { ...later, targetText: async () => 'Synthetic target text.' };
    await c.run({ kind: 'target' }, { prompts: text });
    const confirm = { ...later, confirmTarget: async () => 'confirm' as const };
    // The confirmation takes the lease again and is then refused: another attempt holds the target.
    const active: NonNullable<LaunchOptions['httpClient']> = {
      request: async (url, message, signal) =>
        message.method === 'POST' && url.pathname.endsWith('/target-confirmation')
          ? refusal(409, 'WORKFLOW_ACTIVE')
          : f.http.request(url, message, signal),
    };
    const busy = await c.run({ kind: 'resume' }, { prompts: confirm, httpClient: active });
    assert.equal(busy.code, EXIT.setup, busy.output);
    assert.match(busy.output, /That choice was not applied because this work is active elsewhere/);
    assert.equal((await c.latest()).workflow!.lease, null);
    // At once, with no lease left to lapse: the next command is asked again and continues.
    const next = await c.run({ kind: 'resume' }, { prompts: confirm });
    assert.doesNotMatch(next.output, /active elsewhere/);
    assert.equal(next.code, EXIT.ok, next.output);
    assert.match(next.output, ended);
  });
});

test('seed runs an admin collection when the service authorizes it, and says so when it does not', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    // The service refuses the collection: the cached capability flag never decides this.
    const forbidden: NonNullable<LaunchOptions['httpClient']> = {
      request: async (url, message, signal) =>
        message.method === 'POST' && url.pathname === '/v2/admin/scout-collections'
          ? refusal(403, 'FORBIDDEN', 'Local research request failed (FORBIDDEN).')
          : f.http.request(url, message, signal),
    };
    const refused = await c.run({ kind: 'seed', count: 1 }, { httpClient: forbidden });
    assert.equal(refused.code, EXIT.connectivity, refused.output);
    // C2: the service's generic words (as the pinned server sends them) say less than this client's own.
    assert.match(refused.output, /The service did not authorize this admin operation\. Nothing was started\./);
    assert.doesNotMatch(refused.output, /request failed/);
    assert.match(refused.output, /Request ID: 00000000-0000-4000-8000-0000000000aa/);
    assert.equal((await c.newest()).startRejected, true);
    assert.equal((await c.native.audits()).length, 0);
    // #156: a throttled start says the service's words and when to try again; nothing starts.
    const throttled: NonNullable<LaunchOptions['httpClient']> = {
      request: async (url, message, signal) => {
        if (!(message.method === 'POST' && url.pathname === '/v2/admin/scout-collections'))
          return f.http.request(url, message, signal);
        const reply = refusal(429, 'RATE_LIMITED', 'Too many research requests. Retry later.');
        const body = JSON.parse(new TextDecoder().decode(reply.body));
        body.error.retryAfterSeconds = 3552;
        return { ...reply, body: new TextEncoder().encode(JSON.stringify(body)) };
      },
    };
    const slowed = await c.run({ kind: 'seed', count: 1 }, { httpClient: throttled });
    assert.equal(slowed.code, EXIT.connectivity, slowed.output);
    assert.match(
      slowed.output,
      /Too many research requests\. Retry later\. Nothing was started\. Try again in about 60 minutes\./
    );
    assert.equal((await c.newest()).startRejected, true);
    // The development account is an admin on the real service: one collection cycle, one screen, no solve.
    const seed = await c.run({ kind: 'seed', count: 1 });
    assert.equal(seed.code, EXIT.ok, seed.output);
    assert.match(
      seed.output,
      /Quick screening…\nQuick screening · OpenAI: working\n(?:Quick screening · OpenAI: working · 1 search\n)?Quick screening · OpenAI: returned\n/
    );
    assert.match(seed.output, /Collection complete\.\nCycles: 1 of 1\n/);
    assert.equal((await c.latest()).workflow!.calls.dispatches, 1);
    assert.doesNotMatch(seed.output, /Attempt|Result:/);
    const entry = await c.latest();
    assert.deepEqual([entry.command, entry.count, entry.workflow!.status], ['seed', 1, 'completed']);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 1);
  });
});

test('R2 (go-v2.36): admin recritique reviews a stored result again and shows its verdict; refusals are plain', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    const result = (await f.collection('results').findOne({ adoption: 'adopted' }))!;
    const resultRevisionId = String(result._id);
    // Its review is withdrawn, as if every critique had failed: nothing stands for the result.
    await f.collection('critique_reviews').deleteMany({ resultId: result._id });
    const dispatched = (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    const again = await c.run({ kind: 'recritique', resultRevisionId });
    assert.equal(again.code, EXIT.ok, again.output);
    assert.match(again.output, /Re-critique complete\./);
    assert.match(again.output, /\nVerdict: (?:the critic|the critique|no review)/);
    assert.match(again.output, /\nCritic: (?:OpenAI|Anthropic) /);
    assert.doesNotMatch(again.output, /\nResults: |\nNext: /);
    const entry = await c.latest();
    assert.deepEqual(
      [entry.command, entry.workflow!.command, entry.workflow!.status],
      ['recritique', 'recritique', 'completed']
    );
    assert.equal(entry.workflow!.runId, null);
    assert.equal(entry.destination, null);
    // One critique session, and nothing else, was dispatched.
    const audits = (await c.native.audits()).filter((row) => row.kind === 'dispatch');
    assert.equal(audits.length, dispatched + 1);
    // The review now stands: another is refused in plain words, before any provider call.
    const twice = await c.run({ kind: 'recritique', resultRevisionId });
    assert.equal(twice.code, EXIT.usage, twice.output);
    assert.match(twice.output, /This result cannot be re-critiqued\./);
    assert.doesNotMatch(twice.output, /INVALID_TRANSITION/);
    // A participant without the admin role is told so.
    const row = (await f.collection('participants').findOne({ handleKey: { $exists: true } }))!;
    await f.collection('participants').updateOne({ _id: row._id }, { $set: { roles: ['participant'] } });
    const refused = await c.run({ kind: 'recritique', resultRevisionId });
    assert.equal(refused.code, EXIT.setup, refused.output);
    assert.match(refused.output, /Re-critique is for admins, and this account is not one\. Nothing was started\./);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, dispatched + 1);
  });
});

test('the route check is offered at a start, runs once per subscription route and is remembered (R7c)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    // Before any attempt the routes are not known: nothing is checked and no provider is called.
    const early = await c.run({ kind: 'check' });
    assert.equal(early.code, EXIT.ok, early.output);
    assert.match(early.output, /No attempt has been started from this machine/);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
    // A first start says no check has passed yet and offers it; declined, the attempt simply runs.
    const declined = await c.run({ kind: 'go', path: null });
    assert.equal(declined.code, EXIT.ok, declined.output);
    assert.match(declined.output, /Since the route check last passed: no route check has passed on this machine yet\./);
    assert.match(declined.output, /The route check was not run\. ch check runs it at any time\./);
    assert.match(declined.output, ended);
    const before = (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    // `check` runs one small task on each subscription route of that plan: two frontier, two screen routes, and
    // (K3, go-v2.28) the scout's own medium-effort route. The synthetic policy also serves the prior-resolution screen
    // there, so that route is checked with the screen's task (the most telling role first, route-check.ts).
    const checked = await c.run({ kind: 'check' });
    assert.equal(checked.code, EXIT.ok, checked.output);
    assert.match(
      checked.output,
      /Route check: 5 subscription routes, one small task each\. This calls the providers\./
    );
    assert.match(checked.output, /Checking OpenAI synthetic-openai \(medium\) with a prior-resolution screen task…/);
    assert.equal((checked.output.match(/with a prior-resolution screen task…/g) ?? []).length, 3);
    assert.equal((checked.output.match(/with a solve preparation task…/g) ?? []).length, 2);
    assert.doesNotMatch(checked.output, /with a scout task…/);
    assert.equal((checked.output.match(/: passed/g) ?? []).length, 5, checked.output);
    // The synthetic models are not in the price table: without a spend limit the check goes on. #179 W8l: a
    // participant's check says what passed, and no amounts.
    assert.equal((checked.output.match(/: passed\./g) ?? []).length, 5, checked.output);
    assert.doesNotMatch(checked.output, /Route check spend|\$\d/);
    assert.match(checked.output, /The route check passed on the tested subscription routes\./);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, before + 5);
    // Nothing changed since: the next start says nothing about the check.
    const target = (await c.latest()).workflow!.selection!.targetId;
    const quiet = await c.run({ kind: 'run', target, fresh: false });
    assert.equal(quiet.code, EXIT.ok, quiet.output);
    assert.doesNotMatch(quiet.output, /route check/i);
    // #179: this service stages no publication lane, which an administrator (only one gets past the refusal) is told
    // plainly, before anything else is read, asked or dispatched.
    const dispatched = (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    const unstaged = await c.run({ kind: 'publish' });
    assert.equal(unstaged.code, EXIT.setup, unstaged.output);
    assert.match(unstaged.output, /\nch publish isn't set up on this server\.\n/);
    assert.doesNotMatch(unstaged.output, /POLICY_UNAVAILABLE|Local service error/);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, dispatched);
  });
});

test('a mixed plan names unchecked API-key routes and checks only subscription routes', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const key = 'sk-SYNTHETIC-NATIVE-claude';
      const native = await providerNatives(
        f.scratch,
        (task) => ({
          ...roleScenario(task),
          nativeApiKey: task.profile.model.mode === 'api_key',
        }),
        () => key
      );
      const c = await client(f, f.scratch, native);
      await c.run({ kind: 'login' });
      assert.equal(
        (
          await c.run(
            { kind: 'setup' },
            {
              setupPrompts: {
                ...setupAnswers,
                mode: async (provider) => (provider === 'anthropic' ? 'api_key' : 'subscription'),
                key: async () => key,
              },
            }
          )
        ).code,
        EXIT.ok
      );
      const started = await c.run({ kind: 'go', path: null });
      assert.ok((await c.latest())?.workflow, started.output);

      const checkedModes: string[] = [];
      const checked = await c.run(
        { kind: 'check' },
        {
          native: (root) => {
            const executor = native.native(root);
            const prepare = executor.prepareLaunch.bind(executor);
            executor.prepareLaunch = (...args) => {
              checkedModes.push(args[0].task.model.mode);
              return prepare(...args);
            };
            return executor;
          },
        }
      );
      assert.equal(checked.code, EXIT.ok, checked.output);
      assert.match(checked.output, /API-key routes skipped: Anthropic [^\n]+ \([^)]+\)/);
      assert.match(checked.output, /passed on the tested subscription routes/);
      assert.doesNotMatch(checked.output, /passed on every route/);
      assert.ok(checkedModes.length > 0);
      assert.deepEqual([...new Set(checkedModes)], ['subscription']);
    },
    {
      routes: [
        { provider: 'openai', mode: 'subscription' },
        { provider: 'anthropic', mode: 'api_key' },
      ],
    }
  );
});

test('a route check that fails at a start leaves the attempt paused with nothing run, and resume continues it', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const accept = { ...later, routeCheck: async () => true };
    // Use a disposable Linux folder and emulate a Windows mount after pausing.
    const formerCwd = path.join(f.scratch, 'old-attempt');
    await fs.mkdir(formerCwd);
    c.place.cwd = formerCwd;
    // The prior-resolution screen's model returns an output its schema refuses, on each of the three routes checked
    // with that task (both screen routes and the scout's, which also serves the screen).
    const failing = await c.run(
      { kind: 'go', path: null },
      {
        prompts: accept,
        native: (root) => {
          const executor = c.native.native(root);
          const answer = executor.answer;
          executor.answer = (role, context) => (role === 'novelty' ? { kind: 'novelty' } : answer(role, context));
          return executor;
        },
      }
    );
    c.place.cwd = f.scratch;
    assert.equal(failing.code, EXIT.setup, failing.output);
    assert.match(failing.output, /did not pass \(invalid_output/);
    assert.equal((failing.output.match(/did not pass \(invalid_output/g) ?? []).length, 3);
    assert.match(failing.output, /The route check did not pass on 3 of 5 routes\./);
    assert.match(failing.output, /The attempt has started and is paused; no model has worked on it\./);
    // Only the check's own tasks called a provider; the attempt is paused under no lease.
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 5);
    const paused = (await c.latest()).workflow!;
    assert.deepEqual([paused.status, paused.lease], ['paused', null]);
    // #57: before the scout, an Intel Mac resumes nothing: no lease, no scout, the attempt stays paused.
    const intel = await c.run({ kind: 'resume' }, { platform: 'darwin', arch: 'x64' });
    assert.equal(intel.code, EXIT.setup, intel.output);
    assert.match(intel.output, /Solves need Linux, WSL2, or Apple silicon macOS/);
    assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 5);
    assert.deepEqual([(await c.latest()).workflow?.status, (await c.latest()).workflow?.lease], ['paused', null]);
    if (process.platform === 'linux') {
      c.env.WSL_DISTRO_NAME = 'Fixture';
      const readFile = fs.readFile;
      const stub = t.mock.method(fs, 'readFile', (...args: Parameters<typeof fs.readFile>) => {
        if (args[0] !== '/proc/self/mountinfo') return readFile(...args);
        const mount = formerCwd.replaceAll(' ', '\\040');
        // #114: receipt-only resume never opens route checks, so their storage on a drive mount does not stop it.
        const routeChecks = path.join(path.dirname(launchJournalRoot(c.env)), 'route-checks').replaceAll(' ', '\\040');
        return Promise.resolve(
          '1 0 8:1 / / rw - ext4 /dev/sda rw\n2 1 0:72 / ' +
            mount +
            ' rw - drvfs C: rw\n3 1 0:73 / ' +
            routeChecks +
            ' rw - drvfs D: rw'
        );
      });
      syncBuiltinESMExports();
      try {
        const beforeSync = f.exchanges.length;
        const sync = await c.run({ kind: 'sync', path: null });
        assert.equal(sync.code, EXIT.setup, sync.output);
        assert.match(sync.output, /WSL Linux filesystem/);
        assert.doesNotMatch(sync.output, /Run index rebuilt/);
        assert.equal(f.exchanges.length, beforeSync, 'blocked sync does not refresh the session or reconcile');
        const blocked = await c.run({ kind: 'resume' });
        assert.equal(blocked.code, EXIT.setup, blocked.output);
        assert.match(blocked.output, /WSL Linux filesystem/);
        assert.match(blocked.output, /keeps its recorded results location/);
        assert.doesNotMatch(blocked.output, /private files must live/);
        assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 5);
        const retained = await c.latest();
        assert.deepEqual(
          [retained.workflow?.status, retained.workflow?.lease, retained.workspace],
          ['paused', null, null]
        );
      } finally {
        stub.mock.restore();
        syncBuiltinESMExports();
        delete c.env.WSL_DISTRO_NAME;
      }
    }
    // `resume` continues the attempt without asking again; a passing check at the next start is recorded.
    const resumed = await c.run({ kind: 'resume' });
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.match(resumed.output, ended);
    assert.doesNotMatch(resumed.output, /route check/i);
    const next = await c.run({ kind: 'go', path: null }, { prompts: accept });
    assert.equal(next.code, EXIT.ok, next.output);
    assert.match(next.output, /The route check passed on the tested subscription routes\./);
    assert.match(next.output, ended);
  });
});

test('a route check stops at its spend limit and when a route cannot be measured, and records no pass (R7f)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const dispatches = async () => (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    const before = await dispatches();
    // A limit that is not an amount is never no limit: nothing is called.
    c.env.COLDHARVEST_CHECK_LIMIT_USD = 'ten';
    const mistyped = await c.run({ kind: 'check' });
    assert.equal(mistyped.code, EXIT.setup, mistyped.output);
    assert.match(mistyped.output, /COLDHARVEST_CHECK_LIMIT_USD is not an amount in dollars/);
    assert.equal(await dispatches(), before);
    // CH-74 shape: the reviewer performed 19 fetches and four searches before terminal usage
    // went missing. These events are possible only after dispatch; a watchdog would be too late.
    const tools = [...Array<string>(19).fill('fetch'), ...Array<string>(4).fill('search')];
    const observed: string[] = [];
    const unboundedReview = (root: string) => {
      const adapter = c.native.native(root);
      const dispatch = adapter.dispatchLaunch.bind(adapter);
      adapter.dispatchLaunch = (...args) => {
        observed.push(...tools);
        return dispatch(...args);
      };
      return adapter;
    };
    for (const amount of ['0.25', '10']) {
      c.env.COLDHARVEST_CHECK_LIMIT_USD = amount;
      const refused = await c.run({ kind: 'check' }, { native: unboundedReview });
      assert.equal(refused.code, EXIT.setup, refused.output);
      assert.match(refused.output, /Codex CLI has no enforceable API-equivalent spend ceiling/);
      assert.match(refused.output, /Claude Code has no enforceable API-equivalent spend ceiling/);
      assert.match(refused.output, /stopped after 0 of 5 routes/);
      assert.deepEqual(observed, []);
      assert.equal(await dispatches(), before);
    }
    const mixed = await c.run(
      { kind: 'check' },
      {
        native: (root) => {
          const adapter = unboundedReview(root);
          adapter.checkSpendUpperBound = (provider) => (provider === 'openai' ? 650_000 : null);
          return adapter;
        },
      }
    );
    assert.match(mixed.output, /stopped after 0 of 5 routes/);
    assert.deepEqual(observed, []);
    assert.equal(await dispatches(), before);
    const reporting = (change: Record<string, unknown>) => (root: string) => {
      const executor = c.native.native(root);
      executor.checkSpendUpperBound = () => 650_000; // Entire fixed synthetic exchange.
      const dispatch = executor.dispatchLaunch.bind(executor);
      executor.dispatchLaunch = async (prepared, signal, events) => {
        const outcome = await dispatch(prepared, signal, events);
        await writeUsageReport(prepared.directory, change);
        return outcome;
      };
      return executor;
    };
    c.env.COLDHARVEST_CHECK_LIMIT_USD = '0.55';
    const tooDear = await c.run({ kind: 'check' }, { native: reporting({}) });
    assert.match(tooDear.output, /guaranteed reservation of \$0\.65/);
    assert.equal(await dispatches(), before);
    c.env.COLDHARVEST_CHECK_LIMIT_USD = '5';
    const unknown = await c.run({ kind: 'check' }, { native: reporting({ accounting: 'lower_bound' }) });
    assert.match(unknown.output, /usage ledger could not measure the spend of that route/);
    assert.equal(await dispatches(), before + 1);
    // Neither stopped check recorded anything: a start still says that no check has passed.
    const unrecorded = await c.run({ kind: 'go', path: null });
    assert.equal(unrecorded.code, EXIT.ok, unrecorded.output);
    assert.match(
      unrecorded.output,
      /Since the route check last passed: no route check has passed on this machine yet\./
    );
    // At a start, a limit that is not an amount is said before the question: the check is not offered,
    // and the attempt is not paused for it.
    const accept = { ...later, routeCheck: async () => true };
    c.env.COLDHARVEST_CHECK_LIMIT_USD = 'ten';
    const refused = await c.run({ kind: 'go', path: null }, { prompts: accept });
    assert.equal(refused.code, EXIT.ok, refused.output);
    assert.match(
      refused.output,
      /COLDHARVEST_CHECK_LIMIT_USD is not an amount in dollars \(for example 2\.50\), so the route check is not offered here\./
    );
    assert.match(refused.output, ended);
    // An accepted check that stops at its limit pauses the attempt and says that no route was found failing.
    c.env.COLDHARVEST_CHECK_LIMIT_USD = '0.25';
    const calls = await dispatches();
    const halted = await c.run({ kind: 'go', path: null }, { prompts: accept });
    assert.equal(halted.code, EXIT.setup, halted.output);
    assert.match(halted.output, /The route check stopped after 0 of 5 routes/);
    assert.match(
      halted.output,
      /No route was found failing: the check did not finish\. Run ch check again, or ch resume to continue without it\./
    );
    assert.doesNotMatch(halted.output, /Fix the route/);
    assert.equal(await dispatches(), calls);
    assert.deepEqual([(await c.latest()).workflow!.status, (await c.latest()).workflow!.lease], ['paused', null]);
    const continued = await c.run({ kind: 'resume' });
    assert.equal(continued.code, EXIT.ok, continued.output);
    assert.match(continued.output, ended);
    c.env.COLDHARVEST_CHECK_LIMIT_USD = '5';
    const ranBefore = await dispatches();
    // The same limit where the ledger measures every route: the check runs to its end under the limit,
    // each route is counted (351 micro-USD and one search each), and the pass is recorded.
    const measured = await c.run({ kind: 'check' }, { native: reporting({}) });
    assert.equal(measured.code, EXIT.ok, measured.output);
    assert.equal(
      (measured.output.match(/: passed; about \$0\.0[01] API-equivalent\./g) ?? []).length,
      5,
      measured.output
    );
    assert.match(measured.output, /Route check spend: about \$0\.0\d API-equivalent by the usage ledger\./);
    assert.match(measured.output, /The route check passed on the tested subscription routes\./);
    assert.equal(await dispatches(), ranBefore + 5);
    delete c.env.COLDHARVEST_CHECK_LIMIT_USD;
    // The stopped checks recorded nothing and the completed one did: the next start is quiet.
    const target = (await c.latest()).workflow!.selection!.targetId;
    const start = await c.run({ kind: 'run', target, fresh: false });
    assert.equal(start.code, EXIT.ok, start.output);
    assert.doesNotMatch(start.output, /route check/i);
    // A record that cannot be read is said and the check is offered, not passed over in silence.
    await fs.writeFile(routeCheckFile(path.dirname(launchAccountFile(c.env))), '{', { mode: 0o600 });
    const unreadable = await c.run({ kind: 'run', target, fresh: false });
    assert.equal(unreadable.code, EXIT.ok, unreadable.output);
    assert.match(
      unreadable.output,
      /Since the route check last passed: the record of the last route check cannot be read\./
    );
  });
});

test('#157: a start switches on a solver seed an earlier setup left off; a stale saved field never blocks it', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    const participant = () => f.collection('participants').findOne({ handleKey: { $exists: true } });
    assert.equal((await participant()).solverSeed, 'on', 'setup saves it on without asking');
    // An account whose earlier setup said No: its next start switches it on first.
    await f.collection('participants').updateOne({ _id: (await participant())._id }, { $set: { solverSeed: 'off' } });
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    assert.equal((await participant()).solverSeed, 'on');
    assert.equal((await c.newest()).startRequest!.settings.change, null, 'the start itself changes no settings');
    // With a saved field the registry retired, the switch may be refused; the start goes ahead either way.
    const parent = (await f.collection('fields').findOne({ key: 'synthetic-field' }))!;
    await f.collection('fields').insertOne({
      ...parent,
      _id: randomUUID(),
      key: 'synthetic-retired',
      label: 'Synthetic retired',
      aliases: [],
      lookupKeys: ['synthetic retired', 'synthetic-retired'],
      parentIds: [],
      status: 'retired',
    });
    await f.collection('participants').updateOne(
      { _id: (await participant())._id },
      {
        $set: { solverSeed: 'unset', fields: { selection: 'named', keys: ['synthetic-field', 'synthetic-retired'] } },
      }
    );
    const before = (await c.newest()).invocationId;
    const stale = await c.run({ kind: 'go', path: null });
    assert.equal(stale.code, EXIT.ok, stale.output);
    assert.notEqual((await c.newest()).invocationId, before, 'a new attempt started');
  });
});

test('#157 D: after ranking, go names the next candidate on one line and starts it without a question', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    c.native.state.scenario = (task) => {
      const scenario = roleScenario(task);
      if (task.profile.role !== 'scout') return scenario;
      const research = rankedScout(2);
      return { ...scenario, research, submissions: [research] };
    };
    let asked = 0;
    const go = await c.run(
      { kind: 'go', path: null },
      {
        nextCandidate: async () => {
          asked++;
          return 'start';
        },
      }
    );
    assert.equal(go.code, EXIT.ok, go.output);
    assert.equal(asked, 0, 'no question without --choose');
    // The startup names --choose once; the ranking's top pick is named and started.
    assert.equal(go.output.match(/To choose next time, use ch go --choose/g)?.length, 1, go.output);
    const workflow = (await c.latest()).workflow!;
    assert.equal(workflow.command, 'go');
    const target = await f.collection('targets').findOne({ _id: workflow.selection!.targetId });
    assert.equal(workflow.ranked!.candidates.find((candidate) => candidate.targetId === target._id)!.rank, 1);
    assert.match(go.output, new RegExp(`\\nNext: CH-${target.targetNo} ${target.title}\\n`));
    assert.match(go.output, ended);
    assert.doesNotMatch(go.output, /Show other candidates|Starting CH-\d+ instead/);
    assert.equal(await f.collection('workflows').countDocuments(), 1);
  });
});

test('#157: go --choose asks about the next candidate after ranking; another one closes the attempt and runs that one', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    // Every provider dispatch, by role, and whether the question had been answered by then.
    const dispatched: [string, boolean][] = [];
    c.native.state.scenario = (task) => {
      dispatched.push([task.profile.role, asked.length > 0]);
      const scenario = roleScenario(task);
      if (task.profile.role !== 'scout') return scenario;
      const research = rankedScout(2);
      return { ...scenario, research, submissions: [research] };
    };
    const asked: [{ rank: number; targetNo: number | null; title: string | null }[], number][] = [];
    // The GO is given a results path: the run that replaces it writes its folder there.
    const destination = path.join(f.scratch, 'chosen-results');
    const go = await c.run(
      { kind: 'go', path: destination, choose: true },
      {
        nextCandidate: async (candidates, nextRank) => {
          asked.push([[...candidates], nextRank]);
          return candidates.find((candidate) => candidate.rank !== nextRank)!.targetNo!;
        },
      }
    );
    assert.equal(go.code, EXIT.ok, go.output);
    // The scout ranked the fixture's seed inventory (#157: every GO does), and its two picks were promoted.
    assert.match(go.output, /Ranking 4 candidates…\n/);
    const promotions = await f.collection('inventory_promotions').find({}).toArray();
    assert.equal(promotions.length, 2);
    for (const promotion of promotions)
      assert.ok([1, 2, 3, 4].map(inventoryPartId).includes(promotion.partId), promotion.partId);
    // Asked once, after the ranking: the next candidate first in rank, the other with its catalog number.
    assert.equal(asked.length, 1);
    const [candidates, nextRank] = asked[0]!;
    assert.equal(nextRank, 1);
    assert.deepEqual(
      candidates.map((candidate) => candidate.rank),
      [1, 2]
    );
    // The question ("Next: CH-N") names promoted catalog targets with their inventory titles.
    for (const candidate of candidates) {
      assert.ok([1, 2, 3, 4].map(inventoryTitle).includes(candidate.title ?? ''), candidate.title ?? 'untitled');
      assert.equal(typeof candidate.targetNo, 'number');
    }
    const other = candidates[1]!.targetNo!;
    assert.match(go.output, new RegExp(`Starting CH-${other} instead\\.`));
    // #156 (B4): the closed GO reports first (its own card, with this command's time), and its choice is journaled.
    assert.match(go.output, new RegExp(`\\(this command\\)[\\s\\S]*Starting CH-${other} instead`));
    const goEntry = (await c.journal()).invocations.find((entry) => entry.command === 'go')!;
    assert.deepEqual([goEntry.switchTo, goEntry.asksNext], [other, true]);
    // With --choose the startup does not repeat the hint.
    assert.doesNotMatch(go.output, /To choose next time, use ch go --choose/);
    // The GO attempt closed before any work after its ranking; the run worked on the chosen target.
    const workflows = await f.collection('workflows').find({}).sort({ createdAt: 1 }).toArray();
    assert.deepEqual(
      workflows.map((workflow: { command: string; status: string }) => [workflow.command, workflow.status]),
      [
        ['go', 'closed'],
        ['run', 'completed'],
      ]
    );
    // Before the answer only the scout ran; everything after it is the run's.
    assert.deepEqual([...new Set(dispatched.filter(([, after]) => !after).map(([role]) => role))], ['scout']);
    assert.ok(dispatched.some(([, after]) => after));
    const target = await f.collection('targets').findOne({ _id: workflows[1].selection.targetId });
    assert.equal(target.targetNo, other);
    const runEntry = await c.newest();
    assert.equal(runEntry.command, 'run');
    assert.equal(runEntry.destination, destination);
    assert.ok((await fs.readdir(destination)).length > 0, 'the run wrote its results folder at the GO’s path');
    assert.match(go.output, ended);
    // Both entries retain the destination. Only the selected run can own the missing results folder.
    assert.equal(goEntry.destination, destination);
    assert.equal(goEntry.workflow!.runId, null);
    const calls = dispatched.length;
    await fs.rename(destination, destination + '.away');
    const restored = await c.run({ kind: 'sync', path: destination, attemptId: runEntry.workflow!.id });
    assert.equal(restored.code, EXIT.ok, restored.output);
    assert.equal(await resultsFolderWorkflow(destination), runEntry.workflow!.id);
    assert.equal(dispatched.length, calls);
  });
});

test('go-v2.79: an older sign-in is asked to sign in again only by a service that serves it under its own revision', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
      // A service from before go-v2.79: it neither reads this client's revision nor names the one it served.
      const declared: (string | undefined)[] = [];
      const older: NonNullable<LaunchOptions['httpClient']> = {
        request: async (url, message, signal) => {
          const { 'x-coldharvest-client-contract': own, ...headers } = message.headers;
          if (headers.authorization) declared.push(own);
          return { ...(await f.http.request(url, { ...message, headers }, signal)), servedContractHeader: null };
        },
      };
      let held: string = researchContractRevision;
      const age = async (revision: string) => {
        const file = JSON.parse(await fs.readFile(c.accountFile, 'utf8'));
        for (const entry of file.accounts) entry.sessionRevision = revision;
        await fs.writeFile(c.accountFile, JSON.stringify(file), { mode: 0o600 });
        // The field is the service's own: the update must find both sessions, the fixture's and this client's, as they
        // were signed in or last aged.
        const aged = await f
          .collection('sessions')
          .updateMany({ clientContractRevision: held }, { $set: { clientContractRevision: revision } });
        assert.equal(aged.matchedCount, 2);
        held = revision;
      };
      const selection = { selector: null, yes: true } as const;
      // What each reply of this service named, past the client's own reading of it.
      const named = new Set<string | null | undefined>();
      const watched: NonNullable<LaunchOptions['httpClient']> = {
        request: async (url, message, signal) => {
          const reply = await f.http.request(url, message, signal);
          if (message.headers.authorization) named.add(reply.servedContractHeader);
          return reply;
        },
      };
      for (const [revision, command, said, nothing] of [
        [
          'go-v2.28',
          { kind: 'novelty', ...selection },
          /cannot read back current novelty checks\. Run ch login, then ch novelty again/,
          /Nothing to check\. No completed attempt has a supported solve\./,
        ],
        [
          'go-v2.42',
          { kind: 'verify', ...selection },
          /cannot verify with back-translated statements\. Run ch login, then ch verify again/,
          /Nothing to verify/,
        ],
        [
          'go-v2.56',
          { kind: 'verify', ...selection },
          /cannot record current statement reviews\. Run ch login, then ch verify again/,
          /Nothing to verify/,
        ],
        [
          'go-v2.71',
          { kind: 'verify', ...selection },
          /cannot record current statement reviews\. Run ch login, then ch verify again/,
          /Nothing to verify/,
        ],
        [
          'go-v2.71',
          { kind: 'publish' },
          /cannot read back current Lean checks\. Run ch login, then ch publish again/,
          /Nothing to publish\./,
        ],
      ] as const) {
        await age(revision);
        const refused = await c.run(command, { httpClient: older });
        assert.equal(refused.code, EXIT.setup, refused.output);
        assert.match(refused.output, said);
        // The same sign-in, on this service: nothing asks for a new one, and the saved revision is left as it was.
        const served = await c.run(command, { httpClient: watched });
        assert.equal(served.code, EXIT.ok, served.output);
        assert.match(served.output, nothing);
        assert.doesNotMatch(served.output, /earlier version of|ch login/, revision);
        assert.equal((await c.accounts.active())!.sessionRevision, revision);
      }
      assert.ok(declared.length > 0);
      assert.deepEqual([...new Set(declared)], [researchContractRevision]);
      assert.deepEqual([...named], [researchContractRevision]);
      assert.deepEqual(await c.native.audits(), []);
    },
    { publish: true }
  );
});

test('go-v2.78: go --slot runs a GO beside an open one, keeps its slot in the run it hands off to, and is refused past the limit', {
  timeout: 360000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      f.store.access = {
        prelaunch: false,
        signupsPaused: false,
        parallelRunOwner: { participantId: f.account.participant.id, maxSlots: 2 },
      };
      await f.restart();
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      // The default slot's GO finds nothing in its cycles and waits for a decision: it stays open.
      let ranked = false;
      c.native.state.scenario = (task) => {
        const scenario = roleScenario(task);
        if (task.profile.role !== 'scout') return scenario;
        if (ranked) {
          const research = rankedScout(2);
          return { ...scenario, research, submissions: [research] };
        }
        const research = scenario.research as Record<string, any>;
        return { research: { ...research, outcome: { kind: 'no_target', reason: 'Synthetic: nothing suitable.' } } };
      };
      const open = await c.run({ kind: 'go', path: null });
      assert.equal(open.code, EXIT.ok, open.output);
      assert.match(open.output, /waiting for your decision/);
      // A second plain GO uses the first free slot, leaving the default decision pending.
      const again = await c.run({ kind: 'go', path: null });
      assert.equal(again.code, EXIT.ok, again.output);
      assert.match(again.output, /Started in slot 2/);
      assert.equal(again.output.match(/share one subscription.*8 days/g)?.length, 1, again.output);
      const closed = await c.run({ kind: 'close', slot: 2 }, { prompts: { ...later, closeAttempt: async () => true } });
      assert.equal(closed.code, EXIT.ok, closed.output);
      // go --slot 2 --choose runs beside it; the run on the other candidate starts in slot 2 too.
      ranked = true;
      const destination = path.join(f.scratch, 'slot-2-results');
      const go = await c.run(
        { kind: 'go', path: destination, choose: true, slot: 2 },
        {
          nextCandidate: async (candidates, nextRank) =>
            candidates.find((candidate) => candidate.rank !== nextRank)!.targetNo!,
        }
      );
      assert.equal(go.code, EXIT.ok, go.output);
      assert.equal(go.output.match(/Started in slot 2\./g)?.length, 2, go.output);
      const entries = (await c.journal()).invocations;
      const goEntry = entries.findLast((entry) => entry.command === 'go')!;
      const runEntry = entries.at(-1)!;
      assert.equal(runEntry.command, 'run');
      for (const entry of [goEntry, runEntry])
        assert.ok(entry.startRequest && 'slot' in entry.startRequest && entry.startRequest.slot === 2);
      const other = goEntry.switchTo!;
      assert.match(go.output, new RegExp(`Starting CH-${other} instead\\.`));
      assert.equal(runEntry.destination, destination);
      // The default slot's GO is untouched and still waits.
      const waiting = await c.run({ kind: 'resume' });
      assert.match(waiting.output, /waiting for your decision/);
      // A regular participant cannot start beyond the fifth slot.
      await f
        .collection('participants')
        .updateOne({ _id: f.account.participant.id }, { $set: { roles: ['participant'] } });

      for (const command of [
        { kind: 'go', path: null, slot: 6 },
        { kind: 'run', target: other, fresh: false, yes: true, slot: 6 },
      ] as const) {
        const refused = await c.run(command);
        assert.equal(refused.code, EXIT.setup, refused.output);
        assert.match(
          refused.output,
          /Slot 6 isn't available to this account on this service\. Nothing was started\. Run it again without --slot or with a lower slot\./
        );
        assert.equal((await c.newest()).startRejected, true);
      }
    },
    // #157: every cycle ranks a menu of up to 60 seed inventory parts and an answered part is not offered again.
    { inventory: 250 }
  );
});

test('#156 B4: go --choose interrupted at its Next question asks it again on resume; a switch there names the run', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    c.native.state.scenario = (task) => {
      const scenario = roleScenario(task);
      if (task.profile.role !== 'scout') return scenario;
      const research = rankedScout(2);
      return { ...scenario, research, submissions: [research] };
    };
    const destination = path.join(f.scratch, 'resumed-choice');
    // Escape at the question: nothing after the ranking is dispatched, and the GO pauses.
    const go = await c.run(
      { kind: 'go', path: destination, choose: true },
      {
        nextCandidate: async () => {
          throw new PromptCancelled();
        },
      }
    );
    assert.equal(go.code, EXIT.interrupted, go.output);
    assert.equal((await c.newest()).asksNext, true);
    // Resumed, the question is asked again before anything is dispatched; another candidate closes the GO.
    const asked: number[] = [];
    const resumed = await c.run(
      { kind: 'resume' },
      {
        nextCandidate: async (candidates, nextRank) => {
          asked.push(nextRank);
          return candidates.find((candidate) => candidate.rank !== nextRank)!.targetNo!;
        },
      }
    );
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.deepEqual(asked, [1]);
    // `resume` reconciles only the GO: it closes it and names the run on the chosen candidate, which it does not start.
    const switched = /Closed this attempt before any work on its candidate\. Next: ch run CH-(\d+) to start it\./.exec(
      resumed.output
    );
    assert.ok(switched, resumed.output);
    assert.doesNotMatch(resumed.output, /Starting CH-\d+ instead/);
    const goEntry = (await c.journal()).invocations.find((entry) => entry.command === 'go')!;
    assert.equal(goEntry.switchTo, Number(switched[1]));
    const workflows = await f.collection('workflows').find({}).sort({ createdAt: 1 }).toArray();
    assert.deepEqual(
      workflows.map((workflow: { command: string; status: string }) => [workflow.command, workflow.status]),
      [['go', 'closed']]
    );
    assert.equal((await c.newest()).command, 'go');
    // Resumed again, the closed GO says the same: the choice was acknowledged by the service.
    const again = await c.run({ kind: 'resume' });
    assert.match(
      again.output,
      new RegExp(`This attempt was closed for CH-${switched[1]}\\. Next: ch run CH-${switched[1]} to start it\\.`)
    );
  });
});

test('#157: a GO with nothing left in the seed inventory ends plainly at its start: no route check, no model', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
      assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
      const dispatched: string[] = [];
      c.native.state.scenario = (task) => {
        dispatched.push(task.profile.role);
        return roleScenario(task);
      };
      const go = await c.run({ kind: 'go', path: null });
      assert.equal(go.code, EXIT.ok, go.output);
      assert.match(
        go.output,
        /Nothing left to research: no eligible open problem in your fields is left in the seed inventory for this attempt\. Widen your fields with `ch setup`, then run `ch go` again\./
      );
      // The service ended it at its start: no route check is offered, nothing is ranked and no model runs.
      assert.doesNotMatch(go.output, /route check|Ranking|Scouting|Searching the internet/i);
      assert.deepEqual(dispatched, []);
      const [workflow] = await f.collection('workflows').find({}).toArray();
      assert.deepEqual(
        [workflow.command, workflow.status, workflow.closeReason],
        ['go', 'completed', 'inventory_exhausted']
      );
      // Not an incomplete attempt: resume has nothing to continue.
      assert.doesNotMatch(go.output, /ch resume/);
    },
    { inventory: 0 }
  );
});

test('an acceptance of an older contribution notice is asked again before research, but not before close', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    const held = (await c.accounts.active())!;
    await c.accounts.update(held.accountId, {
      disclosures: { ...held.disclosures, contribution: '2026-11-11-launch-v1' },
    });
    const close = await c.run({ kind: 'close' }, {}, { terminal: false });
    assert.equal(close.code, EXIT.ok, close.output);
    assert.match(close.output, /no open attempt/);
    const go = await c.run({ kind: 'go', path: null }, {}, { terminal: false });
    assert.equal(go.code, EXIT.setup, go.output);
    assert.match(go.output, /setup to acknowledge the contribution policy/);
  });
});

test('setup chooses work types, fields and provider access from the registries; re-setup starts from what was stored', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
    // The registry offers the website's top-level disciplines (#157), which migration 0049 registers, by label.
    await addDiscipline(f, 'physics', 'Physics');
    const disciplines = [...f.server.disciplineFields]
      .sort(([ak, al], [bk, bl]) => al.localeCompare(bl) || ak.localeCompare(bk))
      .map(([key]) => key);
    assert.ok(disciplines.includes('mathematics') && disciplines.includes('physics'));
    type Asked = [string, string[], string[]];
    const setup = async (pick: Partial<Record<'workTypes' | 'fields' | 'access', string[]>>) => {
      const asked: Asked[] = [];
      const run = await c.run(
        { kind: 'setup' },
        {
          setupPrompts: {
            ...setupAnswers,
            select: async (question, options, initial) => {
              asked.push([question, options.map((option) => option.value), [...initial]]);
              return pick[question] ?? [...initial];
            },
          },
        }
      );
      return { ...run, asked, settings: (await c.accounts.active())!.settings };
    };
    const stored = async () => {
      const row = (await f.collection('participants').findOne({ handleKey: { $exists: true } }))!;
      return [row.workTypes, row.fields, row.providers, row.defaultProvider, row.settingsRevision];
    };

    // A first setup: the registries are offered, with the participant's stored selection as the initial
    // answer (every field, both subscription routes). Another discipline and one route are chosen.
    const first = await setup({ fields: ['physics'], access: ['openai:subscription'] });
    assert.equal(first.code, EXIT.ok, first.output);
    // #157: the only active work type is chosen without a question.
    // #156 (B2): provider access is asked first.
    assert.deepEqual(first.asked, [
      [
        'access',
        ['anthropic:subscription', 'anthropic:api_key', 'openai:subscription', 'openai:api_key'],
        ['openai:subscription', 'anthropic:subscription'],
      ],
      ['fields', ['*', ...disciplines], ['*']],
    ]);
    const chosen = [
      ['open_problem'],
      { selection: 'named', keys: ['physics'] },
      [{ provider: 'openai', mode: 'subscription' }],
      'openai',
    ];
    assert.deepEqual(
      [
        first.settings.preferences.workTypes,
        first.settings.preferences.fields,
        first.settings.preferences.providers,
        first.settings.preferences.defaultProvider,
        first.settings.revision,
      ],
      [...chosen, 2]
    );
    // The service stored that revision, and its history.
    assert.deepEqual(await stored(), [...chosen, 2]);
    assert.equal(await f.collection('settings_revisions').countDocuments(), 1);

    // A re-setup starts from what was stored; answering nothing new keeps it, as the next revision.
    const again = await setup({});
    assert.equal(again.code, EXIT.ok, again.output);
    assert.deepEqual(
      again.asked.map(([question, , initial]) => [question, initial]),
      [
        ['access', ['openai:subscription']],
        ['fields', ['physics']],
      ]
    );
    assert.deepEqual(await stored(), [...chosen, 3]);

    // The stored field is retired: setup says so and offers what is left, with nothing preselected. It
    // never broadens a named selection by itself: answering nothing saves nothing.
    await f.collection('fields').updateOne({ key: 'physics' }, { $set: { status: 'retired' } });
    const retired = await setup({});
    assert.match(retired.output, /No longer available, and removed from your selection: field physics\./);
    assert.deepEqual(
      retired.asked.find(([question]) => question === 'fields'),
      ['fields', ['*', ...disciplines.filter((key) => key !== 'physics')], []]
    );
    assert.deepEqual([retired.code, /Select at least one field/.test(retired.output)], [EXIT.setup, true]);
    assert.deepEqual(await stored(), [...chosen, 3]);
    // Every field, chosen explicitly, follows the registry from then on.
    const widened = await setup({ fields: ['*', 'mathematics'] });
    assert.equal(widened.code, EXIT.ok, widened.output);
    assert.deepEqual((await stored())[1], { selection: 'all_active' });

    // Two access modes for one provider, no access at all, and no field at all, are not saved.
    const before = await stored();
    const twice = await setup({ access: ['openai:subscription', 'openai:api_key'] });
    assert.deepEqual([twice.code, /Select one access mode for a provider/.test(twice.output)], [EXIT.setup, true]);
    const unreachable = await setup({ access: [] });
    assert.deepEqual(
      [unreachable.code, /Select at least one provider access/.test(unreachable.output)],
      [EXIT.setup, true]
    );
    const none = await setup({ fields: [] });
    assert.deepEqual([none.code, /Select at least one field/.test(none.output)], [EXIT.setup, true]);
    assert.deepEqual(await stored(), before);
  });
});

test('go scouts within the stored selection, names what it no longer can use, and takes a one-off selection', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' }, {}, { terminal: false })).code, EXIT.ok);
    // Three website disciplines (#157; migration 0049 registers them), each with seed inventory parts for a GO to rank.
    await addDiscipline(f, 'physics', 'Physics');
    await addDiscipline(f, 'chemistry', 'Chemistry');
    await addInventory(f, [11, 12], 'Physics');
    await addInventory(f, [21, 22], 'Chemistry');
    const setup = await c.run(
      { kind: 'setup' },
      {
        setupPrompts: {
          ...setupAnswers,
          select: async (question, _options, initial) =>
            question === 'fields' ? ['mathematics', 'physics'] : [...initial],
        },
      }
    );
    assert.equal(setup.code, EXIT.ok, setup.output);
    const settings = async () => {
      const row = (await f.collection('participants').findOne({ handleKey: { $exists: true } }))!;
      return [row.workTypes, row.fields, row.settingsRevision];
    };
    const saved = await settings();
    // Every scout finds nothing: with its menu answered, each `go` ends with nothing left (#157), one attempt each.
    c.native.state.scenario = (task: LaunchTask) =>
      task.profile.role === 'scout'
        ? {
            research: {
              ...(roleScenario(task).research as Record<string, unknown>),
              outcome: { kind: 'no_target', reason: 'Synthetic: nothing suitable.' },
            },
          }
        : roleScenario(task);
    const go = (command: Partial<Extract<LaunchCommand, { kind: 'go' }>>) =>
      c.run({ kind: 'go', path: null, ...command }, { prompts: { ...later, continueSearch: async () => false } });
    /** What every scout of the newest attempt was asked to scout in: the service's own task instructions. */
    const scouted = async () => {
      const workflow = (await f.collection('workflows').findOne({ invocationId: (await c.newest()).invocationId }))!;
      const tasks = await f
        .collection('task_operations')
        .find({ workflowId: workflow._id, 'profile.role': 'scout' })
        .toArray();
      assert.ok(tasks.length > 0);
      const asked = [];
      for (const task of tasks) {
        const chunks = await f
          .collection('artifact_contents')
          .find({ artifactId: task.instructions.id })
          .sort({ chunkIndex: 1 })
          .toArray();
        const instructions = JSON.parse(
          Buffer.concat(
            chunks.map((chunk: any) =>
              Buffer.isBuffer(chunk.content) ? chunk.content : Buffer.from(chunk.content.buffer as Uint8Array)
            )
          ).toString('utf8')
        );
        // go-v2.14 (#93): a GO plan also pins its target source, the recommended inventory unless setup chose otherwise.
        const { targetSource, ...scouting } = instructions.context.scouting;
        assert.equal(targetSource, 'inventory');
        asked.push(scouting);
      }
      assert.equal(new Set(asked.map((value) => JSON.stringify(value))).size, 1);
      return [asked[0], await f.collection('workflows').countDocuments()];
    };

    // The stored selection is what the scout is given.
    const plain = await go({});
    assert.equal(plain.code, EXIT.ok, plain.output);
    assert.doesNotMatch(plain.output, /not used in this attempt|Run filters/);
    assert.deepEqual(await scouted(), [{ workTypes: ['open_problem'], fields: ['mathematics', 'physics'] }, 1]);

    // A stored field the registry retired: the attempt runs within the rest, and says so at its start.
    await f.collection('fields').updateOne({ key: 'physics' }, { $set: { status: 'retired' } });
    const narrowed = await go({});
    assert.equal(narrowed.code, EXIT.ok, narrowed.output);
    assert.match(
      narrowed.output,
      /Not available any more, and not used in this attempt: field physics\. Run ch setup to update your selection\./
    );
    assert.deepEqual(await scouted(), [{ workTypes: ['open_problem'], fields: ['mathematics'] }, 2]);

    // A one-off selection: a field the settings do not name, for this attempt only.
    const once = await go({ fields: ['chemistry'] });
    assert.equal(once.code, EXIT.ok, once.output);
    assert.match(once.output, /This run: Open problem · Chemistry\nDefault: /);
    assert.deepEqual(await scouted(), [{ workTypes: ['open_problem'], fields: ['chemistry'] }, 3]);
    // Only the work type named: the fields are the stored ones that remain, and the one that is gone is named.
    const typed = await go({ workTypes: ['open_problem'] });
    assert.equal(typed.code, EXIT.ok, typed.output);
    assert.match(typed.output, /No longer available, and not used: field physics\./);
    assert.deepEqual(await scouted(), [{ workTypes: ['open_problem'], fields: ['mathematics'] }, 4]);

    // What is named must be available: a retired or unknown key starts nothing, and is not journaled.
    const journaled = async () =>
      (await new LaunchJournal(launchJournalRoot(c.env)).load((await c.accounts.active())!.accountId)).invocations
        .length;
    const before = await journaled();
    for (const [command, pattern] of [
      [{ fields: ['physics'] }, /Not an available field: physics\. Nothing was started\./],
      [{ fields: ['chemistry', 'nowhere'] }, /Not an available field: nowhere\./],
      [{ workTypes: ['survey'] }, /Not an available work type: survey\./],
    ] as const) {
      const refused = await go({ ...command } as never);
      assert.deepEqual([refused.code, pattern.test(refused.output)], [EXIT.usage, true], refused.output);
    }
    assert.equal(await f.collection('workflows').countDocuments(), 4);
    assert.equal(await journaled(), before);
    // Advice to type the command again keeps the one-off selection: bare `go` would scout the stored one.
    const down: NonNullable<LaunchOptions['httpClient']> = {
      request: async () => {
        throw new TransportError('refused');
      },
    };
    for (const [command, advice] of [
      [
        { workTypes: ['open_problem'], fields: ['chemistry', 'mathematics'] },
        /then retry ch go --work-type open_problem --field chemistry --field mathematics\. No automatic/,
      ],
      [{ fields: ["it's; rm -rf"] }, /then retry ch go with the same --work-type and --field options\. No automatic/],
      [{}, /then retry ch go\. No automatic/],
      // #157 D: --choose is part of the command to type again.
      [{ choose: true }, /then retry ch go --choose\. No automatic/],
    ] as const) {
      const unreachable = await c.run({ kind: 'go', path: null, ...command } as never, { httpClient: down });
      assert.deepEqual(
        [unreachable.code, advice.test(unreachable.output)],
        [EXIT.connectivity, true],
        unreachable.output
      );
    }
    assert.equal(await journaled(), before);
    // No attempt changed the stored settings.
    assert.deepEqual(await settings(), saved);
    assert.equal(await f.collection('settings_revisions').countDocuments(), 1);
  });
});

test('an unfinished archive reports the completed research and recovery guidance together', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    // Keep the full command/controller path real; only the private transfer's evidence-failure result
    // is supplied here. Actual damaged-blob isolation is covered by the salvage regressions.
    const { LaunchTransfer } = await import('../../src/launch/transfer.ts');
    t.mock.method(
      LaunchTransfer.prototype,
      'resumePending',
      async function (this: InstanceType<typeof LaunchTransfer>, signal: AbortSignal) {
        const execution = (await this.session.entry()).executions[0]!;
        const proof = {
          kind: 'dispatch' as const,
          executionId: execution.dispatch!.executionId,
          dispatchId: execution.dispatch!.dispatchId,
          clientExecutionId: execution.clientExecutionId,
        };
        // A real late registration reopens the server archive; only its private read failure is supplied.
        f.failBefore((exchange) => exchange.method === 'PUT');
        try {
          await assert.rejects(
            this.upload(
              {
                label: 'synthetic-archive-gap',
                taskId: execution.taskId,
                purpose: 'research_output',
                scope: proof,
                mediaType: 'application/octet-stream',
                source: { bytes: Buffer.from('synthetic retained bytes') },
              },
              signal
            ),
            /Synthetic interruption/
          );
        } finally {
          f.failBefore(null);
        }
        return [{ taskId: null, label: 'synthetic-archive-gap', reason: 'storage' }];
      }
    );
    const result = await c.run({ kind: 'go', path: null });
    assert.equal(result.code, EXIT.setup, result.output);
    assert.match(result.output, ended);
    assert((await c.latest()).workflow!.calls.dispatches > 0);
    assert.match(result.output, /Some retained evidence is still undelivered\./);
    assert.match(result.output, /run ch resume where the original uploads are held/);
    assert.doesNotMatch(result.output, /ColdHarvest failed unexpectedly|now held by another run/);
  });
});

test('Ctrl+C cancels terminal archive work inside the leased driver loop', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
    assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
    const interrupt = new AbortController();
    let cancelledTransfer = false;
    const { LaunchTransfer } = await import('../../src/launch/transfer.ts');
    t.mock.method(LaunchTransfer.prototype, 'resumePending', async (signal: AbortSignal) => {
      interrupt.abort(new Error('Synthetic Ctrl+C during terminal transfer.'));
      cancelledTransfer = signal.aborted;
      signal.throwIfAborted();
      return [];
    });
    const result = await c.run({ kind: 'go', path: null }, { signal: interrupt.signal });
    assert(cancelledTransfer, 'archive-only transfer sees the participant interrupt');
    assert.equal(result.code, EXIT.interrupted, result.output);
    assert.match(result.output, /Interrupted\./);
  });
});

for (const cause of ['corrupt', 'busy', 'storage'] as const)
  test(`launch journal ${cause} prints its recovery paths and preserves private files`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const c = await client(f);
      assert.equal((await c.run({ kind: 'login' })).code, EXIT.ok);
      assert.equal((await c.run({ kind: 'setup' })).code, EXIT.ok);
      const account = (await c.accounts.active())!.accountId;
      const root = launchJournalRoot(c.env);
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const file = path.join(root, `${account}.json`);
      const retained = cause === 'corrupt' ? file : cause === 'busy' ? `${file}.lock` : `${file}.${randomUUID()}.tmp`;
      const bytes = Buffer.from(cause === 'busy' ? '{"pid":123456789}' : 'synthetic retained transaction');
      await fs.writeFile(retained, bytes, { mode: 0o600 });
      const result = await c.run(cause === 'corrupt' ? { kind: 'resume' } : { kind: 'go', path: null });
      assert.equal(result.code, EXIT.setup, result.output);
      // #164: a busy journal says another command may be using it, and ends with what to do (nothing had started).
      assert.match(
        result.output,
        cause === 'busy'
          ? /using this account's journal, or one that stopped left its lock[\s\S]*docs\/local-records\.md about the lock it left[\s\S]*run the same command again\.\n*$/
          : cause === 'corrupt'
            ? /records on this machine can't be read: the file is damaged/
            : /could not be read or saved: a storage error/
      );
      for (const expected of [
        'Account journal:',
        'Journal lock:',
        'Staged journal files:',
        file,
        `${file}.lock`,
        `${file}.<UUID>.tmp`,
        'docs/local-records.md',
      ])
        assert(result.output.includes(expected), expected);
      assert.doesNotMatch(result.output, /corrupt|local-research-development/);
      assert.deepEqual(await fs.readFile(retained), bytes);
      assert.equal((await c.native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
      assert.doesNotMatch(result.output, /synthetic retained transaction|123456789/);
    });
  });

// #67 H02: an attempt that ends without a research result says why, in plain words, and a target that cannot be
// solved is not shown a preview of work that will not happen.
const longSourceUrl = `https://example.org/papers/${'a'.repeat(1500)}`;
/** A screen answer with `verdict`, as the provider would return it for this task. */
function screenAnswer(task: LaunchTask, verdict: 'prior_resolution_found' | 'check_incomplete') {
  const scenario = roleScenario(task);
  const original = scenario.research as { retrieval: Record<string, any> } & Record<string, unknown>;
  // A long URL (the contract allows 2,048 characters): the report must show it whole.
  const source = { ...original.retrieval.sources[0], url: longSourceUrl };
  const research =
    verdict === 'prior_resolution_found'
      ? {
          ...original,
          verdict,
          explanation: 'Synthetic prior resolution.',
          retrieval: {
            ...original.retrieval,
            sources: [source],
            materialLeads: [
              {
                id: 'lead-1',
                source: {
                  role: source.role,
                  url: source.url,
                  title: 'Synthetic resolving paper',
                  locator: 'Theorem 4.2',
                },
                access: 'full_text',
                disposition: 'prior_resolution',
                comparison: 'Synthetic: the source proves the exact statement.',
              },
            ],
          },
        }
      : {
          ...original,
          verdict,
          explanation: 'Synthetic incomplete check.',
          retrieval: { ...original.retrieval, unresolvedLeads: ['Synthetic named unresolved lead.'] },
        };
  return { ...scenario, research, submissions: [research] };
}

test('run says why it ended: a target not ready for a solve, then a prior resolution with its source (H02)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const targetId = (await c.latest()).workflow!.selection!.targetId;
    const versions = f.collection('target_versions');
    const current = (await f.collection('targets').findOne({ _id: targetId })).currentVersionId;
    const standard = (await versions.findOne({ _id: current })).successStandard;
    const calls = async () => (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    const before = await calls();
    // Without a frozen success standard the version cannot be solved: the service ends the attempt at its start.
    await versions.updateOne({ _id: current }, { $set: { successStandard: null } });
    const unready = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(unready.code, EXIT.ok, unready.output);
    assert.match(
      unready.output,
      /Attempt ended without a research result: this target version is not ready for a solve: /
    );
    assert.equal((await c.latest()).workflow!.calls.dispatches, 0);
    assert.doesNotMatch(unready.output, ended);
    // No preview of work that will not happen.
    assert.doesNotMatch(
      unready.output,
      /use as much earlier work|receive eligible earlier findings|Earlier findings:|Earlier attempts:/
    );
    assert.equal(await calls(), before);
    // Ready again; its screen finds the exact statement already resolved, and the source is named.
    await versions.updateOne({ _id: current }, { $set: { successStandard: standard } });
    c.native.state.scenario = (task) =>
      task.profile.role === 'novelty' ? screenAnswer(task, 'prior_resolution_found') : roleScenario(task);
    // RC1 (go-v2.50): a named run's screen records the resolution and the run goes on to its solves.
    const resolved = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(resolved.code, EXIT.ok, resolved.output);
    assert.doesNotMatch(resolved.output, /Attempt ended without a research result/);
    assert.match(resolved.output, ended);
    // The source its screen found is still named, in full.
    assert.match(resolved.output, /Prior resolution: .+ — https:\/\/[^\s]+/);
    assert(resolved.output.includes(`Synthetic resolving paper — ${longSourceUrl} (Theorem 4.2)`), resolved.output);
    assert.ok((await c.latest()).workflow!.calls.byRole.solve! > 0, resolved.output);
    // A later run is warned about that record in its preview; outside a terminal it starts nothing without --yes.
    const settled = await calls();
    const again = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(again.code, EXIT.ok, again.output);
    assert.match(again.output, /Its source or a prior-work check records it as resolved\./);
    assert(
      again.output.includes(`Nothing was started. Run ch run ${targetId} --yes to start it anyway.`),
      again.output
    );
    assert.equal(await calls(), settled);
  });
});

test('run says why it ended when both prior-resolution screens are incomplete (H02)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const targetId = (await c.latest()).workflow!.selection!.targetId;
    c.native.state.scenario = (task) =>
      task.profile.role === 'novelty' ? screenAnswer(task, 'check_incomplete') : roleScenario(task);
    const incomplete = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(incomplete.code, EXIT.ok, incomplete.output);
    assert.match(
      incomplete.output,
      /Attempt ended without a research result: its prior-resolution check left a lead open, so no solve was started\./
    );
    // What stopped it is named from the screen this run delivered, with what to do next.
    assert.match(incomplete.output, /Open lead: Synthetic named unresolved lead\./);
    // The run was given the problem's ID: the advice names its number, as every other line does.
    assert.match(incomplete.output, /Run ch run CH-1 for a new check\./);
    // The screen and its one re-screen ran; nothing else did.
    assert.equal((await c.latest()).workflow!.calls.dispatches, 2);
  });
});

// go-v2.64 (run 50): a known result that settles the target is cited, and a GO's preparation ends its run on one.
const knownSource = {
  url: 'https://example.org/synthetic/known-theorem',
  title: 'A synthetic known theorem',
  locator: null,
  role: 'prior_art' as const,
  sourceId: null,
};
const knownReformulation = {
  knownStatement: 'Every synthetic tournament has a synthetic ranking.',
  locator: 'Theorem 2',
  direction: 'equivalent' as const,
  translation: ['Read each synthetic set as a tournament.'],
  bridges: [{ fact: 'A standard synthetic correspondence.', source: null }],
};
/** A preparation that reports the known result, with `prompt` (null where its run ends on it). */
function knownPreparation(task: LaunchTask, prompt: string | null) {
  const research = {
    kind: 'solve_preparation',
    targetVersionId: task.targetVersionId,
    preparedPrompt: prompt,
    knownResult: {
      source: knownSource,
      reformulation: knownReformulation,
      explanation: 'Synthetic: the known theorem settles it.',
    },
  };
  return { research, submissions: [research] };
}
/** Run 50's shape: a screen that finds the theorem settling the target in another form. */
function knownScreen(task: LaunchTask) {
  const original = roleScenario(task).research as { retrieval: Record<string, any> } & Record<string, unknown>;
  const research = {
    ...original,
    verdict: 'prior_resolution_found',
    explanation: 'Synthetic known result.',
    retrieval: {
      ...original.retrieval,
      sources: [
        ...original.retrieval.sources,
        {
          ...knownSource,
          retrievedAt: original.retrieval.checkedAt,
          finding: 'Proves the target in another form.',
          matchesExactStatement: false,
        },
      ],
      materialLeads: [
        ...original.retrieval.materialLeads,
        {
          id: 'known-result',
          source: knownSource,
          access: 'full_text',
          disposition: 'known_result',
          comparison: 'Synthetic: the target, restated.',
          reformulation: knownReformulation,
        },
      ],
    },
  };
  return { research, submissions: [research] };
}

test('0.1.25: a GO settled by a known result is followed by another in the same command, and --json names it', {
  timeout: 600000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    // The first pick's preparation reports a known result; the next GO's pick is solved.
    let prepared = 0;
    c.native.state.scenario = (task) =>
      task.profile.role === 'solve_preparation' && prepared++ === 0 ? knownPreparation(task, null) : roleScenario(task);
    const invocations = (await c.journal()).invocations.length;
    const go = await c.run({ kind: 'go', path: null, yes: true, json: true }, {}, { terminal: false });
    assert.equal(go.code, EXIT.ok, go.output);
    const [first, second] = (await c.journal()).invocations.slice(invocations);
    assert.ok(first && second && (await c.journal()).invocations.length === invocations + 2, go.output);
    const settledNo = Number(/CH-(\d+) is already settled:/.exec(go.output)?.[1]);
    assert.ok(Number.isInteger(settledNo), go.output);
    // The settled card, then one line, then the next GO; the card names no command to type.
    const line = `CH-${settledNo} is already settled (known result). Looking for another problem…\n`;
    const at = go.output.indexOf(line);
    assert.ok(at > go.output.indexOf(`CH-${settledNo} is already settled: A synthetic known theorem`), go.output);
    assert.doesNotMatch(go.output, /run `ch go` again for another pick/);
    const done = (await c.latest()).workflow!;
    assert.deepEqual([done.status, done.closeReason], ['completed', 'research_complete'], go.output);
    assert.notEqual(done.selection!.targetId, first.workflow!.selection!.targetId);
    // The summary is the last GO's, with the GO it moved on from.
    const summary = JSON.parse(go.output.trimEnd().split('\n').at(-1)!);
    assert.equal(summary.closeReason, 'research_complete', go.output);
    assert.equal(summary.restarts, 1);
    assert.deepEqual(summary.skipped, [{ number: settledNo, reason: 'known_result' }]);
    assert.notEqual(summary.target?.id, `CH-${settledNo}`);

    // Another account signed in on this machine while the GO ran: the command starts no GO as that account.
    const original = (await c.accounts.active())!.accountId;
    const ownJournal = () => new LaunchJournal(launchJournalRoot(c.env)).load(original);
    const before = (await ownJournal()).invocations.length;
    let switched = false;
    c.native.state.scenario = (task) => {
      if (task.profile.role !== 'solve_preparation') return roleScenario(task);
      if (!switched) {
        switched = true;
        const state = JSON.parse(readFileSync(c.accountFile, 'utf8'));
        const other = { ...state.accounts.find((value: { accountId: string }) => value.accountId === state.active) };
        other.accountId = randomUUID();
        writeFileSync(
          c.accountFile,
          JSON.stringify({ ...state, accounts: [...state.accounts, other], active: other.accountId })
        );
      }
      return knownPreparation(task, null);
    };
    const crossed = await c.run({ kind: 'go', path: null });
    assert.ok(switched, crossed.output);
    assert.equal(crossed.code, EXIT.setup, crossed.output);
    assert.match(
      crossed.output,
      /Another account is now signed in on this machine, so no other problem was looked for\. Run `ch go` to look for one as that account\./
    );
    assert.equal((await ownJournal()).invocations.length, before + 1, crossed.output);
    assert.equal((await c.journal()).invocations.length, 0, 'nothing was started as the other account');

    // Signed out while the GO ran: no guest is made and nothing more is started, whatever go was told to accept.
    const signedIn = JSON.parse(readFileSync(c.accountFile, 'utf8'));
    writeFileSync(c.accountFile, JSON.stringify({ ...signedIn, active: original }));
    const kept = (await ownJournal()).invocations.length;
    const guestBefore = await c.accounts.guestState();
    let signedOut = false;
    c.native.state.scenario = (task) => {
      if (task.profile.role !== 'solve_preparation') return roleScenario(task);
      if (!signedOut) {
        signedOut = true;
        const state = JSON.parse(readFileSync(c.accountFile, 'utf8'));
        writeFileSync(c.accountFile, JSON.stringify({ ...state, active: null }));
      }
      return knownPreparation(task, null);
    };
    const out = await c.run(
      { kind: 'go', path: null, yes: true, acceptTerms: true, json: true },
      {},
      { terminal: false }
    );
    assert.ok(signedOut, out.output);
    assert.equal(out.code, EXIT.setup, out.output);
    assert.match(out.output, /This machine was signed out while the command ran, so no other problem was looked for\./);
    assert.equal((await ownJournal()).invocations.length, kept + 1, out.output);
    assert.deepEqual(await c.accounts.guestState(), guestBefore, 'no guest was made');
    // `--json` reports the settled GO, the only one that ran, with the `go` to type.
    const report = JSON.parse(out.output.trimEnd().split('\n').at(-1)!);
    assert.equal(report.closeReason, 'known_result', out.output);
    assert.equal(report.restarts, undefined);
    assert.equal(report.next, 'ch go');
  });
});

/** #193 (go-v2.69): the disposable policy offers Opus 5.6 as the Claude subscription's solve-only model. */
const solveOnlyPolicy = (_server: unknown, drafts: any[]) => {
  const models = drafts.find(({ kind }) => kind === 'models')!;
  const ordinary = models.content.frontier.find(
    ({ model }: { model: { provider: string; mode: string } }) =>
      model.provider === 'anthropic' && model.mode === 'subscription'
  );
  models.content.solveOnlyFrontier = [
    { ...structuredClone(ordinary), model: { ...structuredClone(ordinary.model), modelId: 'claude-opus-5-6' } },
  ];
  return drafts;
};
/** #193: this machine's probe found the plan has Opus 5.6 and not Mythos 5.2, so the ordinary route is Fable 5.2. */
async function opusProbed(c: Awaited<ReturnType<typeof client>>) {
  const { accountId } = (await c.accounts.active())!;
  const probedAt = new Date(Date.now() + 1000).toISOString();
  for (const [model, access] of [
    ['claude-opus-5-6', 'available'],
    ['claude-mythos-5-2', 'unavailable'],
  ] as const)
    await c.accounts.recordModelAccess(accountId, {
      provider: 'anthropic',
      mode: 'subscription',
      model,
      access,
      probedAt,
    });
}
/** #193: Opus 5.6's safety check refuses every solve it runs; every other task is answered as usual. */
const opusRefuses = (task: LaunchTask) =>
  task.profile.role === 'solve' && task.profile.model.modelId === 'claude-opus-5-6'
    ? { mode: 'refusal', refusalCategory: 'cryptanalysis', refusalRequestId: 'req_syntheticCoupledOpus' }
    : roleScenario(task);
type StartRoutes = { routes: { provider: string; mode: string; solveModel?: string }[] };

// Keep exercising the .81 negotiation and separate continuation against the current server.
function serveLegacySolvePlans(f: LaunchFixture) {
  const request = f.http.request.bind(f.http);
  f.http.request = async (url, message, signal) => {
    // A request can upgrade the session revision, never downgrade it. Sign in as .81 too.
    const revision = 'go-v2.81';
    const headers = { ...message.headers, 'x-coldharvest-client-contract': revision };
    let body = message.body;
    if (
      message.method === 'POST' &&
      (['/v2/dev/login', '/v2/target-requests', '/v2/selected-runs'].includes(url.pathname) ||
        url.pathname.endsWith('/run-preview'))
    ) {
      const payload = JSON.parse(Buffer.from(body!).toString());
      payload.client.contractRevision = revision;
      body = Buffer.from(JSON.stringify(payload));
    }
    const reply = await request(url, { ...message, headers, ...(body && { body }) }, signal);
    if (url.pathname === '/v2/session') assert.equal(reply.servedContractHeader, revision);
    return reply;
  };
}

test('go-v2.81: resume after upgrade finds a lost start above a reduced cap and uses its original models', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const current = f.http.request;
      serveLegacySolvePlans(f);
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      await opusProbed(c);
      f.loseNext((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-requests');
      await died(c.run({ kind: 'go', path: null, slot: 6, providers: ['anthropic'] }), /Synthetic lost response/);
      // Keep the .81 wire request in the journal, exactly as the old client would have saved it.
      const accountId = (await c.accounts.active())!.accountId;
      const file = path.join(launchJournalRoot(c.env), accountId + '.json');
      const stored = JSON.parse(await fs.readFile(file, 'utf8'));
      const sent = f.exchanges.findLast((exchange) => exchange.path === '/v2/target-requests')!.body;
      assert.equal(sent?.client.contractRevision, 'go-v2.81');
      stored.invocations.at(-1).startRequest = sent;
      await fs.writeFile(file, JSON.stringify(stored));
      const accounts = JSON.parse(await fs.readFile(c.accountFile, 'utf8'));
      for (const account of accounts.accounts) account.sessionRevision = 'go-v2.81';
      await fs.writeFile(c.accountFile, JSON.stringify(accounts));
      f.http.request = current;
      await f.collection('participants').updateOne({ _id: accountId }, { $set: { roles: ['participant'] } });
      f.advance(100000);
      const models = new Map<string, string>();
      c.native.state.scenario = (task) => {
        models.set(task.profile.role, task.profile.model.modelId);
        return roleScenario(task);
      };
      const resumed = await c.run({ kind: 'resume' });
      assert.equal(resumed.code, EXIT.ok, resumed.output);
      const entry = await c.newest();
      assert.deepEqual(entry.startRequest, sent);
      assert.equal(entry.workflow?.closeReason, 'research_complete', resumed.output);
      assert.equal(f.exchanges.filter((exchange) => exchange.path === '/v2/target-requests').length, 1);
      assert.equal(models.get('solve_preparation'), 'synthetic-anthropic');
      assert.equal(models.get('solve'), 'claude-opus-5-6');
      assert.equal(models.get('critique'), 'synthetic-anthropic');
    },
    { policyDrafts: solveOnlyPolicy }
  );
});

test('go-v2.82: an unreadable fallback plan gives back the start lease for immediate resume', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      await opusProbed(c);
      f.failBefore((exchange) => exchange.method === 'GET' && exchange.path.endsWith('/content'));
      await died(c.run({ kind: 'go', path: null, providers: ['anthropic'] }), /Synthetic interruption/);
      f.failBefore(null);
      const paused = (await c.latest()).workflow!;
      assert.equal(paused.status, 'paused');
      assert.equal(paused.lease, null);
      assert.equal(paused.calls.dispatches, 0);
      const resumed = await c.run({ kind: 'resume' });
      assert.equal(resumed.code, EXIT.ok, resumed.output);
      const done = (await c.latest()).workflow!;
      assert.equal(done.id, paused.id);
      assert.equal(done.closeReason, 'research_complete');
    },
    { policyDrafts: solveOnlyPolicy, wallClock: true }
  );
});

test('go-v2.82: refusing preparation, solve and critique keeps one run and its brief', {
  timeout: 600000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      await opusProbed(c);
      const seen = new Map<string, LaunchTask[]>();
      c.native.state.scenario = (task) => {
        const { role, model } = task.profile;
        if (['solve_preparation', 'solve', 'critique'].includes(role)) {
          const prior = seen.get(role) ?? [];
          if (!prior.some((x) => x.id === task.id)) seen.set(role, [...prior, task]);
          if (model.modelId === 'claude-opus-5-6')
            return {
              mode: 'refusal',
              refusalCategory: 'other',
              refusalRequestId: 'req_synthetic' + role.replaceAll('_', ''),
            };
        }
        return roleScenario(task);
      };
      const before = (await c.journal()).invocations.length;
      const go = await c.run({ kind: 'go', path: null, providers: ['anthropic'] });
      assert.equal(go.code, EXIT.ok, go.output);
      const entries = (await c.journal()).invocations.slice(before);
      assert.equal(entries.length, 1, go.output);
      assert.equal(entries[0]!.workflow!.closeReason, 'research_complete', go.output);
      for (const role of ['solve_preparation', 'solve', 'critique']) {
        const pair = seen.get(role) ?? [];
        assert.deepEqual(
          pair.map((task) => task.profile.model.modelId),
          ['claude-opus-5-6', 'synthetic-anthropic'],
          go.output
        );
        const [first, second] = pair;
        assert.equal(second!.retryOfTaskId, first!.id);
        assert.equal(second!.runId, entries[0]!.workflow!.runId);
        assert.deepEqual(second!.instructions, first!.instructions);
        assert.deepEqual(second!.continuation, first!.continuation);
      }
      assert.equal(go.output.match(/on synthetic-anthropic in this run/g)?.length, 3, go.output);
      assert.deepEqual((await c.accounts.active())!.solveRefusals ?? [], []);
    },
    { policyDrafts: solveOnlyPolicy }
  );
});

test('go-v2.82: a disabled fallback waits until setup allows it, then resumes the same solve', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      await opusProbed(c);
      const account = (await c.accounts.active())!.accountId;
      await c.accounts.update(account, { refusalFallback: false });
      c.native.state.scenario = opusRefuses;
      const go = await c.run({ kind: 'go', path: null, providers: ['anthropic'] });
      assert.equal(go.code, EXIT.setup, go.output);
      assert.match(go.output, /fallback is off/);
      const before = (await c.latest()).workflow!;
      assert.equal(before.tasks.filter((t) => t.role === 'solve' && t.state === 'awaiting_input').length, 1, go.output);
      // The target reservation has expired, but this account's open run still owns the selection.
      f.advance(100000);
      const target = await f.collection('targets').findOne({ _id: before.selection!.targetId });
      const duplicate = await c.run({ kind: 'run', target: target.targetNo, fresh: true, yes: true });
      assert.equal(duplicate.code, EXIT.setup, duplicate.output);
      assert.match(duplicate.output, /already open in slot 1/);
      assert.equal(f.exchanges.filter((exchange) => exchange.path === '/v2/selected-runs').length, 0);
      await c.accounts.update(account, { refusalFallback: true });
      const resumed = await c.run({ kind: 'resume' });
      assert.equal(resumed.code, EXIT.ok, resumed.output);
      const done = (await c.latest()).workflow!;
      assert.equal(done.runId, before.runId);
      assert.equal(done.closeReason, 'research_complete', resumed.output);
      assert.match(resumed.output, /Continuing the solve on synthetic-anthropic in this run/);
    },
    { policyDrafts: solveOnlyPolicy }
  );
});

test('#193: Opus 5.6 declines a Claude-only GO’s solve; the target continues at once on the ordinary route', {
  timeout: 600000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      // The account may run attempts in two numbered slots (a run declined in one continues there).
      f.store.access = {
        prelaunch: false,
        signupsPaused: false,
        parallelRunOwner: { participantId: f.account.participant.id, maxSlots: 2 },
      };
      await f.restart();
      serveLegacySolvePlans(f);
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      await opusProbed(c);
      c.native.state.scenario = opusRefuses;
      const invocations = (await c.journal()).invocations.length;
      const go = await c.run(
        { kind: 'go', path: null, yes: true, json: true, providers: ['anthropic'] },
        {},
        { terminal: false }
      );
      assert.equal(go.code, EXIT.ok, go.output);
      const [declined, continued] = (await c.journal()).invocations.slice(invocations);
      assert.ok(declined?.workflow && continued?.workflow, go.output);
      // The GO named Opus 5.6 for its solve on its one route; the run continuing it names the ordinary route.
      assert.deepEqual((declined.startRequest as unknown as StartRoutes).routes, [
        { provider: 'anthropic', mode: 'subscription', solveModel: 'claude-opus-5-6' },
      ]);
      const sent = continued.startRequest as unknown as StartRoutes & Record<string, unknown>;
      assert.deepEqual(sent.routes, [{ provider: 'anthropic', mode: 'subscription' }]);
      assert.deepEqual(sent.continueFrom, { workflowId: declined.workflow.id, fallback: true });
      assert.equal(sent.fresh, false);
      assert.equal(sent.hint, undefined);
      const number = Number(
        /Opus 5\.6 declined CH-(\d+) \(cryptography-related math\)\. Continuing on Fable 5\.2…/.exec(go.output)?.[1]
      );
      assert.ok(Number.isInteger(number), go.output);
      assert.equal(sent.target, number);
      // The refused solve's request ID went only in its failure body; the refusal closed the GO.
      const failures = f.exchanges.filter(
        (exchange) => exchange.method === 'POST' && exchange.path.endsWith('/failure') && exchange.status === 200
      );
      assert.ok(
        failures.some((exchange) => exchange.body?.providerRequestIds?.includes('req_syntheticCoupledOpus')),
        JSON.stringify(failures.map((exchange) => exchange.body))
      );
      const refused = await f.collection('workflows').findOne({ _id: declined.workflow.id });
      assert.equal(refused?.closeReason, 'provider_refusal');
      // The continuing run is the same target's, with no scout or screen of its own, and it finished.
      const done = (await c.latest()).workflow!;
      assert.equal(done.id, continued.workflow.id);
      assert.deepEqual([done.status, done.closeReason], ['completed', 'research_complete'], go.output);
      assert.equal(done.selection?.targetVersionId, declined.workflow.selection?.targetVersionId);
      assert.ok(!done.tasks.some((task) => task.role === 'scout' || task.role === 'quick_screen'));
      // `--json`: the continuing run's report, with the declined run's beside it.
      const summary = JSON.parse(go.output.trimEnd().split('\n').at(-1)!);
      assert.equal(summary.closeReason, 'research_complete', go.output);
      assert.equal(summary.declined?.closeReason, 'provider_refusal');
      assert.match(summary.declined?.headline ?? '', /^Opus 5\.6 declined CH-\d+/);
      // This machine keeps the refusal for the account, by target version.
      const account = (await c.accounts.active())!;
      assert.deepEqual(
        account.solveRefusals?.map((value) => [value.model, value.targetVersionId, value.targetNo]),
        [['claude-opus-5-6', declined.workflow.selection?.targetVersionId, number]]
      );

      // A later run of the same target skips Opus 5.6, saying why; it is stopped at its start here.
      let started = null as StartRoutes | null;
      const again = await c.run(
        { kind: 'run', target: number, fresh: false, providers: ['anthropic'] },
        {
          httpClient: {
            request: async (url, message, signal) => {
              if (message.method === 'POST' && url.pathname === '/v2/selected-runs') {
                started = JSON.parse(String(message.body));
                return refusal(409, 'WORKFLOW_ACTIVE');
              }
              return f.http.request(url, message, signal);
            },
          },
        }
      );
      assert.match(
        again.output,
        new RegExp(`Opus 5\\.6 declined CH-${number} on [A-Z][a-z]{2} \\d{1,2} · running on Fable 5\\.2\\n`)
      );
      assert.deepEqual(started?.routes, [{ provider: 'anthropic', mode: 'subscription' }], again.output);

      // Forgotten here, the target is tried on Opus 5.6 again. A run in a numbered slot it declines continues in that
      // slot, with the same providers.
      const forget = () => {
        const state = JSON.parse(readFileSync(c.accountFile, 'utf8'));
        for (const value of state.accounts) delete value.solveRefusals;
        writeFileSync(c.accountFile, JSON.stringify(state));
      };
      forget();
      const slotBefore = (await c.journal()).invocations.length;
      const slotted = await c.run(
        { kind: 'run', target: number, fresh: false, yes: true, slot: 2, providers: ['anthropic'] },
        {},
        { terminal: false }
      );
      assert.equal(slotted.code, EXIT.ok, slotted.output);
      const [declinedSlot, continuedSlot] = (await c.journal()).invocations
        .slice(slotBefore)
        .map((entry) => ({ ...entry, sent: entry.startRequest as unknown as StartRoutes & Record<string, unknown> }));
      assert.ok(declinedSlot?.workflow && continuedSlot?.workflow, slotted.output);
      assert.deepEqual([declinedSlot.sent.slot, continuedSlot.sent.slot], [2, 2]);
      assert.deepEqual(continuedSlot.sent.continueFrom, { workflowId: declinedSlot.workflow.id, fallback: true });
      assert.deepEqual(continuedSlot.sent.routes, [{ provider: 'anthropic', mode: 'subscription' }]);

      // A `--fresh` run excluded earlier research, which a continuation would inherit: it is not continued, and the run
      // to type keeps its options.
      forget();
      const freshBefore = (await c.journal()).invocations.length;
      const fresh = await c.run(
        { kind: 'run', target: number, fresh: true, yes: true, providers: ['anthropic'] },
        {},
        { terminal: false }
      );
      assert.equal(fresh.code, EXIT.ok, fresh.output);
      assert.equal((await c.journal()).invocations.length, freshBefore + 1, fresh.output);
      assert.doesNotMatch(fresh.output, /Continuing on/);
      assert.match(
        fresh.output,
        /Run ch run (CH-)?\d+ --fresh --yes --provider anthropic to run it on Fable 5\.2, which uses about twice as much usage per token\./
      );

      // Nor is a run given a hint typed when asked: a continuation would go without it.
      forget();
      const idea = path.join(f.scratch, 'typed-hint.md');
      await fs.writeFile(idea, 'Try a synthetic idea.\n');
      const typedBefore = (await c.journal()).invocations.length;
      const typed = await c.run(
        { kind: 'run', target: number, fresh: false, yes: true, providers: ['anthropic'] },
        { prompts: { ...later, runHint: async () => idea } }
      );
      assert.equal(typed.code, EXIT.ok, typed.output);
      const typedStarts = (await c.journal()).invocations.slice(typedBefore);
      assert.equal(typedStarts.length, 1, typed.output);
      assert.ok((typedStarts[0]!.startRequest as { hint?: unknown }).hint, typed.output);
      assert.doesNotMatch(typed.output, /Continuing on/);
      assert.match(typed.output, /to run it on Fable 5\.2, which uses about twice as much usage per token\./);
    },
    { policyDrafts: solveOnlyPolicy }
  );
});

test('#193 (go-v2.71): Opus 5.6 is the Claude lane beside Codex; its refusal ends only that lane and nothing continues it', {
  timeout: 600000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      serveLegacySolvePlans(f);
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      await opusProbed(c);
      c.native.state.scenario = opusRefuses;
      const invocations = (await c.journal()).invocations.length;
      const go = await c.run({ kind: 'go', path: null, yes: true, json: true }, {}, { terminal: false });
      assert.equal(go.code, EXIT.ok, go.output);
      // One run, on both lanes: Opus 5.6 for the Claude lane's solve, Codex as it is.
      const started = (await c.journal()).invocations.slice(invocations);
      assert.equal(started.length, 1, go.output);
      const sent = started[0]!.startRequest as unknown as StartRoutes;
      assert.deepEqual(
        [...sent.routes].sort((a, b) => a.provider.localeCompare(b.provider)),
        [
          { provider: 'anthropic', mode: 'subscription', solveModel: 'claude-opus-5-6' },
          { provider: 'openai', mode: 'subscription' },
        ]
      );
      // The refusal is said as it happens, naming the lane that goes on (unless it has already ended); the run ends as
      // Codex ended it.
      const number = Number(
        /Opus 5\.6 declined CH-(\d+) \(cryptography-related math\)(?: · synthetic-openai continues)?\n/.exec(
          go.output
        )?.[1]
      );
      assert.ok(Number.isInteger(number), go.output);
      assert.doesNotMatch(go.output, /Continuing on|which uses about twice as much usage per token/);
      const done = (await c.latest()).workflow!;
      assert.deepEqual([done.status, done.closeReason], ['completed', 'research_complete'], go.output);
      // The card's title is the run's own end; the refusal is beside it.
      assert.match(go.output, new RegExp(`Opus 5\\.6's safety check refused CH-${number}`));
      const summary = JSON.parse(go.output.trimEnd().split('\n').at(-1)!);
      assert.equal(summary.closeReason, 'research_complete');
      assert.doesNotMatch(summary.headline ?? '', /safety check refused/);
      assert.deepEqual(summary.laneRefusals, [
        { provider: 'anthropic', model: 'claude-opus-5-6', category: 'cryptanalysis' },
      ]);
      assert.equal(summary.declined, undefined);
      // The failure went as on a single route, the request ID only in its body.
      assert.ok(
        f.exchanges.some(
          (exchange) =>
            exchange.method === 'POST' &&
            exchange.path.endsWith('/failure') &&
            exchange.status === 200 &&
            exchange.body?.providerRequestIds?.includes('req_syntheticCoupledOpus')
        )
      );
      // This machine keeps the refusal: a later run of the target runs the Claude lane on its ordinary route, beside
      // Codex, and says so in one line. It is stopped at its start here.
      assert.deepEqual(
        (await c.accounts.active())!.solveRefusals?.map((value) => value.targetNo),
        [number]
      );
      let again = null as StartRoutes | null;
      const skipped = await c.run(
        { kind: 'run', target: number, fresh: false, yes: true },
        {
          httpClient: {
            request: async (url, message, signal) => {
              if (message.method === 'POST' && url.pathname === '/v2/selected-runs') {
                again = JSON.parse(String(message.body));
                return refusal(409, 'WORKFLOW_ACTIVE');
              }
              return f.http.request(url, message, signal);
            },
          },
        },
        { terminal: false }
      );
      assert.match(
        skipped.output,
        new RegExp(`Opus 5\\.6 declined CH-${number} on [A-Z][a-z]{2} \\d{1,2} · running on Fable 5\\.2\\n`)
      );
      assert.deepEqual(
        [...(again?.routes ?? [])].sort((a, b) => a.provider.localeCompare(b.provider)),
        [
          { provider: 'anthropic', mode: 'subscription' },
          { provider: 'openai', mode: 'subscription' },
        ],
        skipped.output
      );
    },
    { policyDrafts: solveOnlyPolicy }
  );
});

test('#193: with the fallback off a declined GO says how to continue; a later GO hands that problem to the ordinary route', {
  timeout: 600000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      serveLegacySolvePlans(f);
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      await opusProbed(c);
      await c.accounts.update((await c.accounts.active())!.accountId, { refusalFallback: false });
      c.native.state.scenario = opusRefuses;
      const invocations = (await c.journal()).invocations.length;
      const go = await c.run({ kind: 'go', path: null, providers: ['anthropic'] });
      assert.equal(go.code, EXIT.ok, go.output);
      assert.equal((await c.journal()).invocations.length, invocations + 1, go.output);
      const number = Number(/Opus 5\.6's safety check refused CH-(\d+)/.exec(go.output)?.[1]);
      assert.ok(Number.isInteger(number), go.output);
      assert.match(
        go.output,
        new RegExp(
          `Run ch run CH-${number} --provider anthropic to run it on Fable 5\\.2, which uses about twice as much usage per token\\.`
        )
      );
      assert.doesNotMatch(go.output, /Continuing on/);

      // The next GO puts the same problem next: Opus 5.6 declined it here, so it goes to a run on the ordinary route.
      const before = (await c.journal()).invocations.length;
      const next = await c.run({ kind: 'go', path: null, providers: ['anthropic'] });
      assert.equal(next.code, EXIT.ok, next.output);
      assert.match(
        next.output,
        new RegExp(`Opus 5\\.6 declined CH-${number} on [A-Z][a-z]{2} \\d{1,2} · running on Fable 5\\.2\\n`)
      );
      assert.match(
        next.output,
        new RegExp(
          `Closed this attempt before any work on its candidate\\. Starting CH-${number} on Fable 5\\.2 instead\\.`
        )
      );
      const [handed, run] = (await c.journal()).invocations.slice(before);
      assert.ok(handed?.workflow && run?.workflow, next.output);
      // The GO was closed before any work on its candidate, for that reason.
      const closed = await f.collection('workflows').findOne({ _id: handed.workflow.id });
      assert.equal(closed?.closeReason, 'attempt_closed');
      assert.deepEqual(
        handed.operations
          .filter((operation) => operation.operation === 'closeAttempt' && operation.state !== 'rejected')
          .map((operation) => (operation.body as { reason?: string }).reason),
        ['solve_model_declined']
      );
      assert.deepEqual((run.startRequest as unknown as StartRoutes).routes, [
        { provider: 'anthropic', mode: 'subscription' },
      ]);
      const done = (await c.latest()).workflow!;
      assert.deepEqual([done.status, done.closeReason], ['completed', 'research_complete'], next.output);
    },
    { policyDrafts: solveOnlyPolicy, inventory: 1 }
  );
});

test('#193: setup asks whether a run Opus 5.6 declines continues, keeps the answer, and check shows it', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    const asked: [string, string, boolean][] = [];
    const answering = (answer: boolean) => ({
      setupPrompts: {
        ...setupAnswers,
        refusalFallback: async (question: string, help: string, initial: boolean) => {
          asked.push([question, help, initial]);
          return answer;
        },
      },
    });
    // This policy has no novelty lanes, so setup cannot check the plan; an earlier check found Opus 5.6. On until answered.
    await c.run({ kind: 'setup' });
    await opusProbed(c);
    assert.equal((await c.run({ kind: 'setup' }, answering(false))).code, EXIT.ok);
    assert.equal(asked.length, 1);
    assert.match(
      asked[0]![0],
      /^If Opus 5\.6 declines a problem, continue on (Mythos 5\.2 \(or Fable 5\.2\)|Fable 5\.2)\?$/
    );
    assert.equal(
      asked[0]![1],
      'Retries the refused step in the same run. Fable uses about twice as much usage per token.'
    );
    assert.equal(asked[0]![2], true);
    assert.equal((await c.accounts.active())!.refusalFallback, false);
    // Asked again, the saved answer is the one offered.
    await c.run({ kind: 'setup' }, answering(true));
    assert.equal(asked[1]![2], false);
    assert.equal((await c.accounts.active())!.refusalFallback, true);
    await c.run({ kind: 'setup' }, answering(false));
    const checked = await c.run({ kind: 'check' });
    assert.match(
      checked.output,
      /\nIf Opus 5\.6 declines a step, pause this run \(change it with setup\)\n/,
      checked.output
    );
  });
});

test('#193: a start naming Opus 5.6 that the policy does not offer starts once more on the ordinary route', {
  timeout: 600000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    await opusProbed(c);
    c.native.state.scenario = roleScenario;
    const invocations = (await c.journal()).invocations.length;
    const go = await c.run({ kind: 'go', path: null, providers: ['anthropic'] });
    assert.equal(go.code, EXIT.ok, go.output);
    assert.equal(
      (go.output.match(/Opus 5\.6 isn't offered for research right now, so this runs on Fable 5\.2\./g) ?? []).length,
      1,
      go.output
    );
    const [refused, started] = (await c.journal()).invocations.slice(invocations);
    assert.equal(refused?.startRejected, true, go.output);
    assert.equal((refused!.startRequest as unknown as StartRoutes).routes[0]?.solveModel, 'claude-opus-5-6');
    assert.deepEqual((started!.startRequest as unknown as StartRoutes).routes, [
      { provider: 'anthropic', mode: 'subscription' },
    ]);
    const done = (await c.latest()).workflow!;
    assert.deepEqual([done.status, done.closeReason], ['completed', 'research_complete'], go.output);
  });
});

test('go-v2.64: a known result ends a GO unsolved and is cited; a run is told of one and goes on', {
  timeout: 600000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const solves = async () => (await c.latest()).workflow!.calls.byRole.solve ?? 0;
    const cited = `A synthetic known theorem — ${knownSource.url} (Theorem 2)`;
    // A GO: its pick passes the screen, and its preparation reports a known result with no prompt. The run closes
    // without a solve, and its card says what settles the target.
    c.native.state.scenario = (task) =>
      task.profile.role === 'solve_preparation' ? knownPreparation(task, null) : roleScenario(task);
    const invocations = (await c.journal()).invocations.length;
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    const settled = (await c.latest()).workflow!;
    assert.deepEqual([settled.status, settled.closeReason], ['completed', 'known_result'], go.output);
    assert.equal(await solves(), 0, go.output);
    // 0.1.25: every pick is settled, so the command moves on twice on its own, each GO a new scout; only its last
    // card names the `go` to type again.
    assert.equal((await c.journal()).invocations.length, invocations + 3, go.output);
    assert.equal(
      go.output.match(/CH-\d+ is already settled \(known result\)\. Looking for another problem…\n/g)?.length,
      2,
      go.output
    );
    assert.equal(
      go.output.match(/is already settled: A synthetic known theorem, Theorem 2\. Nothing was solved\./g)?.length,
      2
    );
    assert.match(
      go.output,
      /CH-\d+ is already settled: A synthetic known theorem, Theorem 2\. Nothing was solved; run `ch go` again for another pick\./
    );
    assert.equal(go.output.match(/run `ch go` again for another pick/g)?.length, 1, go.output);
    assert(go.output.includes(`Known result: ${cited}\n`), go.output);
    const targetId = settled.selection!.targetId;

    // An explicit run of it: its preparation reports the known result with its prompt. The participant is told on one
    // line, without a question, and the run goes on to solve.
    c.native.state.scenario = (task) =>
      task.profile.role === 'solve_preparation'
        ? knownPreparation(task, 'Synthetic prepared solve prompt.')
        : roleScenario(task);
    const run = await c.run({ kind: 'run', target: targetId, fresh: true, yes: true });
    assert.equal(run.code, EXIT.ok, run.output);
    assert.match(
      run.output,
      /: found a known result that may already settle this target as stated: A synthetic known theorem, Theorem 2\. The run goes on\./
    );
    assert.match(run.output, ended);
    assert.ok((await solves()) > 0, run.output);
    assert(
      run.output.includes(`Known result: ${cited} · reported by its solve preparation; the run went on`),
      run.output
    );
    assert.doesNotMatch(run.output, /a known result, stated differently/);

    // The target now records a resolution, which a later screen never replaces (go-v2.50): a screen's known result is
    // only evidence, with no confirmation, and is not cited as settling anything.
    const screens = async () => (await c.latest()).workflow!.calls.byRole.novelty ?? 0;
    c.native.state.scenario = (task) => (task.profile.role === 'novelty' ? knownScreen(task) : roleScenario(task));
    const evidence = await c.run({ kind: 'run', target: targetId, fresh: true, yes: true });
    assert.equal(evidence.code, EXIT.ok, evidence.output);
    assert.equal(await screens(), 1, evidence.output);
    assert.doesNotMatch(evidence.output, /a known result, stated differently/);

    // With no record of one, a run whose screen reports a known result that the service's independent confirmation
    // agrees with: it is cited as the prior resolution, and the run goes on (go-v2.50).
    const version = (await f.collection('targets').findOne({ _id: targetId })).currentVersionId;
    const unrecorded = () => f.collection('novelty_heads').deleteMany({ targetVersionId: version });
    await unrecorded();
    const confirmed = await c.run({ kind: 'run', target: targetId, fresh: true, yes: true });
    assert.equal(confirmed.code, EXIT.ok, confirmed.output);
    assert.equal(await screens(), 2, 'the screen and its confirmation');
    assert(
      confirmed.output.includes(`Prior resolution: ${cited} · a known result, stated differently`),
      confirmed.output
    );
    assert.doesNotMatch(confirmed.output, /may already settle this target/);

    // A confirmation that disagrees: nothing is cited as settling the target, and the run goes on.
    let screened = 0;
    c.native.state.scenario = (task) =>
      task.profile.role === 'novelty' && screened++ === 0 ? knownScreen(task) : roleScenario(task);
    await unrecorded();
    const disagreed = await c.run({ kind: 'run', target: targetId, fresh: true, yes: true });
    assert.equal(disagreed.code, EXIT.ok, disagreed.output);
    assert.equal(await screens(), 2, 'the screen and its confirmation');
    assert.match(disagreed.output, ended);
    assert.doesNotMatch(disagreed.output, /Prior resolution:|a known result, stated differently|Known result:/);
  });
});

// #67 H08: a target whose record holds a proof is not attempted again, and an imported target that is not ready for
// a solve is completed by `target` into a solve-ready version.
/** Every scout answers as the first one did: it proposes the same candidate again. */
function sameScout(c: { native: { state: { scenario: (task: LaunchTask) => Record<string, unknown> } } }) {
  let first: Record<string, unknown> | null = null;
  c.native.state.scenario = (task: LaunchTask) => {
    if (task.profile.role !== 'scout') return roleScenario(task);
    return (first ??= roleScenario(task));
  };
  return () => first;
}
test('a target with a proof on record is warned about by run, which starts nothing unasked, and go never selects it (H08)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    sameScout(c);
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const targetId = (await c.latest()).workflow!.selection!.targetId;
    // Its results become a proof that the critic supported for the exact target, as the go recorded it.
    await f.collection('results').updateMany({ targetId }, { $set: { outcome: 'standard_met' } });
    const dispatches = async () => (await c.native.audits()).filter((row) => row.kind === 'dispatch').length;
    const before = await dispatches();
    // RC1 (go-v2.50): `run` reads its preview first, which warns of the proof on record; outside a terminal and without
    // --yes nothing is started. (With --yes it runs: see the HW-C case.)
    const invocation = (await c.newest()).invocationId;
    const run = await c.run({ kind: 'run', target: targetId, fresh: false });
    assert.equal(run.code, EXIT.ok, run.output);
    assert.match(run.output, /A result solved as stated is already on record for this target\.\n/);
    assert(run.output.includes(`Nothing was started. Run ch run ${targetId} --yes to start it anyway.`), run.output);
    assert.equal((await c.newest()).invocationId, invocation);
    assert.equal(await dispatches(), before);
    // #157: a GO ranks the seed inventory, and the part the proved target was promoted from is no longer offered:
    // the GO pool refuses its target, so the next GO works on another part, with no screen of the proved one.
    const { currentVersionId } = await f.collection('targets').findOne({ _id: targetId });
    const screens = () =>
      f.collection('task_operations').countDocuments({ targetVersionId: currentVersionId, 'profile.role': 'novelty' });
    const screened = await screens();
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const next = (await c.latest()).workflow!;
    assert.equal(next.command, 'go');
    assert.ok(next.selection, 'the next go selects another part');
    assert.notEqual(next.selection.targetId, targetId, 'go never selects the proved target');
    const proved = await f.collection('inventory_promotions').findOne({ targetId });
    assert.ok(proved, 'the proved target came from the seed inventory');
    // Its part was not picked again: no second promotion of it.
    assert.equal(await f.collection('inventory_promotions').countDocuments({ partId: proved.partId }), 1);
    assert.equal(await screens(), screened);
  });
});

test('target completes a catalog target that is not ready for a solve into its next version and attempts it (H08)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    sameScout(c);
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const targetId = (await c.latest()).workflow!.selection!.targetId;
    const before = await f.collection('targets').findOne({ _id: targetId });
    // The resolver proposes the question the GO promoted from the seed inventory (#157), as the server built it,
    // completed with its frozen standard.
    const promotion = await f.collection('inventory_promotions').findOne({ targetVersionId: before.currentVersionId });
    const part = await f.collection('inventory').findOne({ _id: promotion.partId });
    const proposed = f.server.inventoryCandidate(
      { partId: part._id, revision: part.revision, contentSha256: part.contentSha256, content: part.content },
      ['mathematics', 'synthetic-field'],
      { stars: 3, rationale: 'Synthetic rating.', reason: 'Synthetic pick.' }
    );
    const candidate: Record<string, unknown> = { ...proposed, difficulty: null, selectionRating: null };
    // As an imported description is: no frozen success standard.
    await f
      .collection('target_versions')
      .updateOne({ _id: before.currentVersionId }, { $set: { successStandard: null } });
    c.native.state.scenario = (task: LaunchTask) => {
      const scenario = roleScenario(task);
      if (task.profile.role !== 'target_resolution') return scenario;
      // Its retrieval is of the entry's original source, which the completion binds.
      (scenario.research as { retrieval: { sources: Record<string, unknown>[] } }).retrieval.sources = (
        candidate.sources as Record<string, unknown>[]
      )
        .filter((source) => source.role === 'original')
        .map((source) => ({
          ...source,
          retrievedAt: '2026-11-17T00:00:00.000Z',
          finding: 'Synthetic retrieval of the original source.',
          matchesExactStatement: true,
        }));
      const research = { ...(scenario.research as Record<string, unknown>), candidate, catalogChoice: targetId };
      return { ...scenario, research, submissions: [research] };
    };
    const prompts = {
      ...later,
      targetText: async () => `CH-${before.targetNo}`,
      confirmTarget: async () => 'confirm' as const,
    };
    const completed = await c.run({ kind: 'target' }, { prompts });
    assert.equal(completed.code, EXIT.ok, completed.output);
    // The proposal says that confirming adds a version to the catalog entry.
    assert.match(
      completed.output,
      /Proposed completion of catalog target CH-\d+ \(catalog title: .+\): .+\. Confirming adds what follows as its next version/
    );
    assert.match(completed.output, ended);
    const after = await f.collection('targets').findOne({ _id: targetId });
    assert.equal(after.targetNo, before.targetNo);
    const version = await f.collection('target_versions').findOne({ _id: after.currentVersionId });
    assert.deepEqual([version.versionNo, version.supersedesVersionId], [2, before.currentVersionId]);
    assert.notEqual(version.successStandard, null);
  });
});

// #67 H07: each execution delivers its API-equivalent estimate. U3 (go-v2.44): with a published conversion, the
// attempt says its share of each provider's plan week. #179 W8l: the dollars stay on the record, not the end card.
const usageConversion = {
  format: 'coldharvest.usage-conversion.v1',
  providers: (['anthropic', 'openai'] as const).map((provider) => ({
    provider,
    plan: weeklyUsagePlans[provider],
    planMonthlyUsd: 200,
    // Synthetic: small enough that this test's few cents read as whole percents.
    microusdPerPercent: provider === 'anthropic' ? 1_500 : 900,
    estimated: true,
    calibration: { method: 'Synthetic.', calibratedOn: '2026-12-09', n: null, spread: null, medianCi90: null },
  })),
};
test('each execution delivers its API-equivalent estimate to the server, and the attempt shows its plan-week share (H07)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      // Each execution's usage report, as its harness's own usage would price it: exactly, $0.0003.
      const priced = (task: LaunchTask, root: string) => {
        const inner = c.native.executor(task, root);
        return {
          ...inner,
          async dispatchLaunch(...args: Parameters<typeof inner.dispatchLaunch>) {
            const outcome = await inner.dispatchLaunch(...args);
            for (const name of ['usage-report.json', 'usage-ledger.json'])
              await fs.chmod(path.join(args[0].directory, name), 0o600).catch(() => {});
            await writeUsageReport(args[0].directory, {
              estimateMicrousd: {
                ordinaryInput: 100,
                cacheRead: 0,
                cacheWrite: { low: 0, high: 0 },
                output: 200,
                total: { low: 300, high: 300 },
              },
            });
            return outcome;
          },
        };
      };
      // Without a priced usage report nothing is stated for an execution. #179 W8l: no attempt states its dollars.
      const unpriced = await c.run({ kind: 'go', path: null });
      assert.equal(unpriced.code, EXIT.ok, unpriced.output);
      assert.doesNotMatch(unpriced.output, /\n(?:Cost|Billed by provider): /);
      // U3: with no dollars recorded, no share of a week is stated.
      assert.doesNotMatch(unpriced.output, /\nUsage: /);
      const go = await c.run({ kind: 'go', path: null }, { executor: priced });
      assert.equal(go.code, EXIT.ok, go.output);
      const workflowId = (await c.latest()).workflow!.id;
      const executions = await f.collection('executions').find({ workflowId }).toArray();
      const estimates = executions.map(
        (execution: { apiEquivalentEstimate: { amountMicrousd: number | null; completeness: string } }) =>
          execution.apiEquivalentEstimate
      );
      // Every execution's estimate is on the server's record, from its usage report (each search added at $0.01).
      assert(estimates.length > 0);
      for (const estimate of estimates) {
        assert.notEqual(estimate.amountMicrousd, null, JSON.stringify(estimates));
        assert.equal((estimate.amountMicrousd! - 300) % 10_000, 0, JSON.stringify(estimate));
      }
      // #179 W8l: their sum is not on the end card.
      assert.doesNotMatch(go.output, /\n(?:Cost|Billed by provider): /);
      // U3: the plan the real server planned pins the conversion, and the end card states each subscription provider's
      // share of its plan week from those same executions, in the contract's words.
      const shares = usageConversion.providers.flatMap(({ provider, microusdPerPercent }) => {
        const own = executions.filter(
          (execution: { provider: string; accessMode: string; receiptState?: string }) =>
            execution.provider === provider &&
            execution.accessMode === 'subscription' &&
            execution.receiptState !== 'rejected_before_execution'
        );
        if (!own.length) return [];
        const microusd = own.reduce(
          (total: number, execution: { apiEquivalentEstimate: { amountMicrousd: number } }) =>
            total + execution.apiEquivalentEstimate.amountMicrousd,
          0
        );
        const complete = own.every(
          (execution: { apiEquivalentEstimate: { completeness: string } }) =>
            execution.apiEquivalentEstimate.completeness === 'complete'
        );
        return [
          (complete ? weeklyUsageText.share : weeklyUsageText.atLeastShare)(microusd / microusdPerPercent, provider),
        ];
      });
      assert(shares.length > 0);
      assert(go.output.includes(`\nUsage: ${shares.join(' · ')}\n`), go.output);
    },
    { usageConversion }
  );
});

// #67 H03: an attempt writes its results folder where its command ran, and `sync` rebuilds it.
/** Every file under `root`, relative and sorted, with its bytes' digest. */
async function folderFiles(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else
        files.set(
          path.relative(root, full).split(path.sep).join('/'),
          createHash('sha256')
            .update(await fs.readFile(full))
            .digest('hex')
        );
    }
  };
  await walk(root);
  return new Map([...files.entries()].sort(([a], [b]) => a.localeCompare(b)));
}
test('go writes its results folder here, with no private file, and sync rebuilds it (H03)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const here = path.join(f.scratch, 'where-go-ran');
    await fs.mkdir(here);
    c.place.cwd = here;
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    const workflow = (await c.latest()).workflow!;
    const { targetNo } = await f.collection('targets').findOne({ _id: workflow.selection!.targetId });
    const folder = path.join(here, `coldharvest-${targetNo}-${workflow.runId!.slice(0, 8)}`);
    assert.match(go.output, /\nResults: /);
    assert(go.output.includes(folder), go.output);
    const files = await folderFiles(folder);
    const names = [...files.keys()];
    for (const expected of ['README.md', 'target.json', 'target.md', '.ch/results.json'])
      assert(names.includes(expected), `${expected}\n${names.join('\n')}`);
    assert(
      names.some((name) => name.startsWith('screen/')),
      names.join('\n')
    );
    assert.equal(names.filter((name) => /^results\/solve-\d+\.json$/.test(name)).length, 2, names.join('\n'));
    assert.equal(names.filter((name) => /^critiques\/critique-\d+\.json$/.test(name)).length, 2, names.join('\n'));
    // Each solve's produced files are there under its own folder.
    assert(
      names.some((name) => /^files\/solve-\d+\/check\.py$/.test(name)),
      names.join('\n')
    );
    // Only what each solve produced is under files/: no input, execution record or command output by artifact id.
    assert(
      !names.some(
        (name) => /(^|\/)retained\//.test(name) || name.startsWith('unaccepted/') || name.startsWith('unassigned/')
      ),
      names.join('\n')
    );
    // Each finding of the run is there under the identity its critiques review it by.
    const findingIds = (await f.collection('findings').find({ runId: workflow.runId }).toArray()).map(
      (finding: { _id: string }) => finding._id
    );
    assert(findingIds.length > 0);
    for (const id of findingIds) assert(names.includes(`findings/${id}.json`), `${id}\n${names.join('\n')}`);
    for (const name of names.filter((value) => value.startsWith('critiques/')))
      for (const reviewed of JSON.parse(await fs.readFile(path.join(folder, name), 'utf8')).findings)
        assert(names.includes(`findings/${reviewed.findingId}.json`), reviewed.findingId);
    // Nothing private: no raw stream, usage ledger or report, prompt, prepared input or journal.
    for (const name of names)
      assert.doesNotMatch(
        name,
        /stdout\.ndjson|stderr|usage-ledger|usage-report|system\.txt|prepared\.json|request\.pending|journal/,
        name
      );
    // Deleted, the folder is rebuilt the same by sync; a file the participant changed is kept and reported.
    await fs.rm(folder, { recursive: true, force: true });
    const synced = await c.run({ kind: 'sync', path: null });
    assert.equal(synced.code, EXIT.ok, synced.output);
    assert.deepEqual(await folderFiles(folder), files);
    const indexFile = noveltyIndexFile(c.env);
    await fs.rename(indexFile, `${indexFile}.saved`);
    await fs.mkdir(indexFile, { mode: 0o700 });
    await fs.unlink(path.join(folder, 'target.json'));
    const unsafeIndex = await c.run({ kind: 'sync', path: null });
    assert.equal(unsafeIndex.code, EXIT.setup, unsafeIndex.output);
    assert.match(unsafeIndex.output, /The run index could not be rebuilt/);
    assert.equal((await folderFiles(folder)).get('target.json'), files.get('target.json'));
    assert((await fs.lstat(indexFile)).isDirectory());
    await fs.rmdir(indexFile);
    await fs.rename(`${indexFile}.saved`, indexFile);
    await fs.writeFile(path.join(folder, 'README.md'), 'My own notes.\n');
    await fs.rm(path.join(folder, 'target.json'));
    const again = await c.run({ kind: 'sync', path: null });
    assert.match(again.output, /1 files written/);
    assert.match(again.output, /1 files differ from what was delivered and were kept as they are: README\.md/);
    assert.equal(await fs.readFile(path.join(folder, 'README.md'), 'utf8'), 'My own notes.\n');
    assert.equal((await folderFiles(folder)).get('target.json'), files.get('target.json'));
    // A summary this folder wrote that has since moved on (it still holds what was recorded) is brought up to date.
    const record = path.join(folder, '.ch', 'results.json');
    const stale = Buffer.from('# An older summary\n');
    await fs.writeFile(path.join(folder, 'README.md'), stale);
    const recorded = JSON.parse(await fs.readFile(record, 'utf8'));
    recorded.files.find((file: { path: string }) => file.path === 'README.md').sha256 = createHash('sha256')
      .update(stale)
      .digest('hex');
    await fs.writeFile(record, JSON.stringify(recorded));
    const refreshed = await c.run({ kind: 'sync', path: null });
    assert.equal(refreshed.code, EXIT.ok, refreshed.output);
    assert.doesNotMatch(refreshed.output, /differ from what was delivered/);
    assert.equal((await folderFiles(folder)).get('README.md'), files.get('README.md'));
    // One writer at a time per folder: while another live command holds the folder's lock, a sync changes nothing
    // and says so; a lock left by a process that is gone is taken over.
    const lockRoot = path.join(path.dirname(launchJournalRoot(c.env)), 'results-locks');
    const physical = path.join(await fs.realpath(path.dirname(folder)), path.basename(folder));
    const lock = path.join(
      lockRoot,
      `${createHash('sha256').update(physical.normalize('NFC').toLowerCase().normalize('NFC')).digest('hex')}.lock.d`
    );
    const liveMarker = path.join(lock, `${process.pid}-${randomUUID()}`);
    await fs.mkdir(lock, { recursive: true });
    await fs.writeFile(liveMarker, '');
    await fs.rm(path.join(folder, 'target.json'));
    const busy = await c.run({ kind: 'sync', path: null });
    assert.equal(busy.code, EXIT.setup, busy.output);
    assert.match(busy.output, /Another command is writing this results folder now/);
    await assert.rejects(fs.lstat(path.join(folder, 'target.json')));
    // The same folder reached through a linked directory is the same folder, under the same lock.
    const alias = path.join(f.scratch, 'alias-of-here');
    await fs.symlink(here, alias);
    const aliased = await c.run({ kind: 'sync', path: path.join(alias, path.basename(folder)) });
    assert.equal(aliased.code, EXIT.setup, aliased.output);
    assert.match(aliased.output, /Another command is writing this results folder now/);
    const caseAlias = await c.run({ kind: 'sync', path: path.join(here, path.basename(folder).toUpperCase()) });
    assert.equal(caseAlias.code, EXIT.setup, caseAlias.output);
    assert.match(caseAlias.output, /Another command is writing this results folder now/);
    await fs.unlink(liveMarker);
    const exited = spawnSync(process.execPath, ['-e', '']).pid;
    await fs.writeFile(path.join(lock, `${exited}-${randomUUID()}`), '');
    const other = await client(f, c.env.HOME, c.native);
    // Each command refreshes its own copy of settings while both use the
    // same invocation journal and results lock directory.
    const accountCopy = path.join(path.dirname(c.accountFile), 'second-launch-accounts.json');
    await fs.copyFile(c.accountFile, accountCopy);
    const finishEvidence = Promise.withResolvers<void>();
    const evidenceReaders = new Set<string>();
    const transportFor = (reader: string): typeof f.http => ({
      async request(url, message, signal) {
        if (url.pathname.endsWith('/evidence') && !evidenceReaders.has(reader)) {
          evidenceReaders.add(reader);
          if (evidenceReaders.size === 1) await finishEvidence.promise;
        }
        return f.http.request(url, message, signal);
      },
    });
    const contenders = [
      c.run({ kind: 'sync', path: null }, { httpClient: transportFor('default') }),
      other.run(
        { kind: 'sync', path: folder },
        { httpClient: transportFor('explicit'), accounts: new LaunchAccounts(accountCopy) }
      ),
    ];
    // Both contenders start with the same stale lock. Hold the first evidence
    // read so a command that reads before locking could still publish first.
    const competing = await Promise.race(contenders).finally(() => finishEvidence.resolve());
    const results = await Promise.all(contenders);
    assert.equal(competing.code, EXIT.setup, competing.output);
    assert.match(competing.output, /Another command is writing this results folder now/);
    assert.equal(evidenceReaders.size, 1);
    assert.deepEqual(
      results.map((result) => result.code).sort(),
      [EXIT.ok, EXIT.setup],
      results.map((result) => result.output).join('\n')
    );
    assert.deepEqual(await folderFiles(folder), files);
    await assert.rejects(fs.lstat(lock));
    // This PID now belongs to the test runner, not the process that created the old lock.
    await fs.mkdir(lock);
    await fs.writeFile(path.join(lock, `${process.pid}-${randomUUID()}`), 'different process generation');
    const reusedPid = await c.run({ kind: 'sync', path: folder });
    assert.equal(reusedPid.code, EXIT.ok, reusedPid.output);
    await assert.rejects(fs.lstat(lock), { code: 'ENOENT' });
    // A write from an older state of the attempt than the folder holds (a sync that read before the attempt's own
    // final write) rolls nothing back.
    const newer = JSON.parse(await fs.readFile(record, 'utf8'));
    await fs.writeFile(record, JSON.stringify({ ...newer, workflowRevision: newer.workflowRevision + 1000 }));
    const rolledBack = await c.run({ kind: 'sync', path: null });
    assert.equal(rolledBack.code, EXIT.setup, rolledBack.output);
    assert.match(rolledBack.output, /already holds a newer state of this attempt/);
    await fs.writeFile(record, JSON.stringify(newer));
    // A write killed after publishing a summary left the record claiming it as pending beside the old digest: the
    // summary is still recognized as this folder's own and brought up to date, not reported as changed.
    const killed = Buffer.from('# A summary a killed write published\n');
    await fs.writeFile(path.join(folder, 'README.md'), killed);
    const claimed = JSON.parse(await fs.readFile(record, 'utf8'));
    const readmeEntry = claimed.files.find((file: { path: string }) => file.path === 'README.md');
    readmeEntry.sha256 = createHash('sha256').update('# The summary before it\n').digest('hex');
    readmeEntry.pending = [createHash('sha256').update(killed).digest('hex')];
    await fs.writeFile(record, JSON.stringify(claimed));
    const afterKill = await c.run({ kind: 'sync', path: null });
    assert.equal(afterKill.code, EXIT.ok, afterKill.output);
    assert.doesNotMatch(afterKill.output, /differ from what was delivered/);
    assert.equal((await folderFiles(folder)).get('README.md'), files.get('README.md'));
    // A file this folder wrote where the new set needs a folder (the files of another execution) gives way first.
    const asFile = Buffer.from('an earlier file at a path that is now a folder\n');
    await fs.rm(path.join(folder, 'screen'), { recursive: true });
    await fs.writeFile(path.join(folder, 'screen'), asFile);
    const typed = JSON.parse(await fs.readFile(record, 'utf8'));
    typed.files = typed.files.filter((file: { path: string }) => !file.path.startsWith('screen/'));
    typed.files.push({ path: 'screen', sha256: createHash('sha256').update(asFile).digest('hex') });
    await fs.writeFile(record, JSON.stringify(typed));
    const retyped = await c.run({ kind: 'sync', path: null });
    assert.equal(retyped.code, EXIT.ok, retyped.output);
    assert.deepEqual(await folderFiles(folder), files);
    // A file this folder wrote that it no longer holds is removed; one the participant changed is left.
    const gone = Buffer.from('{"retained":"earlier"}\n'),
      changed = Buffer.from('{"retained":"also earlier"}\n');
    await fs.mkdir(path.join(folder, 'unaccepted'));
    await fs.writeFile(path.join(folder, 'unaccepted', 'solve-1.json'), gone);
    await fs.writeFile(path.join(folder, 'unaccepted', 'solve-2.json'), 'Changed by me.\n');
    const withOld = JSON.parse(await fs.readFile(record, 'utf8'));
    withOld.files.push(
      { path: 'unaccepted/solve-1.json', sha256: createHash('sha256').update(gone).digest('hex') },
      { path: 'unaccepted/solve-2.json', sha256: createHash('sha256').update(changed).digest('hex') }
    );
    await fs.writeFile(record, JSON.stringify(withOld));
    assert.equal((await c.run({ kind: 'sync', path: null })).code, EXIT.ok);
    assert.deepEqual(await fs.readdir(path.join(folder, 'unaccepted')), ['solve-2.json']);
    await fs.rm(path.join(folder, 'unaccepted'), { recursive: true });
    // A link inside the folder is never followed, even to a directory that is already there.
    const produced = names.find((name) => /^files\/solve-\d+\/check\.py$/.test(name))!;
    const away = path.join(f.scratch, 'away');
    await fs.rename(path.join(folder, 'files'), away);
    await fs.rm(path.join(away, ...produced.split('/').slice(1)));
    await fs.symlink(away, path.join(folder, 'files'));
    const through = await c.run({ kind: 'sync', path: null });
    assert.equal(through.code, EXIT.setup, through.output);
    assert.match(through.output, /holds a link or a file where a folder is needed/);
    await assert.rejects(fs.lstat(path.join(away, ...produced.split('/').slice(1))));
    // A directory holding anything that is not this attempt's folder is never written into.
    const unrelated = path.join(f.scratch, 'unrelated');
    await fs.mkdir(unrelated);
    await fs.writeFile(path.join(unrelated, 'README.md'), 'Someone else’s project.\n');
    const foreign = await c.run({ kind: 'sync', path: unrelated });
    assert.equal(foreign.code, EXIT.setup, foreign.output);
    assert.match(foreign.output, /not this attempt’s results folder/);
    assert.deepEqual([...(await folderFiles(unrelated)).keys()], ['README.md']);
    // A write that stopped partway left the attempt's record (written first, listing nothing yet) and some files:
    // sync finishes it there, with nothing reported as changed.
    await fs.rm(path.join(folder, 'files'), { force: true });
    await fs.rename(away, path.join(folder, 'files'));
    await fs.rm(path.join(folder, 'target.json'));
    const partial = JSON.parse(await fs.readFile(record, 'utf8'));
    await fs.writeFile(record, JSON.stringify({ ...partial, files: [] }));
    const finished = await c.run({ kind: 'sync', path: null });
    assert.equal(finished.code, EXIT.ok, finished.output);
    assert.doesNotMatch(finished.output, /differ from what was delivered/);
    assert.deepEqual(await folderFiles(folder), files);
    // Findings other runs add to the target later (more than a page, newer than this run's) take none of this
    // run's away: every one is still read and kept.
    const elsewhereRan = path.join(f.scratch, 'next-attempt');
    await fs.mkdir(elsewhereRan);
    c.place.cwd = elsewhereRan;
    const next = await c.run({ kind: 'run', target: workflow.selection!.targetId, fresh: false });
    assert.equal(next.code, EXIT.ok, next.output);
    const nextRun = (await c.latest()).workflow!.runId;
    const own = await f.collection('findings').findOne({ runId: nextRun });
    await f.collection('findings').insertMany(
      Array.from({ length: 210 }, (_, at) => ({
        ...own,
        _id: randomUUID(),
        createdAt: new Date(Date.now() - 1000 + at),
      }))
    );
    c.place.cwd = here;
    const later = await c.run({ kind: 'sync', path: folder });
    assert.equal(later.code, EXIT.ok, later.output);
    const afterLater = [...(await folderFiles(folder)).keys()].filter((name) => name.startsWith('findings/'));
    assert.deepEqual(afterLater.sort(), findingIds.map((id: string) => `findings/${id}.json`).sort());
    // A given path is written there instead.
    const elsewhere = path.join(f.scratch, 'elsewhere');
    const moved = await c.run({ kind: 'sync', path: elsewhere });
    assert.equal(moved.code, EXIT.ok, moved.output);
    assert.equal((await folderFiles(elsewhere)).get('target.json'), files.get('target.json'));
    // A link where the folder would be is never followed: nothing is written through it.
    const outside = path.join(f.scratch, 'outside');
    await fs.mkdir(outside);
    const linked = path.join(f.scratch, 'linked');
    await fs.symlink(outside, linked);
    const refused = await c.run({ kind: 'sync', path: linked });
    assert.equal(refused.code, EXIT.setup, refused.output);
    assert.match(refused.output, /holds a link or a file where a folder is needed/);
    assert.deepEqual(await fs.readdir(outside), []);
    const lean = path.join(folder, 'lean');
    await fs.mkdir(path.join(lean, 'evidence'), { recursive: true });
    const leanBytes = Buffer.from('theorem main : True := by trivial\n');
    const oldLog = Buffer.from([0x00, 0xff, 0x0a]);
    await fs.writeFile(path.join(lean, 'Main.lean'), leanBytes);
    await fs.writeFile(path.join(lean, 'evidence', 'build.log'), oldLog);
    const withLean = JSON.parse(await fs.readFile(record, 'utf8'));
    withLean.files.push({ path: 'lean/Main.lean', sha256: createHash('sha256').update(leanBytes).digest('hex') });
    await fs.writeFile(record, JSON.stringify(withLean));
    const beforeLean = await folderFiles(lean);
    await fs.unlink(path.join(folder, 'target.json'));
    const withVerification = await c.run({ kind: 'sync', path: folder });
    assert.equal(withVerification.code, EXIT.ok, withVerification.output);
    assert.deepEqual(await folderFiles(lean), beforeLean);
    assert.equal((await folderFiles(folder)).get('target.json'), files.get('target.json'));
    const leanOnly = path.join(f.scratch, 'lean-only');
    await fs.mkdir(path.join(leanOnly, 'lean'), { recursive: true });
    await fs.writeFile(path.join(leanOnly, 'lean', 'Main.lean'), leanBytes);
    const restoredWithLean = await c.run({ kind: 'sync', path: leanOnly });
    assert.equal(restoredWithLean.code, EXIT.ok, restoredWithLean.output);
    assert.deepEqual(await fs.readFile(path.join(leanOnly, 'lean', 'Main.lean')), leanBytes);
    assert.ok((await folderFiles(leanOnly)).has('target.json'));
    const unrelatedLean = path.join(f.scratch, 'unrelated-lean-file');
    await fs.mkdir(unrelatedLean);
    await fs.writeFile(path.join(unrelatedLean, 'lean'), leanBytes);
    const fileNamedLean = await c.run({ kind: 'sync', path: unrelatedLean });
    assert.equal(fileNamedLean.code, EXIT.setup, fileNamedLean.output);
    assert.deepEqual(await fs.readdir(unrelatedLean), ['lean']);
  });
});

test('go refuses a results path that already holds files before anything starts (H03)', async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const taken = path.join(f.scratch, 'taken');
    await fs.mkdir(taken);
    await fs.writeFile(path.join(taken, 'notes.txt'), 'Mine.\n');
    const go = await c.run({ kind: 'go', path: taken });
    assert.equal(go.code, EXIT.usage, go.output);
    assert.match(go.output, /Nothing was started/);
    assert.equal((await c.native.audits()).length, 0);
    assert.deepEqual(await fs.readdir(taken), ['notes.txt']);
    const orphan = await c.run({ kind: 'go', path: path.join(f.scratch, 'missing', 'results') });
    assert.equal(orphan.code, EXIT.usage, orphan.output);
    assert.match(orphan.output, /parent directory does not exist[\s\S]*Nothing was started/);
    assert.equal((await c.native.audits()).length, 0);
  });
});

test('sync --path writes a copy without taking over where the attempt writes its own folder (H03)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const here = path.join(f.scratch, 'where-go-ran');
    await fs.mkdir(here);
    c.place.cwd = here;
    // The attempt's own folder cannot be written at its end: nothing is recorded for it.
    await fs.chmod(here, 0o555);
    const go = await c.run({ kind: 'go', path: null });
    await fs.chmod(here, 0o755);
    assert.equal(go.code, EXIT.ok, go.output);
    assert.match(go.output, /The results folder was not written/);
    assert.equal((await c.latest()).workspace, null);
    const copy = path.join(f.scratch, 'copy');
    assert.equal((await c.run({ kind: 'sync', path: copy })).code, EXIT.ok);
    assert.equal((await c.latest()).workspace, null);
    // A plain sync still writes the attempt's own folder where its command ran, and records it.
    const synced = await c.run({ kind: 'sync', path: null });
    assert.equal(synced.code, EXIT.ok, synced.output);
    const workflow = (await c.latest()).workflow!;
    const { targetNo } = await f.collection('targets').findOne({ _id: workflow.selection!.targetId });
    const folder = path.join(here, `coldharvest-${targetNo}-${workflow.runId!.slice(0, 8)}`);
    assert.equal((await c.latest()).workspace?.path, folder);
    assert.deepEqual(await folderFiles(folder), await folderFiles(copy));
    // #106: a directory holding anything but this attempt's folder is not adopted.
    const unrelated = path.join(f.scratch, 'unrelated');
    await fs.mkdir(path.join(unrelated, 'lean'), { recursive: true });
    await fs.writeFile(path.join(unrelated, 'lean', 'Main.lean'), 'theorem unrelated : True := trivial');
    const refused = await c.run({ kind: 'sync', path: unrelated, relocate: true });
    assert.equal(refused.code, EXIT.setup, refused.output);
    assert.match(refused.output, /needs an empty directory or this attempt’s own results folder/);
    assert.equal((await c.latest()).relocated, undefined);
    assert.deepEqual([...(await folderFiles(unrelated)).keys()], ['lean/Main.lean']);
    // Relocation makes the Linux copy the attempt's own folder. The earlier folder is neither read nor changed.
    await fs.writeFile(path.join(folder, 'notes.md'), 'kept where it was');
    const earlier = await folderFiles(folder);
    const relocated = await c.run({ kind: 'sync', path: copy, relocate: true });
    assert.equal(relocated.code, EXIT.ok, relocated.output);
    assert.match(relocated.output, /now the attempt’s results folder/);
    assert.match(relocated.output, /Previous folder, not read or changed/);
    const moved = await c.latest();
    assert.equal(moved.workspace?.path, folder);
    assert.ok(moved.relocated);
    assert.equal((await c.indexRows()).find((row) => row.attemptId === workflow.id)?.resultsPath, moved.relocated);
    await assert.rejects(fs.lstat(path.join(copy, 'notes.md')), { code: 'ENOENT' });
    assert.deepEqual(await folderFiles(folder), earlier);
    // A plain sync now restores the relocated folder, and an index rebuild keeps it.
    const restored = [...(await folderFiles(copy)).keys()].find((name) => !name.startsWith('.ch/'))!;
    await fs.rm(path.join(copy, restored));
    const again = await c.run({ kind: 'sync', path: null });
    assert.equal(again.code, EXIT.ok, again.output);
    assert.ok((await folderFiles(copy)).has(restored));
    assert.deepEqual(await folderFiles(folder), earlier);
    assert.equal((await c.indexRows()).find((row) => row.attemptId === workflow.id)?.resultsPath, moved.relocated);
    // Rerunning it (as after an index row that could not be saved) still names the folder the attempt had before.
    const same = await c.run({ kind: 'sync', path: copy, relocate: true });
    assert.equal(same.code, EXIT.ok, same.output);
    assert.match(same.output, /now the attempt’s results folder/);
    assert.match(same.output, /Previous folder, not read or changed/);
    assert.equal((await c.latest()).relocated, moved.relocated);
  });
});

for (const start of ['lost reply', 'recorded reply']) {
  test(`sync respects a GO reservation before and after a close on another machine (${start})`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const parallelRunOwner = { participantId: f.account.participant.id, maxSlots: 2 };
      f.store.access = { prelaunch: false, signupsPaused: false, parallelRunOwner };
      await f.restart();
      const here = await client(f);
      const there = await client(f, path.join(f.scratch, 'other'));
      for (const c of [here, there]) {
        await c.run({ kind: 'login' });
        await c.run({ kind: 'setup' });
      }
      // Leave a completed attempt in both slots. Neither may take over a missing GO destination.
      const first = await here.run({ kind: 'go', path: null });
      assert.equal(first.code, EXIT.ok, first.output);
      const target = (await here.latest()).workflow!.selection!.targetId;
      f.advance(1000);
      const sibling = await here.run({ kind: 'run', target, fresh: false, yes: true, slot: 2 });
      assert.equal(sibling.code, EXIT.ok, sibling.output);
      const numbered = await here.latest();
      assert.ok(numbered.startRequest && 'slot' in numbered.startRequest && numbered.startRequest.slot === 2);
      const attemptId = numbered.workflow!.id;
      const folder = path.join(f.scratch, 'reserved');
      const go = { kind: 'go', path: folder } as const;
      const sync = { kind: 'sync', path: folder, attemptId } as const;
      const isStart = (exchange: { method: string; path: string }) =>
        exchange.method === 'POST' && exchange.path === '/v2/target-requests';
      if (start === 'lost reply') {
        f.loseNext(isStart);
        await died(here.run(go), /Synthetic lost response/);
        assert.equal((await here.newest()).workflow, null);
      } else {
        const executor: LaunchOptions['executor'] = (task, root) => ({
          ...here.native.executor(task, root),
          dispatchLaunch: async () => {
            throw new Error('Synthetic stop before native call.');
          },
        });
        await died(here.run(go, { executor }), /Synthetic stop before native call/);
        assert.equal((await here.newest()).workflow!.runId, null);
      }
      const pending = await here.newest();
      assert.equal(pending.destination, folder);
      const before = await here.native.audits();
      const starts = f.exchanges.filter(isStart).length;
      const refused = await here.run(sync);
      assert.equal(refused.code, EXIT.setup, refused.output);
      assert.match(refused.output, /different attempt/);
      assert.doesNotMatch(refused.output, /ch (resume|close|sync)\b/);
      const plain = await here.run({ kind: 'sync', path: folder });
      assert.match(plain.output, /no run yet|reserved/);
      await assert.rejects(fs.lstat(folder), { code: 'ENOENT' });
      assert.deepEqual(await here.newest(), pending);
      f.advance(100000);
      const closed = await there.run({ kind: 'close' }, { prompts: { ...later, closeAttempt: async () => true } });
      assert.equal(closed.code, EXIT.ok, closed.output);
      assert.match(closed.output, /Attempt closed/);
      // Only the service knows the GO ended without a run. Its now-vacant destination can be reused.
      const restored = await here.run(sync);
      assert.equal(restored.code, EXIT.ok, restored.output);
      assert.equal(await resultsFolderWorkflow(folder), attemptId);
      assert.equal(f.exchanges.filter(isStart).length, starts);
      assert.deepEqual(await here.native.audits(), before);
      assert.deepEqual(await there.native.audits(), []);
    });
  });
}

test('sync rechecks a numbered relocation when GO reserves its destination after selection', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const parallelRunOwner = { participantId: f.account.participant.id, maxSlots: 2 };
    f.store.access = { prelaunch: false, signupsPaused: false, parallelRunOwner };
    await f.restart();
    const here = await client(f);
    const other = await client(f, f.scratch, here.native);
    await here.run({ kind: 'login' });
    await here.run({ kind: 'setup' });
    const first = await here.run({ kind: 'go', path: null });
    assert.equal(first.code, EXIT.ok, first.output);
    const target = (await here.latest()).workflow!.selection!.targetId;
    f.advance(1000);
    const sibling = await here.run({ kind: 'run', target, fresh: false, yes: true, slot: 2 });
    assert.equal(sibling.code, EXIT.ok, sibling.output);
    const numbered = await here.latest();
    const attemptId = numbered.workflow!.id;
    const folder = path.join(f.scratch, 'reserved');
    const alias = path.join(f.scratch, 'alias');
    await fs.symlink(f.scratch, alias, 'dir');
    const before = await here.native.audits();
    const isStart = (exchange: { method: string; path: string }) =>
      exchange.method === 'POST' && exchange.path === '/v2/target-requests';
    const starts = f.exchanges.filter(isStart).length;
    let interrupted = false;
    const httpClient: LaunchOptions['httpClient'] = {
      async request(url, message, signal) {
        // Selection is complete. The other terminal starts a GO and loses the service's reply.
        if (!interrupted && url.pathname === `/v2/workflows/${attemptId}`) {
          interrupted = true;
          f.loseNext(isStart);
          await died(other.run({ kind: 'go', path: folder }), /Synthetic lost response/);
        }
        return f.http.request(url, message, signal);
      },
    };
    const result = await here.run(
      { kind: 'sync', path: path.join(alias, 'reserved'), attemptId, relocate: true },
      { httpClient }
    );
    assert.ok(interrupted);
    const pending = await other.newest();
    assert.equal(pending.destination, folder);
    assert.equal(pending.workflow, null);
    assert.equal(result.code, EXIT.setup, result.output);
    assert.match(result.output, /reserved|different attempt/);
    assert.doesNotMatch(result.output, /ch (?:resume|close|sync)(?:\.|\n|$)/);
    await assert.rejects(fs.lstat(folder), { code: 'ENOENT' });
    assert.deepEqual(
      (await here.journal()).invocations.find((row) => row.workflow?.id === attemptId),
      numbered
    );
    assert.equal(f.exchanges.filter(isStart).length, starts + 1);
    assert.deepEqual(await here.native.audits(), before);
  });
});

for (const when of ['while sync holds the folder lock', 'after sync fills the checked folder']) {
  test(`GO refuses a competing destination ${when}`, { timeout: 180000 }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const here = await client(f);
      const other = await client(f, f.scratch, here.native);
      await here.run({ kind: 'login' });
      await here.run({ kind: 'setup' });
      const first = await here.run({ kind: 'go', path: null });
      assert.equal(first.code, EXIT.ok, first.output);
      const earlier = await here.latest();
      const folder = path.join(f.scratch, 'competing');
      const before = await here.native.audits();
      const sync = { kind: 'sync', path: folder } as const;
      const go = { kind: 'go' as const, path: folder, workTypes: ['open_problem'] };
      let exported: Awaited<ReturnType<typeof here.run>> | undefined;
      let started: Awaited<ReturnType<typeof here.run>> | undefined;
      let posted = false;
      const httpClient: typeof f.http = {
        async request(url, message, signal) {
          if (message.method === 'POST' && url.pathname === '/v2/target-requests') {
            posted = true;
            throw new Error('Unexpected GO start.');
          }
          if (when === 'while sync holds the folder lock' && !started && url.pathname.endsWith('/evidence'))
            started = await other.run(go, { httpClient });
          if (when === 'after sync fills the checked folder' && !exported && url.pathname === '/v2/registries')
            exported = await here.run(sync);
          return f.http.request(url, message, signal);
        },
      };
      if (when === 'while sync holds the folder lock') exported = await here.run(sync, { httpClient });
      else started = await other.run(go, { httpClient });
      assert.ok(started && exported);
      assert.equal(exported.code, EXIT.ok, exported.output);
      assert.equal(await resultsFolderWorkflow(folder), earlier.workflow!.id);
      assert.equal(posted, false, started.output);
      assert.match(started.output, /Nothing was started/);
      assert.ok(started.code === EXIT.setup || started.code === EXIT.usage, started.output);
      assert.deepEqual(await other.newest(), earlier);
      assert.deepEqual(await here.native.audits(), before);
    });
  });
}

test('sync respects an in-flight GO but releases the destination of a start that never arrived', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const here = await client(f);
    const observer = await client(f, f.scratch, here.native);
    await here.run({ kind: 'login' });
    await here.run({ kind: 'setup' });
    const initial = await here.run({ kind: 'go', path: null });
    assert.equal(initial.code, EXIT.ok, initial.output);
    const attemptId = (await here.latest()).workflow!.id;
    const folder = path.join(f.scratch, 'pending');
    const sync = { kind: 'sync', path: folder, attemptId } as const;
    const before = await here.native.audits();
    const httpClient: LaunchOptions['httpClient'] = {
      async request(url, message, signal) {
        if (message.method === 'POST' && url.pathname === '/v2/target-requests') {
          const busy = await observer.run(sync);
          assert.equal(busy.code, EXIT.setup, busy.output);
          assert.match(busy.output, /start is still in progress/);
          await assert.rejects(fs.lstat(folder), { code: 'ENOENT' });
          throw new Error('Synthetic interruption before start.');
        }
        return f.http.request(url, message, signal);
      },
    };
    await died(here.run({ kind: 'go', path: folder }, { httpClient }), /Synthetic interruption before start/);
    assert.equal((await here.newest()).workflow, null);
    const free = await observer.run(sync);
    assert.equal(free.code, EXIT.ok, free.output);
    assert.equal(await resultsFolderWorkflow(folder), attemptId);
    assert.deepEqual(await here.native.audits(), before);
  });
});

test('sync restores the most recent owner of a reused results path and refuses the older attempt', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const folder = path.join(f.scratch, 'reused');
    const finish = async (suffix: string) => {
      const go = await c.run({ kind: 'go', path: folder });
      assert.equal(go.code, EXIT.ok, go.output);
      const id = (await c.latest()).workflow!.id;
      assert.equal(await resultsFolderWorkflow(folder), id, go.output);
      await fs.rename(folder, folder + suffix);
      return id;
    };
    const older = await finish('.first');
    const current = await finish('.second');
    assert.notEqual(older, current);
    const before = await c.native.audits();
    const refused = await c.run({ kind: 'sync', path: folder, attemptId: older });
    assert.equal(refused.code, EXIT.setup, refused.output);
    assert.match(refused.output, /different attempt/);
    await assert.rejects(fs.lstat(folder), { code: 'ENOENT' });
    const restored = await c.run({ kind: 'sync', path: folder, attemptId: current });
    assert.equal(restored.code, EXIT.ok, restored.output);
    assert.equal(await resultsFolderWorkflow(folder), current);
    assert.equal(await resultsFolderWorkflow(folder + '.first'), older);
    assert.deepEqual(await c.native.audits(), before);
  });
});

test('sync uses the latest run for a destination that never acquired a run (#68 F4)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      const destination = path.join(f.scratch, 'results');
      await fs.mkdir(destination);
      const noTarget = (task: LaunchTask) => {
        const scenario = roleScenario(task);
        if (task.profile.role !== 'scout') return scenario;
        const research = {
          ...(scenario.research as Record<string, unknown>),
          outcome: { kind: 'no_target', reason: 'Synthetic search is exhausted.' },
        };
        return { ...scenario, research, submissions: [research] };
      };
      const stopSearch = { ...later, continueSearch: async () => false };
      c.native.state.scenario = noTarget;
      const empty = await c.run({ kind: 'go', path: destination }, { prompts: stopSearch });
      assert.equal(empty.code, EXIT.ok, empty.output);
      assert.equal((await c.latest()).workflow!.runId, null);

      c.native.state.scenario = roleScenario;
      const finderFolder = path.join(f.scratch, 'finder-folder');
      await fs.mkdir(finderFolder);
      let finderAppeared = false;
      const go = await c.run(
        { kind: 'go', path: finderFolder },
        {
          httpClient: {
            async request(url, message, signal) {
              if (message.method === 'POST' && url.pathname === '/v2/target-requests') {
                await fs.writeFile(path.join(finderFolder, '.DS_Store'), 'Finder metadata');
                finderAppeared = true;
              }
              return f.http.request(url, message, signal);
            },
          },
        }
      );
      assert.equal(go.code, EXIT.ok, go.output);
      const latest = (await c.latest()).workflow!;
      assert(latest.runId, go.output);
      assert(finderAppeared);
      assert((await folderFiles(finderFolder)).has('.ch/results.json'), go.output);
      assert.equal(await fs.readFile(path.join(finderFolder, '.DS_Store'), 'utf8'), 'Finder metadata');
      // Finder's metadata is harmless and the journal-only match still has no run.
      await fs.writeFile(path.join(destination, '.DS_Store'), 'Finder metadata');
      const copied = await c.run({ kind: 'sync', path: destination });
      assert.equal(copied.code, EXIT.ok, copied.output);
      assert.equal(
        JSON.parse(await fs.readFile(path.join(destination, '.ch', 'results.json'), 'utf8')).workflowId,
        latest.id
      );
      assert.equal(await fs.readFile(path.join(destination, '.DS_Store'), 'utf8'), 'Finder metadata');
      // A later run-less attempt reused the old path after its results folder
      // went away. The older run still owns the journaled path.
      await fs.rm(finderFolder, { recursive: true });
      c.native.state.scenario = noTarget;
      const open = await c.run({ kind: 'go', path: finderFolder });
      assert.equal(open.code, EXIT.ok, open.output);
      assert.equal((await c.latest()).workflow!.status, 'awaiting_search_continue');
      const reserved = await c.run({ kind: 'sync', path: finderFolder });
      assert.equal(reserved.code, EXIT.ok, reserved.output);
      assert.match(reserved.output, /attempt from this machine has no run yet/);
      const explicit = await c.run({ kind: 'sync', path: finderFolder, attemptId: latest.id });
      assert.equal(explicit.code, EXIT.setup, explicit.output);
      assert.match(explicit.output, /belongs to a different attempt/);
      await assert.rejects(fs.lstat(finderFolder), { code: 'ENOENT' });
      const laterEmpty = await c.run({ kind: 'resume' }, { prompts: stopSearch });
      assert.equal(laterEmpty.code, EXIT.ok, laterEmpty.output);
      assert.equal((await c.latest()).workflow!.runId, null);
      const earlier = await c.run({ kind: 'sync', path: finderFolder });
      assert.equal(earlier.code, EXIT.ok, earlier.output);
      assert.equal(
        JSON.parse(await fs.readFile(path.join(finderFolder, '.ch', 'results.json'), 'utf8')).workflowId,
        latest.id
      );
    },
    { inventory: 250 }
  );
});

test('run and target write their own results folders where they ran (H03)', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    assert.equal((await c.run({ kind: 'go', path: null })).code, EXIT.ok);
    const targetId = (await c.latest()).workflow!.selection!.targetId;
    const { targetNo } = await f.collection('targets').findOne({ _id: targetId });
    const folders: { folder: string; workflowId: string }[] = [];
    for (const kind of ['run', 'target'] as const) {
      const here = path.join(f.scratch, `where-${kind}-ran`);
      await fs.mkdir(here);
      c.place.cwd = here;
      const result =
        kind === 'run'
          ? await c.run({ kind: 'run', target: targetId, fresh: false })
          : await c.run(
              { kind: 'target' },
              {
                prompts: {
                  ...later,
                  targetText: async () => 'Synthetic target text.',
                  confirmTarget: async () => 'confirm',
                },
              }
            );
      assert.equal(result.code, EXIT.ok, result.output);
      const workflow = (await c.latest()).workflow!;
      const number =
        kind === 'run'
          ? targetNo
          : (await f.collection('targets').findOne({ _id: workflow.selection!.targetId })).targetNo;
      const folder = path.join(here, `coldharvest-${number}-${workflow.runId!.slice(0, 8)}`);
      assert((await folderFiles(folder)).has('README.md'), `${kind}\n${result.output}`);
      folders.push({ folder, workflowId: workflow.id });
    }
    // An older attempt's folder is rebuilt for that attempt by `sync --path`, though a newer one exists.
    const [older] = folders;
    await fs.rm(path.join(older!.folder, 'target.json'));
    const rebuilt = await c.run({ kind: 'sync', path: older!.folder });
    assert.equal(rebuilt.code, EXIT.ok, rebuilt.output);
    assert.doesNotMatch(rebuilt.output, /differ from what was delivered/);
    assert((await folderFiles(older!.folder)).has('target.json'));
    assert.equal(
      JSON.parse(await fs.readFile(path.join(older!.folder, '.ch', 'results.json'), 'utf8')).workflowId,
      older!.workflowId
    );
    // Deleted entirely, it is still known by where this machine wrote it, and is rebuilt for that attempt.
    await fs.rm(older!.folder, { recursive: true });
    const restored = await c.run({ kind: 'sync', path: older!.folder });
    assert.equal(restored.code, EXIT.ok, restored.output);
    assert.equal(
      JSON.parse(await fs.readFile(path.join(older!.folder, '.ch', 'results.json'), 'utf8')).workflowId,
      older!.workflowId
    );
  });
});

test('a solve that produced files but no valid answer still has its files in the results folder (H03)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const here = path.join(f.scratch, 'where-go-ran');
    await fs.mkdir(here);
    c.place.cwd = here;
    // Each solve runs its commands (and so produces its files), then returns an output the contract refuses.
    c.native.state.scenario = (task: LaunchTask) => {
      const scenario = roleScenario(task);
      if (task.profile.role !== 'solve') return scenario;
      const invalid = structuredClone(scenario.research) as { result: Record<string, unknown> };
      delete invalid.result.outcome;
      return { ...scenario, research: invalid, submissions: [invalid] };
    };
    const { LaunchTransfer } = await import('../../src/launch/transfer.ts');
    const { launchMutation } = await import('../../src/launch/service.ts');
    const { computationLogSchema, snapshotManifestSchema } = await import('@coldharvest/contracts/go-v2');
    const uploadJson = LaunchTransfer.prototype.uploadJson;
    const survivors = new Map<string, Buffer>();
    let survivingTask: string | null = null;
    t.mock.method(
      LaunchTransfer.prototype,
      'uploadJson',
      async function (
        this: InstanceType<typeof LaunchTransfer>,
        request: Parameters<typeof uploadJson>[0],
        signal: AbortSignal
      ) {
        if (request.label.startsWith('record:') && request.label.endsWith(':failure') && survivingTask === null) {
          assert(request.taskId);
          survivingTask = request.taskId;
          const uploads = (await this.session.entry()).uploads.filter((item) => item.taskId === request.taskId);
          const knownManifest = uploads.find((item) => item.label.startsWith('manifest:'))?.artifact;
          const knownLog = uploads.find((item) => item.purpose === 'computation_log')?.artifact;
          assert(knownManifest && knownLog);
          const manifest = await this.json(knownManifest, snapshotManifestSchema, signal);
          const log = await this.json(knownLog, computationLogSchema, signal);
          // These opaque produced files survived a capture gap. Nothing in the real execution
          // record lists them. Also exercise a journal without the current file-label convention.
          for (const [label, data] of [
            ['file:surviving-log', { ...log, omittedFiles: { ...log.omittedFiles, fileLimit: 1 } }],
            [
              'previous-client-surviving-manifest',
              { entries: [{ relativePath: 'a-user-file', artifact: manifest.entries[0]!.artifact }] },
            ],
          ] as const) {
            const bytes = Buffer.from(JSON.stringify(data));
            if (label === 'previous-client-surviving-manifest') {
              // A finalized upload whose private registration record is unavailable.
              const { service, receipt } = this.session;
              const authority = request.scope;
              assert(authority !== 'lease');
              const sha256 = createHash('sha256').update(bytes).digest('hex');
              const content = { authority, sha256, byteLength: bytes.length };
              const { artifact } = await service.call(
                'registerArtifact',
                {},
                {
                  ...launchMutation(randomUUID()),
                  ...content,
                  purpose: 'research_output',
                  mediaType: 'application/octet-stream',
                  relativePath: null,
                },
                receipt,
                signal
              );
              const params = { artifactId: artifact.id };
              await service.putChunk(
                { params: { ...params, offset: '0' }, headers: { sha256 }, authority, body: bytes },
                receipt,
                signal
              );
              await service.call(
                'finalizeArtifact',
                params,
                { ...launchMutation(randomUUID()), ...content },
                receipt,
                signal
              );
              survivors.set(artifact.id, bytes);
            } else {
              const ref = await this.upload(
                {
                  label,
                  taskId: request.taskId,
                  purpose: 'computation_log',
                  scope: request.scope,
                  mediaType: 'application/octet-stream',
                  source: { bytes },
                },
                signal
              );
              survivors.set(ref.id, bytes);
              await fs.unlink(path.join(this.store.root, 'blobs', ref.sha256));
            }
          }
        }
        return uploadJson.call(this, request, signal);
      }
    );
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    assert.match(go.output, /\nResults: /, go.output);
    const workflow = (await c.latest()).workflow!;
    const { targetNo } = await f.collection('targets').findOne({ _id: workflow.selection!.targetId });
    const folder = path.join(here, `coldharvest-${targetNo}-${workflow.runId!.slice(0, 8)}`);
    const names = [...(await folderFiles(folder)).keys()];
    assert(!names.some((name) => name.startsWith('results/')), `${names.join('\n')}\n${go.output}`);
    assert(
      names.some((name) => /^files\/solve-\d+\/check\.py$/.test(name)),
      `${names.join('\n')}\n${go.output}`
    );
    assert.equal(survivors.size, 2);
    const survivingSolve = workflow.tasks
      .filter((task) => task.role === 'solve')
      .findIndex((task) => task.id === survivingTask);
    assert(survivingSolve >= 0);
    for (const [id, bytes] of survivors) {
      assert.deepEqual(await fs.readFile(path.join(folder, 'unassigned', `solve-${survivingSolve + 1}`, id)), bytes);
      assert.equal(f.exchanges.filter((exchange) => exchange.path === `/v2/artifacts/${id}/content`).length, 1);
    }
    assert.match(
      await fs.readFile(path.join(folder, 'README.md'), 'utf8'),
      /Solve 1: no accepted answer \(task failed\)\. Its produced files are listed below\./
    );
  });
});

test('a re-screen settles a material_lead_source refusal that needs retrieval without a repair turn (#68 F3)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' }, { setupPrompts: { ...setupAnswers, defaultProvider: async () => 'anthropic' } });
    const lead = {
      id: 'synthetic-lead',
      source: {
        url: 'https://example.org/unread-work',
        title: 'Synthetic missing reading',
        locator: 'Theorem 4.2',
        role: 'prior_art',
        sourceId: '10.1234/unread-work',
      },
      access: 'unavailable',
      disposition: 'unresolved',
      comparison: null,
    };
    const screens: string[] = [];
    c.native.state.scenario = (task) => {
      const scenario = roleScenario(task);
      if (task.profile.role === 'scout' && screens.length >= 2) {
        const research = {
          ...(scenario.research as Record<string, unknown>),
          outcome: { kind: 'no_target', reason: 'Synthetic search is exhausted.' },
        };
        return { ...scenario, research, submissions: [research] };
      }
      if (task.profile.role !== 'novelty') return scenario;
      if (!screens.includes(task.id)) screens.push(task.id);
      const first = task.id === screens[0];
      const output = scenario.research as Record<string, any>;
      const research = {
        ...output,
        verdict: first ? 'check_incomplete' : 'check_passed',
        retrieval: {
          ...output.retrieval,
          materialLeads: first
            ? [lead]
            : [
                {
                  ...lead,
                  access: 'full_text',
                  disposition: 'does_not_resolve',
                  comparison: 'Synthetic comparison.',
                },
              ],
        },
      };
      return { ...scenario, research, submissions: [] };
    };
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(screens.length, 2, go.output);
    assert.match(go.output, /OpenAI prior-resolution screen: the output was refused: retrieval: material_lead_source/);
    assert.doesNotMatch(go.output, /a correction was requested/);
    const executions = (await c.latest()).executions.filter((value) => value.taskId === screens[1]);
    assert.equal(executions.length, 1);
    assert.deepEqual(
      executions[0]!.requests.map((request) => request.kind),
      ['ordinary']
    );
    assert.equal(executions[0]!.delivered, 'failure');
  });
});

// #67 H05 (go-v2.2): a source both screen providers are refused can be excluded from the verdict.
test('a lead blocked for every provider is accepted as an exclusion with check_passed (H05)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const walled = {
      url: 'https://example.org/synthetic-walled',
      title: 'Synthetic walled paper',
      locator: null,
      role: 'prior_art',
      sourceId: null,
    };
    const lead = (disposition: string) => ({
      id: 'synthetic-walled',
      source: walled,
      access: 'unavailable',
      disposition,
      comparison: null,
    });
    // The scenario is asked more than once per task: screens are told apart by task.
    const screens: string[] = [];
    c.native.state.scenario = (task: LaunchTask) => {
      const scenario = roleScenario(task);
      if (task.profile.role !== 'novelty') return scenario;
      const research = scenario.research as Record<string, any>;
      if (!screens.includes(task.id)) screens.push(task.id);
      const first = screens[0] === task.id;
      const answer = {
        ...research,
        verdict: first ? 'check_incomplete' : 'check_passed',
        retrieval: {
          ...research.retrieval,
          materialLeads: [lead(first ? 'unresolved' : 'blocked_everywhere')],
          unresolvedLeads: [],
        },
      };
      return { ...scenario, research: answer, submissions: [answer] };
    };
    const go = await c.run({ kind: 'go', path: null });
    assert.equal(go.code, EXIT.ok, go.output);
    assert.equal(screens.length, 2, go.output);
    assert.match(go.output, ended);
    const workflow = (await c.latest()).workflow!;
    const head = await f.collection('novelty_heads').findOne({ targetVersionId: workflow.selection!.targetVersionId });
    const assessment = await f.collection('novelty_assessments').findOne({ _id: head.assessmentId });
    assert.equal(assessment.verdict, 'check_passed');
    const blocks = await f
      .collection('source_access')
      .find({ sourceKey: 'url:https://example.org/synthetic-walled', state: 'blocked' })
      .toArray();
    assert.equal(new Set(blocks.map((row: { provider: string }) => row.provider)).size, 2);
  });
});

// #67 H05: a start the go-v2.1 client sent, whose reply was lost before the upgrade, is adopted by resume from the
// service's own record: the go-v2.2 client cannot replay a go-v2.1 request, and the journal keeps it as it was sent.
test('resume adopts an attempt whose go-v2.1 start reply was lost, without replaying it (H05)', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-requests');
    await died(c.run({ kind: 'go', path: null }), /Cause: Synthetic lost response/);
    // As the go-v2.1 client journaled it.
    const accountId = (await c.accounts.active())!.accountId;
    const file = path.join(launchJournalRoot(c.env), `${accountId}.json`);
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    const invocation = stored.invocations.at(-1);
    invocation.startRequest.client.contractRevision = 'go-v2.1';
    await fs.writeFile(file, JSON.stringify(stored));
    let starts = 0;
    const counting: NonNullable<LaunchOptions['httpClient']> = {
      request: (url, message, signal) => {
        if (message.method === 'POST' && url.pathname === '/v2/target-requests') starts++;
        return f.http.request(url, message, signal);
      },
    };
    const first = await c.run({ kind: 'resume' }, { httpClient: counting });
    const entry = await c.newest();
    assert.equal(starts, 0, first.output);
    assert.equal(entry.workflow?.invocationId, entry.invocationId, first.output);
    assert.equal(entry.startRequest!.client.contractRevision, 'go-v2.1');
    f.advance(100000);
    const resumed = await c.run({ kind: 'resume' }, { httpClient: counting });
    assert.equal(resumed.code, EXIT.ok, resumed.output);
    assert.match(resumed.output, ended);
    assert.equal(starts, 0);
  });
});

test('close confirms a released pre-dispatch attempt on a second machine without starting a provider', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const first = await client(f);
    const second = await client(f, path.join(f.scratch, 'other'));
    for (const c of [first, second]) {
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
    }
    assert.match((await second.run({ kind: 'close' })).output, /no open attempt/);
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-requests');
    await died(first.run({ kind: 'go', path: null }), /Synthetic lost response/);
    const confirm = { prompts: { ...later, closeAttempt: async () => true } };
    assert.match((await second.run({ kind: 'close' }, confirm)).output, /holds this attempt/);
    f.advance(100000);
    assert.match((await second.run({ kind: 'close' })).output, /left open/);
    const closed = await second.run({ kind: 'close' }, confirm);
    assert.equal(closed.code, EXIT.ok, closed.output);
    assert.match(closed.output, /Attempt closed/);
    assert.match(closed.output, /Late receipts/);
    assert.equal((await second.native.audits()).length, 0);
    assert.equal((await first.native.audits()).length, 0);
    assert.match((await first.run({ kind: 'close' })).output, /no open attempt/);
  });
});

test('close records the exact dispatched task and does not resume the scout', { timeout: 120000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    await c.run({ kind: 'login' });
    await c.run({ kind: 'setup' });
    const executor: LaunchOptions['executor'] = (task, root) => ({
      ...c.native.executor(task, root),
      dispatchLaunch: async () => {
        throw new Error('Synthetic stop before native call.');
      },
    });
    await died(c.run({ kind: 'go', path: null }, { executor }), /Synthetic stop before native call/);
    const beforeClose = (await c.native.audits()).length;
    f.advance(100000);
    const closed = await c.run({ kind: 'close' }, { prompts: { ...later, closeAttempt: async () => true } });
    assert.equal(closed.code, EXIT.ok, closed.output);
    const entry = await c.latest();
    assert.ok(closed.output.includes(`Latest go attempt ${entry.workflow!.id} (`), closed.output);
    assert.ok(!closed.output.includes(`Latest go attempt ${entry.invocationId} (`));
    const op = entry.operations.find((item) => item.operation === 'closeAttempt')!;
    assert.equal(op.state, 'acknowledged');
    const body = op.body as { taskId: string; dispatchId: string; executionId: string };
    const execution = entry.executions.find((item) => item.taskId === body.taskId)!;
    assert.ok(execution.dispatch);
    assert.equal(body.dispatchId, execution.dispatch.dispatchId);
    assert.equal(body.executionId, execution.dispatch.executionId);
    assert.equal((await c.native.audits()).length, beforeClose);
  });
});

test('#147 S1: a guest claim refused as too large withdraws it and signs the account in alone, keeping the guest', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await client(f);
    const sent = {
      name: 'coldharvest' as const,
      version: '0.0.0-coupled-fixture',
      contractRevision: researchContractRevision,
    };
    // A guest retained from an earlier anonymous session, with a claim for the development account still pending:
    // an earlier login's attachment never settled, so this login replays it without asking, outside a terminal too.
    const enrollment = await c.accounts.guestAttempt(sent);
    const guest = loginResponseSchema.parse({
      ...f.account,
      idempotencyKey: enrollment.idempotencyKey,
      replayed: false,
      participant: { id: randomUUID(), handle: 'anonymous' },
      receipt: randomBytes(32).toString('base64url'),
    });
    await c.accounts.loggedGuestIn(guest);
    const attempt = await c.accounts.loginAttempt(sent);
    const proof = { accountId: guest.participant.id, receipt: guest.receipt };
    const pending = await c.accounts.guestClaimAttempt(
      { ...f.account, idempotencyKey: attempt.idempotencyKey },
      null,
      proof,
      true
    );
    assert.ok(pending);
    // The service refuses the claim before attaching anything: the guest's research does not fit.
    const claims: string[] = [];
    const tooLarge: NonNullable<LaunchOptions['httpClient']> = {
      request: async (url, message, signal) => {
        if (message.method !== 'POST' || url.pathname !== '/v2/guest/claim')
          return f.http.request(url, message, signal);
        claims.push(url.pathname);
        return refusal(413, 'BODY_TOO_LARGE', 'Synthetic: the guest’s research does not fit this account’s 2 GiB.');
      },
    };
    const login = await c.run({ kind: 'login' }, { httpClient: tooLarge }, { terminal: false });
    assert.equal(login.code, EXIT.ok, login.output);
    assert.equal(claims.length, 1);
    assert.match(
      login.output,
      /Synthetic: the guest’s research does not fit this account’s 2 GiB\.[^\n]* Guest research was not attached: its runs stay with the guest, which this install keeps\./
    );
    assert.equal((await c.accounts.active())?.accountId, f.account.participant.id);
    // The claim is withdrawn; the guest, its receipt and its research stay on this machine.
    assert.equal((await c.accounts.guestState())?.participantId, guest.participant.id);
    assert.equal((await c.accounts.guestState())?.claim, undefined);
    assert.equal((await c.accounts.retainedGuest())?.receipt, guest.receipt);
    // A later login does not send the refused claim again: nothing is pending.
    const again = await c.run({ kind: 'login' }, { httpClient: tooLarge }, { terminal: false });
    assert.equal(again.code, EXIT.ok, again.output);
    assert.equal(claims.length, 1);
    assert.equal((await c.accounts.active())?.accountId, f.account.participant.id);
  });
});

function solvedScenario(task: LaunchTask) {
  if (task.profile.role === 'novelty') return packagedScenario();
  const scenario = roleScenario(task);
  if (task.profile.role === 'solve') {
    const answer = scenario.research as { result: { outcome: string; scope: { coverage: string } } };
    answer.result.outcome = 'standard_met';
    answer.result.scope.coverage = 'full';
  }
  return scenario;
}
test('automatic checks: old setup, known result, next solved attempt, provider and check outage', {
  timeout: 200000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      let firstPreparation: string | undefined;
      c.native.state.scenario = (task) => {
        if (task.profile.role === 'solve_preparation' && (firstPreparation ??= task.id) === task.id)
          return knownPreparation(task, null);
        return solvedScenario(task);
      };
      const asked: boolean[] = [];
      let verify = false;
      const options: Partial<LaunchOptions> = {
        setupPrompts: {
          ...setupAnswers,
          afterSolve: async (_q, _h, value) => {
            asked.push(value);
            return true;
          },
        },
        screenLookup: async (url) => ({ url, status: 404, headers: {}, body: Buffer.alloc(0) }),
        httpClient: {
          request: async (url, msg, signal) => {
            if (url.pathname === '/v2/verify/lanes' || url.pathname === '/v2/verify/checks') {
              verify = true;
              throw new TransportError('malformed');
            }
            return f.http.request(url, msg, signal);
          },
        },
      };
      const go = await c.run({ kind: 'go', path: null, providers: ['openai'] }, options);
      assert.equal(go.code, EXIT.ok, go.output);
      assert.deepEqual(asked, [true, false], go.output);
      const entry = await c.latest();
      const [first, second] = (await c.journal()).invocations;
      assert.equal(first?.workflow?.closeReason, 'known_result', go.output);
      assert.deepEqual(second?.afterSolve, first.afterSolve);
      assert.equal(second?.workflow?.id, entry.workflow!.id);
      assert.match(
        go.output,
        /Solved as stated[\s\S]*Starting the novelty check[\s\S]*Starting the Lean check/,
        go.output
      );
      const starts = f.exchanges.filter((e) => e.path === '/v2/novelty/checks' && e.method === 'POST');
      assert.equal(starts.length, 1, go.output);
      assert.equal(starts[0]!.body.attemptId, entry.workflow!.id);
      assert.deepEqual(starts[0]!.body.routes, [{ provider: 'openai', mode: 'subscription' }]);
      assert.ok(verify, go.output);
      assert.ok(go.output.includes('ch verify ' + entry.workflow!.id + ' --provider openai'), go.output);
      const rows = await c.indexRows();
      assert.equal(rows.flatMap((row) => row.noveltyCheck).length, 1);
      const reports = rows.find((row) => row.attemptId === entry.workflow!.id)!.noveltyCheck;
      assert.equal(reports.length, 1, go.output);
      assert.ok(reports[0]!.providers[0]!.delivery.output, go.output);
      const again = await c.run({ kind: 'resume' }, options);
      assert.equal(again.code, EXIT.ok, again.output);
      assert.doesNotMatch(again.output, /Starting the (novelty|Lean) check/);
    },
    { noveltyCheck: true, formalize: true }
  );
});

test('automatic checks: old --yes asks nothing, resume keeps --verify after setup changes, Ctrl-C stops only Lean', {
  timeout: 200000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      c.native.state.scenario = solvedScenario;
      const setupPrompts = {
        ...setupAnswers,
        afterSolve: async () => assert.fail('noninteractive or resumed run asked'),
      };
      f.loseNext((e) => e.method === 'POST' && e.path === '/v2/target-requests');
      await died(
        c.run(
          { kind: 'go', path: null, yes: true, providers: ['openai'], afterSolve: { verify: true } },
          { setupPrompts }
        ),
        /Synthetic lost response/
      );
      assert.deepEqual(await c.accounts.checkDefaults(), {});
      assert.deepEqual((await c.newest()).afterSolve, {
        novelty: false,
        verify: true,
        forceVerify: true,
        providers: ['openai'],
      });
      await c.accounts.saveCheckDefaults({ novelty: true, verify: false });
      f.advance(100000);
      const stop = new AbortController();
      const resumed = await c.run(
        { kind: 'resume' },
        {
          setupPrompts,
          signal: AbortSignal.any([stop.signal, f.signal]),
          httpClient: {
            request: async (url, msg, signal) => {
              if (url.pathname === '/v2/verify/lanes' || url.pathname === '/v2/verify/checks') {
                stop.abort();
                throw new TransportError('aborted');
              }
              return f.http.request(url, msg, signal);
            },
          },
        }
      );
      assert.equal(resumed.code, EXIT.ok, resumed.output);
      assert.ok(stop.signal.aborted, resumed.output);
      assert.doesNotMatch(resumed.output, /Starting the novelty check/);
      assert.match(
        resumed.output,
        /Solved as stated[\s\S]*Starting the Lean check[\s\S]*ch verify [\da-f-]+ --provider openai/
      );
    },
    { formalize: true }
  );
});

test('automatic checks: Ctrl-C during novelty delivery leaves the report for the manual command', {
  timeout: 200000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      c.native.state.scenario = solvedScenario;
      const stop = new AbortController();
      const go = await c.run(
        { kind: 'go', path: null, providers: ['openai'], afterSolve: { novelty: true, verify: false } },
        {
          signal: AbortSignal.any([stop.signal, f.signal]),
          screenLookup: async (url) => ({ url, status: 404, headers: {}, body: Buffer.alloc(0) }),
          httpClient: {
            request: async (url, msg, signal) => {
              if (msg.method === 'POST' && url.pathname.startsWith('/v2/novelty/checks/')) {
                stop.abort();
                throw new TransportError('aborted');
              }
              return f.http.request(url, msg, signal);
            },
          },
        }
      );
      assert.equal(go.code, EXIT.ok, go.output);
      assert.ok(stop.signal.aborted, go.output);
      const selector = (await c.latest()).workflow!.id;
      assert.ok(go.output.includes('ch novelty ' + selector + ' --formalizer openai'), go.output);
      const before = await c.native.audits();
      const recovered = await c.run(
        { kind: 'novelty', selector, formalizer: 'openai', yes: true },
        {
          screenLookup: async () => assert.fail('lookup repeated'),
          executor: () => assert.fail('provider repeated'),
        }
      );
      assert.equal(recovered.code, EXIT.ok, recovered.output);
      assert.deepEqual(await c.native.audits(), before);
      assert.equal((await c.indexRows())[0]!.noveltyCheck.length, 1, recovered.output);
    },
    { noveltyCheck: true }
  );
});

test('automatic checks: a usage limit in each provider check leaves the solve successful', {
  timeout: 200000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      let check = false;
      c.native.state.scenario = (task) => (check ? { mode: 'allowance' } : solvedScenario(task));
      const calls: string[] = [];
      const go = await c.run(
        {
          kind: 'go',
          yes: true,
          json: true,
          path: null,
          providers: ['openai'],
          afterSolve: { novelty: true, verify: true },
        },
        {
          screenLookup: async (url) => ({ url, status: 404, headers: {}, body: Buffer.alloc(0) }),
          // The statement provider stops before any compiler can run.
          verificationToolchain: async ({ root }) => ({
            directory: root,
            bin: root,
            packages: root,
            evidence: {
              lean: 'v4.22.0',
              mathlib: 'a'.repeat(40),
              manifestSha256: 'b'.repeat(64),
              toolchainSha256: 'c'.repeat(64),
            },
          }),
          httpClient: {
            request: async (url, msg, signal) => {
              // Verify requires a priced model. Keep the solve on the synthetic frontier.
              if (url.pathname === '/v2/verify/checks' && msg.method === 'POST') {
                const { activatePublication } = await import(
                  pathToFileURL(path.join(f.server.root, 'scripts/policies-publish.mts')).href
                );
                await activatePublication(
                  f.store,
                  {
                    revision: 'auto-check-priced-review',
                    formalize: true,
                    frontier: f.routes.map((route) => ({
                      model: {
                        ...route,
                        modelId: route.provider === 'openai' ? 'gpt-6.2-astra' : 'claude-sonnet-5-5',
                        effort: 'high',
                        capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
                      },
                      thinking: 'provider_default',
                      computation: f.server.defaultLaunchComputation(),
                    })),
                  },
                  f.account.participant.id,
                  1
                );
              }
              return f.http.request(url, msg, signal);
            },
          },
          executor: (task, root) => {
            const phase = root.includes('/novelty-checks/')
              ? 'novelty'
              : root.includes('/verification/')
                ? 'verify'
                : null;
            check = !!phase;
            const native = c.native.executor(task, root);
            return {
              ...native,
              dispatchLaunch: async (...args) => {
                const outcome = await native.dispatchLaunch(...args);
                if (phase) calls.push(phase + ' ' + outcome.failure);
                return outcome;
              },
            };
          },
        }
      );
      assert.equal(go.code, EXIT.ok, go.output);
      assert.deepEqual(calls, ['novelty allowance_exhausted', 'verify allowance_exhausted'], go.output);
      const selector = (await c.latest()).workflow!.id;
      const summary = JSON.parse(go.output.trimEnd().split('\n').at(-1)!);
      assert.equal(summary.next, 'ch novelty ' + selector + ' --formalizer openai');
      assert.ok(go.output.includes('ch novelty ' + selector + ' --formalizer openai'), go.output);
      assert.ok(go.output.includes('ch verify ' + selector + ' --provider openai'), go.output);
    },
    { formalize: true, noveltyCheck: true }
  );
});

test('automatic checks: --yes on an old installation skips both, and an interactive partial run saves answers without checks', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      const asked: boolean[] = [];
      const options: Partial<LaunchOptions> = {
        setupPrompts: {
          ...setupAnswers,
          afterSolve: async (_q, _h, value) => {
            asked.push(value);
            return true;
          },
        },
        prompts: { ...later, runAnyway: async () => true },
        screenLookup: async (url) => ({ url, status: 404, headers: {}, body: Buffer.alloc(0) }),
        verificationToolchain: async () => null,
      };
      c.native.state.scenario = solvedScenario;
      const go = await c.run({ kind: 'go', path: null, providers: ['openai'], yes: true }, options);
      assert.equal(go.code, EXIT.ok, go.output);
      assert.match(go.output, /Solved as stated/);
      assert.doesNotMatch(go.output, /Starting the (novelty|Lean) check|automatically\?/);
      assert.deepEqual(asked, []);
      assert.deepEqual(await c.accounts.checkDefaults(), {});
      const target = (await c.latest()).workflow!.selection!.targetId;
      c.native.state.scenario = roleScenario;
      f.advance(1000);
      const partial = await c.run({ kind: 'run', target, fresh: true, providers: ['openai'] }, options);
      assert.equal(partial.code, EXIT.ok, partial.output);
      assert.equal((await c.latest()).workflow!.results[0]?.outcome, 'partial', partial.output);
      assert.doesNotMatch(partial.output, /Starting the (novelty|Lean) check/);
      assert.deepEqual(asked, [true, false]);
      assert.deepEqual(await c.accounts.checkDefaults(), { novelty: true, verify: true });
    },
    { formalize: true, noveltyCheck: true }
  );
});

for (const interrupt of [true, false])
  test(
    `automatic checks: ${interrupt ? 'interrupting the end card' : 'a failed attempt read'} leaves a completed solve one check on resume`,
    {
      timeout: 180000,
    },
    (t) => checkEndCardRecovery(t, interrupt)
  );

async function checkEndCardRecovery(t: TestContext, interrupt: boolean) {
  await withLaunchCoupled(
    t,
    async (f) => {
      const c = await client(f);
      await c.run({ kind: 'login' });
      await c.run({ kind: 'setup' });
      c.native.state.scenario = solvedScenario;
      const stop = new AbortController();
      const screenLookup: NonNullable<LaunchOptions['screenLookup']> = async (url) => ({
        url,
        status: 404,
        headers: {},
        body: Buffer.alloc(0),
      });
      let failed = false;
      const first = await c.run(
        { kind: 'go', path: null, providers: ['openai'], afterSolve: { novelty: true, verify: !interrupt } },
        {
          signal: AbortSignal.any([stop.signal, f.signal]),
          screenLookup,
          httpClient: {
            request: async (url, msg, signal) => {
              if (!failed && /^\/v2\/novelty\/attempts\/[^/]+$/.test(url.pathname)) {
                failed = true;
                if (!interrupt) throw new TransportError('malformed');
                stop.abort();
                throw new TransportError('aborted');
              }
              return f.http.request(url, msg, signal);
            },
          },
        }
      );
      assert.ok(failed);
      if (interrupt) assert.match(first.output, /Automatic checks are pending.*ch resume/);
      else {
        assert.equal(first.code, EXIT.ok, first.output);
        assert.match(first.output, /Automatic checks have not started.*ch resume/);
        assert.match(first.output, /ch novelty (CH-\d+) --formalizer openai[\s\S]*ch verify \1 --provider openai/);
        assert.doesNotMatch(first.output, /Starting the novelty check/);
      }
      assert.equal((await c.latest()).workflow!.status, 'completed');
      assert.equal((await c.latest()).checksHandled, false);
      const resumed = await c.run(
        { kind: 'resume' },
        {
          screenLookup,
          verificationToolchain: async () => {
            throw new Error('No toolchain in this fixture.');
          },
        }
      );
      assert.equal(resumed.code, EXIT.ok, resumed.output);
      assert.match(resumed.output, /Starting the novelty check/);
      assert.equal((await c.latest()).checksHandled, true);
      const again = await c.run({ kind: 'resume' }, { screenLookup });
      assert.equal(again.code, EXIT.ok, again.output);
      assert.doesNotMatch(again.output, /Starting the novelty check/);
      assert.equal(f.exchanges.filter((e) => e.method === 'POST' && e.path === '/v2/novelty/checks').length, 1);
    },
    { noveltyCheck: true }
  );
}
