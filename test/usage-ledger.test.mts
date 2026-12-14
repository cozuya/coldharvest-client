// Client #32 requirement (1) usage reconciliation and (7) compatibility, at the client level (#48 B02).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  UsageLedger,
  replayUsageLedger,
  ensureUsageLedger,
  codexUsage,
  claudeUsage,
} from '../src/providers/usage-ledger.ts';
import { stagingPrefix } from '../src/persistence/atomic-file.ts';

const thread = 'thread-1';
const turn = 'turn-1';
const usage = (input: number, cached: number, write: number | undefined, output: number, reasoning: number) => ({
  inputTokens: input,
  cachedInputTokens: cached,
  ...(write === undefined ? {} : { cacheWriteInputTokens: write }),
  outputTokens: output,
  reasoningOutputTokens: reasoning,
  totalTokens: input + output,
});
const response = (id: string, value: unknown) => ({
  method: 'rawResponse/completed',
  params: { threadId: thread, turnId: turn, responseId: id, usage: value, usageMetadata: null },
});
const item = (value: Record<string, unknown>) => ({
  method: 'rawResponseItem/completed',
  params: { threadId: thread, turnId: turn, item: value },
});
const call = (id: string, name: string, args: Record<string, unknown>) =>
  item({ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) });
const total = (value: unknown) => ({
  method: 'thread/tokenUsage/updated',
  params: { threadId: thread, turnId: turn, tokenUsage: { total: value, last: value } },
});
const terminal = { method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status: 'completed' } } };

test('Codex: each physical response counts once; replayed frames and reconnect repeats are duplicates', () => {
  const ledger = new UsageLedger('codex');
  const frames = [
    call('c1', 'exec_command', { cmd: 'python3 batch.py' }),
    response('resp_1', usage(1000, 800, 100, 50, 20)),
    call('p1', 'write_stdin', { session_id: 7, chars: '', yield_time_ms: 1000 }),
    response('resp_2', usage(1200, 1000, 0, 30, 10)),
    call('s1', 'write_stdin', { session_id: 7, chars: 'next\n' }),
    call('w1', 'wait', {}),
    response('resp_3', usage(1300, 1100, 0, 40, 0)),
    total(usage(3500, 2900, 100, 120, 30)),
    terminal,
  ];
  for (const frame of frames) ledger.observe(frame);
  // Reconnect/recovery replays the same frames: nothing is counted twice.
  for (const frame of frames) ledger.observe(frame);
  const report = ledger.report();
  assert.equal(report.responses.length, 3);
  assert.deepEqual(
    report.responses.map((entry) => [entry.key, entry.duplicates]),
    [
      ['codex:thread-1:resp_1', 1],
      ['codex:thread-1:resp_2', 1],
      ['codex:thread-1:resp_3', 1],
    ]
  );
  assert.deepEqual(report.totals, {
    input: 3500,
    ordinaryInput: 3500 - 2900 - 100,
    cacheRead: 2900,
    cacheWrite: 100,
    cacheWrite5m: null,
    cacheWrite1h: null,
    cacheWrite30m: null,
    cacheWrite12h: null,
    output: 120,
    reasoning: 30,
  });
  // Calls belong to the response that issued them: an empty poll, stdin and an internal wait are distinct.
  assert.deepEqual(report.responses[0]!.calls, { commands: 1, emptyPolls: 0, stdin: 0, web: 0, internal: 0 });
  assert.deepEqual(report.responses[1]!.calls, { commands: 0, emptyPolls: 1, stdin: 0, web: 0, internal: 0 });
  assert.deepEqual(report.responses[2]!.calls, { commands: 0, emptyPolls: 0, stdin: 1, web: 0, internal: 1 });
  assert.equal(report.accounting, 'complete');
  assert.deepEqual(report.reasons, []);
  assert.equal(report.difference!.input, 0);
});

test('Codex: out-of-order completions, genuine retries and conflicting repeats', () => {
  const ledger = new UsageLedger('codex');
  ledger.observe(response('resp_b', usage(200, 0, 0, 20, 0)));
  ledger.observe(response('resp_a', usage(100, 0, 0, 10, 0)));
  // A stream error that will be retried: that attempt's usage is unknown; the retry is a new response.
  ledger.observe({
    method: 'error',
    params: { threadId: thread, turnId: turn, error: { message: 'x' }, willRetry: true },
  });
  ledger.observe(response('resp_c', usage(150, 0, 0, 15, 0)));
  // The same response reported again with a different value: retained as the larger value, flagged.
  ledger.observe(response('resp_a', usage(100, 0, 0, 12, 0)));
  ledger.observe(terminal);
  const report = ledger.report();
  assert.deepEqual(
    report.responses.map((entry) => entry.key),
    ['codex:thread-1:resp_b', 'codex:thread-1:resp_a', 'codex:thread-1:resp_c']
  );
  assert.equal(report.responses[1]!.conflict, true);
  assert.equal(report.responses[1]!.usage.output, 12);
  assert.equal(report.totals.output, 20 + 12 + 15);
  assert.equal(report.attemptsWithoutUsage, 1);
  assert.equal(report.accounting, 'lower_bound');
  assert.deepEqual(report.reasons, ['attempts_without_usage', 'conflicting_repeats']);
});

