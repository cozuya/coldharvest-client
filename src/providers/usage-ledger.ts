// Client #32 (#48 B02): a private, execution-bound ledger of physical provider responses for native harnesses.
//
// One reducer consumes raw harness frames from the retained raw capture (`stdout.ndjson`). The finished execution and
// a recovery after a client restart both replay that capture, so they agree, and a repeated replay never counts a
// response twice. It is accounting evidence only: budget enforcement stays in ProfileBudget.
//
// Rules: each physical response counts once, keyed by its provider identity; missing usage is unavailable, never 0;
// reasoning is a subset of output; cache reads and writes are disjoint from ordinary input; harness aggregates are
// reconciled against the per-response sum and kept beside it, never substituted for it. Whenever the evidence cannot
// support a complete claim, the report says `lower_bound` and names why.
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  canonicalTransportJson,
  usageLedgerObservationSchema,
  type UsageLedgerObservation,
} from '@coldharvest/contracts/go-v1';
import { publishImmutable, settlePublishedFile } from '../persistence/atomic-file.ts';
import { readCapture, readPrivate } from './storage.ts';
import { buildUsageReport, usageReportFile } from './usage-report.ts';
import type { ExecutionIdentity } from './types.ts';

// Same rule as profile-budget's tokenCount (kept local: profile-budget imports this module's types).
const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? (value === 0 ? 0 : value) : null;

export const usageLedgerFormat = 'coldharvest-usage-ledger-v1';
/** The accounting gap of an aggregate above the identified responses (`unattributedBound` can bound it). */
export const aggregateExceedsResponses = 'aggregate_exceeds_responses';
export const usageLedgerFile = 'usage-ledger.json';
export type LedgerHarness = 'codex' | 'claude_code';
export type LedgerAccounting = 'complete' | 'lower_bound' | 'unavailable';
export const ledgerComponents = [
  'input',
  'ordinaryInput',
  'cacheRead',
  'cacheWrite',
  'cacheWrite5m',
  'cacheWrite1h',
  'cacheWrite30m',
  'cacheWrite12h',
  'output',
  'reasoning',
] as const;
export type LedgerComponent = (typeof ledgerComponents)[number];
/** Token counts for one response or a total. `input` is the whole prompt (ordinary + cache read + cache write). */
export type LedgerUsage = Record<LedgerComponent, number | null>;
/** Calls a response issued, from the raw items that preceded its completion (Codex) or its own content (Claude). */
export interface IssuedCalls {
  commands: number;
  emptyPolls: number;
  stdin: number;
  web: number;
  internal: number;
}
// The harness's own counters for one response, as reported (flattened). A key that is absent was not reported; null
// means it was reported but unreadable. Normalized usage is always derived from the merged native counters.
type Native = Record<string, number | null>;
export interface LedgerEntry {
  readonly key: string;
  readonly sequence: number;
  turnId: string | null;
  model: string | null;
  // Reported by the response itself (Claude Code); Codex reports none. Requested settings are never evidence.
  serviceTier: string | null;
  usage: LedgerUsage;
  // Claude: the response was streamed (message_start seen); only its own message_stop can finish it.
  streamed: boolean;
  // The harness reported this response finished (Codex completion, Claude message_stop).
  finished: boolean;
  // The reported counters contradict each other (for example cache counts above the prompt).
  inconsistent: boolean;
  // Finished (or, for an unstreamed Claude message, settled by a successful result), consistent, and with every core
  // component (prompt, cache read, cache write, output) known.
  complete: boolean;
  // Identical repeats (replayed frames, reconnects) and streamed growth of the same response.
  duplicates: number;
  revisions: number;
  // A repeated completion reported a different value for a counter: kept as the largest, flagged for review.
  conflict: boolean;
  calls: IssuedCalls;
  // An amount the harness attached to this response (Codex usageMetadata.amount), kept verbatim and uninterpreted:
  // its unit and meaning are undocumented, so it is never presented as a charge or an estimate.
  reportedAmount: string | null;
}
export interface LedgerReport {
  readonly role?: 'helper';
  readonly format: typeof usageLedgerFormat;
  readonly harness: LedgerHarness;
  readonly responses: readonly LedgerEntry[];
  // Retried or failed requests with no completion: their usage is unknown, so totals are a lower bound.
  readonly attemptsWithoutUsage: number;
  // Calls streamed by attempts that then failed: never attributed to a later response.
  readonly failedAttemptCalls: IssuedCalls;
  // Recognized completion frames whose response identity was missing or unusable: counted (per frame, since they
  // cannot be deduplicated), never silently dropped.
  readonly unidentifiedResponses: number;
  // Calls streamed before an unidentified Codex completion: kept, never attributed to another response.
  readonly unidentifiedResponseCalls: IssuedCalls;
  // Models the harness announced switching to (Codex reroute / safety-buffering notices), including notices received
  // while the process drained. Optional: ledgers written before this field omit it.
  readonly announcedModels?: readonly string[];
  readonly compactions: number;
  // Calls observed after the last completed response (a response cut off before completion).
  readonly unattributedCalls: IssuedCalls;
  readonly terminal: boolean;
  // Per component, the sum over responses that reported it; null when none did.
  readonly totals: LedgerUsage;
  // Components some, but not all, responses reported: their totals are lower bounds.
  readonly partialComponents: readonly LedgerComponent[];
  readonly accounting: LedgerAccounting;
  readonly reasons: readonly string[];
  // The harness's own aggregate. `partial` names components some reporting model omitted: those are lower bounds.
  readonly aggregate: {
    readonly source: 'codex_thread_total' | 'claude_result';
    readonly usage: LedgerUsage;
    readonly partial: readonly LedgerComponent[];
    /**
     * The models the harness's aggregate reports usage for (Claude Code's per-model result), sorted. Present
     * only when it named at least one and every name is a plain model id: whatever the aggregate counts
     * beyond the identified responses ran on one of these. Absent in a ledger written before this field.
     */
    readonly models?: readonly string[];
    /**
     * The web searches the harness's aggregate reports (Claude Code's per-model `webSearchRequests`, summed).
     * Present only when every reporting model stated a count: a helper request can run several searches the
     * stream shows as one tool call, and each has its own fee.
     */
    readonly webSearchRequests?: number;
  } | null;
  // aggregate − per-response sum, per component; null where either side is unavailable.
  readonly difference: LedgerUsage | null;
  readonly capture?: { readonly complete: boolean; readonly frames: number };
}

