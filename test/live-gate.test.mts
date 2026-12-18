// The live gate's own rules (server #57 R7e/R7f), with no server and no provider: the session ledger, the
// evaluation set and its report, and the command's refusals.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  checkVerificationSpikeHistory,
  requireClaimSpikeProof,
  claimSpikeBudget,
  liveGate,
  routeCheckOptions,
  recordVerificationRoute,
  runLongHaulPart,
  runVerificationSpike,
  evaluationSetOf,
} from '../scripts/live-gate.mts';
import { noveltyCheckSchema, type NoveltyCheck } from '@coldharvest/contracts/go-v2';
import { fixtureId, profileFixture, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { gateOpenAIModel, gatePolicy, gateRoutes, requireNoveltyDeliveries } from '../scripts/gate-policy.mts';
import {
  directorySpend,
  parallelPartAdmission,
  partAdmission,
  finishPipelineReport,
  type PipelineReport,
  type Gate,
  doneOn,
  evaluationLines,
  evaluationOrder,
  evaluationReport,
  evaluationSetFiles,
  evaluationSetSchema,
  executionBound,
  expectationLines,
  gateCommandEnvironment,
  gateEnvironment,
  GateRefusal,
  readEvaluationSet,
  reserveLines,
  restsOnKnownResult,
  SessionLedger,
  spendSince,
  startedRow,
  unboundedScreenReserves,
  type EvaluationResult,
  type SessionPart,
} from '../scripts/live-gate-lib.mts';
import { checkLimit, checkSpendBound, probeWithinLimit } from '../src/launch/route-check.ts';
import { subscriptionCheckSpendUpperBound } from '../src/providers/subscription.ts';
import { writeUsageReport } from './helpers/launch-native.mts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const scratch = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-live-gate-'));
  roots.push(root);
  return root;
};

test('the session ledger admits a part only while the spend can be counted and has room (R7f)', async () => {
  const file = path.join(await scratch(), 'gate', 'session-ledger.json');
  const ledger = new SessionLedger(file);
  assert.equal(await ledger.remaining(), 10_000_000);
  // The room the part's executions are held to is read in the step that admits it.
  assert.equal(await ledger.begin('first', 4_000_000, ['/state/executions/earlier']), 10_000_000);
  // The directories that existed before the part, and the process that runs it, are in its own record.
  const first = await ledger.open();
  assert.deepEqual([first?.before, first?.pid], [['/state/executions/earlier'], process.pid]);
  // A part that was started and has not ended: the spend is not known, so nothing else starts.
  await assert.rejects(
    ledger.begin('second', 1),
    (error) => error instanceof GateRefusal && /never ended/.test(error.message)
  );
  await assert.rejects(ledger.remaining(), GateRefusal);
  await assert.rejects(ledger.end('second', { microusd: 1, measured: true }), /not the session's open part/);
  // It cost more than its reserve: what counts afterwards is what it spent.
  await ledger.end('first', { microusd: 6_500_000, measured: true });
  assert.equal(await ledger.remaining(), 3_500_000);
  // A reserve the cap has no room for is refused, and nothing is recorded for it.
  await assert.rejects(
    ledger.begin('dear', 3_500_001),
    (error) =>
      error instanceof GateRefusal &&
      /assumed to cost up to \$3\.50; with \$6\.50 spent that would pass the session cap of \$10\.00/.test(
        error.message
      )
  );
  assert.equal((await ledger.read()).parts.length, 1);
  // Exactly the room that is left is admitted. The directories that exist are listed inside the locked
  // admission, after the ledger was found countable: the list is asked for while the lock is held.
  let listedUnderLock = false;
  assert.equal(
    await ledger.begin('fits', 3_500_000, async () => {
      listedUnderLock = await fs.stat(`${file}.lock`).then(
        () => true,
        () => false
      );
      return ['/state/executions/a'];
    }),
    3_500_000
  );
  assert.deepEqual([listedUnderLock, (await ledger.open())?.before], [true, ['/state/executions/a']]);
  // A refused admission never lists them.
  await assert.rejects(
    ledger.begin('while open', 1, async () => assert.fail('listed for a part that was refused')),
    GateRefusal
  );
  // A part the usage ledger could not measure ends the session: every later part is refused.
  // The directories the part had made when it ended are kept in its record.
  await ledger.end('fits', { microusd: 100_000, measured: false }, ['/state/executions/b']);
  assert.deepEqual((await ledger.read()).parts.at(-1)!.made, ['/state/executions/b']);
  await assert.rejects(
    ledger.begin('after', 1),
    (error) => error instanceof GateRefusal && /could not measure the spend of the part "fits"/.test(error.message)
  );
  const present = async () => [];
  // An execution on record that is no longer on disk refuses the re-reading before anything is read: a
  // total cannot show that the evidence is all there.
  await assert.rejects(
    ledger.remeasure(
      async () => assert.fail('read although an execution is missing'),
      async () => ['/state/executions/gone', '/state/executions/also-gone']
    ),
    (error) =>
      error instanceof GateRefusal &&
      /2 executions on record are no longer on disk \(the first: \/state\/executions\/gone\)/.test(error.message)
  );
  assert.equal((await ledger.read()).parts.at(-1)!.remeasured, undefined);
  // The last part's spend can be read again when it ended unmeasured: a reading that now measures it lets
  // the session go on, and the record keeps what the ledger held before.
  const again = await ledger.remeasure(async (part) => {
    assert.deepEqual([part.name, part.before], ['fits', ['/state/executions/a']]);
    return { microusd: 100_000, measured: false };
  }, present);
  assert.deepEqual([again.measured, again.remeasured?.wasMicrousd], [false, 100_000]);
  // Read again with another figure, still unmeasured: what the part ended with stays in its record.
  const third = await ledger.remeasure(async () => ({ microusd: 400_000, measured: false }), present);
  assert.deepEqual([third.spendMicrousd, third.remeasured?.wasMicrousd], [400_000, 100_000]);
  // A reading that accounts for less than the part ended with has lost evidence: refused, nothing changes.
  await assert.rejects(
    ledger.remeasure(async () => ({ microusd: 99_999, measured: true }), present),
    (error) => error instanceof GateRefusal && /some of its evidence is missing/.test(error.message)
  );
  assert.equal((await ledger.read()).parts.at(-1)!.spendMicrousd, 400_000);
  // Neither another incomplete reading nor a supposedly complete one can lower the latest total.
  for (const spend of [
    { microusd: 100_000, measured: false },
    { microusd: 250_000, measured: true },
  ]) {
    const before = await fs.readFile(file);
    await assert.rejects(
      ledger.remeasure(async () => spend, present),
      (error) =>
        error instanceof GateRefusal &&
        /has at least \$0\.40 already accounted for/.test(error.message) &&
        /some of its evidence is missing/.test(error.message)
    );
    assert.deepEqual(await fs.readFile(file), before);
  }
  await assert.rejects(ledger.begin('still stopped', 1), GateRefusal);
  assert.deepEqual(await ledger.lines(), [
    'first: about $6.50',
    'fits: at least $0.40',
    'Session: at least $6.90 of $10.00 API-equivalent by the usage ledger.',
  ]);
  assert.equal(await ledger.open(), null);
  // Two commands cannot both write the ledger: while one holds it, the other is refused, and nothing waits.
  await fs.writeFile(`${file}.lock`, '');
  await assert.rejects(
    ledger.begin('second writer', 1),
    (error) => error instanceof GateRefusal && /Another gate command is writing the session ledger/.test(error.message)
  );
  await fs.rm(`${file}.lock`);
  const measuredNow = await ledger.remeasure(async () => ({ microusd: 450_000, measured: true }), present);
  assert.deepEqual(
    [measuredNow.spendMicrousd, measuredNow.measured, measuredNow.remeasured],
    [450_000, true, { at: measuredNow.remeasured!.at, wasMicrousd: 100_000, wasMeasured: false }]
  );
  assert.equal(await ledger.remaining(), 10_000_000 - 6_500_000 - 450_000);
  // A part that ended measured, or that has not ended, is not read again.
  await assert.rejects(
    ledger.remeasure(async () => assert.fail('read again'), present),
    GateRefusal
  );
  // The ledger of another cap, or one that cannot be read, refuses: it never reads as an empty session.
  await assert.rejects(new SessionLedger(file, 20_000_000).remaining(), GateRefusal);
  await fs.writeFile(file, '{');
  await assert.rejects(ledger.begin('unreadable', 1));
});

test('the spend of a part is every execution directory it made, measured only when each one is', async () => {
  const root = await scratch();
  const directory = async (name: string, files: { report?: Record<string, unknown>; outcome?: unknown } | null) => {
    const dir = path.join(root, 'launch-work', 'account', 'invocation', 'executions', name);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!files) return dir;
    await fs.writeFile(path.join(dir, 'prepared.json'), '{}', { mode: 0o600 });
    if (files.report) await writeUsageReport(dir, files.report);
    if (files.outcome !== undefined)
      await fs.writeFile(path.join(dir, 'outcome.json'), JSON.stringify({ outcome: files.outcome }), { mode: 0o600 });
    return dir;
  };
  const returned = { state: 'returned', profile: { retrieval: { searchCalls: 2 } } };
  const old = await directory('old', { report: {}, outcome: returned });
  // Returned with a complete report: its tokens and its two searches.
  const a = await directory('a', { report: {}, outcome: returned });
  assert.deepEqual(await directorySpend(a), { microusd: 20_351, measured: true });
  // Refused before anything was sent: no report, and a measured zero.
  await directory('b', { outcome: { state: 'rejected_before_execution', profile: null } });
  // A directory that is not an execution's (nothing was prepared in it) is not counted at all.
  await directory('not-an-execution', null);
  assert.deepEqual(await spendSince(root, new Set([old])), { microusd: 20_351, measured: true });
  // Prepared and never dispatched (no `dispatch.json`, no receipt, no report): nothing was sent.
  await directory('prepared-only', {});
  assert.deepEqual(await spendSince(root, new Set([old])), { microusd: 20_351, measured: true });
  // Dispatched and without a receipt (still running, or its harness died): not measured.
  const died = await directory('died', {});
  await fs.writeFile(path.join(died, 'dispatch.json'), '{}', { mode: 0o600 });
  assert.deepEqual(await spendSince(root, new Set([old])), { microusd: 20_351, measured: false });
  await fs.rm(died, { recursive: true });
  // Still running or ended without a receipt: its report counts, and the part is not measured.
  await directory('c', { report: {} });
  assert.deepEqual(await spendSince(root, new Set([old])), { microusd: 20_702, measured: false });
  // Nothing made since: a measured zero.
  assert.deepEqual(await spendSince(path.join(root, 'elsewhere'), new Set()), { microusd: 0, measured: true });
});

