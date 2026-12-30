// What is shown of a target's record: counts, earlier findings and attempts, a run's own findings, tokens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import { previewLines, summaryLines, type TargetRecord } from '../src/launch/history.ts';
import { answerRow, findingRows } from '../src/launch/go-output.ts';
import { sharesRunHistory } from '../src/launch/shared-history.ts';

const finding = (n: number, runId: string, status: 'claimed' | 'critic_supported' | 'critic_objected') => ({
  id: fixtureId(100 + n),
  runId,
  kind: 'failed_approach',
  statement: `Synthetic finding ${n}.\nA second line that is not shown.`,
  failureExplanation: null,
  checkedRange: null,
  obstacle: null,
  reviewNote: null,
  status,
  evidenceArtifactIds: [],
  dependsOn: [],
  restates: [],
  createdAt: '2026-01-02T00:00:00.000Z',
});
const record = (): TargetRecord => ({
  summary: {
    targetId: fixtureId(1),
    attemptCount: 3,
    latestActivityAt: '2026-01-03T04:05:06.000Z',
    standingOutcome: 'partial',
    models: [],
    participantIds: [],
    combinedRating: 3.5,
    adjudicatedRating: null,
    findings: [
      { kind: 'failed_approach', status: 'critic_supported', count: 2 },
      { kind: 'computation', status: 'claimed', count: 1 },
      { kind: 'obstacle', status: 'critic_objected', count: 0 },
    ],
  },
  findings: [finding(1, fixtureId(7), 'critic_supported'), finding(2, fixtureId(8), 'claimed')],
  attempts: [
    {
      workflowId: fixtureId(20),
      invocationId: fixtureId(21),
      participantId: fixtureId(22),
      runId: fixtureId(7),
      targetId: fixtureId(1),
      targetVersionId: fixtureId(2),
      command: 'run',
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T01:00:00.000Z',
      closedAt: '2026-01-02T01:00:00.000Z',
      status: 'closed',
      phase: 'finished',
      admission: 'allowed',
      reason: 'participant_closed',
      modelProfiles: [],
      resultIds: [fixtureId(30)],
      provenance: 'native',
    },
  ],
  more: false,
});

test('the record of a target is shown as counts, then its most recent findings and attempts', () => {
  assert.deepEqual(summaryLines(record().summary), [
    'On record for this target: 3 attempts, latest activity 2026-01-03; standing outcome: partial progress.',
    'Difficulty ratings (1–5): before attempts 3.5.',
    'Findings on record: 2 failed approach (supported by the critic); 1 computation (claimed).',
  ]);
  assert.deepEqual(previewLines(record(), false).slice(3), [
    // Three findings are on record and two were read: the list says so.
    'Earlier findings (the most recent 2 of 3):',
    '  - failed approach (supported by the critic): Synthetic finding 1.',
    '  - failed approach (claimed): Synthetic finding 2.',
    'Earlier attempts (the most recent 1 of 3):',
    '  - 2026-01-02 run: closed, 1 result (participant_closed)',
    sharesRunHistory()
      ? 'The solvers use as much earlier work as fits. They can also consider hints from previous runs.'
      : 'The solvers receive eligible earlier findings that fit the input budget.',
  ]);
  assert.equal(
    previewLines(record(), true).at(-1),
    'Starting fresh. The solvers skip earlier work and subfield lessons.'
  );
  // A target with nothing on record says so and says nothing about what the models are given.
  const empty = record();
  empty.summary = {
    ...empty.summary,
    attemptCount: 0,
    latestActivityAt: null,
    standingOutcome: null,
    combinedRating: null,
    findings: [],
  };
  empty.findings = [];
  // An attempt can still have left a public suggestion even when it found nothing.
  assert.equal(previewLines(empty, false).at(-1)!.includes('hints from previous runs'), sharesRunHistory());
  assert.doesNotMatch(previewLines(empty, false).join('\n'), /receive eligible earlier findings/);
  empty.attempts = [];
  assert.deepEqual(previewLines(empty, true), [
    'On record for this target: 0 attempts.',
    'No findings are on record yet.',
  ]);
});

test('a finished attempt counts the findings of its own run by standing, with its headline proof', () => {
  const mine = (id: string) => record().findings.filter((finding) => finding.runId === id);
  assert.deepEqual(findingRows(mine(fixtureId(8)), true), [
    { label: 'Findings', value: '1 failed approach claimed — full list in README.md' },
  ]);
  assert.deepEqual(findingRows(mine(fixtureId(9)), true), []);
  // Unread findings are no evidence that this attempt added any.
  assert.deepEqual(findingRows(mine(fixtureId(9)), false), [
    { label: 'Findings', value: 'none among the most recent read; the target has more on record than were read' },
  ]);
  // A list that may be incomplete says so.
  assert.match((findingRows(mine(fixtureId(8)), false)[0] as { value: string }).value, /more may be on record/);
  const proofs = [
    { kind: 'proof', status: 'claimed', statement: 'A claimed proof.' },
    { kind: 'proof', status: 'critic_supported', statement: 'THEOREM. For every n, the count is C(n+1,3)+1.' },
    { kind: 'lemma', status: 'critic_supported', statement: 'A lemma.' },
  ];
  assert.deepEqual(findingRows(proofs.slice(0, 1), true)[0], {
    label: 'Claimed proof',
    value: 'A claimed proof.',
    highlight: false,
  });
  assert.deepEqual(findingRows([{ ...proofs[0]!, status: 'critic_objected' }], true)[0], {
    label: 'Proof contested by critic',
    value: 'A claimed proof.',
    highlight: false,
  });
  assert.deepEqual(findingRows(proofs.slice(2), true)[0], {
    label: 'Supported lemma',
    value: 'A lemma.',
    highlight: true,
  });
  assert.deepEqual(findingRows(proofs, true), [
    { label: 'Supported proof', value: 'THEOREM. For every n, the count is C(n+1,3)+1.', highlight: true },
    { label: 'Findings', value: '1 proof claimed · 1 proof supported · 1 lemma supported — full list in README.md' },
  ]);
});

