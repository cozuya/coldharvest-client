// One command's run of a go-v2 workflow: hold the lease, run the tasks the service allocates, and stop at
// every point that belongs to the participant. The driver decides nothing on the participant's behalf: a
// target to confirm, a search to continue, a failed resolver or an uncertain dispatch is returned to the
// command, which asks and then calls the matching decision below.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeAttemptConfirmation,
  invocationPlanSchema,
  researchContractRevision,
  supportsInterruptResume,
  supportsResumablePause,
} from '@coldharvest/contracts/go-v2';
import { journaledUsageStops, pendingUsageReset } from './usage-pause.ts';
import { JournalError } from '../persistence/journal.ts';
import type { LaunchExecutor } from '../providers/types.ts';
import { ProviderError } from '../providers/types.ts';
import { withLaunchLease, type LeaseEnd, type LeaseOptions } from './lease.ts';
import { LaunchEngineError } from './engine.ts';
import { launchMutation, LaunchServiceError } from './service.ts';
import { settlingRefusals, type LaunchSession, type LaunchTask, type LaunchWorkflow } from './session.ts';
import { LaunchTaskError, runLaunchTask, type LaunchTaskEvent, type LaunchTaskResult } from './task.ts';
import type { LaunchTransfer } from './transfer.ts';

export type Decision = 'confirm_target' | 'continue_search' | 'restart_or_withdraw' | 'reconcile_or_close';
export type DriverStop =
  /** The workflow is completed or closed and nothing retained is left to deliver. */
  | { kind: 'finished'; workflow: LaunchWorkflow }
  /** Research ended, but archive bytes are still owed (possibly retained by another machine). */
  | { kind: 'archive'; workflow: LaunchWorkflow }
  | { kind: 'retained_only'; workflow: LaunchWorkflow; delivered: number }
  /** The participant decides the next step. */
  | { kind: 'decision'; decision: Decision; workflow: LaunchWorkflow }
  /**
   * The participant interrupted, and this worker's lease was given back when the service could be told.
   * Nothing here is assumed. `confirmed` says whether `workflow` is the service's own answer after the
   * interrupt (its status and lease then say what the attempt is doing: paused, waiting, finished, or
   * running under another worker). `retained` counts provider receipts this journal names and has not
   * delivered; `unresolved` counts provider calls of this journal whose outcome is not known here.
   */
  | { kind: 'interrupted'; workflow: LaunchWorkflow; confirmed: boolean; retained: number; unresolved: number }
  /**
   * A decision the participant took earlier could not be applied: its request never reached the service and
   * the workflow has moved since. Nothing was scheduled; the participant decides again from the workflow.
   */
  | { kind: 'decision_refused'; operation: string; code: string; workflow: LaunchWorkflow }
  /**
   * The service refused because the work is active elsewhere: another worker holds a live lease on this
   * workflow, or another workflow holds the target. Nothing was changed; the participant waits or takes over.
   */
  /** `refused` names a saved decision this refusal settled unapplied: the participant decides again later. */
  | { kind: 'busy'; workflow: LaunchWorkflow; refused?: string }
  /**
   * #157: the participant chose another of the ranked candidates than the next one. Nothing after the ranking was
   * dispatched; the lease was given back. The command closes this attempt and starts one on `targetNo`.
   */
  | { kind: 'switch'; targetNo: number; workflow: LaunchWorkflow }
  /** Nothing is runnable here and the service has not moved for a long time. Nothing is asked of the participant. */
  | { kind: 'waiting'; workflow: LaunchWorkflow }
  /**
   * U1c (go-v2.32): a task stopped at its provider's usage limit. Nothing new was started and the other lanes
   * finished; the service pauses the attempt with the stopped tasks' replacements held for `ch resume`. One entry per
   * provider that stopped, with when it said its usage resets (null: it did not say).
   */
  | {
      kind: 'usage_exhausted';
      stops: readonly UsageStop[];
      /** #156 E2-2: solves that reached their time limit in the same pause, each with its own session held. */
      time?: readonly TimeLimitStop[];
      workflow: LaunchWorkflow;
    }
  /**
   * U1c: `resume` reached an attempt paused at a subscription usage limit before the reset its provider stated. Owed
   * receipts were delivered; nothing was dispatched and no lease was taken. `resumeNow` tries anyway.
   */
  | { kind: 'usage_wait'; waiting: { provider: string; resetsAt: string }; workflow: LaunchWorkflow }
  /**
   * go-v2.33 (U1b): a solve reached its wall-clock limit with an extension left. Nothing new was started, the other
   * lanes finished, and the service paused the attempt (`time_limit`) with a fresh session held for `ch resume`.
   */
  | { kind: 'time_limit'; stops: readonly TimeLimitStop[]; workflow: LaunchWorkflow }
  /**
   * #164: a drive that took the attempt back after an outage found it paused at a limit that the drive it replaced
   * reached (that receipt was delivered before the service went away). Owed receipts were delivered; no lease was
   * taken. Continuing past the limit is the participant's `resume`.
   */
  | { kind: 'limit_paused'; reason: 'usage_exhausted' | 'time_limit'; workflow: LaunchWorkflow }
  /** The lease ended. Work already dispatched keeps its receipts; `resume` continues. */
  | { kind: 'lease'; end: Exclude<LeaseEnd, { reason: 'released' }>; workflow: LaunchWorkflow }
  /** A task cannot continue on this client (see the task error's reason). */
  | {
      kind: 'blocked';
      taskId: string;
      reason: LaunchTaskError['reason'] | 'provider';
      detail: string | null;
      workflow: LaunchWorkflow;
    };
/** U1c/U1b: the limits the lanes of one drive (or one reconciliation) stopped at, each with a replacement held. */
type Limits = { usage: UsageStop[]; time: TimeLimitStop[] };
/** U1b: a solve stopped at its time limit: how long its session ran, and the limit of one session. */
export interface TimeLimitStop {
  provider: string;
  elapsedMs: number;
  deadlineMs: number;
}
/** U1c: one provider's stop at its usage limit, for the participant's line. */
export interface UsageStop {
  provider: string;
  mode: 'subscription' | 'api_key';
  resetsAt: string | null;
}
export type DriverEvent =
  | { kind: 'workflow'; workflow: LaunchWorkflow }
  | { kind: 'task'; task: LaunchTask; event: LaunchTaskEvent }
  | { kind: 'delivered'; task: LaunchTask; result: LaunchTaskResult }
  /** U1b: a solve reached its time limit and the service did not hold another session for it: no extension left. */
  | { kind: 'time_limit_final'; task: LaunchTask }
  /** A receipt this journal holds cannot be read or delivered. It stays retained; nothing waits for it. */
  /** `retained`: the journal names a receipt for this dispatch. Otherwise whether one exists is not known. */
  | { kind: 'undeliverable'; taskId: string; reason: string; retained: boolean }
  /**
   * #164: this command's lease ended while it was running: the service stopped answering until the lease ran out, or
   * says the lease is no longer this command's. Providers already running carry on; their results are kept.
   */
  | { kind: 'contact'; end: 'unreachable' | 'lease_lost' | 'authentication' };