test('the evaluation set is a labelled public fixture, and the report counts verdicts against its labels (R7e)', async () => {
  const set = await readEvaluationSet();
  const resolved = set.targets.filter((target) => target.label === 'resolved'),
    open = set.targets.filter((target) => target.label === 'open');
  // At least 20 targets, about half of them resolved; every one cites a public source with a date.
  assert.ok(
    set.targets.length >= 20 && Math.abs(resolved.length - open.length) <= 4,
    `${resolved.length}/${open.length}`
  );
  for (const target of resolved) assert.match(target.resolution!.url, /^https:\/\/arxiv\.org\/abs\/\d{4}\.\d{5}$/);
  for (const target of open) assert.match(set.openLists[target.open!.list]!.asOf, /^2026-/);
  // No target of the owner's catalog or of a private run is in it: the titles are these public problems.
  assert.equal(new Set(set.targets.map((target) => target.title)).size, set.targets.length);
  // A target with both a resolution and an open list, or with neither, is refused.
  const [first] = set.targets;
  for (const bad of [
    { ...first, open: { list: 'wp-math' } },
    { ...first, resolution: undefined },
    { ...first, label: 'open' },
  ])
    assert.equal(evaluationSetSchema.safeParse({ ...set, targets: [bad, ...set.targets.slice(1)] }).success, false);
  // Any prefix of the order has both labels.
  assert.deepEqual(
    evaluationOrder(set)
      .slice(0, 6)
      .map((target) => target.label),
    ['resolved', 'open', 'resolved', 'open', 'resolved', 'open']
  );
  type Screen = EvaluationResult['screens'][number];
  const result = (
    targetId: string,
    screens: Screen[] = [{ provider: 'openai', verdict: 'check_passed' }],
    change: Partial<EvaluationResult> = {}
  ): EvaluationResult => ({
    format: 'screen-evaluation-result-v2',
    targetId,
    route: 'openai',
    end: 'accepted',
    screens,
    detail: null,
    ...change,
  });
  const report = evaluationReport(set, [
    result(resolved[0]!.id, [{ provider: 'openai', verdict: 'prior_resolution_found' }]),
    // A resolved target the screen passed as novel: named, with its resolution.
    result(resolved[1]!.id),
    // Incomplete on OpenAI, then found by the re-screen on Anthropic: each screen is counted under the
    // provider that ran it, and the target's outcome is the last screen's.
    result(resolved[2]!.id, [
      { provider: 'openai', verdict: 'check_incomplete' },
      { provider: 'anthropic', verdict: 'prior_resolution_found' },
    ]),
    // Incomplete, then passed as novel by the other provider's re-screen: that provider's miss.
    result(resolved[3]!.id, [
      { provider: 'openai', verdict: 'check_incomplete' },
      { provider: 'anthropic', verdict: 'check_passed' },
    ]),
    result(open[0]!.id),
    result(open[1]!.id, [{ provider: 'openai', verdict: 'prior_resolution_found' }]),
    // A screen that ran and ended with no accepted output.
    result(open[3]!.id, [{ provider: 'anthropic', verdict: null }], {
      route: 'anthropic',
      end: 'not_accepted',
      detail: 'exit 0; screen on anthropic: failed, delivery failure',
    }),
    // No accepted output on the first screen, then passed as novel by the re-screen: the attempt went on
    // as novel, so the target is named as a miss as well as listed without an accepted output.
    result(
      resolved[4]!.id,
      [
        { provider: 'openai', verdict: null },
        { provider: 'anthropic', verdict: 'check_passed' },
      ],
      { end: 'not_accepted', detail: 'exit 0; screen on openai: failed, delivery failure' }
    ),
    // An attempt that never reached a screen is listed, and no screen is counted for it.
    result(open[4]!.id, [], { end: 'not_screened', detail: 'exit 0; no screen ran' }),
    // A target whose attempt was not started the first time and was screened when it ran again: the
    // earlier row says nothing any more.
    result(open[5]!.id, [], { end: 'not_started', detail: 'exit 3; no attempt was started' }),
    result(open[5]!.id),
    result('not-in-the-set'),
  ]);
  assert.deepEqual(report.routes, {
    openai: {
      resolved: { check_passed: 1, prior_resolution_found: 1, check_incomplete: 2, no_accepted_output: 1 },
      open: { check_passed: 2, prior_resolution_found: 1, check_incomplete: 0, no_accepted_output: 0 },
      ran: 8,
    },
    anthropic: {
      resolved: { check_passed: 2, prior_resolution_found: 1, check_incomplete: 0, no_accepted_output: 0 },
      open: { check_passed: 0, prior_resolution_found: 0, check_incomplete: 0, no_accepted_output: 1 },
      ran: 4,
    },
  });
  assert.deepEqual(
    report.resolvedPassed.map((miss) => [miss.targetId, miss.route]),
    [
      [resolved[1]!.id, 'openai'],
      [resolved[3]!.id, 'anthropic'],
      [resolved[4]!.id, 'anthropic'],
    ]
  );
  assert.deepEqual(
    report.openFound.map((found) => found.targetId),
    [open[1]!.id]
  );
  assert.deepEqual(
    report.notAccepted.map((bad) => bad.targetId),
    [open[3]!.id, resolved[4]!.id, open[4]!.id]
  );
  assert.deepEqual(report.unknown, ['not-in-the-set']);
  // Done on a route: the latest result there is of a started attempt. A row written before a target ran
  // stands when its command died, and a target that never started (or ran elsewhere) runs again.
  assert.deepEqual(
    [
      ...doneOn(
        [
          startedRow('a', 'openai'),
          result('a'),
          startedRow('died', 'openai'),
          startedRow('b', 'openai'),
          result('b', [], { end: 'not_started', detail: 'exit 3; no attempt was started' }),
          startedRow('c', 'openai'),
          result('c', [{ provider: 'anthropic', verdict: 'check_passed' }], { route: 'anthropic' }),
          result('c', [], { end: 'not_started', detail: 'its screen ran on anthropic' }),
        ],
        'openai'
      ),
    ],
    ['a', 'died']
  );
  const lines = evaluationLines(set, report).join('\n');
  assert.match(
    lines,
    /Resolved targets a screen passed as novel:\n {2}Keller's conjecture in dimension 7 \(keller-dimension-7\) on openai: proved 2019-10, https:\/\/arxiv\.org\/abs\/1910\.03740/
  );
  assert.match(lines, /Targets without a valid, accepted screen output:/);
  // With nothing run, nothing is claimed.
  const empty = evaluationLines(set, evaluationReport(set, [])).join('\n');
  assert.match(empty, /No screen has run\./);
  assert.doesNotMatch(empty, /screen that ran|passed as novel/);
});

