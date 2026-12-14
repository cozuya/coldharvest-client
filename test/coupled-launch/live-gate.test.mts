// The live gate's parts (server #57 R7b/R7e/R7f) rehearsed on the synthetic executables against the pinned
// go-v2.1 server: the same functions `scripts/live-gate.mts` runs live. No provider is called here.
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { taskOutputSchema, invocationPlanSchema } from '@coldharvest/contracts/go-v2';
import { longHaulDrafts } from '../../scripts/long-haul-plan.mts';
import { gateRoutes } from '../../scripts/gate-policy.mts';
import { longHaulCanary, readLongHaulObservations } from '../../scripts/long-haul-canary.mts';
import { gateInventory, runLongHaulPart, runNoveltySpike } from '../../scripts/live-gate.mts';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  closeAttempt,
  evaluateTarget,
  executionDirectories,
  gateCommand,
  gateEnvironment,
  gatePaths,
  harnessPattern,
  killHarnessChildren,
  killRetryCheck,
  latestInvocation,
  missingExecutions,
  partAdmission,
  parallelPartAdmission,
  pipelineCanary,
  prepareRouteCheckPlan,
  finishPipelineReport,
  readEvaluationSet,
  sessionExpiryCheck,
  spendSince,
  SessionLedger,
  unacknowledgedStart,
  type Gate,
} from '../../scripts/live-gate-lib.mts';
import { EXIT } from '../../src/exit-codes.ts';
import type { SetupPrompts } from '../../src/workflow/setup.ts';
import { withLaunchCoupled, type LaunchFixture } from '../helpers/launch-coupled.mts';
import { providerNatives, writeUsageReport, roleScenario } from '../helpers/launch-native.mts';

const setup: SetupPrompts = {
  notice: async () => {},
  consent: async () => true,
  mode: async () => 'subscription',
  defaultProvider: async () => 'openai',
  key: async () => null,
  acknowledgeByok: async () => true,
  solverSeed: async () => false,
};
async function gate(f: LaunchFixture, platform: NodeJS.Platform = 'linux') {
  const directory = path.join(f.scratch, 'gate');
  await fs.mkdir(directory, { recursive: true });
  const native = await providerNatives(directory);
  const value: Gate = {
    directory,
    // The synthetic executables keep their scenario under HOME; the live gate keeps the caller's HOME.
    env: gateEnvironment(directory, { PATH: process.env.PATH, HOME: directory }),
    executor: (task, root) =>
      Object.assign(native.executor(task, root), {
        // Rehearsals execute fixed local fixtures and consume no provider service.
        checkSpendUpperBound: () => 0,
      }),
    options: { httpClient: f.http, platform },
    signal: f.signal,
  };
  assert.equal((await gateCommand(value, { kind: 'login' })).code, EXIT.ok);
  assert.equal((await gateCommand(value, { kind: 'setup' }, { setup })).code, EXIT.ok);
  return { gate: value, native };
}
const dispatches = async (native: Awaited<ReturnType<typeof providerNatives>>) =>
  (await native.audits()).filter((row) => row.kind === 'dispatch').length;

test('the CH-40 spike refuses an empty disposable account before admitting a part', { timeout: 120000 }, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { gate: g, native } = await gate(f);
      await assert.rejects(runNoveltySpike(g), /Seed the public CH-40 completed attempt/);
      assert.equal(await dispatches(native), 0);
      await assert.rejects(fs.access(gatePaths(g.directory).ledger), { code: 'ENOENT' });
    },
    { noveltyCheck: true }
  );
});