const empty = (): LedgerUsage =>
  Object.fromEntries(ledgerComponents.map((key) => [key, null])) as unknown as LedgerUsage;
const noCalls = (): IssuedCalls => ({ commands: 0, emptyPolls: 0, stdin: 0, web: 0, internal: 0 });
const addCalls = (a: IssuedCalls, b: IssuedCalls): IssuedCalls => ({
  commands: a.commands + b.commands,
  emptyPolls: a.emptyPolls + b.emptyPolls,
  stdin: a.stdin + b.stdin,
  web: a.web + b.web,
  internal: a.internal + b.internal,
});
const anyCalls = (calls: IssuedCalls) => Object.values(calls).some((count) => count > 0);
const identity = /^[A-Za-z0-9._:-]{1,200}$/;
const asRecord = (value: unknown): Record<string, any> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
const add = (a: number | null, b: number | null) =>
  a === null || b === null || !Number.isSafeInteger(a + b) ? null : a + b;
const subtract = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);
const core: readonly LedgerComponent[] = ['input', 'cacheRead', 'cacheWrite', 'output'];
// Components whose aggregate exceeding the per-response sum proves unobserved consumption.
const reconciled: readonly LedgerComponent[] = [
  'input',
  'ordinaryInput',
  'cacheRead',
  'cacheWrite',
  'output',
  'reasoning',
];

const codexKeys = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
  // #67 H07: the cache-write lifetime split, from the response's own usage metadata (`codexWriteSplit`).
  'cacheWrite30mTokens',
  'cacheWrite12hTokens',
] as const;
/**
 * #67 H07: Codex reports its cache writes split by lifetime only in the response's usage metadata, as the
 * provider returned it (`input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens`).
 * They are added beside the harness's own counters; a split that is absent stays unknown.
 */
