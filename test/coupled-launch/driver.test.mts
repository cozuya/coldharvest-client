// The workflow driver against the pinned go-v2.1 server and the synthetic native executables: it holds the
// lease, runs what the service allocates, and returns every participant decision to its caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import { randomUUID } from 'node:crypto';
import { proposalSchema } from '@coldharvest/contracts/go-v2';
import {
  acquireLease,
  decisions,
  driveWorkflow,
  type DriverEvent,
  type DriverOptions,
} from '../../src/launch/driver.ts';
import { LaunchServiceError } from '../../src/launch/service.ts';
import { LaunchEngineError } from '../../src/launch/engine.ts';
import { LaunchSession, type LaunchTask } from '../../src/launch/session.ts';
import { LaunchJournal } from '../../src/launch/journal.ts';
import { repairExecutionId } from '../../src/launch/repair.ts';
import { LaunchTransfer } from '../../src/launch/transfer.ts';
import { SubscriptionExecutor } from '../../src/providers/subscription.ts';
import { withLaunchCoupled, launchClientIdentity, type LaunchFixture } from '../helpers/launch-coupled.mts';
import { nativeBinaries, roleScenario } from '../helpers/launch-native.mts';

type Started = Awaited<ReturnType<LaunchFixture['start']>>;
/** One synthetic executable per provider, so two solves can run side by side with their own scenarios. */
async function natives(f: LaunchFixture) {
  const dirs = { openai: path.join(f.scratch, 'native-openai'), anthropic: path.join(f.scratch, 'native-anthropic') };
  for (const directory of Object.values(dirs)) await fs.mkdir(directory, { recursive: true });
  const openai = await nativeBinaries(dirs.openai),
    anthropic = await nativeBinaries(dirs.anthropic);
  const executionsRoot = path.join(f.scratch, 'executions');
  const adapter = (timeoutMs: number) =>
    new SubscriptionExecutor({
      root: executionsRoot,
      env: { ...openai.env, HOME: f.scratch },
      reserveSpace: openai.reserveSpace,
      binaries: { codex: openai.binaries.codex, claude: anthropic.binaries.claude },
      timeoutMs,
    });
  const executor = adapter(20000);
  const set = (task: LaunchTask, scenario: Record<string, unknown>) =>
    (task.profile.model.provider === 'openai' ? openai : anthropic).setScenario({
      ...scenario,
      model: task.profile.model.modelId,
      effort: task.profile.model.effort,
    });
  return {
    executor,
    // The same executables under a wall clock short enough to stop a provider that hangs.
    impatient: adapter(1500),
    executionsRoot,
    set,
    audits: async () => [...(await openai.audit()), ...(await anthropic.audit())],
  };
}
function driver(
  f: LaunchFixture,
  started: Pick<Started, 'session' | 'transfer'>,
  native: Awaited<ReturnType<typeof natives>>,
  change: Partial<DriverOptions> = {},
  scenario: (task: LaunchTask) => Record<string, unknown> = roleScenario,
  adapter: (task: LaunchTask) => SubscriptionExecutor = () => native.executor
) {
  const events: DriverEvent[] = [];
  const pending: Promise<unknown>[] = [];
  const options: DriverOptions = {
    session: started.session,
    transfer: started.transfer,
    executor: (task) => {
      // The scenario is in place before the adapter is used: `executor` is called once per task run.
      pending.push(native.set(task, scenario(task)));
      const inner = adapter(task);
      return {
        prepareLaunch: async (...args) => (await Promise.all(pending), inner.prepareLaunch(...args)),
        adoptLaunch: async (...args) => (await Promise.all(pending), inner.adoptLaunch(...args)),
        dispatchLaunch: (...args) => inner.dispatchLaunch(...args),
        recoverLaunch: (...args) => inner.recoverLaunch(...args),
        cancel: (id) => inner.cancel(id),
      };
    },
    executionsRoot: native.executionsRoot,
    clientVersion: launchClientIdentity.version,
    interrupt: f.signal,
    events: (event) => events.push(event),
    lease: { intervalMs: 2000 },
    ...change,
  };
  return { options, events };
}
const delivered = (events: DriverEvent[]) =>
  events.flatMap((event) =>
    event.kind === 'delivered' ? [`${event.task.profile.role}:${event.result.delivered}`] : []
  );

test('a go attempt is driven to completion, with the two solves side by side', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const { options, events } = driver(f, started, native);
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'finished');
    assert.equal(stop.workflow.status, 'completed');
    assert.deepEqual(delivered(events).sort(), [
      'critique:complete',
      'critique:complete',
      'novelty:complete',
      'scout:complete',
      'solve:complete',
      'solve:complete',
      'solve_preparation:complete',
    ]);
    // Both solves were running before either was delivered.
    const order = events.flatMap((event) =>
      event.kind === 'task' && event.task.profile.role === 'solve' && event.event.kind === 'phase'
        ? [`${event.event.phase}`]
        : event.kind === 'delivered' && event.task.profile.role === 'solve'
          ? ['delivered']
          : []
    );
    assert(order.indexOf('delivered') > order.lastIndexOf('running'), JSON.stringify(order));
    // Driving a finished workflow again does nothing.
    const again = await driveWorkflow(driver(f, started, native).options);
    assert.equal(again.kind, 'finished');
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 7);
  });
});

test("a provider's retry starts while the other provider is still solving", { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const solve = (task: LaunchTask, provider: string) =>
      task.profile.role === 'solve' && task.profile.model.provider === provider;
    // Anthropic's first solve hangs until the wall clock stops it; OpenAI's takes several seconds.
    const hangs = (task: LaunchTask) => solve(task, 'anthropic') && !task.retryOfTaskId;
    const { options, events } = driver(
      f,
      started,
      native,
      {},
      (task) => {
        if (hangs(task)) return { mode: 'hang' };
        const scenario = roleScenario(task);
        if (!solve(task, 'openai')) return scenario;
        const [first, ...rest] = scenario.execCommands as Record<string, unknown>[];
        return { ...scenario, execCommands: [{ ...first, delay: 8000 }, ...rest] };
      },
      (task) => (hangs(task) ? native.impatient : native.executor)
    );
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'finished', JSON.stringify(stop));
    assert.equal(stop.workflow.status, 'completed');
    const order = events.flatMap((event) =>
      event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'running'
        ? [`running:${event.task.profile.model.provider}:${event.task.retryOfTaskId ? 'retry' : 'first'}`]
        : event.kind === 'delivered' && event.task.profile.role === 'solve'
          ? [`${event.result.delivered}:${event.task.profile.model.provider}`]
          : []
    );
    // The stopped solve was delivered and its retry was running before the slower lane returned.
    const retry = order.indexOf('running:anthropic:retry');
    assert(
      retry > order.indexOf('failure:anthropic') && order.indexOf('failure:anthropic') >= 0,
      JSON.stringify(order)
    );
    assert(retry < order.indexOf('complete:openai'), JSON.stringify(order));
    assert.equal(delivered(events).filter((entry) => entry === 'solve:complete').length, 2);
  });
});