test('an evaluation target runs the resolver and the screen, nothing else, and its attempt is closed', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f, 'darwin');
    const set = await readEvaluationSet();
    const [first, second, third, fourth] = set.targets;
    // The gate's client state is under the gate directory, and nowhere else.
    const paths = gatePaths(g.directory);
    assert.deepEqual([g.env.XDG_STATE_HOME, g.env.XDG_CONFIG_HOME], [paths.state, paths.config]);
    const before = new Set(await executionDirectories(paths.state));
    // The resolver is shown the fields its candidate may be assigned (the first live call found that it was
    // not: server #50 B06L). The synthetic resolver names only a key its prompt shows, so its answer is
    // accepted below because of this line of its task input.
    const prompts: string[] = [];
    const base = g.executor;
    g.executor = (task, root) => {
      const executor = base(task, root);
      if (task.profile.role !== 'target_resolution') return executor;
      const prepare = executor.prepareLaunch.bind(executor);
      return {
        ...executor,
        prepareLaunch: (request, signal) => (prompts.push(request.user), prepare(request, signal)),
      };
    };
    const passed = await evaluateTarget(g, first!, 'openai');
    // The resolver is given every active field of the selection: the fixture's own and the Mathematics discipline.
    assert.match(prompts[0] ?? '', /"fields":\[[^\]]*\{"key":"synthetic-field","label":"Synthetic field"\}/);
    assert.match(prompts[0] ?? '', /"fields":\[[^\]]*\{"key":"mathematics","label":"Mathematics"\}/);
    assert.deepEqual(passed, {
      format: 'screen-evaluation-result-v2',
      targetId: first!.id,
      route: 'openai',
      end: 'accepted',
      // The provider is read from the executions that ran, not from what was asked for.
      screens: [{ provider: 'openai', verdict: 'check_passed' }],
      detail: null,
    });
    // Two provider calls: the resolver and the screen. The solve preparation the pass created was never
    // prepared, and the attempt is closed, so the next target can start.
    assert.equal(await dispatches(native), 2);
    const closed = (await latestInvocation(g))!;
    assert.equal(await closeAttempt(g, closed.invocationId, 'again'), 'already_ended');
    // The guarded task has a journaled intent and nothing else: no dispatch, no directory, no provider call.
    assert.deepEqual(
      closed.executions.map((execution) => [execution.state, execution.dispatch === null]),
      [
        ['returned', false],
        ['returned', false],
        ['intent', true],
      ]
    );
    // The next target starts: the attempt before it is closed.
    const next = await evaluateTarget(g, second!, 'openai');
    assert.deepEqual(
      [next.targetId, next.end, next.screens],
      [second!.id, 'accepted', [{ provider: 'openai', verdict: 'check_passed' }]]
    );
    assert.equal(await dispatches(native), 4);
    // The part's spend is every execution directory it created. The synthetic executables report no usage
    // per response, so it is not measured; with a report in each directory it is.
    const made = (await executionDirectories(paths.state)).filter((directory) => !before.has(directory));
    assert.equal(made.length, 4);
    assert.equal((await spendSince(paths.state, before)).measured, false);
    for (const directory of made) await writeUsageReport(directory);
    assert.deepEqual(await spendSince(paths.state, before), { microusd: 4 * 351 + 4 * 10_000, measured: true });
    assert.deepEqual(await spendSince(paths.state, new Set(made)), { microusd: 0, measured: true });
    // Every execution the client's journal says was dispatched is on disk; one whose directory is gone is
    // named, whether or not the part's own record lists it (a re-reading of a part's spend is refused then).
    assert.deepEqual(await missingExecutions(g.env, paths.state, {}), []);
    await fs.rename(made[0]!, `${made[0]}.gone`);
    assert.deepEqual(await missingExecutions(g.env, paths.state, {}), [made[0]]);
    assert.deepEqual(
      await missingExecutions(g.env, paths.state, { made: [made[0]!, '/never/there'] }),
      [made[0]!, '/never/there'].sort()
    );
    await fs.rename(`${made[0]}.gone`, made[0]!);

    // A target whose start never reached the service started no attempt: the attempt before it is not taken
    // for it, nothing of that attempt is read or closed again, and no provider is called.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-resolutions');
    const unstarted = await evaluateTarget(g, third!, 'openai');
    f.failBefore(null);
    assert.deepEqual(
      [unstarted.targetId, unstarted.end, unstarted.screens, /no attempt was started/.test(unstarted.detail ?? '')],
      [third!.id, 'not_started', [], true],
      unstarted.detail ?? ''
    );
    assert.equal(await dispatches(native), 4);

    // Under a part's admission, an execution whose spend the ledger could not measure is the last of the
    // part: the resolver runs (nothing was spent before it), and the screen is never prepared.
    const sofar = new Set(await executionDirectories(paths.state));
    const stopped = await evaluateTarget(
      { ...g, admit: partAdmission(paths.state, sofar, 1_000_000, 100_000) },
      third!,
      'openai'
    );
    assert.deepEqual([stopped.end, stopped.screens], ['not_screened', []], stopped.detail ?? '');
    assert.match(stopped.detail ?? '', /the usage ledger could not measure an execution of this part/);
    assert.equal(await dispatches(native), 5);
    // An execution must fit before it starts: with less room than one execution's reserve, the first
    // execution is not prepared either. The attempt had started, so the target is recorded as not screened.
    const full = new Set(await executionDirectories(paths.state));
    const refused = await evaluateTarget(
      { ...g, admit: partAdmission(paths.state, full, 99_999, 100_000) },
      third!,
      'openai'
    );
    assert.equal(refused.end, 'not_screened');
    assert.match(
      refused.detail ?? '',
      /the next execution is assumed to cost up to \$0\.10, and with the \$0\.00 this part has spent that would pass what the session had left \(\$0\.10\)/
    );
    assert.equal(await dispatches(native), 5);
    // A start whose reply was lost took effect: the service is asked, its attempt is found and closed, the
    // target is recorded (not run again), and the next target starts.
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-resolutions');
    const lost = await evaluateTarget(g, third!, 'openai');
    assert.deepEqual([lost.end, lost.screens], ['not_screened', []], lost.detail ?? '');
    assert.match(lost.detail ?? '', /the reply to the start was lost; its attempt was found and closed/);
    assert.doesNotMatch(lost.detail ?? '', new RegExp(unacknowledgedStart));
    assert.equal(await dispatches(native), 5);

    // The other screen route is reached by changing the account's default provider: the client names no
    // screen provider of its own, so the resolver and the screen then run on Anthropic's screen route.
    const switched = await gateCommand(
      g,
      { kind: 'setup' },
      { setup: { ...setup, defaultProvider: async () => 'anthropic' } }
    );
    assert.equal(switched.code, EXIT.ok, switched.output);
    // The result is under the provider whose route ran the screen, whatever was asked for.
    const other = await evaluateTarget(g, fourth!, 'openai');
    assert.deepEqual(
      [other.route, other.end, other.screens],
      ['anthropic', 'accepted', [{ provider: 'anthropic', verdict: 'check_passed' }]]
    );

    // An interrupt while the screen's provider is running ends the evaluation, and the attempt is closed
    // all the same: left open, it would refuse every later start.
    const interrupt = new AbortController();
    const interrupted: Gate = {
      ...g,
      signal: AbortSignal.any([f.signal, interrupt.signal]),
      executor: (task, root) => {
        const executor = g.executor(task, root);
        if (task.profile.role !== 'novelty') return executor;
        const dispatch = executor.dispatchLaunch.bind(executor);
        executor.dispatchLaunch = async (...args) => {
          interrupt.abort(Object.assign(new Error('Interrupted.'), { name: 'AbortError' }));
          return dispatch(...args);
        };
        return executor;
      },
    };
    // The target has a result all the same (its attempt started, so it is recorded and not run again): the
    // screen that was running is in it, without an accepted output.
    const cut = await evaluateTarget(interrupted, set.targets[4]!, 'anthropic');
    assert.deepEqual(
      [cut.end, cut.screens],
      ['not_accepted', [{ provider: 'anthropic', verdict: null }]],
      cut.detail ?? ''
    );
    assert.match(cut.detail ?? '', /interrupted/);
    assert.equal(await closeAttempt(g, (await latestInvocation(g))!.invocationId, 'again'), 'already_ended');
    const after = await evaluateTarget(g, set.targets[5]!, 'anthropic');
    assert.deepEqual([after.end, after.screens.length], ['accepted', 1], after.detail ?? '');
  });
});