export interface DriverOptions {
  screenLookup?: import('./novelty-http.ts').LookupReader;
  session: LaunchSession;
  transfer: LaunchTransfer;
  /** The adapter for a task's provider and access mode. */
  executor: (task: LaunchTask) => LaunchExecutor;
  beforeProviderStart?: (task: LaunchTask) => void;
  executionsRoot: string;
  clientVersion: string;
  /** The participant's interrupt. It stops providers and ends the command. */
  interrupt: AbortSignal;
  events?: (event: DriverEvent) => void;
  lease?: LeaseOptions;
  retainedOnly?: true;
  /** U1c: `resume --now`: an attempt paused at a usage limit is continued before its stated reset. */
  resumeNow?: true;
  sharedReset?: { provider: string; resetsAt: string };
  /**
   * #164: this drive takes the attempt back after the command's lease lapsed. A limit that a kept result reached
   * meanwhile is the participant's to continue past: it stops here, as it would have stopped the drive it ran in.
   */
  recovering?: true;
  /** #110: the account's provider keys, kept out of telemetry. */
  credentials?: readonly string[];
  /**
   * #157: asked once a GO's search has ranked its candidates, before anything after it is dispatched: start on the next
   * candidate, another ranked candidate's catalog number, or `interrupt` (the participant cancelled the question).
   * The lease is kept while the participant decides.
   */
  nextCandidate?: (workflow: LaunchWorkflow, signal: AbortSignal) => Promise<'start' | 'interrupt' | number>;
}
/** What a participant decision needs: the session and the client identity a lease is taken under. */
export type DecisionContext = Pick<DriverOptions, 'session' | 'clientVersion'>;
/** U1b: how long `replaceUnknown` waits out an early-released lease's term (90 s), and how often it asks again. */
export const replaceUnknownWait = { totalMs: 100_000, stepMs: 5_000 };
const terminal = (workflow: LaunchWorkflow) => workflow.status === 'completed' || workflow.status === 'closed';
/**
 * #157: the candidate a GO's ranking puts next, while nothing after the ranking was dispatched yet: the candidate
 * being screened (or, with no screen, the one selected; else the first pending), and the first task after the
 * scout. Null otherwise.
 */
export function nextUp(workflow: LaunchWorkflow): { rank: number; task: LaunchWorkflow['tasks'][number] } | null {
  if (workflow.command !== 'go') return null;
  const candidates = workflow.ranked?.candidates ?? [];
  const next =
    candidates.find((candidate) => candidate.state === 'screening') ??
    candidates.find((candidate) => candidate.state === 'passed') ??
    candidates.find((candidate) => candidate.state === 'pending');
  // A task not yet dispatched is ready, or waiting for this client to register its input.
  const after = workflow.tasks.filter((task) => task.role !== 'scout');
  if (!next || !after.length || after.some((task) => task.state !== 'ready' && task.state !== 'awaiting_input'))
    return null;
  return { rank: next.rank, task: after[0]! };
}
const authCodes = ['AUTH_EXPIRED', 'AUTH_REVOKED', 'AUTH_REQUIRED'];
const settled = ['returned', 'failed', 'closed'];
const decisionOperations = [
  'closeAttempt',
  'withdrawTarget',
  'restartTarget',
  'confirmTarget',
  'reviseTarget',
  'continueSearch',
] as const;
/** The decision a workflow is waiting on. Uncertain work asks for one whatever the workflow's status. */
const decisionOf = (workflow: LaunchWorkflow): Decision | null =>
  workflow.recovery === 'reconcile_or_close'
    ? 'reconcile_or_close'
    : workflow.status === 'awaiting_confirmation'
      ? 'confirm_target'
      : workflow.status === 'awaiting_search_continue'
        ? 'continue_search'
        : workflow.recovery === 'restart_or_withdraw'
          ? 'restart_or_withdraw'
          : null;
/**
 * Whether the journal names the adapter's receipt for an execution. `task.ts` writes any state past `started`
 * only after it read that receipt (returned, interrupted, unknown, refused before execution), so those
 * states say a receipt is on this machine; what it holds (an answer, a partial run, a stop) is not claimed.
 * An execution still `started` has no known outcome here.
 */
export const holdsReceipt = (execution: { state: string }) =>
  !['intent', 'authorized', 'started'].includes(execution.state);
const holds = (session: LaunchSession, workflow: LaunchWorkflow) =>
  workflow.lease?.workerId === session.workerId && Date.parse(workflow.lease.expiresAt) > Date.now();
/**
 * Asks for this worker's lease when it holds none. The service grants it unless the workflow is finished,
 * waits on a failed resolver, or has dispatched work to reconcile first; in those cases the reply carries no
 * lease and says what is needed. The label names the revision the request was built on: a lost reply is
 * replayed, and a later acquisition is a new request.
 */
export async function acquireLease(
  context: DecisionContext,
  signal: AbortSignal,
  /**
   * U1c: asked of the very projection the request is built on; false sends nothing. The service checks that revision,
   * so a workflow that moved after it (a usage pause reached meanwhile) refuses the request rather than release work.
   */
  admit?: (workflow: LaunchWorkflow) => Promise<boolean>
): Promise<LaunchWorkflow> {
  const { session } = context;
  const workflow = await session.refresh(signal);
  if (holds(session, workflow) || (terminal(workflow) && workflow.archive === 'complete')) return workflow;
  if (admit && !(await admit(workflow))) return workflow;
  const reply = await session.mutate(
    `resume:${session.workerId}:${workflow.revision}`,
    'resume',
    { workflowId: workflow.id },
    (key) => ({
      ...launchMutation(key),
      client: {
        name: 'coldharvest' as const,
        version: context.clientVersion,
        contractRevision: researchContractRevision,
      },
      workflowRevision: workflow.revision,
      workerId: session.workerId,
      // Another worker's live lease is never taken silently; `resume` asks before a takeover.
      takeover: false,
    }),
    signal
  );
  return reply.workflow;
}
/**
 * Gives back a lease this worker holds, with an acknowledged pause. For a command that ends outside the
 * driver while it may hold one (a decision that was cancelled after it took the lease again). Returns whether
 * the journaled workflow is then the service's own answer. Its own short deadlines: the caller's signal may
 * already be aborted.
 */
