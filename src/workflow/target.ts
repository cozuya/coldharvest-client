// go-v1.7 `target`: the participant's own description is resolved into one exact problem statement before any
// screen or solve. Resolver work authorizes nothing downstream: only an explicit Yes on the exact proposal shown
// (its server digest) binds a problem, and then the ordinary selected driver takes over.
import {
  proposalDigest,
  targetRecoveryContractRevisions,
  targetSubmissionLimit,
  type TargetProposal,
} from '@coldharvest/contracts/go-v1';
import { ServiceError } from '../service/messages.ts';
import type { Invocation } from '../persistence/journal.ts';
import type { TaskExecution } from './execution.ts';
import type { ResearchSession } from './session.ts';
import { taskUserInput, type ResearchWorkflow, type SelectionView } from './selection.ts';

export type TargetDecision = 'confirm' | 'revise' | 'decline';
/** go-v1.8 (#46) choices after a failed or uncertain resolver call; `later` leaves the target paused. */
export type TargetRecoveryChoice = 'restart' | 'withdraw' | 'later';
export interface TargetPrompts {
  /** The exact text to submit. Cancelling throws PromptCancelled before anything is sent. */
  text(initialValue: string | undefined, signal: AbortSignal): Promise<string>;
  /** Yes/No/Decline on the proposal just shown; `confirm` is offered only for a resolved proposal. */
  decision(proposal: TargetProposal, options: readonly TargetDecision[], signal: AbortSignal): Promise<TargetDecision>;
  /** go-v1.8: Restart (definite failure only), Withdraw or Later after the resolver call did not produce a proposal. */
  recovery?(
    state: 'failed' | 'unknown',
    options: readonly TargetRecoveryChoice[],
    signal: AbortSignal
  ): Promise<TargetRecoveryChoice>;
}
export interface TargetView extends SelectionView {
  proposal?(proposal: TargetProposal, remaining: number): Promise<void>;
  targetNotice?(message: string): Promise<void>;
  /** Echoes the exact text just typed, before it is sent. */
  submitted?(text: string): Promise<void>;
  /** Absent outside an interactive terminal: the target then waits, unconfirmed, for `resume`. */
  targetPrompts?: TargetPrompts | null;
}

/**
 * The text No restores: the participant's most recently typed description. That is the latest journaled revision in
 * any state (acknowledged, still pending, or refused as stale, whose edits must not be lost across commands), else
 * the first request's text.
 */
export function submittedText(entry: Invocation): string | undefined {
  const revised = entry.operations?.findLast((operation) => operation.operation === 'reviseTarget');
  if (revised) return (revised.body as { text: string }).text;
  return entry.startRequest && 'text' in entry.startRequest ? entry.startRequest.text : undefined;
}

const decisionOperation = { confirm: 'confirmTarget', revise: 'reviseTarget', decline: 'declineTarget' } as const;
const decisionLabel = (decision: TargetDecision, proposalId: string) => `${decision}-target:${proposalId}`;
// Rejections that mean the shown proposal or its revision is no longer current: refresh and show the current one.
const staleCodes = ['CONTENT_CONFLICT', 'INVALID_TRANSITION', 'REVISION_CONFLICT'];

/**
 * Runs resolver tasks and the participant's decisions until a proposal is confirmed (`confirmed`: the attempt now
 * starts its screen) or the target stops without one (`halted`: withdrawn, paused, or waiting for an interactive
 * terminal). Never reached for `go`, `run` or `seed`.
 */