test('Codex: compaction without a response identity shows as a retained discrepancy, never a replacement', () => {
  const ledger = new UsageLedger('codex');
  ledger.observe(response('resp_1', usage(1000, 0, 0, 100, 50)));
  ledger.observe({
    method: 'item/completed',
    params: { threadId: thread, turnId: turn, item: { id: 'compact-1', type: 'contextCompaction' } },
  });
  ledger.observe({
    method: 'item/completed',
    params: { threadId: thread, turnId: turn, item: { id: 'compact-1', type: 'contextCompaction' } },
  });
  ledger.observe(total(usage(1400, 0, 0, 160, 50)));
  ledger.observe(terminal);
  const report = ledger.report();
  assert.equal(report.compactions, 1);
  assert.equal(report.totals.input, 1000);
  assert.equal(report.aggregate!.usage.input, 1400);
  assert.equal(report.difference!.input, 400);
  assert.equal(report.difference!.output, 60);
  assert.equal(report.accounting, 'lower_bound');
  assert.deepEqual(report.reasons, ['compaction_usage_unverified', 'aggregate_exceeds_responses']);

  // The reverse discrepancy (thread total below the observed responses): every response still counts once.
  const under = new UsageLedger('codex');
  under.observe(response('resp_1', usage(1000, 0, 0, 100, 0)));
  under.observe(response('resp_2', usage(1000, 0, 0, 100, 0)));
  under.observe(total(usage(1000, 0, 0, 100, 0)));
  under.observe(terminal);
  const lower = under.report();
  assert.equal(lower.totals.input, 2000);
  assert.equal(lower.difference!.input, -1000);
  assert.equal(lower.accounting, 'complete');
});

test('Codex: incomplete responses and a missing terminal stay unavailable or lower bounds, never zero', () => {
  const ledger = new UsageLedger('codex');
  ledger.observe(response('resp_1', usage(1000, 100, 0, 10, 0)));
  ledger.observe(response('resp_2', null));
  ledger.observe(call('c1', 'exec_command', { cmd: 'sleep 1' }));
  const report = ledger.report();
  assert.equal(report.responses.length, 2);
  assert.equal(report.responses[1]!.complete, false);
  assert.equal(report.responses[1]!.usage.input, null);
  assert.equal(report.totals.input, 1000, 'known responses remain a lower bound');
  assert.equal(report.accounting, 'lower_bound');
  assert.deepEqual(report.reasons, ['incomplete_response_usage', 'no_terminal', 'calls_without_completed_response']);
  assert.deepEqual(report.unattributedCalls, { commands: 1, emptyPolls: 0, stdin: 0, web: 0, internal: 0 });
  assert.equal(new UsageLedger('codex').report().accounting, 'unavailable');
});

test('Codex compatibility: older harness shapes stay truthful', () => {
  // No cacheWriteInputTokens: write and ordinary input are unavailable, not zero.
  const old = codexUsage(usage(1000, 600, undefined, 40, 10))!;
  assert.equal(old.cacheWrite, null);
  assert.equal(old.ordinaryInput, null);
  assert.equal(old.cacheRead, 600);
  // Reasoning above output is not a subset: withheld.
  assert.equal(codexUsage(usage(10, 0, 0, 5, 6))!.reasoning, null);
  // A harness without per-response events exposes only an aggregate: no per-request usage is invented.
  const ledger = new UsageLedger('codex');
  ledger.observe(total(usage(5000, 4000, undefined, 100, 50)));
  ledger.observe(terminal);
  const report = ledger.report();
  assert.equal(report.responses.length, 0);
  assert.equal(report.totals.input, null);
  assert.equal(report.accounting, 'unavailable');
  assert.deepEqual(report.reasons, ['aggregate_only']);
  assert.equal(report.aggregate!.usage.cacheRead, 4000);
  assert.equal(report.difference, null);
  // A response without the newer write field leaves the totals a lower bound.
  const partial = new UsageLedger('codex');
  partial.observe(response('resp_1', usage(1000, 600, undefined, 40, 10)));
  partial.observe(terminal);
  assert.equal(partial.report().accounting, 'lower_bound');
  assert.equal(partial.report().totals.cacheWrite, null);
  // Unknown and malformed frames never throw into the adapter.
  for (const frame of [null, 1, 'x', { method: 'rawResponse/completed', params: { responseId: 'bad id!' } }, { id: 4 }])
    partial.observe(frame);
  assert.equal(partial.report().responses.length, 1);
});