function codexWriteSplit(usage: unknown, metadata: unknown): unknown {
  const counters = asRecord(usage);
  const split = asRecord(
    asRecord(asRecord(asRecord(metadata)?.metadata)?.input_tokens_details)?.cache_write_tokens_details
  );
  if (!counters || !split) return usage;
  return { ...counters, cacheWrite30mTokens: split.ttl_30m_tokens, cacheWrite12hTokens: split.ttl_12h_tokens };
}
const claudeKeys = [
  'input_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'output_tokens',
  'ephemeral_5m_input_tokens',
  'ephemeral_1h_input_tokens',
] as const;
/** The reported counters of one usage object, flattened; unreported keys are omitted. */
function nativeCounters(harness: LedgerHarness, value: unknown): Native | null {
  const usage = asRecord(value);
  if (!usage) return null;
  const flat: Record<string, unknown> =
    harness === 'codex' ? usage : { ...usage, ...(asRecord(usage.cache_creation) ?? {}) };
  const native: Native = {};
  for (const key of harness === 'codex' ? codexKeys : claudeKeys)
    if (key in flat && flat[key] !== undefined) native[key] = tokenCount(flat[key]);
  return native;
}
/** Normalized components and whether the counters contradict each other. */
function normalize(harness: LedgerHarness, native: Native): { usage: LedgerUsage; inconsistent: boolean } {
  const get = (key: string) => native[key] ?? null;
  if (harness === 'codex') {
    // OpenAI-style: inputTokens includes cached reads and cache writes. Older harnesses omit
    // cacheWriteInputTokens (their schema defaults it to 0): unavailable, not zero.
    const input = get('inputTokens');
    const read = get('cachedInputTokens');
    const write = get('cacheWriteInputTokens');
    const output = get('outputTokens');
    const reasoning = get('reasoningOutputTokens');
    const short = get('cacheWrite30mTokens');
    const long = get('cacheWrite12hTokens');
    // A split that does not add up to the writes is not used: the lifetime stays unknown (a priced range).
    const split = short !== null && long !== null && write !== null && short + long === write;
    const ordinary = subtract(subtract(input, read), write);
    const overRead = input !== null && read !== null && read > input;
    return {
      usage: {
        ...empty(),
        input,
        ordinaryInput: ordinary !== null && ordinary >= 0 ? ordinary : null,
        cacheRead: read,
        cacheWrite: write,
        cacheWrite30m: split ? short : null,
        cacheWrite12h: split ? long : null,
        output,
        // Reasoning is part of output; a report claiming more reasoning than output is not a valid subset.
        reasoning: reasoning !== null && output !== null && reasoning > output ? null : reasoning,
      },
      inconsistent:
        overRead ||
        (ordinary !== null && ordinary < 0) ||
        (reasoning !== null && output !== null && reasoning > output),
    };
  }
  // Anthropic-style: input_tokens excludes cache reads and cache writes (disjoint components).
  const ordinary = get('input_tokens');
  const read = get('cache_read_input_tokens');
  const write = get('cache_creation_input_tokens');
  const short = get('ephemeral_5m_input_tokens');
  const long = get('ephemeral_1h_input_tokens');
  const split = short !== null && long !== null && write !== null;
  const consistent = split && short + long === write;
  return {
    usage: {
      ...empty(),
      input: add(add(ordinary, read), write),
      ordinaryInput: ordinary,
      cacheRead: read,
      cacheWrite: write,
      cacheWrite5m: consistent ? short : null,
      cacheWrite1h: consistent ? long : null,
      output: get('output_tokens'),
      // Claude Code reports thinking inside output tokens without a per-message split.
      reasoning: null,
    },
    inconsistent: split && !consistent,
  };
}
/** OpenAI-style breakdown (Codex) of one usage object. */
export const codexUsage = (value: unknown): LedgerUsage | null => {
  const native = nativeCounters('codex', value);
  return native ? normalize('codex', native).usage : null;
};
/** Anthropic-style usage (Claude Code) of one usage object. */
export const claudeUsage = (value: unknown): LedgerUsage | null => {
  const native = nativeCounters('claude_code', value);
  return native ? normalize('claude_code', native).usage : null;
};

interface State {
  entry: LedgerEntry;
  native: Native;
}

export class UsageLedger {
  readonly harness: LedgerHarness;
  private readonly entries = new Map<string, State>();
  private sequence = 0;
  private pending = noCalls();
  private failedAttemptCalls = noCalls();
  private attemptsWithoutUsage = 0;
  private unidentifiedResponses = 0;
  private unidentifiedResponseCalls = noCalls();
  private readonly announcedModels = new Set<string>();
  private unreadable = 0;
  private compactions = 0;
  private readonly compactionItems = new Set<string>();
  private terminal = false;
  // The turn ended unsuccessfully: a request may have been cut off without reporting its usage.
  private failedTerminal = false;
  private aggregate: LedgerReport['aggregate'] = null;
  private streaming: string | null = null;
  private readonly claudeCalls = new Map<string, Set<string>>();
  private readonly codexCalls = new Set<string>();

  constructor(harness: LedgerHarness) {
    this.harness = harness;
  }

  /** One raw harness frame (a parsed stdout line). Unknown frames are ignored; none can throw. */
  observe(frame: unknown): void {
    const message = asRecord(frame);
    if (!message) return;
    try {
      if (this.harness === 'codex') this.codex(message);
      else this.claude(message);
    } catch {
      // Accounting must never interrupt research; an unreadable frame only weakens the accounting claim.
      this.unreadable++;
    }
  }

  // Merge one report of a response's counters; normalization is always recomputed from the merged counters so that
  // derived components never go stale. A completion (Codex) is final: any different repeat is a conflict. Streamed
  // usage (Claude) grows until the message stops: each counter keeps its largest value. Claude Code's assistant frames
  // carry the usage snapshot of the moment a content block ended, so a smaller repeat is a stale snapshot; a larger
  // value after message_stop contradicts the finished response and is a conflict.
  private observeResponse(key: string, usage: unknown, accumulate: boolean): LedgerEntry {
    const reported = nativeCounters(this.harness, usage) ?? {};
    let state = this.entries.get(key);
    if (!state) {
      state = {
        native: {},
        entry: {
          key,
          sequence: ++this.sequence,
          turnId: null,
          model: null,
          serviceTier: null,
          usage: empty(),
          streamed: false,
          finished: false,
          inconsistent: false,
          complete: false,
          duplicates: 0,
          revisions: 0,
          conflict: false,
          calls: noCalls(),
          reportedAmount: null,
        },
      };
      this.entries.set(key, state);
    } else if (Object.entries(reported).every(([name, value]) => value === null || state!.native[name] === value))
      state.entry.duplicates++;
    else if (accumulate) state.entry.revisions++;
    const growing = accumulate && !state.entry.finished;
    for (const [name, value] of Object.entries(reported)) {
      const before = state.native[name];
      if (before === undefined || before === null) state.native[name] = value;
      else if (value !== null && value !== before) {
        if (!accumulate || (value > before && !growing)) state.entry.conflict = true;
        state.native[name] = Math.max(before, value);
      }
    }
    const { usage: normalized, inconsistent } = normalize(this.harness, state.native);
    state.entry.usage = normalized;
    state.entry.inconsistent = inconsistent;
    return state.entry;
  }