test('the session-expiry check: the provider finishes, and login and resume deliver its output', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f);
    const [target] = (await readEvaluationSet()).targets;
    const result = await sessionExpiryCheck(
      g,
      target!,
      async () => {
        await f.collection('sessions').updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
        f.advance(1000);
      },
      // The ended command's lease lapses with the fixture's clock instead of a wait.
      { resumeTries: 2, betweenMs: 0, beforeResume: async () => f.advance(100000) }
    );
    assert.equal(result.passed, true, result.facts.join('\n'));
    // One provider call in all: the resolver, whose retained output was delivered after the login.
    assert.equal(await dispatches(native), 1);
    assert.equal(await closeAttempt(g, (await latestInvocation(g))!.invocationId, 'again'), 'already_ended');
  });
});

test('the kill-and-retry check: one retry after the first kill, and a decision offered after the second', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f);
    const [target] = (await readEvaluationSet()).targets;
    native.state.scenario = () => ({ mode: 'hang' });
    // The pattern the live command uses: it matches the supervisor too, and the harness below it is killed.
    const kill = () => killHarnessChildren(harnessPattern, f.signal);
    // Under a part's admission the check cannot run to its end: the killed execution's spend is not
    // measured, so the retry the service allocated is never prepared, and the check does not pass.
    const state = gatePaths(g.directory).state;
    const admitted = {
      ...g,
      admit: partAdmission(state, new Set(await executionDirectories(state)), 1_000_000, 100_000),
    };
    const held = await killRetryCheck(admitted, target!, kill);
    assert.equal(held.passed, false, held.facts.join('\n'));
    assert.match(held.facts.join('\n'), /the killed task was not retried exactly once/);
    assert.equal(await dispatches(native), 1);
    // Without the admission (the owner's approval on the live command line) the retry runs.
    const result = await killRetryCheck(g, target!, kill);
    assert.equal(result.passed, true, result.facts.join('\n'));
    assert.equal(await dispatches(native), 3);
  });
});

