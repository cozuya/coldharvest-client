// #92 B2: `go` progress as live steps, the selected target card, the results card and target.md.
import { test } from 'node:test';
import { sharesRunHistory } from '../src/launch/shared-history.ts';
import assert from 'node:assert/strict';
import { GoProgress, progressCounts } from '../src/launch/go-progress.ts';
import {
  continuationStep,
  headlinePartial,
  runAction,
  outcomeWords,
  resultHeadline,
  solveOutcomeWords,
  resultRows,
  selectedTargetCard,
  summaryRows,
  verdictRows,
} from '../src/launch/go-output.ts';
import { modelDisplayName } from '../src/launch/model-names.ts';
import { targetMarkdown } from '../src/launch/results.ts';
import { LocalUi } from '../src/ui/local.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { textCells } from '../src/text.ts';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const visible = (text: string) => text.replace(ANSI, '').replaceAll('\r', '');
function setup(isTTY: boolean, columns = 80, rows = 40) {
  const writes: string[] = [];
  let now = 0;
  const stream = { columns, rows, isTTY, write: (text: string) => writes.push(text) };
  const ui = new LocalUi(
    {
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: { TERM: 'xterm' },
      stdout: stream,
      stderr: stream,
    },
    () => now
  );
  return { writes, ui, stream, at: (ms: number) => (now = ms) };
}
// The live region redraws on its own timer; wait for one redraw after moving the clock.
const redraw = () => new Promise((resolve) => setTimeout(resolve, 300));
const durable = (writes: readonly string[]) =>
  visible(writes.filter((write) => !write.startsWith('\x1b[?2026h') && !write.startsWith('\r')).join(''));
const ranked = (...states: Array<[string, string | null]>) =>
  ({
    ranked: {
      scoutTaskId: 'scout-1',
      screenLimit: states.length,
      candidates: states.map(([state, reason], index) => ({
        rank: index + 1,
        targetId: `t${index}`,
        targetVersionId: `v${index}`,
        candidateSha256: 'x',
        state,
        reason,
      })),
    },
  }) as never;

async function drive(progress: GoProgress, at: (ms: number) => void) {
  await progress.running('scout', 'anthropic');
  at(400_000);
  await progress.delivered('scout', 'anthropic', true);
  await progress.workflow(ranked(['screening', null], ['pending', null], ['pending', null]));
  at(430_000);
  // Screens of listed candidates show in the list, not as steps of their own.
  await progress.running('novelty', 'anthropic');
  await progress.workflow(ranked(['used', 'prior_resolution_found'], ['screening', null], ['pending', null]));
  at(521_000);
  await progress.workflow(ranked(['used', 'prior_resolution_found'], ['passed', null], ['unscreened', null]));
  await progress.running('solve_preparation', 'anthropic');
  at(703_000);
  await progress.delivered('solve_preparation', 'anthropic', true);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(961_000);
  await progress.delivered('solve', 'openai', true);
  at(1_968_000);
  await progress.delivered('solve', 'anthropic', true);
  await progress.running('critique', 'openai');
  at(2_000_000);
  await progress.delivered('critique', 'openai', false);
  await progress.finish();
}

test('without a terminal, go progress is one line per phase start, lane end and result', async () => {
  const { writes, ui, at } = setup(false);
  await drive(new GoProgress(ui), at);
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Scouting for open problems…',
    'Scouting for open problems · Anthropic: working',
    'Scouting for open problems · Anthropic: returned',
    'Scouted 3 candidates',
    'Screening 3 candidates…',
    // The candidate being screened is named, not only how its screen ended.
    'Screening 3 candidates · 1: screening',
    'Screening 3 candidates · 1: passed over (prior resolution found)',
    'Screening 3 candidates · 2: screening',
    'Screening 3 candidates · 2: selected',
    'Selected candidate 2 of 3',
    'Preparing the solve brief…',
    'Preparing the solve brief · Anthropic: working',
    'Preparing the solve brief · Anthropic: returned',
    'Solve brief prepared',
    'Solving…',
    'Solving · Anthropic: working',
    'Solving · OpenAI: working',
    'Solving · OpenAI: returned',
    'Solving · Anthropic: returned',
    'Solver finished',
    'Critiquing…',
    'Critiquing · OpenAI: working',
    'Critiquing · OpenAI: stopped',
    'Critiquing · stopped',
  ]);
});

for (const columns of [60, 100])
  test(`on a terminal each phase collapses to one line with its provider times (${columns} columns)`, async () => {
    const { writes, ui, at } = setup(true, columns);
    const progress = new GoProgress(ui);
    await progress.running('scout', 'anthropic');
    at(252_000);
    await redraw();
    const live = visible(writes.at(-1)!);
    assert.match(live, /[◒◐◓◑•oO0] {2}Scouting for open problems… · 4m 12s/);
    assert.match(live, /│ {4}Anthropic {2}[◒◐◓◑•oO0] working {2}4m 12s/);
    at(0);
    await drive(new GoProgress(ui), at);
    await ui.close();
    const lines = durable(writes);
    assert.match(lines, /◇ {2}Scouted 3 candidates · Anthropic 6m 40s\n/);
    assert.match(lines, /◇ {2}Selected candidate 2 of 3 · 1m 31s\n/);
    assert.match(lines, /◇ {2}Solve brief prepared · Anthropic 3m 2s\n/);
    assert.match(lines, /◇ {2}Solver finished · Anthropic 21m 5s · OpenAI 4m 18s\n/);
    assert.match(lines, /■ {2}Critiquing · stopped · OpenAI 32s\n/);
    // Nothing of the old crawl: no running/returned pairs or token counts.
    assert.doesNotMatch(lines, /running…|returned\.|tokens:/);
    for (const line of lines.split('\n')) assert(line.length < columns, line);
  });

test('the candidate list ticks down its rows while they are screened', async () => {
  const { writes, ui, at } = setup(true, 80);
  const progress = new GoProgress(ui);
  await progress.workflow(ranked(['screening', null], ['pending', null], ['pending', null]));
  at(48_000);
  await progress.workflow(ranked(['screening', null], ['pending', null], ['pending', null]));
  await progress.running('novelty', 'anthropic');
  await redraw();
  const live = visible(writes.at(-1)!);
  assert.match(live, /Screening 3 candidates… · 48s/);
  assert.match(live, /│ {4}1 {2}[◒◐◓◑•oO0] screening {2}48s\n/);
  assert.match(live, /│ {4}2 {4}waiting\n/);
  assert.match(live, /│ {4}3 {4}waiting\n/);
  await progress.finish();
  await ui.close();
  assert.match(durable(writes), /■ {2}Screening stopped\n/);
});

test('a new search cycle closes the candidates of the last one', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.workflow(ranked(['used', 'prior_resolution_found']));
  await progress.running('scout', 'openai');
  await progress.delivered('scout', 'openai', true);
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Screening 1 candidate…',
    'Screening 1 candidate · 1: passed over (prior resolution found)',
    'No candidate passed the screen',
    'Scouting for open problems…',
    'Scouting for open problems · OpenAI: working',
    'Scouting for open problems · OpenAI: returned',
    // The new cycle's count is not known until its candidates arrive.
    'Scouted',
  ]);
});