  private codex(message: Record<string, any>): void {
    if (typeof message.method !== 'string' || message.id !== undefined) return;
    const params = asRecord(message.params) ?? {};
    switch (message.method) {
      case 'rawResponse/completed': {
        if (typeof params.responseId !== 'string' || !identity.test(params.responseId)) {
          // A physical response happened, but it cannot be keyed: counted, and the totals are a lower bound.
          this.unidentifiedResponses++;
          this.unidentifiedResponseCalls = addCalls(this.unidentifiedResponseCalls, this.pending);
          this.pending = noCalls();
          return;
        }
        const thread = typeof params.threadId === 'string' ? params.threadId : '';
        const key = `codex:${thread}:${params.responseId}`;
        const fresh = !this.entries.has(key);
        const entry = this.observeResponse(key, codexWriteSplit(params.usage, params.usageMetadata), false);
        entry.finished = true;
        if (typeof params.turnId === 'string') entry.turnId ??= params.turnId;
        const amount = asRecord(params.usageMetadata)?.amount;
        if (typeof amount === 'string' && /^[0-9A-Za-z.:_ -]{1,64}$/.test(amount)) entry.reportedAmount ??= amount;
        // Items streamed before this completion belong to it; a replayed completion attributes nothing new.
        if (fresh) {
          entry.calls = this.pending;
          this.pending = noCalls();
        }
        return;
      }
      case 'rawResponseItem/completed': {
        const item = asRecord(params.item);
        if (!item) return;
        const id = typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : null;
        if (id && this.codexCalls.has(id)) return;
        if (item.type === 'function_call' && ['exec_command', 'write_stdin'].includes(item.name)) {
          if (id) this.codexCalls.add(id);
          if (item.name === 'exec_command') this.pending.commands++;
          else {
            let chars: unknown = '';
            try {
              chars = asRecord(JSON.parse(String(item.arguments)))?.chars ?? '';
            } catch {}
            if (typeof chars === 'string' && chars.length) this.pending.stdin++;
            else this.pending.emptyPolls++;
          }
        } else if (item.type === 'web_search_call' || (item.type === 'function_call' && item.namespace === 'web')) {
          if (id) this.codexCalls.add(id);
          this.pending.web++;
        } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
          if (id) this.codexCalls.add(id);
          this.pending.internal++;
        }
        return;
      }
      case 'model/rerouted':
      case 'model/safetyBuffering/updated': {
        const announced = message.method === 'model/rerouted' ? params.toModel : params.model;
        if (typeof announced === 'string' && identity.test(announced) && this.announcedModels.size < 16)
          this.announcedModels.add(announced);
        // An unreadable announcement still proves a model change.
        else if (message.method === 'model/rerouted') this.announcedModels.add('unidentified');
        return;
      }
      case 'thread/tokenUsage/updated': {
        const usage = codexUsage(asRecord(params.tokenUsage)?.total);
        // Thread totals are cumulative: the latest report with any usable counter is the harness's own aggregate.
        if (usage && ledgerComponents.some((field) => usage[field] !== null))
          this.aggregate = { source: 'codex_thread_total', usage, partial: [] };
        return;
      }
      case 'item/started': {
        // #42: a built-in search run inside code mode reports no raw call, only its `webSearch` item. Its start
        // precedes the response that reads the result. Raw and direct calls share the item's id, so none counts twice.
        const item = asRecord(params.item);
        if (item?.type === 'webSearch' && typeof item.id === 'string' && !this.codexCalls.has(item.id)) {
          this.codexCalls.add(item.id);
          this.pending.web++;
        }
        return;
      }
      case 'item/completed': {
        const item = asRecord(params.item);
        if (item?.type === 'contextCompaction' && typeof item.id === 'string' && !this.compactionItems.has(item.id)) {
          this.compactionItems.add(item.id);
          this.compactions++;
        }
        return;
      }
      case 'error':
        // A failed request, retried or not, may have consumed tokens without a completion to report them. Calls it
        // streamed before failing belong to that failed attempt, never to the next response.
        this.attemptsWithoutUsage++;
        this.failedAttemptCalls = addCalls(this.failedAttemptCalls, this.pending);
        this.pending = noCalls();
        return;
      case 'turn/completed':
        this.terminal = true;
        if (asRecord(params.turn)?.status !== 'completed') this.failedTerminal = true;
        return;
      default:
        return;
    }
  }

  private claude(message: Record<string, any>): void {
    const observeMessage = (value: unknown, usage: unknown) => {
      const body = asRecord(value);
      if (!body) return null;
      if (typeof body.id !== 'string' || !identity.test(body.id)) {
        this.unidentifiedResponses++;
        return null;
      }
      const entry = this.observeResponse(`claude:${body.id}`, usage, true);
      if (typeof body.model === 'string') entry.model ??= body.model;
      const tier = asRecord(usage)?.service_tier;
      if (typeof tier === 'string') entry.serviceTier ??= tier;
      return entry;
    };
    // A tool call belongs to its message, whether seen in a streamed content block or the assembled assistant frame.
    const observeCall = (entry: LedgerEntry, block: unknown) => {
      const call = asRecord(block);
      if (call?.type !== 'tool_use' || typeof call.id !== 'string') return;
      const seen = this.claudeCalls.get(entry.key) ?? new Set<string>();
      this.claudeCalls.set(entry.key, seen);
      if (seen.has(call.id)) return;
      seen.add(call.id);
      if (call.name === 'Bash') entry.calls.commands++;
      else if (['WebSearch', 'WebFetch'].includes(call.name)) entry.calls.web++;
      else entry.calls.internal++;
    };
    if (message.type === 'assistant' && !message.error) {
      const body = asRecord(message.message);
      const entry = observeMessage(body, body?.usage);
      if (!entry || !Array.isArray(body?.content)) return;
      for (const block of body.content) observeCall(entry, block);
    } else if (message.type === 'stream_event') {
      const event = asRecord(message.event);
      if (event?.type === 'content_block_start' && this.streaming) {
        const state = this.entries.get(this.streaming);
        if (state) observeCall(state.entry, event.content_block);
      } else if (event?.type === 'message_start') {
        const body = asRecord(event.message);
        const entry = observeMessage(body, body?.usage);
        if (entry) entry.streamed = true;
        this.streaming = entry?.key ?? null;
      } else if (event?.type === 'message_delta' && this.streaming)
        this.observeResponse(this.streaming, event.usage, true);
      else if (event?.type === 'message_stop') {
        const state = this.streaming ? this.entries.get(this.streaming) : undefined;
        if (state) state.entry.finished = true;
        this.streaming = null;
      }
    } else if (message.type === 'system' && message.subtype === 'compact_boundary') this.compactions++;
    else if (message.type === 'system' && message.subtype === 'api_retry') this.attemptsWithoutUsage++;
    else if (message.type === 'result') {
      this.terminal = true;
      if (message.subtype !== 'success' || message.is_error !== false) this.failedTerminal = true;
      const reported = Object.entries(asRecord(message.modelUsage) ?? {});
      const models = reported
        .map(([, value]) => asRecord(value))
        .filter((value): value is Record<string, any> => !!value);
      // Named only when every entry is a usage record under a plain model id: a partial list would not bound
      // which models ran.
      const names =
        reported.length > 0 &&
        models.length === reported.length &&
        reported.every(([name]) => /^[A-Za-z0-9._:-]{1,200}$/.test(name))
          ? reported.map(([name]) => name).sort()
          : null;
      const searched = models.map((model) => tokenCount(model.webSearchRequests));
      const webSearchRequests =
        models.length > 0 && searched.every((count): count is number => count !== null)
          ? searched.reduce((total, count) => total + count, 0)
          : null;
      // Per counter, the sum over the models that reported it. A model omitting a counter cannot erase the others'
      // proven consumption: that sum is kept as a lower bound and named partial.
      const partial = new Set<LedgerComponent>();
      const sum = (key: string, field: LedgerComponent) => {
        const known = models.map((model) => tokenCount(model[key])).filter((value): value is number => value !== null);
        if (known.length && known.length < models.length) partial.add(field);
        return known.length ? known.reduce<number | null>((total, value) => add(total, value), 0) : null;
      };
      const ordinaryInput = sum('inputTokens', 'ordinaryInput');
      const read = sum('cacheReadInputTokens', 'cacheRead');
      const write = sum('cacheCreationInputTokens', 'cacheWrite');
      const perModel: LedgerUsage = {
        ...empty(),
        input: add(add(ordinaryInput, read), write),
        ordinaryInput,
        cacheRead: read,
        cacheWrite: write,
        output: sum('outputTokens', 'output'),
      };
      if (['ordinaryInput', 'cacheRead', 'cacheWrite'].some((field) => partial.has(field as LedgerComponent)))
        partial.add('input');
      // The per-model counters and the top-level usage are overlapping reports of the same run, never added together.
      // Each is a lower bound of what the harness saw, so the aggregate keeps the larger known value per component.
      const topLevel = claudeUsage(message.usage) ?? empty();
      const usage = empty();
      for (const field of ledgerComponents) {
        const a = perModel[field];
        const b = topLevel[field];
        usage[field] = a === null ? b : b === null ? a : Math.max(a, b);
        // A complete top-level value at least as large settles a partial per-model sum.
        if (partial.has(field) && b !== null && a !== null && b >= a) partial.delete(field);
      }
      if (ledgerComponents.some((field) => usage[field] !== null))
        this.aggregate = {
          source: 'claude_result',
          usage,
          partial: ledgerComponents.filter((field) => partial.has(field) && usage[field] !== null),
          ...(names ? { models: names } : {}),
          ...(webSearchRequests !== null && Number.isSafeInteger(webSearchRequests) ? { webSearchRequests } : {}),
        };
    }
  }

  report(capture?: LedgerReport['capture']): LedgerReport {
    // An unstreamed Claude message (assistant frames only) is settled by a successful terminal result. A streamed
    // message is finished only by its own message_stop.
    const settled = this.harness === 'claude_code' && this.terminal && !this.failedTerminal;
    const responses = [...this.entries.values()]
      .map(({ entry }) => entry)
      .sort((a, b) => a.sequence - b.sequence)
      .map((entry) => ({
        ...entry,
        usage: { ...entry.usage },
        calls: { ...entry.calls },
        complete:
          (entry.finished || (settled && !entry.streamed)) &&
          !entry.inconsistent &&
          core.every((field) => entry.usage[field] !== null),
      }));
    const totals = empty();
    const partialComponents: LedgerComponent[] = [];
    for (const field of ledgerComponents) {
      const known = responses.map((entry) => entry.usage[field]).filter((value): value is number => value !== null);
      totals[field] = known.length ? known.reduce<number | null>((sum, value) => add(sum, value), 0) : null;
      if (known.length && known.length < responses.length) partialComponents.push(field);
    }
    const reasons: string[] = [];
    // Response identities without any usable counter still leave the usage itself unavailable.
    const observed = ledgerComponents.some((field) => totals[field] !== null);
    if (!responses.length) reasons.push(this.aggregate ? 'aggregate_only' : 'no_responses');
    else if (!observed) reasons.push('no_response_usage');
    if (responses.some((entry) => !entry.complete)) reasons.push('incomplete_response_usage');
    if (responses.some((entry) => entry.inconsistent)) reasons.push('inconsistent_breakdown');
    if (this.unidentifiedResponses) reasons.push('unidentified_responses');
    // A compaction request has no response identity, and harness totals are not known to include it (the incident
    // behind client #32 showed thread totals omitting requests). Its consumption cannot be verified: lower bound.
    if (this.compactions) reasons.push('compaction_usage_unverified');
    if (this.attemptsWithoutUsage) reasons.push('attempts_without_usage');
    if (!this.terminal) reasons.push('no_terminal');
    if (this.failedTerminal) reasons.push('failed_terminal');
    if (capture && !capture.complete) reasons.push('capture_incomplete');
    if (responses.some((entry) => entry.conflict)) reasons.push('conflicting_repeats');
    if (this.unreadable) reasons.push('unreadable_frames');
    const difference = this.aggregate && responses.length ? empty() : null;
    if (difference && this.aggregate)
      for (const field of ledgerComponents) difference[field] = subtract(this.aggregate.usage[field], totals[field]);
    // An aggregate above the per-response sum names requests without response identity (for example
    // compaction or helper calls): the sum is then only a lower bound. A smaller aggregate is retained as a
    // discrepancy; it cannot remove responses that were each observed.
    if (difference && reconciled.some((field) => (difference[field] ?? 0) > 0)) reasons.push(aggregateExceedsResponses);
    // A partial aggregate subtotal (some reporting model omitted a counter) cannot show that every request was
    // represented, even when it falls below the per-response sum.
    if (this.aggregate?.partial.length) reasons.push('partial_aggregate');
    if (anyCalls(this.pending)) reasons.push('calls_without_completed_response');
    return {
      format: usageLedgerFormat,
      harness: this.harness,
      responses,
      attemptsWithoutUsage: this.attemptsWithoutUsage,
      failedAttemptCalls: { ...this.failedAttemptCalls },
      unidentifiedResponses: this.unidentifiedResponses,
      unidentifiedResponseCalls: { ...this.unidentifiedResponseCalls },
      announcedModels: [...this.announcedModels].sort(),
      compactions: this.compactions,
      unattributedCalls: { ...this.pending },
      terminal: this.terminal,
      totals,
      partialComponents,
      accounting: !observed ? 'unavailable' : reasons.length ? 'lower_bound' : 'complete',
      reasons,
      aggregate: this.aggregate
        ? {
            source: this.aggregate.source,
            usage: { ...this.aggregate.usage },
            partial: [...this.aggregate.partial],
            ...(this.aggregate.models ? { models: [...this.aggregate.models] } : {}),
            ...(this.aggregate.webSearchRequests !== undefined
              ? { webSearchRequests: this.aggregate.webSearchRequests }
              : {}),
          }
        : null,
      difference,
      ...(capture ? { capture: { ...capture } } : {}),
    };
  }
}