test('pipeline canary completes go and an evaluation-target run through archive completion', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f);
    const target = (await readEvaluationSet()).targets.find((target) => target.label === 'open')!;
    const paths = gatePaths(g.directory);
    const before = new Set(await executionDirectories(paths.state));
    g.reservations = parallelPartAdmission(paths.state, before, 10_000_000, 1_000_000);
    let evaluationWorkflow: string | null = null,
      incompleteTask: string | null = null;
    const scenarios = new Map<string, Record<string, unknown>>();
    native.state.scenario = (task) => {
      if (scenarios.has(task.id)) return scenarios.get(task.id)!;
      let scenario = roleScenario(task);
      if (task.profile.role === 'target_resolution') evaluationWorkflow ??= task.workflowId;
      if (task.profile.role === 'novelty' && task.workflowId === evaluationWorkflow && incompleteTask === null) {
        incompleteTask = task.id;
        const original = scenario.research as { retrieval: Record<string, unknown> };
        const research = taskOutputSchema.parse({
          ...original,
          verdict: 'check_incomplete',
          explanation: 'Synthetic first screen is incomplete.',
          retrieval: { ...original.retrieval, unresolvedLeads: ['Synthetic named unresolved lead.'] },
        });
        scenario = { ...scenario, research, submissions: [research] };
      }
      if (task.profile.role === 'solve' && task.profile.model.provider === 'anthropic')
        scenario = { ...scenario, delayAfterDispatchMs: 2000 };
      scenarios.set(task.id, scenario);
      return scenario;
    };
    const base = g.executor;
    let active = 0,
      peak = 0;
    g.executor = (task, root) => {
      const inner = base(task, root);
      return {
        ...inner,
        async dispatchLaunch(...args) {
          peak = Math.max(peak, ++active);
          try {
            const result = await inner.dispatchLaunch(...args);
            await writeUsageReport(args[0].directory);
            return result;
          } finally {
            active--;
          }
        },
      };
    };
    const raw = await pipelineCanary(g, target);
    const report = finishPipelineReport(raw, await spendSince(paths.state, before), 10_000_000);
    assert.equal(report.passed, true, JSON.stringify(report));
    await assert.rejects(fs.access(path.join(g.env.HOME!, '.coldharvest')), { code: 'ENOENT' });
    const indexed = (await fs.readFile(path.join(paths.indexHome, '.coldharvest'), 'utf8')).trimEnd().split('\n');
    assert.equal(indexed.length, 2);
    assert.deepEqual(
      report.evaluation!.screens.map((screen) => screen.verdict),
      ['check_incomplete', 'check_passed']
    );
    assert(peak >= 2, 'real provider lanes overlapped under the live reservation guard');
    assert.equal((await spendSince(paths.state, before)).measured, true);
    assert.equal(report.failedAt, null);
    assert.equal(report.go.status, 'completed');
    assert.equal(report.go.archive, 'complete');
    assert.equal(report.run!.status, 'completed');
    assert.equal(report.run!.archive, 'complete');
    assert.notEqual(report.go.invocationId, report.run!.invocationId);
    assert.equal(report.evaluation!.end, 'accepted');
    assert.equal(
      (await f.collection('workflows').findOne({ invocationId: report.run!.invocationId })).archive,
      'complete'
    );
    assert.equal(await dispatches(native), 16);
  });
});

