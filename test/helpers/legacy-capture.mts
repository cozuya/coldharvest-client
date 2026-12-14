// Historical go-v1 workflow tests inject retained evidence at the executor boundary.
// The only source of frames is the test's callback. This fixture has no network or credential accessor.
import { canonicalTransportJson, type ExecutionProfile } from '@coldharvest/contracts/go-v1';
import { ProfileBudget, unavailableUsage } from '../../src/providers/profile-budget.ts';
import { recoverReceipt } from '../../src/providers/receipt.ts';
import { digest, prepareDirectory, savePrepared, saveOutcome, writeExclusive } from '../../src/providers/storage.ts';
import {
  parseResearch,
  requiresRetrieval,
  ProviderError,
  type ExecutionOutcome,
  type ExecutionRequest,
  type PreparedExecution,
  type ProviderEvent,
  type PrivateInputSink,
} from '../../src/providers/types.ts';

interface FrameInput {
  request: ExecutionRequest;
  sequence: number;
  signal: AbortSignal;
  body: Record<string, any>;
  /**
   * The synthetic call reached the provider: its submission is known even if no response follows (a callback
   * that then throws, as a cancelled or lost call does, leaves an unknown outcome of a submitted request).
   */
  submitted: () => void;
}

/** Synthetic archived receipt shape, not an interpretation of a live HTTP status. */
export class ArchivedQuotaResponse extends Response {
  readonly beforeExecution: boolean;
  constructor(status: 402 | 429, beforeExecution: boolean) {
    super(JSON.stringify({ error: { type: 'insufficient_quota', message: 'SYNTHETIC exhaustion' } }), { status });
    this.beforeExecution = beforeExecution;
  }
}

