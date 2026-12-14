import type { ClosureView } from './closure.ts';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EvidenceStore } from '../persistence/evidence.ts';
import type { LocalAccount } from '../persistence/accounts.ts';
import { SubscriptionExecutor } from '../providers/subscription.ts';
import { ProviderError, type ExecutionRequest } from '../providers/types.ts';
import { EvidenceTransfer, type ProgressSink } from './transfer.ts';
import {
  TaskExecution,
  QuarantinedEvidenceError,
  MissingEvidenceError,
  type ExecutorFactory,
  type SyncFailure,
} from './execution.ts';
import { ResearchSession } from './session.ts';
import { selectTarget, type ResearchWorkflow } from './selection.ts';
import { recoverTarget, resolveTarget, targetRecovery, type TargetView } from './target.ts';
import { initialRound, LaneFailures, type RoundView } from './round.ts';
import { restartRenewal, withLease } from './lease.ts';
import { Workspace, WorkspaceError } from '../persistence/workspace.ts';
import { JournalError } from '../persistence/journal.ts';
import { ServiceError } from '../service/messages.ts';

function sameRecoveryError(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!(left instanceof Error && right instanceof Error) || left.constructor !== right.constructor) return false;
  if (left instanceof ProviderError && right instanceof ProviderError)
    return left.kind === right.kind && left.detail === right.detail;
  if (left instanceof JournalError && right instanceof JournalError) return left.reason === right.reason;
  if (left instanceof ServiceError && right instanceof ServiceError) return left.code === right.code;
  return left.name === right.name && left.message === right.message;
}

export interface ResearchView extends TargetView, ClosureView {
  task: RoundView['task'];
  activity: RoundView['activity'];
  received: RoundView['received'];
  progress?: ProgressSink;
  path(value: string): Promise<void>;
  collectionCycle(consumed: number, allowed: number): Promise<void>;
  abandonUnknown?(task: ExecutionRequest['task'], signal: AbortSignal): Promise<boolean>;
}
export interface ResearchResult {
  workflow: ResearchWorkflow;
  workspace: string | null;
  files: number;
  withheld: number;
  localOnly?: number;
  recoveryIssues?: SyncFailure[];
}
export class ResearchInterrupted extends Error {
  readonly failures: SyncFailure[];
  constructor(cause: unknown, failures: SyncFailure[]) {
    super('Research stopped; retained evidence is available for reconciliation.', { cause });
    this.failures = failures;
  }
}

export function providerFactory(account: LocalAccount, env: Readonly<NodeJS.ProcessEnv>): ExecutorFactory {
  return (_task, root) => new SubscriptionExecutor({ root, env, key: (provider) => account.keys[provider] ?? null });
}

// The precise workflow pause reason for a local stop; never network_uncertain for a
// known native capability or storage problem.
export function pauseReason(cause: unknown, interrupted: boolean) {
  return interrupted || (cause instanceof Error && cause.name === 'AbortError')
    ? 'participant_interrupted'
    : cause instanceof WorkspaceError ||
        cause instanceof QuarantinedEvidenceError ||
        cause instanceof MissingEvidenceError ||
        cause instanceof JournalError ||
        (cause instanceof ProviderError && cause.kind === 'storage')
      ? 'local_storage'
      : // A native harness that is missing, unrecognized or lacks a required control is a
        // capability stop. Legacy unsupported_version receipts use the same precise reason.
        cause instanceof ProviderError &&
          ['unsupported_capability', 'unsupported_version', 'missing_binary'].includes(cause.kind)
        ? 'unsupported_capability'
        : cause instanceof ProviderError && cause.kind === 'unknown'
          ? 'dispatch_unknown'
          : cause instanceof ProviderError && cause.kind === 'authentication'
            ? 'provider_auth'
            : 'network_uncertain';
}

export async function retainAfterStop(
  execution: TaskExecution,
  cause: unknown,
  interrupted: boolean
): Promise<SyncFailure[]> {
  const signal = AbortSignal.timeout(20000),
    session = execution.transfer.session;
  const failures: SyncFailure[] = [];
  const reason = pauseReason(cause, interrupted);
  try {
    const workflow = await session.refresh(signal);
    const entry = await session.entry();
    if (
      ['active', 'awaiting_search_continue', 'awaiting_confirmation'].includes(workflow.status) &&
      workflow.lease?.workerId === (session.workerId ?? entry.workerId)
    ) {
      await session.mutate(
        `stop:${randomUUID()}`,
        'pause',
        { workflowId: workflow.id },
        async (key) => {
          const control = await session.authority(signal);
          return {
            ...session.mutation(key),
            workflowRevision: control.workflowRevision,
            lease: control.lease,
            reason,
          };
        },
        signal
      );
    }
  } catch (error) {
    failures.push({ executionId: null, error });
  }
  try {
    failures.push(...(await execution.sync(signal)).failures);
  } catch (error) {
    failures.push({ executionId: null, error });
  }
  // Late output is transferable under its original dispatch even after the pause.
  // Local publication is best effort here; failure never erases central or private bytes.
  try {
    const entry = await session.entry();
    if (entry.workspace?.state === 'created' && entry.workflow?.runId && entry.workflow.targetCard) {
      const workspace = await Workspace.create(session, false, signal);
      await workspace.publish(execution.transfer, await execution.transfer.recover(signal), signal);
    }
  } catch (error) {
    failures.push({ executionId: null, error });
  }
  return failures;
}

