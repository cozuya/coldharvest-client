import assert from 'node:assert/strict';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { LegacyCaptureFixture } from './legacy-capture.mts';
import type { ExecutorFactory } from '../../src/workflow/execution.ts';
import type { ExecutionRequest, PreparedExecution, ReturnedResearch } from '../../src/providers/types.ts';
import { LocalUi } from '../../src/ui/local.ts';
import { ResearchUi } from '../../src/ui/research.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';
import { openaiEvents, anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';

export async function researchFixture(
  f: any,
  respond?: (
    request: ExecutionRequest,
    returned: ReturnedResearch,
    signal: AbortSignal
  ) => Promise<{ research: ReturnedResearch; mode?: string } | Response>,
  // Historical setup fixtures use the account's selected credential for admission only.
  providerKey: (provider: 'openai' | 'anthropic') => string | null = () => 'sk-SYNTHETIC-ROUND-abcdef012345'
) {
  const shared = await researchFixtures();
  const calls: PreparedExecution[] = [];
  let output = '';
  const context = {
    invocationCwd: f.scratch,
    commandName: 'ch' as const,
    version: '0.0.0-dev.0',
    profile: LOCAL_DEVELOPMENT,
    env: { XDG_CONFIG_HOME: `${f.scratch}/config-home`, XDG_STATE_HOME: `${f.scratch}/state-home` },
    stdout: {
      write: (text: string) => {
        output += text;
      },
    },
    stderr: {
      write: (text: string) => {
        output += text;
      },
    },
  };
  const factory: ExecutorFactory = (_task, root) => {
    let current: PreparedExecution | undefined;
    const adapter = new LegacyCaptureFixture({
      root,

      response: async ({ signal, submitted }) => {
        assert(current, 'only dispatch may enter the provider');
        const request = current.request;
        assert(providerKey(request.task.model.provider));

        assert(
          f.exchanges.some(
            (exchange: any) =>
              exchange.path.endsWith('/dispatch') &&
              exchange.status === 200 &&
              exchange.body.clientExecutionId === request.executionId
          )
        );
        calls.push(current);
        // The synthetic request has reached the provider; a callback that stops it from here leaves its outcome
        // unknown, not its submission.
        submitted();
        // go-v1.7 resolver: by default a grounded new resolution of the shared synthetic candidate (no difficulty).
        const novelty: any = shared.outputs.find((value) => value.kind === 'novelty');
        const result: any = structuredClone(
          request.task.kind === 'target_resolution'
            ? {
                kind: 'target_resolution',
                outcome: 'resolved',
                candidate: { ...shared.candidate, difficulty: null },
                catalogChoice: null,
                alternatives: [],
                note: null,
                retrieval: novelty.retrieval,
              }
            : shared.outputs.find((value) => value.kind === request.task.kind)
        );
        if (
          [
            'execution-profile-v3',
            'execution-profile-v4',
            'execution-profile-v5',
            'execution-profile-v6',
            'execution-profile-v7',
          ].includes(request.task.profile?.format ?? '') &&
          result.retrieval &&
          result.kind !== 'target_resolution'
        )
          result.retrieval.materialLeads ??= []; // Synthetic v3 response follows the requested evidence grammar.
        if ('problemVersionId' in result) result.problemVersionId = request.task.problemVersionId;
        if (result.kind === 'solve_preparation')
          result.preparedPrompt = 'SYNTHETIC_PRIVATE_SOLVE_PROMPT. Work independently on the supplied target.';
        if (result.kind === 'solve') result.snapshotId = null;
        if (result.kind === 'critique') Object.assign(result, request.task.critiqueTarget);
        const research: ReturnedResearch = {
          result,
          files:
            result.kind === 'solve'
              ? [{ path: 'argument.txt', text: `SYNTHETIC_RESULT_${request.task.model.provider}` }]
              : [],
        };
        const response = (await respond?.(request, research, signal)) ?? { research };
        if (response instanceof Response) return response;
        return streaming(
          sse(
            request.task.model.provider === 'openai'
              ? openaiEvents(request, response.research, response.mode)
              : anthropicEvents(request, response.research, response.mode)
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
  return { factory, calls, context, view: new ResearchUi(new LocalUi(context)), output: () => output };
}
