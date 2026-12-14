// #110: an execution's private telemetry is built from its own local files only, redacted and bounded, and sent once.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { telemetryLimits, telemetryPartSchema, telemetryRequestSchema } from '@coldharvest/contracts/go-v2';
import {
  buildExecutionTelemetry,
  redactArguments,
  sendExecutionTelemetry,
  telemetryParts,
  telemetryReceiptFile,
  type TelemetryRoots,
  type TelemetrySession,
} from '../src/launch/telemetry.ts';
import { roundTripFile, roundTripFormat } from '../src/providers/round-trips.ts';
import { usageLedgerFile, usageLedgerFormat } from '../src/providers/usage-ledger.ts';

const scratch: string[] = [];
afterEach(async () => {
  for (const directory of scratch.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});
const home = '/home/participant';
const roots: TelemetryRoots = { home, state: `${home}/.local/state`, temp: '/tmp/ch-run' };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const write = (directory: string, name: string, value: unknown) =>
  fs.writeFile(path.join(directory, name), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
const ndjson = (frames: unknown[]) => frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n';

async function sessionDirectory(files: {
  harness?: unknown;
  ledger?: unknown;
  record?: unknown;
  stream?: string;
  /** Bytes the outcome's inventory bound, when they differ from the stream on disk. */
  bound?: string;
  outcome?: unknown;
}): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-telemetry-'));
  scratch.push(directory);
  await fs.chmod(directory, 0o700);
  if (files.harness) await write(directory, 'harness.json', files.harness);
  if (files.ledger) await write(directory, usageLedgerFile, files.ledger);
  if (files.record) await write(directory, roundTripFile, { record: files.record, summary: {} });
  const captures = [];
  if (files.stream !== undefined) {
    await write(directory, 'stdout.ndjson', files.stream);
    const bound = files.bound ?? files.stream;
    captures.push({ name: 'stdout.ndjson', sha256: sha(bound), byteLength: Buffer.byteLength(bound) });
  }
  await write(directory, 'outcome.json', { captures, ...(files.outcome ? { outcome: files.outcome } : {}) });
  return directory;
}
const usage = (input: number | null, output: number | null) => ({
  input,
  ordinaryInput: null,
  cacheRead: 100,
  cacheWrite: null,
  cacheWrite5m: null,
  cacheWrite1h: null,
  cacheWrite30m: null,
  cacheWrite12h: null,
  output,
  reasoning: null,
});
const ledger = (responses: { model: string | null; input: number | null; complete: boolean }[]) => ({
  format: usageLedgerFormat,
  harness: 'codex',
  responses: responses.map((value, sequence) => ({
    key: `r${sequence}`,
    sequence,
    model: value.model,
    usage: usage(value.input, 40),
    complete: value.complete,
  })),
  attemptsWithoutUsage: 0,
  unidentifiedResponses: 0,
  terminal: true,
});
const call = (id: string, kind: string, startMs: number, endMs: number | null, outputBytes: number | null = null) => ({
  id,
  kind,
  session: null,
  startMs,
  endMs,
  requestedYieldMs: null,
  reportedWallMs: null,
  outputBytes,
  exitMs: null,
});
const record = (calls: unknown[], elapsedMs = 9000, omittedCalls = 0) => ({
  format: roundTripFormat,
  harness: 'codex',
  calls,
  omittedCalls,
  responses: [],
  elapsedMs,
});
const raw = (item: unknown) => ({ method: 'rawResponseItem/completed', params: { item } });
const plain = (directory: string): TelemetrySession => ({ directory, privateTexts: [], credential: null });

test('a Codex execution: commands, polls and retrieval with redacted arguments and exit codes', async () => {
  const stream = ndjson([
    { id: 1, result: { rateLimits: { primary: 5 }, planType: 'pro' } },
    raw({
      type: 'function_call',
      call_id: 'c1',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: `lake build && cat ${home}/.local/state/coldharvest/x /tmp/ch-run/y ~/z` }),
    }),
    raw({
      type: 'function_call_output',
      call_id: 'c1',
      output:
        'Wall time: 1.5 seconds\nProcess exited with code 2\nOriginal token count: 90000\nOutput:\nWarning: truncated output\nerror',
    }),
    raw({
      type: 'function_call',
      call_id: 'c2',
      name: 'write_stdin',
      arguments: JSON.stringify({ session_id: 7, chars: '' }),
    }),
    raw({
      type: 'web_search_call',
      id: 'w1',
      status: 'completed',
      action: { type: 'search', query: 'kourovka 16.21' },
    }),
    raw({
      type: 'web_search_call',
      id: 'w2',
      status: 'failed',
      action: { type: 'open_page', url: 'https://arxiv.org/abs/2611.41032' },
    }),
  ]);
  const directory = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0', command: 'codex', path: `${home}/bin/codex` },
    ledger: ledger([
      { model: 'gpt-6.2-astra', input: 1200, complete: true },
      { model: null, input: null, complete: false },
    ]),
    record: record([
      call('c1', 'command', 10, 1600, 5),
      call('c2', 'empty_poll', 1700, 1800, 0),
      call('w1', 'web', 2000, 2500),
      call('w2', 'web', 3000, 3100),
      call('i1', 'internal', 4000, null),
    ]),
    stream,
  });
  const telemetry = (await buildExecutionTelemetry([plain(directory)], roots))!;
  assert.deepEqual(telemetry.execution, {
    harness: { name: 'codex', version: '0.166.0' },
    rawStreams: [{ name: 'stdout.ndjson', sha256: sha(stream), byteLength: Buffer.byteLength(stream) }],
    responses: { observed: 2, omitted: 0, completeness: 'complete', reasons: [] },
    toolCalls: { observed: 5, omitted: 0, completeness: 'complete', reasons: [] },
    retrieval: { searches: 1, fetches: 1, failedSearches: 0, failedFetches: 1, completeness: 'complete' },
    elapsedMs: 9000,
  });
  assert.deepEqual(telemetry.responses, [
    {
      sequence: 0,
      model: 'gpt-6.2-astra',
      tokens: { input: 1200, cacheRead: 100, cacheWrite: null, output: 40, reasoning: null },
      complete: true,
    },
    {
      sequence: 1,
      model: null,
      tokens: { input: null, cacheRead: 100, cacheWrite: null, output: 40, reasoning: null },
      complete: false,
    },
  ]);
  assert.deepEqual(
    telemetry.toolCalls.map(({ sequence, kind, name, arguments: args, exitCode, failed, outputTruncated, endMs }) => ({
      sequence,
      kind,
      name,
      args,
      exitCode,
      failed,
      outputTruncated,
      endMs,
    })),
    [
      {
        sequence: 0,
        kind: 'command',
        name: 'exec_command',
        args: 'lake build && cat <state>/coldharvest/x <tmp>/y ~/z',
        exitCode: 2,
        failed: true,
        outputTruncated: true,
        endMs: 1600,
      },
      {
        sequence: 1,
        kind: 'empty_poll',
        name: 'write_stdin',
        args: '',
        exitCode: null,
        failed: null,
        outputTruncated: null,
        endMs: 1800,
      },
      {
        sequence: 2,
        kind: 'web_search',
        name: 'web_search',
        args: 'kourovka 16.21',
        exitCode: null,
        failed: false,
        outputTruncated: null,
        endMs: 2500,
      },
      {
        sequence: 3,
        kind: 'web_fetch',
        name: 'web_search',
        args: 'https://arxiv.org/abs/2611.41032',
        exitCode: null,
        failed: true,
        outputTruncated: null,
        endMs: 3100,
      },
      {
        sequence: 4,
        kind: 'internal',
        name: null,
        args: null,
        exitCode: null,
        failed: null,
        outputTruncated: null,
        endMs: null,
      },
    ]
  );
  // Nothing account-level or local survives: no rate limits, plan type, harness path or home directory.
  const sent = JSON.stringify(telemetryParts(telemetry));
  for (const needle of ['rateLimits', 'planType', '"pro"', home, '/tmp/ch-run', 'participant'])
    assert.ok(!sent.includes(needle), needle);
});