// Entry/start authorization is separate, so this driver can later be reached only
// after latest-only recovery has reconciled that same invocation and its lease.
export async function researchGo(
  session: ResearchSession,
  factory: ExecutorFactory,
  view: ResearchView,
  signal: AbortSignal,
  progress?: ProgressSink
): Promise<ResearchResult> {
  await view.plan?.((await session.entry()).workflow!.plan);
  const execution = new TaskExecution(
    new EvidenceTransfer(
      session,
      new EvidenceStore(
        path.join(path.dirname(session.journal.root), 'evidence'),
        session.accountId,
        session.invocationId
      ),
      progress ?? view.progress
    ),
    factory
  );
  try {
    let halted: ResearchResult | null = null;
    for (;;) {
      // go-v1.8 target recovery (#46): a paused target whose resolver failed or is uncertain is answered before the
      // driver runs. Only a restart (which grants this worker a new lease) drives again; Later, Withdraw, or a
      // recovery that no longer applies (for example a late proposal) end this command with the current state.
      const recovered = await recoverTarget(session, view, signal);
      if (recovered === 'restarted') restartRenewal(session);
      else if (recovered !== 'none' || halted)
        return { ...(halted ?? { workspace: null, files: 0, withheld: 0 }), workflow: await session.refresh(signal) };
      const result = await driveWithLease();
      // A resolver failure in this command halts the target; offer its recovery now instead of exiting.
      if (!result.workspace && view.targetPrompts?.recovery && targetRecovery(result.workflow)) {
        halted = result;
        continue;
      }
      return result;
    }
  } catch (error) {
    const cause = error instanceof LaneFailures ? error.cause : error;
    const failures = await retainAfterStop(execution, cause, signal.aborted);
    if (error instanceof LaneFailures) {
      const entry = await session.entry().catch((error: unknown) => {
        failures.push({ executionId: null, error });
        return null;
      });
      for (const failure of error.failures) {
        const executionId =
          entry?.executions.findLast((local) => local.taskId === failure.taskId)?.clientExecutionId ?? null;
        if (
          !failures.some(
            (existing) =>
              existing.executionId === executionId &&
              (executionId ? sameRecoveryError(existing.error, failure.error) : existing.error === failure.error)
          )
        )
          failures.push({ executionId, error: failure.error });
      }
    }
    throw new ResearchInterrupted(cause, failures);
  }
  function driveWithLease(): Promise<ResearchResult> {
    return withLease(session, signal, async (workSignal) => {
      // go-v1.7 target: the participant confirms one exact resolved problem before any screen or solve.
      const resolved =
        (await session.entry()).workflow?.command === 'target'
          ? await resolveTarget(execution, view, workSignal)
          : null;
      const select = () =>
        selectTarget(execution, view, workSignal, async (workspace, _workflow, selectedSignal) => {
          await view.path(workspace.root);
          return initialRound(execution, workspace, view, selectedSignal);
        });
      let current = resolved?.state === 'halted' ? resolved : await select();
      // go-v1.10 (#54): a settled preparation failure retired this target before any solve (no run remains). The same
      // `go` continues its authorized search exactly as selection does: the next cycle's scout or catalog screen, or
      // the explicit Continue choice once the authorized cycles are used. A stale-target recheck keeps its run and
      // still ends here as before.
      while (
        current.state === 'selected' &&
        current.value.workflow.command === 'go' &&
        current.value.workflow.runId === null &&
        ((current.value.workflow.status === 'active' &&
          ['searching', 'novelty'].includes(current.value.workflow.phase)) ||
          current.value.workflow.status === 'awaiting_search_continue')
      )
        current = await select();
      const selected = current;
      const blockedRound = selected.state === 'selected' && selected.value.noveltyBlocked;
      if (blockedRound && selected.value.workflow.noveltyStanding)
        await view.event({ kind: 'novelty_blocked', noveltyStanding: selected.value.workflow.noveltyStanding });
      if (
        selected.state === 'limit' ||
        (selected.state === 'halted' && ['active', 'awaiting_confirmation'].includes(selected.workflow.status)) ||
        blockedRound
      ) {
        // An adverse reassessment can halt selection while this command still owns a lease.
        // Release it through the ordinary pause path, preserving all results and allowances.
        const current = await session.refresh(workSignal),
          entry = await session.entry();
        if (current.lease?.workerId === (session.workerId ?? entry.workerId)) {
          await session.mutate(
            `search-stop:${current.cycles.allowed}:${current.lease.generation}`,
            'pause',
            { workflowId: current.id },
            async (key) => {
              const authority = await session.authority(workSignal);
              return {
                ...session.mutation(key),
                workflowRevision: authority.workflowRevision,
                lease: authority.lease,
                reason: 'participant_interrupted',
              };
            },
            workSignal
          );
          const paused = await session.refresh(workSignal);
          if (selected.state === 'selected') selected.value.workflow = paused;
          else selected.workflow = paused;
        } else if (selected.state === 'selected') selected.value.workflow = current;
        else selected.workflow = current;
      }
      return selected.state === 'selected'
        ? selected.value
        : { workflow: selected.workflow, workspace: null, files: 0, withheld: 0 };
    });
  }
}