/**
 * Rebuild a ledger from a retained raw capture (`stdout.ndjson`), for recovery after a client restart and for the
 * final private record. Read with the same private-file checks as every capture. Idempotent: replaying the same
 * capture yields the same report. A missing or unreadable capture is unavailable; a cut or malformed line marks the
 * capture incomplete.
 */
export async function replayUsageLedger(directory: string, harness: LedgerHarness): Promise<LedgerReport> {
  return (await replay(directory, harness)).report;
}
/** One replay of a retained capture, with whether the capture could be read at all. */
export interface CaptureReplay {
  readonly report: LedgerReport;
  readonly read: boolean;
}
/**
 * The replay a go-v1.9 receipt states and the private ledger then publishes (one read of the closed capture, so both
 * describe the same frames). `read` is false when the capture could not be read back.
 */
export function replayCapture(directory: string, harness: LedgerHarness): Promise<CaptureReplay> {
  return replay(directory, harness);
}
async function replay(
  directory: string,
  harness: LedgerHarness,
  observe?: (frame: unknown) => void,
  expectedCapture?: { sha256: string; byteLength: number }
): Promise<CaptureReplay> {
  const ledger = new UsageLedger(harness);
  let bytes: Buffer;
  try {
    bytes = await readCapture(directory, 'stdout.ndjson');
    if (
      expectedCapture &&
      (bytes.length !== expectedCapture.byteLength ||
        createHash('sha256').update(bytes).digest('hex') !== expectedCapture.sha256)
    )
      return { report: ledger.report({ complete: false, frames: 0 }), read: false };
  } catch {
    return { report: ledger.report({ complete: false, frames: 0 }), read: false };
  }
  // A capture that does not end in a newline was cut off inside its last frame.
  let complete = bytes.length === 0 || bytes[bytes.length - 1] === 10;
  let frames = 0;
  let start = 0;
  while (start < bytes.length) {
    let end = bytes.indexOf(10, start);
    if (end === -1) end = bytes.length;
    const line = bytes.subarray(start, end);
    start = end + 1;
    if (!line.length) continue;
    try {
      const frame: unknown = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(line));
      observe?.(frame);
      ledger.observe(frame);
      frames++;
    } catch {
      complete = false;
    }
  }
  return { report: ledger.report({ complete, frames }), read: true };
}