test('a Claude Code execution: a private input or the credential drops the arguments, never the call', async () => {
  const secret = 'sk-ant-api03-' + 'x'.repeat(40);
  const directory = await sessionDirectory({
    harness: { harness: 'claude', version: '2.1.314' },
    ledger: { ...ledger([{ model: 'claude-opus-5-5', input: 10, complete: true }]), harness: 'claude_code' },
    record: {
      ...record([call('t1', 'command', 0, 10), call('t2', 'command', 20, 30), call('t3', 'web', 40, 50)]),
      harness: 'claude_code',
    },
    stream: ndjson([
      { type: 'system', subtype: 'init', cwd: home, apiKeySource: 'ANTHROPIC_API_KEY' },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: { command: `echo ${secret}` } },
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'cat private-context-marker.txt' } },
            { type: 'tool_use', id: 't3', name: 'WebFetch', input: { url: 'https://example.org/a', prompt: 'p' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
            { type: 'tool_result', tool_use_id: 't2', content: 'no such file', is_error: true },
            { type: 'tool_result', tool_use_id: 't3', content: 'page' },
          ],
        },
      },
    ]),
  });
  const telemetry = (await buildExecutionTelemetry(
    [{ directory, privateTexts: ['private-context-marker'], credential: (text) => text.includes(secret) }],
    roots
  ))!;
  assert.deepEqual(telemetry.execution.harness, { name: 'claude_code', version: '2.1.314' });
  assert.deepEqual(
    telemetry.toolCalls.map(({ kind, name, arguments: args, argumentsTruncated, failed }) => [
      kind,
      name,
      args,
      argumentsTruncated,
      failed,
    ]),
    [
      ['command', 'Bash', null, false, false],
      ['command', 'Bash', null, false, true],
      ['web_fetch', 'WebFetch', 'https://example.org/a', false, false],
    ]
  );
  const sent = JSON.stringify(telemetryParts(telemetry));
  for (const needle of [secret, 'private-context-marker', 'apiKeySource', 'init'])
    assert.ok(!sent.includes(needle), needle);
});

