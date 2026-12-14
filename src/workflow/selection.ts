import type { z } from 'zod';
import { canonicalTransportJson, type workflowSchema } from '@coldharvest/contracts/go-v1';
import { Workspace } from '../persistence/workspace.ts';
import { ServiceError } from '../service/messages.ts';
import type { ExecutionRequest, ProviderEvent } from '../providers/types.ts';
import type { RoundView } from './round.ts';
import type { TaskExecution } from './execution.ts';

export type ResearchWorkflow = z.infer<typeof workflowSchema>;
export type SearchRole = 'scout' | 'novelty';
export type SelectionEvent =
  | {
      kind: 'task';
      role: SearchRole;
      provider: 'openai' | 'anthropic';
      cycle: number;
      allowed: number;
      /** go-v1.7 run/target: one fixed problem, no search cycles. */
      selected?: boolean;
    }
  | { kind: 'activity'; role: SearchRole; activity: Extract<ProviderEvent, { kind: 'activity' }>['activity'] }
  | { kind: 'outcome'; outcome: 'no_target' | 'not_selected' | 'prior_resolution_found' | 'check_incomplete' }
  | { kind: 'limit'; consumed: number; allowed: number }
  | { kind: 'halted'; status: ResearchWorkflow['status']; reason: ResearchWorkflow['pauseReason']; selected?: boolean }
  | { kind: 'resuming'; phase: 'solving' | 'reviewing'; noveltyStanding?: ResearchWorkflow['noveltyStanding'] }
  | { kind: 'novelty_blocked'; noveltyStanding: NonNullable<ResearchWorkflow['noveltyStanding']> }
  | { kind: 'replacement_workspace'; previous: string; next: string }
  | {
      kind: 'selected';
      card: NonNullable<ResearchWorkflow['targetCard']>;
      providers: ('openai' | 'anthropic')[];
      noveltyStanding?: ResearchWorkflow['noveltyStanding'];
    };

export interface SelectionView extends Partial<RoundView> {
  plan?(plan: ResearchWorkflow['plan']): Promise<void>;
  event(event: SelectionEvent): Promise<void>;
  // The terminal adapter returns false without a prompt outside a TTY. There is no
  // equivalent confirmation at target reveal: go already authorized that work.
  continueSearch(signal: AbortSignal): Promise<boolean>;
}

export function taskUserInput(task: ExecutionRequest['task']): string {
  // Exact private instructions/context come from the server artifact. This adds only
  // identity needed by the structured result, never another provider's output.
  return canonicalTransportJson({
    instruction:
      'Carry out the assigned task using the supplied instructions and return the required structured research.',
    kind: task.kind,
    problemVersionId: task.problemVersionId,
    critiqueTarget: task.critiqueTarget,
  });
}

export function noveltyBlocksDispatch(workflow: ResearchWorkflow, task: ExecutionRequest['task']): boolean {
  return (
    !!workflow.noveltyStanding &&
    workflow.noveltyStanding.verdict !== 'check_passed' &&
    ['solve_preparation', 'solve'].includes(task.kind) &&
    ['awaiting_input', 'ready'].includes(task.state) &&
    task.execution === null
  );
}