const card = {
  targetId: 't',
  versionId: 'v',
  targetNo: 61,
  versionNo: 1,
  title: "Egge's Conjecture 10.8: Fishburn permutations avoiding 1324, 2143, 1423 and 3124",
  aliases: [],
  workType: 'open_problem',
  documentedStatus: {
    status: 'open',
    statement: 'Open per the source.',
    sources: [{ url: 'https://arxiv.org/abs/2208.01484v1', role: 'original', title: 'Egge', locator: '§10' }],
    asOf: { precision: 'day', value: '2026-10-02' },
  },
  successStandard: 'A complete proof.',
  typeDetails: { statementMarkdown: 'Conventions. Long statement.', assumptionsMarkdown: 'None.' },
  fields: [],
  scope: 'Only Conjecture 10.8.',
  questionLocator: 'Section 10, Conjecture 10.8',
  layExplanation: null,
  solveReady: true,
  admissionHolds: [],
} as never;

test('an open-problem target is a short card that points at target.md', () => {
  assert.deepEqual(selectedTargetCard(card), {
    tone: 'info',
    title: "CH-61 · Egge's Conjecture 10.8: Fishburn permutations avoiding 1324, 2143, 1423 and 3124",
    rows: [
      // Without a plain-language explanation the claim is the opening of the exact statement.
      { label: 'Statement', value: 'Conventions. Long statement.' },
      { label: 'Status', value: 'open as of 2026-10-02' },
      { label: 'Where', value: 'https://arxiv.org/abs/2208.01484v1 (Section 10, Conjecture 10.8)', exact: false },
      {
        label: 'Full text',
        value:
          'saved as target.md in the results folder; if no folder can be written, shown here when the command ends',
      },
    ],
  });
  // Client-go G (CH-137): a seed row's explanation that only repeats the title is not shown again, and its record
  // path is not a place in the source: the card shows the source's address alone.
  const seeded = selectedTargetCard({
    ...(card as object),
    title: 'Simultaneous Niven Numbers (arXiv 2602.01252)',
    layExplanation: 'Simultaneous Niven numbers (arXiv 2602.01252).',
    questionLocator: 'rows/2602.01252#2.json',
    documentedStatus: {
      ...(card as { documentedStatus: object }).documentedStatus,
      sources: [
        { url: 'https://arxiv.org/abs/2602.01252', role: 'original', title: null, locator: 'rows/2602.01252#2.json' },
      ],
    },
  } as never)!;
  assert.deepEqual(seeded.rows[0], { label: 'Statement', value: 'Conventions. Long statement.' });
  assert.deepEqual(seeded.rows[2], { label: 'Where', value: 'https://arxiv.org/abs/2602.01252', exact: true });
  assert.ok(!JSON.stringify(seeded).includes('rows/2602'));
  // #156 F–I 1: a followable address with a fragment is a place a reader can go, not a record path.
  const where = (patch: object) =>
    selectedTargetCard({ ...(card as object), ...patch } as never)!.rows.find(
      (row) => typeof row !== 'string' && row.label === 'Where'
    );
  assert.deepEqual(where({ questionLocator: 'https://example.org/paper#question-2' }), {
    label: 'Where',
    value: 'https://example.org/paper#question-2',
    exact: true,
  });
  // The seed's own locator names its link and the item in it: shown once, never wrapped in the link again.
  assert.deepEqual(where({ questionLocator: 'https://arxiv.org/abs/2208.01484v1 (item 2 in the source)' }), {
    label: 'Where',
    value: 'https://arxiv.org/abs/2208.01484v1 (item 2 in the source)',
    exact: false,
  });
  // #156 F–I 2: the original source the locator belongs to, from the target's sourceRefs, not merely the first.
  const twoOriginals = {
    typeDetails: {
      statementMarkdown: 'Conventions. Long statement.',
      sourceRefs: [
        { url: 'https://example.org/survey', role: 'original', title: null, locator: 'Problem 4' },
        { url: 'https://example.org/paper', role: 'original', title: null, locator: 'Section 10, Conjecture 10.8' },
      ],
    },
  };
  assert.deepEqual(where(twoOriginals), {
    label: 'Where',
    value: 'https://example.org/paper (Section 10, Conjecture 10.8)',
    exact: false,
  });
  // Several originals and none the locator belongs to: the locator alone.
  assert.deepEqual(where({ ...twoOriginals, questionLocator: 'Question 3' }), { label: 'Where', value: 'Question 3' });
  // H34-r1: matched by locator across every citation before addresses are merged. The paper's own reference has no
  // locator; the status evidence cites the same paper at the question's locator.
  const citedAt = {
    questionLocator: 'Theorem 4',
    typeDetails: {
      statementMarkdown: 'Conventions. Long statement.',
      sourceRefs: [
        { url: 'https://example.org/paper', role: 'original', title: null, locator: null },
        { url: 'https://example.org/other', role: 'original', title: null, locator: null },
        // Free JSON: a reference whose address is not an http(s) URL is ignored.
        { url: 'not a url', role: 'original', title: null, locator: 'Theorem 4' },
      ],
    },
    documentedStatus: {
      ...(card as { documentedStatus: { sources: object[] } }).documentedStatus,
      sources: [{ url: 'https://example.org/paper', role: 'original', title: null, locator: 'Theorem 4' }],
    },
  };
  assert.deepEqual(where(citedAt), { label: 'Where', value: 'https://example.org/paper (Theorem 4)', exact: false });
  // A long run of punctuation inside an explanation is compared in linear time.
  const started = performance.now();
  selectedTargetCard({ ...(card as object), layExplanation: '.'.repeat(200_000) + 'x' } as never);
  assert(performance.now() - started < 1000);
  // #156 F–I 8: an explanation is dropped only when it says the title again, not when it merely shares its symbols.
  const symbolic = selectedTargetCard({
    ...(card as object),
    title: 'A + B = C',
    layExplanation: 'A, B, C',
  } as never)!;
  assert.equal(symbolic.rows[0], 'A, B, C');
  const explained = selectedTargetCard({ ...(card as object), layExplanation: 'In plain words.' } as never);
  assert.equal(explained?.rows[0], 'In plain words.');
  assert(!explained!.rows.some((row) => typeof row !== 'string' && row.label === 'Statement'));
  // A long statement is cut at a word boundary, never in the middle of a word.
  const long = 'All Fishburn permutations of length n '.repeat(20);
  const excerpt = selectedTargetCard({
    ...(card as object),
    typeDetails: { statementMarkdown: `${long}\nSecond paragraph.` },
  } as never)!.rows[0] as { value: string };
  assert(excerpt.value.length <= 280 && excerpt.value.endsWith('…'));
  assert.match(excerpt.value, /(?:length|n|Fishburn|permutations|of|All)…$/);
  // K2 (CH-144): an OEIS seed's "explanation" is the copied record (%N, %F lines). The card shows the question's
  // statement as prose instead, and the seed's locator, already its address, once.
  const oeis = selectedTargetCard({
    ...(card as object),
    title: 'A386863: a(n) = Sum_{k=0..n} 2^(n-k) * binomial(3*n+1,k) * binomial(3*n-k-1,n-k).',
    layExplanation:
      '%N A386863 a(n) = Sum_{k=0..n} 2^(n-k) * binomial(3*n+1,k) * binomial(3*n-k-1,n-k).\n' +
      '%F A386863 a(n) = [x^n] (1+x)^(3*n+1)/(1-2*x)^(2*n).',
    typeDetails: {
      statementMarkdown:
        'Conjecture D-finite with recurrence 8*n*(2*n-1)*a(n) +2*a(n-1)=0. - _R. J. Mathar_, Nov 02 2026',
      sourceRefs: [
        {
          url: 'https://oeis.org/A386863',
          role: 'original',
          title: null,
          locator: 'https://oeis.org/A386863 (item e56c860e984f in the source)',
        },
      ],
    },
    questionLocator: 'https://oeis.org/A386863 (item e56c860e984f in the source)',
  } as never)!;
  assert.deepEqual(oeis.rows[0], {
    label: 'Statement',
    value: 'Conjecture D-finite with recurrence 8*n*(2*n-1)*a(n) +2*a(n-1)=0. - R. J. Mathar, Nov 02 2026',
  });
  assert.deepEqual(oeis.rows[2], {
    label: 'Where',
    value: 'https://oeis.org/A386863 (item e56c860e984f in the source)',
    exact: false,
  });
  assert.doesNotMatch(JSON.stringify(oeis), /%[NF] A386863|_R\. J\. Mathar_/);
  // An explanation in prose keeps the website's reading: plain author names and thin spaces.
  assert.equal(
    selectedTargetCard({
      ...(card as object),
      layExplanation: 'A theorem of W.\\,Magnus, after _R. J. Mathar_.',
    } as never)!.rows[0],
    'A theorem of W. Magnus, after R. J. Mathar.'
  );
  // Typed work types keep their full exact display.
  assert.equal(selectedTargetCard({ ...(card as object), workType: 'refute_claim' } as never), null);
  assert.equal(selectedTargetCard({ ...(card as object), workType: 'break_record' } as never), null);
});

