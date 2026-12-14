// #54: "close this attempt and continue". A non-laned step (a search, screen, preparation or resolver call) whose
// receipt was `interrupted` has nothing left to reconcile, so `resume` used to dead-end on it. The participant may close
// it explicitly: the server records that execution's abandonment, nothing is sent to any provider, the call is never
// repeated, and a late receipt stays evidence only. The next resume then continues where the plan allows. Offered for
// go-v1.4–v1.10 plans; a go-v1.8+ resolver keeps its own Restart/Withdraw, and uncertain work is never closed this way.
import {
  attemptClosureConfirmation,
  attemptClosureContractRevisions,
  targetRecoveryContractRevisions,
} from '@coldharvest/contracts/go-v1';
import { ServiceError } from '../service/messages.ts';
import type { Invocation } from '../persistence/journal.ts';
import type { ResearchSession } from './session.ts';
import type { ResearchWorkflow } from './selection.ts';

export type AttemptClosureChoice = 'close' | 'later';
export interface AttemptClosurePrompts {
  /** Close the named interrupted step, or leave the invocation as it is. Never preselects closing. */
  close(step: ClosableAttempt, signal: AbortSignal): Promise<AttemptClosureChoice>;
}
export interface ClosureView {
  closureNotice?(message: string): Promise<void>;
  /** Absent outside an interactive terminal: nothing is closed, and `resume` explains how to choose. */
  closurePrompts?: AttemptClosurePrompts | null;
}
export interface ClosableAttempt {
  task: ResearchWorkflow['tasks'][number];
  executionId: string;
  dispatchId: string;
  /** What the plan does next once the step is closed. */
  next: 'search' | 'end_attempt' | 'withdraw_target';
}

/** The interrupted non-laned step this workflow is stranded on, when the participant may close it. */
export function closableAttempt(workflow: ResearchWorkflow): ClosableAttempt | null {
  const revision = workflow.plan.contractRevision ?? '';
  if (
    !attemptClosureContractRevisions.includes(revision) ||
    !['active', 'paused'].includes(workflow.status) ||
    workflow.recovery !== 'reconcile_dispatch' ||
    ['solving', 'reviewing'].includes(workflow.phase) ||
    (workflow.phase === 'resolving' && targetRecoveryContractRevisions.includes(revision)) ||
    workflow.tasks.some((task) => ['unknown', 'dispatched'].includes(task.state))
  )
    return null;
  const stranded = workflow.tasks.filter((task) => task.state === 'stopped' && task.execution !== null);
  if (stranded.length !== 1) return null;
  const task = stranded[0]!;
  return {
    task,
    executionId: task.execution!.executionId,
    dispatchId: task.execution!.dispatchId,
    next:
      workflow.phase === 'resolving'
        ? 'withdraw_target'
        : workflow.command === 'go' || workflow.command === 'seed'
          ? 'search'
          : 'end_attempt',
  };
}

const closurePrefix = 'close-attempt:';
const closureLabel = (executionId: string) => `${closurePrefix}${executionId}`;
/**
 * A closure already journaled (its reply possibly lost). It is replayed exactly, never asked again, even when the
 * server already applied it and the workflow is no longer closable.
 */
export function pendingClosure(entry: Invocation): string | null {
  return (
    entry.operations?.findLast(
      (operation) => operation.label.startsWith(closurePrefix) && operation.state === 'pending'
    )?.label ?? null
  );
}

const roles: Record<string, string> = {
  scout: 'scouting call',
  quick_screen: 'quick screen',
  novelty: 'prior-resolution screen',
  solve_preparation: 'solve preparation',
  target_resolution: 'target resolution',
};
/** Why the invocation is stuck, and what closing does; fixed text, never provider output. */
export function closureExplanation(step: ClosableAttempt): string {
  const role = roles[step.task.kind] ?? step.task.kind.replaceAll('_', ' ');
  const next =
    step.next === 'search'
      ? 'The search then continues with its next authorized cycle, or offers Continue when its cycles are used.'
      : step.next === 'withdraw_target'
        ? 'The target is then withdrawn; its evidence stays archived.'
        : 'The attempt then ends with its evidence kept; no other problem is attempted.';
  return `The latest ${role} was interrupted after it ran, and there is nothing left to reconcile, so this invocation cannot continue on its own. Closing this attempt records that it ended without a result: nothing is sent to any provider, the call is never repeated, and a late result is kept only as evidence. ${next}`;
}

/**
 * Offers (or replays) the closure in resume's continuation, under this worker's lease when it holds one; the closure
 * proves that lease or none. Returns `none` when nothing applies or no terminal can answer, `later` when the
 * participant leaves it, `rejected` when the server state no longer matched (another resume may have closed or
 * continued it; the caller refreshes), and `closed` once the server recorded the closure. Never makes a provider call.
 */
export async function closeStrandedAttempt(
  session: ResearchSession,
  view: ClosureView,
  signal: AbortSignal
): Promise<'none' | 'later' | 'rejected' | 'closed'> {
  signal.throwIfAborted();
  const workflow = await session.refresh(signal);
  const step = closableAttempt(workflow);
  const entry = await session.entry();
  const journaled = pendingClosure(entry);
  if (!journaled) {
    if (!step) return 'none';
    const prompts = view.closurePrompts;
    if (!prompts) return 'none';
    await view.closureNotice?.(closureExplanation(step));
    if ((await prompts.close(step, signal)) !== 'close') return 'later';
  }
  const label = journaled ?? closureLabel(step!.executionId);
  signal.throwIfAborted();
  try {
    await session.mutate(
      label,
      'closeAttempt',
      { workflowId: workflow.id },
      async (key) => {
        const current = await session.refresh(signal);
        const again = closableAttempt(current);
        // Built only for a new closure the participant just confirmed. A journaled closure is replay-only: if another
        // resume settled it meanwhile, nothing is built for whatever is stranded now. Never close another step.
        if (journaled || !step || !again || again.executionId !== step.executionId)
          throw new ServiceError('CONTENT_CONFLICT');
        const live = current.lease && Date.parse(current.lease.expiresAt) > Date.now() ? current.lease : null;
        const workerId = session.workerId ?? entry.workerId;
        if (live && live.workerId !== workerId) throw new ServiceError('WORKFLOW_ACTIVE');
        return {
          ...session.mutation(key),
          workflowRevision: current.revision,
          lease: live ? { workerId: live.workerId, generation: live.generation } : null,
          taskId: step.task.id,
          executionId: step.executionId,
          dispatchId: step.dispatchId,
          confirmation: attemptClosureConfirmation,
        };
      },
      signal
    );
  } catch (error) {
    if (
      !(error instanceof ServiceError) ||
      !['CONTENT_CONFLICT', 'INVALID_TRANSITION', 'REVISION_CONFLICT'].includes(error.code)
    )
      throw error;
    await view.closureNotice?.(
      'That closure no longer matched the invocation, so it was not applied; nothing was sent to any provider.'
    );
    return 'rejected';
  }
  await session.refresh(signal);
  return 'closed';
}
