// Client #32 (#48 B04/B09): a deterministic synthetic long-running batch, replayed as Codex app-server frames with
// virtual arrival times. It is an emulator of a model *policy* (how often it polls, how long it waits, how much it
// prints), not a measurement of any real model: no provider is called and no private research is used. The same
// workload under different policies gives comparable request counts, context volume, cache categories, output and
// elapsed time. Results are labelled synthetic wherever they are reported.
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { UsageLedger } from '../../src/providers/usage-ledger.ts';
import { RoundTripRecorder, summarizeRoundTrips } from '../../src/providers/round-trips.ts';

export interface Workload {
  readonly cases: number;
  // Each case runs this long, one after another, inside one background batch process.
  readonly caseMs: number;
  // Bytes of one completed-case progress line and of one full ledger row.
  readonly progressLineBytes: number;
  readonly ledgerRowBytes: number;
  // Initial request context (instructions, task, research so far), in tokens.
  readonly baseContextTokens: number;
}
export interface Policy {
  readonly name: string;
  // Model latency per response (reasoning plus request), identical across policies so only behavior differs.
  readonly thinkMs: number;
  readonly execYieldMs: number;
  readonly pollYieldMs: number;
  // How the final results are read back: every ledger row, or a compact summary with exact artifact references.
  readonly finalRead: 'full_ledger' | 'compact_summary';
  readonly compactSummaryBytes: number;
  // Output tokens (and the reasoning subset) of a polling, command and final response.
  readonly pollOutput: readonly [number, number];
  readonly commandOutput: readonly [number, number];
  readonly finalOutput: readonly [number, number];
}
export const syntheticWorkload: Workload = Object.freeze({
  cases: 30,
  caseMs: 15_000,
  progressLineBytes: 96,
  ledgerRowBytes: 240,
  baseContextTokens: 20_000,
});
// The baseline behavior the client #32 evidence describes: one-second empty polls while a batch runs, and the whole
// result ledger printed back into the context at the end.
export const baselinePolicy: Policy = Object.freeze({
  name: 'baseline: 1 s empty polls, full ledger read',
  thinkMs: 4_000,
  execYieldMs: 10_000,
  pollYieldMs: 1_000,
  finalRead: 'full_ledger',
  compactSummaryBytes: 0,
  pollOutput: [150, 100] as const,
  commandOutput: [400, 300] as const,
  finalOutput: [1_200, 600] as const,
});
// Client #32 B09: the behavior the go-v1.9 round-trip guidance asks for on the same workload. While the batch runs and no
// useful independent work exists, wait in bounded 30 s intervals instead of short status checks; at the end, read a
// compact summary (case coverage, failures and UNKNOWN cases, checker verdict, exit status, artifact references) while
// the full ledger stays in its retained file. Model latency and per-response output are unchanged, so only the waiting
// and reading behavior differs. This emulates a policy; it does not show that any model follows it.
export const proposedPolicy: Policy = Object.freeze({
  ...baselinePolicy,
  name: 'proposed: 30 s bounded waits, compact summary read',
  pollYieldMs: 30_000,
  finalRead: 'compact_summary',
  compactSummaryBytes: 480,
});

const thread = 'synthetic-thread';
const turn = 'synthetic-turn';
const tokens = (bytes: number) => Math.ceil(bytes / 4);