test('target.md carries the exact texts, status and sources', () => {
  const markdown = targetMarkdown(card);
  assert.match(markdown, /^# CH-61: Egge's Conjecture 10\.8/);
  assert.match(markdown, /## Exact statement\n\nConventions\. Long statement\.\n/);
  assert.match(markdown, /## Assumptions\n\nNone\.\n/);
  assert.match(markdown, /## Success standard\n\nA complete proof\.\n/);
  assert.match(markdown, /## Documented status: open \(as of 2026-10-02\)/);
  assert.match(markdown, /- Egge \(original\), §10: https:\/\/arxiv\.org\/abs\/2208\.01484v1/);
  assert.doesNotMatch(markdown, /In plain words|Resolution criteria/);
  // K2 (CH-144): a copied OEIS record is kept exact, under a heading that does not call it plain words.
  const record = targetMarkdown({ ...(card as object), layExplanation: '%N A386863 a(n) = 1.' } as never);
  assert.match(record, /## Source record\n\n%N A386863 a\(n\) = 1\.\n/);
  assert.doesNotMatch(record, /In plain words/);
});

test('the results headline says whether the standard was met, in words', () => {
  const result = (outcome: string, review: string, targetMatch: string | null) =>
    ({ id: 'r', taskId: 't', outcome, review, targetMatch }) as never;
  const twoKinds = [result('standard_met', 'supports', 'exact'), result('partial', 'supports', null)];
  assert.deepEqual(resultHeadline(twoKinds), {
    tone: 'success',
    title: 'Solved as stated · supported by critique',
    complete: false,
  });
  assert.equal(resultHeadline([result('standard_met', 'blocking_objection', 'exact')])?.tone, 'warning');
  assert.equal(
    resultHeadline([result('standard_met', 'supports', 'implies_target')])?.title,
    'Solved as stated · supported by critique (implies target)'
  );
  assert.equal(
    resultHeadline([result('standard_met', 'supports', 'weaker')])?.title,
    'Claimed solved as stated, not confirmed — review: supports, target match: weaker'
  );
  assert.equal(
    resultHeadline([result('partial', 'inconclusive', null)])?.title,
    'Partial progress — review: inconclusive'
  );
  assert.equal(
    resultHeadline([result('partial', 'supports', 'weaker')])?.title,
    'Partial progress — this run left the full problem open'
  );
  assert.equal(resultHeadline([result('not_met', 'supports', null)])?.title, 'Not solved');
  // The owner's outcome words (2026-12-09): a refute_claim target's met standard is a refutation as stated.
  assert.equal(
    resultHeadline([result('standard_met', 'supports', 'exact')], true)?.title,
    'Refuted as stated · supported by critique (exact target match)'
  );
  assert.equal(
    resultHeadline([result('standard_met', 'inconclusive', 'exact')], true)?.title,
    'Claimed refuted as stated, not confirmed — review: inconclusive, target match: exact'
  );
  assert.equal(resultHeadline([result('inconclusive', 'inconclusive', null)])?.title, 'Inconclusive');
  // A solve's own claim in the results README is qualified by its reviewed result, as the end card says it.
  assert.equal(solveOutcomeWords('standard_met', result('standard_met', 'supports', 'exact')), 'Solved as stated');
  assert.equal(
    solveOutcomeWords('standard_met', result('standard_met', 'blocking_objection', 'exact'), true),
    'Claimed refuted as stated, not confirmed (review: blocking objection, target match: exact)'
  );
  assert.equal(solveOutcomeWords('standard_met', undefined), 'Claimed solved as stated, not confirmed');
  assert.equal(solveOutcomeWords('partial', undefined), 'Partial progress');
  assert.equal(
    resultHeadline([result('inconclusive', 'inconclusive', null), result('not_met', 'supports', null)])?.title,
    'Not solved'
  );
  assert.equal(resultHeadline([]), null);
  // A headline that states the whole verdict of every result needs no result rows.
  const same = [result('standard_met', 'supports', 'exact'), result('standard_met', 'supports', 'exact')];
  assert.equal(resultHeadline(same)?.complete, true);
  assert.deepEqual(resultRows(same, true), []);
  assert.deepEqual(resultRows(twoKinds, resultHeadline(twoKinds)!.complete), [
    { label: 'Result', value: 'solved as stated · supported · exact match' },
    { label: 'Result', value: 'partial progress · supported' },
  ]);
  // A partial headline does not hide a different target match; a closed attempt (no headline) shows its results.
  const different = [result('partial', 'supports', 'different'), result('partial', 'supports', 'different')];
  assert.equal(resultHeadline(different)?.complete, false);
  assert.deepEqual(resultRows(different, false), [
    { label: 'Result', value: 'partial progress · supported · different match (2 results)' },
  ]);
});

test('difficulty and the record show only when there is something to say', () => {
  const summary = { attemptCount: 1, standingOutcome: 'standard_met', combinedRating: 3, adjudicatedRating: 1.5 };
  assert.deepEqual(summaryRows(summary), [{ label: 'Difficulty', value: '3 → 1.5 (1–5, before → after review)' }]);
  assert.deepEqual(summaryRows({ ...summary, attemptCount: 2, combinedRating: null, adjudicatedRating: null }), [
    { label: 'Record', value: '2 attempts on this target; standing outcome: solved as stated' },
  ]);
  // Offered only when the service names an eligible result (its rule differs by work type).
  assert.deepEqual(runAction('ch', 'CH-61', false, null), {
    label: 'Search for earlier work on this result',
    command: 'ch novelty CH-61',
  });
  assert.equal(runAction('npx coldharvest', '1234abcd', false, null)?.command, 'npx coldharvest novelty 1234abcd');
  assert.equal(runAction('coldharvest', 'CH-61', true, null)?.command, 'coldharvest login');
  // go-v2.63: an attempt narrowed to one provider keeps it for the novelty check it names; a guest signs in first.
  assert.equal(
    runAction('ch', 'CH-61', false, null, ' --formalizer openai')?.command,
    'ch novelty CH-61 --formalizer openai'
  );
  assert.equal(runAction('ch', 'CH-61', true, null, ' --formalizer openai')?.command, 'ch login');
  assert.deepEqual(
    summaryRows({
      ...summary,
      difficulty: {
        band: 'partial',
        estimatedStars: 3.5,
        attemptCount: 1,
        contributors: [],
        attempts: [],
        critique: 'supports',
        lean: 'conditional',
        estimates: [],
        postAttempt: [],
      },
    }),
    [{ label: 'Difficulty', value: 'Estimated 3.5/5 · Demonstrated: partial · Critique: supports · Lean: conditional' }]
  );
  assert.equal(runAction('ch', null, false, null), null);
  assert.equal(runAction('ch', null, true, null), null);
});

test("a critique beside the other provider's solve keeps both steps live until each settles", async () => {
  const { writes, ui, at } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.delivered('solve', 'anthropic', true);
  // Anthropic's critique starts while OpenAI is still solving: the solve step stays open.
  await progress.running('critique', 'anthropic');
  await progress.delivered('solve', 'openai', false);
  await progress.delivered('critique', 'anthropic', true);
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Solving…',
    'Solving · Anthropic: working',
    'Solving · OpenAI: working',
    'Solving · Anthropic: returned',
    'Critiquing…',
    'Critiquing · Anthropic: working',
    // The step is named, so OpenAI's solve is not read as part of the critique printed above it.
    'Solving · OpenAI: stopped',
    'Critiquing · Anthropic: returned',
    'Solver finished (OpenAI stopped)',
    'Critiqued',
  ]);
});

test('work still running when the command stops is never shown as returned', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('scout', 'openai');
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Scouting for open problems…',
    'Scouting for open problems · OpenAI: working',
    'Scouting for open problems · OpenAI: not delivered',
    'Scouting for open problems · interrupted',
  ]);
});

test('client-go F: only a question untimes the screen; Start times it again, another choice does not', async () => {
  let clock = 0;
  const frame = async (writes: string[]) => {
    await redraw();
    return visible(writes.at(-1)!);
  };
  const { writes, ui, at } = setup(true, 100);
  const progress = new GoProgress(ui, () => clock);
  await progress.workflow(ranked(['screening', null], ['pending', null]));
  // Plain go asks nothing: the screen keeps its timer.
  await progress.pause();
  assert.doesNotMatch(await frame(writes), /waiting for your answer/);
  // go --choose asks: the screen is untimed while the participant decides, and Start times it from the answer.
  clock = 60_000;
  at(60_000);
  await progress.pause(true);
  assert.match(await frame(writes), /1 +waiting for your answer/);
  clock = 570_000;
  at(570_000);
  await progress.answered(true);
  at(630_000);
  const started = await frame(writes);
  assert.match(started, /1 {2}[◒◐◓◑•oO0] screening {2}1m 0s/);
  // The step's own timer leaves the 8m 30s wait out too.
  assert.match(started, /Screening 2 candidates… · 2m 0s/);
  await progress.finish();
  await ui.close();

  // Another choice releases the candidate: it is not shown as being screened again.
  const other = setup(true, 100);
  const chosen = new GoProgress(other.ui, () => clock);
  await chosen.workflow(ranked(['screening', null], ['pending', null]));
  await chosen.pause(true);
  await chosen.answered(false);
  assert.doesNotMatch(await frame(other.writes), /[◒◐◓◑•oO0] screening/);
  await chosen.finish();
  await other.ui.close();
});

test('a decision pauses the drive: settled phases collapse, live work and the candidate list stay open', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('scout', 'openai');
  await progress.delivered('scout', 'openai', true);
  await progress.workflow(ranked(['screening', null], ['pending', null]));
  await progress.pause();
  // After the decision the drive continues and the selection is still shown.
  await progress.workflow(ranked(['passed', null], ['pending', null]));
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Scouting for open problems…',
    'Scouting for open problems · OpenAI: working',
    'Scouting for open problems · OpenAI: returned',
    'Scouted 2 candidates',
    'Screening 2 candidates…',
    'Screening 2 candidates · 1: screening',
    'Screening 2 candidates · 1: selected',
    'Selected candidate 1 of 2',
  ]);
});