export async function resolveTarget(
  execution: TaskExecution,
  view: TargetView,
  signal: AbortSignal
): Promise<{ state: 'confirmed' } | { state: 'halted'; workflow: ResearchWorkflow }> {
  const session = execution.transfer.session;
  // Text typed for a revision the server refused as stale is offered again instead of being lost.
  let draft: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    const workflow = await session.refresh(signal);
    if (workflow.command !== 'target') throw new ServiceError('INVALID_TRANSITION');
    // A decision whose reply was lost may have been accepted although its proposal is no longer current (an accepted
    // revision advances to new resolver work). Replay each such exact request first: an accepted one returns its
    // frozen receipt, so the text restored by a later No includes it; an unaccepted one is refused and retired.
    const current = workflow.status === 'awaiting_confirmation' ? workflow.selected?.proposal?.id : undefined;
    const orphan = (await session.entry()).operations?.find(
      (operation) =>
        operation.state === 'pending' &&
        Object.values(decisionOperation).includes(operation.operation as never) &&
        operation.label !== decisionLabel('confirm', current ?? '') &&
        operation.label !== decisionLabel('revise', current ?? '') &&
        operation.label !== decisionLabel('decline', current ?? '')
    );
    if (orphan) {
      await replayRetired(orphan.label, orphan.operation as (typeof decisionOperation)[TargetDecision], orphan.params);
      continue;
    }
    if (workflow.phase !== 'resolving') return { state: 'confirmed' };
    // Before Yes only resolver tasks can exist: never a screen, preparation or solve.
    if (workflow.tasks.some((task) => task.kind !== 'target_resolution') || workflow.runId || workflow.targetCard)
      throw new ServiceError('INVALID_RESPONSE');
    if (workflow.status === 'active') {
      // Settled resolver tasks (returned, stopped, abandoned) are history. A definitive rejection before execution
      // stays open: that same task is the one the server lets this command dispatch again.
      const open = workflow.tasks.filter(
        (task) => !['returned', 'stopped', 'abandoned', 'failed'].includes(task.state)
      );
      const task = open[0];
      if (open.length !== 1 || !task || task.model.provider !== workflow.plan.settings.preferences.defaultProvider)
        throw new ServiceError('INVALID_TRANSITION');
      await view.task?.(task);
      const result = await execution.execute(task.id, taskUserInput(task), signal, async (event) => {
        await view.activity?.(task, event);
      });
      await view.received?.(task, result.outcome);
      const next = await execution.deliver(result.prepared, result.outcome, signal);
      // A delivered resolver result always moves the target to a proposal (or a pause); never repeat it here.
      if (next.status === 'active' && next.tasks.some((value) => value.id === task.id && value.state === task.state))
        throw new ServiceError('INVALID_TRANSITION');
      continue;
    }
    if (workflow.status !== 'awaiting_confirmation') {
      await view.event({ kind: 'halted', status: workflow.status, reason: workflow.pauseReason, selected: true });
      return { state: 'halted', workflow };
    }
    const proposal = workflow.selected?.proposal;
    if (!proposal || (await proposalDigest(proposal)) !== proposal.sha256) throw new ServiceError('INVALID_RESPONSE');
    const entry = await session.entry();
    // A decision already sent for this proposal (its reply possibly lost) is replayed exactly, never asked again.
    const sent = (['confirm', 'revise', 'decline'] as const).find((decision) =>
      entry.operations?.some(
        (operation) => operation.label === decisionLabel(decision, proposal.id) && operation.state === 'pending'
      )
    );
    const remaining = targetSubmissionLimit - workflow.selected!.submissions;
    let decision: TargetDecision;
    let text: string | undefined;
    if (sent) {
      decision = sent;
      // A refused replay of a revision keeps its exact journaled text to edit again (never retyped from scratch).
      if (sent === 'revise')
        text = (
          entry.operations!.find(
            (operation) => operation.label === decisionLabel('revise', proposal.id) && operation.state === 'pending'
          )!.body as { text: string }
        ).text;
    } else {
      await view.proposal?.(proposal, remaining);
      const prompts = view.targetPrompts;
      if (!prompts) return { state: 'halted', workflow };
      const options: TargetDecision[] = [
        ...(proposal.outcome === 'resolved' ? (['confirm'] as const) : []),
        ...(remaining > 0 ? (['revise'] as const) : []),
        'decline',
      ];
      decision = await prompts.decision(proposal, options, signal);
      if (!options.includes(decision)) throw new ServiceError('INVALID_REQUEST');
      // Prompt outside the session queue: lease renewal continues while the participant edits.
      if (decision === 'revise') {
        text = await prompts.text(draft ?? submittedText(entry), signal);
        await view.submitted?.(text);
      }
    }
    signal.throwIfAborted();
    try {
      await session.mutate(
        decisionLabel(decision, proposal.id),
        decisionOperation[decision],
        { workflowId: workflow.id },
        async (key) => {
          const control = await session.authority(signal);
          const current = (await session.entry()).workflow!;
          // Never apply a decision to a proposal other than the one the participant saw.
          if (current.status !== 'awaiting_confirmation' || current.selected?.proposal?.id !== proposal.id)
            throw new ServiceError('CONTENT_CONFLICT');
          const base = {
            ...session.mutation(key),
            workflowRevision: control.workflowRevision,
            lease: control.lease,
            proposalId: proposal.id,
          };
          return decision === 'confirm'
            ? { ...base, proposalSha256: proposal.sha256 }
            : decision === 'revise'
              ? { ...base, text: text! }
              : base;
        },
        signal
      );
      draft = undefined;
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      // A replayed request names the lease of the command that sent it. After a takeover the server refuses it;
      // this command's own lease is then checked, and the current proposal is shown again.
      if (sent && error.code === 'LEASE_LOST') await session.authority(signal);
      else if (!staleCodes.includes(error.code)) throw error;
      if (decision === 'revise' && text !== undefined) draft = text;
      await view.targetNotice?.(
        'That choice no longer matched the current proposal, so it was not applied. The current proposal follows.'
      );
    }
  }
  async function replayRetired(
    label: string,
    operation: (typeof decisionOperation)[TargetDecision],
    params: Record<string, unknown>
  ) {
    try {
      await session.mutate(
        label,
        operation,
        params as { workflowId: string },
        () => {
          throw new ServiceError('INVALID_TRANSITION'); // Never built anew: only the journaled request is replayed.
        },
        signal
      );
    } catch (error) {
      // mutate retires a definitively refused request (stale proposal, lease or revision).
      if (!(error instanceof ServiceError) || ![...staleCodes, 'LEASE_LOST'].includes(error.code)) throw error;
    }
  }
}

