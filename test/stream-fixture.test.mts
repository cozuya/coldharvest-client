// Recorded-stream fixtures (#57 R7d): a capture becomes shape only, and the emulator replays it.
import { classifyFailure } from '../src/providers/types.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import zlib from 'node:zlib';
import * as fs from 'node:fs/promises';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import { launchSettlement } from '../src/launch/engine.ts';
import {
  contentStrings,
  replayLines,
  shapeFixture,
  streamFixtureFormat,
  type StreamFixture,
} from '../scripts/stream-fixture.mts';
import { launchOutput, nativeFixture } from './helpers/launch-native.mts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;
const streams = path.join(import.meta.dirname, 'fixtures', 'streams');
const recorded = async (name: string): Promise<StreamFixture> =>
  JSON.parse(zlib.gunzipSync(await fs.readFile(path.join(streams, name))).toString());

// A synthetic capture in the shape of a Claude Code stream, carrying text that must never survive.
const secret = 'SYNTHETIC PRIVATE CONTENT that must not survive';
const capture = (session: string, model: string, servers: unknown[] = []) =>
  [
    {
      type: 'system',
      subtype: 'init',
      session_id: session,
      model,
      cwd: `/home/someone/${secret}`,
      tools: ['WebSearch', 'WebFetch', 'StructuredOutput'],
      mcp_servers: servers,
      plugins: [{ name: 'private-plugin', path: '/x' }],
      uuid: 'u-1',
    },
    // A frame type and a system subtype no adapter knows, and the harness's own retry notice (R3a, R3c).
    { type: 'telemetry_v9', session_id: session, data: { note: secret }, uuid: 'u-2' },
    { type: 'system', subtype: 'future_notice', session_id: session, detail: secret, uuid: 'u-3' },
    {
      type: 'system',
      subtype: 'api_retry',
      session_id: session,
      attempt: 1,
      max_retries: 10,
      error: 'server_error',
      uuid: 'u-4',
    },
    {
      type: 'assistant',
      session_id: session,
      parent_tool_use_id: null,
      uuid: 'u-5',
      message: {
        id: 'msg_1',
        model,
        role: 'assistant',
        content: [
          { type: 'text', text: secret },
          { type: 'tool_use', id: 'toolu_1', name: 'WebSearch', input: { query: secret, [secret]: 1 } },
        ],
        usage: { input_tokens: 5, output_tokens: 7 },
      },
    },
    {
      type: 'user',
      session_id: session,
      parent_tool_use_id: null,
      uuid: 'u-6',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'web_search_result', title: secret, url: `https://example.invalid/${secret}` }],
          },
        ],
      },
      tool_use_result: { query: secret, results: [secret] },
    },
    {
      type: 'assistant',
      session_id: session,
      parent_tool_use_id: null,
      uuid: 'u-7',
      message: {
        id: 'msg_2',
        model,
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_2',
            name: 'StructuredOutput',
            input: { kind: 'novelty', explanation: secret, stars: 4, matches: true },
          },
        ],
        usage: { input_tokens: 5, output_tokens: 7 },
      },
    },
    {
      type: 'result',
      subtype: 'error_max_structured_output_retries',
      is_error: true,
      session_id: session,
      result: secret,
      errors: [secret],
      num_turns: 3,
      uuid: 'u-8',
      usage: { input_tokens: 10, output_tokens: 14 },
    },
  ].map((frame) => JSON.stringify(frame));

test('a fixture keeps frame types, field names, sizes and codes, and no content string', () => {
  const lines = [
    ...capture('11111111-1111-4111-8111-111111111111', 'synthetic-model', [
      { name: 'private-server', status: 'connected' },
    ]),
    'not json at all',
    '',
  ];
  const fixture = shapeFixture(lines);
  const text = JSON.stringify(fixture);
  assert.equal(fixture.format, streamFixtureFormat);
  assert.equal(fixture.frames.length, 9);
  // Nothing that was said, searched, found or returned, and nothing about the machine, survives.
  for (const gone of [
    secret,
    'SYNTHETIC',
    'someone',
    'private-server',
    'private-plugin',
    'example.invalid',
    'not json',
  ])
    assert(!text.includes(gone), gone);
  assert.deepEqual(contentStrings(fixture), []);
  // The session, the model and every identifier are replaced consistently; references still match.
  assert(!text.includes('11111111') && !text.includes('synthetic-model') && !text.includes('toolu_1'));
  const frames = fixture.frames as any[];
  assert.equal(frames[0].session_id, '$session');
  assert.equal(frames[0].model, '$model');
  assert.equal(frames[4].message.content[1].id, frames[5].message.content[0].tool_use_id);
  // Shape is kept: frame and block types, tool names, codes, counts, and the size of what was replaced.
  assert.deepEqual(frames.map((frame) => [frame.type, frame.subtype]).slice(0, 4), [
    ['system', 'init'],
    ['telemetry_v9', undefined],
    ['system', 'future_notice'],
    ['system', 'api_retry'],
  ]);
  assert.deepEqual(frames[0].tools, ['WebSearch', 'WebFetch', 'StructuredOutput']);
  assert.equal(frames[3].error, 'server_error');
  assert.deepEqual(frames[4].message.content[0], { type: 'text', text: { $text: Buffer.byteLength(secret) } });
  assert.deepEqual(frames[4].message.usage, { input_tokens: 5, output_tokens: 7 });
  assert.equal(frames[7].subtype, 'error_max_structured_output_retries');
  // In a model's or a tool's own value even a field name is content (a dictionary keyed by names).
  assert.deepEqual(Object.keys(frames[4].message.content[1].input), ['$key-1', '$key-2']);
  // And there a number or a flag is content as well: only that the field exists is kept.
  assert.deepEqual(frames[6].message.content[0].input, {
    '$key-1': { $text: 7 },
    '$key-2': { $text: Buffer.byteLength(secret) },
    '$key-3': 0,
    '$key-4': false,
  });
  assert.deepEqual(frames[8], { $unparsable: Buffer.byteLength('not json at all') });
  // The check itself finds content a hand-edited fixture would hold.
  const edited = structuredClone(fixture) as any;
  edited.frames[4].message.content[0].text = 'put back by hand';
  edited.frames[4].message.content[1].input = { query: 'x', '$key-2': 4, '$key-3': true };
  edited.frames[7].permission_denials = [{ tool_name: 'WebSearch' }];
  assert.deepEqual(contentStrings(edited), ['put back by hand', 'query', 'x', '4', 'true', 'tool_name', 'WebSearch']);
});