test('missing sources are unavailable, bounds cut rows into omitted counts, and every part fits the contract', async () => {
  // No ledger, no round-trip record, no stream: only the harness is known.
  const bare = await sessionDirectory({ harness: { harness: 'codex', version: 'nightly build' } });
  const empty = (await buildExecutionTelemetry([plain(bare)], roots))!;
  assert.deepEqual(empty.execution, {
    harness: { name: 'codex', version: null },
    rawStreams: [],
    responses: { observed: 0, omitted: 0, completeness: 'unavailable', reasons: ['ledger_missing'] },
    toolCalls: {
      observed: 0,
      omitted: 0,
      completeness: 'unavailable',
      reasons: ['round_trips_missing', 'stream_unavailable'],
    },
    retrieval: { searches: 0, fetches: 0, failedSearches: 0, failedFetches: 0, completeness: 'unavailable' },
    elapsedMs: null,
  });
  assert.equal(await buildExecutionTelemetry([plain(await sessionDirectory({}))], roots), null);

  // A first session past every bound, then a repair session whose times follow it.
  const long = 'a'.repeat(telemetryLimits.argumentsBytes + 10);
  const many = Array.from({ length: telemetryLimits.toolCalls + 3 }, (_, i) => call(`c${i}`, 'command', i, i + 1));
  const first = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    ledger: ledger(
      Array.from({ length: telemetryLimits.responses + 1 }, () => ({ model: 'm', input: 1000, complete: true }))
    ),
    record: record(many, 10_000, 2),
    stream: ndjson([
      raw({ type: 'function_call', call_id: 'c0', name: 'exec_command', arguments: JSON.stringify({ cmd: long }) }),
    ]),
  });
  const repair = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    record: record([call('r0', 'command', 5, 6)], 50),
    stream: '',
  });
  const full = (await buildExecutionTelemetry([plain(first), plain(repair)], roots))!;
  assert.equal(full.responses.length, telemetryLimits.responses);
  assert.equal(full.toolCalls.length, telemetryLimits.toolCalls);
  assert.deepEqual(full.execution.responses, {
    observed: telemetryLimits.responses + 1,
    omitted: 1,
    completeness: 'partial',
    reasons: ['ledger_missing', 'responses_over_bound'],
  });
  assert.deepEqual(full.execution.toolCalls, {
    observed: telemetryLimits.toolCalls + 3 + 2 + 1,
    omitted: 3 + 2 + 1,
    completeness: 'partial',
    reasons: ['round_trip_capacity', 'tool_calls_over_bound'],
  });
  assert.deepEqual(
    full.execution.rawStreams.map(({ name }) => name),
    ['stdout.ndjson', 'repair-1-stdout.ndjson']
  );
  assert.equal(full.execution.elapsedMs, 10_050);
  assert.equal(full.toolCalls[0]!.arguments!.length, telemetryLimits.argumentsBytes);
  assert.equal(full.toolCalls[0]!.argumentsTruncated, true);
  const parts = telemetryParts(full);
  assert.equal(
    parts.length,
    1 +
      telemetryLimits.responses / telemetryLimits.responsesPerPart +
      telemetryLimits.toolCalls / telemetryLimits.toolCallsPerPart
  );
  for (const part of parts) {
    assert.equal(telemetryPartSchema.safeParse(part).success, true);
    assert.equal(
      telemetryRequestSchema.safeParse({
        protocol: 'go-v2',
        idempotencyKey: '00000000-0000-4000-8000-000000000000',
        dispatchId: '00000000-0000-4000-8000-000000000001',
        clientExecutionId: '00000000-0000-4000-8000-000000000002',
        part,
      }).success,
      true
    );
  }
});