test('a selection replayed by resume claims no screening time', async () => {
  const { writes, ui, at } = setup(true);
  const progress = new GoProgress(ui);
  at(500_000);
  await progress.workflow(ranked(['used', 'prior_resolution_found'], ['passed', null]));
  await ui.close();
  assert.match(durable(writes), /◇ {2}Selected candidate 2 of 2\n/);
});

test('a receipt resume recovers without running the task again is still reported', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.delivered('solve', 'anthropic', true, true);
  await progress.delivered('critique', 'openai', false);
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Solving…',
    'Solving · Anthropic: returned (evidence only)',
    'Critiquing…',
    'Critiquing · OpenAI: stopped',
    'Solver finished (Anthropic kept as evidence only)',
    'Critiquing · stopped',
  ]);
});

test('a result row never shows an unconfirmed claim of the standard as met, even under a met headline', () => {
  const result = (outcome: string, review: string, targetMatch: string | null) =>
    ({ id: 'r', taskId: 't', outcome, review, targetMatch }) as never;
  const mixed = [result('standard_met', 'supports', 'exact'), result('standard_met', 'blocking_objection', 'exact')];
  assert.equal(resultHeadline(mixed)?.tone, 'success');
  assert.deepEqual(resultRows(mixed, resultHeadline(mixed)!.complete), [
    { label: 'Result', value: 'solved as stated · supported · exact match' },
    {
      label: 'Result',
      value: 'claimed solved as stated, not confirmed · review: blocking objection · exact match',
    },
  ]);
});

test('#156 HW-C1 4: a met result whose target card could not be read is said in neutral words', () => {
  const met = [{ id: 'r', taskId: 't', outcome: 'standard_met', review: 'supports', targetMatch: 'exact' } as never];
  assert.equal(resultHeadline(met, null)?.title, 'Standard met as stated · supported by critique (exact target match)');
  assert.equal(outcomeWords('standard_met', null), 'Standard met as stated');
});

test('a decision after every candidate was screened out closes the list before the command waits', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.workflow(ranked(['used', 'prior_resolution_found'], ['used', 'check_incomplete']));
  await progress.pause();
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Screening 2 candidates…',
    'Screening 2 candidates · 1: passed over (prior resolution found)',
    'Screening 2 candidates · 2: passed over (check incomplete)',
    'No candidate passed the screen',
  ]);
});

test('a final cycle that screened every candidate out ends its list as such, and stopped work is not called interrupted', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.workflow(ranked(['used', 'prior_resolution_found']));
  await progress.running('solve', 'openai');
  await progress.finish('undelivered');
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Screening 1 candidate…',
    'Screening 1 candidate · 1: passed over (prior resolution found)',
    'Solving…',
    'Solving · OpenAI: working',
    'Solving · OpenAI: not delivered',
    'Solving · not delivered',
    'No candidate passed the screen',
  ]);
});

test('go-v2.13 rows name each public candidate by catalog number and title', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  const titled = (states: Array<[string, string | null]>) => ({
    ...(ranked(...states) as object),
    candidateTitles: [
      { rank: 1, targetNo: 61, title: "Egge's Conjecture 10.8: Fishburn permutations avoiding four patterns" },
    ],
  });
  await progress.workflow(
    titled([
      ['screening', null],
      ['pending', null],
    ]) as never
  );
  await progress.workflow(
    titled([
      ['passed', null],
      ['pending', null],
    ]) as never
  );
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Screening 2 candidates…',
    "Screening 2 candidates · 1  CH-61  Egge's Conjecture 10.8: Fishburn permutations…: screening",
    "Screening 2 candidates · 1  CH-61  Egge's Conjecture 10.8: Fishburn permutations…: selected",
    'Selected CH-61 · candidate 1 of 2',
  ]);
});