const claudeMessage = (id: string, value: Record<string, unknown>, content: unknown[] = []) => ({
  type: 'assistant',
  session_id: 's',
  message: { id, model: 'claude-opus-5-5', usage: value, content },
});
const claude = (input: number, read: number, five: number, hour: number, output: number) => ({
  input_tokens: input,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: five + hour,
  cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour },
  output_tokens: output,
  service_tier: 'standard',
});

test('Claude Code: streamed growth and repeated assistant frames are one response; aggregates reconcile', () => {
  const ledger = new UsageLedger('claude_code');
  ledger.observe({
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: { id: 'msg_1', model: 'claude-opus-5-5', usage: claude(10, 500, 100, 0, 1) },
    },
  });
  ledger.observe({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 80 } } });
  ledger.observe({ type: 'stream_event', event: { type: 'message_stop' } });
  const bash = { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'python3 x.py' } };
  ledger.observe(claudeMessage('msg_1', claude(10, 500, 100, 0, 80), [bash]));
  ledger.observe(claudeMessage('msg_1', claude(10, 500, 100, 0, 80), [bash]));
  ledger.observe(claudeMessage('msg_2', claude(20, 600, 0, 50, 40)));
  ledger.observe({ type: 'system', subtype: 'compact_boundary' });
  ledger.observe({
    type: 'result',
    subtype: 'success',
    is_error: false,
    modelUsage: {
      'claude-opus-5-5': {
        inputTokens: 30,
        cacheReadInputTokens: 1100,
        cacheCreationInputTokens: 150,
        outputTokens: 120,
      },
      // A helper request (for example compaction) has no message identity in the stream.
      'claude-haiku-5-5': { inputTokens: 900, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 60 },
    },
  });
  const report = ledger.report();
  assert.equal(report.responses.length, 2);
  // The models the aggregate reports usage for are kept by name: whatever it counts beyond the identified
  // responses ran on one of them (here the helper's).
  assert.deepEqual(report.aggregate!.models, ['claude-haiku-5-5', 'claude-opus-5-5']);
  const [first, second] = report.responses;
  assert.equal(first!.usage.output, 80);
  assert.equal(first!.revisions, 1);
  assert.equal(first!.duplicates, 2);
  assert.equal(first!.conflict, false);
  assert.equal(first!.serviceTier, 'standard');
  assert.deepEqual(first!.calls, { commands: 1, emptyPolls: 0, stdin: 0, web: 0, internal: 0 });
  assert.equal(first!.usage.input, 10 + 500 + 100);
  assert.equal(first!.usage.cacheWrite5m, 100);
  assert.equal(second!.usage.cacheWrite1h, 50);
  assert.equal(report.totals.cacheWrite, 150);
  assert.equal(report.totals.reasoning, null, 'Claude Code reports no per-message reasoning split');
  assert.equal(report.compactions, 1);
  assert.equal(report.aggregate!.source, 'claude_result');
  assert.deepEqual(report.reasons, ['compaction_usage_unverified', 'aggregate_exceeds_responses']);
  assert.equal(report.difference!.ordinaryInput, 900);
  assert.equal(report.accounting, 'lower_bound');
});

test('Claude Code: inconsistent cache splits and retries are not guessed', () => {
  const split = claudeUsage({ ...claude(1, 2, 3, 4, 5), cache_creation_input_tokens: 10 })!;
  assert.equal(split.cacheWrite, 10);
  assert.equal(split.cacheWrite5m, null);
  assert.equal(split.cacheWrite1h, null);
  const ledger = new UsageLedger('claude_code');
  ledger.observe({ type: 'system', subtype: 'api_retry', error: 'overloaded' });
  ledger.observe(claudeMessage('msg_1', claude(1, 0, 0, 0, 2)));
  ledger.observe({ type: 'result', subtype: 'success', is_error: false });
  assert.equal(ledger.report().attemptsWithoutUsage, 1);
  assert.equal(ledger.report().accounting, 'lower_bound');
});