test('pipeline refusal to admit the first execution is never reported as a pass', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f);
    const target = (await readEvaluationSet()).targets.find((target) => target.label === 'open')!;
    const report = await pipelineCanary({ ...g, admit: async () => 'synthetic session cap' }, target);
    assert.equal(report.passed, false);
    assert.equal(report.failedAt, 'go');
    assert.equal(report.run, null);
    assert.match(report.go.stopped!, /synthetic session cap/);
    assert.equal(await dispatches(native), 0);
  });
});

test('pipeline retains the paid command identity and diagnostic when the service becomes unavailable', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f);
    const base = g.executor;
    g.executor = (task, root) => {
      const inner = base(task, root);
      return {
        ...inner,
        async dispatchLaunch(...args) {
          const result = await inner.dispatchLaunch(...args);
          f.failBefore(() => true);
          return result;
        },
      };
    };
    const target = (await readEvaluationSet()).targets.find((target) => target.label === 'open')!;
    const report = await pipelineCanary(g, target);
    assert.equal(report.passed, false);
    assert.equal(report.failedAt, 'go');
    assert(report.go.invocationId);
    assert(report.go.error);
    assert(report.go.output.length > 0);
    assert.equal(report.go.status, null);
    assert.equal(await dispatches(native), 1);
  });
});
for (const unavailable of [false, true])
  test(`pipeline reports a lost start as ${unavailable ? 'unknown' : 'applied and closed'}`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const { gate: g, native } = await gate(f);
      f.loseNext((exchange) => {
        if (exchange.method !== 'POST' || exchange.path !== '/v2/target-requests') return false;
        if (unavailable) f.failBefore(() => true);
        return true;
      });
      const target = (await readEvaluationSet()).targets.find((target) => target.label === 'open')!;
      const report = await pipelineCanary(g, target);
      assert.equal(report.passed, false);
      assert.equal(report.go.startReconciliation, unavailable ? 'unknown' : 'applied');
      assert(report.go.invocationId);
      if (unavailable) assert.equal(report.go.error, unacknowledgedStart);
      else {
        assert.equal(
          (await f.collection('workflows').findOne({ invocationId: report.go.invocationId })).status,
          'closed'
        );
        assert(f.exchanges.some((exchange) => exchange.body?.reason === 'pipeline_go_start_reply_lost'));
      }
      assert.equal(await dispatches(native), 0);
    });
  });