/** Replays `fixture` through the Claude Code adapter as a go-v2 novelty screen. */
async function replay(
  fixture: StreamFixture,
  evidenceArtifactIds: string[] = [],
  /** A replayed frame as the harness wrote it: a fixed harness wording the shape-only fixture replaced. */
  harness: (frame: any, model: string) => any = (frame) => frame
) {
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = { ...launchOutput('novelty'), targetVersionId: fixtureId(2) };
  const file = path.join(f.root, 'replay.ndjson');
  await fs.writeFile(
    file,
    replayLines(fixture, {
      session: f.request.executionId,
      model: f.profile.model.modelId,
      effort: f.profile.model.effort,
    })
      // A harness may also write several frames in place of one.
      .flatMap((line) =>
        [harness(JSON.parse(line), f.profile.model.modelId)].flat().map((frame) => `${JSON.stringify(frame)}\n`)
      )
      .join('')
  );
  f.scenario.replayFile = file;
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  return {
    outcome,
    settlement: launchSettlement(outcome, {
      executionId: fixtureId(8),
      clientExecutionId: f.request.executionId,
      dispatchAuditSha256: '0'.repeat(64),
      evidenceArtifactIds,
    }),
  };
}

test('a replayed capture with an unknown frame and a harness retry runs to its recorded end (R3a, R3c)', async () => {
  const { outcome } = await replay(shapeFixture(capture('22222222-2222-4222-8222-222222222222', 'recorded-model')));
  // The unknown frame type and subtype were counted and skipped, and the retry notice was no stop.
  assert.deepEqual([outcome.launch?.unknownFrames, outcome.launch?.transportRetries], [2, 1]);
  // The recorded session ended with the harness giving up on its output: a refused output, definitely ended.
  assert.deepEqual(
    [outcome.state, outcome.failure, outcome.launch?.terminalStatus],
    ['interrupted', 'invalid_output', 'error_max_structured_output_retries']
  );
});

for (const name of ['screen-2026-11-08-a.json.gz', 'screen-2026-11-09-a.json.gz', 'screen-2026-11-09-b.json.gz'])
  test(`the failed screen ${name} holds no content and, replayed, never settles as output_budget`, async () => {
    const fixture = await recorded(name);
    assert.equal(fixture.format, streamFixtureFormat);
    assert.deepEqual(contentStrings(fixture), []);
    const { outcome, settlement } = await replay(fixture);
    // go-v1 stopped these sessions at its output budget. go-v2 observes the count, and the session's own
    // end decides: the harness gave up on a structured output, which is an output-contract failure.
    assert.notEqual(outcome.failure, 'output_budget');
    assert.notEqual(settlement.cause, 'output_budget');
    assert.deepEqual(
      [outcome.state, outcome.launch?.terminalStatus, settlement.state],
      ['interrupted', 'error_max_structured_output_retries', 'failed']
    );
  });

test('the first live resolver failure is kept as shape only: two refused submissions and no accepted one', async () => {
  // Server #50 B06L, 2026-11-12, Codex on the screen route: the resolver's task input did not list the
  // selectable fields, so its candidate named none and then keys of its own, and `submit` refused both.
  const fixture = await recorded('resolver-2026-11-12-a.json.gz');
  assert.equal(fixture.format, streamFixtureFormat);
  assert.deepEqual(contentStrings(fixture), []);
  const text = JSON.stringify(fixture);
  // Nothing of the task survives: not its text, not a source, not a model name.
  for (const absent of ['sensitivity', 'Boolean', 'http', 'gpt-']) assert.equal(text.includes(absent), false, absent);
  const frames = fixture.frames as { method?: string; params?: { item?: { type?: string } } }[];
  const calls = frames.filter(
    (frame) => frame.method === 'item/completed' && frame.params?.item?.type === 'mcpToolCall'
  );
  // The turn ran to its end with two tool calls (the two refused submissions; their text is not kept).
  assert.equal(calls.length, 2);
  assert.equal(frames.filter((frame) => frame.method === 'turn/completed').length, 1);
});