/** Recover a missing adapter terminal only from its exact closed native capture and matching ledger. */
export async function capturedUsageMatchesExecution(
  directory: string,
  harness: LedgerHarness,
  identity: ExecutionIdentity,
  expectedCapture: { sha256: string; byteLength: number }
): Promise<boolean> {
  if (!identity.sessionId || !identity.requestId) return false;
  let valid = true;
  let terminals = 0;
  let lastAssistant: string | null = null;
  const { report, read } = await replay(
    directory,
    harness,
    (frame) => {
      const message = asRecord(frame);
      if (!message) return;
      if (harness === 'codex') {
        const params = asRecord(message.params);
        if (
          terminals !== 0 &&
          typeof message.method === 'string' &&
          /^(?:turn\/started|item\/|rawResponse(?:Item)?\/)/u.test(message.method)
        )
          valid = false;
        if (params?.threadId !== undefined && params.threadId !== identity.sessionId) valid = false;
        if (params?.turnId !== undefined && params.turnId !== identity.requestId) valid = false;
        if (
          message.method === 'rawResponse/completed' &&
          (params?.threadId !== identity.sessionId || params?.turnId !== identity.requestId)
        )
          valid = false;
        if (message.method === 'turn/started' || message.method === 'turn/completed') {
          const turn = asRecord(params?.turn);
          if (params?.threadId !== identity.sessionId || turn?.id !== identity.requestId) valid = false;
          if (message.method === 'turn/completed') {
            terminals++;
            if (turn?.status !== 'completed') valid = false;
          }
        }
      } else {
        if (message.session_id !== undefined && message.session_id !== identity.sessionId) valid = false;
        if (message.type === 'assistant' || message.type === 'stream_event') {
          if (terminals !== 0 || message.session_id !== identity.sessionId) valid = false;
        }
        if (message.type === 'assistant') {
          const assistant = asRecord(message.message);
          if (typeof assistant?.id === 'string') lastAssistant = assistant.id;
        }
        if (message.type === 'result') {
          terminals++;
          if (
            message.session_id !== identity.sessionId ||
            message.subtype !== 'success' ||
            message.is_error !== false ||
            lastAssistant !== identity.requestId
          )
            valid = false;
        }
      }
    },
    expectedCapture
  );
  return (
    valid &&
    terminals === 1 &&
    read &&
    report.capture?.complete === true &&
    (await readPrivate(directory, usageLedgerFile).catch(() => null)) === canonicalTransportJson(report)
  );
}