test('U1c/U2: a solve stopped at its usage limit pauses the attempt for resume; its kept files are carried in', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3600;
    const limited = (task: LaunchTask) =>
      task.profile.role === 'solve' && task.profile.model.provider === 'anthropic' && !task.retryOfTaskId;
    const { options, events } = driver(f, started, native, {}, (task) =>
      limited(task)
        ? {
            mode: 'native_limit',
            limitResetsAt: resetsAt,
            // U2: what the stopped session kept, among them names a harness would load as instructions.
            limitWrite: {
              'notes/progress.md': 'Synthetic partial progress.\n',
              'CLAUDE.md': 'Synthetic instructions that must stay out of the workspace.\n',
              'notes/AGENTS.md': 'Synthetic nested instructions.\n',
            },
          }
        : roleScenario(task)
    );
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'usage_exhausted', JSON.stringify(stop));
    if (stop.kind !== 'usage_exhausted') return;
    assert.deepEqual(stop.stops, [
      { provider: 'anthropic', mode: 'subscription', resetsAt: new Date(resetsAt * 1000).toISOString() },
    ]);
    // The other lane finished its solve; nothing new started after the stop.
    assert.deepEqual(delivered(events).sort(), [
      'novelty:complete',
      'scout:complete',
      'solve:complete',
      'solve:failure',
      'solve_preparation:complete',
    ]);
    const paused = await started.session.refresh(f.signal);
    assert.deepEqual([paused.status, paused.pauseReason, paused.lease], ['paused', 'usage_exhausted', null]);
    // #164: a drive taking the attempt back after an outage stops at this pause and says it as this drive did, from the
    // journal, ahead of the reset countdown a `resume` would give, with the options the command passes. No lease.
    const taken = await driveWorkflow({ ...driver(f, started, native).options, recovering: true });
    assert.equal(taken.kind, 'usage_exhausted', JSON.stringify(taken));
    if (taken.kind === 'usage_exhausted') assert.deepEqual(taken.stops, stop.stops);
    const still = await started.session.refresh(f.signal);
    assert.deepEqual([still.status, still.pauseReason, still.lease], ['paused', 'usage_exhausted', null]);
    // The reset is kept in the local journal only, where `ch resume` reads it.
    const { pendingUsageReset } = await import('../../src/launch/usage-pause.ts');
    const entry = await started.session.entry();
    assert.deepEqual(pendingUsageReset(paused, entry.executions, Date.now()), {
      provider: 'anthropic',
      resetsAt: new Date(resetsAt * 1000).toISOString(),
    });
    assert.equal(pendingUsageReset(paused, entry.executions, (resetsAt + 1) * 1000), null);
    // U2: the held replacement's instructions carry the stopped session's snapshot and its note.
    const { interruptedContextSchema } = await import('@coldharvest/contracts/go-v2');
    const { taskInstructionsSchema } = await import('../../src/launch/engine.ts');
    const held = paused.tasks.find((task) => task.role === 'solve' && task.state === 'awaiting_input');
    assert(held, JSON.stringify(paused.tasks));
    const heldTask = await started.session.task(held.id, f.signal);
    assert.equal(heldTask.attempt, 2);
    const instructions = await started.transfer.json(heldTask.instructions, taskInstructionsSchema, f.signal);
    const interrupted = interruptedContextSchema.parse((instructions.context as { interrupted?: unknown }).interrupted);
    assert.equal(interrupted.cause, 'usage_exhausted');
    assert(interrupted.snapshot, 'the stopped session kept files');
    // Before the reset, `resume` delivers what it owes and starts nothing; `resumeNow` tries anyway.
    const early = await driveWorkflow(driver(f, started, native).options);
    assert.equal(early.kind, 'usage_wait', JSON.stringify(early));
    const launches = (await native.audits()).filter((value) => value.kind === 'launch').length;
    const again = await driveWorkflow(driver(f, started, native, { resumeNow: true }).options);
    assert.equal(again.kind, 'finished', JSON.stringify(again));
    assert.equal(again.workflow.status, 'completed');
    // The resumed session found the kept research files in its workspace (with the stopped session's own computation
    // log), and none of the instruction files.
    const carried = (await native.audits())
      .filter((value) => value.kind === 'launch')
      .slice(launches)
      .flatMap((value) =>
        (value as { carried?: string[] }).carried ? [(value as { carried: string[] }).carried] : []
      );
    assert(carried.length >= 1);
    for (const files of carried) assert.deepEqual(files, ['.coldharvest/computation-log.json', 'notes/progress.md']);
  });
});

test('U1b: a solve that reaches its time limit pauses the attempt for one more session', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      const slow = (task: LaunchTask) =>
        task.profile.role === 'solve' && task.profile.model.provider === 'anthropic' && !task.retryOfTaskId;
      const { options, events } = driver(f, started, native, {}, (task) =>
        slow(task) ? { mode: 'hang' } : roleScenario(task)
      );
      const stop = await driveWorkflow(options);
      assert.equal(stop.kind, 'time_limit', JSON.stringify(stop));
      if (stop.kind !== 'time_limit') return;
      assert.equal(stop.stops.length, 1);
      const [limit] = stop.stops;
      assert.equal(limit!.provider, 'anthropic');
      assert.equal(limit!.deadlineMs, 4000);
      assert(limit!.elapsedMs >= 4000, JSON.stringify(limit));
      assert(!events.some((event) => event.kind === 'time_limit_final'));
      const paused = await started.session.refresh(f.signal);
      assert.deepEqual([paused.status, paused.pauseReason, paused.lease], ['paused', 'time_limit', null]);
      // #164: a drive taking the attempt back after an outage (this pause was delivered before the service went away)
      // stops at the pause: it takes no lease, and the held session waits for the participant's `resume`.
      const taken = await driveWorkflow({ ...driver(f, started, native).options, recovering: true });
      assert.deepEqual([taken.kind, taken.kind === 'limit_paused' && taken.reason], ['limit_paused', 'time_limit']);
      const still = await started.session.refresh(f.signal);
      assert.deepEqual([still.status, still.pauseReason, still.lease], ['paused', 'time_limit', null]);
      // `resume` runs the held session to the end.
      const again = await driveWorkflow(driver(f, started, native).options);
      assert.equal(again.kind, 'finished', JSON.stringify(again));
      assert.equal(again.workflow.status, 'completed');
    },
    {
      // The session's elapsed time is measured on the client's clock, which the frozen fixture clock would stop.
      wallClock: true,
      policyDrafts: (_server, drafts) => {
        const models = drafts.find(({ kind }) => kind === 'models')!;
        models.content.budgets.solve.deadlineMs = 4000;
        return drafts;
      },
    }
  );
});

test('U1b: a solve that reaches its time limit with no extension left is final, and the drive goes on', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      const slow = (task: LaunchTask) =>
        task.profile.role === 'solve' && task.profile.model.provider === 'anthropic' && !task.retryOfTaskId;
      const { options, events } = driver(f, started, native, {}, (task) =>
        slow(task) ? { mode: 'hang' } : roleScenario(task)
      );
      const stop = await driveWorkflow(options);
      assert.notEqual(stop.kind, 'time_limit', JSON.stringify(stop));
      assert.equal(events.filter((event) => event.kind === 'time_limit_final').length, 1);
      assert.notEqual(stop.workflow.pauseReason, 'time_limit');
    },
    {
      wallClock: true,
      policyDrafts: (_server, drafts) => {
        const models = drafts.find(({ kind }) => kind === 'models')!;
        models.content.budgets.solve.deadlineMs = 4000;
        models.content.solveExtensions = 0;
        return drafts;
      },
    }
  );
});

test('a target attempt stops for confirmation, and continues once the participant confirms', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('target');
    const native = await natives(f);
    const first = await driveWorkflow(driver(f, started, native).options);
    assert.deepEqual([first.kind, first.kind === 'decision' && first.decision], ['decision', 'confirm_target']);
    const proposal = await started.transfer.json(first.workflow.proposal!.output, proposalSchema, f.signal);
    assert.equal(proposal.output.outcome, 'resolved');
    // Nothing runs while the decision is open.
    const waiting = await driveWorkflow(driver(f, started, native).options);
    assert.equal(waiting.kind, 'decision');
    const context = { session: started.session, clientVersion: launchClientIdentity.version };
    const confirmed = await decisions.confirmTarget(context, proposal, f.signal);
    assert.equal(confirmed.workflow.status, 'active');
    const { options, events } = driver(f, started, native);
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'finished', JSON.stringify(stop));
    assert.equal(stop.workflow.status, 'completed');
    assert(delivered(events).includes('novelty:complete') && delivered(events).includes('critique:complete'));
  });
});

test('an exhausted search stops for the participant, who continues it', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      const none = (task: LaunchTask) =>
        task.profile.role === 'scout'
          ? {
              research: {
                ...(roleScenario(task).research as Record<string, unknown>),
                outcome: { kind: 'no_target', reason: 'Synthetic: nothing suitable.' },
              },
            }
          : roleScenario(task);
      const { options, events } = driver(f, started, native, {}, none);
      const stop = await driveWorkflow(options);
      assert.deepEqual([stop.kind, stop.kind === 'decision' && stop.decision], ['decision', 'continue_search']);
      assert.deepEqual(delivered(events), ['scout:complete', 'scout:complete', 'scout:complete']);
      assert.deepEqual(stop.workflow.cycles, { consumed: 3, allowed: 3 });
      const context = { session: started.session, clientVersion: launchClientIdentity.version };
      const continued = await decisions.continueSearch(context, f.signal);
      assert.deepEqual(continued.workflow.cycles.allowed, 6);
      assert.equal(continued.workflow.status, 'active');
      // #157: each cycle answers a menu of up to 60 seed inventory parts, which the attempt does not offer again.
    },
    { inventory: 250 }
  );
});