// The later failures of the first live gate (server #50 B06L, 2026-11-12), each kept as shape only. What
// each showed is fixed and tested where it lives; the fixture is the record of the stream it happened on.
for (const [name, what, frames] of [
  // A Claude Code screen whose own aggregate exceeded its identified responses (the usage bound).
  ['screen-aggregate-2026-11-12-a.json.gz', 'result', 1],
  // A Codex re-screen accepted locally and refused on delivery for dropping a prior lead: its two submissions.
  ['rescreen-2026-11-12-a.json.gz', 'mcpToolCall', 2],
  // A Claude Code resolver that answered `insufficient` without retrieving anything.
  ['resolver-2026-11-12-b.json.gz', 'result', 1],
] as const)
  test(`the live capture ${name} holds no content and keeps its shape`, async () => {
    const fixture = await recorded(name);
    assert.equal(fixture.format, streamFixtureFormat);
    assert.deepEqual(contentStrings(fixture), []);
    const text = JSON.stringify(fixture);
    for (const absent of ['http', 'claude-', 'gpt-', 'conjecture']) assert.equal(text.includes(absent), false, absent);
    const kept = (fixture.frames as { type?: string; method?: string; params?: { item?: { type?: string } } }[]).filter(
      (frame) =>
        what === 'result'
          ? frame.type === 'result'
          : frame.method === 'item/completed' && frame.params?.item?.type === what
    );
    assert.equal(kept.length, frames);
  });

test("what is not known to be the harness's structure is content: denied calls, maps, other servers and sessions", () => {
  const session = '33333333-3333-4333-8333-333333333333';
  const fixture = shapeFixture(
    [
      {
        type: 'system',
        subtype: 'init',
        session_id: session,
        model: 'synthetic-model',
        tools: ['WebSearch', 'mcp__ch__submit', 'mcp__private_server__lookup'],
        mcp_servers: [
          { name: 'ch', status: 'connected' },
          { name: 'private-server', status: 'connected' },
        ],
      },
      // A frame of another session stays another session.
      {
        type: 'assistant',
        session_id: 'another-session',
        message: {
          id: 'm1',
          role: 'assistant',
          // A call of another server's tool, and one of the CH tool.
          content: [
            { type: 'tool_use', id: 't1', name: 'mcp__private_server__lookup', input: {} },
            { type: 'tool_use', id: 't2', name: 'mcp__ch__submit', input: {} },
          ],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        session_id: session,
        // A denied call carries the tool's whole input; a usage map is keyed by a name.
        permission_denials: [
          { tool_name: 'Bash', tool_input: { kind: 'novelty', rating: 4, matches: true, name: 'lemma' } },
        ],
        modelUsage: { 'private-model-name': { costUSD: 1.5 } },
        scores: { private_target_name: 1 },
        'a free text key': 'value',
      },
    ].map((frame) => JSON.stringify(frame))
  );
  const frames = fixture.frames as any[];
  const text = JSON.stringify(fixture);
  for (const gone of ['private', 'lemma', 'novelty', 'Bash', 'another-session', 'free text', '1.5'])
    assert(!text.includes(gone), gone);
  assert.deepEqual(contentStrings(fixture), []);
  // The CH server and tool are the client's own constants and stay, so a go-v2 capture replays past init.
  assert.deepEqual(frames[0].tools, ['WebSearch', 'mcp__ch__submit', { $text: 27 }]);
  assert.deepEqual(frames[0].mcp_servers[0], { name: 'ch', status: 'connected' });
  assert.deepEqual(frames[0].mcp_servers[1], { '$key-1': { $text: 14 }, '$key-2': { $text: 9 } });
  // A called tool's name follows the same rule as the inventory's.
  assert.deepEqual(
    frames[1].message.content.map((block: { name: unknown }) => block.name),
    [{ $text: 27 }, 'mcp__ch__submit']
  );
  const named = structuredClone(fixture) as any;
  named.frames[1].message.content[0].name = 'mcp__private_server__lookup';
  assert.deepEqual(contentStrings(named), ['mcp__private_server__lookup']);
  // Only the capture's own session is bound to the replay's.
  assert.deepEqual([frames[0].session_id, frames[2].session_id], ['$session', '$session']);
  assert.match(frames[1].session_id, /^id-\d+$/);
  assert.deepEqual(frames[2].permission_denials, [
    {
      '$key-1': { $text: 4 },
      '$key-2': { '$key-1': { $text: 7 }, '$key-2': 0, '$key-3': false, '$key-4': { $text: 5 } },
    },
  ]);
  assert.deepEqual(frames[2].scores, { '$key-1': 0 });
  assert.deepEqual(Object.keys(frames[2]).at(-1), '$key-7');
});

test('the gpt-6.2-astra captures (#42) keep built-in search actions and the refusal shape, without content', async () => {
  const ok = await recorded('builtin-web-62-2026-11-30-a.json.gz');
  assert.deepEqual(contentStrings(ok), []);
  const frames = ok.frames as any[];
  const completed = frames.filter((f) => f.method === 'item/completed' && f.params?.item?.type === 'webSearch');
  assert.deepEqual(
    completed.map((f) => f.params.item.action.type),
    ['search', 'other']
  );
  assert.equal(frames.filter((f) => f.params?.item?.type === 'web_search_call').length, 0);
  assert.equal(
    frames.filter((f) => f.params?.item?.type === 'custom_tool_call' && f.params.item.name === 'exec').length,
    2
  );
  const refused = await recorded('reserved-web-run-62-2026-11-30-a.json.gz');
  assert.deepEqual(contentStrings(refused), []);
  const last = (refused.frames as any[]).filter((f) => f.method === 'error' || f.method === 'turn/completed');
  assert.deepEqual(
    last.map((f) => f.method),
    ['error', 'turn/completed']
  );
  assert.equal(last[1].params.turn.status, 'failed');
});

test('the long-haul shortfall capture retains 31 real search calls as content-free replay frames', async () => {
  const fixture = await recorded('long-haul-search-2026-11-13-a.json.gz');
  assert.deepEqual(contentStrings(fixture), []);
  const frames = replayLines(fixture, {
    session: fixtureId(99),
    model: 'synthetic-model',
    effort: 'low',
  }).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return {};
    }
  });
  const searches = frames
    .flatMap((frame) => (frame.type === 'assistant' ? (frame.message?.content ?? []) : []))
    .filter((block) => block.type === 'tool_use' && block.name === 'WebSearch');
  assert.equal(searches.length, 31);
  assert.equal(frames.filter((frame) => frame.type === 'result' && frame.subtype === 'success').length, 1);
  // This was a completed solve, but its canary verdict still must refuse a shortfall.
});

