import { abandonConfirmation, researchOperations } from '@coldharvest/contracts/go-v1';
import { lanedRevision, solvingCommand } from '../service/profiles.ts';
import type { ExecutionRequest } from '../providers/types.ts';
import { ServiceError } from '../service/messages.ts';
import type { ResearchSession } from './session.ts';

// A saved request is the operator's durable decision for this exact execution,
// not consent to abandon a later attempt or another task.
export async function replayAbandonments(session: ResearchSession, signal: AbortSignal) {
  for (const operation of (await session.entry()).operations ?? []) {
    if (operation.operation !== 'abandon' || operation.state !== 'pending') continue;
    const params = researchOperations.abandon.params.parse(operation.params);
    const body = researchOperations.abandon.body.parse(operation.body);
    try {
      await session.mutate(operation.label, 'abandon', params, () => body, signal);
    } catch (error) {
      // An unapplied request can outlive its old lease or a late completion. Its
      // confirmed execution identity remains saved; a new body needs fresh authority.
      if (
        !(
          error instanceof ServiceError &&
          ['LEASE_LOST', 'REVISION_CONFLICT', 'INVALID_TRANSITION'].includes(error.code)
        )
      )
        throw error;
    }
  }
}

export async function abandonUnknownTasks(
  session: ResearchSession,
  confirm: ((task: ExecutionRequest['task'], signal: AbortSignal) => Promise<boolean>) | undefined,
  signal: AbortSignal
) {
  let workflow = await session.refresh(signal);
  let abandoned = false;
  if (
    !solvingCommand(workflow.command) ||
    !lanedRevision(workflow.plan.contractRevision) ||
    workflow.status !== 'active'
  )
    return { workflow, abandoned };
  for (const proposed of workflow.tasks) {
    signal.throwIfAborted();
    if (!['solve', 'critique'].includes(proposed.kind) || proposed.state !== 'unknown' || !proposed.execution) continue;
    const execution = proposed.execution;
    const same = (task: ExecutionRequest['task']) =>
      task.state === 'unknown' &&
      task.execution?.executionId === execution.executionId &&
      task.execution.dispatchId === execution.dispatchId;
    let task = await session.currentTask(proposed.id, signal);
    if (!same(task)) continue;
    const confirmed = (await session.entry()).operations?.some((operation) => {
      if (operation.operation !== 'abandon' || operation.params.taskId !== task.id) return false;
      const parsed = researchOperations.abandon.body.safeParse(operation.body);
      return (
        parsed.success &&
        parsed.data.executionId === execution.executionId &&
        parsed.data.dispatchId === execution.dispatchId
      );
    });
    if (!confirmed && !(await confirm?.(task, signal))) continue;
    signal.throwIfAborted();
    // A result can arrive while the participant considers the prompt. Keep it.
    task = await session.currentTask(task.id, signal);
    if (!same(task)) continue;
    try {
      await session.mutate(
        `abandon:${execution.executionId}`,
        'abandon',
        { taskId: task.id },
        async (key) => {
          const authority = await session.authority(signal);
          const current = await session.currentTask(task.id, signal);
          if (!same(current)) throw new ServiceError('INVALID_TRANSITION');
          return {
            ...session.mutation(key),
            workflowRevision: authority.workflowRevision,
            lease: authority.lease,
            taskRevision: current.revision,
            executionId: execution.executionId,
            dispatchId: execution.dispatchId,
            confirmation: abandonConfirmation,
          };
        },
        signal
      );
      abandoned = true;
    } catch (error) {
      if (!(error instanceof ServiceError && ['REVISION_CONFLICT', 'INVALID_TRANSITION'].includes(error.code)))
        throw error;
      if (same(await session.currentTask(task.id, signal))) throw error;
    }
    workflow = await session.refresh(signal);
    if (workflow.status !== 'active') break;
  }
  return { workflow: await session.refresh(signal), abandoned };
}