/**
 * Publish the private ledger (and its spend report) of a settled native execution once: replay its capture unless a
 * ledger already exists. Call only when no native process can still append to the capture (a terminal outcome is
 * known). `requireEvidence` publishes only when the capture itself shows provider work (a response, attempt or
 * terminal): recovery uses it for receipts that do not state whether a provider turn was submitted. Optional
 * telemetry: every failure is swallowed and never affects research, receipts or recovery.
 */
export async function ensureUsageLedger(
  directory: string,
  harness: LedgerHarness,
  options: {
    model: string | null;
    role?: 'helper';
    requestedModel: string | null;
    requireEvidence?: boolean;
    apiKey?: boolean;
    // The receipt's own replay of the same closed capture, reused instead of reading the capture a second time.
    replayed?: CaptureReplay;
    // Modern recovered receipts bind the exact bytes that the adapter closed.
    expectedCapture?: { sha256: string; byteLength: number };
  }
): Promise<void> {
  try {
    const exists = async (name: string) =>
      fs.lstat(path.join(directory, name)).then(
        () => true,
        () => false
      );
    const hasLedger = await exists(usageLedgerFile);
    const hasReport = await exists(usageReportFile);
    // A restored, shortened capture must not become immutable accounting
    // evidence. Verify the receipt's exact inventory before creating either file.
    const boundReplay =
      options.expectedCapture && (!hasLedger || !hasReport)
        ? await replay(directory, harness, undefined, options.expectedCapture)
        : undefined;
    if (boundReplay && !boundReplay.read) return;
    if (!hasLedger) {
      if (!(await exists('stdout.ndjson'))) return;
      // An unreadable capture (for example a transient read failure) publishes nothing: the immutable ledger is
      // never pinned to an unavailable state that a later recovery could have replayed correctly.
      const { report, read } = boundReplay ?? options.replayed ?? (await replay(directory, harness));
      if (!read) return;
      const evidence =
        report.responses.length > 0 ||
        report.attemptsWithoutUsage > 0 ||
        report.unidentifiedResponses > 0 ||
        report.terminal;
      if (options.requireEvidence && !evidence) return;
      await publishImmutable(
        directory,
        usageLedgerFile,
        Buffer.from(canonicalTransportJson(options.role ? { ...report, role: options.role } : report))
      );
    }
    // A publication interrupted after its link leaves a second (staging) link; settle it so private reads accept it.
    await settlePublishedFile(directory, usageLedgerFile);
    if (await exists(usageReportFile)) {
      await settlePublishedFile(directory, usageReportFile);
      return;
    }
    const bytes = Buffer.from(await readPrivate(directory, usageLedgerFile));
    if (
      boundReplay &&
      bytes.toString('utf8') !==
        canonicalTransportJson(options.role ? { ...boundReplay.report, role: options.role } : boundReplay.report)
    )
      return;
    const ledger = JSON.parse(bytes.toString('utf8')) as LedgerReport;
    if (ledger.format !== usageLedgerFormat || ledger.harness !== harness) return;
    await publishImmutable(
      directory,
      usageReportFile,
      Buffer.from(
        canonicalTransportJson(buildUsageReport(ledger, bytes, options.model, options.requestedModel, options.apiKey))
      )
    );
  } catch {}
}