for (const [suffix, calls] of [
  ['a', 4],
  ['b', 2],
  ['c', 2],
] as const)
  test(`critique binding failure ${suffix} keeps its rejected-submission shape without content`, async () => {
    const fixture = await recorded(`critique-binding-2026-11-13-${suffix}.json.gz`);
    assert.deepEqual(contentStrings(fixture), []);
    const frames = replayLines(fixture, { session: fixtureId(99), model: 'synthetic-model', effort: 'low' }).map(
      (line) => JSON.parse(line)
    );
    const submits = frames
      .flatMap((frame) => (frame.type === 'assistant' ? (frame.message?.content ?? []) : []))
      .filter((block) => block.type === 'tool_use' && block.name === 'mcp__ch__submit');
    assert.equal(submits.length, calls);
    assert.equal(frames.filter((frame) => frame.type === 'result' && frame.subtype === 'success').length, 1);
  });

test('the failed empty-command solve capture retains shapes and dimensions without research content', async () => {
  const fixture = await recorded('solve-empty-commands-2026-11-13-a.json.gz');
  assert.deepEqual(contentStrings(fixture), []);
  const frames = fixture.frames as any[];
  const calls = frames.filter(
    (frame) =>
      frame.method === 'rawResponseItem/completed' &&
      frame.params?.item?.type === 'function_call' &&
      frame.params.item.name === 'exec_command'
  );
  assert.equal(calls.length, 19);
  assert.equal(calls.filter((frame) => frame.params.item.arguments?.$text === 10).length, 17);
  const started = frames.filter(
    (frame) => frame.method === 'item/started' && frame.params?.item?.type === 'commandExecution'
  );
  assert.equal(started.length, 19);
  assert.equal(started.filter((frame) => frame.params.item.command?.$text === 15).length, 17);
});

test('catalog-binding failure retains a content-free native capture', async () => {
  const fixture = await recorded('resolver-catalog-binding-2026-11-13-a.json.gz');
  assert.deepEqual(contentStrings(fixture), []);
  assert((fixture.frames as any[]).some((frame) => frame.type === 'result'));
});

// The final B09 pipeline archived both workflows. These three solves declared files they never wrote;
// the adapters correctly refused them. The captures retain shape, not the research or declared paths.
for (const [suffix, frames, results, turns] of [
  ['a', 1367, 1, 0],
  ['b', 500, 0, 1],
  ['c', 739, 0, 1],
] as const)
  test(`compact-file refusal ${suffix} preserves its terminal stream shape without content`, async () => {
    const fixture = await recorded(`solve-compact-paths-2026-11-13-${suffix}.json.gz`);
    assert.equal(fixture.format, streamFixtureFormat);
    assert.deepEqual(contentStrings(fixture), []);
    assert.equal(fixture.frames.length, frames);
    const events = fixture.frames as { type?: string; method?: string }[];
    assert.equal(events.filter((frame) => frame.type === 'result').length, results);
    assert.equal(events.filter((frame) => frame.method === 'turn/completed').length, turns);
  });