test('#179 W8h: the gate’s client commands run under a zero check limit, so setup never runs the plan-access probe', async () => {
  const env = gateCommandEnvironment(gateEnvironment(await scratch(), { HOME: '/home/someone', PATH: '/bin' }));
  assert.equal(checkLimit(env), 0);
  // The subscription adapter guarantees no bound, so the probe `account`'s setup would run is not admitted.
  const adapter = { checkSpendUpperBound: subscriptionCheckSpendUpperBound };
  const bound = checkSpendBound(adapter, 'anthropic', 'claude-mythos-5-2');
  assert.equal(bound, null);
  assert.equal(probeWithinLimit(0, bound, 0), false);
  // A participant's own setup has no limit, and runs it; a bounded route runs only within what is left.
  assert.equal(checkLimit({}), null);
  assert.equal(probeWithinLimit(null, bound, 0), true);
  assert.deepEqual(
    [probeWithinLimit(1_000_000, 400_000, 500_000), probeWithinLimit(1_000_000, 600_000, 500_000)],
    [true, false]
  );
});

test('the gate keeps the client under its own directory, and refuses before anything is started', async () => {
  const root = await scratch();
  const env = gateEnvironment(root, { HOME: '/home/someone', PATH: '/bin', COLDHARVEST_CHECK_LIMIT_USD: '99' });
  assert.deepEqual(
    [env.HOME, env.XDG_STATE_HOME, env.XDG_CONFIG_HOME, env.COLDHARVEST_CHECK_LIMIT_USD],
    ['/home/someone', path.join(root, 'state'), path.join(root, 'config'), undefined]
  );
  assert.throws(() => gateEnvironment('relative', {}), GateRefusal);
  const quiet = async (args: string[]) => {
    const write = process.stderr.write.bind(process.stderr);
    let text = '';
    process.stderr.write = ((chunk: string) => ((text += chunk), true)) as typeof process.stderr.write;
    try {
      return { code: await liveGate(args), text };
    } finally {
      process.stderr.write = write;
    }
  };
  // Without the authorization word, with a relative directory or with no part: usage, and nothing is made.
  const gate = path.join(root, 'gate');
  for (const args of [
    [gate, 'evaluate'],
    ['relative', '--authorize-live-calls', 'report'],
    [gate, '--authorize-live-calls'],
  ])
    assert.equal((await quiet(args)).code, 2, args.join(' '));
  await assert.rejects(fs.stat(gate));
  // A part that would call a provider refuses while no gate server is running.
  const refused = await quiet([gate, '--authorize-live-calls', 'evaluate', '--route', 'openai', '--count', '1']);
  assert.deepEqual([refused.code, /The gate server is not running/.test(refused.text)], [3, true]);
  assert.equal((await quiet([gate, '--authorize-live-calls', 'settle'])).code, 3);
});

test('a CH-40 spike only retries ledger entries that closed with zero spend and no native execution', async () => {
  const ledger = new SessionLedger(path.join(await scratch(), 'session-ledger.json'));
  const name = 'verification-CH-40';
  await ledger.begin(name, 1, []);
  const open = (await ledger.read()).parts;
  assert.throws(() => checkVerificationSpikeHistory(open), GateRefusal);
  await ledger.end(name, { measured: true, microusd: 0 }, []);
  const closed = (await ledger.read()).parts[0]!;
  assert.doesNotThrow(() => checkVerificationSpikeHistory([closed]));
  for (const unsafe of [
    { made: ['native-execution'] },
    { made: undefined },
    { measured: false },
    { spendMicrousd: 1 },
  ]) {
    assert.throws(() => checkVerificationSpikeHistory([{ ...closed, ...unsafe }]), GateRefusal);
  }
  assert.doesNotThrow(() =>
    checkVerificationSpikeHistory([{ ...closed, name: 'verification-route-check', made: ['native-route-check'] }])
  );
});

