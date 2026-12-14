// Client #32 (#48 B04): polling measurement and the synthetic long-running batch baseline (requirement 3, baseline).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {
  RoundTripRecorder,
  roundTripCallCapacity,
  summarizeRoundTrips,
  unionMs,
} from '../src/providers/round-trips.ts';
import { UsageLedger } from '../src/providers/usage-ledger.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { researchNextFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import {
  baselinePolicy,
  compare,
  measure,
  measurementBytes,
  proposedPolicy,
  syntheticWorkload,
} from './helpers/round-trip-workload.mts';

const thread = 't';
const turn = 'u';
const call = (id: string, name: string, args: Record<string, unknown>) => ({
  method: 'rawResponseItem/completed',
  params: {
    threadId: thread,
    turnId: turn,
    item: { type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) },
  },
});
const output = (id: string, wallSeconds: number, status: string, body: string) => ({
  method: 'rawResponseItem/completed',
  params: {
    threadId: thread,
    turnId: turn,
    item: {
      type: 'function_call_output',
      call_id: id,
      output: `Chunk ID: x\nWall time: ${wallSeconds} seconds\n${status}\nOutput:\n${body}`,
    },
  },
});
const response = (id: string, output = 10) => ({
  method: 'rawResponse/completed',
  params: {
    threadId: thread,
    turnId: turn,
    responseId: id,
    usage: {
      inputTokens: 100,
      cachedInputTokens: 90,
      cacheWriteInputTokens: 10,
      outputTokens: output,
      reasoningOutputTokens: 5,
      totalTokens: 110,
    },
  },
});
const running = 'Process running with session ID 3';
const exited = 'Process exited with code 0';

test('Interval unions never add overlapping time', () => {
  assert.equal(unionMs([]), 0);
  assert.equal(
    unionMs([
      [0, 10],
      [5, 15],
      [20, 30],
      [21, 22],
      [30, 30],
    ]),
    25
  );
});

test('Codex: empty polls, nonempty stdin, intervals, output volume, poll-only responses and time split', () => {
  let clock = 1_000_000;
  const recorder = new RoundTripRecorder('codex', () => clock);
  const ledger = new UsageLedger('codex');
  const at = (ms: number, frame: unknown) => {
    clock = 1_000_000 + ms;
    recorder.observe(frame);
    ledger.observe(frame);
  };
  at(0, call('c1', 'exec_command', { cmd: 'python3 batch.py', yield_time_ms: 10_000 }));
  at(0, response('r1'));
  at(10_000, output('c1', 10, running, 'case 1 done\n'));
  at(14_000, call('p1', 'write_stdin', { session_id: 3, chars: '', yield_time_ms: 1_000 }));
  at(14_000, response('r2'));
  at(15_000, output('p1', 1, running, ''));
  at(19_000, call('s1', 'write_stdin', { session_id: 3, chars: 'status\n', yield_time_ms: 500 }));
  at(19_000, response('r3'));
  at(19_500, output('s1', 0.5, running, 'ok\n'));
  at(23_500, call('p2', 'write_stdin', { session_id: 3, chars: '', yield_time_ms: 2_000 }));
  at(23_500, response('r4'));
  at(25_500, output('p2', 2, exited, 'case 2 done\ncase 3 done\n'));
  at(29_500, response('r5'));
  at(29_500, { method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status: 'completed' } } });
  const record = recorder.record();
  assert.equal(record.elapsedMs, 29_500);
  assert.deepEqual(
    record.calls.map((c) => [
      c.id,
      c.kind,
      c.session,
      c.startMs,
      c.endMs,
      c.requestedYieldMs,
      c.reportedWallMs,
      c.outputBytes,
      c.exitMs,
    ]),
    [
      ['c1', 'command', '3', 0, 10_000, 10_000, 10_000, 12, 25_500],
      ['p1', 'empty_poll', '3', 14_000, 15_000, 1_000, 1_000, 0, null],
      ['s1', 'stdin', '3', 19_000, 19_500, 500, 500, 3, null],
      ['p2', 'empty_poll', '3', 23_500, 25_500, 2_000, 2_000, 24, null],
    ]
  );
  const summary = summarizeRoundTrips(record, ledger.report());
  assert.equal(summary.responses, 5);
  assert.equal(summary.commands, 1);
  assert.equal(summary.stdinWrites, 1);
  assert.deepEqual(summary.emptyPolls, {
    count: 2,
    requestedYieldMs: { min: 1_000, median: 1_000, max: 2_000 },
    intervalMs: { min: 9_500, median: 9_500, max: 9_500 },
    withoutOutput: 1,
    outputBytes: 24,
  });
  // r2 and r4 only polled; r3 wrote stdin (an input operation, not a poll).
  assert.equal(summary.pollOnlyResponses, 2);
  assert.deepEqual(summary.pollOnlyUsage, { input: 200, cacheRead: 180, cacheWrite: 20, output: 20, reasoning: 10 });
  // Tool calls: [0,10] + [14,15] + [19,19.5] + [23.5,25.5] seconds; the command ran from 0 to its exit at 25.5 s.
  assert.deepEqual(summary.time, { toolBusyMs: 13_500, commandRunningMs: 25_500, modelOnlyMs: 16_000 });
});