/** The workload under one policy, as Codex frames with virtual arrival times (ms from the start). */
export function simulate(workload: Workload, policy: Policy): { atMs: number; frame: unknown }[] {
  const frames: { atMs: number; frame: unknown }[] = [];
  const emit = (atMs: number, frame: unknown) => frames.push({ atMs, frame });
  const runMs = workload.cases * workload.caseMs;
  let now = 0;
  let response = 0;
  let call = 0;
  // Context bookkeeping for synthetic usage: every request re-sends the context; the previous request's prompt is a
  // cache read, and everything appended since is a 30-minute cache write.
  let context = workload.baseContextTokens;
  let previousPrompt = 0;
  const respond = (output: readonly [number, number], calls: unknown[]) => {
    now += policy.thinkMs;
    response++;
    for (const item of calls)
      emit(now, { method: 'rawResponseItem/completed', params: { threadId: thread, turnId: turn, item } });
    const prompt = context;
    emit(now, {
      method: 'rawResponse/completed',
      params: {
        threadId: thread,
        turnId: turn,
        responseId: `resp_${String(response).padStart(4, '0')}`,
        usage: {
          inputTokens: prompt,
          cachedInputTokens: previousPrompt,
          cacheWriteInputTokens: prompt - previousPrompt,
          outputTokens: output[0],
          reasoningOutputTokens: output[1],
          totalTokens: prompt + output[0],
        },
        usageMetadata: null,
      },
    });
    previousPrompt = prompt;
    context += output[0];
  };
  const result = (id: string, waitedMs: number, body: string, running: boolean) => {
    now += waitedMs;
    const status = running ? 'Process running with session ID 1' : 'Process exited with code 0';
    const output = `Chunk ID: synthetic\nWall time: ${(waitedMs / 1000).toFixed(3)} seconds\n${status}\nOutput:\n${body}`;
    emit(now, {
      method: 'rawResponseItem/completed',
      params: { threadId: thread, turnId: turn, item: { type: 'function_call_output', call_id: id, output } },
    });
    context += tokens(Buffer.byteLength(output));
  };
  const progress = (from: number, to: number) => {
    let text = '';
    for (let n = 1; n <= workload.cases; n++) {
      const done = n * workload.caseMs;
      if (done > from && done <= to)
        text += `case ${String(n).padStart(3, '0')} done`.padEnd(workload.progressLineBytes - 1, '.') + '\n';
    }
    return text;
  };
  const exec = (cmd: string, yieldMs: number) => {
    const id = `call_${String(++call).padStart(4, '0')}`;
    return {
      id,
      item: {
        type: 'function_call',
        name: 'exec_command',
        call_id: id,
        arguments: JSON.stringify({ cmd, yield_time_ms: yieldMs }),
      },
    };
  };
  // 1. Start the batch in the background.
  const start = exec('python3 batch.py --cases all', policy.execYieldMs);
  respond(policy.commandOutput, [start.item]);
  const batchStart = now;
  let observed = 0;
  let wait = Math.min(policy.execYieldMs, runMs);
  result(start.id, wait, progress(0, wait), wait < runMs);
  observed = wait;
  // 2. Wait for it: one model response per poll until the process exits.
  while (observed < runMs) {
    const id = `call_${String(++call).padStart(4, '0')}`;
    respond(policy.pollOutput, [
      {
        type: 'function_call',
        name: 'write_stdin',
        call_id: id,
        arguments: JSON.stringify({ session_id: 1, chars: '', yield_time_ms: policy.pollYieldMs }),
      },
    ]);
    // The batch keeps running while the model thinks: account for that time before the poll waits.
    const elapsed = now - batchStart;
    const remaining = Math.max(0, runMs - elapsed);
    wait = Math.min(policy.pollYieldMs, remaining);
    result(id, wait, progress(observed, elapsed + wait), elapsed + wait < runMs);
    observed = elapsed + wait;
  }
  // 3. Read the results back and report.
  const read =
    policy.finalRead === 'full_ledger'
      ? exec('cat results/ledger.csv', 10_000)
      : exec('python3 summarize.py results/ledger.csv', 10_000);
  respond(policy.commandOutput, [read.item]);
  const body =
    policy.finalRead === 'full_ledger'
      ? Array.from(
          { length: workload.cases },
          (_, i) => `${String(i + 1).padStart(3, '0')},`.padEnd(workload.ledgerRowBytes - 1, 'x') + '\n'
        ).join('')
      : 'x'.repeat(policy.compactSummaryBytes - 1) + '\n';
  result(read.id, 1_000, body, false);
  respond(policy.finalOutput, []);
  emit(now, { method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status: 'completed' } } });
  return frames;
}

/** The measured report of the workload under one policy (synthetic; deterministic). */
export function measure(workload: Workload, policy: Policy) {
  const frames = simulate(workload, policy);
  let clock = 0;
  const recorder = new RoundTripRecorder('codex', () => clock);
  const ledger = new UsageLedger('codex');
  for (const { atMs, frame } of frames) {
    clock = atMs;
    recorder.observe(frame);
    ledger.observe(frame);
  }
  const report = ledger.report();
  return {
    format: 'coldharvest-round-trip-measurement-v1',
    synthetic: true,
    workload,
    policy,
    summary: summarizeRoundTrips(recorder.record(), report),
    totals: report.totals,
    accounting: report.accounting,
  };
}
export const measurementBytes = (value: unknown) => `${canonicalTransportJson(value)}\n`;

type Measurement = ReturnType<typeof measure>;
/** Baseline and proposed measures of one workload, side by side (synthetic; no savings claim). */
export function compare(baseline: Measurement, proposed: Measurement) {
  const pair = (from: number | null, to: number | null) => ({
    baseline: from,
    proposed: to,
    difference: from === null || to === null ? null : to - from,
  });
  const b = baseline.summary,
    p = proposed.summary;
  return {
    format: 'coldharvest-round-trip-comparison-v1',
    synthetic: true,
    workload: baseline.workload,
    policies: { baseline: baseline.policy.name, proposed: proposed.policy.name },
    accounting: { baseline: baseline.accounting, proposed: proposed.accounting },
    responses: pair(b.responses, p.responses),
    emptyPolls: pair(b.emptyPolls.count, p.emptyPolls.count),
    pollOnlyResponses: pair(b.pollOnlyResponses, p.pollOnlyResponses),
    promptTokens: pair(b.usage?.input ?? null, p.usage?.input ?? null),
    cacheRead: pair(b.usage?.cacheRead ?? null, p.usage?.cacheRead ?? null),
    cacheWrite: pair(b.usage?.cacheWrite ?? null, p.usage?.cacheWrite ?? null),
    output: pair(b.usage?.output ?? null, p.usage?.output ?? null),
    reasoning: pair(b.usage?.reasoning ?? null, p.usage?.reasoning ?? null),
    elapsedMs: pair(b.elapsedMs, p.elapsedMs),
    toolBusyMs: pair(b.time.toolBusyMs, p.time.toolBusyMs),
    modelOnlyMs: pair(b.time.modelOnlyMs, p.time.modelOnlyMs),
  };
}