// #67 H01: Claude Code continues once after its model's refusal. Execution 036d0dc2 (server #67, the B12
// dogfood `ch go`, 2026-11-17) was the Opus 5.5 / max solve the client ended 85 ms after the refusal frame, as
// the harness began that continuation; `-b` is the same solve replayed on 2026-11-17 to its end (H01 spike):
// refused, continued, refused again, and the session ended refused.
/** The number of lines up to and including the `message_stop` of the first refused response. */
const refusedResponseEnd = (lines: readonly string[]) => {
  let refused = false;
  for (const [at, line] of lines.entries()) {
    const event = JSON.parse(line).event;
    if (event?.type === 'message_delta' && event.delta?.stop_reason === 'refusal') refused = true;
    if (refused && event?.type === 'message_stop') return at + 1;
  }
  throw new Error('no refused response');
};
/**
 * Replays a recorded solve as a go-v2 novelty screen. The solve offered the sandbox shell, which a screen does not:
 * the replayed inventory omits it. `answer` then adds a continuation that answers, as Claude Code writes it;
 * `refused` instead ends the session where the harness would have continued, as Claude Code 2.1.321 ends a
 * session refused (`subtype: success`, `is_error: true`, `stop_reason: refusal`).
 */
async function replayWithAnswer(
  fixture: StreamFixture,
  end: 'answer' | 'none' | 'refused',
  options: {
    /** Each replayed frame may be changed first (a shape a later harness might write). */
    change?: (frame: Record<string, any>) => void;
    /** The frames after the first one this matches arrive later, as a live harness writes them. */
    pauseAfter?: (frame: Record<string, any>) => boolean;
    /** Collects the stop reasons the adapter reports while it runs. */
    stops?: string[];
  } = {}
) {
  const f = await nativeFixture(roots, 'anthropic');
  const output = { ...launchOutput('novelty'), targetVersionId: fixtureId(2) };
  f.scenario.research = output;
  const bind = { session: f.request.executionId, model: f.profile.model.modelId, effort: f.profile.model.effort };
  const common = { session_id: f.request.executionId };
  const tail =
    end === 'refused'
      ? [{ ...common, type: 'result', subtype: 'success', is_error: true, stop_reason: 'refusal' }]
      : end === 'answer'
        ? [
            {
              ...common,
              type: 'stream_event',
              event: {
                type: 'message_start',
                message: { id: 'continued_msg', model: bind.model, usage: { input_tokens: 5, output_tokens: 1 } },
              },
            },
            // The continuation searches (a screen's answer rests on its own retrieval), then answers.
            {
              ...common,
              type: 'assistant',
              message: {
                id: 'continued_msg',
                model: bind.model,
                content: [
                  { type: 'tool_use', id: 'continued_search', name: 'WebSearch', input: { query: 'synthetic' } },
                ],
              },
            },
            {
              ...common,
              type: 'user',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'continued_search', content: [] }],
              },
            },
            {
              ...common,
              type: 'assistant',
              message: {
                id: 'continued_msg',
                model: bind.model,
                usage: { input_tokens: 5, output_tokens: 7 },
                content: [{ type: 'tool_use', id: 'continued_structured', name: 'StructuredOutput', input: output }],
              },
            },
            {
              ...common,
              type: 'user',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'continued_structured',
                    content: 'Structured output provided successfully',
                  },
                ],
              },
            },
            { ...common, type: 'result', subtype: 'success', is_error: false, structured_output: output },
          ]
        : [];
  const lines = [
    ...replayLines(fixture, bind)
      // A refused end: nothing after the refused response's own frames (no notice, no continuation).
      .slice(0, end === 'refused' ? refusedResponseEnd(replayLines(fixture, bind)) : undefined)
      .map((line) => {
        const frame = JSON.parse(line);
        if (frame.type === 'system' && frame.subtype === 'init')
          frame.tools = frame.tools.filter((tool: string) => tool !== 'Bash');
        options.change?.(frame);
        return JSON.stringify(frame);
      }),
    ...tail.map((frame) => JSON.stringify(frame)),
  ];
  const pause = options.pauseAfter ? lines.findIndex((line) => options.pauseAfter!(JSON.parse(line))) + 1 : 0;
  if (options.pauseAfter && pause === 0) throw new Error('no frame to pause after');
  const file = path.join(f.root, 'replay.ndjson');
  const write = (target: string, part: string[]) => fs.writeFile(target, part.map((line) => `${line}\n`).join(''));
  await write(file, pause ? lines.slice(0, pause) : lines);
  if (pause) {
    f.scenario.replayTailFile = path.join(f.root, 'replay-tail.ndjson');
    f.scenario.replayTailDelayMs = 300;
    await write(f.scenario.replayTailFile as string, lines.slice(pause));
  }
  f.scenario.replayFile = file;
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  return f.executor.dispatchLaunch(prepared, signal(), async (event) => {
    if (event.kind === 'stop') options.stops?.push(event.reason);
  });
}

test('the refused solve 036d0dc2 is kept as shape only: its refusal label and the continuation that named it', async () => {
  for (const name of ['solve-refusal-2026-11-17-a.json.gz', 'solve-refusal-2026-11-17-b.json.gz']) {
    const fixture = await recorded(name);
    assert.equal(fixture.format, streamFixtureFormat);
    assert.deepEqual(contentStrings(fixture), [], name);
    const text = JSON.stringify(fixture);
    // Neither the problem, the provider's explanation nor a host path survives; the refusal's label does.
    for (const absent of ['Cerbai', 'ascent', 'Terms of Service', '/home/']) assert.equal(text.includes(absent), false);
    assert.equal(text.includes('"category":"reasoning_extraction"'), true, name);
  }
});