test('Process restart: replaying the retained capture rebuilds the same ledger, idempotently', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-ledger-'));
  try {
    const frames = [
      call('c1', 'exec_command', { cmd: 'python3 batch.py' }),
      response('resp_1', usage(1000, 800, 100, 50, 20)),
      response('resp_1', usage(1000, 800, 100, 50, 20)),
      response('resp_2', usage(1200, 1000, 0, 30, 10)),
      total(usage(2200, 1800, 100, 80, 30)),
      terminal,
    ];
    const live = new UsageLedger('codex');
    for (const frame of frames) live.observe(frame);
    await fs.writeFile(
      path.join(directory, 'stdout.ndjson'),
      frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''),
      { mode: 0o600 }
    );
    const first = await replayUsageLedger(directory, 'codex');
    const second = await replayUsageLedger(directory, 'codex');
    assert.deepEqual(first, second);
    const { capture, ...replayed } = first;
    assert.deepEqual(replayed, live.report());
    assert.deepEqual(capture, { complete: true, frames: frames.length });
    // A capture cut inside its last frame cannot claim complete accounting.
    await fs.appendFile(path.join(directory, 'stdout.ndjson'), '{"method":"rawResponse/comp');
    const cut = await replayUsageLedger(directory, 'codex');
    assert.equal(cut.capture!.complete, false);
    assert.equal(cut.accounting, 'lower_bound');
    assert(cut.reasons.includes('capture_incomplete'));
    assert.equal(cut.totals.input, 2200);
    // No capture: unavailable.
    const none = await replayUsageLedger(path.join(directory, 'missing'), 'codex');
    assert.equal(none.accounting, 'unavailable');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Failed or unfinished requests keep the accounting a lower bound', () => {
  // Codex: a non-retrying request failure and an unsuccessful turn after complete responses.
  const codex = new UsageLedger('codex');
  codex.observe(response('resp_1', usage(100, 0, 0, 10, 0)));
  codex.observe({
    method: 'error',
    params: { threadId: thread, turnId: turn, error: { message: 'x' }, willRetry: false },
  });
  codex.observe({ method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status: 'failed' } } });
  const failed = codex.report();
  assert.equal(failed.responses[0]!.complete, true);
  assert.equal(failed.attemptsWithoutUsage, 1);
  assert.equal(failed.accounting, 'lower_bound');
  assert.deepEqual(failed.reasons, ['attempts_without_usage', 'failed_terminal']);
  const interrupted = new UsageLedger('codex');
  interrupted.observe(response('resp_1', usage(100, 0, 0, 10, 0)));
  interrupted.observe({
    method: 'turn/completed',
    params: { threadId: thread, turn: { id: turn, status: 'interrupted' } },
  });
  assert.deepEqual(interrupted.report().reasons, ['failed_terminal']);

  // Claude: a streamed message whose start already carries every field, cut off before message_stop.
  const claudeLedger = new UsageLedger('claude_code');
  claudeLedger.observe({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'msg_1', usage: claude(10, 0, 0, 0, 1) } },
  });
  claudeLedger.observe({ type: 'result', subtype: 'error_during_execution', is_error: true });
  const cut = claudeLedger.report();
  assert.equal(cut.responses[0]!.finished, false);
  assert.equal(cut.responses[0]!.complete, false);
  assert.equal(cut.accounting, 'lower_bound');
  assert.deepEqual(cut.reasons, ['incomplete_response_usage', 'failed_terminal']);
  // The same message after message_stop and a successful result is complete.
  const done = new UsageLedger('claude_code');
  done.observe({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'msg_1', usage: claude(10, 0, 0, 0, 1) } },
  });
  done.observe({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 9 } } });
  done.observe({ type: 'stream_event', event: { type: 'message_stop' } });
  done.observe({ type: 'result', subtype: 'success', is_error: false });
  assert.equal(done.report().accounting, 'complete');
});

test('Claude Code: the top-level result usage reconciles when per-model counters are absent', () => {
  const ledger = new UsageLedger('claude_code');
  ledger.observe(claudeMessage('msg_1', claude(10, 100, 0, 0, 5)));
  ledger.observe({
    type: 'result',
    subtype: 'success',
    is_error: false,
    usage: claude(40, 100, 0, 0, 25),
  });
  const report = ledger.report();
  assert.equal(report.aggregate!.source, 'claude_result');
  assert.equal(report.aggregate!.usage.ordinaryInput, 40);
  assert.equal(report.difference!.ordinaryInput, 30);
  assert.equal(report.difference!.output, 20);
  assert.equal(report.accounting, 'lower_bound');
  assert.deepEqual(report.reasons, ['aggregate_exceeds_responses']);
  // An empty or missing usage report is not an aggregate.
  const none = new UsageLedger('claude_code');
  none.observe(claudeMessage('msg_1', claude(10, 100, 0, 0, 5)));
  none.observe({ type: 'result', subtype: 'success', is_error: false, usage: {} });
  assert.equal(none.report().aggregate, null);
  assert.equal(none.report().accounting, 'complete');
});

