// Scripted adapter-boundary receipt for the server S04 capacity case: a local
// refusal before any provider request. A real HTTP 429 has been submitted and
// go-v1.4 correctly keeps it unknown; never relabel that as uncalled in fixtures.
import { ProfileBudget, unavailableUsage } from '../../src/providers/profile-budget.ts';
import { saveOutcome } from '../../src/providers/storage.ts';
import type { PreparedExecution, ExecutionOutcome } from '../../src/providers/types.ts';

export async function localCapacity(prepared: PreparedExecution): Promise<ExecutionOutcome> {
  const request = prepared.request;
  const outcome: ExecutionOutcome = {
    identity: {
      executionId: request.executionId,
      taskId: request.task.id,
      requestedModel: request.task.model.modelId,
      requestedEffort: request.task.model.effort,
      effectiveModel: null,
      effectiveEffort: null,
      requestId: null,
      sessionId: null,
    },
    state: 'rejected_before_execution',
    failure: 'allowance_exhausted',
    research: null,
    observedTools: [],
    usage: null,
    directory: prepared.directory,
    profile: new ProfileBudget(request.task.profile!).snapshot(null),
    reportedUsage: unavailableUsage(),
  };
  await saveOutcome(prepared, outcome);
  return outcome;
}