test('a refusal the harness continues past is not the end: the continuation that answers is the output (H01)', async () => {
  const outcome = await replayWithAnswer(await recorded('solve-refusal-2026-11-17-a.json.gz'), 'answer');
  assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
  assert.notEqual(outcome.research, null);
  // The refusal is recorded with the provider's label and that the harness continued after it.
  assert.deepEqual(
    outcome.launch?.refusals?.map((r) => [r.category, typeof r.explanation, r.continued]),
    [['reasoning_extraction', 'string', true]]
  );
  // The harness's thinking estimates and its notice are known frames now.
  assert.equal(outcome.launch?.unknownFrames, undefined);
});

test('a continued refusal whose session then ends without an answer is not settled as a refusal (H01)', async () => {
  // The capture stops where the client ended the process, while the continuation's request was in flight.
  const outcome = await replayWithAnswer(await recorded('solve-refusal-2026-11-17-a.json.gz'), 'none');
  // No terminal frame says how the continuation ended: uncertain, reconciled later, never a refusal.
  assert.deepEqual([outcome.state, outcome.failure], ['unknown', 'unknown']);
  assert.equal(outcome.launch?.unknownFrames, undefined);
  assert.deepEqual(
    outcome.launch?.refusals?.map((r) => r.continued),
    [true]
  );
});

test('a session that ends refused after its one continuation settles provider_refusal, with both refusals (H01)', async () => {
  const outcome = await replayWithAnswer(await recorded('solve-refusal-2026-11-17-b.json.gz'), 'none');
  assert.deepEqual([outcome.state, outcome.failure], ['interrupted', 'refusal']);
  const settlement = launchSettlement(outcome, {
    executionId: fixtureId(8),
    clientExecutionId: outcome.identity.executionId,
    dispatchAuditSha256: '0'.repeat(64),
    evidenceArtifactIds: [],
  });
  assert.equal(settlement.cause, 'provider_refusal');
  assert.deepEqual(
    outcome.launch?.refusals?.map((r) => [r.category, r.continued]),
    [
      ['reasoning_extraction', true],
      ['reasoning_extraction', false],
    ]
  );
});

test('a refusal with no continuation settles provider_refusal at the harness’s refused end, never invalid output (H01)', async () => {
  const stops: string[] = [];
  const outcome = await replayWithAnswer(await recorded('solve-refusal-2026-11-17-a.json.gz'), 'refused', { stops });
  // One stop is reported, as a refusal: the refused end is not reported a second time under another cause.
  assert.deepEqual(stops, ['refusal']);
  assert.deepEqual([outcome.state, outcome.failure], ['interrupted', 'refusal']);
  assert.deepEqual(
    outcome.launch?.refusals?.map((r) => [r.category, r.continued]),
    [['reasoning_extraction', false]]
  );
  assert.equal(outcome.launch?.terminalStatus, 'success');
  // #193: a refusal stated by the stream's delta keeps the refused response's request ID (a placeholder here).
  assert.equal(outcome.launch?.refusalRequestIds?.length, 1);
});

test('the harness is left to end a session it says it will not continue, as a live one writes it (H01)', async () => {
  // The notice comes first and the refused response's frames and the terminal frame later: the session is not
  // stopped at the notice, so the harness's own end is read and settles the refusal.
  const outcome = await replayWithAnswer(await recorded('solve-refusal-2026-11-17-b.json.gz'), 'none', {
    pauseAfter: (frame) => frame.type === 'system' && frame.subtype === 'model_refusal_no_fallback',
  });
  assert.deepEqual(
    [outcome.state, outcome.failure, outcome.launch?.terminalStatus],
    ['interrupted', 'refusal', 'success']
  );
  // The notice and the response's own refusal state one refusal.
  assert.deepEqual(
    outcome.launch?.refusals?.map((r) => [r.category, r.continued]),
    [
      ['reasoning_extraction', true],
      ['reasoning_extraction', false],
    ]
  );
});

/**
 * #193: an Opus 5.6 session its safety check refused, in the shape Claude Code 2.1.3xx wrote it on 2026-12-21. Every
 * value here is synthetic. `thinking`: the refused response first streamed thinking (its own request), which the
 * harness's continuation names; otherwise the first request was refused before any frame.
 */
