import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArguments } from '../src/args.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  citableRuns,
  helperRequest,
  helperText,
  HelperPublishError,
  mayWriteAfterResearch,
  publishableLessons,
  refreshHelper,
  saveHelperFailure,
} from '../src/launch/helpers.ts';
import { LaunchServiceError } from '../src/launch/service.ts';
import { parseLaunchResearch } from '../src/providers/types.ts';

test('manual refresh takes either one key or all due keys', () => {
  for (const tail of [[], ['--due']])
    assert.deepEqual(parseArguments(['helpers', 'refresh', ...tail]), { ok: true, command: { kind: 'helpers' } });
  assert.deepEqual(parseArguments(['helpers', 'refresh', '--subfield', 'mathematics.group-theory']), {
    ok: true,
    command: { kind: 'helpers', subfield: 'mathematics.group-theory' },
  });
  for (const tail of [
    [],
    ['refresh', '--subfield'],
    ['refresh', '--due', '--subfield', 'x.y'],
    ['refresh', '--subfield', '../x'],
  ])
    assert.equal(parseArguments(['helpers', ...tail]).ok, false);
});
const page = {
  provider: 'openai',
  model: 'synthetic',
  effort: 'high',
  instructions: 'Synthetic',
  previous: null,
  snapshot: 'a'.repeat(64),
  next: null,
  protocol: 'go-v2' as const,
  runs: [],
};
test('writer validates both native grammars and requires citations', async () => {
  for (const provider of ['openai', 'anthropic']) {
    const request = await helperRequest({ ...page, provider }, 'math.test', []);
    assert.equal(request.task.model.mode, 'subscription');
    const launch = request.task.launch;
    assert.equal(parseLaunchResearch(launch, { lessons: [{ lesson: 'Try this.', runNumbers: [5] }] }).role, 'helper');
    assert.throws(() => parseLaunchResearch(launch, { lessons: [{ lesson: 'Bad.', runNumbers: [] }] }));
  }
});
test('empty, stale or mixed pages cannot start the writer', async () => {
  const refresh = (pages: unknown[]) =>
    refreshHelper(
      { call: async () => pages.shift() } as never,
      'receipt',
      {} as never,
      'math.test',
      null,
      new AbortController().signal,
      undefined,
      ['openai']
    );
  assert.equal(await refresh([page]), null);
  await assert.rejects(
    refresh([
      { ...page, next: 1 },
      { ...page, snapshot: 'b'.repeat(64) },
    ]),
    /evidence changed/
  );
  await assert.rejects(
    refresh([
      { ...page, next: 1 },
      { ...page, next: 1 },
    ]),
    /cursor/
  );
});

test('helper command help never starts a refresh', () => {
  for (const tail of [['--help'], ['refresh', '-h']])
    assert.deepEqual(parseArguments(['helpers', ...tail]), { ok: true, command: { kind: 'help' } });
});

test('manual helper refuses a subscription excluded from setup', async () => {
  await assert.rejects(
    refreshHelper(
      { call: async () => page } as never,
      'receipt',
      {} as never,
      'math.test',
      null,
      new AbortController().signal,
      undefined,
      ['anthropic']
    ),
    /not enabled/
  );
});
test('large rebuilds retain source numbers, verdicts and evidence snapshot', async () => {
  const runs = Array.from({ length: 130 }, (_, i) => ({
    runNumber: i + 1,
    reason: null,
    results: [],
    approaches: Array.from({ length: 5 }, () => ({
      kind: 'counterexample',
      statement: 'x'.repeat(1000),
      explanation: 'y'.repeat(1000),
    })),
  }));
  const { user } = await helperRequest(page, 'math.test', runs);
  assert.ok(Buffer.byteLength(user) <= 512 * 1024);
  const data = JSON.parse(user);
  assert.equal(data.abridged, true);
  assert.equal(data.snapshot, page.snapshot);
  assert.deepEqual(
    data.runs.map((r: { runNumber: number }) => r.runNumber),
    runs.map((r) => r.runNumber)
  );
  assert.equal(data.runs.at(-1).approaches[0].kind, 'counterexample');
});