test('a session without a round-trip record lists its calls from the stream; text and counts fit the contract', async () => {
  const directory = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    ledger: {
      ...ledger([{ model: 'm', input: 100, complete: true }]),
      responses: [
        {
          key: 'r0',
          sequence: 0,
          model: ' ',
          usage: { ...usage(100, 10), cacheRead: 90, cacheWrite: 20, reasoning: 11 },
          complete: true,
        },
      ],
    },
    stream: ndjson([
      raw({
        type: 'function_call',
        call_id: 'c1',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: '\u4e00'.repeat(700) }),
      }),
      raw({ type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 0\nOutput:\n' }),
      // A command cut off before its result, with a lone surrogate the stream carried as an escape.
      raw({
        type: 'function_call',
        call_id: 'c2',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'echo \ud83d' }),
      }),
      {
        method: 'item/completed',
        params: {
          item: { type: 'webSearch', id: 'w1', query: 'q', action: { type: 'search', query: 'q' }, results: [] },
        },
      },
      // An output whose call was never seen is not a call.
      raw({ type: 'function_call_output', call_id: 'orphan', output: 'x' }),
    ]),
  });
  const telemetry = (await buildExecutionTelemetry([plain(directory)], roots))!;
  assert.deepEqual(telemetry.execution.toolCalls, {
    observed: 3,
    omitted: 0,
    completeness: 'partial',
    reasons: ['round_trips_missing'],
  });
  assert.deepEqual(telemetry.execution.retrieval, {
    searches: 1,
    fetches: 0,
    failedSearches: 0,
    failedFetches: 0,
    completeness: 'complete',
  });
  assert.equal(telemetry.execution.elapsedMs, null);
  assert.deepEqual(
    telemetry.toolCalls.map(({ kind, exitCode, failed, complete, startMs, argumentsTruncated }) => [
      kind,
      exitCode,
      failed,
      complete,
      startMs,
      argumentsTruncated,
    ]),
    [
      ['command', 0, false, true, null, true],
      ['command', null, null, false, null, false],
      ['web_search', null, false, true, null, false],
    ]
  );
  // Cut at 2,048 bytes between characters (682 three-byte characters), and made well-formed.
  assert.equal(telemetry.toolCalls[0]!.arguments, '\u4e00'.repeat(682));
  assert.equal(telemetry.toolCalls[1]!.arguments, 'echo \ufffd');
  // Contradictory counts are sent as unknown, the response as incomplete; a blank model name as none.
  assert.deepEqual(telemetry.responses, [
    {
      sequence: 0,
      model: null,
      tokens: { input: 100, cacheRead: null, cacheWrite: null, output: 10, reasoning: null },
      complete: false,
    },
  ]);
  assert.deepEqual(telemetry.execution.responses.reasons, ['inconsistent_usage']);
  for (const part of telemetryParts(telemetry)) assert.equal(telemetryPartSchema.safeParse(part).success, true);
});