test('a solved run’s card never leads with an approach that failed on the way', () => {
  const findings = [
    { kind: 'failed_approach', status: 'critic_supported', statement: 'Induction on n breaks at n = 4.' },
    { kind: 'proof', status: 'claimed', statement: 'A claimed proof.' },
  ];
  const label = (solved: boolean, of = findings) => (findingRows(of, true, solved)[0] as { label: string }).label;
  assert.equal(label(true), 'Claimed proof');
  assert.equal(label(false), 'Supported failed approach');
  // With nothing else to lead with, only the count of findings is left.
  assert.equal(label(true, findings.slice(0, 1)), 'Findings');
  assert.deepEqual(answerRow('Proved the bound\nfor all n ≥ 2.'), {
    label: 'Answer',
    value: 'Proved the bound for all n ≥ 2.',
    highlight: true,
  });
});

test('the history is read across pages: findings of a target with many attempts are not on its first page', async () => {
  const { readTargetRecord } = await import('../src/launch/history.ts');
  const ref = (n: number) => ({ id: fixtureId(n), sha256: '0'.repeat(64), byteLength: 2 });
  const base = record();
  // Page one holds only attempts; the findings follow on page two, and one more on page three.
  const pages = [
    { attempts: [1, 2].map((n) => ({ id: fixtureId(n), record: ref(200 + n) })), findings: [], nextCursor: 'c1' },
    { attempts: [], findings: [1, 2].map((n) => ({ id: fixtureId(n), record: ref(300 + n) })), nextCursor: 'c2' },
    { attempts: [], findings: [{ id: fixtureId(3), record: ref(303) }], nextCursor: null },
  ];
  const cursors: (string | undefined)[] = [];
  const session = {
    receipt: 'receipt',
    service: {
      call: async (
        _operation: string,
        _params: unknown,
        _body: unknown,
        _receipt: string,
        _signal: AbortSignal,
        query: { cursor?: string }
      ) => {
        cursors.push(query.cursor);
        const page = pages[cursors.length - 1]!;
        return { protocol: 'go-v2', summary: ref(100), results: [], ...page };
      },
    },
  };
  const transfer = {
    json: async (reference: { id: string }) =>
      reference.id === fixtureId(100)
        ? base.summary
        : reference.id >= fixtureId(300)
          ? finding(Number(reference.id.slice(-3)) - 300, fixtureId(7), 'claimed')
          : base.attempts[0],
  };
  const signal = new AbortController().signal;
  const all = await readTargetRecord(session as never, transfer as never, 'target', signal, {
    findings: 10,
    attempts: 5,
  });
  assert.deepEqual([all.findings.length, all.attempts.length, all.more], [3, 2, false]);
  assert.deepEqual(cursors, [undefined, 'c1', 'c2']);
  // A bound reached with findings left on record is reported, never passed off as the whole record.
  cursors.length = 0;
  const bounded = await readTargetRecord(session as never, transfer as never, 'target', signal, {
    findings: 2,
    attempts: 2,
  });
  assert.deepEqual([bounded.findings.length, bounded.more, cursors.length], [2, true, 2]);
  // A target with no findings is not paged for them: the summary says there are none.
  cursors.length = 0;
  const bare = { ...base.summary, findings: [], attemptCount: 2 };
  const none = await readTargetRecord(
    session as never,
    { json: async (reference: { id: string }) => (reference.id === fixtureId(100) ? bare : base.attempts[0]) } as never,
    'target',
    signal,
    { findings: 8, attempts: 5 }
  );
  assert.deepEqual([none.findings.length, none.attempts.length, none.more, cursors.length], [0, 2, false, 1]);
});

test('reading for one run stops at the first older finding, and then nothing is said to be missing', async () => {
  const { readTargetRecord } = await import('../src/launch/history.ts');
  const ref = (n: number) => ({ id: fixtureId(n), sha256: '0'.repeat(64), byteLength: 2 });
  const base = record();
  // Ten findings on record, newest first: three of this run, then older ones.
  const summary = { ...base.summary, findings: [{ kind: 'failed_approach', status: 'claimed' as const, count: 10 }] };
  let fetched = 0;
  const session = {
    receipt: 'receipt',
    service: {
      call: async () => ({
        protocol: 'go-v2',
        summary: ref(100),
        attempts: [],
        results: [],
        findings: Array.from({ length: 10 }, (_, at) => ({ id: fixtureId(at + 1), record: ref(301 + at) })),
        nextCursor: null,
      }),
    },
  };
  const transfer = {
    json: async (reference: { id: string }) => {
      if (reference.id === fixtureId(100)) return summary;
      fetched++;
      const n = Array.from({ length: 10 }, (_, at) => fixtureId(301 + at)).indexOf(reference.id) + 1;
      return finding(n, n <= 3 ? fixtureId(8) : fixtureId(7), 'claimed');
    },
  };
  const read = await readTargetRecord(session as never, transfer as never, 'target', new AbortController().signal, {
    findings: 200,
    attempts: 0,
    run: fixtureId(8),
  });
  // Three of the run and the first older one: four records, not ten.
  assert.deepEqual([fetched, read.findings.length, read.more], [4, 4, false]);
  assert.equal(read.findings.filter((finding) => finding.runId === fixtureId(8)).length, 3);
});