export async function giveBackLease(session: LaunchSession, reason: string): Promise<boolean> {
  let known = true;
  const current = await session.refresh(AbortSignal.timeout(5000)).catch(async () => {
    known = false;
    return (await session.entry()).workflow!;
  });
  // Without the service's own answer, a lease this worker may still hold is not known to be given back.
  if (!holds(session, current)) return known;
  return session
    .control(`pause:${session.workerId}:${current.revision}`, 'pause', { reason }, AbortSignal.timeout(10000))
    .then(
      () => true,
      () => false
    );
}
/**
 * Runs the workflow until it finishes or needs the participant. At most one task is in flight per provider,
 * and providers run side by side: two solves, or one provider's critique beside the other's solve.
 */
export async function driveWorkflow(options: DriverOptions): Promise<DriverStop> {
  const { session, interrupt } = options;
  const emit = (event: DriverEvent) => options.events?.(event);
  const held = async () => (await session.entry()).workflow!;
  let delivered = 0;
  const drainPending = async (signal: AbortSignal) => {
    // An abandoned repair can leave an upload outside execution.requests. The upload journal owns those
    // bytes. Even an already-complete server archive can owe this journal a lost finalize acknowledgment.
    signal.throwIfAborted();
    const failed = await options.transfer.resumePending(signal);
    signal.throwIfAborted();
    for (const upload of failed)
      if (upload.taskId)
        emit({
          kind: 'undeliverable',
          taskId: upload.taskId,
          reason: `retained evidence ${upload.reason}`,
          retained: true,
        });
  };
  const finish = async (signal: AbortSignal): Promise<DriverStop> => {
    await drainPending(signal);
    const workflow = await session.refresh(signal);
    return { kind: workflow.archive === 'complete' ? 'finished' : 'archive', workflow };
  };
  const run = async (
    taskId: string,
    scope: AbortSignal,
    /** A reconciliation: no lease is held for this run. */
    unleased = false,
    /** U1c/U1b: told the moment the provider's stop is known to be at a limit, before it is delivered. */
    onLimit?: () => void
  ): Promise<LaunchTaskResult | DriverStop | null> => {
    const task = await session.task(taskId, scope);
    try {
      const result = await runLaunchTask(
        {
          session,
          transfer: options.transfer,
          executor: options.executor(task),
          beforeProviderStart: () => options.beforeProviderStart?.(task),
          ...(options.screenLookup && { screenLookup: options.screenLookup }),
          executionsRoot: options.executionsRoot,
          scope,
          interrupt,
          unleased,
          ...(options.retainedOnly && { retainedOnly: true }),
          ...(options.credentials && { credentials: options.credentials }),
          events: (event) => {
            // The adapter's own stop is the earliest word of a limit; the task's `limit` event confirms it.
            if (
              event.kind === 'limit' ||
              (event.kind === 'provider' &&
                event.event.kind === 'stop' &&
                (event.event.reason === 'allowance_exhausted' ||
                  (event.event.reason === 'timeout' && task.profile.role === 'solve')))
            )
              onLimit?.();
            emit({ kind: 'task', task, event });
          },
        },
        taskId
      );
      if (result) {
        delivered++;
        emit({ kind: 'delivered', task, result });
      }
      return result;
    } catch (error) {
      // The participant's interrupt is never a fault of the task: the caller pauses.
      if (interrupt.aborted) throw error;
      if (error instanceof LaunchTaskError)
        return { kind: 'blocked', taskId, reason: error.reason, detail: null, workflow: await held() };
      if (error instanceof LaunchEngineError && !scope.aborted)
        return {
          kind: 'blocked',
          taskId,
          reason: error.reason === 'unsupported_role' ? 'unsupported_role' : 'provider',
          detail: error.reason,
          workflow: await held(),
        };
      // A local adapter problem before dispatch (a missing binary, a native login, a capability).
      if (error instanceof ProviderError && !scope.aborted) {
        const detail = error.detail ?? error.kind;
        emit({ kind: 'task', task, event: { kind: 'provider-diagnostic', detail } });
        return {
          kind: 'blocked',
          taskId,
          reason: 'provider',
          detail,
          workflow: await held(),
        };
      }
      throw error;
    }
  };
  /**
   * Delivers every receipt this journal holds that the service has not acknowledged: for a task that is
   * settled or closed (a lost reply, a provider that finished late) and for one the service holds as
   * uncertain. A delivery is bound to its own dispatch, so it needs no lease, not even this worker's.
   *
   * With `start`, a dispatch of this journal whose provider never started is also run, when the service
   * holds its task as uncertain: the journal writes the start before the adapter is called, so nothing of
   * that dispatch ran, and running it now is the same dispatch, not a retry. The service grants no lease
   * while a task is uncertain, so this one run has none; its delivery does not depend on the interrupt.
   */
  const blockedReceipts = new Set<string>();
  /**
   * U1c/U1b: records an adopted stop at the provider's usage limit, or a solve whose session ran to its deadline.
   * Whether the service pauses for it (a go-v2.32/33 plan, an extension left) is read afterwards.
   */
  const limitOf = async (
    task: LaunchTask,
    value: LaunchTaskResult | DriverStop | null,
    into: Limits,
    signal: AbortSignal
  ): Promise<boolean> => {
    if (!value || 'kind' in value || value.disposition !== 'adopted') return false;
    const { model } = task.profile;
    const elapsedMs = value.observation?.elapsedMs ?? null;
    // Only a definite timeout: an uncertain teardown is held for reconciliation, not for an extension.
    const timedOut =
      value.delivered === 'failure' &&
      value.settlement?.state === 'failed' &&
      value.settlement?.cause === 'task_timeout' &&
      task.profile.role === 'solve' &&
      elapsedMs !== null &&
      elapsedMs >= task.profile.limits.deadlineMs;
    if (!value.usageStop && !timedOut) return false;
    // #156 E2-1/E2-9: a plan from before usage pauses (go-v2.32) or time extensions (go-v2.33) holds no replacement
    // for such a stop: a retry in its slot is the service's ordinary automatic retry, and no extension was ever
    // offered, so none is said to be used up. A plan that cannot be read is taken as current.
    const revision = await planRevision(value.workflow, signal);
    const pauses =
      revision === null || (value.usageStop ? supportsResumablePause(revision) : supportsInterruptResume(revision));
    if (!pauses) return false;
    // Only a stop the service held a replacement for (a go-v2.32/33 plan, an extension left) waits for `ch resume`;
    // any other settles in the service's own flow, and the other lanes are not held up for it.
    if (!(await heldFor(task, value.workflow, signal))) {
      if (timedOut) emit({ kind: 'time_limit_final', task });
      return false;
    }
    if (value.usageStop)
      into.usage.push({ provider: model.provider, mode: model.mode, resetsAt: value.usageStop.resetsAt });
    else
      into.time.push({ provider: model.provider, elapsedMs: elapsedMs!, deadlineMs: task.profile.limits.deadlineMs });
    return true;
  };
  /** The contract revision of the attempt's plan (fixed for its life), read once; null when it cannot be read. */
  let planRead: Promise<string | null> | null = null;
  const planRevision = (workflow: LaunchWorkflow, signal: AbortSignal) =>
    (planRead ??= options.transfer.json(workflow.plan, invocationPlanSchema, signal).then(
      (plan) => plan.contractRevision,
      (error) => {
        planRead = null;
        if (signal.aborted) throw error;
        return null;
      }
    ));
  /** Whether a workflow holds a replacement for a stopped task's slot: attempt 2 naming the slot's first task. */
  const heldFor = async (task: LaunchTask, workflow: LaunchWorkflow, signal: AbortSignal): Promise<boolean> => {
    const slot = task.retryOfTaskId ?? task.id;
    for (const header of workflow.tasks) {
      if (header.id === task.id || header.role !== task.profile.role) continue;
      if (header.state !== 'awaiting_input' && header.state !== 'ready') continue;
      if ((await session.task(header.id, signal)).retryOfTaskId === slot) return true;
    }
    return false;
  };
  /**
   * The stop that recorded limits make once every lane has ended: a decision first (a sibling with an unknown outcome),
   * then the pause the service took. A timed-out solve is promised another session only when its slot holds one; the
   * others are said to have no extension left. Null when the service did not pause for them.
   */
  /**
   * #164: a limit found here, said with the usage stops this journal recorded for the same pause: a drive taking the
   * attempt back may deliver one provider's stop after another's landed before the outage. Each is said once.
   */
  const limitAcross = async (after: LaunchWorkflow, found: Limits): Promise<DriverStop | null> => {
    const stop = limitStop(after, found);
    if (!stop || !options.recovering || stop.kind === 'decision' || after.pauseReason !== 'usage_exhausted')
      return stop;
    const journaled = journaledUsageStops((await session.entry()).executions);
    const usage = stop.kind === 'usage_exhausted' ? [...stop.stops] : [];
    for (const kept of journaled) if (!usage.some((known) => known.provider === kept.provider)) usage.push(kept);
    if (!usage.length) return stop;
    const time = stop.kind === 'time_limit' ? stop.stops : stop.kind === 'usage_exhausted' ? stop.time : undefined;
    return { kind: 'usage_exhausted', stops: usage, ...(time?.length ? { time } : {}), workflow: after };
  };
  const limitStop = (after: LaunchWorkflow, found: Limits): DriverStop | null => {
    const decision = decisionOf(after);
    if (decision) return { kind: 'decision', decision, workflow: after };
    // Each recorded stop already had its replacement held when it was delivered; the pause names the line said first.
    if (after.status !== 'paused') return null;
    if (found.usage.length)
      return {
        kind: 'usage_exhausted',
        stops: [...found.usage],
        ...(found.time.length ? { time: [...found.time] } : {}),
        workflow: after,
      };
    if (found.time.length) return { kind: 'time_limit', stops: [...found.time], workflow: after };
    return null;
  };
  const reconcile = async (
    workflow: LaunchWorkflow,
    scope: AbortSignal,
    start: boolean,
    /** Where limits reached by dispatches this reconciliation starts are recorded. */
    found?: Limits
  ): Promise<void> => {
    // A blocker here is never a stop. A receipt for a settled task is evidence only, and one for an
    // uncertain task leaves the task uncertain for the participant: neither may hold up the run, on this
    // command or any later one. It is reported and stays retained.
    const attempt = async (taskId: string) => {
      // A receipt that was blocked once is not tried again by this command: the next command looks again.
      if (blockedReceipts.has(taskId)) return;
      const stop = await run(taskId, scope, true)
        .then(async (value) => {
          if (found && value && !('kind' in value))
            await limitOf(await session.task(taskId, scope), value, found, scope);
          return value;
        })
        .catch((error): DriverStop => {
          if (interrupt.aborted) throw error;
          // A damaged copy in the private evidence store (the retained upload of this receipt) is this
          // receipt's own blocker. The invocation journal's own errors are a different class and stay fatal.
          if (error instanceof JournalError)
            return {
              kind: 'blocked',
              taskId,
              reason: 'provider',
              detail: `retained evidence ${error.reason}`,
              workflow,
            };
          // So is a refusal the service will repeat (the dispatch was closed by a takeover, the task has
          // moved). A lost lease or an ended session is not: it ends the run.
          if (
            !(error instanceof LaunchServiceError) ||
            !settlingRefusals.includes(error.code) ||
            error.code === 'LEASE_LOST'
          )
            throw error;
          return { kind: 'blocked', taskId, reason: 'provider', detail: `refused: ${error.code}`, workflow };
        });
      if (!stop || !('kind' in stop) || stop.kind !== 'blocked') return;
      blockedReceipts.add(taskId);
      // An uncertain start that left no receipt is not reported: the participant is asked about it.
      if (stop.reason !== 'no_receipt')
        emit({
          kind: 'undeliverable',
          taskId,
          reason: stop.detail ?? stop.reason,
          retained: (await session.entry()).executions.some(
            (execution) => execution.taskId === taskId && !execution.delivered && holdsReceipt(execution)
          ),
        });
    };
    const unstarted: string[] = [];
    for (const execution of (await session.entry()).executions) {
      if (execution.delivered) continue;
      const started = !!execution.dispatch && !!execution.requests[0]?.started;
      // Settled history may be paged out of the workflow's task headers; the task itself still answers.
      const header = workflow.tasks.find((task) => task.id === execution.taskId);
      if (!started && (!start || (header && header.state !== 'unknown'))) continue;
      const task = header && started ? null : await session.task(execution.taskId, scope);
      const state = task?.state ?? header!.state;
      if (started ? !settled.includes(state) && state !== 'unknown' : state !== 'unknown') continue;
      // An unstarted execution is this task's dispatch only if the service names it: the dispatch may have
      // been acknowledged without the reply ever reaching this journal.
      if (!started && task!.execution?.clientExecutionId !== execution.clientExecutionId) continue;
      // After a takeover the dispatch is closed and could only yield evidence: it is not started now.
      if (!started && task!.settlement.lateReceiptEvidenceOnly) continue;
      if (started) await attempt(execution.taskId);
      else unstarted.push(execution.taskId);
    }
    // Dispatches that never started run side by side, like any other lanes, and all are drained.
    const lanes = await Promise.allSettled(unstarted.map(attempt));
    const failed = lanes.find((lane): lane is PromiseRejectedResult => lane.status === 'rejected');
    if (failed) throw failed.reason;
  };
  /** Gives this worker's lease back. Best effort: without it the lease expires, and `resume` continues. */
  /** Best effort: without it the lease expires, and `resume` continues. */
  const release = (reason: string) => giveBackLease(session, reason);
  /** The stop for a participant interrupt: the lease is given back, and what is then known is reported. */
  const interrupted = async (): Promise<DriverStop> => {
    const confirmed = await release('participant_interrupted');
    const entry = await session.entry();
    const open = entry.executions.filter((execution) => !execution.delivered && !!execution.dispatch);
    return {
      kind: 'interrupted',
      workflow: entry.workflow!,
      confirmed,
      retained: open.filter(holdsReceipt).length,
      unresolved: open.filter((execution) => !holdsReceipt(execution) && !!execution.requests[0]?.started).length,
    };
  };
  const releaseReason = (stop: DriverStop) =>
    stop.kind === 'blocked'
      ? 'client_blocked'
      : stop.kind === 'waiting'
        ? 'client_waiting'
        : stop.kind === 'usage_exhausted' || stop.kind === 'usage_wait'
          ? 'client_usage_exhausted'
          : stop.kind === 'time_limit'
            ? 'client_time_limit'
            : 'participant_decision';
  /** A lost lease or an ended session is a stop the command handles, wherever the service reported it. */
  const serviceStop = async (error: unknown): Promise<DriverStop | null> => {
    if (!(error instanceof LaunchServiceError)) return null;
    if (authCodes.includes(error.code))
      return {
        kind: 'lease',
        end: { reason: 'authentication', code: error.code as 'AUTH_EXPIRED' | 'AUTH_REVOKED' | 'AUTH_REQUIRED' },
        workflow: await held(),
      };
    if (error.code === 'WORKFLOW_ACTIVE') return { kind: 'busy', workflow: await held() };
    return error.code === 'LEASE_LOST'
      ? { kind: 'lease', end: { reason: 'lease_lost' }, workflow: await held() }
      : null;
  };
  // Before the lease: the service may answer the request for it with work to reconcile, and a receipt this
  // journal holds settles that work without the participant.
  const open = new AbortController();
  let before: DriverStop | null;
  try {
    before = await preLease();
  } catch (error) {
    if (!interrupt.aborted) {
      const stop = await serviceStop(error);
      if (stop) return stop;
      throw error;
    }
    // Nothing is running. A lease the service granted in the meantime (even one whose reply was cut off)
    // is given back.
    return interrupted();
  }
  if (before) {
    // A stop that hands the run back gives the lease back first, here as in the loop below.
    if (
      before.kind !== 'finished' &&
      before.kind !== 'lease' &&
      before.kind !== 'busy' &&
      before.kind !== 'retained_only'
    )
      await release(releaseReason(before));
    return before.kind === 'finished' ? before : { ...before, workflow: await held() };
  }
  /**
   * #164: a drive taking the attempt back after an outage never continues past a limit pause, whichever delivery
   * reached it (`--now` was said of the pause the command was given, not of this one). A usage pause is said as the
   * drive it replaced would have said it, from the stops this journal recorded.
   */
  async function recoveryPause(at: LaunchWorkflow): Promise<DriverStop | null> {
    if (!options.recovering || at.status !== 'paused' || decisionOf(at)) return null;
    if (at.pauseReason === 'usage_exhausted') {
      const stops = journaledUsageStops((await session.entry()).executions);
      return stops.length
        ? { kind: 'usage_exhausted', stops, workflow: at }
        : { kind: 'limit_paused', reason: 'usage_exhausted', workflow: at };
    }
    return at.pauseReason === 'time_limit' ? { kind: 'limit_paused', reason: 'time_limit', workflow: at } : null;
  }
  async function preLease(): Promise<DriverStop | null> {
    // A decision the participant already took is settled before anything is scheduled: a Close or a
    // Withdraw whose request never reached the service must not be overtaken by new work.
    // Receipt-only resume leaves workflow decisions pending for an ordinary resume.
    const savedOperations = options.retainedOnly ? [] : (await session.entry()).operations;
    for (const operation of savedOperations) {
      if (operation.state !== 'pending' || !(decisionOperations as readonly string[]).includes(operation.operation))
        continue;
      // A saved Restart names the worker that takes the lease. One saved by an earlier command would hand
      // the lease to a worker that no longer runs, so it is settled here, unsent, and handed back.
      const foreign =
        operation.operation === 'restartTarget' &&
        (operation.body as { workerId?: unknown } | null)?.workerId !== session.workerId;
      // If the decision is no longer open, that request (or a later decision) was applied: replaying it is
      // then idempotent and cannot grant anything, so it goes through the ordinary replay below.
      const undecided = decisionOf(await session.refresh(interrupt)) === 'restart_or_withdraw';
      if (foreign && undecided) {
        await session.journal.update(session.accountId, session.invocationId, (entry) => {
          const saved = entry.operations.find((value) => value.key === operation.key);
          if (saved?.state === 'pending') saved.state = 'rejected';
        });
        return {
          kind: 'decision_refused',
          operation: operation.operation,
          code: 'SAVED_BY_ANOTHER_WORKER',
          workflow: await session.refresh(interrupt),
        };
      }
      const refused = await session
        .mutate(
          operation.label,
          operation.operation as (typeof decisionOperations)[number],
          operation.params as never,
          () => {
            throw new LaunchServiceError('INVALID_REQUEST');
          },
          interrupt
        )
        .then(
          () => null,
          (error) => {
            if (error instanceof LaunchServiceError && settlingRefusals.includes(error.code)) return error.code;
            throw error;
          }
        );
      // The service refused it for good (the workflow moved while the request was unsent). The decision is
      // neither applied nor forgotten: nothing is scheduled, and the participant decides again.
      // Refused only because the work is active elsewhere: that is not a reason to decide again.
      if (refused === 'WORKFLOW_ACTIVE')
        return { kind: 'busy', refused: operation.operation, workflow: await session.refresh(interrupt) };
      if (refused)
        return {
          kind: 'decision_refused',
          operation: operation.operation,
          code: refused,
          workflow: await session.refresh(interrupt),
        };
    }
    // Receipts are delivered before the lease is asked for: another worker's live lease refuses the lease,
    // and it must not hold back evidence this journal owes. Nothing local runs here, so the interrupt
    // cancels these deliveries.
    const recovered: Limits = { usage: [], time: [] };
    await reconcile(
      await session.refresh(interrupt),
      AbortSignal.any([open.signal, interrupt]),
      false,
      options.recovering ? recovered : undefined
    );
    if (options.retainedOnly) {
      // A pending upload can belong to a repair whose request never started.
      // The transfer resumes dispatch-owned work without asking for a lease.
      await drainPending(interrupt);
      return { kind: 'retained_only', workflow: await session.refresh(interrupt), delivered };
    }
    const current = await session.refresh(interrupt);
    if (recovered.usage.length || recovered.time.length) {
      const stop = await limitAcross(current, recovered);
      if (stop) return stop;
    }
    // U1c: a usage pause waits for its provider's stated reset. This is read after the owed receipts were delivered,
    // so a usage stop whose delivery a lost reply left owed counts too. Nothing is dispatched and no lease is taken.
    // #164: a drive taking the attempt back says the limit as the drive it replaced would have (it did run providers),
    // ahead of the reset countdown a `resume` of that pause would give.
    const paused = await recoveryPause(current);
    if (paused) return paused;
    if (!options.resumeNow) {
      // The other runs in a bare resume share the subscription. Still reconcile receipts first.
      const own = pendingUsageReset(current, (await session.entry()).executions, Date.now());
      const shared = options.sharedReset;
      const waiting =
        shared && !terminal(current) && Date.parse(shared.resetsAt) > (own ? Date.parse(own.resetsAt) : Date.now())
          ? shared
          : own;
      if (waiting) return { kind: 'usage_wait', waiting, workflow: current };
    }
    // Dispatch evidence needs no lease. Taking a sync-only lease here would strand the next worker:
    // terminal workflows cannot pause it, while research completion already released the old lease.
    if (
      terminal(current) &&
      !(await session.entry()).uploads.some((upload) => !upload.finalized && upload.authority.kind === 'lease')
    )
      return finish(interrupt);
    // U1c: the lease is asked for only on a projection with no pending usage reset (`--now` aside); a request built on
    // an older revision than the service's is refused, and asked again on the current one.
    let waiting: { provider: string; resetsAt: string } | null = null;
    // #164: a recovering drive checks the very revision its lease request is built on, not only an earlier read.
    let held = null as DriverStop | null;
    const admit = async (at: LaunchWorkflow) => {
      held = await recoveryPause(at);
      waiting =
        held || options.resumeNow ? null : pendingUsageReset(at, (await session.entry()).executions, Date.now());
      return !waiting && !held;
    };
    const lease = async (): Promise<LaunchWorkflow | DriverStop> => {
      for (let conflict = 0; ; conflict++) {
        try {
          const at = await acquireLease(options, interrupt, admit);
          return waiting ? { kind: 'usage_wait', waiting, workflow: at } : (held ?? at);
        } catch (error) {
          if (!(error instanceof LaunchServiceError) || error.code !== 'REVISION_CONFLICT' || conflict >= 2)
            throw error;
        }
      }
    };
    const first = await lease();
    if ('kind' in first) return first;
    let workflow = first;
    for (let attempt = 0; ; attempt++) {
      emit({ kind: 'workflow', workflow });
      const found: Limits = { usage: [], time: [] };
      await reconcile(workflow, open.signal, true, found);
      workflow = await session.refresh(interrupt);
      if (terminal(workflow)) return finish(interrupt);
      // U1c/U1b: a dispatch this reconciliation started stopped at a limit. That is a new stop, which `--now` (said of
      // the pause the command was given) does not override: the next session is the participant's to start.
      if (found.usage.length || found.time.length) {
        const stop = await limitAcross(workflow, found);
        if (stop) return stop;
      }
      // U1c: a dispatch this reconciliation ran may itself have stopped at a usage limit with a stated reset.
      if (!options.resumeNow) {
        const waiting = pendingUsageReset(workflow, (await session.entry()).executions, Date.now());
        if (waiting) return { kind: 'usage_wait', waiting, workflow };
      }
      if (holds(session, workflow)) return null;
      const decision = decisionOf(workflow);
      // A decision the participant can take without a lease, or one a reconciliation did not clear.
      if (decision === 'restart_or_withdraw' || (decision === 'reconcile_or_close' && attempt > 0))
        return { kind: 'decision', decision, workflow };
      if (attempt >= 3) return { kind: 'lease', end: { reason: 'lease_lost' }, workflow };
      const next = await lease();
      if ('kind' in next) return next;
      workflow = next;
    }
  }
  // The participant's interrupt stops providers and ends the loop, but not the lease scope: what a stopped
  // provider left behind is still delivered, and the workflow is paused, before the command returns.
  return withLaunchLease(
    session,
    open.signal,
    async (scope): Promise<DriverStop> => {
      const pause = interrupted;
      /**
       * A stop that hands the run back while this worker still holds the lease gives the lease back, so the
       * next command (or the decision the participant takes) is not refused until it expires. A workflow
       * that waits on a decision keeps its status; any other is paused with the reason.
       */
      const handBack = async (stop: DriverStop): Promise<DriverStop> => {
        if (stop.kind === 'finished' || stop.kind === 'lease' || stop.kind === 'interrupted' || stop.kind === 'busy')
          return stop;
        await release(releaseReason(stop));
        return { ...stop, workflow: await held() };
      };
      // One task in flight per provider. When a lane ends, whatever the service allocated meanwhile starts
      // at once on any idle provider: a retry or a critique never waits for another provider's solve.
      type Lane = {
        taskId: string;
        provider: string;
        outcome: PromiseSettledResult<LaunchTaskResult | DriverStop | null>;
      };
      const lanes = new Map<string, Promise<Lane>>();
      const inFlight = new Set<string>();
      const providers = new Map<string, string>();
      // U1b: each dispatched task's role and deadline, read before it ran, so a timeout is classified without
      // another request.
      const limits = new Map<string, { task: LaunchTask }>();
      // U1c/U1b: the lanes that stopped at their provider's usage limit, and the solves that reached their time limit.
      // The service decides whether it pauses for them (a go-v2.32 or go-v2.33 plan, an extension left).
      const found: Limits = { usage: [], time: [] };
      // U1c/U1b: lanes whose provider stopped at a limit and whose delivery has not yet said whether the service holds
      // their replacement: nothing new is admitted meanwhile, and the other lanes run on.
      const limiting = new Set<string>();
      // The first failure of any lane, or else its first blocker. Nothing is decided on it until every lane has ended: a
      // failure in one never leaves another's provider running, or its output undelivered, behind a
      // returned command.
      let ended: { error: unknown } | { stop: DriverStop } | null = null;
      // Set the moment a lane fails or blocks, before the loop has looked at it: from then on nothing new is
      // started, even while the loop is waiting on the service between two lanes.
      let stopping = false;
      // #157: the next candidate is put to the participant at most once per drive.
      let asked = !options.nextCandidate;
      // #164: in a drive taking the attempt back, the work dispatched when it entered this loop.
      let owed: Set<string> | null = null;
      const note = (lane: Lane) => {
        lanes.delete(lane.provider);
        inFlight.delete(lane.taskId);
        // A failure outranks a blocker, whichever lane ended first: a lost lease or an ended session is what
        // the participant must hear about, and a journal error is never dropped.
        if (lane.outcome.status === 'rejected') {
          if (!ended || 'stop' in ended) ended = { error: lane.outcome.reason };
        } else if (lane.outcome.value && 'kind' in lane.outcome.value) ended ??= { stop: lane.outcome.value };
      };
      const drain = async () => {
        for (const lane of await Promise.all(lanes.values())) note(lane);
      };
      try {
        for (let idle = 0; ; ) {
          if (ended || stopping || interrupt.aborted) {
            await drain();
            const first = ended as { error: unknown } | { stop: DriverStop } | null;
            if (first && 'error' in first) throw first.error;
            if (interrupt.aborted) return await pause();
            // U1c/U1b: a usage or time-limit stop is the participant's line, unless another lane needs them first, and
            // only when the service paused the attempt for it. Its own pause takes the lease back once nothing is
            // dispatched, so the hand-back then sends no pause over it.
            if ((found.usage.length || found.time.length) && (!first || first.stop.kind === 'lease')) {
              // A refresh that fails here is reported as any other (the catch below): no stop is invented. A sibling
              // whose outcome is unknown is the participant's first: a reset countdown would not settle it.
              const stop = await limitAcross(await session.refresh(scope.signal), found);
              if (stop) return await handBack(stop);
              if (!first) {
                // The service did not pause (the attempt moved on): its own flow goes on.
                found.usage.length = 0;
                found.time.length = 0;
              }
            }
            if (!first) {
              stopping = false;
              continue;
            }
            return await handBack(first.stop);
          }
          const current = await session.refresh(scope.signal);
          emit({ kind: 'workflow', workflow: current });
          if (!lanes.size) {
            // With nothing in flight: owed receipts, the end of the workflow, and the participant's turn.
            await reconcile(current, scope.signal, false);
            if (terminal(current)) return handBack(await finish(AbortSignal.any([scope.signal, interrupt])));
            // #164: a limit pause the kept receipts below reached (a sibling's, after this drive took the attempt back).
            const paused = await recoveryPause(current);
            if (paused) return await handBack(paused);
            const decision = decisionOf(current);
            if (decision) return await handBack({ kind: 'decision', decision, workflow: current });
            const next = asked ? null : nextUp(current);
            if (next) {
              asked = true;
              const choice = await options.nextCandidate!(current, AbortSignal.any([scope.signal, interrupt]));
              if (choice === 'interrupt') return await pause();
              if (choice !== 'start') return await handBack({ kind: 'switch', targetNo: choice, workflow: current });
              continue;
            }
          }
          // #164: a drive taking the attempt back settles the work dispatched before it took it (kept receipts, or a
          // dispatch the outage stopped before its provider started) before it starts anything: a limit the drive it
          // replaced reached is known only once those land. Work dispatched later is never held back by it.
          owed ??= new Set(
            options.recovering ? current.tasks.filter((t) => t.state === 'dispatched').map((t) => t.id) : []
          );
          const kept = current.tasks.some((task) => task.state === 'dispatched' && owed!.has(task.id));
          for (const header of current.tasks) {
            if (!['awaiting_input', 'ready', 'dispatched'].includes(header.state) || inFlight.has(header.id)) continue;
            if (kept && !(header.state === 'dispatched' && owed.has(header.id))) continue;
            if (!providers.has(header.id)) {
              const task = await session.task(header.id, scope.signal);
              const { model } = task.profile;
              providers.set(header.id, model.provider);
              limits.set(header.id, { task });
            }
            const provider = providers.get(header.id)!;
            // A lane may have failed, blocked or reached a limit during any of the waits above.
            if (stopping || limiting.size || interrupt.aborted) break;
            if (lanes.has(provider)) continue;
            inFlight.add(header.id);
            lanes.set(
              provider,
              // U1c/U1b: from the moment a lane's provider stops at a limit nothing new is started, even while that
              // lane is still delivering; the other lanes finish, and the service may pause the attempt for it.
              run(header.id, scope.signal, false, () => limiting.add(header.id)).then(
                async (value): Promise<Lane> => {
                  try {
                    if (value && 'kind' in value) stopping = true;
                    else if (await limitOf(limits.get(header.id)!.task, value, found, scope.signal)) stopping = true;
                  } catch (reason) {
                    // A read that failed while classifying the stop is this lane's failure, reported like any other.
                    stopping = true;
                    return { taskId: header.id, provider, outcome: { status: 'rejected', reason } };
                  } finally {
                    limiting.delete(header.id);
                  }
                  return { taskId: header.id, provider, outcome: { status: 'fulfilled', value } };
                },
                (reason): Lane => {
                  limiting.delete(header.id);
                  stopping = true;
                  return { taskId: header.id, provider, outcome: { status: 'rejected', reason } };
                }
              )
            );
          }
          if (!lanes.size) {
            // Nothing for this client to run: wait for the service to move, without a model call.
            if (++idle > 120) return await handBack({ kind: 'waiting', workflow: current });
            await session.service.call(
              'wait',
              { workflowId: current.id },
              { ...launchMutation(randomUUID()), afterRevision: current.revision, maxWaitMs: 30000 },
              session.receipt,
              AbortSignal.any([scope.signal, interrupt])
            );
            continue;
          }
          idle = 0;
          if (stopping || interrupt.aborted) continue;
          note(await Promise.race(lanes.values()));
        }
      } catch (error) {
        // Whatever ended the loop, every lane still in flight is awaited first.
        await drain();
        const end = scope.ended();
        if (end && end.reason !== 'released') return { kind: 'lease', end, workflow: await held() };
        if (interrupt.aborted) return await pause();
        // A lane's own failure is reported before whatever else ended the loop while it ran (a refresh that
        // failed in the meantime): a journal error of a task is never replaced by a connectivity message.
        const failed = ended as { error: unknown } | { stop: DriverStop } | null;
        const cause = failed && 'error' in failed ? failed.error : error;
        const stop = await serviceStop(cause);
        // Refused while this worker holds the lease (the target is reserved elsewhere): the lease is given back.
        if (stop?.kind === 'busy') await release('client_blocked');
        if (stop) return stop.kind === 'busy' ? { ...stop, workflow: await held() } : stop;
        throw cause;
      }
    },
    { ...options.lease, ended: (end) => emit({ kind: 'contact', end: end.reason }) }
  );
}