/**
 * The aggregate a go-v1.9 receipt states when no provider request was submitted (`no_responses`), when the capture could
 * not be read back (`capture_incomplete`: nothing is known, which is not a claim of zero responses), or when the
 * contract refuses the replayed report (`unreadable_frames`).
 */
export function unavailableLedgerObservation(
  harness: LedgerHarness,
  reason: 'no_responses' | 'capture_incomplete' | 'unreadable_frames' = 'no_responses',
  responses = 0
): UsageLedgerObservation {
  const none = { ordinaryInput: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null };
  return usageLedgerObservationSchema.parse({
    format: 'usage-ledger-v1',
    harness,
    responses,
    attemptsWithoutUsage: 0,
    unidentifiedResponses: 0,
    compactions: 0,
    accounting: 'unavailable',
    reasons: [reason],
    totals: none,
    aggregate: null,
  });
}
/**
 * go-v1.9 (#48): the transported aggregate of a private ledger: counts, disjoint totals, the harness aggregate and the
 * accounting state with its reasons. No response identities, prompts or reasoning text. A report the contract would
 * refuse (it should not happen; the client's rules imply the contract's) degrades to an explicit unavailable statement
 * rather than blocking the receipt.
 */
export function ledgerObservation(report: LedgerReport): UsageLedgerObservation {
  const pick = (usage: LedgerUsage) => ({
    ordinaryInput: usage.ordinaryInput,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    output: usage.output,
    reasoning: usage.reasoning,
  });
  const parsed = usageLedgerObservationSchema.safeParse({
    format: 'usage-ledger-v1',
    harness: report.harness,
    responses: report.responses.length,
    attemptsWithoutUsage: report.attemptsWithoutUsage,
    unidentifiedResponses: report.unidentifiedResponses,
    compactions: report.compactions,
    accounting: report.accounting,
    reasons: [...report.reasons],
    totals: pick(report.totals),
    aggregate: report.aggregate
      ? {
          source: report.aggregate.source,
          totals: pick(report.aggregate.usage),
          partial: (report.aggregate.partial ?? []).length > 0,
        }
      : null,
  });
  return parsed.success
    ? parsed.data
    : unavailableLedgerObservation(report.harness, 'unreadable_frames', report.responses.length);
}