test('Parallel calls overlap once; an unexited command runs to the end; capacity is bounded', () => {
  let clock = 0;
  const recorder = new RoundTripRecorder('codex', () => clock);
  const at = (ms: number, frame: unknown) => {
    clock = ms;
    recorder.observe(frame);
  };
  at(0, call('a', 'exec_command', { cmd: 'a' }));
  at(0, call('b', 'exec_command', { cmd: 'b' }));
  at(4_000, output('a', 4, exited, ''));
  at(6_000, output('b', 6, running, ''));
  at(10_000, response('r1'));
  const summary = summarizeRoundTrips(recorder.record(), null);
  assert.deepEqual(summary.time, { toolBusyMs: 6_000, commandRunningMs: 10_000, modelOnlyMs: 4_000 });
  assert.equal(summary.responses, 1);
  for (let i = 0; i < roundTripCallCapacity + 3; i++) recorder.observe(call(`x${i}`, 'exec_command', { cmd: 'x' }));
  assert.equal(recorder.record().omittedCalls, 5);
  // Malformed frames never throw into the adapter.
  for (const frame of [null, 'x', { method: 'rawResponseItem/completed', params: { item: { type: 'function_call' } } }])
    recorder.observe(frame);
});

test('Claude Code: synchronous commands end at their results; streamed responses complete at message_stop', () => {
  let clock = 0;
  const recorder = new RoundTripRecorder('claude_code', () => clock);
  const at = (ms: number, frame: unknown) => {
    clock = ms;
    recorder.observe(frame);
  };
  at(0, { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  at(3_000, { type: 'stream_event', event: { type: 'message_stop' } });
  at(3_000, {
    type: 'assistant',
    message: { id: 'm1', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: {} }] },
  });
  at(8_000, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'done\n' }] },
  });
  const record = recorder.record();
  assert.deepEqual(record.responses, [{ key: 'claude:m1', atMs: 3_000 }]);
  assert.deepEqual(
    record.calls.map((c) => [c.kind, c.startMs, c.endMs, c.exitMs, c.outputBytes]),
    [['command', 3_000, 8_000, 8_000, 5]]
  );
  assert.equal(summarizeRoundTrips(record, null).emptyPolls.count, 0);
});

test('Baseline: the synthetic long-running batch under one-second polling is recorded byte-for-byte', async () => {
  const baseline = measure(syntheticWorkload, baselinePolicy);
  assert.equal(
    await fs.readFile(new URL('./fixtures/round-trips/baseline.json', import.meta.url), 'utf8'),
    measurementBytes(baseline)
  );
  const { summary } = baseline;
  // 30 cases of 15 s in one batch; the model polls with 1 s yields between 4 s responses.
  assert.equal(summary.elapsedMs, 459_000);
  assert.equal(summary.responses, 91);
  assert.equal(summary.emptyPolls.count, 88);
  assert.deepEqual(summary.emptyPolls.intervalMs, { min: 5_000, median: 5_000, max: 5_000 });
  assert.equal(summary.emptyPolls.withoutOutput, 58);
  assert.equal(summary.pollOnlyResponses, 88);
  assert.equal(baseline.accounting, 'complete');
  assert.deepEqual(summary.time, { toolBusyMs: 99_000, commandRunningMs: 451_000, modelOnlyMs: 360_000 });
});