test('Round-2 regressions: streamed settlement, identity, consistency, merged deltas, partial components, failed calls', () => {
  // A streamed Claude message never stopped stays incomplete even after a successful result.
  const streamed = new UsageLedger('claude_code');
  streamed.observe({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'msg_1', usage: claude(10, 0, 0, 0, 1) } },
  });
  streamed.observe(claudeMessage('msg_2', claude(5, 0, 0, 0, 3)));
  streamed.observe({ type: 'result', subtype: 'success', is_error: false });
  const s = streamed.report();
  assert.deepEqual(
    s.responses.map((entry) => [entry.key, entry.complete]),
    [
      ['claude:msg_1', false],
      ['claude:msg_2', true],
    ]
  );
  assert.equal(s.accounting, 'lower_bound');

  // Completions whose identity is unusable are counted, never silently dropped.
  const unidentified = new UsageLedger('codex');
  unidentified.observe(response('resp_1', usage(100, 0, 0, 10, 0)));
  unidentified.observe(response('resp/with slash', usage(100, 0, 0, 10, 0)));
  unidentified.observe({ method: 'rawResponse/completed', params: { threadId: thread, turnId: turn, usage: null } });
  unidentified.observe(terminal);
  const u = unidentified.report();
  assert.equal(u.unidentifiedResponses, 2);
  assert.equal(u.accounting, 'lower_bound');
  assert.deepEqual(u.reasons, ['unidentified_responses']);
  const claudeUnidentified = new UsageLedger('claude_code');
  claudeUnidentified.observe({
    type: 'assistant',
    message: { id: 'bad id', usage: claude(1, 0, 0, 0, 1), content: [] },
  });
  assert.equal(claudeUnidentified.report().unidentifiedResponses, 1);

  // Counters that contradict each other (cache above the prompt) are not complete.
  const inconsistent = new UsageLedger('codex');
  inconsistent.observe(response('resp_1', usage(10, 8, 5, 1, 0)));
  inconsistent.observe(terminal);
  const i = inconsistent.report();
  assert.equal(i.responses[0]!.inconsistent, true);
  assert.equal(i.responses[0]!.usage.ordinaryInput, null);
  assert.deepEqual(i.reasons, ['incomplete_response_usage', 'inconsistent_breakdown']);

  // A Claude delta that updates only some counters recomputes derived components from the merged counters.
  const merged = new UsageLedger('claude_code');
  merged.observe({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'msg_1', usage: claude(10, 100, 20, 0, 1) } },
  });
  merged.observe({
    type: 'stream_event',
    event: {
      type: 'message_delta',
      usage: {
        cache_creation_input_tokens: 40,
        cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 0 },
        output_tokens: 30,
      },
    },
  });
  merged.observe({ type: 'stream_event', event: { type: 'message_stop' } });
  merged.observe({ type: 'result', subtype: 'success', is_error: false });
  const m = merged.report();
  assert.equal(m.responses[0]!.usage.input, 10 + 100 + 40);
  assert.equal(m.responses[0]!.usage.cacheWrite5m, 40);
  assert.equal(m.accounting, 'complete');

  // A component only some responses reported is named as a partial (lower-bound) total.
  const partial = new UsageLedger('claude_code');
  partial.observe(claudeMessage('msg_1', claude(1, 0, 20, 0, 1)));
  const noSplit = { ...claude(1, 0, 20, 0, 1), cache_creation: undefined };
  partial.observe(claudeMessage('msg_2', noSplit));
  partial.observe({ type: 'result', subtype: 'success', is_error: false });
  const p = partial.report();
  assert.equal(p.totals.cacheWrite, 40);
  assert.equal(p.totals.cacheWrite5m, 20);
  assert.deepEqual(p.partialComponents, ['cacheWrite5m', 'cacheWrite1h']);

  // Calls streamed by a failed attempt are never attributed to the retry's response.
  const failed = new UsageLedger('codex');
  failed.observe(call('c1', 'exec_command', { cmd: 'python3 a.py' }));
  failed.observe({
    method: 'error',
    params: { threadId: thread, turnId: turn, error: { message: 'x' }, willRetry: true },
  });
  failed.observe(call('c2', 'exec_command', { cmd: 'python3 b.py' }));
  failed.observe(response('resp_2', usage(100, 0, 0, 10, 0)));
  failed.observe(terminal);
  const f = failed.report();
  assert.equal(f.responses[0]!.calls.commands, 1);
  assert.deepEqual(f.failedAttemptCalls, { commands: 1, emptyPolls: 0, stdin: 0, web: 0, internal: 0 });
  assert.deepEqual(f.unattributedCalls, { commands: 0, emptyPolls: 0, stdin: 0, web: 0, internal: 0 });
});