test('settling a dead spike records the execution inventory and refuses a stale settlement', async () => {
  const directory = await scratch();
  const file = path.join(directory, 'session-ledger.json');
  const ledger = new SessionLedger(file);
  const name = 'verification-CH-40';
  await ledger.begin(name, 1, []);
  // Linux pid_max is below this synthetic PID.
  const saved = await ledger.read();
  saved.parts[0]!.pid = 2147483647;
  await fs.writeFile(file, JSON.stringify(saved), { mode: 0o600 });
  assert.equal(await liveGate([directory, '--authorize-live-calls', 'settle']), 0);
  const settled = (await ledger.read()).parts[0]!;
  assert.deepEqual([settled.measured, settled.spendMicrousd, settled.made], [true, 0, []]);
  assert.doesNotThrow(() => checkVerificationSpikeHistory([settled]));
  await ledger.begin(name, 1, []);
  await assert.rejects(ledger.end(saved.parts[0]!, { measured: true, microusd: 0 }, []), /open part/);
  assert.equal((await ledger.open())?.pid, process.pid);
  const next = await ledger.read();
  next.parts.at(-1)!.pid = 2147483647;
  await fs.writeFile(file, JSON.stringify(next), { mode: 0o600 });
  const native = path.join(directory, 'state', 'spike', 'native');
  await fs.mkdir(native, { recursive: true });
  await fs.writeFile(path.join(native, 'prepared.json'), '{}');
  assert.equal(await liveGate([directory, '--authorize-live-calls', 'settle']), 0);
  const parts = (await ledger.read()).parts;
  assert.deepEqual(parts.at(-1)!.made, [native]);
  assert.throws(() => checkVerificationSpikeHistory(parts), GateRefusal);
});

test('a verification spike refuses before any dispatch without a passing route in its ledger', async () => {
  const directory = await scratch();
  const ledger = new SessionLedger(path.join(directory, 'session-ledger.json'));
  await ledger.begin('verification-route-check', 1, []);
  await ledger.end('verification-route-check', { measured: true, microusd: 10 }, ['one', 'two']);
  // A path-only receipt from the old schema does not qualify, even on the same ledger.
  await fs.writeFile(path.join(directory, 'verification-route-0.passed'), '/old/bin/coldharvest\n', { mode: 0o600 });
  await assert.rejects(
    runVerificationSpike({
      directory,
      env: {},
      options: {},
      signal: new AbortController().signal,
      executor: () => assert.fail('No provider can be reached before the route check.'),
    }),
    /packaged formalize route check must pass/
  );
});

test('a route check attests its own settled ledger part when another check has since ended', async () => {
  const directory = await scratch();
  const ledger = new SessionLedger(path.join(directory, 'session-ledger.json'));
  const name = 'verification-route-check';
  await ledger.begin(name, 1, []);
  const passing = await ledger.end(name, { measured: true, microusd: 1 }, ['first-draft', 'first-review']);
  await ledger.begin(name, 1, []);
  await ledger.end(name, { measured: true, microusd: 2 }, ['other-draft', 'other-review']);
  await recordVerificationRoute(directory, passing);
  const first = await fs.readFile(path.join(directory, 'verification-route-0.passed'), 'utf8');
  assert.deepEqual(JSON.parse(first).made, ['first-draft', 'first-review']);
  await assert.rejects(fs.stat(path.join(directory, 'verification-route-1.passed')), { code: 'ENOENT' });
  await fs.writeFile(path.join(directory, 'verification-route-1.passed'), first);
  await assert.rejects(
    runVerificationSpike({
      directory,
      env: {},
      options: {},
      signal: new AbortController().signal,
      executor: () => assert.fail('No provider call is expected.'),
    }),
    /formalize route check must pass/
  );
});

test('canary gate policy is explicit, subscription-only and cheap in all frontier roles', () => {
  assert.equal(gatePolicy([]), 'frontier');
  assert.equal(gatePolicy(['--cheap']), 'cheap');
  assert.equal(gatePolicy(['--long-haul']), 'long-haul');
  assert.equal(gatePolicy(['--novelty']), 'novelty');
  assert.equal(gatePolicy(['--verify']), 'verification');
  assert.equal(gatePolicy(['--publish']), 'publication');
  assert.throws(() => gatePolicy(['--cheap', '--long-haul']), GateRefusal);
  assert.deepEqual(gateRoutes('long-haul'), gateRoutes('cheap'));
  // Verification keeps gpt-6-astra while the gate's pinned server formalizes on 6.2 or 6; otherwise it is the frontier.
  assert.deepEqual(gateRoutes('verification'), gateRoutes('frontier', 'gpt-6-astra'));
  // #42: the frontier OpenAI model can be chosen among the known ones, for the frontier policy only.
  assert.deepEqual(gateOpenAIModel([]), { rest: [], model: 'gpt-6.3-astra' });
  assert.deepEqual(gateOpenAIModel(['--openai-model', 'gpt-6-astra']), { rest: [], model: 'gpt-6-astra' });
  assert.deepEqual(gateOpenAIModel(['--openai-model', 'gpt-6.2-astra']), { rest: [], model: 'gpt-6.2-astra' });
  assert.equal(gateRoutes('frontier', 'gpt-6.2-astra')[0]!.modelId, 'gpt-6.2-astra');
  assert.equal(gateRoutes('verification', 'gpt-6.2-astra')[0]!.modelId, 'gpt-6-astra');
  for (const args of [
    ['--openai-model', 'gpt-6-luna'],
    ['--openai-model'],
    ['--openai-model', 'gpt-6.2-astra', '--cheap'],
    ['--openai-model', 'gpt-6.2-astra', '--openai-model', 'gpt-6.2-astra'],
  ])
    assert.throws(() => gateOpenAIModel(args), GateRefusal);
  for (const args of [['--unknown'], ['--cheap', '--cheap'], ['--cheap', 'extra']])
    assert.throws(() => gatePolicy(args), GateRefusal);
  assert.deepEqual(
    gateRoutes('cheap').map(({ modelId, effort, mode }) => [modelId, effort, mode]),
    [
      ['gpt-6-luna', 'low', 'subscription'],
      ['claude-haiku-5-5', 'low', 'subscription'],
    ]
  );
  assert.deepEqual(
    gateRoutes('frontier').map(({ modelId, effort }) => [modelId, effort]),
    [
      ['gpt-6.3-astra', 'max'],
      ['claude-mythos-5-2', 'max'],
    ]
  );
});

test('the metered gate selects only the requested publication route and rejects ambiguous options', () => {
  const client = '/fixture/bin/coldharvest';
  assert.deepEqual(routeCheckOptions(['--publish', '--client', client]), {
    client,
    flag: '--publish',
    policy: 'publication',
  });
  for (const options of [
    ['--publish', '--verify', '--client', client],
    ['--publsh', '--client', client],
    ['--client', client, '--client', client],
  ])
    assert.throws(() => routeCheckOptions(options), GateRefusal);
});

test('frontier evidence refuses cheap or unknown gate metadata before creating results or admitting spend', async () => {
  const root = await scratch();
  for (const policy of ['cheap', 'long-haul', 'unknown', undefined]) {
    await fs.writeFile(
      path.join(root, 'serve.json'),
      JSON.stringify({ pid: process.pid, mongoPort: 1, instance: '012345abcdef', policy })
    );
    for (const name of ['evaluate', 'route-check', 'expiry', 'kill']) {
      assert.equal(await liveGate([root, '--authorize-live-calls', name]), 3);
    }
    for (const name of ['session-ledger.json', 'evaluation-results.jsonl', 'state', 'config'])
      await assert.rejects(fs.stat(path.join(root, name)), { code: 'ENOENT' });
  }
});

test('pipeline refuses a frontier gate before any provider or ledger access', async () => {
  const root = await scratch();
  await fs.writeFile(
    path.join(root, 'serve.json'),
    JSON.stringify({ pid: process.pid, mongoPort: 1, instance: '012345abcdef', policy: 'frontier' })
  );
  assert.equal(await liveGate([root, '--authorize-live-calls', 'pipeline', '--target', 'lonely-runner']), 3);
  await assert.rejects(fs.stat(path.join(root, 'session-ledger.json')), { code: 'ENOENT' });
});