async function opusRefusal(thinking: boolean, answeredBefore = false, startedBefore = false) {
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = { ...launchOutput('novelty'), targetVersionId: fixtureId(2) };
  const bind = { session: f.request.executionId, model: f.profile.model.modelId, effort: f.profile.model.effort };
  const init = replayLines(await recorded('solve-refusal-2026-11-17-a.json.gz'), bind)
    .map((line) => JSON.parse(line))
    .find((frame) => frame.type === 'system' && frame.subtype === 'init');
  init.tools = init.tools.filter((tool: string) => tool !== 'Bash');
  const common = { session_id: f.request.executionId };
  const label = 'A synthetic refusal label.';
  const frames = [
    init,
    // A response that started streaming and broke off before it completed; the harness retried its request.
    ...(startedBefore
      ? [
          {
            ...common,
            type: 'stream_event',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'msg_started', model: bind.model, role: 'assistant' } },
          },
          { ...common, type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, error: 'synthetic' },
        ]
      : []),
    // A response that completed before the refused one (a model's text, then its next request).
    ...(answeredBefore
      ? [
          {
            ...common,
            type: 'assistant',
            parent_tool_use_id: null,
            request_id: 'req_syntheticEarlier',
            message: {
              id: 'msg_answered',
              model: bind.model,
              role: 'assistant',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'synthetic' }],
            },
          },
        ]
      : []),
    ...(thinking
      ? [
          {
            ...common,
            type: 'assistant',
            parent_tool_use_id: null,
            request_id: 'req_syntheticFirst',
            message: {
              id: 'msg_refused',
              model: bind.model,
              role: 'assistant',
              content: [{ type: 'thinking', thinking: '' }],
            },
          },
        ]
      : []),
    { ...common, type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
    { ...common, type: 'system', subtype: 'informational', content: 'synthetic', level: 'info' },
    {
      ...common,
      type: 'user',
      parent_tool_use_id: null,
      isSynthetic: true,
      refusal_retry: true,
      refused_message_id: 'msg_refused',
      message: { role: 'user', content: [{ type: 'text', text: 'synthetic' }] },
    },
    {
      ...common,
      type: 'system',
      subtype: 'model_refusal_no_fallback',
      original_model: bind.model,
      request_id: 'req_syntheticRetry',
      api_refusal_category: 'cryptanalysis',
      api_refusal_explanation: label,
    },
    {
      ...common,
      type: 'assistant',
      parent_tool_use_id: null,
      error: 'invalid_request',
      request_id: 'req_syntheticRetry',
      message: {
        id: 'msg_synthetic',
        model: '<synthetic>',
        role: 'assistant',
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'cryptanalysis', explanation: label },
        content: [{ type: 'text', text: 'synthetic' }],
      },
    },
    {
      ...common,
      type: 'result',
      subtype: 'success',
      is_error: true,
      stop_reason: 'refusal',
      terminal_reason: 'api_error',
      num_turns: 2,
    },
  ];
  const file = path.join(f.root, 'replay.ndjson');
  await fs.writeFile(file, frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
  f.scenario.replayFile = file;
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  return f.executor.dispatchLaunch(prepared, signal(), async () => {});
}

test('#193: an Opus 5.6 refusal settles provider_refusal and keeps each refused request ID privately', async () => {
  const before = await opusRefusal(false);
  assert.deepEqual([before.state, before.failure], ['interrupted', 'refusal']);
  assert.deepEqual(
    before.launch?.refusals?.map((r) => [r.category, r.continued]),
    [['cryptanalysis', false]]
  );
  // The notice and the synthetic frame name the same request: it is kept once. Nothing was model output.
  assert.deepEqual(before.launch?.refusalRequestIds, ['req_syntheticRetry']);
  assert.equal(before.launch?.outputCaptured, false);
  // Thinking on the refused response came first: its own request, named by the continuation, is kept too.
  const after = await opusRefusal(true);
  assert.deepEqual([after.state, after.failure], ['interrupted', 'refusal']);
  assert.deepEqual(after.launch?.refusalRequestIds, ['req_syntheticFirst', 'req_syntheticRetry']);
  // go-v2.69: neither came after a response that completed; thinking on the refused response is not output.
  assert.equal(before.launch?.refusedBeforeOutput, true);
  assert.equal(after.launch?.refusedBeforeOutput, true);
  // A refusal after a response that completed is not before output.
  const answered = await opusRefusal(true, true);
  assert.deepEqual([answered.state, answered.failure], ['interrupted', 'refusal']);
  assert.equal(answered.launch?.refusedBeforeOutput, false);
  // A response that only started (its stream broke off and the request was retried) is no output.
  const started = await opusRefusal(true, false, true);
  assert.deepEqual([started.state, started.failure], ['interrupted', 'refusal']);
  assert.equal(started.launch?.refusedBeforeOutput, true);
});

test('a refusal whose details have a shape the adapter does not know is still a refusal, without them (H01)', async () => {
  for (const stopDetails of ['x', 7, [], null]) {
    const outcome = await replayWithAnswer(await recorded('solve-refusal-2026-11-17-a.json.gz'), 'refused', {
      change: (frame) => {
        if (frame.event?.delta?.stop_reason === 'refusal') frame.event.delta.stop_details = stopDetails;
      },
    });
    assert.deepEqual([outcome.state, outcome.failure], ['interrupted', 'refusal'], JSON.stringify(stopDetails));
    assert.deepEqual(outcome.launch?.refusals, [{ category: null, explanation: null, continued: false }]);
  }
});