type RecoveryTask = ResearchWorkflow['tasks'][number];
/**
 * go-v1.8 (#46): a paused `target` whose current resolver call ended without a proposal. A definite failure (its
 * receipt settled the call: task state `stopped`) may be restarted while submissions remain, or withdrawn; an
 * uncertain call (`unknown`) is only withdrawn, never repeated. A rejection before execution is not offered here:
 * resume retries that same uncalled task. go-v1.7 targets keep their behavior (no recovery operations exist).
 */
export function targetRecovery(workflow: ResearchWorkflow): {
  task: RecoveryTask;
  state: 'failed' | 'unknown';
  options: readonly Exclude<TargetRecoveryChoice, 'later'>[];
} | null {
  const [task] = workflow.tasks;
  // #54: a target stopped by a model rollback is recoverable too (the server accepts Restart with the same pinned
  // model, or Withdraw); its resolver may also have been rejected before execution.
  const rolledBack = workflow.status === 'stopped' && workflow.pauseReason === 'model_rollback';
  if (
    workflow.command !== 'target' ||
    !targetRecoveryContractRevisions.includes(workflow.plan.contractRevision ?? '') ||
    workflow.phase !== 'resolving' ||
    (workflow.status !== 'paused' && !rolledBack) ||
    workflow.selected?.proposal ||
    workflow.tasks.length !== 1 ||
    !task ||
    task.kind !== 'target_resolution' ||
    (task.state !== 'stopped' &&
      task.state !== 'failed' &&
      task.state !== 'unknown' &&
      !(rolledBack && task.state === 'rejected_before_execution'))
  )
    return null;
  // go-v1.10 (#54): a settled resolver failure (`failed`) is definite like a go-v1.8/v1.9 interruption (`stopped`).
  const state = task.state === 'unknown' ? 'unknown' : 'failed';
  const restart = state === 'failed' && workflow.selected!.submissions < targetSubmissionLimit;
  return { task, state, options: restart ? ['restart', 'withdraw'] : ['withdraw'] };
}

const recoveryOperation = { restart: 'restartTarget', withdraw: 'withdrawTarget' } as const;
const recoveryLabel = (choice: keyof typeof recoveryOperation, taskId: string) => `${choice}-target:${taskId}`;
/** A recovery choice already journaled for this task (its reply possibly lost); it is replayed, never asked again. */
export function pendingTargetRecovery(entry: Invocation, taskId: string): keyof typeof recoveryOperation | undefined {
  return (['restart', 'withdraw'] as const).find((choice) =>
    entry.operations?.some(
      (operation) => operation.label === recoveryLabel(choice, taskId) && operation.state === 'pending'
    )
  );
}