test('a record proposal promoted to a catalog target is named on the selected line', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.workflow(ranked(['screening', null]));
  await progress.workflow({
    ...(ranked(['passed', null]) as object),
    candidateTitles: [{ rank: 1, targetNo: 7, title: 'Promoted record' }],
  } as never);
  await ui.close();
  assert.equal(writes.join('').split('\n').at(-2), 'Selected CH-7 · candidate 1 of 1');
});

test('go-v2.14: a scout ranking the seed inventory is named for its menu, a fallback search says why', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.source({ mode: 'inventory', entries: 3 });
  await progress.running('scout', 'openai');
  await progress.delivered('scout', 'openai', true);
  await progress.workflow(ranked(['used', 'prior_resolution_found']));
  // The next cycle's menu is empty: it searches, and says why once, before its step.
  await progress.source({ mode: 'internet', requested: 'inventory', fallback: 'menu_empty' });
  await progress.running('scout', 'openai');
  // A source read while the scout runs does not rename its step or repeat the reason.
  await progress.source({ mode: 'internet', requested: 'inventory', fallback: 'menu_empty' });
  await progress.running('scout', 'openai', true);
  await progress.delivered('scout', 'openai', true);
  // It found nothing, and the next cycle's scout searches as the participant chose: a step of its own, unexplained.
  await progress.source({ mode: 'internet', requested: 'internet', fallback: null });
  await progress.running('scout', 'anthropic');
  await progress.delivered('scout', 'anthropic', false);
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Ranking 3 candidates…',
    'Ranking 3 candidates · OpenAI: working',
    'Ranking 3 candidates · OpenAI: returned',
    'Scouted 1 candidate',
    'Screening 1 candidate…',
    'Screening 1 candidate · 1: passed over (prior resolution found)',
    'No candidate passed the screen',
    'Searching the internet instead of the seed inventory: no seed inventory problem is left for your selection.',
    'Scouting for open problems…',
    'Scouting for open problems · OpenAI: working',
    'Scouting for open problems · OpenAI: correcting refused output',
    'Scouting for open problems · OpenAI: returned',
    'Scouted',
    'Scouting for open problems…',
    'Scouting for open problems · Anthropic: working',
    'Scouting for open problems · Anthropic: stopped',
    'Scouting for open problems · stopped',
  ]);
});

test('go-v2.14: an interrupted inventory ranking keeps its own name in the collapsed line', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.source({ mode: 'inventory', entries: 1 });
  await progress.running('scout', 'openai');
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Ranking 1 candidate…',
    'Ranking 1 candidate · OpenAI: working',
    'Ranking 1 candidate · OpenAI: not delivered',
    'Ranking 1 candidate · interrupted',
  ]);
});

// Client #41: what a running provider is doing, instead of only "working".
const liveSample = {
  searches: 2,
  reads: 12,
  commands: 53,
  files: 0,
  outputTokens: 410_000,
  action: 'running python3 ranges.py',
};
test('on a terminal a running lane shows its counts and the line under it the latest action', async () => {
  const { writes, ui, at } = setup(true, 100);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(7_440_000);
  await progress.live('solve', 'anthropic', liveSample);
  await redraw();
  const live = visible(writes.at(-1)!);
  assert.match(live, /Anthropic {2}[◒◐◓◑•oO0] working · 2 searches · 12 pages · 53 commands · 410k tokens/);
  assert.match(live, /↳ Anthropic: running python3 ranges\.py/);
  // OpenAI has reported nothing: its lane still just works.
  assert.match(live, /OpenAI {5}[◒◐◓◑•oO0] working/);
  // A settled provider's action is no longer current, and a late report for it changes nothing.
  await progress.delivered('solve', 'anthropic', true);
  await progress.live('solve', 'anthropic', { ...liveSample, commands: 99 });
  await redraw();
  const after = visible(writes.at(-1)!);
  assert.doesNotMatch(after, /↳ Anthropic|99 commands/);
  await progress.finish();
  await ui.close();
  // The collapsed line keeps only the times, as before.
  assert.doesNotMatch(durable(writes), /commands|↳/);
});

test('without a terminal the counts are a durable line at most every five minutes, and no action line', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.live('solve', 'anthropic', { ...liveSample, commands: 1 }, 0);
  await progress.live('solve', 'anthropic', { ...liveSample, commands: 2 }, 60_000);
  await progress.live('solve', 'anthropic', { ...liveSample, commands: 9 }, 300_000);
  // A correction keeps its own label.
  await progress.running('solve', 'anthropic', true);
  await progress.live('solve', 'anthropic', { ...liveSample, commands: 10 }, 700_000);
  await progress.delivered('solve', 'anthropic', true);
  await progress.finish();
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Solving…',
    'Solving · Anthropic: working',
    'Solving · Anthropic: working · 2 searches · 12 pages · 1 command · 410k tokens',
    'Solving · Anthropic: working · 2 searches · 12 pages · 9 commands · 410k tokens',
    'Solving · Anthropic: correcting refused output',
    'Solving · Anthropic: correcting refused output · 2 searches · 12 pages · 10 commands · 410k tokens',
    'Solving · Anthropic: returned',
    'Solver finished',
  ]);
});

test('client-go H: a running scout writes a durable "still working" line every five minutes, with what it has done', async () => {
  let clock = 0;
  const { writes, ui } = setup(true, 100);
  const progress = new GoProgress(ui, () => clock);
  await progress.source({ mode: 'inventory', entries: 30 });
  await progress.running('scout', 'anthropic');
  // Nothing yet: under five minutes.
  await progress.heartbeat(4 * 60_000);
  // No stream event at all: the line still says the scout is working and for how long.
  await progress.heartbeat(5 * 60_000);
  clock = 6 * 60_000;
  await progress.live('scout', 'anthropic', { ...liveSample, commands: 0, action: 'reading arxiv.org' }, clock);
  await progress.heartbeat(9 * 60_000);
  await progress.heartbeat(10 * 60_000);
  await progress.heartbeat(65 * 60_000);
  await progress.delivered('scout', 'anthropic', true);
  // A settled scout has nothing more to say.
  await progress.heartbeat(80 * 60_000);
  await progress.finish();
  await ui.close();
  const lines = durable(writes)
    .split('\n')
    .filter((line) => line.includes('still working'))
    .map((line) => line.replace(/^│ +/, ''));
  assert.deepEqual(lines, [
    'Anthropic: still working after 5m',
    'Anthropic: still working after 10m · 2 searches · 12 pages · 410k tokens',
    'Anthropic: still working after 1h 5m · 2 searches · 12 pages · 410k tokens',
  ]);
});

test('#156 F–I 3: a scout delivering its results is said to be delivering, not still working', async () => {
  let clock = 0;
  const { writes, ui } = setup(true, 100);
  const progress = new GoProgress(ui, () => clock);
  await progress.source({ mode: 'inventory', entries: 30 });
  await progress.running('scout', 'anthropic');
  clock = 60_000;
  await progress.live('scout', 'anthropic', { ...liveSample, commands: 0 }, clock);
  await progress.delivering('scout', 'anthropic');
  // Progress that arrives after delivery began does not put "working" back.
  await progress.live('scout', 'anthropic', { ...liveSample, commands: 0 }, 2 * 60_000);
  await progress.heartbeat(5 * 60_000);
  await progress.delivered('scout', 'anthropic', true);
  await progress.finish();
  await ui.close();
  const lines = durable(writes)
    .split('\n')
    .filter((line) => /still (working|delivering)/.test(line))
    .map((line) => line.replace(/^│ +/, ''));
  assert.deepEqual(lines, ['Anthropic: still delivering its results, 5m after it started']);
});