test('only the completing worker writes, never a Close or passive resume', () => {
  assert.equal(mayWriteAfterResearch('completed', true), true);
  assert.equal(mayWriteAfterResearch('closed', true), false);
  assert.equal(mayWriteAfterResearch('completed', false), false);
});

// #158 (live, 2026-12-12): the service refuses a whole helper (400) for one lesson that breaks its publication rules,
// so the client applies the same rules first and publishes what remains.
const run = (runNumber: number, kind: 'accepted' | 'counterexample' | 'refutation' | 'failed_approach' | 'none') => ({
  runNumber,
  reason: null,
  results:
    kind === 'accepted'
      ? [{ summary: 's', outcome: 'standard_met', verdict: 'supports', accepted: true, objections: [] }]
      : [],
  approaches:
    kind === 'counterexample' || kind === 'refutation' || kind === 'failed_approach'
      ? [{ kind, statement: 'x', explanation: 'y' }]
      : [],
});
test("only citable runs and the previous version's citations can be cited", () => {
  const runs = [
    run(1, 'accepted'),
    run(2, 'counterexample'),
    run(3, 'refutation'),
    run(4, 'failed_approach'),
    run(5, 'none'),
  ];
  assert.deepEqual([...citableRuns(runs as never, null)].sort(), [1, 2, 3]);
  const previous = {
    id: '00000000-0000-4000-8000-000000000000',
    subfieldKey: 'math.test',
    version: 2,
    text: '- Older lesson. (Run 7, Run 9)\n- Another. (Run 11)\n- Mentions (Run 12) mid-line only.',
  };
  assert.deepEqual(
    [...citableRuns(runs as never, previous)].sort((a, b) => a - b),
    [1, 2, 3, 7, 9, 11]
  );
});
test('lessons the service would refuse are left out, and the rest keep only citable runs', () => {
  const cite = new Set([1, 2, 3]);
  const { lessons, dropped } = publishableLessons(
    [
      { lesson: 'Keep this one.', runNumbers: [1, 4, 1] },
      { lesson: 'Only a failed approach.', runNumbers: [4, 5] },
      { lesson: 'As in run 2, check parity.', runNumbers: [2] },
      { lesson: 'See **Run** #3 for the witness.', runNumbers: [3] },
      { lesson: 'Result 0f6c1c2e-3d4b-4a5f-8e9d-123456789abc applies.', runNumbers: [1] },
      { lesson: 'A runner-up bound and 3 runs suffice.', runNumbers: [2, 3] },
    ],
    cite
  );
  assert.deepEqual(lessons, [
    { lesson: 'Keep this one.', runNumbers: [1] },
    { lesson: 'A runner-up bound and 3 runs suffice.', runNumbers: [2, 3] },
  ]);
  assert.deepEqual(dropped, { uncited: 1, namesRun: 2, identifier: 1, length: 0 });
});
test('past the length limit the lowest-ranked lessons go first', () => {
  const lessons = Array.from({ length: 20 }, (_, i) => ({
    lesson: 'Lesson ' + i + ' ' + 'word '.repeat(100).trim(),
    runNumbers: [1],
  }));
  const kept = publishableLessons(lessons, new Set([1]));
  const text = helperText(kept.lessons);
  assert.ok(text.replace(/^- /gm, '').split(/\s+/u).length <= 1500);
  assert.deepEqual(kept.lessons, lessons.slice(0, kept.lessons.length));
  assert.equal(kept.dropped.length, 20 - kept.lessons.length);
  assert.ok(kept.lessons.length > 0 && kept.dropped.length > 0);
});