test("R1: the adapters' own readings of results, the running version, and every gap made visible", async () => {
  // Codex: a yielded command's exit arrives on a later poll; direct web.run is classified by its arguments; the
  // initialized app-server version wins over the probe; the duration comes from the outcome without a timing record.
  const codex = await sessionDirectory({
    harness: { harness: 'codex', version: '0.164.0', initializedVersion: '0.166.0' },
    ledger: { ...ledger([{ model: 'm', input: 1000, complete: true }]), reasons: ['aggregate_exceeds_responses'] },
    outcome: { profile: { elapsedMs: 4321 } },
    stream: ndjson([
      raw({ type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'make' }) }),
      raw({
        type: 'function_call_output',
        call_id: 'c1',
        output: 'Process running with session ID 7\nOutput:\nbuilding',
      }),
      raw({
        type: 'function_call',
        call_id: 'c2',
        name: 'write_stdin',
        arguments: JSON.stringify({ session_id: 7, chars: '' }),
      }),
      raw({ type: 'function_call_output', call_id: 'c2', output: 'Process exited with code 1\nOutput:\nfailed' }),
      raw({
        type: 'function_call',
        call_id: 'd1',
        namespace: 'web',
        name: 'run',
        arguments: JSON.stringify({ search_query: [{ q: 'kourovka 16.21' }] }),
      }),
    ]),
  });
  const first = (await buildExecutionTelemetry([plain(codex)], roots))!;
  assert.deepEqual(first.execution.harness, { name: 'codex', version: '0.166.0' });
  assert.equal(first.execution.elapsedMs, 4321);
  assert.deepEqual(
    first.toolCalls.map(({ kind, exitCode, failed, outputBytes, arguments: args, complete }) => [
      kind,
      exitCode,
      failed,
      outputBytes,
      args,
      complete,
    ]),
    [
      ['command', 1, true, 8, 'make', true],
      ['empty_poll', null, null, 6, '', true],
      ['web_search', null, null, null, 'kourovka 16.21', false],
    ]
  );
  // The search's outcome is unknown, and the ledger said its responses do not cover all usage.
  assert.deepEqual(first.execution.retrieval.completeness, 'partial');
  assert.ok(first.execution.responses.reasons.includes('aggregate_exceeds_responses'));
  assert.equal(first.execution.responses.completeness, 'partial');

  // Claude Code: an explicit exit code and a truncation marker are kept; no provenance file, so the harness
  // comes from the ledger; a stream whose bytes are not the bound capture is not read.
  const claude = await sessionDirectory({
    ledger: { ...ledger([{ model: 'claude-opus-5-5', input: 1000, complete: true }]), harness: 'claude_code' },
    stream: ndjson([
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'lake build' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: 'Exit code 3\nerror ... [120 characters truncated] ... end',
              is_error: true,
            },
          ],
        },
      },
    ]),
  });
  const second = (await buildExecutionTelemetry([plain(claude)], roots))!;
  assert.deepEqual(second.execution.harness, { name: 'claude_code', version: null });
  assert.deepEqual(
    second.toolCalls.map(({ exitCode, failed, outputTruncated }) => [exitCode, failed, outputTruncated]),
    [[3, true, true]]
  );
  const replaced = await sessionDirectory({
    harness: { harness: 'claude', version: '2.1.314' },
    record: { ...record([call('t1', 'command', 0, 5)]), harness: 'claude_code' },
    stream: '{"type":"assistant"}\n',
    bound: 'something else\n',
  });
  const third = (await buildExecutionTelemetry([plain(replaced)], roots))!;
  assert.deepEqual(third.execution.toolCalls.reasons, ['stream_mismatch']);
  assert.deepEqual(
    third.toolCalls.map(({ name, arguments: args }) => [name, args]),
    [[null, null]]
  );

  // A timed record past its capacity leaves retrieval partial: the calls it dropped may have been searches.
  const full = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    record: record([call('w1', 'web', 0, 1)], 10, 5),
    stream: ndjson([
      raw({ type: 'web_search_call', id: 'w1', status: 'completed', action: { type: 'search', query: 'q' } }),
    ]),
  });
  const fourth = (await buildExecutionTelemetry([plain(full)], roots))!;
  assert.deepEqual(fourth.execution.retrieval, {
    searches: 1,
    fetches: 0,
    failedSearches: 0,
    failedFetches: 0,
    completeness: 'partial',
  });
});