test('pipeline releases a successful preparation abandoned by input upload failure', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f);
    const paths = gatePaths(g.directory);
    const reservations = parallelPartAdmission(paths.state, new Set(), 2_000_351, 1_000_000);
    g.reservations = reservations;
    const base = g.executor;
    g.executor = (task, root) => {
      const inner = base(task, root);
      return {
        ...inner,
        async prepareLaunch(...args) {
          const prepared = await inner.prepareLaunch(...args);
          f.failBefore(() => true);
          return prepared;
        },
      };
    };
    const target = (await readEvaluationSet()).targets.find((target) => target.label === 'open')!;
    const report = await pipelineCanary(g, target);
    assert.equal(report.passed, false);
    assert.equal(await dispatches(native), 0);
    assert.equal(await reservations.acquire(path.join(paths.state, 'future-b'), 0), null);
    assert.equal(
      await reservations.acquire(path.join(paths.state, 'future-c'), 0),
      null,
      'abandoned preparation returned its slot'
    );
  });
});

test('pipeline dispatch refusal still lets the adapter leave a zero-call receipt', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f);
    let calls = 0;
    g.reservations = {
      acquire: async () => (++calls === 1 ? null : 'synthetic finished unknown spend'),
      release: async () => {},
    };
    const target = (await readEvaluationSet()).targets.find((target) => target.label === 'open')!;
    const report = await pipelineCanary(g, target);
    assert.equal(report.passed, false);
    assert.match(report.go.stopped!, /synthetic finished unknown spend/);
    assert.equal(await dispatches(native), 0);
    const directories = await executionDirectories(gatePaths(g.directory).state);
    assert.equal(directories.length, 1);
    assert((await fs.stat(path.join(directories[0]!, 'outcome.json'))).isFile());
  });
});

test('short synthetic long-haul workflow archives actual evidence but cannot qualify as a live long haul', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { gate: g, native } = await gate(f);
      assert.equal(
        (
          await gateCommand(
            g,
            { kind: 'setup' },
            { setup: { ...setup, mode: async (p) => (p === 'anthropic' ? 'subscription' : 'disabled') } }
          )
        ).code,
        0
      );
      const target = (await readEvaluationSet()).targets.find((value) => value.label === 'open')!;
      const report = await longHaulCanary(g, target, 'anthropic', (invocationId, wallMs) =>
        readLongHaulObservations(f.collection, invocationId, wallMs)
      );
      assert.equal(report.passed, false, JSON.stringify(report));
      assert.equal(report.failedAt, 'evidence');
      assert.equal(report.error, null);
      assert.equal(report.run!.archive, 'complete');
      assert.equal(report.observations.length, 1);
      const observation = report.observations[0]!;
      assert.equal(observation.verdict.checks.route, true);
      assert.equal(observation.verdict.checks.complete, true);
      assert.equal(observation.verdict.checks.duration, false);
      assert(observation.verdict.evidence.capturedFiles > 0);
      assert(report.wallMs < 45 * 60_000);
      assert.equal(await dispatches(native), 6);
      await assert.rejects(readLongHaulObservations(f.collection, '00000000-0000-4000-8000-000000000000', 0));
    },
    {
      wallClock: true,
      policyDrafts: (server) =>
        longHaulDrafts(
          server.stageLaunchPolicyDrafts(
            gateRoutes('cheap').map((model) => ({
              model: { ...model, capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'] },
              thinking: 'provider_default',
              computation: server.defaultLaunchComputation(),
            })),
            'synthetic-long-haul'
          )
        ),
    }
  );
});