test('client-go H: without a terminal the heartbeat shares the five-minute durable rhythm; other roles have none', async () => {
  let clock = 0;
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui, () => clock);
  await progress.running('scout', 'openai');
  // A durable count line at 1m restarts the five minutes.
  await progress.live('scout', 'openai', { ...liveSample, commands: 0 }, 60_000);
  await progress.heartbeat(5 * 60_000);
  await progress.heartbeat(6 * 60_000);
  // An update that renders the same counts writes no line, so it does not put off the next heartbeat.
  await progress.live('scout', 'openai', { ...liveSample, commands: 0, outputTokens: 410_100 }, 11 * 60_000);
  await progress.heartbeat(11 * 60_000 + 1);
  await progress.delivered('scout', 'openai', true);
  await progress.running('solve', 'openai');
  await progress.heartbeat(30 * 60_000);
  await progress.finish();
  await ui.close();
  const out = writes.join('');
  assert.deepEqual(
    out.split('\n').filter((line) => line.includes('still working')),
    [
      'Scouting for open problems · OpenAI: still working after 6m · 2 searches · 12 pages · 410k tokens',
      'Scouting for open problems · OpenAI: still working after 11m · 2 searches · 12 pages · 410k tokens',
    ]
  );
});

test('on a terminal the footer follows the provider whose action changed, fits the width, and falls back', async () => {
  const { writes, ui, at } = setup(true, 60);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.live('solve', 'anthropic', liveSample);
  // OpenAI reports only a new token count: the footer stays with Anthropic.
  await progress.live('solve', 'openai', { ...liveSample, action: null, outputTokens: 10 });
  await progress.live('solve', 'openai', {
    ...liveSample,
    action: 'reading arxiv.org',
    outputTokens: 20,
  });
  await progress.live('solve', 'openai', {
    ...liveSample,
    action: 'reading arxiv.org',
    outputTokens: 30,
  });
  await redraw();
  let live = visible(writes.at(-1)!);
  assert.match(live, /↳ OpenAI: reading arxiv\.org/);
  for (const line of live.split('\n')) assert.ok([...line].length < 60, line);
  // OpenAI settles: Anthropic's latest takes the footer again.
  await progress.delivered('solve', 'openai', true);
  await redraw();
  live = visible(writes.at(-1)!);
  assert.match(live, /↳ Anthropic: running python3/);
  await progress.finish();
  await ui.close();
});

test('a correction clears the last attempt’s action, wide text fits by cells, and the footer returns after fallback', async () => {
  const { writes, ui, at } = setup(true, 60);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  at(60_000);
  await progress.live('solve', 'anthropic', { ...liveSample, action: '探索中的长句子'.repeat(12) });
  await redraw();
  let live = visible(writes.at(-1)!);
  for (const line of live.split('\n')) assert.ok(textCells(line) < 60, line);
  // A correction is a new session: the previous action is not shown under it.
  await progress.running('solve', 'anthropic', true);
  await redraw();
  live = visible(writes.at(-1)!);
  assert.doesNotMatch(live, /↳ Anthropic/);
  assert.match(live, /correcting refused output/);
  // Its own unchanged report takes the empty footer.
  await progress.live('solve', 'anthropic', liveSample);
  await progress.live('solve', 'anthropic', liveSample);
  await redraw();
  assert.match(visible(writes.at(-1)!), /↳ Anthropic: running python3 ranges\.py/);
  await progress.finish();
  await ui.close();
});

test('a footer that would not fit is never set, so the step is not written out as lines', async () => {
  // Room for the step and its lane, not for a line more.
  const { writes, ui, at } = setup(true, 80, 4);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  at(60_000);
  await progress.live('solve', 'anthropic', liveSample);
  await progress.live('solve', 'anthropic', { ...liveSample, action: 'running sage search.sage' });
  await redraw();
  assert.ok(ui.animates());
  assert.doesNotMatch(durable(writes), /Solving|↳/);
  await progress.finish();
  await ui.close();
});

test('lanes too wide for a narrowed terminal are refit at once, so the live region renders again', async () => {
  const { ui, stream, at } = setup(true, 100, 8);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.live('solve', 'anthropic', liveSample, 60_000);
  await progress.live('solve', 'openai', liveSample, 60_000);
  assert.ok(ui.animates());
  stream.columns = 40;
  // Within the five-minute interval: the lanes are refit all the same.
  await progress.live('solve', 'anthropic', liveSample, 61_000);
  await progress.live('solve', 'openai', liveSample, 61_000);
  assert.ok(ui.animates());
  await progress.finish();
  await ui.close();
});

test('a footer gives way before the step falls back when a lane is added or the terminal narrows', async () => {
  // Room for one lane and its footer, not for a second lane as well.
  const { writes, ui, stream, at } = setup(true, 100, 5);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  at(60_000);
  await progress.live('solve', 'anthropic', liveSample, 60_000);
  await progress.running('solve', 'openai');
  assert.ok(ui.animates());
  // Narrowing: lanes are refit and the footer dropped without writing the step out.
  stream.columns = 40;
  await progress.live('solve', 'anthropic', liveSample, 61_000);
  await progress.live('solve', 'openai', liveSample, 61_000);
  assert.doesNotMatch(durable(writes), /Solving|commands/);
  await progress.finish();
  await ui.close();
});

test('one output token is a token', () => {
  assert.equal(
    progressCounts({ searches: 0, reads: 0, commands: 0, files: 0, outputTokens: 1, action: null }),
    '1 token'
  );
});

test('narrowing with two lanes refits both together, and a quiet shrink drops the footer, not the region', async () => {
  const { writes, ui, stream, at } = setup(true, 100, 6);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.live('solve', 'anthropic', liveSample, 60_000);
  await progress.live('solve', 'openai', liveSample, 60_000);
  stream.columns = 40;
  await progress.live('solve', 'anthropic', liveSample, 61_000);
  assert.ok(ui.animates());
  assert.doesNotMatch(durable(writes), /Solving|commands/);
  // A shorter terminal while nothing reports: the redraw drops the optional footer and keeps the lanes live.
  stream.rows = 5;
  await redraw();
  assert.match(visible(writes.at(-1)!), /Anthropic/);
  await progress.finish();
  await ui.close();
});

test('a lane that restarts hands the footer to another running lane', async () => {
  const { writes, ui, at } = setup(true, 100);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.live('solve', 'openai', { ...liveSample, action: 'reading arxiv.org' });
  await progress.live('solve', 'anthropic', liveSample);
  await progress.running('solve', 'anthropic', true);
  await redraw();
  assert.match(visible(writes.at(-1)!), /↳ OpenAI: reading arxiv\.org/);
  await progress.finish();
  await ui.close();
});

test('a quiet narrowing keeps live lanes on screen: the board cuts them to the row as it draws', async () => {
  const { writes, ui, stream, at } = setup(true, 100, 6);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.live('solve', 'anthropic', liveSample, 60_000);
  await progress.live('solve', 'openai', liveSample, 60_000);
  // No further progress arrives: only the terminal changes.
  stream.columns = 40;
  await redraw();
  assert.ok(ui.animates());
  const live = visible(writes.at(-1)!);
  assert.match(live, /Anthropic/);
  for (const line of live.split('\n')) assert.ok(textCells(line) < 40, line);
  assert.doesNotMatch(durable(writes), /Solving|commands/);
  await progress.finish();
  await ui.close();
});