/** One page of evidence, a writer that answers `lessons`, and a service that answers publication with `publish`. */
async function refreshed(
  lessons: unknown[],
  publish: (body: any) => Promise<unknown>,
  previous: unknown = null,
  signal = new AbortController().signal
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-helper-'));
  const sent: any[] = [];
  const executor = {
    prepareLaunch: async () => ({ directory }),
    dispatchLaunch: async () => ({
      state: 'returned',
      failure: null,
      research: { role: 'helper', output: { lessons } },
    }),
  };
  const service = {
    call: async (operation: string, _params: unknown, body: any) => {
      if (operation === 'helperInputs')
        return { ...page, previous, runs: [run(1, 'accepted'), run(2, 'failed_approach')] };
      sent.push(body);
      return publish(body);
    },
  };
  try {
    const result = await refreshHelper(
      service as never,
      'receipt',
      executor as never,
      'math.test',
      null,
      signal,
      undefined,
      ['openai']
    );
    return { result, sent };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
test('a refresh publishes the lessons the service accepts and reports what it left out', async () => {
  const { result, sent } = await refreshed(
    [
      { lesson: 'Keep.', runNumbers: [1, 2] },
      { lesson: 'Uncited.', runNumbers: [2] },
    ],
    async () => ({ version: 3 })
  );
  assert.deepEqual(
    sent.map((body) => body.lessons),
    [[{ lesson: 'Keep.', runNumbers: [1] }]]
  );
  assert.deepEqual([result?.version, result?.lessons, result?.dropped.uncited], [3, 1, 1]);
  // Nothing left: no publication at all.
  const none = await refreshed([{ lesson: 'Uncited.', runNumbers: [2] }], async () => assert.fail('published'));
  assert.deepEqual([none.result?.version, none.result?.lessons, none.sent.length], [null, 0, 0]);
});
test("a refused publication keeps the written lessons and the service's answer, privately", async () => {
  const refusal = new LaunchServiceError('BAD_REQUEST', 'req-1');
  const failure = await refreshed([{ lesson: 'Keep.', runNumbers: [1] }], async () => {
    throw refusal;
  }).then(
    () => assert.fail('published'),
    (error) => error
  );
  assert.ok(failure instanceof HelperPublishError);
  assert.equal(failure.cause, refusal);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-helper-failure-'));
  try {
    const directory = path.join(root, 'helper-failures', 'account');
    const file = await saveHelperFailure(directory, 'math.test', failure);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    const kept = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(kept.lessons, [{ lesson: 'Keep.', runNumbers: [1] }]);
    assert.deepEqual([kept.error.code, kept.error.requestId], ['BAD_REQUEST', 'req-1']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a lesson too long on its own is left out without pushing out the shorter ones', () => {
  const long = { lesson: 'word '.repeat(1499).trim(), runNumbers: [1] };
  const { lessons, dropped } = publishableLessons([long, { lesson: 'Short.', runNumbers: [1] }], new Set([1]));
  assert.deepEqual([lessons, dropped.length], [[{ lesson: 'Short.', runNumbers: [1] }], 1]);
});
test('a refusal of a carried citation is published once more without it', async () => {
  const previous = {
    id: '00000000-0000-4000-8000-000000000000',
    subfieldKey: 'math.test',
    version: 1,
    text: '- Old. (Run 7)',
  };
  const { result, sent } = await refreshed(
    [
      { lesson: 'Carried.', runNumbers: [7] },
      { lesson: 'New.', runNumbers: [1] },
    ],
    async (body) => {
      // The service no longer finds run 7 citable.
      if (body.lessons.some((x: { runNumbers: number[] }) => x.runNumbers.includes(7)))
        throw new LaunchServiceError('BAD_REQUEST');
      return { version: 2 };
    },
    previous
  );
  assert.deepEqual(
    sent.map((body) => body.lessons.map((x: { lesson: string }) => x.lesson)),
    [['Carried.', 'New.'], ['New.']]
  );
  assert.notEqual(sent[0].idempotencyKey, sent[1].idempotencyKey);
  assert.deepEqual([result?.version, result?.lessons, result?.dropped.uncited], [2, 1, 1]);
  // Any other refusal, or one with no carried citation, is not retried.
  const other = await refreshed([{ lesson: 'New.', runNumbers: [1] }], async () => {
    throw new LaunchServiceError('BAD_REQUEST');
  }).then(
    () => assert.fail('published'),
    (error) => error
  );
  assert.ok(other instanceof HelperPublishError);
});
test('an interrupt during publication is not kept as a refusal', async () => {
  const controller = new AbortController();
  const error = await refreshed(
    [{ lesson: 'Keep.', runNumbers: [1] }],
    async () => {
      controller.abort();
      throw new Error('aborted');
    },
    null,
    controller.signal
  ).then(
    () => assert.fail('published'),
    (failure) => failure
  );
  assert.ok(!(error instanceof HelperPublishError));
});