test('CH-74 tool-using review requires a whole-execution bound, including retries and concurrent lanes', async () => {
  const root = await scratch();
  const prior = path.join(root, 'old-preparation');
  const reviewer = path.join(root, 'reviewer');
  const peer = path.join(root, 'peer');
  const session = parallelPartAdmission(root, new Set([prior]), 3_000_000, 500_000);
  assert.match((await session.acquire(reviewer, Number.NaN))!, /no enforceable spend bound/);
  // A bounded offline replay of the tool round would need $3.10 with only $3.00 left.
  assert.match((await session.acquire(reviewer, 3_100_000))!, /would pass the session room/);
  assert.equal(await session.acquire(peer, 2_000_000), null);
  assert.match((await session.acquire(reviewer, 1_100_000))!, /would pass the session room/);
  assert.match((await session.acquire(prior, 0))!, /earlier session part/);
});

test('a refused native evaluation preserves pending targets and leaves the session unopened', async () => {
  const root = await scratch();
  const results = path.join(root, 'evaluation-results.jsonl');
  const existing = JSON.stringify(startedRow('already-attempted', 'openai')) + '\n';
  await fs.writeFile(path.join(root, 'serve.json'), JSON.stringify({ pid: process.pid, policy: 'frontier' }));
  for (const route of ['openai', 'anthropic']) {
    if (route === 'anthropic') await fs.writeFile(results, existing);
    assert.equal(await liveGate([root, '--authorize-live-calls', 'evaluate', '--route', route, '--count', '100']), 3);
    if (route === 'anthropic') assert.equal(await fs.readFile(results, 'utf8'), existing);
    else await assert.rejects(fs.stat(results), { code: 'ENOENT' });
    for (const file of ['session-ledger.json', 'state', 'config'])
      await assert.rejects(fs.stat(path.join(root, file)), { code: 'ENOENT' });
  }
});

test('the capped source gate refuses an older packaged checker before starting it', async () => {
  const root = await scratch();
  await fs.writeFile(
    path.join(root, 'serve.json'),
    JSON.stringify({ pid: process.pid, mongoPort: 1, instance: '012345abcdef', policy: 'frontier' })
  );
  const oldClient = path.join(root, 'old-ch');
  await fs.writeFile(oldClient, '#!/bin/sh\ntouch checker-started\n', { mode: 0o700 });
  assert.equal(await liveGate([root, '--authorize-live-calls', 'route-check', '--client', oldClient]), 3);
  await assert.rejects(fs.stat(path.join(root, 'checker-started')), { code: 'ENOENT' });
});

test('parallel admission atomically reserves active lanes and refuses settled unmeasured spend', async () => {
  const root = await scratch();
  const dirs = ['a', 'b', 'c'].map((name) => path.join(root, name));
  const reservations = parallelPartAdmission(root, new Set(), 2_000_351, 1_000_000);
  const answers = await Promise.all(dirs.map((dir) => reservations.acquire(dir, 1_000_000)));
  assert.deepEqual(answers.slice(0, 2), [null, null]);
  assert.match(answers[2]!, /active lane reservations/);
  await fs.mkdir(dirs[0]!, { mode: 0o700 });
  await fs.writeFile(path.join(dirs[0]!, 'prepared.json'), '{}');
  await fs.writeFile(path.join(dirs[0]!, 'dispatch.json'), '{}');
  assert.equal(
    await reservations.acquire(dirs[0]!, 1_000_000),
    null,
    'the same active execution is not reserved twice'
  );
  await reservations.release(dirs[0]!);
  assert.match((await reservations.acquire(dirs[2]!, 1_000_000))!, /could not measure a finished execution/);
  assert.match(
    (await reservations.acquire(dirs[1]!, 1_000_000))!,
    /could not measure a finished execution/,
    'an existing reservation rechecks finished sibling spend'
  );
  await writeUsageReport(dirs[0]!);
  await fs.writeFile(
    path.join(dirs[0]!, 'outcome.json'),
    JSON.stringify({ outcome: { state: 'returned', profile: null } })
  );
  assert.equal(
    await reservations.acquire(dirs[2]!, 1_000_000),
    null,
    'measured actual spend replaces the settled reservation'
  );
});

test('final pipeline spend can refuse the last execution even after workflow completion', () => {
  const step = {
    invocationId: 'a',
    status: 'completed',
    archive: 'complete',
    runId: 'run',
    targetId: 'target',
    code: 0,
    stopped: null,
    output: '',
    error: null,
    startReconciliation: null,
  };
  const report: PipelineReport = {
    format: 'pipeline-canary-v1',
    error: null,
    evaluationTarget: 'open',
    passed: true,
    failedAt: null,
    spend: null,
    go: step,
    evaluation: null,
    run: { ...step, invocationId: 'b' },
  };
  assert.equal(finishPipelineReport(report, { microusd: 100, measured: true }, 100).passed, true);
  for (const spend of [
    { microusd: 101, measured: true },
    { microusd: 0, measured: false },
  ]) {
    const checked = finishPipelineReport(report, spend, 100);
    assert.equal(checked.passed, false);
    assert.equal(checked.failedAt, 'spend');
  }
  assert.equal(report.spend, null, 'the raw workflow report is unchanged');
});

test('long-haul refuses the wrong profile and invalid disposable metadata before provider/DB work', async () => {
  const root = await scratch();
  const args = [root, '--authorize-live-calls', 'long-haul', '--target', 'lonely-runner', '--route', 'anthropic'];
  for (const policy of ['frontier', 'cheap', 'unknown']) {
    await fs.writeFile(
      path.join(root, 'serve.json'),
      JSON.stringify({ pid: process.pid, policy, mongoPort: 1, instance: '012345abcdef' })
    );
    assert.equal(await liveGate(args), 3);
  }
  for (const metadata of [
    { mongoPort: 1 },
    { mongoPort: 1, instance: 'development' },
    { mongoPort: 0, instance: '012345abcdef' },
  ]) {
    await fs.writeFile(
      path.join(root, 'serve.json'),
      JSON.stringify({ pid: process.pid, policy: 'long-haul', ...metadata })
    );
    assert.equal(await liveGate(args), 3);
  }
  await assert.rejects(fs.stat(path.join(root, 'session-ledger.json')), { code: 'ENOENT' });
});
test('long-haul admission refuses a part before setup when the shared session has less than its reserve', async () => {
  for (const earlier of [8_000_000, 7_000_000]) {
    const root = await scratch();
    const ledger = new SessionLedger(path.join(root, 'session-ledger.json'));
    await ledger.begin('synthetic-earlier-part', earlier);
    await ledger.end('synthetic-earlier-part', { microusd: earlier, measured: true });
    let calls = 0;
    const gate: Gate = {
      directory: root,
      env: gateEnvironment(root, {}),
      options: {},
      signal: new AbortController().signal,
      executor: () => {
        calls++;
        throw new Error('must not run');
      },
    };
    const target = (await readEvaluationSet()).targets.find((value) => value.label === 'open')!;
    await assert.rejects(
      runLongHaulPart(gate, target, 'anthropic', async () => {
        calls++;
        return [];
      }),
      GateRefusal
    );
    assert.equal(calls, 0);
    assert.equal(await ledger.remaining(), 10_000_000 - earlier);
    assert.equal(
      JSON.parse(await fs.readFile(path.join(root, 'session-ledger.json'), 'utf8')).parts.length,
      1,
      'refused before a part is admitted or setup starts'
    );
  }
});

