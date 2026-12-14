// Client #32 (#48 B04): private measurement of model round trips around waits.
//
// The raw capture keeps no arrival times, so a live recorder notes when each tool call and each completed provider
// response arrived (client clock, relative to the first observed frame). Combined with the private usage ledger, it
// separates empty status polls from nonempty stdin, records requested yields, poll intervals, returned output volume
// and the responses that only polled, and splits elapsed time into tool-call time and model-only time using interval
// unions, never by adding overlapping intervals. Measurement only: it changes no limit and no harness behavior.
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { publishImmutable } from '../persistence/atomic-file.ts';
import { readPrivate } from './storage.ts';
import { usageLedgerFile, usageLedgerFormat, type LedgerReport } from './usage-ledger.ts';

export const roundTripFormat = 'coldharvest-round-trips-v1';
export const roundTripFile = 'round-trips.json';
// Bounded private record; beyond it, later calls are counted but not timed.
export const roundTripCallCapacity = 4096;

export type CallKind = 'command' | 'empty_poll' | 'stdin' | 'web' | 'internal';
export interface TimedCall {
  readonly id: string;
  readonly kind: CallKind;
  // The running command a poll or stdin write continues (Codex unified exec session), when known.
  session: string | null;
  readonly startMs: number;
  endMs: number | null;
  readonly requestedYieldMs: number | null;
  // The harness's own report of how long the call waited ("Wall time"), when present.
  reportedWallMs: number | null;
  outputBytes: number | null;
  // For a command: when its process exit was observed (directly or through a later poll).
  exitMs: number | null;
}
export interface RoundTripRecord {
  readonly format: typeof roundTripFormat;
  readonly harness: 'codex' | 'claude_code';
  readonly calls: readonly TimedCall[];
  readonly omittedCalls: number;
  // Arrival time of each completed provider response, by ledger key.
  readonly responses: readonly { readonly key: string; readonly atMs: number }[];
  readonly elapsedMs: number;
}

const asRecord = (value: unknown): Record<string, any> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
const nonNegative = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const text = (output: unknown): string =>
  typeof output === 'string'
    ? output
    : Array.isArray(output)
      ? output.map((part) => (typeof asRecord(part)?.text === 'string' ? part.text : '')).join('')
      : '';
/** Codex unified exec header fields of one tool output. */
function execHeader(output: string) {
  const marker = output.indexOf('\nOutput:\n');
  const header = marker === -1 ? '' : output.slice(0, marker);
  const wall = /^Wall time: (\d+(?:\.\d+)?) seconds$/m.exec(header);
  return {
    wallMs: wall ? Math.round(Number(wall[1]) * 1000) : null,
    exited: /^Process exited with code -?\d+$/m.test(header),
    session: /^Process running with session ID (\d+)$/m.exec(header)?.[1] ?? null,
    bytes: Buffer.byteLength(marker === -1 ? output : output.slice(marker + '\nOutput:\n'.length)),
  };
}

export class RoundTripRecorder {
  readonly harness: 'codex' | 'claude_code';
  private readonly calls = new Map<string, TimedCall>();
  private omitted = 0;
  private readonly responses = new Map<string, number>();
  private readonly sessions = new Map<string, TimedCall>();
  private origin: number | null = null;
  private last = 0;
  private readonly clock: () => number;

  constructor(harness: 'codex' | 'claude_code', clock: () => number = Date.now) {
    this.harness = harness;
    this.clock = clock;
  }

  // Set when the native process has settled: the timing window closes there, before any post-run bookkeeping, so
  // a command that waited silently until a deadline or cancellation keeps its whole wait.
  private stoppedAt: number | null = null;
  private readonly omittedIds = new Set<string>();

  private now(): number {
    if (this.stoppedAt !== null) return this.stoppedAt;
    const at = this.clock();
    this.origin ??= at;
    this.last = Math.max(this.last, at - this.origin);
    return this.last;
  }

  /** The native process has settled: close the timing window now (idempotent). */
  stop(): void {
    if (this.origin === null || this.stoppedAt !== null) return;
    this.stoppedAt = this.now();
  }