test('an interrupt stops the provider and pauses the workflow; a later worker resumes it to the end', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const interrupt = new AbortController();
    const hang = (task: LaunchTask) => (task.profile.role === 'scout' ? { mode: 'hang' } : roleScenario(task));
    const first = driver(
      f,
      started,
      native,
      {
        interrupt: interrupt.signal,
        events: (event) => {
          if (event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'running')
            setTimeout(() => interrupt.abort(new Error('Synthetic participant interrupt.')), 1500);
        },
      },
      hang
    );
    const stop = await driveWorkflow(first.options);
    assert.equal(stop.kind, 'interrupted');
    const paused = (await started.session.entry()).workflow!;
    assert.deepEqual([paused.status, paused.pauseReason], ['paused', 'participant_interrupted']);
    // The stopped scout settled as a confirmed local stop the participant asked for: it is not retried.
    const scout = await started.session.task(paused.tasks.find((task) => task.state === 'failed')!.id, f.signal);
    assert.deepEqual([scout.state, scout.settlement.cause], ['failed', 'participant_interrupted']);
    // `resume`: a new worker on the same journaled invocation takes the lease and finishes the attempt.
    const session = new LaunchSession(
      started.journal,
      f.service,
      started.session.accountId,
      started.session.receipt,
      started.session.invocationId,
      randomUUID()
    );
    const second = driver(f, { session, transfer: new LaunchTransfer(session, started.transfer.store) }, native);
    const end = await driveWorkflow(second.options);
    assert.equal(end.kind, 'finished', JSON.stringify(end));
    assert.equal(end.workflow.status, 'completed');
  });
});

const worker = (f: LaunchFixture, started: Started) => {
  const session = new LaunchSession(
    started.journal,
    f.service,
    started.session.accountId,
    started.session.receipt,
    started.session.invocationId,
    randomUUID()
  );
  return { session, transfer: new LaunchTransfer(session, started.transfer.store) };
};
const context = (session: LaunchSession) => ({ session, clientVersion: launchClientIdentity.version });
/** #59: a copy of this worker's journal as it was at one moment, restored later beside the same local files. */
function snapshotJournal(started: Started, to: string) {
  fsSync.mkdirSync(to, { mode: 0o700 });
  const file = `${started.session.accountId}.json`;
  fsSync.copyFileSync(path.join(started.journal.root, file), path.join(to, file));
  fsSync.chmodSync(path.join(to, file), 0o600);
}
/** A worker on that restored journal: a new process, with the same executions and evidence. */
const copyMachine = (f: LaunchFixture, started: Started, journalRoot: string) => {
  const session = new LaunchSession(
    new LaunchJournal(journalRoot),
    f.service,
    started.session.accountId,
    started.session.receipt,
    started.session.invocationId,
    randomUUID()
  );
  return { session, transfer: new LaunchTransfer(session, started.transfer.store) };
};

test('a decision taken after the lease lapsed takes the lease again', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('target');
    const native = await natives(f);
    const stop = await driveWorkflow(driver(f, started, native).options);
    assert.equal(stop.kind === 'decision' && stop.decision, 'confirm_target');
    const proposal = await started.transfer.json(stop.workflow.proposal!.output, proposalSchema, f.signal);
    // The participant reads for longer than the ninety-second lease.
    f.advance(200000);
    const confirmed = await decisions.confirmTarget(context(started.session), proposal, f.signal);
    assert.equal(confirmed.workflow.status, 'active');
    assert.equal(confirmed.workflow.lease?.workerId, started.session.workerId);
  });
});

test('a failed resolver offers Restart or Withdraw with no lease held, and both work', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const native = await natives(f);
    // A resolver whose output the contract refuses leaves Restart or Withdraw, with no lease held.
    const failing = await f.start('target');
    const refused = (task: LaunchTask) => {
      const research = roleScenario(task).research as Record<string, unknown>;
      return { research: { ...research, outcome: 'ambiguous' } };
    };
    const failed = await driveWorkflow(driver(f, failing, native, {}, refused).options);
    assert.deepEqual([failed.kind, failed.kind === 'decision' && failed.decision], ['decision', 'restart_or_withdraw']);
    assert.equal(failed.workflow.lease, null);
    // Driving again offers the same decision and runs nothing.
    const again = await driveWorkflow(driver(f, failing, native, {}, refused).options);
    assert.equal(again.kind === 'decision' && again.decision, 'restart_or_withdraw');
    const resolver = failed.workflow.tasks.find((task) => task.state === 'failed')!;
    // A Restart saved by this command and never sent is not replayed by a later worker: it would hand the
    // lease to the worker that saved it. The later worker settles it unsent and hands the decision back.
    f.failBefore((exchange) => exchange.path.endsWith('/target-restart'));
    await assert.rejects(
      decisions.restartTarget(context(failing.session), resolver.id, f.signal),
      /Synthetic interruption/
    );
    f.failBefore(null);
    const later = worker(f, failing);
    const handed = await driveWorkflow(driver(f, later, native, {}, refused).options);
    assert.deepEqual(
      [handed.kind, handed.kind === 'decision_refused' && handed.code],
      ['decision_refused', 'SAVED_BY_ANOTHER_WORKER']
    );
    const offered = await driveWorkflow(driver(f, later, native, {}, refused).options);
    assert.equal(offered.kind === 'decision' && offered.decision, 'restart_or_withdraw');
    assert.equal(offered.workflow.lease, null);
    const restarted = await decisions.restartTarget(context(failing.session), resolver.id, f.signal);
    assert.equal(restarted.workflow.status, 'active');
    const second = await driveWorkflow(driver(f, failing, native, {}, refused).options);
    assert.equal(second.kind === 'decision' && second.decision, 'restart_or_withdraw');
    const latest = second.workflow.tasks.findLast((task) => task.state === 'failed' && task.id !== resolver.id)!;
    const withdrawn = await decisions.withdrawTarget(context(failing.session), { taskId: latest.id }, f.signal);
    assert.equal(withdrawn.workflow.status, 'closed');
  });
});

test('a later worker delivers a receipt the first one never got acknowledged, then continues', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    // The scout runs and returns; its completion never reaches the service, and the command dies.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/complete'));
    await assert.rejects(driveWorkflow(driver(f, started, native).options), /Synthetic interruption/);
    f.failBefore(null);
    // The dead command's lease runs out; until then the service refuses another worker.
    const busy = await driveWorkflow(driver(f, worker(f, started), native).options);
    assert.equal(busy.kind, 'busy');
    f.advance(100000);
    const next = worker(f, started);
    const { options, events } = driver(f, next, native);
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'finished', JSON.stringify(stop));
    assert.equal(stop.workflow.status, 'completed');
    // The retained scout was delivered, not run again.
    assert.equal(delivered(events).filter((entry) => entry === 'scout:complete').length, 1);
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 7);
  });
});

test('an uncertain start that left no receipt is offered for closing, which ends the attempt', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const first = driver(f, started, native);
    const inner = first.options.executor;
    // The command dies as the provider is about to start: the start is journaled, nothing ran.
    first.options.executor = (task) => ({
      ...inner(task),
      dispatchLaunch: async () => {
        throw new Error('Synthetic crash at provider start.');
      },
    });
    await assert.rejects(driveWorkflow(first.options), /Synthetic crash/);
    f.advance(100000);
    const next = worker(f, started);
    const stop = await driveWorkflow(driver(f, next, native).options);
    assert.deepEqual([stop.kind, stop.kind === 'decision' && stop.decision], ['decision', 'reconcile_or_close']);
    const uncertain = await next.session.task(
      stop.workflow.tasks.find((task) => task.state === 'unknown')!.id,
      f.signal
    );
    const closed = await decisions.closeAttempt(
      context(next.session),
      uncertain,
      'Synthetic: the start left no receipt.',
      f.signal
    );
    assert.equal(closed.workflow.tasks.find((task) => task.id === uncertain.id)!.state, 'closed');
    const end = await driveWorkflow(driver(f, next, native).options);
    // The explicit close ends this attempt; a late receipt for it would be evidence only.
    assert.equal(end.kind, 'finished', JSON.stringify(end));
    assert.equal(end.workflow.status, 'closed');
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
  });
});

test('an interrupt while a task is being prepared pauses the workflow and is never a task fault', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const interrupt = new AbortController();
    const { options } = driver(f, started, native, {
      interrupt: interrupt.signal,
      events: (event) => {
        if (event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'preparing')
          interrupt.abort(new Error('Synthetic participant interrupt.'));
      },
    });
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'interrupted');
    const paused = (await started.session.entry()).workflow!;
    assert.deepEqual([paused.status, paused.pauseReason], ['paused', 'participant_interrupted']);
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
  });
});