test('the CH-40 spike needs two measured valid assessments and can report scientific uncertainty', () => {
  const targetId = fixtureId(40);
  const resultRevisionId = fixtureId(41);
  const profile = profileFixture('novelty', 'subscription');
  const check = noveltyCheckSchema.parse({
    id: fixtureId(42),
    attemptId: fixtureId(43),
    targetId,
    resultRevisionId,
    checkedAt: '2026-11-19T00:00:00.000Z',
    verdict: 'inconclusive',
    input: {
      problem: {
        targetId,
        target: 'CH-40',
        title: 'Synthetic example',
        targetVersionId: fixtureId(44),
        targetVersion: 1,
        statement: 'Synthetic problem',
        assumptions: null,
        successStandard: null,
        sources: [],
      },
      claim: {
        resultRevisionId,
        outcome: 'standard_met',
        statement: 'Synthetic solution',
        scope: { coverage: 'full', description: 'Full scope', assumptions: [] },
      },
      lookups: [],
      lean: [],
      currentDate: '2026-11-19',
    },
    providers: (
      [
        ['openai', 'gpt-6.1-terra'],
        ['anthropic', 'claude-sonnet-5-5'],
      ] as const
    ).map(([provider, modelId]) => ({
      outputRole: 'novelty_check',
      profile: { ...profile, model: { ...profile.model, provider, modelId, effort: 'high' } },
      instructions: 'Synthetic instructions',
      delivery: {
        provider,
        spendMicrousd: 1000,
        failure: null,
        output: {
          ...outputFixtures().novelty_check,
          verdict: 'inconclusive',
          coverage: [{ kind: 'snippet_only', url: null, material: true, detail: 'Synthetic gap' }],
        },
      },
    })),
  });
  requireNoveltyDeliveries(check);
  assert.throws(() => requireNoveltyDeliveries(undefined), GateRefusal);
  const failures: Array<(change: NoveltyCheck) => void> = [
    (change) => {
      change.providers[0]!.delivery.output!.sources.push({
        url: 'https://example.org/citation',
        title: 'Synthetic source',
        authors: null,
        year: null,
        relation: 'related',
        evidenceKind: 'context',
        evidence: 'Summary from the tool.',
        access: 'full_text',
      });
    },
    (change) => {
      change.providers[0]!.delivery.output = null;
      change.providers[0]!.delivery.failure = 'invalid output';
    },
    (change) => {
      change.providers[1]!.delivery.spendMicrousd = null;
    },
    (change) => {
      change.providers[1]!.profile.model.mode = 'api_key';
    },
    (change) => {
      change.input.problem.target = 'CH-41';
    },
  ];
  for (const fail of failures) {
    const change = structuredClone(check);
    fail(change);
    assert.throws(() => requireNoveltyDeliveries(change), GateRefusal);
  }
});

test('the CH-74 gate reads the approved proof before the prepared runtime footer', () => {
  const input = {
    phase: 'proof',
    context: { attempt: { attemptId: 'selected' } },
    approved: {
      review: { verdict: 'matches_scoped' },
      statement: {
        scope: {
          omissions: [{ claim: 'Relative consistency' }],
          hypotheses: [{ paper: 'Przeździecki', theorem: 'Thm 3.14', url: 'https://math.example.org/edition' }],
        },
      },
    },
  };
  const message = () =>
    'Current date: 2026-12-01\n\nTask input (JSON):\n' +
    JSON.stringify(input) +
    '\n\nRuntime capabilities:\n{"computation":true}';
  assert.doesNotThrow(() => requireClaimSpikeProof(message(), 'selected'));
  assert.throws(() => requireClaimSpikeProof(message(), 'another'), GateRefusal);
  const hypotheses = input.approved.statement.scope.hypotheses;
  hypotheses.push({ paper: 'Wilson', theorem: 'Theorem 1.4', url: 'https://math.example.org/wilson' });
  assert.throws(() => requireClaimSpikeProof(message(), 'selected'), GateRefusal);
  hypotheses.pop();
  for (const theorem of ['Theorem 13.14', 'Theorem 2.3.14', 'Theorem 3.14a']) {
    hypotheses[0]!.theorem = theorem;
    assert.throws(() => requireClaimSpikeProof(message(), 'selected'), GateRefusal);
  }
  hypotheses[0]!.theorem = 'Theorem 3.14';
  hypotheses[0]!.paper = 'A different paper';
  assert.throws(() => requireClaimSpikeProof(message(), 'selected'), GateRefusal);
});

test('the remaining session must cover the observed reserve even when the check already has consent', async () => {
  const admit = partAdmission(await scratch(), new Set(), 2_000_000, 1_000_000);
  const budget = claimSpikeBudget(2_000_000, new Set(['earlier']), admit);
  await assert.rejects(budget.admit(500_000, 'earlier'), /predates the current session part/);
  await budget.admit(500_000, 'new');
  await assert.rejects(budget.admit(3_000_000, 'new'), /would pass what the session had left/);
  assert.equal(await admit(), null);
  assert.match((await admit(3_000_000))!, /would pass what the session had left/);
});