  private end(id: string) {
    const call = this.calls.get(id);
    if (call && call.endMs === null) call.endMs = this.now();
  }

  private start(id: string, kind: CallKind, requestedYieldMs: number | null, session: string | null) {
    if (this.calls.has(id)) return;
    if (this.calls.size >= roundTripCallCapacity) {
      // One count per call, however many frames name it (a native search arrives as up to three).
      if (!this.omittedIds.has(id) && this.omittedIds.size < 65_536) this.omittedIds.add(id);
      else if (this.omittedIds.has(id)) return;
      this.omitted++;
      return;
    }
    const call: TimedCall = {
      id,
      kind,
      session,
      startMs: this.now(),
      endMs: null,
      requestedYieldMs,
      reportedWallMs: null,
      outputBytes: null,
      exitMs: null,
    };
    this.calls.set(id, call);
  }

  /** One raw harness frame as it arrives. Unknown frames are ignored; nothing here can throw into the adapter. */
  observe(frame: unknown): void {
    try {
      const message = asRecord(frame);
      if (!message) return;
      // Every observed frame advances the clock: time starts at the first frame and ends at the last.
      this.now();
      if (this.harness === 'codex') this.codex(message);
      else this.claude(message);
    } catch {}
  }

  private codex(message: Record<string, any>): void {
    if (typeof message.method !== 'string' || message.id !== undefined) return;
    const params = asRecord(message.params) ?? {};
    if (message.method === 'rawResponse/completed') {
      if (typeof params.responseId !== 'string') return;
      const key = `codex:${typeof params.threadId === 'string' ? params.threadId : ''}:${params.responseId}`;
      if (!this.responses.has(key)) this.responses.set(key, this.now());
      return;
    }
    // Native web search has its own lifecycle (item/started, item/completed, raw web_search_call keyed by `id`);
    // direct web.run calls share the same identity, so one interval per search.
    if (message.method === 'item/started' || message.method === 'item/completed') {
      const item = asRecord(params.item);
      if (item?.type !== 'webSearch' || typeof item.id !== 'string') return;
      this.start(item.id, 'web', null, null);
      if (message.method === 'item/completed') this.end(item.id);
      return;
    }
    if (message.method !== 'rawResponseItem/completed') return;
    const item = asRecord(params.item);
    if (item?.type === 'web_search_call' && typeof item.id === 'string') {
      this.start(item.id, 'web', null, null);
      this.end(item.id);
      return;
    }
    if (!item || typeof item.call_id !== 'string') return;
    if (item.type === 'function_call') {
      let args: Record<string, any> = {};
      try {
        args = asRecord(JSON.parse(String(item.arguments))) ?? {};
      } catch {}
      const yieldMs = nonNegative(args.yield_time_ms);
      if (item.name === 'exec_command') this.start(item.call_id, 'command', yieldMs, null);
      else if (item.name === 'write_stdin') {
        const chars = typeof args.chars === 'string' ? args.chars : '';
        const session = args.session_id === undefined ? null : String(args.session_id);
        this.start(item.call_id, chars.length ? 'stdin' : 'empty_poll', yieldMs, session);
      } else this.start(item.call_id, item.namespace === 'web' ? 'web' : 'internal', null, null);
    } else if (item.type === 'custom_tool_call') this.start(item.call_id, 'internal', null, null);
    else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const call = this.calls.get(item.call_id);
      if (!call || call.endMs !== null) return;
      const at = this.now();
      call.endMs = at;
      if (call.kind === 'web' || call.kind === 'internal') return;
      const header = execHeader(text(item.output));
      call.reportedWallMs = header.wallMs;
      call.outputBytes = header.bytes;
      // A command that yielded keeps running in its session; a later poll may observe its exit.
      const command = call.kind === 'command' ? call : call.session ? this.sessions.get(call.session) : undefined;
      if (call.kind === 'command' && header.session) {
        call.session = header.session;
        this.sessions.set(header.session, call);
      }
      // As in parseCodexExecOutput: a command result without a running session is finished (exited, or refused
      // with no header); a poll or stdin write ends its command only with a native exit report.
      if (command && command.exitMs === null && (header.exited || (call.kind === 'command' && !header.session)))
        command.exitMs = at;
    }
  }

  private claude(message: Record<string, any>): void {
    if (message.type === 'assistant' && !message.error) {
      const body = asRecord(message.message);
      if (!body || !Array.isArray(body.content)) return;
      // An unstreamed message (assembled assistant frames only) completes when it arrives; a streamed one at its
      // own message_stop.
      if (typeof body.id === 'string') {
        const key = `claude:${body.id}`;
        if (!this.streamed.has(key) && !this.responses.has(key)) this.responses.set(key, this.now());
      }
      for (const block of body.content)
        if (block?.type === 'tool_use' && typeof block.id === 'string')
          this.start(
            block.id,
            block.name === 'Bash' ? 'command' : ['WebSearch', 'WebFetch'].includes(block.name) ? 'web' : 'internal',
            null,
            null
          );
    } else if (message.type === 'stream_event') {
      const event = asRecord(message.event);
      const id = asRecord(event?.message)?.id;
      // A streamed message completes at its message_stop; keep the first completion per message id.
      if (event?.type === 'message_start' && typeof id === 'string') {
        this.streaming = `claude:${id}`;
        this.streamed.add(this.streaming);
      } else if (event?.type === 'message_stop' && this.streaming) {
        if (!this.responses.has(this.streaming)) this.responses.set(this.streaming, this.now());
        this.streaming = null;
      }
    } else if (message.type === 'user') {
      const body = asRecord(message.message);
      if (!body || !Array.isArray(body.content)) return;
      for (const block of body.content) {
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const call = this.calls.get(block.tool_use_id);
        if (!call || call.endMs !== null) continue;
        call.endMs = this.now();
        // Claude Code commands are synchronous (background tasks are disabled): the result is the exit.
        if (call.kind === 'command') {
          call.exitMs = call.endMs;
          call.outputBytes = Buffer.byteLength(text(block.content));
        }
      }
    }
  }
  private streaming: string | null = null;
  private readonly streamed = new Set<string>();

  record(): RoundTripRecord {
    // Elapsed time ends when the native process settled (or, before that, at the last observed frame).
    const elapsedMs = this.stoppedAt ?? this.last;
    return {
      format: roundTripFormat,
      harness: this.harness,
      calls: [...this.calls.values()].map((call) => ({ ...call })),
      omittedCalls: this.omitted,
      responses: [...this.responses.entries()].map(([key, atMs]) => ({ key, atMs })),
      elapsedMs,
    };
  }
}