test('the ledger-backed long-haul part writes a private measured report without claiming synthetic duration', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { gate: g, native } = await gate(f);
      const base = g.executor;
      g.executor = (task, root) => {
        const inner = base(task, root);
        return {
          ...inner,
          async dispatchLaunch(...args) {
            const result = await inner.dispatchLaunch(...args);
            await writeUsageReport(args[0].directory);
            return result;
          },
        };
      };
      const target = (await readEvaluationSet()).targets.find((value) => value.label === 'open')!;
      const code = await runLongHaulPart(g, target, 'anthropic', (id, wall) =>
        readLongHaulObservations(f.collection, id, wall)
      );
      assert.equal(code, 1);
      const reports = (await fs.readdir(g.directory)).filter((file) => /^long-haul-[a-f0-9-]+\.json$/.test(file));
      assert.equal(reports.length, 1);
      const file = path.join(g.directory, reports[0]!);
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
      const report = JSON.parse(await fs.readFile(file, 'utf8'));
      assert.equal(report.passed, false);
      assert.equal(report.failedAt, 'evidence');
      assert.equal(report.observations[0].verdict.checks.route, true);
      assert.equal(report.observations[0].verdict.checks.duration, false);
      assert.equal(report.spend.measured, true);
      assert.equal(
        await new SessionLedger(gatePaths(g.directory).ledger).remaining(),
        10_000_000 - report.spend.microusd
      );
      assert.equal(await dispatches(native), 6);
    },
    {
      wallClock: true,
      policyDrafts: (server) =>
        longHaulDrafts(
          server.stageLaunchPolicyDrafts(
            gateRoutes('long-haul').map((model) => ({
              model: { ...model, capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'] },
              thinking: 'provider_default',
              computation: server.defaultLaunchComputation(),
            })),
            'synthetic-long-haul-ledger'
          )
        ),
    }
  );
});

test('route-check preparation replaces a partial cached plan without running a provider and refuses a rejected fresh start', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { gate: g, native } = await gate(f, 'darwin');
    assert.equal(
      (
        await gateCommand(
          g,
          { kind: 'setup' },
          { setup: { ...setup, mode: async (provider) => (provider === 'anthropic' ? 'subscription' : 'disabled') } }
        )
      ).code,
      EXIT.ok
    );
    const partial = await prepareRouteCheckPlan(g);
    assert.equal((await f.collection('workflows').findOne({ invocationId: partial })).status, 'closed');
    assert.equal((await gateCommand(g, { kind: 'setup' }, { setup })).code, EXIT.ok);
    const fresh = await prepareRouteCheckPlan(g);
    assert.notEqual(fresh, partial);
    const entry = await latestInvocation(g);
    assert.equal(entry!.invocationId, fresh);
    const workflow = await f.collection('workflows').findOne({ invocationId: fresh });
    assert.equal(workflow.status, 'closed');
    const { readLaunchJson } = await import(
      pathToFileURL(path.join(f.server.root, 'packages/db/src/launch/content.ts')).href
    );
    const plan = await readLaunchJson(f.store, invocationPlanSchema, workflow.plan);
    assert.deepEqual([...new Set(plan.roleProfiles.map((p: any) => p.model.provider))].sort(), ['anthropic', 'openai']);
    assert.equal(await dispatches(native), 0);
    assert.deepEqual(await executionDirectories(gatePaths(g.directory).state), []);
    // A lost acknowledgement is reconciled and closed, so retrying creates a new plan.
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path === '/v2/target-requests');
    await assert.rejects(prepareRouteCheckPlan(g), /reply was lost \(applied\)/);
    assert.equal(
      (await f.collection('workflows').findOne({ invocationId: (await latestInvocation(g))!.invocationId })).status,
      'closed'
    );
    const recovered = await prepareRouteCheckPlan(g);
    assert.notEqual(recovered, fresh);
    const interrupt = new AbortController();
    const interrupted: Gate = {
      ...g,
      signal: AbortSignal.any([g.signal, interrupt.signal]),
      options: {
        ...g.options,
        httpClient: {
          async request(url, message, signal) {
            const reply = await f.http.request(url, message, signal);
            if (message.method === 'POST' && url.pathname === '/v2/target-requests')
              interrupt.abort(Object.assign(new Error('Interrupted.'), { name: 'AbortError' }));
            return reply;
          },
        },
      },
    };
    await assert.rejects(prepareRouteCheckPlan(interrupted), /planning stopped unexpectedly/);
    assert.equal(
      (await f.collection('workflows').findOne({ invocationId: (await latestInvocation(g))!.invocationId })).status,
      'closed'
    );
    const afterInterrupt = await prepareRouteCheckPlan(g);
    // A refused current start must not fall back to the previously acknowledged plan.
    await f.collection('work_types').updateMany({}, { $set: { status: 'retired' } });
    await assert.rejects(prepareRouteCheckPlan(g), /fresh route-check plan could not be prepared/);
    assert.equal((await latestInvocation(g))!.invocationId, afterInterrupt);
    assert.equal(await dispatches(native), 0);
  });
});