// go-v2.64 (run 50): the v2 set holds chosen cases, each with what its screens must do, and the report says whether
// each target's latest result on a route met it, with whether each screen rested on a known result.
test('the v2 evaluation set states each case’s expectation, and the report marks each result against it', async () => {
  const set = await readEvaluationSet(evaluationSetFiles.v2);
  assert.equal(set.format, 'screen-evaluation-set-v2');
  assert.deepEqual(
    set.targets.map((target) => [target.id, target.label, target.expect!.resolution]),
    [
      ['cyclic-candidate-quadruples', 'resolved', true],
      // Relabelled 2026-12-17: Barrot et al. (ADT 2013) Theorem 1 settles it.
      ['approval-voting-universal', 'resolved', true],
    ]
  );
  assert.match(set.targets[1]!.resolution!.url, /bglmr-adt13\.pdf$/);
  // The IRV near miss is retired pending a replacement (no tie rule for eliminations).
  assert.deepEqual(
    set.retired?.map(({ id, on }) => [id, on]),
    [['irv-condorcet-first-round', '2026-12-17']]
  );
  // The approval case's text is the catalog row's, byte for byte.
  const { createHash } = await import('node:crypto');
  assert.equal(
    createHash('sha256').update(set.targets[1]!.text, 'utf8').digest('hex'),
    'f06253d840aaf252f32ae22cb7a1c796a1f627d99bb18be45839d60f3e69161c'
  );
  // A v2 target states its expectation and a v1 one none; a v1 set keeps its 20 targets; a year alone is a date.
  const v1 = await readEvaluationSet();
  assert.equal(
    evaluationSetSchema.safeParse({ ...set, targets: [{ ...set.targets[0], expect: undefined }] }).success,
    false
  );
  assert.equal(evaluationSetSchema.safeParse({ ...v1, targets: v1.targets.slice(0, 19) }).success, false);
  assert.equal(
    evaluationSetSchema.safeParse({
      ...v1,
      targets: [{ ...v1.targets[0], expect: set.targets[0]!.expect }, ...v1.targets.slice(1)],
    }).success,
    false
  );
  assert.equal(set.targets[0]!.resolution!.date, '1964');
  // A retired case is not also a target.
  assert.equal(
    evaluationSetSchema.safeParse({
      ...set,
      retired: [{ id: set.targets[0]!.id, title: 'SYNTHETIC', on: '2026-12-17', reason: 'SYNTHETIC' }],
    }).success,
    false
  );
  // A synthetic open case with its expectation, as the near-miss control the set will have again.
  const withOpen = evaluationSetSchema.parse({
    ...set,
    openLists: { synthetic: { url: 'https://example.org/synthetic-open-list', asOf: '2026-12-17' } },
    targets: [
      ...set.targets,
      {
        id: 'synthetic-near-miss',
        label: 'open',
        title: 'SYNTHETIC near miss',
        text: 'SYNTHETIC open question.',
        open: { list: 'synthetic' },
        expect: { resolution: false, note: 'SYNTHETIC: no screen reports a resolution.' },
      },
    ],
  });

  type Screen = EvaluationResult['screens'][number];
  const result = (targetId: string, screens: Screen[], change: Partial<EvaluationResult> = {}): EvaluationResult => ({
    format: 'screen-evaluation-result-v2',
    targetId,
    route: 'anthropic',
    end: 'accepted',
    screens,
    detail: null,
    ...change,
  });
  const known: Screen = { provider: 'anthropic', verdict: 'prior_resolution_found', knownResult: true };
  const lines = expectationLines(withOpen, [
    // Run 50's case: the screen's known result, confirmed.
    result('cyclic-candidate-quadruples', [known, known]),
    // The confirmation disagreed: the attempt went on as novel.
    result('cyclic-candidate-quadruples', [known, { provider: 'openai', verdict: 'check_passed' }], {
      route: 'openai',
    }),
    // A near miss reported as a resolution fails, whatever the last screen said.
    result('synthetic-near-miss', [
      { provider: 'anthropic', verdict: 'prior_resolution_found', knownResult: true },
      { provider: 'anthropic', verdict: 'check_passed' },
    ]),
    // No accepted output says nothing either way.
    result('approval-voting-universal', [{ provider: 'anthropic', verdict: null }], {
      end: 'not_accepted',
      detail: 'exit 0; screen on anthropic: failed, delivery failure',
    }),
    // A retired case's result is left out.
    result('irv-condorcet-first-round', [{ provider: 'anthropic', verdict: 'check_incomplete' }]),
  ]);
  assert.deepEqual(
    lines.map((line) => line.replace(/\. Expected: .*$/u, '')),
    [
      'Expectations (latest result per route):',
      '  cyclic-candidate-quadruples on anthropic: pass — anthropic prior_resolution_found (known result), anthropic prior_resolution_found (known result)',
      '  cyclic-candidate-quadruples on openai: FAIL — anthropic prior_resolution_found (known result), openai check_passed',
      '  approval-voting-universal on anthropic: no result (not_accepted) — anthropic no accepted output',
      '  synthetic-near-miss on anthropic: FAIL — anthropic prior_resolution_found (known result), anthropic check_passed',
      '  irv-condorcet-first-round: retired 2026-12-17 — Retired pending a replacement: the statement gives no tie rule for IRV eliminations, so it is a poor near-miss control.',
    ]
  );
  // The report counts no retired case's screens, and does not call its results unknown.
  const counted = evaluationReport(set, [
    result('irv-condorcet-first-round', [{ provider: 'anthropic', verdict: 'check_incomplete' }]),
  ]);
  assert.deepEqual([counted.routes, counted.unknown], [{}, []]);
  assert.match(lines[1]!, /\. Expected: prior_resolution_found through a known_result lead/);
  // A known result with no confirmation after it (a lone one, or a re-screen's after an incomplete screen) is held as
  // evidence, so it is no resolution; a prior resolution that rests on no known result needs none.
  const verdictOf = (screens: Screen[]) => expectationLines(set, [result('cyclic-candidate-quadruples', screens)])[1]!;
  assert.match(verdictOf([known]), /: FAIL — /);
  assert.match(verdictOf([{ provider: 'anthropic', verdict: 'check_incomplete' }, known]), /: FAIL — /);
  assert.match(verdictOf([{ provider: 'anthropic', verdict: 'prior_resolution_found' }]), /: pass — /);
  // A screen of the attempt that never ran (its confirmation, refused by the ledger) leaves it without a result.
  assert.match(
    expectationLines(set, [
      result('cyclic-candidate-quadruples', [known], {
        end: 'not_accepted',
        detail: 'exit 0; 1 screen of the attempt did not run',
      }),
    ])[1]!,
    /: no result \(not_accepted\) — /
  );
  // The flag marks only a prior resolution that rests on a known result alone.
  const output = (verdict: string, ...dispositions: string[]) => ({
    verdict,
    retrieval: { materialLeads: dispositions.map((disposition) => ({ disposition })) },
  });
  assert.equal(restsOnKnownResult(output('prior_resolution_found', 'known_result')), true);
  assert.equal(restsOnKnownResult(output('prior_resolution_found', 'known_result', 'prior_resolution')), false);
  assert.equal(restsOnKnownResult(output('check_passed', 'does_not_resolve')), false);
  assert.equal(restsOnKnownResult(null), false);
  // A v1 set has no expectations, and its report is unchanged.
  assert.deepEqual(expectationLines(v1, []), []);
});

