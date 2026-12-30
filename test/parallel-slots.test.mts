import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attemptRetry,
  busyJournalStep,
  indexStopLine,
  openAttemptLines,
  retainedOnlyRecovery,
  slotRefusedLine,
  syncRetry,
} from '../src/launch/commands.ts';
import { endLine, goAgainText, settledLine } from '../src/launch/ends.ts';
import { NoveltyIndexError } from '../src/launch/novelty-index.ts';
import { parseArguments } from '../src/args.ts';
import { encodeLaunchMessage } from '../src/launch/service.ts';

test('only go, run, resume and close accept explicitly numbered owner slots', () => {
  assert.deepEqual(parseArguments(['run', 'CH-42', '--slot', '12']), {
    ok: true,
    command: { kind: 'run', problem: { kind: 'number', problemNo: 42 }, fresh: false, slot: 12 },
  });
  assert.deepEqual(parseArguments(['resume', '--slot=12', '--now']), {
    ok: true,
    command: { kind: 'resume', slot: 12, now: true },
  });
  assert.deepEqual(parseArguments(['close', '--slot', '12']), { ok: true, command: { kind: 'close', slot: 12 } });
  assert.deepEqual(parseArguments(['resume']), { ok: true, command: { kind: 'resume' } });
  for (const value of ['0', '1', '33', '02', '2.5', '1e1', '']) {
    assert.equal(parseArguments(['resume', '--slot=' + value]).ok, false);
  }
  assert.equal(parseArguments(['resume', '--slot=2', '--slot=3']).ok, false);
  for (const kind of ['check', 'sync', 'verify', 'novelty', 'publish'])
    assert.equal(parseArguments([kind, '--slot=2']).ok, false);
  for (const kind of ['close', 'resume']) {
    const unexpected = parseArguments([kind, '--slot', '12', 'CH-42']);
    assert.equal(unexpected.ok, false);
    assert.match(unexpected.message, /in the selected slot/);
  }
});

test('slot lookup uses the pinned contract and does not alter legacy lookup', () => {
  const primary = encodeLaunchMessage('latestWorkflow', {}, undefined);
  const other = encodeLaunchMessage('latestWorkflow', {}, undefined, { slot: '12' });
  assert.equal(primary.pathname, '/v2/workflows/latest');
  assert.equal(other.pathname, '/v2/workflows/latest?slot=12');
});

const attemptId = 'bce27397-fef8-41b9-8389-000000000001';