test('the CH-74 draft and review recordings retain only provider shape', async () => {
  for (const recording of [
    'ch74-statement-equivalent-corollary.json.gz',
    'ch74-statement-global-instance.json.gz',
    'ch74-statement-volume-locator.json.gz',
    'ch74-review-retrieval.json.gz',
  ]) {
    const fixture = await recorded(recording);
    assert.deepEqual(contentStrings(fixture), []);
    assert.ok(fixture.frames.length > 0);
  }
});

test('K4: CH-153 critique refused for its length settles as input_too_large, definitely and without a retry', async () => {
  // 2026-12-09, Claude Code 2.1.337, claude-mythos-5-2: about 1.99 MB of dense tables in the critique's turn was
  // about 1.34M tokens, over the model's 1,000,000. The API refused it (400) before any model call.
  const fixture = await recorded('ch153-critique-prompt-too-long.json.gz');
  assert.equal(fixture.format, streamFixtureFormat);
  assert.deepEqual(contentStrings(fixture), []);
  const synthetic = (text: string) => (frame: any) =>
    frame.type === 'assistant' && frame.is_api_error_message
      ? { ...frame, message: { ...frame.message, content: [{ type: 'text', text }] } }
      : frame;
  // Shape only (filler text), in Claude Code's own wording, and reworded: the end reason decides, not the words.
  const reworded = synthetic('The request exceeds the context window.');
  for (const harness of [
    undefined,
    synthetic('Prompt is too long · the request is ~1338387 tokens (limit 1000000).'),
    reworded,
  ]) {
    const { outcome, settlement } = await replay(fixture, [fixtureId(9)], harness);
    // Whether the harness's own end is read before the process stops is a matter of timing; the settlement is not.
    assert.equal(outcome.failure, 'input_too_large');
    // Its own cause, never a missing capability, and no local stop: the service does not run the same input again.
    assert.deepEqual([settlement.state, settlement.cause, settlement.localStop], ['failed', 'input_too_large', null]);
  }
  // Another invalid request the harness ends the same way stays what it was, with its local stop.
  const other = await replay(fixture, [fixtureId(9)], (frame) =>
    frame.type === 'result' ? { ...frame, terminal_reason: 'api_error' } : frame
  );
  assert.equal(other.outcome.failure, 'unsupported_capability');
  // #156 K4-6: the same recorded refusal after the model has streamed output is the session out of room.
  const late = await replay(fixture, [fixtureId(9)], (frame, model) => {
    if (!(frame.type === 'assistant' && frame.is_api_error_message)) return frame;
    // A model frame first: the same frame as the model's own, without the error.
    const { error: _error, is_api_error_message: _api, ...answered } = frame;
    const output = {
      ...answered,
      uuid: 'id-model',
      message: { ...frame.message, id: 'id-model', model, content: [{ type: 'text', text: 'synthetic' }] },
    };
    return [output, frame];
  });
  assert.equal(late.outcome.failure, 'output_limit');
});

test('K4: an unrecognized invalid request whose end does not come soon is stopped as that request', async () => {
  const { invalidRequestDrain } = await import('../src/providers/claude.ts');
  const fixture = await recorded('ch153-critique-prompt-too-long.json.gz');
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = { ...launchOutput('novelty'), targetVersionId: fixtureId(2) };
  const lines = replayLines(fixture, {
    session: f.request.executionId,
    model: f.profile.model.modelId,
    effort: f.profile.model.effort,
  }).map((line) => {
    const frame = JSON.parse(line);
    return JSON.stringify(
      frame.type === 'assistant' && frame.is_api_error_message
        ? { ...frame, message: { ...frame.message, content: [{ type: 'text', text: 'Bad request.' }] } }
        : frame
    );
  });
  // The harness stalls after its synthetic frame: its end arrives long after the adapter's bound.
  const pause = lines.findIndex((line) => JSON.parse(line).is_api_error_message) + 1;
  assert.ok(pause > 0);
  const file = path.join(f.root, 'replay.ndjson');
  const write = (target: string, part: string[]) => fs.writeFile(target, part.map((line) => `${line}\n`).join(''));
  await write(file, lines.slice(0, pause));
  f.scenario.replayTailFile = path.join(f.root, 'replay-tail.ndjson');
  f.scenario.replayTailDelayMs = 20_000;
  await write(f.scenario.replayTailFile as string, lines.slice(pause));
  f.scenario.replayFile = file;
  await f.setScenario();
  const saved = invalidRequestDrain.ms;
  invalidRequestDrain.ms = 200;
  try {
    const started = Date.now();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.ok(Date.now() - started < 15_000, 'stopped long before the harness would have ended');
    assert.equal(outcome.failure, 'unsupported_capability');
  } finally {
    invalidRequestDrain.ms = saved;
  }
});

test("K4: a length refusal is classified by the harness's end reason and by Codex's input error", () => {
  // A harness end reason is read by the Claude adapter, bound to its session and before any model frame, not here.
  assert.equal(classifyFailure({ terminal_reason: 'prompt_too_long' }), 'transport');
  assert.equal(classifyFailure({ error: { code: 'input_too_large' } }), 'input_too_large');
  // Another invalid request stays what it was.
  assert.equal(classifyFailure({ error: 'invalid_request' }), 'unsupported_capability');
});