test('Recovery publishes a missing ledger once from a private capture, and never without one', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-ledger-'));
  try {
    await ensureUsageLedger(directory, 'codex', { model: null, requestedModel: null });
    await assert.rejects(fs.access(path.join(directory, 'usage-ledger.json')));
    const frames = [response('resp_1', usage(100, 0, 0, 10, 0)), terminal];
    await fs.writeFile(
      path.join(directory, 'stdout.ndjson'),
      frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''),
      { mode: 0o600 }
    );
    await ensureUsageLedger(directory, 'codex', { model: null, requestedModel: null });
    const first = await fs.readFile(path.join(directory, 'usage-ledger.json'), 'utf8');
    assert.equal(JSON.parse(first).accounting, 'complete');
    // A later capture change cannot rewrite a published ledger, and a repeat call is a no-op.
    await fs.appendFile(
      path.join(directory, 'stdout.ndjson'),
      `${JSON.stringify(response('resp_2', usage(1, 0, 0, 1, 0)))}\n`
    );
    await ensureUsageLedger(directory, 'codex', { model: null, requestedModel: null });
    assert.equal(await fs.readFile(path.join(directory, 'usage-ledger.json'), 'utf8'), first);
    // A capture readable by other users is not trusted.
    const shared = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-ledger-'));
    await fs.writeFile(path.join(shared, 'stdout.ndjson'), `${JSON.stringify(terminal)}\n`, { mode: 0o644 });
    assert.equal((await replayUsageLedger(shared, 'codex')).capture!.complete, false);
    await fs.rm(shared, { recursive: true, force: true });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Round-3 regressions: aggregates, compaction, streamed calls, unavailable usage, late growth, unidentified calls', () => {
  // Overlapping Claude reports: per-model counters and top-level usage reconcile by maximum, never by addition.
  const overlap = new UsageLedger('claude_code');
  overlap.observe(claudeMessage('msg_1', claude(10, 0, 0, 0, 5)));
  overlap.observe({
    type: 'result',
    subtype: 'success',
    is_error: false,
    modelUsage: {
      main: { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5 },
    },
    usage: claude(10, 0, 0, 0, 20),
  });
  const o = overlap.report();
  assert.deepEqual(o.aggregate!.models, ['main']);
  // The aggregate's own count of web searches is kept only when every reporting model states one.
  assert.equal(o.aggregate!.webSearchRequests, undefined);
  for (const [modelUsage, expected] of [
    [{ main: { inputTokens: 1, webSearchRequests: 2 }, helper: { inputTokens: 1, webSearchRequests: 3 } }, 5],
    [{ main: { inputTokens: 1, webSearchRequests: 2 }, helper: { inputTokens: 1 } }, undefined],
    [{ main: { inputTokens: 1, webSearchRequests: -1 } }, undefined],
  ] as const) {
    const searched = new UsageLedger('claude_code');
    searched.observe({ type: 'result', subtype: 'success', is_error: false, modelUsage });
    assert.equal(searched.report().aggregate?.webSearchRequests, expected, JSON.stringify(modelUsage));
  }
  // A name that is not a plain model id, or an entry that is not a usage record, names no list at all.
  for (const modelUsage of [{ 'not a model id': { inputTokens: 1 } }, { main: { inputTokens: 1 }, other: 7 }]) {
    const unnamed = new UsageLedger('claude_code');
    unnamed.observe({ type: 'result', subtype: 'success', is_error: false, modelUsage });
    assert.equal(unnamed.report().aggregate?.models, undefined, JSON.stringify(modelUsage));
  }
  assert.equal(o.aggregate!.usage.output, 20);
  assert.equal(o.difference!.output, 15);
  assert.deepEqual(o.reasons, ['aggregate_exceeds_responses']);

  // A helper reporting only ordinary input still proves unobserved consumption.
  const helper = new UsageLedger('claude_code');
  helper.observe(claudeMessage('msg_1', claude(10, 0, 0, 0, 5)));
  helper.observe({
    type: 'result',
    subtype: 'success',
    is_error: false,
    modelUsage: {
      main: { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5 },
      helper: { inputTokens: 200 },
    },
  });
  const h = helper.report();
  assert.equal(h.difference!.ordinaryInput, 200);
  // The helper omitted cache counters: the main model's known values remain, named as lower bounds.
  assert.equal(h.aggregate!.usage.cacheRead, 0);
  assert.deepEqual(h.aggregate!.partial, ['input', 'cacheRead', 'cacheWrite', 'output']);
  assert.equal(h.accounting, 'lower_bound');
  assert.deepEqual(h.reasons, ['aggregate_exceeds_responses', 'partial_aggregate']);

  // A compaction with no aggregate to show its consumption keeps the accounting a lower bound.
  const compacted = new UsageLedger('codex');
  compacted.observe(response('resp_1', usage(100, 0, 0, 10, 0)));
  compacted.observe({
    method: 'item/completed',
    params: { threadId: thread, turnId: turn, item: { id: 'c-1', type: 'contextCompaction' } },
  });
  compacted.observe(terminal);
  assert.deepEqual(compacted.report().reasons, ['compaction_usage_unverified']);

  // A tool call streamed before an interrupted Claude message is still attributed to that message.
  const streamedCall = new UsageLedger('claude_code');
  streamedCall.observe({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'msg_1', usage: claude(10, 0, 0, 0, 1) } },
  });
  const bash = { type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} };
  streamedCall.observe({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: bash } });
  streamedCall.observe(claudeMessage('msg_1', claude(10, 0, 0, 0, 1), [bash]));
  streamedCall.observe({ type: 'result', subtype: 'error_during_execution', is_error: true });
  assert.equal(streamedCall.report().responses[0]!.calls.commands, 1);

  // Identified responses without any usable counter: usage is unavailable, identities are kept.
  const nothing = new UsageLedger('codex');
  nothing.observe(response('resp_1', null));
  nothing.observe(terminal);
  const n = nothing.report();
  assert.equal(n.responses.length, 1);
  assert.equal(n.accounting, 'unavailable');
  assert.deepEqual(n.reasons, ['no_response_usage', 'incomplete_response_usage']);

  // After message_stop, a stale (smaller) assistant snapshot is ignored; a larger value is a conflict.
  const late = (output: number) => {
    const ledger = new UsageLedger('claude_code');
    ledger.observe({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg_1', usage: claude(10, 0, 0, 0, 1) } },
    });
    ledger.observe({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 50 } } });
    ledger.observe({ type: 'stream_event', event: { type: 'message_stop' } });
    ledger.observe(claudeMessage('msg_1', claude(10, 0, 0, 0, output)));
    ledger.observe({ type: 'result', subtype: 'success', is_error: false });
    return ledger.report();
  };
  assert.equal(late(20).responses[0]!.conflict, false);
  assert.equal(late(20).responses[0]!.usage.output, 50);
  assert.equal(late(20).accounting, 'complete');
  assert.equal(late(70).responses[0]!.conflict, true);
  assert.deepEqual(late(70).reasons, ['conflicting_repeats']);

  // Calls before an unidentified completion are kept in their own bucket.
  const unidentified = new UsageLedger('codex');
  unidentified.observe(call('c1', 'exec_command', { cmd: 'python3 a.py' }));
  unidentified.observe({ method: 'rawResponse/completed', params: { threadId: thread, turnId: turn, usage: null } });
  unidentified.observe(call('c2', 'write_stdin', { session_id: 1, chars: '' }));
  unidentified.observe(response('resp_2', usage(10, 0, 0, 1, 0)));
  const u = unidentified.report();
  assert.deepEqual(u.unidentifiedResponseCalls, { commands: 1, emptyPolls: 0, stdin: 0, web: 0, internal: 0 });
  assert.deepEqual(u.responses[0]!.calls, { commands: 0, emptyPolls: 1, stdin: 0, web: 0, internal: 0 });
});