/** Total length of the union of half-open intervals (overlaps counted once). */
export function unionMs(intervals: readonly (readonly [number, number])[]): number {
  const sorted = intervals.filter(([a, b]) => b > a).toSorted((x, y) => x[0] - y[0]);
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const [a, b] of sorted) {
    if (a >= end) {
      total += b - a;
      end = b;
    } else if (b > end) {
      total += b - end;
      end = b;
    }
  }
  return total;
}
const stats = (values: readonly number[]) => {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return { min: sorted[0]!, median: sorted[Math.floor((sorted.length - 1) / 2)]!, max: sorted.at(-1)! };
};
type Usage = Record<'input' | 'cacheRead' | 'cacheWrite' | 'output' | 'reasoning', number | null>;

export interface RoundTripSummary {
  readonly elapsedMs: number;
  readonly responses: number;
  readonly commands: number;
  readonly stdinWrites: number;
  readonly emptyPolls: {
    readonly count: number;
    readonly requestedYieldMs: { readonly min: number; readonly median: number; readonly max: number } | null;
    // Time between consecutive empty polls (start to start).
    readonly intervalMs: { readonly min: number; readonly median: number; readonly max: number } | null;
    readonly withoutOutput: number;
    readonly outputBytes: number;
  };
  // Responses whose only calls were empty polls, and their usage (a lower bound when any is unknown). This is a
  // measurement, not a judgement: such responses can still carry useful reasoning. Null without a usage ledger.
  readonly pollOnlyResponses: number | null;
  readonly pollOnlyUsage: Usage | null;
  readonly usage: Usage | null;
  readonly time: {
    // Union of all timed tool-call intervals: time some call was outstanding (a lower bound once calls are omitted).
    readonly toolBusyMs: number;
    // Union of command lifetimes (start to observed exit, or to the end when no exit was observed).
    readonly commandRunningMs: number;
    // Elapsed time with no tool call outstanding: the model (or the harness) was working. Unavailable once calls
    // were omitted, since their untimed waits would otherwise be counted here.
    readonly modelOnlyMs: number | null;
  };
  readonly omittedCalls: number;
}