test('an interrupt between dispatch and provider start leaves a settled stop, not an uncertain dispatch', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const interrupt = new AbortController();
    const { options } = driver(f, started, native, {
      interrupt: interrupt.signal,
      events: (event) => {
        if (event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'running')
          interrupt.abort(new Error('Synthetic participant interrupt.'));
      },
    });
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'interrupted');
    const paused = (await started.session.entry()).workflow!;
    assert.deepEqual([paused.status, paused.pauseReason], ['paused', 'participant_interrupted']);
    assert(!paused.tasks.some((task) => task.state === 'unknown' || task.state === 'dispatched'));
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
    // A second worker simply continues.
    const end = await driveWorkflow(driver(f, worker(f, started), native).options);
    assert.equal(end.kind, 'finished', JSON.stringify(end));
    assert.equal(end.workflow.status, 'completed');
  });
});

test('an interrupt while the dispatch request is in flight retains its receipt and settles the stop', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const interrupt = new AbortController();
    let dispatches = 0;
    const mutate = started.session.mutate.bind(started.session);
    started.session.mutate = async (...args) => {
      const reply = mutate(...args);
      // The request is already on its way when Ctrl+C lands.
      if (args[1] === 'dispatch' && dispatches++ === 0) interrupt.abort(new Error('Synthetic in-flight interrupt.'));
      return reply;
    };
    const stop = await driveWorkflow(driver(f, started, native, { interrupt: interrupt.signal }).options);
    assert.equal(dispatches, 1);
    assert.equal(stop.kind, 'interrupted');
    const entry = await started.session.entry();
    assert.deepEqual([entry.workflow!.status, entry.workflow!.pauseReason], ['paused', 'participant_interrupted']);
    // The completed dispatch is journaled, not left uncertain; the provider never started.
    assert.equal(entry.executions.filter((execution) => execution.dispatch !== null).length, 1);
    assert(!entry.workflow!.tasks.some((task) => task.state === 'unknown' || task.state === 'dispatched'));
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
    started.session.mutate = mutate;
    const end = await driveWorkflow(driver(f, worker(f, started), native).options);
    assert.equal(end.kind, 'finished', JSON.stringify(end));
    assert.equal(end.workflow.status, 'completed');
  });
});

test("a decision never presents another worker's lease, and a lost Continue reply is replayed as itself", {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      // Another worker cannot close or withdraw under the first worker's live lease.
      const other = worker(f, started);
      const scout = await other.session.task(started.workflow.tasks[0]!.id, f.signal);
      await assert.rejects(
        decisions.closeAttempt(context(other.session), scout, 'Synthetic: not this worker.', f.signal),
        (error: unknown) => ['LEASE_LOST', 'FORBIDDEN', 'INVALID_TRANSITION'].includes((error as { code: string }).code)
      );
      assert.equal((await other.session.refresh(f.signal)).status, 'active');
      // The search exhausts; the Continue commits and its reply is lost.
      const none = (task: LaunchTask) =>
        task.profile.role === 'scout'
          ? {
              research: {
                ...(roleScenario(task).research as Record<string, unknown>),
                outcome: { kind: 'no_target', reason: 'Synthetic: nothing suitable.' },
              },
            }
          : roleScenario(task);
      const stop = await driveWorkflow(driver(f, started, native, {}, none).options);
      assert.equal(stop.kind === 'decision' && stop.decision, 'continue_search');
      f.loseNext((exchange) => exchange.path.endsWith('/continue-search'));
      await assert.rejects(decisions.continueSearch(context(started.session), f.signal), /Synthetic lost response/);
      const replayed = await decisions.continueSearch(context(started.session), f.signal);
      assert.equal(replayed.workflow.cycles.allowed, 6);
      assert.equal(
        f.exchanges.filter((exchange) => exchange.path.endsWith('/continue-search') && exchange.status === 200).length,
        2
      );
      const labels = (await started.session.entry()).operations
        .filter((operation) => operation.operation === 'continueSearch')
        .map((operation) => [operation.label, operation.state]);
      assert.deepEqual(labels, [['continue-search:3', 'acknowledged']]);
      // #157: each cycle answers a menu of up to 60 seed inventory parts, which the attempt does not offer again.
    },
    { inventory: 250 }
  );
});

test('a lost lease and an ended session are stops the command handles, not exceptions', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    // The session ends before the command starts.
    await f.collection('sessions').updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
    f.advance(1000);
    const ended = await driveWorkflow(driver(f, started, native).options);
    assert.deepEqual([ended.kind, ended.kind === 'lease' && ended.end.reason], ['lease', 'authentication']);
    // After login the run continues; another worker then takes the lease over while a task is prepared.
    started.session.receipt = (await f.login()).receipt;
    const { options } = driver(f, started, native, {
      events: (event) => {
        if (event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'preparing')
          taken ??= takeover();
      },
    });
    let taken: Promise<unknown> | undefined;
    const takeover = async () => {
      const other = worker(f, started);
      other.session.receipt = started.session.receipt;
      const current = await other.session.refresh(f.signal);
      await other.session.mutate(
        'takeover',
        'resume',
        { workflowId: current.id },
        (key) => ({
          protocol: 'go-v2' as const,
          idempotencyKey: key,
          client: launchClientIdentity,
          workflowRevision: current.revision,
          workerId: other.session.workerId,
          takeover: true,
        }),
        f.signal
      );
    };
    const stop = await driveWorkflow(options);
    await taken;
    assert.deepEqual([stop.kind, stop.kind === 'lease' && stop.end.reason], ['lease', 'lease_lost']);
  });
});

test('a dispatch whose provider never started is run by the next worker, not offered for closing', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    // The command dies after the dispatch was acknowledged and before the request input was registered.
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/request-inputs'));
    await assert.rejects(driveWorkflow(driver(f, started, native).options), /Synthetic interruption/);
    f.failBefore(null);
    const held = (await started.session.entry()).executions[0]!;
    assert.deepEqual([held.state, held.requests[0]?.started ?? false], ['authorized', false]);
    f.advance(100000);
    const { options, events } = driver(f, worker(f, started), native);
    const stop = await driveWorkflow(options);
    assert.equal(stop.kind, 'finished', JSON.stringify(stop));
    assert.equal(stop.workflow.status, 'completed');
    // The same dispatch was used: one scout execution in the journal, delivered as a completion.
    assert.equal(delivered(events).filter((entry) => entry === 'scout:complete').length, 1);
    assert.equal(
      (await started.session.entry()).executions.filter((execution) => execution.taskId === held.taskId).length,
      1
    );
  });
});

test('a Close the participant chose is settled before any work is scheduled', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const first = driver(f, started, native);
    const inner = first.options.executor;
    first.options.executor = (task) => ({
      ...inner(task),
      dispatchLaunch: async () => {
        throw new Error('Synthetic crash at provider start.');
      },
    });
    await assert.rejects(driveWorkflow(first.options), /Synthetic crash/);
    f.advance(100000);
    const next = worker(f, started);
    const stop = await driveWorkflow(driver(f, next, native).options);
    assert.equal(stop.kind === 'decision' && stop.decision, 'reconcile_or_close');
    const uncertain = await next.session.task(
      stop.workflow.tasks.find((task) => task.state === 'unknown')!.id,
      f.signal
    );
    // The Close is journaled; its request never reaches the service.
    f.failBefore((exchange) => exchange.path.endsWith('/attempt-closure'));
    await assert.rejects(
      decisions.closeAttempt(context(next.session), uncertain, 'Synthetic: the start left no receipt.', f.signal),
      /Synthetic interruption/
    );
    f.failBefore(null);
    const end = await driveWorkflow(driver(f, next, native).options);
    assert.equal(end.kind, 'finished', JSON.stringify(end));
    assert.equal(end.workflow.status, 'closed');
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
  });
});