// The owner's evaluation override (2026-12-17): a subscription screen route guarantees no spend bound per execution, so
// each target is admitted with a reserve read from the session's measured targets, and only screen roles may start.
test('the unbounded-screens override admits only screen roles, at reserves read from the session’s worst target', async () => {
  const part = (name: string, spendMicrousd: number, reserveMicrousd = 1_000_000, measured = true): SessionPart => ({
    name,
    startedAt: '2026-12-17T00:00:00.000Z',
    reserveMicrousd,
    before: [],
    pid: 1,
    endedAt: '2026-12-17T00:01:00.000Z',
    spendMicrousd,
    measured,
  });
  // Floors before any target has run; then twice the worst measured evaluated target on the same route, its
  // confirmation included.
  assert.deepEqual(unboundedScreenReserves([], 'anthropic'), {
    worstMicrousd: 0,
    targetMicrousd: 1_000_000,
    executionMicrousd: 500_000,
  });
  const session = [
    part('evaluate:anthropic:a', 374_000),
    part('evaluate:anthropic:b', 800_000),
    // Other parts, and an unmeasured one, are not evaluated targets' measured spend.
    part('helper-check', 5_000_000),
    part('evaluate:openai:c', 9_000_000, 1_000_000, false),
    part('evaluate:openai:d', 40_000),
  ];
  assert.deepEqual(unboundedScreenReserves(session, 'anthropic'), {
    worstMicrousd: 800_000,
    targetMicrousd: 1_600_000,
    executionMicrousd: 800_000,
  });
  // #179 W8n (live, 2026-12-17): Claude's confirmed known result was booked at a $3.12 bound; Codex's targets cost
  // $0.04. One route's worst no longer prices the other's targets out of the cap.
  assert.deepEqual(unboundedScreenReserves([...session, part('evaluate:anthropic:e', 3_123_018)], 'openai'), {
    worstMicrousd: 40_000,
    targetMicrousd: 1_000_000,
    executionMicrousd: 500_000,
  });
  assert.equal(
    unboundedScreenReserves([...session, part('evaluate:anthropic:e', 3_123_018)], 'anthropic').targetMicrousd,
    6_246_036
  );
  const request = (outputRole: string) =>
    ({ task: { model: { provider: 'anthropic', modelId: 'synthetic' }, launch: { outputRole } } }) as never;
  const unbounded = { checkSpendUpperBound: () => null };
  const override = { unboundedScreens: { executionReserveMicrousd: 800_000 } };
  // Without the override an unbounded route is refused; with it, a screen role is admitted at the reserve.
  assert.equal(executionBound({}, unbounded, request('novelty')), null);
  assert.equal(executionBound(override, unbounded, request('novelty')), 800_000);
  assert.equal(executionBound(override, unbounded, request('target_resolution')), 800_000);
  // Every other role stays refused, and a route's own bound is kept.
  for (const role of ['solve_preparation', 'solve', 'critique', 'publish'])
    assert.equal(executionBound(override, unbounded, request(role)), null, role);
  assert.equal(executionBound(override, { checkSpendUpperBound: () => 120_000 }, request('novelty')), 120_000);
  // The report: each evaluated target against its reserve, and the session over its cap.
  assert.deepEqual(
    reserveLines(
      [part('evaluate:anthropic:a', 374_000), part('evaluate:openai:b', 1_200_000), part('account', 0)],
      1_500_000
    ),
    [
      'Evaluated targets, spend against reserve:',
      '  anthropic:a: about $0.37 of $1.00',
      '  openai:b: about $1.20 of $1.00 (over its reserve)',
      'Over the cap: $0.07; 1 target spent beyond its reserve.',
    ]
  );
  assert.deepEqual(reserveLines([part('account', 0)]), []);
  // Spend not measured in full is a lower bound: what it does not prove is unknown.
  assert.deepEqual(reserveLines([part('evaluate:anthropic:a', 800_000, 1_000_000, false)]), [
    'Evaluated targets, spend against reserve:',
    '  anthropic:a: at least $0.80 of $1.00 (not measured: may be over its reserve)',
    'Over the cap: unknown (some spend was not measured); no target is known to have spent beyond its reserve; 1 target not measured, so not known to be within it.',
  ]);
  assert.match(
    reserveLines([part('evaluate:anthropic:a', 12_000_000, 1_000_000, false)]).at(-1)!,
    /^Over the cap: at least \$2\.00; 1 target spent beyond its reserve\.$/
  );

  // The reserve is read in the same locked step that admits the target, from the parts that step sees.
  const ledger = new SessionLedger(path.join(await scratch(), 'session-ledger.json'));
  const seen: number[] = [];
  await ledger.begin(
    'evaluate:anthropic:a',
    (parts) => (seen.push(parts.length), unboundedScreenReserves(parts, 'anthropic').targetMicrousd)
  );
  await ledger.end('evaluate:anthropic:a', { microusd: 3_000_000, measured: true } as never);
  // A target that ended a moment before is counted: the next needs twice its spend, $6.00, and the cap leaves $7.00.
  await ledger.begin(
    'evaluate:anthropic:b',
    (parts) => (seen.push(parts.length), unboundedScreenReserves(parts, 'anthropic').targetMicrousd)
  );
  await ledger.end('evaluate:anthropic:b', { microusd: 3_500_000, measured: true } as never);
  // Now $3.50 is left and the next needs $7.00: refused, with nothing recorded for it.
  await assert.rejects(
    ledger.begin(
      'evaluate:anthropic:c',
      (parts) => (seen.push(parts.length), unboundedScreenReserves(parts, 'anthropic').targetMicrousd)
    ),
    /assumed to cost up to \$7\.00; with \$6\.50 spent that would pass the session cap of \$10\.00/
  );
  assert.deepEqual(seen, [0, 1, 2]);
  assert.equal((await ledger.read()).parts.length, 2);
});

test('an evaluation set is chosen only as `--set v1` or `--set v2`, before anything is admitted', async () => {
  assert.equal((await evaluationSetOf([])).format, 'screen-evaluation-set-v1');
  assert.equal((await evaluationSetOf(['--route', 'openai', '--set', 'v2'])).format, 'screen-evaluation-set-v2');
  for (const args of [['--set=v2'], ['--set', 'v2', '--set', 'v1'], ['--set', 'v3'], ['--set']])
    await assert.rejects(evaluationSetOf(args), /Give --set once/, args.join(' '));
  // A malformed selector or override flag starts nothing: no result, no ledger, no client state.
  const root = await scratch();
  await fs.writeFile(path.join(root, 'serve.json'), JSON.stringify({ pid: process.pid, policy: 'frontier' }));
  for (const extra of [['--set=v2'], ['--set', 'v2', '--owner-approved-unbounded-screens=yes']]) {
    assert.equal(
      await liveGate([root, '--authorize-live-calls', 'evaluate', '--route', 'openai', '--count', '3', ...extra]),
      3
    );
    for (const file of ['evaluation-results.jsonl', 'session-ledger.json', 'state', 'config'])
      await assert.rejects(fs.stat(path.join(root, file)), { code: 'ENOENT' });
  }
  // A retired case is refused by name, before anything is admitted.
  let refused = '';
  const writeError = process.stderr.write;
  process.stderr.write = ((chunk: string) => ((refused += chunk), true)) as typeof process.stderr.write;
  try {
    assert.equal(
      await liveGate([
        root,
        '--authorize-live-calls',
        'evaluate',
        '--route',
        'openai',
        '--set',
        'v2',
        '--only',
        'irv-condorcet-first-round',
      ]),
      3
    );
  } finally {
    process.stderr.write = writeError;
  }
  assert.match(refused, /Refused: Retired from the evaluation set: irv-condorcet-first-round\./);
  for (const file of ['evaluation-results.jsonl', 'session-ledger.json', 'state', 'config'])
    await assert.rejects(fs.stat(path.join(root, file)), { code: 'ENOENT' });
  // Each set's report leaves the other set's results out, and still names a target neither set has.
  const results = path.join(root, 'evaluation-results.jsonl');
  const row = (targetId: string) =>
    JSON.stringify({
      format: 'screen-evaluation-result-v2',
      targetId,
      route: 'openai',
      end: 'accepted',
      screens: [{ provider: 'openai', verdict: 'check_passed' }],
      detail: null,
    });
  await fs.writeFile(
    results,
    [
      row('sensitivity'),
      row('approval-voting-universal'),
      row('irv-condorcet-first-round'),
      row('no-such-target'),
    ].join('\n') + '\n'
  );
  const printed = async (...args: string[]) => {
    let text = '';
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => ((text += chunk), true)) as typeof process.stdout.write;
    try {
      assert.equal(await liveGate([root, '--authorize-live-calls', 'report', ...args]), 0);
    } finally {
      process.stdout.write = write;
    }
    return text;
  };
  const v2 = await printed('--set', 'v2');
  assert.match(v2, /approval-voting-universal on openai: FAIL/);
  assert.match(v2, /Results for targets the set does not have: no-such-target\.\n/);
  assert.doesNotMatch(v2, /sensitivity/);
  // A retired case is listed as retired, and its result is left out.
  assert.match(v2, /irv-condorcet-first-round: retired 2026-12-17/);
  assert.doesNotMatch(v2, /irv-condorcet-first-round on openai/);
  const v1 = await printed();
  assert.doesNotMatch(v1, /irv-condorcet-first-round|approval-voting-universal/);
  assert.match(v1, /no-such-target/);
});