test('R1: local roots in every spelling, session secrets and names are withheld or replaced', () => {
  const session = { privateTexts: ['receipt-secret-value'], credential: null };
  const directory = '/home/participant/.local/state/coldharvest/executions/e1';
  const extended: TelemetryRoots = { ...roots, systemTemp: '/tmp', sandbox: '/tmp/coldharvest-1000' };
  const redact = (text: string) => redactArguments(text, extended, session, directory).arguments;
  assert.equal(
    redact(`ls ${directory}/out /tmp/coldharvest-1000/rt /tmp/x`),
    'ls <execution>/out <sandbox>/rt <tmp>/x'
  );
  // Spellings the plain replacement cannot reach withhold the argument.
  assert.equal(redact('{"path":"\\/home\\/participant\\/file"}'), null);
  assert.equal(redact('curl https://x.test/?p=%2Fhome%2Fparticipant%2Ffile'), null);
  // The session receipt, however encoded, never leaves.
  assert.equal(redact('curl -H "Authorization: Bearer receipt-secret-value"'), null);
  assert.equal(redact('{"t":"receipt\\u002dsecret-value"}'), null);
});

test('R2: other credentials, decoded spellings and whole path segments', () => {
  const providerKey = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX0123';
  const receipt = 'r'.repeat(20) + 'RECEIPTvalue123';
  const session = { privateTexts: [receipt, providerKey], credential: null };
  const directory = `${home}/.local/state/coldharvest/executions/e1`;
  const extended: TelemetryRoots = { ...roots, systemTemp: '/tmp', sandbox: '/tmp/coldharvest-1000' };
  const redact = (text: string) => redactArguments(text, extended, session, directory).arguments;
  // The account's other provider key, percent-encoded or in base64, and credential shapes the publication scanner
  // knows (a key signature, an authorization header, a signed URL) never leave.
  assert.equal(redact(`curl 'https://x.test/?k=${encodeURIComponent(providerKey).replaceAll('-', '%2D')}'`), null);
  assert.equal(redact(`echo ${Buffer.from(`token=${receipt}`).toString('base64')} | base64 -d`), null);
  assert.equal(redact('curl -H "x: sk-ant-api03-0123456789abcdefghij"'), null);
  assert.equal(redact('{"authorization": "Bearer abcdef0123456789"}'), null);
  assert.equal(redact('curl "https://bucket.test/o?X-Amz-Signature=0123456789abcdef"'), null);
  // A stray percent sign no longer hides an encoded root elsewhere in the argument.
  assert.equal(redact("curl 'http://x/?p=%2Fhome%2Fparticipant%2Fnotes' && printf '100%'"), null);
  // Only whole path segments are roots; Claude Code's flattened project name withholds.
  assert.equal(
    redact('ls /data/tmpfiles /var/tmp/x /home/participant2 https://h.test/tmp/a'),
    'ls /data/tmpfiles /var/tmp/x /home/participant2 https://h.test/tmp/a'
  );
  assert.equal(redact('ls /tmp/x /tmp'), 'ls <tmp>/x <tmp>');
  assert.equal(redact('cat <sandbox>/-home-participant--local-state-x/tool-results/1.txt'), null);
  // Names are screened like arguments.
  assert.equal(redact('plain text'), 'plain text');
});