/** The lease proof of a mutation the contract also accepts from a workflow that holds no lease. */
const proof = (session: LaunchSession, workflow: LaunchWorkflow) =>
  // Only this worker's own lease is ever presented. Another worker's live lease is not this command's
  // authority: the request then carries none, and the service refuses it.
  workflow.lease?.workerId === session.workerId
    ? { workerId: workflow.lease.workerId, generation: workflow.lease.generation }
    : null;
/**
 * A decision under this worker's lease. The participant may take any time to decide, and the driver stopped
 * renewing when it returned, so the lease is asked for again first.
 */
async function leased<K extends 'confirmTarget' | 'reviseTarget' | 'continueSearch'>(
  context: DecisionContext,
  label: string,
  operation: K,
  extra: Record<string, unknown>,
  signal: AbortSignal
) {
  const { session } = context;
  const workflow = await acquireLease(context, signal);
  return session.mutate(
    label,
    operation,
    { workflowId: workflow.id } as never,
    async (key) => {
      const authority = await session.authority(signal);
      return {
        ...launchMutation(key),
        workflowRevision: authority.workflowRevision,
        lease: authority.lease,
        ...extra,
      } as never;
    },
    signal
  );
}
/**
 * The participant's decisions. Each is journaled under a label that names what is decided, so a lost reply
 * is replayed and never sent as a second decision.
 */