// Client #32 B09 (requirements 3 and 8): the same synthetic workload under the behavior the go-v1.9 round-trip guidance
// asks for. Synthetic and deterministic: it compares two emulated policies and measures no real model.
test('Measured report: the same workload under the proposed behavior, compared with the baseline', async () => {
  const baseline = measure(syntheticWorkload, baselinePolicy);
  const proposed = measure(syntheticWorkload, proposedPolicy);
  const comparison = compare(baseline, proposed);
  for (const [name, value] of [
    ['proposed', proposed],
    ['comparison', comparison],
  ] as const)
    assert.equal(
      await fs.readFile(new URL(`./fixtures/round-trips/${name}.json`, import.meta.url), 'utf8'),
      measurementBytes(value),
      name
    );
  // Identical workload, model latency and per-response output: only waiting and reading differ.
  assert.deepEqual(proposed.workload, baseline.workload);
  assert.deepEqual(
    [proposed.policy.thinkMs, proposed.policy.pollOutput, proposed.policy.commandOutput, proposed.policy.finalOutput],
    [baseline.policy.thinkMs, baseline.policy.pollOutput, baseline.policy.commandOutput, baseline.policy.finalOutput]
  );
  assert.deepEqual([baseline.accounting, proposed.accounting], ['complete', 'complete']);
  // No result is lost: both runs observe every case's completion line before the final read.
  assert.equal(baseline.summary.emptyPolls.outputBytes, proposed.summary.emptyPolls.outputBytes);
  assert.equal(proposed.summary.emptyPolls.outputBytes, syntheticWorkload.cases * syntheticWorkload.progressLineBytes);
  // Materially fewer model round trips and less re-sent context on this workload.
  assert.deepEqual(comparison.responses, { baseline: 91, proposed: 16, difference: -75 });
  assert.deepEqual(comparison.pollOnlyResponses, { baseline: 88, proposed: 13, difference: -75 });
  assert.deepEqual(comparison.promptTokens, { baseline: 2_581_644, proposed: 350_492, difference: -2_231_152 });
  assert.deepEqual(comparison.cacheWrite, { baseline: 38_496, proposed: 23_917, difference: -14_579 });
  assert.deepEqual(comparison.output, { baseline: 15_200, proposed: 3_950, difference: -11_250 });
  // A wait ends when the batch exits, so the bounded waits add no elapsed time here (an emulator assumption).
  assert.deepEqual(comparison.elapsedMs, { baseline: 459_000, proposed: 459_000, difference: 0 });
  assert.deepEqual(proposed.summary.emptyPolls.requestedYieldMs, { min: 30_000, median: 30_000, max: 30_000 });
});

test('Native web searches are timed once; refused commands end at their result', () => {
  let clock = 0;
  const recorder = new RoundTripRecorder('codex', () => clock);
  const at = (ms: number, frame: unknown) => {
    clock = ms;
    recorder.observe(frame);
  };
  const web = (method: string) => ({
    method,
    params: { threadId: thread, turnId: turn, item: { id: 'ws-1', type: 'webSearch', query: 'q' } },
  });
  at(0, web('item/started'));
  at(10_000, {
    method: 'rawResponseItem/completed',
    params: { threadId: thread, turnId: turn, item: { type: 'web_search_call', id: 'ws-1', status: 'completed' } },
  });
  at(10_500, web('item/completed'));
  // A refused exec_command result has no header: the command never ran past its result.
  at(11_000, call('c1', 'exec_command', { cmd: 'python3 x.py' }));
  at(11_100, {
    method: 'rawResponseItem/completed',
    params: {
      threadId: thread,
      turnId: turn,
      item: { type: 'function_call_output', call_id: 'c1', output: 'exec_command failed: sandbox denied' },
    },
  });
  at(600_000, response('r1'));
  const record = recorder.record();
  assert.deepEqual(
    record.calls.map((c) => [c.id, c.kind, c.startMs, c.endMs, c.exitMs]),
    [
      ['ws-1', 'web', 0, 10_000, null],
      ['c1', 'command', 11_000, 11_100, 11_100],
    ]
  );
  assert.deepEqual(summarizeRoundTrips(record, null).time, {
    toolBusyMs: 10_100,
    commandRunningMs: 100,
    modelOnlyMs: 589_900,
  });
});