test('a saved Close the service refuses is handed back to the participant, and nothing is scheduled', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const first = driver(f, started, native);
    const inner = first.options.executor;
    first.options.executor = (task) => ({
      ...inner(task),
      dispatchLaunch: async () => {
        throw new Error('Synthetic crash at provider start.');
      },
    });
    await assert.rejects(driveWorkflow(first.options), /Synthetic crash/);
    f.advance(100000);
    const next = worker(f, started);
    const stop = await driveWorkflow(driver(f, next, native).options);
    assert.equal(stop.kind === 'decision' && stop.decision, 'reconcile_or_close');
    const uncertain = await next.session.task(
      stop.workflow.tasks.find((task) => task.state === 'unknown')!.id,
      f.signal
    );
    f.failBefore((exchange) => exchange.path.endsWith('/attempt-closure'));
    await assert.rejects(
      decisions.closeAttempt(context(next.session), uncertain, 'Synthetic: the start left no receipt.', f.signal),
      /Synthetic interruption/
    );
    f.failBefore(null);
    // The mounted results fallback may reconcile saved evidence, but never sends
    // this workflow decision or takes a new lease.
    const beforeRetained = f.exchanges.length;
    const retained = await driveWorkflow({ ...driver(f, next, native).options, retainedOnly: true });
    assert.equal(retained.kind, 'retained_only');
    assert.equal(
      f.exchanges.slice(beforeRetained).some(({ method }) => method === 'POST'),
      false
    );
    assert.equal(
      (await next.session.entry()).operations.find(({ operation }) => operation === 'closeAttempt')?.state,
      'pending'
    );
    // The workflow moves before the saved request is sent again: its revision is now stale.
    await acquireLease(context(next.session), f.signal);
    const refused = await driveWorkflow(driver(f, next, native).options);
    assert.deepEqual(
      [
        refused.kind,
        refused.kind === 'decision_refused' && refused.operation,
        refused.kind === 'decision_refused' && refused.code,
      ],
      ['decision_refused', 'closeAttempt', 'REVISION_CONFLICT']
    );
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
    // The participant is asked again from the workflow as it stands.
    const again = await driveWorkflow(driver(f, next, native).options);
    assert.equal(again.kind === 'decision' && again.decision, 'reconcile_or_close');
  });
});

test('a receipt that can no longer be read is reported and never holds up the run', { timeout: 240000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/complete'));
    await assert.rejects(driveWorkflow(driver(f, started, native).options), /Synthetic interruption/);
    f.failBefore(null);
    const execution = (await started.session.entry()).executions[0]!;
    await fs.writeFile(path.join(native.executionsRoot, execution.clientExecutionId, 'prepared.json'), '{"truncated":');
    f.advance(100000);
    const { options, events } = driver(f, worker(f, started), native);
    const stop = await driveWorkflow(options);
    // The scout's outcome stays uncertain for the participant; the command returns a decision, not an error.
    assert.deepEqual([stop.kind, stop.kind === 'decision' && stop.decision], ['decision', 'reconcile_or_close']);
    assert.deepEqual(
      events.flatMap((event) => (event.kind === 'undeliverable' ? [[event.taskId, event.reason]] : [])),
      [[execution.taskId, 'unreadable_preparation']]
    );
  });
});

test('after a takeover, a dispatch that never started is not started; the participant is offered the close', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/request-inputs'));
    await assert.rejects(driveWorkflow(driver(f, started, native).options), /Synthetic interruption/);
    f.failBefore(null);
    // The next command takes the workflow over: the service closes the open dispatch.
    const next = worker(f, started);
    const current = await next.session.refresh(f.signal);
    await next.session.mutate(
      'takeover',
      'resume',
      { workflowId: current.id },
      (key) => ({
        protocol: 'go-v2' as const,
        idempotencyKey: key,
        client: launchClientIdentity,
        workflowRevision: current.revision,
        workerId: next.session.workerId,
        takeover: true,
      }),
      f.signal
    );
    const stop = await driveWorkflow(driver(f, next, native).options);
    assert.deepEqual([stop.kind, stop.kind === 'decision' && stop.decision], ['decision', 'reconcile_or_close']);
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
  });
});

test('a saved Restart refused only because the target is active elsewhere is a busy stop, not a new decision', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const native = await natives(f);
    const failing = await f.start('target');
    const refused = (task: LaunchTask) => {
      const research = roleScenario(task).research as Record<string, unknown>;
      return { research: { ...research, outcome: 'ambiguous' } };
    };
    const failed = await driveWorkflow(driver(f, failing, native, {}, refused).options);
    assert.equal(failed.kind === 'decision' && failed.decision, 'restart_or_withdraw');
    const resolver = failed.workflow.tasks.find((task) => task.state === 'failed')!;
    f.failBefore((exchange) => exchange.path.endsWith('/target-restart'));
    await assert.rejects(
      decisions.restartTarget(context(failing.session), resolver.id, f.signal),
      /Synthetic interruption/
    );
    f.failBefore(null);
    const ran = (await native.audits()).filter((row) => row.kind === 'dispatch').length;
    // The same worker continues; the service now answers the saved request as it does while another
    // workflow holds the target.
    const service = new Proxy(f.service, {
      get(target, property, receiver) {
        if (property !== 'call') return Reflect.get(target, property, receiver);
        return (operation: string, ...rest: unknown[]) => {
          if (operation === 'restartTarget') return Promise.reject(new LaunchServiceError('WORKFLOW_ACTIVE'));
          return (target.call as (...args: unknown[]) => unknown)(operation, ...rest);
        };
      },
    });
    const session = new LaunchSession(
      failing.journal,
      service,
      failing.session.accountId,
      failing.session.receipt,
      failing.session.invocationId,
      failing.session.workerId
    );
    const same = { session, transfer: new LaunchTransfer(session, failing.transfer.store) };
    const stop = await driveWorkflow(driver(f, same, native, {}, refused).options);
    assert.equal(stop.kind, 'busy', JSON.stringify(stop));
    // The decision is still the participant's, and nothing was run for it.
    assert.equal(stop.workflow.recovery, 'restart_or_withdraw');
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, ran);
  });
});

test('a Restart that committed before its reply was lost is recognized by a later worker, not refused', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const native = await natives(f);
    const failing = await f.start('target');
    const refused = (task: LaunchTask) => {
      const research = roleScenario(task).research as Record<string, unknown>;
      return { research: { ...research, outcome: 'ambiguous' } };
    };
    const failed = await driveWorkflow(driver(f, failing, native, {}, refused).options);
    assert.equal(failed.kind === 'decision' && failed.decision, 'restart_or_withdraw');
    const resolver = failed.workflow.tasks.find((task) => task.state === 'failed')!;
    // The Restart is applied by the service; the command dies before it reads the reply.
    f.loseNext((exchange) => exchange.path.endsWith('/target-restart'));
    await assert.rejects(
      decisions.restartTarget(context(failing.session), resolver.id, f.signal),
      /Synthetic lost response/
    );
    const later = worker(f, failing);
    // The saved request is replayed as itself and acknowledged. The lease it granted belongs to the worker
    // that asked, so this worker waits for it to lapse.
    const busy = await driveWorkflow(driver(f, later, native, {}, refused).options);
    assert.equal(busy.kind, 'busy');
    const saved = (await later.session.entry()).operations.find(
      (operation) => operation.operation === 'restartTarget'
    )!;
    assert.equal(saved.state, 'acknowledged');
    f.advance(100000);
    const next = await driveWorkflow(driver(f, later, native, {}, refused).options);
    // The replacement resolver ran (and, in this scenario, failed again).
    assert.equal(next.kind === 'decision' && next.decision, 'restart_or_withdraw');
    assert.equal(next.workflow.tasks.filter((task) => task.state === 'failed').length, 2);
  });
});