export async function selectTarget<T>(
  execution: TaskExecution,
  view: SelectionView,
  signal: AbortSignal,
  startSelected: (workspace: Workspace, workflow: ResearchWorkflow, signal: AbortSignal) => Promise<T>
): Promise<{ state: 'selected'; value: T } | { state: 'halted' | 'limit'; workflow: ResearchWorkflow }> {
  const session = execution.transfer.session;
  for (;;) {
    signal.throwIfAborted();
    let workflow = await session.refresh(signal);
    // go searches; a go-v1.7 selected attempt (run, or target after Yes) screens its one fixed problem.
    const selected = workflow.command === 'run' || workflow.command === 'target';
    if (workflow.command !== 'go' && !selected) throw new ServiceError('INVALID_TRANSITION');
    if (selected && workflow.phase === 'resolving') throw new ServiceError('INVALID_TRANSITION');
    if (workflow.status === 'awaiting_search_continue') {
      await view.event({ kind: 'limit', ...workflow.cycles });
      if (!(await view.continueSearch(signal))) return { state: 'limit', workflow };
      signal.throwIfAborted();
      await session.mutate(
        `continue-search:${workflow.cycles.allowed}`,
        'continueSearch',
        { workflowId: workflow.id },
        async (key) => {
          const control = await session.authority(signal);
          const current = (await session.entry()).workflow!;
          if (current.status !== 'awaiting_search_continue' || current.cycles.allowed !== workflow.cycles.allowed)
            throw new ServiceError('REVISION_CONFLICT');
          return { ...session.mutation(key), workflowRevision: control.workflowRevision, lease: control.lease };
        },
        signal
      );
      continue;
    }
    if (workflow.status !== 'active') {
      await view.event({ kind: 'halted', status: workflow.status, reason: workflow.pauseReason, selected });
      return { state: 'halted', workflow };
    }
    // A recheck can retain an earlier target card. Never start preparation/solving
    // from that card while the server is still requiring fresh novelty.
    if (workflow.targetCard && ['preparing', 'solving', 'reviewing'].includes(workflow.phase)) {
      await session.authority(signal);
      const current = (await session.entry()).workflow!;
      // A changed novelty standing always starts over, whatever the revision (a reassessment need not advance it).
      if (current.noveltyStanding?.assessmentId !== workflow.noveltyStanding?.assessmentId) continue;
      if (current.revision !== workflow.revision) {
        // Lease renewal advances the revision on every heartbeat. Decide on the exact state read under authority
        // instead of starting over, which could repeat indefinitely when renewals are as frequent as two reads (#46).
        // A changed phase, status or card still starts over.
        if (
          current.status !== 'active' ||
          current.phase !== workflow.phase ||
          !current.targetCard ||
          current.targetCard.versionId !== workflow.targetCard.versionId
        )
          continue;
        workflow = current;
      }
      if (
        workflow.noveltyStanding &&
        workflow.tasks.some((task) => noveltyBlocksDispatch(workflow, task)) &&
        !workflow.tasks.some(
          (task) =>
            !['returned', 'stopped', 'failed'].includes(task.state) &&
            (task.execution !== null || task.kind === 'critique')
        )
      ) {
        await view.event({ kind: 'novelty_blocked', noveltyStanding: workflow.noveltyStanding });
        return { state: 'halted', workflow };
      }
      if (workflow.phase === 'solving' || workflow.phase === 'reviewing')
        await view.event({ kind: 'resuming', phase: workflow.phase, noveltyStanding: workflow.noveltyStanding });
      else
        await view.event({
          kind: 'selected',
          card: workflow.targetCard!,
          noveltyStanding: workflow.noveltyStanding,
          providers: workflow.plan.models.map((model) => model.provider),
        });
      const workspace = await Workspace.create(session, false, signal);
      const entry = await session.entry();
      if (entry.destination && workspace.root !== entry.destination && entry.retired?.length)
        await view.event({ kind: 'replacement_workspace', previous: entry.destination, next: workspace.root });
      // Mandatory handoff is awaited immediately. The caller connects preparation and
      // the initial round; returning a card is never a request for additional consent.
      return { state: 'selected', value: await startSelected(workspace, workflow, signal) };
    }
    const task = workflow.tasks[0];
    if (
      workflow.tasks.length !== 1 ||
      !task ||
      (task.kind !== 'scout' && task.kind !== 'novelty') ||
      // A selected attempt never scouts a replacement.
      (selected && task.kind !== 'novelty') ||
      task.model.provider !== workflow.plan.settings.preferences.defaultProvider
    )
      throw new ServiceError('INVALID_TRANSITION');
    await view.event({
      kind: 'task',
      role: task.kind,
      provider: task.model.provider,
      cycle: workflow.cycles.consumed,
      allowed: workflow.cycles.allowed,
      selected,
    });
    const role = task.kind;
    await view.task?.(task);
    const result = await execution.execute(task.id, taskUserInput(task), signal, async (event) => {
      // No native text, request identity or tool argument reaches routine terminal output.
      await view.activity?.(task, event);
      if (event.kind === 'activity') await view.event({ kind: 'activity', role, activity: event.activity });
    });
    await view.received?.(task, result.outcome);
    const next = await execution.deliver(result.prepared, result.outcome, signal);
    if (next.status === 'active' && next.tasks.some((value) => value.id === task.id))
      throw new ServiceError('INVALID_TRANSITION'); // No busy polling or repeating an unchanged task.
    const completed = (await session.entry()).operations?.some(
      (operation) =>
        operation.label === `complete:${result.prepared.request.executionId}` &&
        operation.operation === 'complete' &&
        operation.state === 'acknowledged'
    );
    // Delivery can reject an otherwise parsed response (e.g. a private prompt echo).
    // Only an acknowledged scientific completion supports a routine verdict message.
    if (completed && result.outcome.state === 'returned' && !result.outcome.failure) {
      const output = result.outcome.research?.result;
      if (output?.kind === 'novelty' && output.verdict !== 'check_passed')
        await view.event({ kind: 'outcome', outcome: output.verdict });
      else if (output?.kind === 'scout' && ['active', 'awaiting_search_continue'].includes(next.status)) {
        // A policy pause can retain an accepted candidate for this same cycle.
        // Conversely the next cycle can immediately select a different existing target.
        if (output.outcome.kind === 'no_target') await view.event({ kind: 'outcome', outcome: 'no_target' });
        else if (next.cycles.consumed > workflow.cycles.consumed || next.status === 'awaiting_search_continue')
          await view.event({ kind: 'outcome', outcome: 'not_selected' });
      }
    }
    // Only the next server projection advances a cycle, grants a target or pauses.
    // A failed execution/delivery never becomes a fabricated novelty verdict.
  }
}