export class LegacyCaptureFixture {
  readonly root: string;
  private readonly response: (input: FrameInput) => Promise<Response>;
  constructor(options: { root: string; response: (input: FrameInput) => Promise<Response> }) {
    this.root = options.root;
    this.response = options.response;
  }
  async checkProfiles(_profiles: readonly ExecutionProfile[], signal: AbortSignal) {
    signal.throwIfAborted();
  }
  cancel(_id: string) {}
  async prepare(request: ExecutionRequest, signal: AbortSignal): Promise<PreparedExecution> {
    signal.throwIfAborted();
    const { directory, release } = await prepareDirectory(this.root, request);
    try {
      const body = {
        model: request.task.model.modelId,
        system: request.system,
        messages: [{ role: 'user', content: request.user }],
      };
      const input = canonicalTransportJson({ body });
      const prepared = {
        directory,
        request,
        input,
        inputSha256: digest(input),
        adapterVersion: 'archived-fixture-v1',
        controls: {},
      };
      await savePrepared(prepared);
      return prepared;
    } finally {
      await release();
    }
  }
  recoverKnown(prepared: PreparedExecution) {
    return recoverReceipt(this.root, prepared);
  }
  async dispatch(
    prepared: PreparedExecution,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>,
    sink?: PrivateInputSink
  ): Promise<ExecutionOutcome> {
    const { request, directory } = prepared;
    const { model } = request.task;
    const budget = request.task.profile ? new ProfileBudget(request.task.profile) : null;
    const identity = {
      executionId: request.executionId,
      taskId: request.task.id,
      requestedModel: model.modelId,
      requestedEffort: model.effort,
      effectiveModel: null as string | null,
      effectiveEffort: null as string | null,
      sessionId: null,
      requestId: null as string | null,
    };
    let body = JSON.parse(prepared.input).body;
    let research: ExecutionOutcome['research'] = null,
      failure: ExecutionOutcome['failure'] = null;
    const tools = new Set<string>();
    const callIds = new Set<string>();
    let successfulRetrieval = false;
    let called = false;
    let rejected = false;
    let responseTerminal = false;
    let detail: string | null = null;
    await writeExclusive(
      directory,
      'dispatch.json',
      canonicalTransportJson({ inputSha256: prepared.inputSha256, startedAt: new Date().toISOString() })
    );
    try {
      await events?.({ kind: 'activity', activity: 'starting', toolCalls: 0 }, signal);
      for (let sequence = 0; sequence < 2; sequence++) {
        responseTerminal = false;
        const input = canonicalTransportJson({ body });
        await writeExclusive(directory, 'submission-' + sequence + '.json', input);
        if (sequence) {
          try {
            await sink?.({ sequence, input, inputSha256: digest(input) }, signal);
          } catch {
            throw new ProviderError('storage');
          }
        }
        // This is an archived capture generator, not a provider route. Do not
        // call the fixture after cancellation or claim an uncalled submission ran.
        signal.throwIfAborted();
        called = true;
        if (budget && sequence === 0) budget.providerSubmission = 'unknown';
        const response = await this.response({
          request,
          body,
          sequence,
          signal,
          submitted: () => {
            if (budget) budget.providerSubmission = 'submitted';
          },
        });
        if (response instanceof ArchivedQuotaResponse && response.beforeExecution && sequence === 0) {
          // This marker is supplied only by the synthetic fixture that constructs
          // a known pre-execution receipt. Ordinary HTTP responses are submitted.
          rejected = true;
          if (budget) budget.providerSubmission = 'not_submitted';
          throw new ProviderError('allowance_exhausted');
        }
        if (budget) budget.providerSubmission = 'submitted';
        if (!response.ok) {
          if (response instanceof ArchivedQuotaResponse) throw new ProviderError('allowance_exhausted');
          throw new ProviderError(response.status === 429 ? 'rate_limited' : 'transport');
        }
        const raw = await response.text();
        let frames: any[];
        try {
          frames = raw
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data: '))
            .map((line) => JSON.parse(line.slice(6)));
          if (!frames.length) throw new Error('empty frame fixture');
        } catch {
          await writeExclusive(directory, 'response-' + sequence + '.pending.sse', raw);
          throw new ProviderError('invalid_output');
        }
        const terminal = frames.find((f) => f.type === 'response.completed')?.response;
        // The opening frame by type: an Anthropic stream may begin with a ping.
        const opening =
          frames.find((f) => f.type === 'message_start')?.message ?? frames.find((f) => f.response)?.response;
        const reportedModel = terminal?.model ?? opening?.model;
        const requestId = terminal?.id ?? opening?.id;
        const delta = frames.find((f) => f.type === 'message_delta');
        const stop = delta?.delta?.stop_reason;
        const completeResponse = !!terminal || frames.some((f) => f.type === 'message_stop');
        responseTerminal = completeResponse && stop !== 'pause_turn';
        identity.effectiveModel = typeof reportedModel === 'string' ? reportedModel : null;
        const effort = terminal?.reasoning?.effort ?? opening?.reasoning?.effort;
        identity.effectiveEffort =
          model.provider === 'openai'
            ? typeof effort === 'string'
              ? effort
              : null
            : identity.effectiveModel
              ? model.effort
              : null;
        identity.requestId = typeof requestId === 'string' ? requestId : null;
        const rollback =
          (identity.effectiveModel !== null && identity.effectiveModel !== model.modelId) ||
          (identity.effectiveEffort !== null && identity.effectiveEffort !== model.effort);
        const blocks = terminal?.output ?? frames.map((frame) => frame.content_block ?? frame.item).filter(Boolean);
        const toolLimit = blocks.some((block: any) => block.content?.error_code === 'max_uses_exceeded');
        // Preserve the bytes before any event callback can fail. Unfinished historical
        // stops retain the exact incomplete capture rather than declaring it publishable.
        const pending = !completeResponse && (rollback || toolLimit);
        await writeExclusive(directory, 'response-' + sequence + (pending ? '.pending.sse' : '.sse'), raw);
        await events?.({ kind: 'identity', identity: { ...identity } }, signal);
        // Every tool call the capture shows is counted, a quarantined one's included: its receipt states them.
        // Only a call whose result or final status the capture shows is completed; the others stay unknown.
        for (const block of blocks) {
          const name =
            block.type === 'web_search_call' ? 'web_search' : block.type === 'server_tool_use' ? block.name : null;
          if (name) {
            const result = blocks.find((b: any) => b.tool_use_id === block.id);
            tools.add(name);
            callIds.add(block.id);
            budget?.start(block.id, name === 'web_fetch' ? 'fetch' : 'search');
            if (!result && block.status !== 'completed' && block.status !== 'failed') continue;
            const failed = block.status === 'failed' || result?.content?.type?.endsWith('_error') === true;
            successfulRetrieval ||= !failed;
            budget?.complete(block.id, failed);
          }
        }
        // As the Claude adapter reports it: the number of calls, not of distinct tools.
        if (callIds.size) await events?.({ kind: 'activity', activity: 'retrieval', toolCalls: callIds.size }, signal);
        if (pending) throw new ProviderError(rollback ? 'model_rollback' : 'tool_limit');
        const tokens = terminal?.usage ?? delta?.usage;
        budget?.totals(
          {
            ...unavailableUsage(),
            inputTokens: 100 * (sequence + 1),
            outputTokens:
              tokens?.output_tokens === undefined ? null : (budget.usage.outputTokens ?? 0) + tokens.output_tokens,
          },
          null,
          'includes_reasoning'
        );
        if (stop === 'pause_turn' && sequence === 0) {
          // A paused response is continued only once it ended and named the pinned model.
          if (!completeResponse) throw new ProviderError('transport');
          if (rollback || identity.effectiveModel === null) throw new ProviderError('model_rollback');
          body = { ...body, messages: [...body.messages, { role: 'assistant', content: blocks }] };
          continue;
        }
        if (stop === 'refusal' || frames.some((f) => f.type === 'response.refusal.delta'))
          throw new ProviderError('refusal');
        // A provider that stopped at the joint cap it enforces stopped at the output budget, even exactly at it.
        // Any other limit the capture already shows crossed is kept.
        if (stop === 'max_tokens')
          throw new ProviderError(
            rollback
              ? 'model_rollback'
              : (budget?.check() ??
                  (budget?.profile.limits.tokenEnforcement === 'provider_cap' ? 'output_budget' : 'output_limit'))
          );
        const tool = frames.find((f) => f.type === 'content_block_start' && f.content_block.name === 'submit_research');
        const encoded = tool
          ? frames.find((f) => f.type === 'content_block_delta' && f.index === tool.index)?.delta.partial_json
          : (frames.find((f) => f.type === 'response.output_text.done')?.text ??
            terminal?.output?.find((item: any) => item.type === 'message')?.content[0]?.text);
        if (!encoded) throw new ProviderError(rollback ? 'model_rollback' : 'invalid_output');
        try {
          research = parseResearch(request, JSON.parse(encoded));
        } catch (error) {
          if (rollback) throw new ProviderError('model_rollback');
          throw error;
        }
        // A complete, valid answer from a mismatched model remains useful
        // evidence, never an accepted result of the pinned route.
        if (rollback) throw new ProviderError('model_rollback');
        // Nor is an answer whose stream never ended, or whose capture never named the model that served it:
        // its text stays as partial evidence.
        if (!responseTerminal) throw new ProviderError('transport');
        if (identity.effectiveModel === null) throw new ProviderError('model_rollback');
        if (requiresRetrieval(request) && !successfulRetrieval) throw new ProviderError('unsupported_capability');
        if (budget && request.task.profile?.limits.maxOutputTokens != null && tokens?.output_tokens == null)
          throw new ProviderError('unsupported_capability');
        break;
      }
    } catch (error) {
      failure = error instanceof ProviderError ? error.kind : signal.aborted ? 'cancelled' : 'transport';
      detail = error instanceof ProviderError ? error.detail : null;
    }
    budget?.finish();
    const breach = budget?.check();
    failure ??= breach ?? null;
    budget?.stopped(failure);
    const outcome: ExecutionOutcome = {
      directory,
      identity,
      state: failure ? (!called || rejected ? 'rejected_before_execution' : 'unknown') : 'returned',
      failure,
      research,
      usage: null,
      ...(detail && { detail }),
      ...(responseTerminal && { responseTerminal: true as const }),
      observedTools: [...tools],
      ...(budget && {
        profile: budget.snapshot(identity.effectiveEffort, identity.effectiveModel ? budget.profile.thinking : null),
        reportedUsage: budget.usage,
      }),
    };
    await saveOutcome(prepared, outcome);
    return outcome;
  }
}
