import { createHash } from 'node:crypto';
import path from 'node:path';
import { readCapture } from '../../providers/storage.ts';
import { recoverCaptures } from '../../providers/receipt.ts';
import type { LaunchExecutionOutcome, LaunchPrepared } from '../../providers/types.ts';
import { sanitizeTerminalText } from '../../text.ts';
import { providerName } from '../../ui/names.ts';

/**
 * #143: provider and account failures of a native publication session. The provider refused the request
 * itself: credit, credentials, model access or a rate limit. These are not usage-measurement faults.
 */
export type PublicationAccountFailure = 'credit' | 'credentials' | 'model' | 'rate_limit';

export function publicationAccountFailure(
  outcome: Pick<LaunchExecutionOutcome, 'failure' | 'detail' | 'state'>
): PublicationAccountFailure | null {
  switch (outcome.failure) {
    case 'allowance_exhausted':
      return 'credit';
    case 'authentication':
      return 'credentials';
    case 'rate_limited':
      return 'rate_limit';
    case 'unsupported_capability':
      return outcome.detail?.includes('model_not_found') ? 'model' : null;
    default:
      return null;
  }
}

/** What the saved native stream proves about how the session ended. */
export interface PublicationSessionEnd {
  /** The session's own well-formed final `result` frame was the last frame of the verified Claude capture. */
  ended: boolean;
  /** The provider's error text from that session, bounded and terminal-safe. Local display only. */
  providerText: string | null;
  /**
   * The final frame reports zero cost and explicit zero token counters, the stream shows no model response,
   * retry or per-model cost, and the ledger has no unaccounted attempt or nonzero aggregate.
   */
  zeroSpend: boolean;
}

const noSessionEnd: PublicationSessionEnd = { ended: false, providerText: null, zeroSpend: false };

function text(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return (
      value
        .map((block) =>
          block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
            ? (block as { text?: unknown }).text
            : null
        )
        .filter((item): item is string => typeof item === 'string')
        .join(' ') || null
    );
  return null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const claudeTokenCounters = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

// Every top-level token counter is reported as an explicit zero, and every nested billing counter is zero.
// A counter-named field proves zero only as the number 0; descriptive fields such as `service_tier` are not
// counters. A structure nested past the inspection depth proves nothing.
const counterKey = /tokens|requests|cost/iu;
function zeroCounters(value: unknown, depth = 0): boolean {
  if (typeof value === 'number') return value === 0;
  if (!value || typeof value !== 'object') return true;
  if (depth > 4) return false;
  return Object.entries(value).every(([key, field]) =>
    counterKey.test(key) && (field === null || typeof field !== 'object') ? field === 0 : zeroCounters(field, depth + 1)
  );
}
function zeroUsage(usage: unknown) {
  const counters = record(usage);
  return !!counters && claudeTokenCounters.every((key) => counters[key] === 0) && zeroCounters(counters);
}

// Claude Code's per-model result: absent, empty, or every model reporting no cost, tokens or searches.
// A model's limits (context window, maximum output) are not usage.
const modelUsageCounters = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'thinkingTokens',
  'webSearchRequests',
  'costUSD',
];
function zeroModelUsage(value: unknown) {
  if (value === undefined) return true;
  const models = record(value);
  return (
    !!models &&
    Object.values(models).every((model) => {
      const fields = record(model);
      return !!fields && modelUsageCounters.every((key) => fields[key] === undefined || fields[key] === 0);
    })
  );
}

// A Claude Code terminal as the native adapter reads one: a known subtype with its error pairing. A
// `success` that is an error is the account-refusal shape (an API error status) or a refused end.
const claudeErrorSubtypes = new Set([
  'error_during_execution',
  'error_max_turns',
  'error_max_budget_usd',
  'error_max_structured_output_retries',
]);
function claudeTerminal(frame: Record<string, unknown>) {
  if (frame.type !== 'result' || typeof frame.is_error !== 'boolean') return false;
  if (frame.subtype === 'success')
    return (
      frame.is_error === false ||
      (Number.isSafeInteger(frame.api_error_status) && (frame.api_error_status as number) >= 400) ||
      frame.stop_reason === 'refusal'
    );
  return typeof frame.subtype === 'string' && claudeErrorSubtypes.has(frame.subtype) && frame.is_error === true;
}

// Ledger reasons that a refusal with no response leaves, and nothing else.
const refusalLedgerReasons = new Set(['no_responses', 'aggregate_only', 'no_response_usage', 'failed_terminal']);

// The provider's own words in a Codex error: its message, or the message of a JSON error body inside it.
function codexErrorText(error: unknown): string | null {
  const message = record(error)?.message;
  if (typeof message !== 'string') return null;
  try {
    const inner = record(record(JSON.parse(message))?.error)?.message;
    if (typeof inner === 'string') return inner;
  } catch {
    // Plain text.
  }
  return message;
}

const bounded = (raw: string | null) => (raw ? sanitizeTerminalText(raw, { maxLength: 300 }).trim() || null : null);

/**
 * Read the verified native capture of a finished session. The provider's error text is read from either
 * harness when the capture is intact. Only a Claude Code capture whose last frame is the session's own
 * well-formed `result` proves the session ended, and only then can it prove zero spend.
 */