test('only sync with an explicit directory accepts a single full attempt ID and keeps it on retry', () => {
  for (const flags of [['--attempt', attemptId], ['--attempt=' + attemptId]]) {
    const args = ['sync', '--path', 'new folder', ...flags, '--relocate'];
    const command = { kind: 'sync', path: 'new folder', attemptId, relocate: true } as const;
    assert.deepEqual(parseArguments(args), { ok: true, command });
    const retry = syncRetry(command);
    assert.equal(retry, `sync --path 'new folder' --attempt ${attemptId} --relocate`);
    assert.ok(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', retry).includes('ch ' + retry));
    assert.equal(parseArguments([...args, ...flags]).ok, false);
    assert.equal(parseArguments(['sync', ...flags]).ok, false);
    assert.equal(parseArguments(['resume', ...flags]).ok, false);
    assert.equal(parseArguments(['sync', '--path', ...flags]).ok, false);
  }
  for (const value of ['', 'CH-1', '2', attemptId.slice(0, 8), '--relocate'])
    assert.equal(parseArguments(['sync', '--path', 'here', '--attempt', value]).ok, false);
  assert.equal(parseArguments(['sync', '--path', 'here', '--attempt']).ok, false);
  const escaped = syncRetry({ kind: 'sync', path: '--copy', attemptId });
  assert.ok(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', escaped).includes('ch ' + escaped));
});

test('receipt-only recovery never directs a named attempt to an unqualified command', () => {
  for (const exportToLinux of [false, true]) {
    const open = retainedOnlyRecovery('ch', ' --slot 12', false, exportToLinux, attemptId);
    assert.match(open.line, /ch close --slot 12/);
    assert.match(open.line, /ch resume --slot 12/);
    assert.doesNotMatch(open.line, /sync/);
    assert.equal(open.next, null);
    const ended = retainedOnlyRecovery('ch', ' --slot 12', true, exportToLinux, attemptId);
    assert.match(ended.line, /attempt has ended/);
    assert.doesNotMatch(ended.line, /close|resume/);
    assert.ok(ended.line.includes('ch sync --path <directory> --attempt ' + attemptId));
    assert.equal(ended.next, null);
  }
  assert.deepEqual(retainedOnlyRecovery('ch', '', false, true, attemptId), {
    line: 'Use ch sync --path <directory> to export available results to Linux, or ch close to discard the open attempt.',
    next: null,
  });
});

test('a busy journal preserves the named lane when reconciling an attempted start', () => {
  assert.match(busyJournalStep('ch', true, undefined, ' --slot 12'), /run ch resume --slot 12 to reconcile/);
});

test('preview, confirmation and connection retries preserve the selected slot without exposing the hint', () => {
  const run = {
    kind: 'run',
    target: 42,
    fresh: true,
    providers: ['openai'],
    slot: 12,
    hint: { text: 'secret suggestion', file: 'local-path.txt' },
  } as const;
  assert.equal(
    attemptRetry(run),
    'run 42 --slot 12 --fresh --provider openai with the same --hint/--hint-file options'
  );
  const confirmed = 'run 42 --slot 12 --fresh --yes --provider openai with the same --hint/--hint-file options';
  assert.equal(attemptRetry(run, true), confirmed);
  assert.equal(attemptRetry({ ...run, yes: true }), confirmed);
  for (const kind of ['close', 'resume'] as const) {
    assert.equal(attemptRetry({ kind, slot: 12 }), kind + ' --slot 12');
    assert.equal(attemptRetry({ kind }), kind);
  }
  assert.equal(attemptRetry({ kind: 'resume', slot: 12, now: true }), 'resume --slot 12 --now');
  assert.equal(attemptRetry({ kind: 'run', target: 42, fresh: false }), 'run 42');
  const again = attemptRetry({ kind: 'close', slot: 12 });
  assert.doesNotMatch(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', again, ' --slot 12'), /sync/);
  assert.match(indexStopLine(new NoveltyIndexError('busy'), 'ch', again, ' --slot 12'), /ch close --slot 12/);
});

test('sync retries retain the exact directory and relocation choice, including on index errors', () => {
  assert.equal(syncRetry({ kind: 'sync', path: null }), 'sync');
  for (const path of ['a\tb', 'a\nb', 'a\u200bb']) {
    assert.equal(syncRetry({ kind: 'sync', path }), 'sync --path <recorded-directory>');
    const exact = syncRetry({ kind: 'sync', path, attemptId, relocate: true });
    assert.equal(exact, `sync --path <recorded-directory> --attempt ${attemptId} --relocate`);
    assert.ok(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', exact).includes('ch ' + exact));
  }
  const retry = syncRetry({ kind: 'sync', path: 'results slot 12', relocate: true });
  assert.equal(retry, "sync --path 'results slot 12' --relocate");
  for (const reason of ['corrupt', 'busy'] as const)
    assert.ok(indexStopLine(new NoveltyIndexError(reason), 'ch', retry).includes('ch ' + retry));
});

test('go-v2.78: go takes --slot as run does, beside every other go option', () => {
  assert.deepEqual(
    parseArguments([
      'go',
      'results',
      '--slot',
      '3',
      '--choose',
      '--work-type',
      'exact-value',
      '--field',
      'mathematics',
      '--subfield',
      'mathematics.combinatorics',
      '--provider',
      'openai',
      '--yes',
    ]),
    {
      ok: true,
      command: {
        kind: 'go',
        path: 'results',
        workTypes: ['exact-value'],
        fields: ['mathematics'],
        subfields: ['mathematics.combinatorics'],
        choose: true,
        yes: true,
        providers: ['openai'],
        slot: 3,
      },
    }
  );
  assert.deepEqual(parseArguments(['go', '--slot=32', '--json']), {
    ok: true,
    command: { kind: 'go', path: null, json: true, slot: 32 },
  });
  assert.deepEqual(parseArguments(['go']), { ok: true, command: { kind: 'go', path: null } });
  // The same bounds and errors as run.
  for (const value of ['0', '1', '33', '02', '2.5', '1e1', '']) {
    const go = parseArguments(['go', '--slot=' + value]);
    const run = parseArguments(['run', 'CH-1', '--slot=' + value]);
    assert.equal(go.ok, false, value);
    assert.equal(go.ok === false && go.message, run.ok === false && run.message);
    assert.equal(
      go.ok === false && go.message,
      '--slot needs an integer from 2 to 32. Omit it for automatic selection.'
    );
  }
  const twice = parseArguments(['go', '--slot=2', '--slot=3']);
  assert.equal(twice.ok === false && twice.message, 'The go command accepts --slot only once.');
  const missing = parseArguments(['go', '--slot']);
  assert.equal(missing.ok, false);
});

test('go-v2.78: a start refused because an attempt is open says it may be elsewhere, and offers close last', () => {
  const owner = openAttemptLines('ch', undefined, null, true, true);
  assert.deepEqual(owner, [
    'An attempt is already open, and it may be running on another machine.',
    'If your account can use numbered slots, add --slot 2 to start another beside it.',
    'Run ch resume to continue that attempt here. ch close discards it, including any work running elsewhere.',
  ]);
  // A guest (or an account that may not use slots) is offered none.
  assert.deepEqual(openAttemptLines('ch', undefined, null, false, true), [owner[0], owner[2]]);
  // An attempt this machine did not start (or one it cannot tell) is continued where it was started.
  for (const here of [false, null])
    assert.equal(
      openAttemptLines('ch', undefined, null, true, here)[2],
      'Run ch resume on the machine that started it to continue it there. ch close discards it, including any work running elsewhere.'
    );
  // In a numbered slot, the attempt open there is named, and the next slot is offered in its place.
  assert.deepEqual(openAttemptLines('coldharvest', 4, null, true, true), [
    'An attempt is already open in slot 4, and it may be running on another machine.',
    'If your account can use numbered slots, use --slot 5 instead to start another beside it.',
    'Run coldharvest resume --slot 4 to continue that attempt here. coldharvest close --slot 4 discards it, including any work running elsewhere.',
  ]);
  // No slot past the last is offered.
  const last = openAttemptLines('ch', 32, null, true, true);
  assert.equal(last.length, 2);
  assert.doesNotMatch(last.join('\n'), /--slot 33/);
  // A paused attempt says why.
  assert.equal(
    openAttemptLines('ch', 2, 'a provider usage limit was reached.', true, false)[0],
    'An attempt is already open in slot 2. It is paused: a provider usage limit was reached.'
  );
  // close is never the first way on.
  for (const lines of [owner, last, openAttemptLines('ch', undefined, null, false, false)]) {
    assert.doesNotMatch(lines.slice(0, -1).join('\n'), /close/);
    assert.ok(lines.at(-1)!.indexOf('resume') < lines.at(-1)!.indexOf('close'));
  }
  assert.equal(
    slotRefusedLine(2),
    "Slot 2 isn't available to this account on this service. Nothing was started. Run it again without --slot."
  );
  assert.equal(
    slotRefusedLine(3),
    "Slot 3 isn't available to this account on this service. Nothing was started. Run it again without --slot or with a lower slot."
  );
});

test('go-v2.78: a GO in a slot is named again in it wherever its end says to run go', () => {
  const ended = (closeReason: string) => ({ command: 'go', status: 'completed', closeReason }) as const;
  assert.match(
    endLine(ended('inventory_exhausted'), 'ch', false, 'ch go --slot 2', ' --slot 2'),
    /then run `ch go --slot 2` again\.$/
  );
  assert.match(
    endLine(ended('inventory_work_types'), 'ch', false, undefined, ' --slot 2'),
    /\(or `ch go --slot 2 --work-type open_problem`\), then run `ch go --slot 2` again\.$/
  );
  assert.match(
    endLine(ended('inventory_unreadable'), 'ch', false, undefined, ' --slot 2'),
    /Try `ch go --slot 2` again later\.$/
  );
  assert.match(
    endLine(ended('inventory_exhausted'), 'ch', true, undefined, ' --slot 2'),
    /Run `ch go --slot 2` with a wider selection\.$/
  );
  assert.equal(goAgainText('ch', true, undefined, ' --slot 3'), '`ch go --slot 3` with the same selection');
  assert.equal(goAgainText('ch', false, undefined, ' --slot 3'), '`ch go --slot 3`');
  const known = { title: 'A paper', url: 'https://example.org/p', locator: 'Theorem 1' } as never;
  assert.match(
    settledLine(12, known, 'ch', false, undefined, false, ' --slot 2'),
    /run `ch go --slot 2` again for another pick\.$/
  );
  // Without a slot nothing changes.
  assert.match(endLine(ended('inventory_exhausted'), 'ch'), /then run `ch go` again\.$/);
  assert.match(settledLine(12, known, 'ch'), /run `ch go` again for another pick\.$/);
});

import { resumeRuns, runSlots, runLabel, slotQuery } from '../src/launch/run-slots.ts';
import { workflowFixture } from './helpers/launch-fixtures.mts';
import { newLaunchInvocation, LaunchJournal, launchJournalRoot } from '../src/launch/journal.ts';

test('automatic starts use the first free slot and leave paused and archiving runs alone', async () => {
  const active = workflowFixture();
  const paused = workflowFixture({
    status: 'paused',
    recovery: 'acquire_lease',
    pauseReason: 'usage_exhausted',
    lease: null,
  });
  const ended = workflowFixture({
    status: 'closed',
    lease: null,
    phase: 'finished',
    recovery: 'sync_only',
    closeReason: 'participant_closed',
  });
  const latest = [active, paused, ended, { ...ended, archive: 'complete' as const }, null];
  const slots = await runSlots(5, async (n) => latest[n - 1]!);
  assert.equal(slots.free, 4);
  assert.deepEqual(
    slots.open.map((r) => r.slot),
    [1, 2, 3]
  );
  assert.match(runLabel(slots.open[1]!), /Slot 2 .*paused/);
  assert.deepEqual(slotQuery(1), {});
  assert.deepEqual(slotQuery(4), { slot: '4' });
  for (const cap of [5, 12]) {
    const full = await runSlots(cap, async () => active);
    assert.equal(full.free, null);
    assert.equal(full.open.length, cap);
  }
  await assert.rejects(
    runSlots(5, async () => {
      throw new Error('offline');
    }),
    /offline/
  );
});

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configuredHome, sessionReply, settingsReply } from './helpers/development.mts';
import {
  commandCredits,
  creditsCommand,
  launchCommand,
  type LaunchCommand,
  type LaunchOptions,
} from '../src/launch/commands.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { acquirePathLock } from '../src/persistence/path-lock.ts';
import { verificationToolchainRoot } from '../src/launch/verification-toolchain.ts';
import { randomUUID, createHash } from 'node:crypto';
import { catalogResolution } from './helpers/launch-native.mts';

async function slotFixture(t: { after(fn: () => Promise<void>): void }, maxRunSlots?: 1 | 5 | 12) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'slot-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  const env = { HOME: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: path.join(home, 'config') };
  configuredHome(home, env.XDG_CONFIG_HOME);
  let output = '';
  const stream = { write: (s: string) => void (output += s) };
  const workflows = new Map<number, ReturnType<typeof workflowFixture>>();
  const starts: number[] = [];
  const reads: number[] = [];
  const other: string[] = [];
  const race = { occupied: false, hints: [] as unknown[], prompts: 0, onHint: () => {} };
  const card = { ...catalogResolution().card, targetNo: 42 };
  const bytes = Buffer.from(JSON.stringify(card));
  const target = {
    id: randomUUID(),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.length,
  };
  const run = (command: LaunchCommand, options: Partial<LaunchOptions> = {}) =>
    launchCommand(
      command,
      {
        commandName: 'ch',
        version: 'fixture',
        invocationCwd: home,
        profile: LOCAL_DEVELOPMENT,
        env,
        stdout: stream,
        stderr: stream,
      },
      {
        platform: 'linux',
        arch: 'x64',
        ...options,
        ...(command.kind === 'run' && {
          prompts: {
            targetText: async () => null,
            confirmTarget: async () => null,
            continueSearch: async () => null,
            restartOrWithdraw: async () => null,
            routeCheck: async () => null,
            closeAttempt: async () => null,
            runHint: async () => {
              race.onHint();
              return ++race.prompts === 1 ? 'Try induction.' : null;
            },
          },
        }),
        httpClient: {
          async request(url, message) {
            const body = Buffer.from(message.body ?? []).toString();
            const reply = (data: unknown, status = 200) => ({
              status,
              mediaType: 'application/json',
              requestIdHeader: null,
              body: Buffer.from(JSON.stringify(data)),
            });
            if (url.pathname === '/v2/session')
              return reply({ ...sessionReply(), ...(maxRunSlots && { capabilities: { maxRunSlots } }) });
            if (url.pathname === '/v2/workflows/latest') {
              reads.push(Number(url.searchParams.get('slot') ?? 1));
              return reply({
                protocol: 'go-v2',
                workflow: workflows.get(Number(url.searchParams.get('slot') ?? 1)) ?? null,
              });
            }
            if (url.pathname === '/v2/settings') return reply(settingsReply(body));
            if (url.pathname === '/v2/estimates/stages') return reply({ protocol: 'go-v2', estimates: [] });
            if (url.pathname === '/v2/catalog/targets/42') return reply({ protocol: 'go-v2', target, summary: target });
            if (url.pathname === '/v2/artifacts/' + target.id + '/content')
              return { ...reply(null), mediaType: 'application/octet-stream', body: bytes };
            if (race.occupied && url.pathname.endsWith('/run-preview'))
              return reply({
                protocol: 'go-v2',
                preview: {
                  targetNo: 42,
                  configuration: [{ provider: 'openai', model: 'test' }],
                  attempts: [],
                  more: 0,
                  supported: false,
                  stars: null,
                  fiveStar: false,
                  text: null,
                  warnings: [],
                },
              });
            if (url.pathname === '/v2/selected-runs') {
              const request = JSON.parse(body);
              starts.push(request.slot ?? 1);
              race.hints.push(request.hint);
              if (race.occupied) workflows.set(1, workflowFixture());
              return reply(
                {
                  protocol: 'go-v2',
                  requestId: randomUUID(),
                  error: {
                    code: 'WORKFLOW_ACTIVE',
                    message: 'Busy.',
                    currentRevision: null,
                    retryAfterSeconds: null,
                  },
                },
                409
              );
            }
            if (url.pathname === '/v2/target-requests') {
              const request = JSON.parse(body);
              starts.push(request.slot ?? 1);
              return reply({
                protocol: 'go-v2',
                idempotencyKey: request.idempotencyKey,
                replayed: false,
                workflow: workflowFixture({ invocationId: request.invocationId }),
              });
            }
            other.push(url.pathname);
            return reply(
              {
                protocol: 'go-v2',
                requestId: randomUUID(),
                error: { code: 'FORBIDDEN', message: 'Stopped.', currentRevision: null, retryAfterSeconds: null },
              },
              403
            );
          },
        },
      }
    );
  return { env, run, workflows, starts, reads, other, race, card, output: () => output };
}
test('a second go selects 2 and warns once, a full account sends no start or preview', async (t) => {
  const f = await slotFixture(t);
  f.workflows.set(1, workflowFixture());
  await f.run({ kind: 'go', path: null });
  assert.deepEqual(f.starts, [2], f.output());
  assert.equal(f.output().match(/share one subscription.*8 days/g)?.length, 1);
  const full = await slotFixture(t);
  for (let i = 1; i <= 5; i++) full.workflows.set(i, workflowFixture());
  assert.equal(await full.run({ kind: 'run', target: 42, fresh: false }), 3);
  assert.deepEqual([full.starts, full.other], [[], []]);
  assert.match(full.output(), /limit of 5/);
  for (const w of full.workflows.values()) assert.ok(full.output().includes(w.id));
});
test('verify refuses a second check under the shared toolchain lock', async (t) => {
  const f = await slotFixture(t);
  const root = verificationToolchainRoot(f.env);
  const release = await acquirePathLock(root, path.join(root, 'verify'));
  try {
    assert.equal(await f.run({ kind: 'verify', selector: null, yes: true }), 3);
    assert.match(f.output(), /Lean check is already running/);
  } finally {
    await release();
  }
});

test('bare resume visits each paused slot even when the first belongs to another machine', async (t) => {
  const f = await slotFixture(t);
  for (const slot of [1, 4])
    f.workflows.set(
      slot,
      workflowFixture({ status: 'paused', lease: null, recovery: 'acquire_lease', pauseReason: 'usage_exhausted' })
    );
  f.workflows.set(2, workflowFixture());
  assert.equal(await f.run({ kind: 'resume' }), 3);
  assert.deepEqual(f.reads, [1, 2, 3, 4, 5, 1, 4], f.output());
  assert.match(f.output(), /Continuing 2 runs/);
  assert.deepEqual(f.starts, []);
  f.reads.length = 0;
  await f.run({ kind: 'resume', slot: 4 });
  assert.deepEqual(f.reads, [4]);
});

test('a yes to paid credits goes on with the held run alone: not another run, another slot or another account', async (t) => {
  const paused = () =>
    workflowFixture({ status: 'paused', lease: null, recovery: 'acquire_lease', pauseReason: 'usage_exhausted' });
  const f = await slotFixture(t);
  const [first, second] = [paused(), paused()];
  f.workflows.set(1, first).set(4, second);
  const paidCredits = { ...commandCredits(), allowed: true };
  const held = {
    command: { kind: 'go', path: null } as LaunchCommand,
    slot: 1,
    accountId: sessionReply().participantId,
    invocationId: first.invocationId,
    unread: false,
  };
  const resume = async (continuing: typeof held) => {
    f.reads.length = 0;
    const before = f.output().length;
    const code = await f.run(creditsCommand(continuing), { paidCredits, continuing });
    return { code, said: f.output().slice(before) };
  };
  // The bare command reads every slot and takes up the one that was held.
  const own = await resume(held);
  assert.deepEqual(f.reads, [1, 2, 3, 4, 5, 1], own.said);
  assert.doesNotMatch(own.said, /nothing was continued|Continuing 2 runs/);
  for (const [other, said] of [
    [{ ...held, invocationId: second.invocationId }, /Another run has taken the place of the one that stopped/],
    [{ ...held, slot: 4 }, /Another run has taken the place of the one that stopped/],
    [{ ...held, accountId: randomUUID() }, /The signed-in account changed, so nothing was continued/],
  ] as const) {
    const refused = await resume(other);
    assert.equal(refused.code, 3);
    assert.match(refused.said, said);
  }
  assert.deepEqual([f.starts, f.other], [[], []]);
});

test('what was held is the step running now; a step nobody is asked about leaves no question', () => {
  const credits = commandCredits();
  credits.hold(null);
  assert.equal(credits.held, null);
  let invocation: string | undefined;
  const command = { kind: 'run', target: 42, fresh: false } as const;
  credits.running = { command, slot: () => 3, account: () => 'account', invocation: () => invocation };
  invocation = 'invocation';
  credits.hold(null, true);
  assert.deepEqual(credits.held, {
    command,
    slot: 3,
    accountId: 'account',
    invocationId: 'invocation',
    unread: true,
  });
});

test('bare close lists open runs and cannot choose one without a terminal', async (t) => {
  const f = await slotFixture(t);
  for (const slot of [1, 3]) f.workflows.set(slot, workflowFixture());
  assert.equal(await f.run({ kind: 'close' }), 0);
  assert.match(f.output(), /Slot 1.*\n.*Slot 3.*\n.*left open/);
  assert.deepEqual(f.other, []);
});

test('session slot limits apply independently of scouting permission', async (t) => {
  for (const limit of [1, 5, 12] as const) {
    const f = await slotFixture(t, limit);
    for (let i = 1; i <= limit; i++) f.workflows.set(i, workflowFixture());
    assert.equal(await f.run({ kind: 'go', path: null }), 3, f.output());
    assert.deepEqual(
      f.reads,
      Array.from({ length: limit }, (_, i) => i + 1)
    );
    assert.deepEqual(f.starts, []);
    assert.ok(f.output().includes('limit of ' + limit));
  }
});

test('bare resume and close find older slots above a reduced start limit', async (t) => {
  const f = await slotFixture(t, 5);
  for (const slot of [2, 12])
    f.workflows.set(
      slot,
      workflowFixture({
        status: 'paused',
        lease: null,
        recovery: 'acquire_lease',
        pauseReason: 'usage_exhausted',
      })
    );
  assert.equal(await f.run({ kind: 'resume' }), 3, f.output());
  assert.deepEqual(f.reads.slice(-2), [2, 12]);
  assert.equal(await f.run({ kind: 'close' }), 0);
  assert.match(f.output(), /Slot 2.*\n.*Slot 12.*\n.*left open/);
  assert.deepEqual(f.starts, []);
});

test('resume includes lost start and final replies beside another active run, then skips settled work', async () => {
  const start = newLaunchInvocation({ kind: 'go', path: null }, '/');
  const end = newLaunchInvocation({ kind: 'go', path: null }, '/');
  const active = workflowFixture({ invocationId: start.invocationId });
  end.workflow = workflowFixture({ invocationId: end.invocationId });
  const finished = workflowFixture({
    ...end.workflow,
    status: 'completed',
    phase: 'finished',
    archive: 'complete',
    lease: null,
    closeReason: 'research_complete',
    recovery: 'none',
  });
  const latest = [workflowFixture(), finished, active];
  const snapshot = await runSlots(3, async (n) => latest[n - 1]!);
  const selected = () => resumeRuns(snapshot, [start, end], sessionReply().serverTime).map((run) => run.slot);
  assert.deepEqual(selected(), [2, 3]);
  start.workflow = active;
  end.workflow = finished;
  assert.deepEqual(selected(), []);
  end.afterSolve = { verify: true, forceVerify: true, novelty: false };
  assert.deepEqual(selected(), []);
  end.checksHandled = false;
  assert.deepEqual(selected(), [2]);
  end.checksHandled = true;
  assert.deepEqual(selected(), []);
});

test('a definite slot race keeps the typed hint and never resubmits to a still-free slot', async (t) => {
  const f = await slotFixture(t);
  f.race.occupied = true;
  await f.run({ kind: 'run', target: 42, fresh: false });
  assert.deepEqual(f.starts, [1, 2], f.output());
  assert.equal(f.race.prompts, 1);
  assert.deepEqual(f.race.hints, Array(2).fill({ text: 'Try induction.', file: null }));
});

test('a paused run above the current slot limit still counts toward the cap for both starts', async (t) => {
  const f = await slotFixture(t, 5);
  for (const slot of [1, 2, 4, 5, 12])
    f.workflows.set(
      slot,
      workflowFixture({ status: 'paused', lease: null, recovery: 'acquire_lease', pauseReason: 'usage_exhausted' })
    );
  for (const command of [
    { kind: 'go', path: null },
    { kind: 'run', target: 42, fresh: false },
  ] as const)
    assert.equal(await f.run(command), 3, f.output());
  assert.deepEqual([f.starts, f.other], [[], []]);
  assert.equal(f.output().match(/limit of 5/g)?.length, 2);
  assert.equal(f.output().match(/Slot 12 /g)?.length, 2);
});

test('bare resume reports missing local starts in other slots without sending them', async (t) => {
  const f = await slotFixture(t);
  const journal = new LaunchJournal(launchJournalRoot(f.env, LOCAL_DEVELOPMENT));
  for (const slot of [undefined, 3]) {
    const entry = newLaunchInvocation({ kind: 'go', path: null }, f.env.HOME);
    entry.startRequest = {
      protocol: 'go-v2',
      client: { name: 'coldharvest', version: 'fixture', contractRevision: 'go-v2.82' },
      invocationId: entry.invocationId,
      workerId: entry.workerId,
      idempotencyKey: entry.startKey,
      settings: { baseRevision: 1, change: null },
      routes: [{ provider: 'openai', mode: 'subscription' }],
      scouting: null,
      ...(slot && { slot }),
    } as typeof entry.startRequest;
    await journal.create(sessionReply().participantId, entry);
  }
  f.workflows.set(
    2,
    workflowFixture({ status: 'paused', lease: null, recovery: 'acquire_lease', pauseReason: 'usage_exhausted' })
  );
  await f.run({ kind: 'resume' });
  assert.match(f.output(), /last ch go from this machine never reached/);
  assert.match(f.output(), /last ch go --slot 3 from this machine never reached/);
  assert.match(f.output(), /Slot 2 .*paused/);
  assert.deepEqual(f.starts, []);
});

test('a target selected in another slot during the hint prompt prevents the start', async (t) => {
  const f = await slotFixture(t);
  f.race.occupied = true;
  f.race.onHint = () =>
    f.workflows.set(
      2,
      workflowFixture({
        phase: 'novelty',
        status: 'paused',
        lease: null,
        recovery: 'acquire_lease',
        pauseReason: 'usage_exhausted',
        selection: {
          selectionId: randomUUID(),
          targetId: f.card.targetId,
          targetVersionId: f.card.versionId,
          candidateSha256: 'b'.repeat(64),
          taskIds: [randomUUID()],
          retries: 0,
          retryCause: null,
          automaticRetries: 0,
          expectedNoveltyHeadId: null,
        },
      })
    );
  assert.equal(await f.run({ kind: 'run', target: 42, fresh: false }), 3, f.output());
  assert.equal(f.race.prompts, 1);
  assert.match(f.output(), /CH-42 is already open in slot 2/);
  assert.deepEqual(f.starts, []);
});