export const decisions = {
  /** Authorizes the next three search cycles. The label names the batch being extended. */
  async continueSearch(context: DecisionContext, signal: AbortSignal) {
    const { session } = context;
    // A Continue whose reply was lost is still pending in the journal under the batch it extended; it is
    // replayed under that label, never sent again as an extension of the next batch.
    const pending = (await session.entry()).operations.findLast(
      (operation) => operation.operation === 'continueSearch' && operation.state === 'pending'
    );
    if (pending)
      // The saved request is this call's request: its acknowledgment is the answer, and so is its refusal.
      // A retry cannot be told from a new decision, and one consent never authorizes a second batch; after a
      // refusal the request is settled, and the participant is asked again for the batch as it now stands.
      return leased(context, pending.label, 'continueSearch', {}, signal);
    const workflow = await session.refresh(signal);
    return leased(context, `continue-search:${workflow.cycles.allowed}`, 'continueSearch', {}, signal);
  },
  confirmTarget: (context: DecisionContext, proposal: { id: string; sha256: string }, signal: AbortSignal) =>
    leased(
      context,
      `confirm:${proposal.id}`,
      'confirmTarget',
      { proposalId: proposal.id, proposalSha256: proposal.sha256 },
      signal
    ),
  /** One revision per proposal: the revised text produces a new proposal with a new id. */
  reviseTarget: (context: DecisionContext, proposalId: string, text: string, signal: AbortSignal) =>
    // The label names the text too: a retry with the same words replays, and different words are a new
    // request that the service judges against the proposal as it now stands.
    leased(
      context,
      `revise:${proposalId}:${createHash('sha256').update(text).digest('hex').slice(0, 32)}`,
      'reviseTarget',
      { proposalId, text },
      signal
    ),
  /** Withdraws a returned proposal, or a failed resolver's attempt. A paused workflow holds no lease. */
  async withdrawTarget(
    context: DecisionContext,
    target: { taskId: string } | { proposalId: string },
    signal: AbortSignal
  ) {
    const { session } = context;
    const workflow = await session.refresh(signal);
    return session.mutate(
      `withdraw:${'taskId' in target ? target.taskId : target.proposalId}`,
      'withdrawTarget',
      { workflowId: workflow.id },
      async (key) => {
        const current = await session.refresh(signal);
        return {
          ...launchMutation(key),
          workflowRevision: current.revision,
          lease: proof(session, current),
          taskId: 'taskId' in target ? target.taskId : null,
          proposalId: 'proposalId' in target ? target.proposalId : null,
        };
      },
      signal
    );
  },
  /**
   * go-v2.33 (U1b): continues an attempt whose dispatches have an unknown outcome (a crash, a power loss, a lapsed
   * lease) instead of closing it. Each unknown dispatch is closed (a late receipt is evidence only), its slot gets a
   * replacement with the same input, and this worker takes the lease. Refused `WORKFLOW_ACTIVE` for one lease term
   * after a lease was released early, so that is waited out (90 s and a margin); any other refusal is the caller's.
   */
  async replaceUnknown(
    context: DecisionContext,
    signal: AbortSignal,
    shown: readonly string[],
    wait = replaceUnknownWait,
    /** #156 E2-8: told once, when the wait for the released lease's term begins. */
    waiting?: () => Promise<void> | void
  ): Promise<'replaced' | 'changed'> {
    const { session } = context;
    const started = Date.now();
    let told = false;
    const expected = [...shown].sort().join('\0');
    for (let attempt = 0; ; attempt++) {
      const workflow = await session.refresh(signal);
      const unknown = workflow.tasks
        .filter((task) => task.state === 'unknown')
        .map((task) => task.id)
        .sort()
        .join('\0');
      if (unknown !== expected) return 'changed';
      try {
        await session.mutate(
          `resume-replace:${session.workerId}:${workflow.revision}:${attempt}`,
          'resume',
          { workflowId: workflow.id },
          (key) => ({
            ...launchMutation(key),
            client: {
              name: 'coldharvest' as const,
              version: context.clientVersion,
              contractRevision: researchContractRevision,
            },
            workflowRevision: workflow.revision,
            workerId: session.workerId,
            takeover: false,
            replaceUnknown: true as const,
          }),
          signal
        );
        return 'replaced';
      } catch (error) {
        if (!(error instanceof LaunchServiceError)) throw error;
        // A receipt that landed after the refresh moved the revision: look at the unknown calls again at once.
        if (error.code === 'REVISION_CONFLICT' && Date.now() - started < wait.totalMs) continue;
        if (error.code !== 'WORKFLOW_ACTIVE' || Date.now() - started + wait.stepMs > wait.totalMs) throw error;
        signal.throwIfAborted();
        if (!told) {
          told = true;
          await waiting?.();
          signal.throwIfAborted();
        }
        await new Promise<void>((resolve, reject) => {
          const abort = () => (clearTimeout(timer), reject(signal.reason));
          const timer = setTimeout(() => (signal.removeEventListener('abort', abort), resolve()), wait.stepMs);
          signal.addEventListener('abort', abort, { once: true });
        });
      }
    }
  },
  /** Replaces a definitely failed resolver. The paused workflow holds no lease; this worker takes one. */
  async restartTarget(context: DecisionContext, taskId: string, signal: AbortSignal) {
    const { session } = context;
    const workflow = await session.refresh(signal);
    return session.mutate(
      `restart:${taskId}`,
      'restartTarget',
      { workflowId: workflow.id },
      async (key) => {
        const current = await session.refresh(signal);
        return {
          ...launchMutation(key),
          workflowRevision: current.revision,
          lease: proof(session, current),
          taskId,
          workerId: session.workerId,
        };
      },
      signal
    );
  },
  /**
   * Closes one task's attempt. A late receipt for it is kept as evidence only, permanently. For uncertain
   * work the exact dispatch is named; a task that was never dispatched names none.
   */
  async closeAttempt(
    context: DecisionContext,
    task: Pick<LaunchTask, 'id' | 'execution'>,
    reason: string,
    signal: AbortSignal
  ) {
    const { session } = context;
    const workflow = await session.refresh(signal);
    return session.mutate(
      `close:${task.id}:${task.execution?.dispatchId ?? 'undispatched'}`,
      'closeAttempt',
      { workflowId: workflow.id },
      async (key) => {
        const current = await session.refresh(signal);
        return {
          ...launchMutation(key),
          workflowRevision: current.revision,
          lease: proof(session, current),
          taskId: task.id,
          executionId: task.execution?.executionId ?? null,
          dispatchId: task.execution?.dispatchId ?? null,
          confirmation: closeAttemptConfirmation,
          reason,
        };
      },
      signal
    );
  },
};