export async function publicationSessionEnd(
  prepared: LaunchPrepared,
  outcome: LaunchExecutionOutcome
): Promise<PublicationSessionEnd> {
  const session = outcome.identity.sessionId;
  if (!session) return noSessionEnd;
  try {
    const captures = await recoverCaptures(path.dirname(prepared.directory), prepared);
    const stdout = captures?.find(({ name }) => name === 'stdout.ndjson');
    if (!stdout) return noSessionEnd;
    const bytes = await readCapture(prepared.directory, stdout.name);
    if (bytes.length !== stdout.byteLength || createHash('sha256').update(bytes).digest('hex') !== stdout.sha256)
      return noSessionEnd;
    const frames: Record<string, unknown>[] = [];
    // A line that is not a JSON object leaves the stream unread: it can prove neither an end nor zero spend.
    // As the native capture reader: strict UTF-8 and complete newline-terminated frames.
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return noSessionEnd;
    }
    let unreadable = bytes.length > 0 && bytes.at(-1) !== 0x0a;
    for (const line of decoded.split('\n')) {
      if (!line.trim()) continue;
      let frame: Record<string, unknown> | null = null;
      try {
        frame = record(JSON.parse(line));
      } catch {
        frame = null;
      }
      if (!frame) unreadable = true;
      frames.push(frame ?? {});
    }
    if (prepared.request.task.model.provider === 'openai') {
      // A final error the harness did not retry, or the failed turn's own error, bound to this thread.
      const own = frames.filter((frame) => {
        const params = record(frame.params);
        return params?.threadId === session;
      });
      let raw: string | null = null;
      for (const frame of own) {
        const params = record(frame.params)!;
        if (frame.method === 'error' && params.willRetry !== true) raw = codexErrorText(params.error) ?? raw;
        if (frame.method === 'turn/completed') {
          const turn = record(params.turn);
          if (turn && turn.status !== 'completed') raw = codexErrorText(turn.error) ?? raw;
        }
      }
      return { ended: false, providerText: bounded(raw), zeroSpend: false };
    }
    if (prepared.request.task.model.provider !== 'anthropic') return noSessionEnd;
    const own = frames.filter((frame) => frame.session_id === session);
    const errorFrame = own.findLast((frame) => frame.type === 'assistant' && frame.error);
    const last = frames.at(-1);
    const ended = !unreadable && !!last && last.session_id === session && claudeTerminal(last);
    const errors = Array.isArray(last?.errors)
      ? last.errors.filter((item): item is string => typeof item === 'string').join(' ') || null
      : null;
    const raw =
      (errorFrame && text(record(errorFrame.message)?.content)) ??
      (last?.session_id === session && last.type === 'result' && last.is_error === true
        ? (text(last.result) ?? errors)
        : null);
    const ledger = outcome.profile?.usageLedger;
    const aggregate = ledger?.aggregate;
    const zeroSpend =
      ended &&
      last.is_error === true &&
      last.total_cost_usd === 0 &&
      zeroUsage(last.usage) &&
      zeroModelUsage(last.modelUsage) &&
      outcome.launch?.submitted !== true &&
      ledger?.responses === 0 &&
      ledger.attemptsWithoutUsage === 0 &&
      ledger.unidentifiedResponses === 0 &&
      ledger.compactions === 0 &&
      ledger.reasons.every((reason) => refusalLedgerReasons.has(reason)) &&
      aggregate?.source === 'claude_result' &&
      aggregate.partial === false &&
      [
        aggregate.totals.ordinaryInput,
        aggregate.totals.cacheRead,
        aggregate.totals.cacheWrite,
        aggregate.totals.output,
      ].every((value) => value === 0) &&
      (aggregate.totals.reasoning === null || aggregate.totals.reasoning === 0) &&
      // No model output in any form: an assistant message, a streamed event or a retried request.
      !frames.some(
        (frame) =>
          (frame.type === 'assistant' && !frame.error) ||
          frame.type === 'stream_event' ||
          (frame.type === 'system' && frame.subtype === 'api_retry')
      );
    return { ended, providerText: bounded(raw), zeroSpend };
  } catch {
    return noSessionEnd;
  }
}

/** The plain provider message: what the provider refused, its own words, and what to change. */
export function publicationProviderMessage(
  model: { provider: string; modelId: string; mode: string },
  failure: PublicationAccountFailure,
  providerText: string | null,
  session: 'author' | 'README review' | 'route check'
) {
  const provider = providerName(model.provider);
  const access = model.mode === 'api_key' ? 'API key' : 'subscription';
  const said = providerText ? ': ' + providerText.replace(/[.\s]+$/u, '') : '';
  const other = 'choose the other publication author with --formalizer';
  switch (failure) {
    case 'credit':
      return (
        provider +
        ' rejected the ' +
        access +
        ' for the publication ' +
        session +
        said +
        '. Add credit or wait for the allowance to reset, or ' +
        other +
        '.'
      );
    case 'credentials':
      return (
        provider +
        ' rejected the ' +
        access +
        ' credentials for the publication ' +
        session +
        said +
        '. Sign in again or update the key in setup, or ' +
        other +
        '.'
      );
    case 'model':
      return (
        provider +
        ' does not offer ' +
        model.modelId +
        ' to this ' +
        access +
        ' for the publication ' +
        session +
        said +
        '. Check the model access, or ' +
        other +
        '.'
      );
    case 'rate_limit':
      return provider + ' rate-limited the publication ' + session + said + '. Try again later, or ' + other + '.';
  }
}

/** The next step a stop card shows for a provider or account refusal. */
export const publicationProviderNext =
  'Fix the provider account or choose the other publication author, then run publish again. The saved draft evidence is kept.';