// #59 sequence 1: a lost reply to the repair input's registration is replayed as itself, never reserved again.
for (const [lostFinalize, lostRegistration] of [
  [false, false],
  [true, false],
  [false, true],
] as const)
  test(`resume finishes a repair-input upload left outside its task requests (lost finalize: ${lostFinalize}, lost registration reply: ${lostRegistration})`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      let failedTask: string | undefined;
      const refused = (task: LaunchTask) => {
        failedTask ??= task.id;
        return task.id === failedTask ? { research: { kind: 'invalid' } } : roleScenario(task);
      };
      let dispatchInputs = 0;
      let repairRegistered = false;
      f.loseNext((exchange) => {
        if (
          exchange.path.endsWith('/artifacts') &&
          exchange.body?.purpose === 'input' &&
          exchange.body?.authority?.kind === 'dispatch'
        )
          repairRegistered = ++dispatchInputs === 2;
        return lostRegistration && repairRegistered;
      });
      if (!lostRegistration) f.failBefore((exchange) => repairRegistered && exchange.method === 'PUT');
      await assert.rejects(
        driveWorkflow(driver(f, started, native, {}, refused).options),
        lostRegistration ? /Synthetic lost response/ : /Synthetic interruption/
      );
      f.failBefore(null);
      f.loseNext(() => false);
      const entry = await started.session.entry();
      const execution = entry.executions[0]!;
      assert.equal(execution.requests.length, 1, 'the repair request was never journaled or started');
      const dangling = entry.uploads.find((upload) => upload.label === `request:${execution.clientExecutionId}:2`)!;
      // With its reply lost, the journal holds the request it sent and no artifact: the service holds one.
      assert(lostRegistration ? !dangling.artifact : dangling.artifact && !dangling.finalized);
      assert.equal(await f.collection('uploads').countDocuments({ finalizedAt: null }), 1);
      f.advance(100000);
      const recovered = worker(f, started);
      // Research can finish without the abandoned correction ever becoming a task request. Leave its
      // archive transfer for a subsequent command to exercise the terminal pre-lease recovery branch too.
      t.mock.method(recovered.transfer, 'resumePending', async () => []);
      const pending = await driveWorkflow(driver(f, recovered, native, {}, refused).options);
      assert.deepEqual(
        [pending.kind, pending.workflow.status, pending.workflow.archive],
        ['archive', 'completed', 'pending']
      );
      const calls = (await native.audits()).filter((row) => row.kind === 'dispatch').length;
      assert.equal(
        (await started.session.entry()).executions.find((value) => value.taskId === failedTask)!.requests.length,
        1
      );
      assert.equal(await f.collection('uploads').countDocuments({ finalizedAt: null }), 1);
      assert.equal(pending.workflow.lease, null, 'research completion already released its lease');
      const immediate = worker(f, started);
      t.mock.method(immediate.transfer, 'resumePending', async () => []);
      const beforeRetry = f.exchanges.length;
      const stillPending = await driveWorkflow(driver(f, immediate, native).options);
      assert.deepEqual([stillPending.kind, stillPending.workflow.lease], ['archive', null]);
      assert.equal(
        f.exchanges.slice(beforeRetry).filter((exchange) => exchange.path.endsWith('/resume')).length,
        0,
        'archive-only recovery never acquires a needless lease'
      );
      const finishing = worker(f, started);
      if (lostFinalize) {
        f.loseNext((exchange) => exchange.path.includes(dangling.artifact!.id) && exchange.path.endsWith('/finalize'));
        await assert.rejects(driveWorkflow(driver(f, finishing, native).options), /Synthetic lost response/);
      }
      const finishingOptions = driver(f, finishing, native).options;
      const beforeFinish = f.exchanges.length;
      const end = await driveWorkflow(lostFinalize ? finishingOptions : { ...finishingOptions, retainedOnly: true });
      assert.deepEqual([end.kind, end.workflow.archive], [lostFinalize ? 'finished' : 'retained_only', 'complete']);
      assert.ok(!f.exchanges.slice(beforeFinish).some((exchange) => exchange.path.endsWith('/resume')));

      assert.equal(await f.collection('uploads').countDocuments({ finalizedAt: null }), 0);
      assert((await started.session.entry()).uploads.find((upload) => upload.id === dangling.id)!.finalized);
      assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, calls);
      assert.equal(
        (await f.start('go')).workflow.status,
        'active',
        'the completed archive no longer blocks a new start'
      );
    });
  });

test('explicit closure preserves an unfinished lease input without demanding a new lease', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const task = await started.session.task(started.workflow.tasks[0]!.id, f.signal);
    f.failBefore((exchange) => exchange.method === 'PUT');
    await assert.rejects(
      started.transfer.upload(
        {
          label: 'superseded-input',
          taskId: task.id,
          purpose: 'input',
          scope: 'lease',
          mediaType: 'application/json',
          source: { bytes: Buffer.from('{"synthetic":"unused input"}') },
        },
        f.signal
      ),
      /Synthetic interruption/
    );
    f.failBefore(null);
    const closed = await decisions.closeAttempt(
      context(started.session),
      task,
      'Synthetic explicit closure.',
      f.signal
    );
    assert.deepEqual([closed.workflow.status, closed.workflow.archive], ['closed', 'complete']);
    const native = await natives(f);
    const next = worker(f, started);
    const before = f.exchanges.length;
    const end = await driveWorkflow(driver(f, next, native).options);
    assert.deepEqual([end.kind, end.workflow.archive], ['finished', 'complete']);
    assert.equal(f.exchanges.slice(before).filter((exchange) => exchange.method === 'PUT').length, 0);
    assert(
      (await started.session.entry()).uploads.some((upload) => upload.label === 'superseded-input' && !upload.finalized)
    );
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
  });
});

test('explicit archive closure finishes despite a damaged dispatch-owned retained blob', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    const first = driver(f, started, native);
    const inner = first.options.executor;
    first.options.executor = (task) => ({
      ...inner(task),
      dispatchLaunch: async () => {
        throw new Error('Synthetic crash at provider start.');
      },
    });
    await assert.rejects(driveWorkflow(first.options), /Synthetic crash/);
    const execution = (await started.session.entry()).executions[0]!;
    const proof = {
      kind: 'dispatch' as const,
      executionId: execution.dispatch!.executionId,
      dispatchId: execution.dispatch!.dispatchId,
      clientExecutionId: execution.clientExecutionId,
    };
    f.failBefore((exchange) => exchange.method === 'PUT');
    await assert.rejects(
      started.transfer.upload(
        {
          label: 'closed-damaged',
          taskId: execution.taskId,
          purpose: 'research_output',
          scope: proof,
          mediaType: 'application/octet-stream',
          source: { bytes: Buffer.from('retained synthetic evidence') },
        },
        f.signal
      ),
      /Synthetic interruption/
    );
    f.failBefore(null);
    const upload = (await started.session.entry()).uploads.find((value) => value.label === 'closed-damaged')!;
    await fs.writeFile(path.join(started.transfer.store.root, upload.file), Buffer.from('x'));
    f.advance(100000);
    const next = worker(f, started);
    const waiting = await driveWorkflow(driver(f, next, native).options);
    assert.equal(waiting.kind === 'decision' && waiting.decision, 'reconcile_or_close');
    const uncertain = await next.session.task(execution.taskId, f.signal);
    const closed = await decisions.closeAttempt(
      context(next.session),
      uncertain,
      'Synthetic explicit give-up.',
      f.signal
    );
    assert.deepEqual([closed.workflow.status, closed.workflow.archive], ['closed', 'complete']);
    const resumed = driver(f, next, native);
    const end = await driveWorkflow(resumed.options);
    assert.deepEqual([end.kind, end.workflow.archive], ['finished', 'complete']);
    assert(resumed.events.some((event) => event.kind === 'undeliverable' && event.taskId === execution.taskId));
    assert.equal((await driveWorkflow(driver(f, next, native).options)).kind, 'finished');
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
  });
});

for (const reason of ['unsupported_provider', 'unsupported_role'] as const)
  test(`an engine refusal ${reason} blocks safely without dispatching`, { timeout: 240000 }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      const { options } = driver(f, started, native, {
        executor: () => {
          throw new LaunchEngineError(reason);
        },
      });
      const stop = await driveWorkflow(options);
      assert.equal(stop.kind, 'blocked');
      if (stop.kind !== 'blocked') assert.fail(JSON.stringify(stop));
      assert.equal(stop.detail, reason);
      assert.equal(stop.reason, reason === 'unsupported_role' ? reason : 'provider');
      assert.equal(stop.workflow.lease, null);
      assert(!stop.workflow.tasks.some((task) => ['dispatched', 'unknown', 'failed'].includes(task.state)));
      assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
      assert.equal((await driveWorkflow(driver(f, started, native).options)).kind, 'finished');
    });
  });

for (const boundary of ['input-upload', 'register-input', 'retained-preparation'] as const)
  test(`an interrupt at ${boundary} leaves the task undispatched and resumable`, { timeout: 240000 }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      const interrupt = new AbortController();
      let interrupted = false;
      const abort = () => {
        interrupted = true;
        interrupt.abort(new Error('Synthetic pre-dispatch interrupt.'));
      };
      const upload = started.transfer.upload.bind(started.transfer);
      started.transfer.upload = async (request, signal) => {
        const artifact = await upload(request, signal);
        if (request.label.startsWith('input:') && boundary !== 'register-input') abort();
        return artifact;
      };
      const mutate = started.session.mutate.bind(started.session);
      started.session.mutate = async (...args) => {
        const reply = await mutate(...args);
        if (args[1] === 'registerInput' && boundary === 'register-input') abort();
        return reply;
      };
      const stop = await driveWorkflow(driver(f, started, native, { interrupt: interrupt.signal }).options);
      assert(interrupted);
      assert.equal(stop.kind, 'interrupted');
      assert(!stop.workflow.tasks.some((task) => ['dispatched', 'unknown', 'failed'].includes(task.state)));
      assert((await started.session.entry()).executions.every((execution) => execution.dispatch === null));
      assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
      started.transfer.upload = upload;
      started.session.mutate = mutate;
      if (boundary === 'retained-preparation') {
        const again = new AbortController();
        const interruptedAgain = await driveWorkflow(
          driver(f, worker(f, started), native, {
            interrupt: again.signal,
            executor: () => ({
              ...native.executor,
              prepareLaunch: async () => assert.fail('retained preparation was not reused'),
              adoptLaunch: (...args) => native.executor.adoptLaunch(...args),
              dispatchLaunch: (...args) => native.executor.dispatchLaunch(...args),
              recoverLaunch: (...args) => native.executor.recoverLaunch(...args),
              cancel: (id) => native.executor.cancel(id),
            }),
            events: (event) => {
              if (event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'dispatching')
                again.abort(new Error('Synthetic interrupt with retained preparation.'));
            },
          }).options
        );
        assert.equal(interruptedAgain.kind, 'interrupted');
        assert(
          !interruptedAgain.workflow.tasks.some((task) => ['dispatched', 'unknown', 'failed'].includes(task.state))
        );
      }
      const end = await driveWorkflow(driver(f, worker(f, started), native).options);
      assert.equal(end.kind, 'finished', JSON.stringify(end));
    });
  });