/**
 * Offers the go-v1.8 recovery choices outside any lease scope (the failed target holds no lease; a restart acquires one
 * for this worker). Returns `none` when nothing applies or no interactive terminal can answer, `later` when the
 * participant leaves the target paused, else the applied choice. A request whose reply was lost is replayed exactly.
 */
export async function recoverTarget(
  session: ResearchSession,
  view: TargetView,
  signal: AbortSignal
): Promise<'none' | 'later' | 'restarted' | 'withdrawn'> {
  for (;;) {
    signal.throwIfAborted();
    const workflow = await session.refresh(signal);
    const recovery = targetRecovery(workflow);
    if (!recovery) return 'none';
    const { task, state } = recovery;
    const entry = await session.entry();
    const workerId = session.workerId ?? entry.workerId;
    // A Restart journaled by an earlier command whose request never applied (the target is still recoverable at this
    // task) names that command's worker, which would receive the new lease. The participant's choice stands: it is
    // retired locally and sent afresh for this worker. A Withdraw names no worker and is replayed exactly.
    const stale = entry.operations?.find(
      (operation) =>
        operation.label === recoveryLabel('restart', task.id) &&
        operation.state === 'pending' &&
        (operation.body as { workerId?: string }).workerId !== workerId
    );
    if (stale)
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        const item = value.operations?.find((operation) => operation.key === stale.key);
        if (item?.state === 'pending') item.state = 'rejected';
      });
    const sent = stale ? 'restart' : pendingTargetRecovery(entry, task.id);
    let choice: keyof typeof recoveryOperation;
    if (sent) choice = sent;
    else {
      const prompts = view.targetPrompts;
      if (!prompts?.recovery) return 'none';
      await view.targetNotice?.(
        state === 'failed'
          ? 'The resolver call failed without a proposal. Restart sends your same description again as a new submission; nothing else is repeated.'
          : 'The resolver call has an uncertain outcome, so it is never repeated. You can withdraw this target, or leave it paused for a late result.'
      );
      const answer = await prompts.recovery(state, [...recovery.options, 'later'], signal);
      if (answer === 'later') return 'later';
      if (!recovery.options.includes(answer)) throw new ServiceError('INVALID_REQUEST');
      choice = answer;
    }
    signal.throwIfAborted();
    try {
      await session.mutate(
        recoveryLabel(choice, task.id),
        recoveryOperation[choice],
        { workflowId: workflow.id },
        async (key) => {
          const current = await session.refresh(signal);
          const again = targetRecovery(current);
          // Never apply a choice to a task or state other than the one the participant saw.
          if (!again || again.task.id !== task.id || !again.options.includes(choice))
            throw new ServiceError('CONTENT_CONFLICT');
          const live = current.lease && Date.parse(current.lease.expiresAt) > Date.now() ? current.lease : null;
          if (live && live.workerId !== workerId) throw new ServiceError('WORKFLOW_ACTIVE');
          const base = {
            ...session.mutation(key),
            workflowRevision: current.revision,
            lease: live ? { workerId: live.workerId, generation: live.generation } : null,
            taskId: task.id,
          };
          return choice === 'restart' ? { ...base, workerId: workerId! } : base;
        },
        signal
      );
    } catch (error) {
      if (!(error instanceof ServiceError) || !staleCodes.includes(error.code)) throw error;
      await view.targetNotice?.(
        'That choice no longer matched the target, so it was not applied. Its current state follows.'
      );
      continue;
    }
    if (choice === 'withdraw') return 'withdrawn';
    // The restart acquired a lease for this worker (never another): later recovery of this invocation names it.
    const restarted = await session.refresh(signal);
    if (restarted.lease?.workerId !== workerId) throw new ServiceError('WORKFLOW_ACTIVE');
    await session.journal.update(session.accountId, session.invocationId, (value) => {
      value.workerId = workerId!;
    });
    return 'restarted';
  }
}