test('Round-4 regressions: known aggregate subtotals, compaction, availability, unreadable captures', async () => {
  // A helper omitting a counter cannot erase the main model's proven consumption.
  const subtotal = new UsageLedger('claude_code');
  subtotal.observe(claudeMessage('msg_1', claude(10, 0, 0, 0, 5)));
  subtotal.observe({
    type: 'result',
    subtype: 'success',
    is_error: false,
    modelUsage: {
      main: { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 200 },
      helper: { inputTokens: 0 },
    },
  });
  const s = subtotal.report();
  assert.equal(s.aggregate!.usage.output, 200);
  assert(s.aggregate!.partial.includes('output'));
  assert.equal(s.difference!.output, 195);
  assert.equal(s.accounting, 'lower_bound');

  // A compaction after the last aggregate update is never assumed covered; an empty Codex total is no aggregate.
  const compaction = new UsageLedger('codex');
  compaction.observe(response('resp_1', usage(100, 0, 0, 10, 0)));
  compaction.observe(total(usage(100, 0, 0, 10, 0)));
  compaction.observe({
    method: 'item/completed',
    params: { threadId: thread, turnId: turn, item: { id: 'c-1', type: 'contextCompaction' } },
  });
  compaction.observe(terminal);
  assert.deepEqual(compaction.report().reasons, ['compaction_usage_unverified']);
  const emptyTotal = new UsageLedger('codex');
  emptyTotal.observe(response('resp_1', usage(100, 0, 0, 10, 0)));
  emptyTotal.observe({
    method: 'thread/tokenUsage/updated',
    params: { threadId: thread, turnId: turn, tokenUsage: { total: {}, last: {} } },
  });
  emptyTotal.observe(terminal);
  assert.equal(emptyTotal.report().aggregate, null);

  // A partial aggregate below the per-response sum still cannot certify complete accounting (helper unrepresented).
  const hidden = new UsageLedger('claude_code');
  hidden.observe(claudeMessage('msg_1', claude(10, 100, 0, 0, 5)));
  hidden.observe({
    type: 'result',
    subtype: 'success',
    is_error: false,
    modelUsage: {
      main: { inputTokens: 10, cacheCreationInputTokens: 0, outputTokens: 5 },
      helper: { inputTokens: 0, cacheReadInputTokens: 10, cacheCreationInputTokens: 0, outputTokens: 0 },
    },
  });
  const hd = hidden.report();
  assert.equal(hd.difference!.cacheRead, 10 - 100);
  assert.equal(hd.accounting, 'lower_bound');
  assert.deepEqual(hd.reasons, ['partial_aggregate']);

  // Any usable counter, not only the core ones, makes usage available (as a lower bound).
  const ordinaryOnly = new UsageLedger('claude_code');
  ordinaryOnly.observe(claudeMessage('msg_1', { input_tokens: 100 }));
  ordinaryOnly.observe({ type: 'result', subtype: 'success', is_error: false });
  const o = ordinaryOnly.report();
  assert.equal(o.totals.ordinaryInput, 100);
  assert.equal(o.accounting, 'lower_bound');
  assert.deepEqual(o.reasons, ['incomplete_response_usage']);

  // An unreadable capture publishes nothing, so a later recovery can still replay it correctly.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-ledger-'));
  try {
    await fs.writeFile(path.join(directory, 'stdout.ndjson'), `${JSON.stringify(terminal)}\n`, { mode: 0o644 });
    await ensureUsageLedger(directory, 'codex', { model: null, requestedModel: null });
    await assert.rejects(fs.access(path.join(directory, 'usage-ledger.json')));
    await fs.chmod(path.join(directory, 'stdout.ndjson'), 0o600);
    await ensureUsageLedger(directory, 'codex', { model: null, requestedModel: null });
    assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'usage-ledger.json'), 'utf8')).capture.frames, 1);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Receipts that do not state submission get a ledger only when the capture shows provider work', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-ledger-'));
  try {
    const write = (frames: unknown[]) =>
      fs.writeFile(
        path.join(directory, 'stdout.ndjson'),
        frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''),
        {
          mode: 0o600,
        }
      );
    // Only harness startup frames: no response, attempt or terminal.
    await write([{ type: 'system', subtype: 'init', session_id: 's' }]);
    await ensureUsageLedger(directory, 'claude_code', { model: null, requestedModel: null, requireEvidence: true });
    await assert.rejects(fs.access(path.join(directory, 'usage-ledger.json')));
    // A streamed message that never produced an assembled assistant frame (so no request identity) is evidence.
    await fs.rm(path.join(directory, 'stdout.ndjson'));
    await write([
      { type: 'system', subtype: 'init', session_id: 's' },
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_1', usage: claude(10, 0, 0, 0, 1) } },
      },
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ]);
    await ensureUsageLedger(directory, 'claude_code', {
      model: 'claude-opus-5-5',
      requestedModel: 'claude-opus-5-5',
      requireEvidence: true,
    });
    const ledger = JSON.parse(await fs.readFile(path.join(directory, 'usage-ledger.json'), 'utf8'));
    assert.equal(ledger.responses.length, 1);
    const report = JSON.parse(await fs.readFile(path.join(directory, 'usage-report.json'), 'utf8'));
    assert.equal(report.format, 'coldharvest-usage-report-v1');
    assert.equal(report.lowerBound, true);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('An interrupted publication (second staging link) is settled before the files are trusted', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-ledger-'));
  try {
    const frames = [response('resp_1', usage(100, 0, 0, 10, 0)), terminal];
    await fs.writeFile(
      path.join(directory, 'stdout.ndjson'),
      frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''),
      { mode: 0o600 }
    );
    await ensureUsageLedger(directory, 'codex', { model: 'gpt-6-luna', requestedModel: 'gpt-6-luna' });
    // Simulate a crash between link() and unlink() of each publication's staging name.
    for (const name of ['usage-ledger.json', 'usage-report.json'])
      await fs.link(path.join(directory, name), path.join(directory, `${stagingPrefix(name)}${randomUUID()}.tmp`));
    await ensureUsageLedger(directory, 'codex', { model: 'gpt-6-luna', requestedModel: 'gpt-6-luna' });
    for (const name of ['usage-ledger.json', 'usage-report.json'])
      assert.equal((await fs.stat(path.join(directory, name))).nlink, 1, name);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Codex (#42): built-in searches reported only as webSearch items count as web calls, once each', async () => {
  const { replayLines } = await import('../scripts/stream-fixture.mts');
  const zlib = await import('node:zlib');
  const shaped = JSON.parse(
    zlib
      .gunzipSync(await fs.readFile(new URL('./fixtures/streams/builtin-web-62-2026-11-30-a.json.gz', import.meta.url)))
      .toString()
  );
  const ledger = new UsageLedger('codex');
  const lines = replayLines(shaped, { session: 'unused', model: 'gpt-6.2-astra', effort: 'low' });
  for (const line of [...lines, ...lines]) ledger.observe(JSON.parse(line));
  const report = ledger.report();
  const web = [...report.responses.map((entry) => entry.calls.web), report.unattributedCalls.web].reduce(
    (a, b) => a + b,
    0
  );
  assert.equal(web, 2, 'two searches, a replay of the same frames counts nothing new');
});