test('without room for the region, narrow lanes still write counts at most every five minutes', async () => {
  const { writes, ui } = setup(false, 57);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic', true);
  await progress.running('solve', 'openai');
  for (let i = 0; i < 5; i++) await progress.live('solve', 'openai', { ...liveSample, commands: i + 1 }, i * 1000);
  await progress.finish();
  await ui.close();
  assert.equal(
    writes
      .join('')
      .split('\n')
      .filter((line) => /OpenAI: working ·/.test(line)).length,
    1
  );
});

test('lanes with timers of different widths and very narrow terminals still fit one row each', async () => {
  for (const [columns, rows] of [
    [50, 8],
    [35, 8],
  ] as const) {
    const { writes, ui, stream, at } = setup(true, 100, rows);
    const progress = new GoProgress(ui);
    await progress.running('solve', 'anthropic');
    at(759_000);
    await progress.running('solve', 'openai');
    at(764_000);
    await progress.live('solve', 'anthropic', { ...liveSample, searches: 12 }, 764_000);
    await progress.live('solve', 'openai', { ...liveSample, searches: 12 }, 764_000);
    stream.columns = columns;
    await redraw();
    assert.ok(ui.animates(), `${columns} columns`);
    for (const line of visible(writes.at(-1)!).split('\n')) assert.ok(textCells(line) < columns, line);
    await progress.finish();
    await ui.close();
  }
});

test('a footer dropped while drawing is given back once there is room again', async () => {
  const { writes, ui, stream, at } = setup(true, 100, 6);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'anthropic');
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.live('solve', 'anthropic', liveSample);
  stream.rows = 5;
  await redraw();
  stream.rows = 6;
  // Another lane's unchanged action, with only new counts: the empty footer is taken again.
  await progress.live('solve', 'openai', {
    ...liveSample,
    action: 'reading arxiv.org',
    outputTokens: 5,
  });
  await progress.live('solve', 'openai', {
    ...liveSample,
    action: 'reading arxiv.org',
    outputTokens: 6,
  });
  await redraw();
  assert.match(visible(writes.at(-1)!), /↳ (OpenAI|Anthropic):/);
  await progress.finish();
  await ui.close();
});

test('a lane shows the sanitized declared line with counts and its independent observed action', async () => {
  const { ui, writes } = setup(true, 120, 15);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'openai');
  await progress.live('solve', 'openai', { ...liveSample, declaredStatus: 'Checking\u202e the argument' });
  await redraw();
  const output = visible(writes.at(-1)!);
  assert.match(output, /Checking the argument/);
  assert.doesNotMatch(output, /\u202e/);
  assert.match(output, /↳ OpenAI: running python3 ranges.py/);
  await progress.finish();
  await ui.close();
});

test('a declared status follows the currently screening ranked candidate', async () => {
  const { ui, writes } = setup(false);
  const progress = new GoProgress(ui);
  await progress.workflow(ranked(['screening', null], ['pending', null]));
  await progress.live('novelty', 'openai', { ...liveSample, declaredStatus: 'Checking a source' });
  await progress.workflow(ranked(['used', 'prior_resolution_found'], ['screening', null]));
  await progress.live('quick_screen', 'anthropic', { ...liveSample, declaredStatus: 'Checking a source' });
  assert.match(writes.join(''), /1.*OpenAI · Checking a source/);
  assert.match(writes.join(''), /2.*Anthropic · Checking a source/);
  await progress.finish();
  await ui.close();
});

test('R2: a re-critique reports its verdict in plain words', () => {
  const result = (review: string) =>
    ({ id: 'r', taskId: 't', outcome: 'standard_met', review, targetMatch: null }) as never;
  assert.deepEqual(verdictRows([result('supports')]), [{ label: 'Verdict', value: 'the critic supports the result' }]);
  assert.deepEqual(verdictRows([result('blocking_objection')]), [
    { label: 'Verdict', value: 'the critic raised a blocking objection' },
  ]);
  assert.match(JSON.stringify(verdictRows([result('unavailable')])), /another may be requested/);
});

test('go-v2.53: a part’s usual duration is said once, just before its step opens', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  const usual = 'This part takes on average 28 min, and on the slower end, 50 min.';
  await progress.running('solve', 'anthropic', false, usual);
  // A second lane, a correction and a later step of the same role say nothing more.
  await progress.running('solve', 'openai', false, usual);
  await progress.running('solve', 'openai', true, null);
  await progress.delivered('solve', 'anthropic', true);
  await progress.delivered('solve', 'openai', true);
  await progress.running('critique', 'openai', false, null);
  await progress.running('solve', 'openai', false, usual);
  await progress.finish();
  await ui.close();
  const lines = writes.join('').split('\n');
  assert.equal(lines.filter((line) => line.includes('This part takes')).length, 1, lines.join('\n'));
  const said = lines.indexOf(`Solving: ${usual}`);
  assert.ok(said >= 0, lines.join('\n'));
  assert.equal(lines[said + 1], 'Solving…');
  // A part without an estimate opens as before.
  assert.ok(lines.includes('Critiquing…'));
  assert.ok(!lines.some((line) => line.startsWith('Critiquing:')));
});

test("the owner's CH-1 run: each result names its solver as the site does, the headline's first", () => {
  const result = (taskId: string, outcome: string, review: string, targetMatch: string | null) =>
    ({ id: 'r-' + taskId, taskId, outcome, review, targetMatch }) as never;
  // Run #46: the not-solved result came first and neither line said which provider's it was.
  const run46 = [result('a', 'not_met', 'blocking_objection', 'weaker'), result('b', 'partial', 'supports', 'weaker')];
  const solvers = new Map([
    ['a', modelDisplayName('gpt-6.3-astra')],
    ['b', modelDisplayName('claude-mythos-5-2')],
  ]);
  assert.deepEqual(resultRows(run46, resultHeadline(run46)!.complete, false, solvers), [
    { label: 'Fable 5.2', value: 'partial progress · supported · weaker claim' },
    { label: 'Astra 6.3', value: 'not solved · review: blocking objection · weaker claim' },
  ]);
  // A solver that could not be read is labelled as before; two results of one solver are still counted together.
  assert.deepEqual(
    resultRows([...run46, result('c', 'partial', 'supports', 'weaker')], false, false, new Map([['b', 'Fable 5.2']])),
    [
      { label: 'Fable 5.2', value: 'partial progress · supported · weaker claim' },
      { label: 'Result', value: 'partial progress · supported · weaker claim' },
      { label: 'Result', value: 'not solved · review: blocking objection · weaker claim' },
    ]
  );
  assert.deepEqual(
    resultRows(
      [result('b', 'partial', 'supports', null), result('b', 'partial', 'supports', null)],
      false,
      false,
      solvers
    ),
    [{ label: 'Fable 5.2', value: 'partial progress · supported (2 results)' }]
  );
  // The site's names: Mythos is named Fable; GPT models by their name and version; anything else as it is.
  assert.deepEqual(
    ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5', 'gpt-6.2-sol', 'gpt-6.3-astra', 'o9-mini'].map(
      modelDisplayName
    ),
    ['Fable 5.2', 'Fable 5.2', 'Opus 5', 'Sol 6.2', 'Astra 6.3', 'o9-mini']
  );
});