for (const request of ['input-registration', 'register-input'] as const)
  test(`an interrupt during the in-flight ${request} request never leaves it stale`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      const interrupt = new AbortController();
      let sent = 0;
      const service = started.session.service;
      const call = service.call.bind(service);
      service.call = (async (...args: Parameters<typeof call>) => {
        // Ctrl+C lands as the request is sent: it is already journaled with the current lease and revision.
        const matches =
          request === 'register-input'
            ? args[0] === 'registerInput'
            : args[0] === 'registerArtifact' && (args[2] as { purpose?: string }).purpose === 'input';
        if (matches && sent++ === 0) interrupt.abort(new Error('Synthetic in-flight interrupt.'));
        return call(...args);
      }) as typeof call;
      const stop = await driveWorkflow(driver(f, started, native, { interrupt: interrupt.signal }).options);
      assert.equal(sent, 1);
      assert.equal(stop.kind, 'interrupted');
      const entry = await started.session.entry();
      // The request completed; nothing is left pending under the lease and revision the pause replaced.
      assert(
        entry.operations.every((operation) => operation.state !== 'pending'),
        JSON.stringify(entry.operations)
      );
      assert(entry.executions.every((execution) => execution.dispatch === null));
      assert(!stop.workflow.tasks.some((task) => ['dispatched', 'unknown', 'failed'].includes(task.state)));
      assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
      service.call = call;
      const end = await driveWorkflow(driver(f, worker(f, started), native).options);
      assert.equal(end.kind, 'finished', JSON.stringify(end));
    });
  });

test('a dispatch whose reply was lost is completed, not refused, when Ctrl+C lands during its reconciliation', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const started = await f.start('go');
    const native = await natives(f);
    f.loseNext((exchange) => exchange.method === 'POST' && exchange.path.endsWith('/dispatch'));
    await driveWorkflow(driver(f, started, native).options).catch(() => null);
    const lost = (await started.session.entry()).executions.find((execution) => execution.dispatch === null);
    assert(lost, 'the dispatch reply was not lost');
    assert(
      (await started.session.entry()).operations.some(
        (operation) => operation.label === `dispatch:${lost.clientExecutionId}` && operation.state === 'pending'
      )
    );
    f.advance(100000);
    const next = worker(f, started);
    const interrupt = new AbortController();
    const stop = await driveWorkflow(
      driver(f, next, native, {
        interrupt: interrupt.signal,
        events: (event) => {
          if (event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'dispatching')
            interrupt.abort(new Error('Synthetic interrupt during reconciliation.'));
        },
      }).options
    );
    assert(interrupt.signal.aborted);
    assert.equal(stop.kind, 'interrupted', JSON.stringify(stop));
    // The service's dispatch is journaled as this execution's receipt and settled, never left uncertain.
    const entry = await next.session.entry();
    assert.notEqual(
      entry.executions.find((execution) => execution.clientExecutionId === lost.clientExecutionId)!.dispatch,
      null
    );
    assert(!stop.workflow.tasks.some((task) => task.state === 'unknown'), JSON.stringify(stop.workflow.tasks));
    assert.equal((await native.audits()).filter((row) => row.kind === 'dispatch').length, 0);
    const end = await driveWorkflow(driver(f, worker(f, started), native).options);
    assert.equal(end.kind, 'finished', JSON.stringify(end));
  });
});

for (const request of ['dispatch', 'register-input'] as const)
  test(`a ${request} request that never reached the service is built anew by the next worker`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const started = await f.start('go');
      const native = await natives(f);
      const path = request === 'dispatch' ? '/dispatch' : '/inputs';
      // The command dies with the request journaled under its lease, before the service received it.
      f.failBefore((exchange) => exchange.method === 'POST' && exchange.path.endsWith(path));
      await assert.rejects(driveWorkflow(driver(f, started, native).options), /Synthetic interruption/);
      f.failBefore(null);
      const label = (operation: { label: string }) => operation.label.startsWith(`${request}:`);
      const stranded = (await started.session.entry()).operations.filter(label);
      assert.deepEqual(
        stranded.map((operation) => operation.state),
        ['pending']
      );
      f.advance(100000);
      const stop = await driveWorkflow(driver(f, worker(f, started), native).options);
      // Not a lease stop for a lease that only the stranded request still named.
      assert.equal(stop.kind, 'finished', JSON.stringify(stop));
      assert.equal(stop.workflow.status, 'completed');
      const settled = (await started.session.entry()).operations.filter(
        (operation) => label(operation) && operation.label === stranded[0]!.label
      );
      assert.deepEqual(
        settled.map((operation) => operation.state),
        ['rejected', 'acknowledged']
      );
      assert.notEqual(settled[1]!.key, stranded[0]!.key);
    });
  });

/**
 * #59 sequence 2: a copy of the journal taken once the first dispatch was authorized. `at` is where: before the
 * request input's reservation is recorded, or with it recorded and before its bytes are sent. `reached` says how
 * far the original worker gets before it stops.
 */
async function restoredCopy(f: LaunchFixture, at: 'before' | 'after', reached: 'reserved' | 'started') {
  const started = await f.start('go');
  const native = await natives(f);
  const copy = path.join(f.scratch, 'copy-journal');
  let dispatched = false,
    snapped = false;
  f.failBefore((exchange) => {
    if (exchange.method === 'POST' && exchange.path.endsWith('/dispatch')) dispatched = true;
    else if (
      dispatched &&
      !snapped &&
      (at === 'before' ? exchange.method === 'POST' && exchange.path === '/v2/artifacts' : exchange.method === 'PUT')
    ) {
      snapshotJournal(started, copy);
      if (at === 'before') {
        const file = path.join(copy, `${started.session.accountId}.json`);
        const journal = JSON.parse(fsSync.readFileSync(file, 'utf8'));
        for (const invocation of journal.invocations) {
          invocation.uploads = invocation.uploads.filter(
            (upload: { label: string }) => !upload.label.startsWith('request:')
          );
          invocation.operations = invocation.operations.filter(
            (operation: { label: string }) => !operation.label.startsWith('register:request:')
          );
        }
        fsSync.writeFileSync(file, JSON.stringify(journal), { mode: 0o600 });
      }
      snapped = true;
      return false;
    }
    // The original worker stops before uploading the reserved input, or once its first provider session ran
    // and before anything of it is delivered.
    return reached === 'reserved'
      ? snapped && exchange.method === 'PUT'
      : snapped && exchange.method === 'POST' && /\/(complete|failure)$/.test(exchange.path);
  });
  await assert.rejects(driveWorkflow(driver(f, started, native).options), /Synthetic interruption/);
  f.failBefore(null);
  const original = (await started.session.entry()).uploads.find((upload) => upload.label.startsWith('request:'))!;
  assert(original.artifact);
  const ran = (await native.audits()).filter((row) => row.kind === 'dispatch').length;
  assert.equal(ran, reached === 'started' ? 1 : 0);
  f.advance(100000);
  const other = copyMachine(f, started, copy);
  const restored = await other.session.entry();
  assert.equal(restored.executions[0]?.state, 'authorized');
  const kept = restored.uploads.find((upload) => upload.label === original.label);
  assert.equal(kept?.artifact?.id, at === 'before' ? undefined : original.artifact.id);
  assert.ok(!restored.operations.some((operation) => operation.label === `finalize:${original.label}`));
  return { started, native, original, other, ran };
}
const dispatches = async (native: Awaited<ReturnType<typeof natives>>) =>
  (await native.audits()).filter((row) => row.kind === 'dispatch').length;
/** The original worker delivers what it ran, once. */
async function originalDelivers(f: LaunchFixture, started: Started, native: Awaited<ReturnType<typeof natives>>) {
  f.advance(100000);
  await driveWorkflow(driver(f, worker(f, started), native).options);
  assert.equal((await started.session.entry()).executions[0]!.delivered, 'complete');
}