export function summarizeRoundTrips(record: RoundTripRecord, ledger: LedgerReport | null): RoundTripSummary {
  const calls = record.calls;
  const end = record.elapsedMs;
  const polls = calls.filter((call) => call.kind === 'empty_poll');
  const starts = polls.map((call) => call.startMs);
  const intervals = starts.slice(1).map((at, i) => at - starts[i]!);
  const usageOf = (entries: LedgerReport['responses']): Usage => {
    const sum = (field: keyof Usage) => {
      const known = entries.map((entry) => entry.usage[field]).filter((value): value is number => value !== null);
      return known.length ? known.reduce((total, value) => total + value, 0) : null;
    };
    return {
      input: sum('input'),
      cacheRead: sum('cacheRead'),
      cacheWrite: sum('cacheWrite'),
      output: sum('output'),
      reasoning: sum('reasoning'),
    };
  };
  const pollOnly = (ledger?.responses ?? []).filter(
    (entry) =>
      entry.calls.emptyPolls > 0 &&
      entry.calls.commands === 0 &&
      entry.calls.stdin === 0 &&
      entry.calls.web === 0 &&
      entry.calls.internal === 0
  );
  const toolBusyMs = unionMs(calls.map((call) => [call.startMs, call.endMs ?? end] as const));
  const commandRunningMs = unionMs(
    calls.filter((call) => call.kind === 'command').map((call) => [call.startMs, call.exitMs ?? end] as const)
  );
  return {
    elapsedMs: end,
    responses: ledger ? ledger.responses.length : record.responses.length,
    commands: calls.filter((call) => call.kind === 'command').length,
    stdinWrites: calls.filter((call) => call.kind === 'stdin').length,
    emptyPolls: {
      count: polls.length,
      requestedYieldMs: stats(polls.map((call) => call.requestedYieldMs).filter((v): v is number => v !== null)),
      intervalMs: stats(intervals),
      withoutOutput: polls.filter((call) => call.outputBytes === 0).length,
      outputBytes: polls.reduce((total, call) => total + (call.outputBytes ?? 0), 0),
    },
    pollOnlyResponses: ledger ? pollOnly.length : null,
    pollOnlyUsage: ledger ? usageOf(pollOnly) : null,
    usage: ledger ? usageOf(ledger.responses) : null,
    time: {
      toolBusyMs,
      commandRunningMs,
      modelOnlyMs: record.omittedCalls ? null : Math.max(0, end - toolBusyMs),
    },
    omittedCalls: record.omittedCalls,
  };
}

/**
 * Publish the private round-trip record and its summary beside the usage ledger (read when present). Live timing
 * cannot be rebuilt after a restart, so this runs only at the end of a dispatch. Optional telemetry: never throws.
 */
export async function publishRoundTrips(directory: string, recorder: RoundTripRecorder): Promise<void> {
  try {
    let ledger: LedgerReport | null = null;
    try {
      const parsed = JSON.parse(await readPrivate(directory, usageLedgerFile)) as LedgerReport;
      if (parsed.format === usageLedgerFormat && parsed.harness === recorder.harness) ledger = parsed;
    } catch {}
    const record = recorder.record();
    await publishImmutable(
      directory,
      roundTripFile,
      Buffer.from(canonicalTransportJson({ record, summary: summarizeRoundTrips(record, ledger) }))
    );
  } catch {}
}