test("the owner's CH-1 run: a hinted run's unattempted difficulty says why; the catalog's no-summary stand-in is not shown", () => {
  const difficulty = {
    band: 'unattempted',
    estimatedStars: null,
    attemptCount: 0,
    contributors: [],
    attempts: [],
    critique: null,
    lean: null,
    estimates: [],
    postAttempt: [],
  };
  const summary = { attemptCount: 1, standingOutcome: null, combinedRating: null, adjudicatedRating: null, difficulty };
  assert.deepEqual(summaryRows(summary as never, false, true), [
    {
      label: 'Difficulty',
      value:
        "Estimated unrated · Demonstrated: unattempted (no unhinted attempts on the target's current version: hinted runs do not count toward difficulty)",
    },
  ]);
  // An unhinted run, or a hinted one whose target was attempted without a hint, is said as before.
  assert.deepEqual(summaryRows(summary as never), [
    { label: 'Difficulty', value: 'Estimated unrated · Demonstrated: unattempted' },
  ]);
  assert.deepEqual(summaryRows({ ...summary, difficulty: { ...difficulty, band: 'partial' } } as never, false, true), [
    { label: 'Difficulty', value: 'Estimated unrated · Demonstrated: partial' },
  ]);
  const stub = selectedTargetCard({
    ...(card as object),
    layExplanation: 'The source gives no plain-language summary; the exact statement is the question.',
  } as never)!;
  assert(!stub.rows.some((row) => typeof row === 'string' && /plain-language summary/.test(row)));
  assert.equal((stub.rows[0] as { label: string }).label, 'Statement');
  // Only the stand-in itself: a real description that begins with the same words is shown.
  const real = 'The source gives no plain-language summary, but the question asks whether every graph is colourable.';
  assert.equal(selectedTargetCard({ ...(card as object), layExplanation: real } as never)!.rows[0], real);
});

test("the owner's CH-1 run: a partial result offers one way to continue, with guest attachment first", () => {
  const result = (outcome: string, review: string, targetMatch: string | null) =>
    ({ id: 'r', taskId: 't', outcome, review, targetMatch }) as never;
  assert.equal(headlinePartial([result('partial', 'supports', 'weaker'), result('not_met', 'supports', null)]), true);
  assert.equal(
    headlinePartial([result('standard_met', 'supports', 'exact'), result('partial', 'supports', null)]),
    false
  );
  assert.equal(headlinePartial([result('not_met', 'supports', null)]), false);
  assert.equal(headlinePartial([]), false);
  const next = continuationStep('ch', 'CH-1');
  assert.equal(
    next.label,
    sharesRunHistory()
      ? 'Build on earlier work. A new hint is optional.'
      : 'To include work from hinted runs, give a hint at the prompt or with --hint.'
  );
  assert.equal(next.command, 'ch run CH-1');
  assert.equal(runAction('ch', 'CH-1', false, next), next);
  assert.equal(runAction('ch', null, false, next), next);
  assert.equal(runAction('ch', 'CH-1', true, next)?.command, 'ch login');
  assert.equal(continuationStep('coldharvest', 'CH-1').command, 'coldharvest run CH-1');
});

// #179 (the owner's call): a finished run's helper refresh is its wrap-up, in the critique's step, after the run is
// saved. The step reads "Critique and wrap-up" while it runs, and its line shows the combined time.
test('#179: the critique step holds the wrap-up and its line shows the combined time', async () => {
  const { writes, ui, at } = setup(true, 80);
  const progress = new GoProgress(ui);
  await progress.running('critique', 'openai');
  at(120_000);
  await progress.delivered('critique', 'openai', true);
  await progress.hold();
  // The drive's own end leaves the held step open; it reads as the wrap-up only once the wrap-up starts.
  await progress.finish('undelivered');
  at(200_000);
  await redraw();
  assert.doesNotMatch(visible(writes.at(-1)!), /wrap-up/);
  await progress.wrapUp();
  at(300_000);
  await redraw();
  assert.match(visible(writes.at(-1)!), /Critique and wrap-up… · 5m 0s/);
  assert.doesNotMatch(durable(writes), /Critiqued|Critique and wrap-up/);
  await progress.wrapped();
  await ui.close();
  const lines = durable(writes);
  assert.match(lines, /◇ {2}Critique and wrap-up · 5m 0s\n/);
  assert.doesNotMatch(lines, /Critiqued|OpenAI 2m/);
});

test('#179: without a terminal the step says it became the wrap-up, and an interrupt stops only the wrap-up', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('critique', 'openai');
  await progress.delivered('critique', 'openai', true);
  await progress.hold();
  await progress.finish('undelivered');
  await progress.wrapUp();
  await progress.wrapped(true);
  // Collapsed once: a later end of the drive adds nothing.
  await progress.finish('interrupted');
  await ui.close();
  assert.deepEqual(writes.join('').split('\n').slice(1, -1), [
    'Critiquing…',
    'Critiquing · OpenAI: working',
    'Critiquing · OpenAI: returned',
    'Critique and wrap-up…',
    'Critique and wrap-up · wrap-up interrupted',
  ]);
});

test('#179: a wrap-up with no settled critique step to hold is a step of its own', async () => {
  const { writes, ui, at } = setup(true, 80);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'openai');
  at(60_000);
  await progress.delivered('solve', 'openai', true);
  await progress.hold();
  await progress.finish('undelivered');
  at(120_000);
  await progress.wrapUp();
  at(300_000);
  await progress.wrapped();
  await ui.close();
  const lines = durable(writes);
  assert.match(lines, /◇ {2}Solver finished · OpenAI 1m 0s\n/);
  assert.match(lines, /◇ {2}Wrapped up · 3m 0s\n/);
  assert.doesNotMatch(lines, /Critique/);
});

test('#179: an interrupted wrap-up of its own does not read as wrapped up', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('solve', 'openai');
  await progress.delivered('solve', 'openai', true);
  await progress.hold();
  await progress.finish('undelivered');
  await progress.wrapUp();
  await progress.wrapped(true);
  await ui.close();
  const lines = writes.join('').split('\n').slice(1, -1);
  assert.equal(lines.at(-1), 'Wrapping up · interrupted');
  assert.ok(!lines.some((line) => line.startsWith('Wrapped up')), lines.join('\n'));
});

test('#179: a critique held for a wrap-up that never starts (the run was not saved) closes as it would have', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('critique', 'openai');
  await progress.delivered('critique', 'openai', true);
  await progress.hold();
  await progress.finish('undelivered');
  // An interrupt while the run is saved is not the wrap-up's.
  await progress.wrapped(true);
  await ui.close();
  const lines = writes.join('').split('\n').slice(1, -1);
  assert.equal(lines.at(-1), 'Critiqued');
  assert.doesNotMatch(lines.join('\n'), /wrap-up/);
});

test('#179: a held step whose longer label no longer fits the terminal falls back to lines', async () => {
  const { writes, ui } = setup(true, 29, 4);
  const progress = new GoProgress(ui);
  await progress.running('critique', 'openai');
  await progress.delivered('critique', 'openai', true);
  assert.doesNotMatch(durable(writes), /Critiquing…/);
  await progress.hold();
  await progress.wrapUp();
  await redraw();
  assert.match(durable(writes), /Critique and wrap-up…/);
  await progress.wrapped();
  await ui.close();
});

test('#179: an interrupted wrap-up keeps the critique lane that stopped in its line', async () => {
  const { writes, ui } = setup(false);
  const progress = new GoProgress(ui);
  await progress.running('critique', 'openai');
  await progress.running('critique', 'anthropic');
  await progress.delivered('critique', 'openai', false);
  await progress.delivered('critique', 'anthropic', true, true);
  await progress.hold();
  await progress.wrapUp();
  await progress.wrapped(true);
  await ui.close();
  assert.equal(
    writes.join('').split('\n').slice(1, -1).at(-1),
    'Critique and wrap-up (OpenAI stopped; Anthropic kept as evidence only) · wrap-up interrupted'
  );
});
