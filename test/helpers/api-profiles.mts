// Bounded HTTP emulators only; no real provider endpoint is contacted.
import assert from 'node:assert/strict';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { LegacyCaptureFixture } from './legacy-capture.mts';
import type { ExecutorFactory } from '../../src/workflow/execution.ts';
import type { ExecutionRequest, PreparedExecution } from '../../src/providers/types.ts';
import { openaiEvents, anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';

export async function apiProfileFixture(f: any) {
  const shared = await researchFixtures();
  const calls: { request: ExecutionRequest; body: any; sequence: number }[] = [];
  const scenario = {
    pause: false,
    toolCalls: 1,
    outputTokens: 200,
    missingUsage: false,
    finalOnly: false,
    mode: 'success',
    transform: (events: any[]) => events,
  };
  const factory: ExecutorFactory = (_task, root) => {
    let current: PreparedExecution;
    let sequence = 0;
    const adapter = new LegacyCaptureFixture({
      root,

      response: async ({ body }) => {
        const request = current.request;

        assert(
          f.exchanges.some(
            (row: any) =>
              row.path.endsWith('/dispatch') && row.status === 200 && row.body.clientExecutionId === request.executionId
          )
        );
        calls.push({ request, body, sequence });
        const result: any = structuredClone(shared.outputs.find((value) => value.kind === request.task.kind));
        if ('problemVersionId' in result) result.problemVersionId = request.task.problemVersionId;
        if (result.kind === 'solve_preparation')
          result.preparedPrompt = 'SYNTHETIC_PRIVATE_SOLVE_PROMPT. Work independently on the supplied target.';
        if (result.kind === 'solve') result.snapshotId = null;
        if (result.kind === 'critique') Object.assign(result, request.task.critiqueTarget);
        const research = { result, files: [] };
        const events =
          request.task.model.provider === 'openai'
            ? openaiEvents(request, research, scenario.mode, scenario.toolCalls)
            : anthropicEvents(
                request,
                research,
                scenario.pause && sequence === 0 ? 'pause' : scenario.mode,
                sequence,
                scenario.toolCalls
              );
        for (const event of events) {
          const usage =
            event.type === 'response.completed'
              ? event.response.usage
              : event.type === 'message_delta'
                ? event.usage
                : null;
          if (usage) {
            if (scenario.missingUsage) delete usage.output_tokens;
            else usage.output_tokens = scenario.outputTokens;
          }
        }
        const transformed = scenario.transform(events);
        sequence++;
        return streaming(
          sse(
            scenario.finalOnly
              ? transformed.filter((event) => ['response.created', 'response.completed'].includes(event.type))
              : transformed
          )
        );
      },
    });
    return {
      checkProfiles: (...args) => adapter.checkProfiles(...args),
      prepare: (...args) => adapter.prepare(...args),
      async dispatch(prepared, signal, events, sink) {
        current = prepared;
        return adapter.dispatch(prepared, signal, events, sink);
      },
      cancel: (id) => adapter.cancel(id),
      recoverKnown: (prepared) => adapter.recoverKnown(prepared),
    };
  };
  return { factory, scenario, calls, outputs: shared.outputs };
}