test("R2: direct retrieval, damaged streams, the outcome's version and clock, and exit bounds", async () => {
  const directory = await sessionDirectory({
    harness: { harness: 'codex', version: 'not a version' },
    ledger: { ...ledger([{ model: 'm', input: 1000, complete: true }]), reasons: ['capture_incomplete'] },
    outcome: { harnessVersion: '0.166.0', profile: { elapsedMs: 777 } },
    stream:
      ndjson([
        raw({
          type: 'function_call',
          call_id: 'd1',
          namespace: 'web',
          name: 'run',
          arguments: JSON.stringify({ open: [{ ref_id: 'turn0search3' }] }),
        }),
        {
          method: 'item/completed',
          params: { item: { type: 'webSearch', id: 'd1', query: 'display summary', action: { type: 'other' } } },
        },
        raw({ type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'x' }) }),
        raw({ type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 99999999999\nOutput:\n' }),
      ]) + '{"method":"rawResponseItem/compl',
  });
  const built = (await buildExecutionTelemetry([plain(directory)], roots))!;
  assert.deepEqual(built.execution.harness, { name: 'codex', version: '0.166.0' });
  assert.equal(built.execution.elapsedMs, 777);
  assert.deepEqual(
    built.toolCalls.map(({ kind, arguments: args, failed, exitCode }) => [kind, args, failed, exitCode]),
    [
      ['web_fetch', 'turn0search3', false, null],
      ['command', 'x', true, null],
    ]
  );
  assert.ok(built.execution.toolCalls.reasons.includes('stream_damaged'));
  assert.ok(built.execution.toolCalls.reasons.includes('capture_incomplete'));
  assert.equal(built.execution.retrieval.completeness, 'partial');
  for (const part of telemetryParts(built)) assert.ok(telemetryPartSchema.safeParse(part).success);

  // Without any call evidence the outcome's clock is still reported.
  const bare = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    ledger: ledger([]),
    outcome: { profile: { elapsedMs: 55 } },
  });
  const second = (await buildExecutionTelemetry([plain(bare)], roots))!;
  assert.equal(second.execution.elapsedMs, 55);
  assert.equal(second.execution.toolCalls.completeness, 'unavailable');
});

test('R3: the dispatch credential in base64, attached and encoded roots, the budget directory', async () => {
  const key = 'sk-former-0123456789abcdefghijklmn';
  const session = { privateTexts: [], credential: (text: string) => text.includes(key) };
  const directory = `${home}/.local/state/coldharvest/executions/e1`;
  const extended: TelemetryRoots = {
    ...roots,
    systemTemp: '/tmp',
    sandbox: '/tmp/coldharvest-1000',
    budget: '/tmp/coldharvest-1000-status',
  };
  const redact = (text: string) => redactArguments(text, extended, session, directory).arguments;
  // A key replaced since dispatch is known only to the fingerprint check: its base64 copy is withheld too.
  assert.equal(redact(`echo ${Buffer.from(`k=${key}`).toString('base64')}`), null);
  assert.equal(redact(`echo ${Buffer.from(`xyz${key}`).toString('base64url')}`), null);
  // A private root attached to an option, or base64-encoded, withholds; a temporary one attached is not private.
  assert.equal(redact('cc -I/home/participant/include x.c'), null);
  assert.equal(redact(`echo ${Buffer.from(`cat ${directory}/x`).toString('base64')} | base64 -d | sh`), null);
  assert.equal(redact('cc -I/tmp/inc x.c'), 'cc -I/tmp/inc x.c');
  assert.equal(redact('cat /tmp/coldharvest-1000-status/lane/status.json'), 'cat <budget>/lane/status.json');
});