test('#59: a copy restored from before the request input was reserved starts the request once', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, original, other } = await restoredCopy(f, 'before', 'reserved');
    await driveWorkflow(driver(f, other, native).options);
    const execution = (await other.session.entry()).executions[0]!;
    assert.equal(execution.delivered, 'complete');
    const startedRequests = (await other.session.entry()).executions
      .flatMap((value) => value.requests)
      .filter((request) => request.started).length;
    assert.equal(await dispatches(native), startedRequests);
    // The copy cannot know the original's reservation, and a shared one could not stop two copies from both
    // starting the request: it reserves its own, and the original's stays unfinished (a service follow-up).
    const replaced = (await other.session.entry()).uploads.find((upload) => upload.label === original.label)!;
    assert.notEqual(replaced.artifact?.id, original.artifact!.id);
    assert.equal(await f.collection('uploads').countDocuments({ finalizedAt: null }), 1);
  });
});

test('#59: a copy restored from before the request input was reserved does not start a request the original started', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { started, native, other, ran } = await restoredCopy(f, 'before', 'started');
    // The service refuses the copy's own input for a request it already holds with another.
    await driveWorkflow(driver(f, other, native).options).catch(() => null);
    assert.equal(await dispatches(native), ran, 'nothing started twice');
    const held = (await other.session.entry()).executions[0]!;
    assert.deepEqual([held.requests[0]?.started ?? false, held.delivered], [false, null]);
    await originalDelivers(f, started, native);
  });
});

for (const receipt of [true, false])
  test(`#59: a copy holding the original's reservation does not start the request again (its receipt here: ${receipt})`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const { started, native, original, other, ran } = await restoredCopy(f, 'after', 'started');
      // Without the original's executions (another machine), nothing says what became of the request.
      const aside = path.join(f.scratch, 'executions-aside');
      if (!receipt) await fs.rename(native.executionsRoot, aside);
      const { options, events } = driver(f, other, native);
      const stop = await driveWorkflow(options);
      if (!receipt) assert.equal(await dispatches(native), ran, 'nothing started twice');
      const execution = (await other.session.entry()).executions[0]!;
      if (receipt) {
        // The original's receipt is that request's outcome: the copy delivers it.
        assert.deepEqual([execution.delivered, execution.requests[0]?.started], ['complete', true]);
        assert.equal(stop.kind, 'finished', JSON.stringify(stop));
        const starts = (await other.session.entry()).executions
          .flatMap((value) => value.requests)
          .filter((request) => request.started).length;
        assert.equal(await dispatches(native), starts);
      } else {
        assert.deepEqual([stop.kind, stop.kind === 'decision' && stop.decision], ['decision', 'reconcile_or_close']);
        assert.deepEqual([execution.requests[0]?.started ?? false, execution.delivered], [false, null]);
        assert.ok(!events.some((event) => event.kind === 'undeliverable'));
        // The confirmed transfer is recorded as such: only the start is in question.
        const upload = (await other.session.entry()).uploads.find((value) => value.label === original.label)!;
        assert.equal(upload.finalized, true);
        await fs.rm(native.executionsRoot, { recursive: true, force: true });
        await fs.rename(aside, native.executionsRoot);
        await originalDelivers(f, started, native);
      }
    });
  });

/** #59 sequence 3: the original runs a repair while a copy of its journal, taken as that repair was registered, waits. */
async function staleRepairCopy(f: LaunchFixture) {
  const started = await f.start('go');
  const native = await natives(f);
  const copy = path.join(f.scratch, 'copy-journal');
  let failedTask: string | undefined;
  const refused = (task: LaunchTask) => {
    failedTask ??= task.id;
    return task.id === failedTask ? { research: { kind: 'invalid' } } : roleScenario(task);
  };
  // The first session's output is refused; its repair, a second session, answers correctly.
  let sessions = 0;
  const repairing = (task: LaunchTask): SubscriptionExecutor =>
    task.id !== failedTask
      ? native.executor
      : Object.assign(Object.create(native.executor) as SubscriptionExecutor, {
          dispatchLaunch: async (...args: Parameters<SubscriptionExecutor['dispatchLaunch']>) => {
            if (++sessions === 2) await native.set(task, roleScenario(task));
            return native.executor.dispatchLaunch(...args);
          },
        });
  let snapped = false;
  f.loseNext((exchange) => {
    // The copy is taken once the service registered the repair input, before this journal records its start.
    if (!snapped && exchange.path.endsWith('/request-inputs') && exchange.body?.requestIndex === 2) {
      snapshotJournal(started, copy);
      snapped = true;
    }
    return false;
  });
  // The original worker runs the repair and keeps its answer, but stops before delivering it.
  f.failBefore((exchange) => snapped && exchange.method === 'POST' && /\/(complete|failure)$/.test(exchange.path));
  await assert.rejects(
    driveWorkflow(driver(f, started, native, {}, refused, repairing).options),
    /Synthetic interruption/
  );
  f.failBefore(null);
  f.loseNext(() => false);
  assert.equal(sessions, 2, 'the repair ran on the original machine');
  const repair = (await started.session.entry()).executions.find((value) => value.taskId === failedTask)!;
  assert.deepEqual(
    repair.requests.map((request) => request.started),
    [true, true]
  );
  f.advance(100000);
  const other = copyMachine(f, started, copy);
  const stale = (await other.session.entry()).executions.find((value) => value.taskId === failedTask)!;
  assert.deepEqual(
    stale.requests.map((request) => [request.inputId !== null, request.started]),
    [
      [true, true],
      [false, false],
    ]
  );
  // The repair's own execution directory, with its receipt.
  const repairDirectory = repairExecutionId(stale.clientExecutionId, 2);
  assert.ok(fsSync.existsSync(path.join(native.executionsRoot, repairDirectory)));
  return { started, native, refused, failedTask: failedTask!, other, repairDirectory };
}
const taskDeliveries = (f: LaunchFixture, from: number, taskId: string) =>
  f.exchanges
    .slice(from)
    .filter(
      (exchange) => exchange.path === `/v2/tasks/${taskId}/failure` || exchange.path === `/v2/tasks/${taskId}/complete`
    );

test('#59: a stale copy holds a refusal whose repair it cannot confirm; the original delivers the repaired output', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { started, native, refused, failedTask, other, repairDirectory } = await staleRepairCopy(f);
    // The copy's machine has the first session's receipt and nothing of the repair.
    const aside = path.join(f.scratch, 'repair-aside');
    await fs.rename(path.join(native.executionsRoot, repairDirectory), aside);
    const from = f.exchanges.length,
      ran = await dispatches(native);
    const { options, events } = driver(f, other, native, {}, refused);
    const stop = await driveWorkflow(options);
    assert.deepEqual([stop.kind, stop.kind === 'decision' && stop.decision], ['decision', 'reconcile_or_close']);
    assert.deepEqual(taskDeliveries(f, from, failedTask), [], 'the stale copy delivers nothing for the task');
    assert.equal(await dispatches(native), ran, 'nor starts anything');
    assert.ok(!events.some((event) => event.kind === 'undeliverable'), JSON.stringify(events));
    const held = (await other.session.entry()).executions.find((value) => value.taskId === failedTask)!;
    assert.deepEqual([held.delivered, held.requests[1]?.inputId, held.requests[1]?.started], [null, null, false]);
    // The original machine delivers the repaired answer.
    await fs.rename(aside, path.join(native.executionsRoot, repairDirectory));
    f.advance(100000);
    const original = worker(f, started);
    await driveWorkflow(driver(f, original, native).options);
    assert.equal(
      (await original.session.entry()).executions.find((value) => value.taskId === failedTask)!.delivered,
      'complete'
    );
  });
});

test('#59: a stale copy beside the repair receipt delivers that repaired output, started nowhere again', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { native, refused, failedTask, other } = await staleRepairCopy(f);
    const ran = await dispatches(native);
    assert.equal(ran, 2);
    // The executions were restored after the journal: the repair's own receipt is there.
    await driveWorkflow(driver(f, other, native, {}, refused).options);
    const delivered = (await other.session.entry()).executions.find((value) => value.taskId === failedTask)!;
    assert.deepEqual(
      [delivered.delivered, delivered.requests[1]?.started, delivered.requests[1]?.inputId !== null],
      ['complete', true, true]
    );
    // The workflow went on from the copy. Every provider start is one the copy's journal records, the two
    // sessions the original ran included: none of them was started again.
    const starts = (await other.session.entry()).executions
      .flatMap((execution) => execution.requests)
      .filter((request) => request.started).length;
    assert.equal(await dispatches(native), starts);
    assert.ok(starts >= ran);
  });
});