test('the live gate seeds its inventory with the evaluation set’s open problems, which a GO ranks (#157)', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const set = await readEvaluationSet();
      const parts = gateInventory(f.server, set, new Date());
      assert.equal(parts.length, set.targets.filter((target) => target.label === 'open').length);
      // Each part says only what the evaluation set records: its open problem and the public list citing it.
      for (const part of parts as any[]) {
        const target = set.targets.find((value) => `live-gate:${value.id}` === part.content.itemId)!;
        assert.deepEqual(
          [part.content.statement.text, part.content.sources[0].url, part.content.priorWork.state],
          [target.text, set.openLists[target.open!.list]!.url, 'not_searched']
        );
        assert.doesNotMatch(JSON.stringify(part.content), /synthetic|example\.org/i);
        // Its edition is the evaluation set itself, with no invented commit.
        assert.deepEqual(
          [part.content.edition.snapshotId, part.content.edition.commit, part.content.edition.locator],
          [`${set.format}@${set.verifiedOn}`, null, target.id]
        );
        // The computer-science list's problems are in that discipline, the rest in mathematics.
        assert.deepEqual(part.content.fields.keys, [
          target.open!.list === 'wp-cs' ? 'computer-science' : 'mathematics',
        ]);
      }
      assert.ok(parts.some((part: any) => part.content.fields.keys[0] === 'computer-science'));
      // The gate's database has that discipline (scripts/live-gate.mts `gateFields`); so does this one once migration
      // 0049 has registered the disciplines, and a database without it gets it here.
      await f.server.launchTransaction(f.store, async (tx: unknown) => {
        const fixtures = f.server.launchFixtures();
        if (await f.server.launchCollection(f.store, 'fields').findOne({ key: 'computer-science' }, { session: tx }))
          return;
        await f.server.insertLaunch(
          f.store,
          'fields',
          {
            ...fixtures.fields,
            _id: randomUUID(),
            key: 'computer-science',
            label: 'Computer science',
            aliases: [],
            lookupKeys: ['computer science', 'computer-science'],
          },
          tx
        );
      });
      // The server's own validator accepts every part, and a GO ranks them: its scout is given the whole menu.
      await f.collection('inventory').insertMany(parts);
      const started = await f.start('go');
      assert.equal(started.workflow.status, 'active');
      const [scout] = started.workflow.tasks;
      assert.equal(scout?.role, 'scout');
      const instructions = (await f.collection('task_operations').findOne({ _id: scout!.id })).instructions;
      const chunks = await f
        .collection('artifact_contents')
        .find({ artifactId: instructions.id })
        .sort({ chunkIndex: 1 })
        .toArray();
      const pinned = JSON.parse(
        Buffer.concat(
          chunks.map((chunk: any) =>
            Buffer.isBuffer(chunk.content) ? chunk.content : Buffer.from(chunk.content.buffer as Uint8Array)
          )
        ).toString('utf8')
      );
      assert.equal(pinned.context.targetSource.mode, 'inventory');
      assert.doesNotMatch(JSON.stringify(pinned.context.targetSource), /synthetic|example\.org/i);
      assert.deepEqual(
        pinned.context.targetSource.menu.entries.map((entry: { partId: string }) => entry.partId).sort(),
        parts.map((part: any) => part._id).sort()
      );
    },
    { inventory: 0 }
  );
});