test('R3: unknown retrieval outcomes stay unknown, and unaccounted commands are a gap', async () => {
  const directory = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    ledger: ledger([]),
    stream: ndjson([
      {
        method: 'item/completed',
        params: { item: { type: 'webSearch', id: 'w1', query: 'q', action: { type: 'search', query: 'q' } } },
      },
      { method: 'item/completed', params: { item: { type: 'commandExecution', id: 'x1', command: 'ls' } } },
      raw({ type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'ls' }) }),
      { method: 'item/completed', params: { item: { type: 'commandExecution', id: 'c1', command: 'ls' } } },
    ]),
  });
  const built = (await buildExecutionTelemetry([plain(directory)], roots))!;
  assert.deepEqual(
    built.toolCalls.map(({ kind, failed }) => [kind, failed]),
    [
      ['web_search', null],
      ['command', null],
    ]
  );
  assert.deepEqual(built.execution.retrieval.failedSearches, 0);
  assert.equal(built.execution.retrieval.completeness, 'partial');
  assert.ok(built.execution.toolCalls.reasons.includes('commands_unaccounted'));
  // A companion item of a counted raw call is not a gap.
  const counted = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    ledger: ledger([]),
    stream: ndjson([
      raw({ type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'ls' }) }),
      { method: 'item/completed', params: { item: { type: 'commandExecution', id: 'c1', command: 'ls' } } },
    ]),
  });
  const second = (await buildExecutionTelemetry([plain(counted)], roots))!;
  assert.ok(!second.execution.toolCalls.reasons.includes('commands_unaccounted'));
});

test('R4: wrapped base64 is screened whole; streamed and nested calls the inventory lacks are a gap', async () => {
  const key = 'sk-former-0123456789abcdefghijklmnopqrstuvwxyz';
  const encoded = Buffer.from(`key=${key}`).toString('base64');
  const wrapped = (separator: string) => `printf '${encoded.slice(0, 20)}${separator}${encoded.slice(20)}' | base64 -d`;
  const directory = `${home}/.local/state/coldharvest/executions/e1`;
  for (const session of [
    { privateTexts: [key], credential: null },
    { privateTexts: [], credential: (text: string) => text.includes(key) },
  ])
    for (const separator of ['\n', '\\n', ' \n  '])
      assert.equal(redactArguments(wrapped(separator), roots, session, directory).arguments, null);

  const claude = await sessionDirectory({
    harness: { harness: 'claude', version: '2.1.314' },
    ledger: { ...ledger([]), harness: 'claude_code' },
    stream: ndjson([
      {
        type: 'stream_event',
        event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 't9', name: 'Bash' } },
      },
    ]),
  });
  assert.ok(
    (await buildExecutionTelemetry([plain(claude)], roots))!.execution.toolCalls.reasons.includes('calls_unlisted')
  );
  const codex = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    ledger: ledger([]),
    stream: ndjson([
      { method: 'item/completed', params: { item: { type: 'mcpToolCall', id: 'm1', status: 'failed' } } },
    ]),
  });
  const built = (await buildExecutionTelemetry([plain(codex)], roots))!;
  assert.ok(built.execution.toolCalls.reasons.includes('calls_unlisted'));
  assert.equal(built.execution.retrieval.completeness, 'partial');
});

test('telemetry is sent once; a failed send leaves no receipt and changes nothing else', async () => {
  const directory = await sessionDirectory({
    harness: { harness: 'codex', version: '0.166.0' },
    ledger: ledger([{ model: 'm', input: 1000, complete: true }]),
    record: record([call('c1', 'command', 0, 1)]),
    stream: '',
  });
  const before = await fs.readdir(directory);
  assert.equal(
    await sendExecutionTelemetry(
      async () => {
        throw new Error('PROTOCOL_UNSUPPORTED');
      },
      [plain(directory)],
      roots
    ),
    'failed'
  );
  assert.deepEqual(await fs.readdir(directory), before);
  const sent: string[] = [];
  assert.equal(await sendExecutionTelemetry(async (part) => sent.push(part.kind), [plain(directory)], roots), 'sent');
  assert.deepEqual(sent, ['execution', 'responses', 'tool_calls']);
  assert.ok((await fs.readdir(directory)).includes(telemetryReceiptFile));
  assert.equal(
    await sendExecutionTelemetry(async (part) => sent.push(part.kind), [plain(directory)], roots),
    'already_sent'
  );
  assert.equal(sent.length, 3);
  assert.equal(await sendExecutionTelemetry(async () => {}, [], roots), 'unavailable');
});