test('B04 r2 regressions: settled window, omitted calls once, unavailable split, unstreamed Claude, no ledger', () => {
  // A command waiting silently until the native process is stopped keeps its whole wait.
  let clock = 0;
  const silent = new RoundTripRecorder('codex', () => clock);
  silent.observe(call('c1', 'exec_command', { cmd: 'sleep 999' }));
  clock = 300_000;
  silent.stop();
  clock = 400_000; // post-run bookkeeping is outside the window
  silent.observe(response('late'));
  const s = summarizeRoundTrips(silent.record(), null);
  assert.equal(s.elapsedMs, 300_000);
  assert.deepEqual(s.time, { toolBusyMs: 300_000, commandRunningMs: 300_000, modelOnlyMs: 0 });
  // Without a usage ledger, ledger-derived measures are unavailable, never zero.
  assert.equal(s.pollOnlyResponses, null);
  assert.equal(s.usage, null);

  // Past the capacity, each call counts once however many frames name it, and the time split is unavailable.
  const full = new RoundTripRecorder('codex', () => clock);
  for (let i = 0; i < roundTripCallCapacity; i++) full.observe(call(`x${i}`, 'exec_command', { cmd: 'x' }));
  const web = (method: string) => ({
    method,
    params: { threadId: thread, turnId: turn, item: { id: 'ws-x', type: 'webSearch', query: 'q' } },
  });
  full.observe(web('item/started'));
  full.observe({
    method: 'rawResponseItem/completed',
    params: { threadId: thread, turnId: turn, item: { type: 'web_search_call', id: 'ws-x', status: 'completed' } },
  });
  full.observe(web('item/completed'));
  assert.equal(full.record().omittedCalls, 1);
  assert.equal(summarizeRoundTrips(full.record(), null).time.modelOnlyMs, null);

  // An unstreamed Claude message completes when its assembled frame arrives.
  let at = 0;
  const claude = new RoundTripRecorder('claude_code', () => at);
  at = 2_000;
  claude.observe({ type: 'system', subtype: 'init' });
  at = 5_000;
  claude.observe({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'x' }] } });
  claude.observe({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'x' }] } });
  assert.deepEqual(claude.record().responses, [{ key: 'claude:m1', atMs: 3_000 }]);
});

test('A terminal-time budget finish does not close the round-trip window; only a settled process does', async () => {
  const next = await researchNextFixtures('on');
  const task = next.solving.tasks.find((value) => value.model.provider === 'openai')!;
  const budget = new ProfileBudget({ ...task.profile!, model: { ...task.profile!.model, mode: 'subscription' } });
  assert(budget.roundTrips);
  budget.roundTrips.observe(call('c1', 'exec_command', { cmd: 'python3 x.py' }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  // The adapters call finish() on the terminal frame, possibly before teardown completes.
  budget.finish();
  await new Promise((resolve) => setTimeout(resolve, 30));
  budget.roundTrips.observe(output('c1', 0.06, exited, ''));
  const command = budget.roundTrips.record().calls[0]!;
  assert(command.endMs! >= 55, `window stayed open after finish(): ${command.endMs}`);
  budget.roundTrips.stop();
  const closed = budget.roundTrips.record().elapsedMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  budget.roundTrips.observe(response('after'));
  assert.equal(budget.roundTrips.record().elapsedMs, closed);
});
