import path from 'node:path';
import { EvidenceStore } from '../persistence/evidence.ts';
import { ServiceError } from '../service/messages.ts';
import { EvidenceTransfer } from './transfer.ts';
import { TaskExecution, type ExecutorFactory } from './execution.ts';
import { ResearchSession } from './session.ts';
import { taskUserInput } from './selection.ts';
import { withLease } from './lease.ts';
import { ResearchInterrupted, retainAfterStop, type ResearchView, type ResearchResult } from './go.ts';

export async function collectResearch(
  session: ResearchSession,
  factory: ExecutorFactory,
  view: ResearchView,
  signal: AbortSignal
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
      view.progress
    ),
    factory
  );
  try {
    return await withLease(session, signal, async (workSignal) => {
      for (;;) {
        workSignal.throwIfAborted();
        const workflow = await session.refresh(workSignal);
        if (workflow.command !== 'seed') throw new ServiceError('INVALID_TRANSITION');
        if (workflow.status !== 'active') {
          await execution.transfer.recover(workSignal);
          return { workflow, workspace: null, files: 0, withheld: 0 };
        }
        const task = workflow.tasks[0];
        if (
          workflow.tasks.length !== 1 ||
          !task ||
          task.kind !== 'quick_screen' ||
          task.model.provider !== workflow.plan.settings.preferences.defaultProvider
        )
          throw new ServiceError('INVALID_TRANSITION');
        await view.collectionCycle(workflow.cycles.consumed, workflow.cycles.allowed);
        await view.task(task);
        const result = await execution.execute(task.id, taskUserInput(task), workSignal, (event) =>
          view.activity(task, event)
        );
        await view.received(task, result.outcome);
        const next = await execution.deliver(result.prepared, result.outcome, workSignal);
        if (next.status === 'active' && next.tasks.some((value) => value.id === task.id))
          throw new ServiceError('INVALID_TRANSITION');
      }
    });
  } catch (error) {
    throw new ResearchInterrupted(error, await retainAfterStop(execution, error, signal.aborted));
  }
}
