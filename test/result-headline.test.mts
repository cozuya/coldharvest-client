// Client-go N2b (go-v2.29): a solve carries its required headline, and the novelty headline reaches publication.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noveltyHeadlineText, type NoveltyCheck } from '@coldharvest/contracts/go-v2';
import { outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { outputContext } from '../src/launch/engine.ts';
import { checkNoveltyHeadline, noveltyBlocksPublication } from '../src/launch/novelty-index.ts';
import { classifyOriginalNoveltySources, noveltyDeliverySourceKeys } from '../src/launch/novelty-source.ts';
import { outputIssues, readOutput } from '../src/launch/output.ts';
import { publicationNovelty, publicationSearchLimits, samePublicationNovelty } from '../src/launch/publish/evidence.ts';
import { checkWords } from '../src/launch/rejections.ts';
import { launchInstructions, launchProfile, launchTask } from './helpers/launch-native.mts';

const headline = "Proved Mathar's order-2 recurrence for A386863 for all n ≥ 2.";

test('N2b: a go-v2.29 solve task requires the headline; the submit tool names solve_headline where it is missing', () => {
  const profile = launchProfile('solve', 'openai');
  const context = (contractRevision?: 'go-v2.28' | 'go-v2.29') =>
    outputContext(launchTask(profile), launchInstructions(profile), {
      selectedFieldKeys: [],
      ...(contractRevision && { contractRevision }),
    });
  assert.equal(context('go-v2.29').requireHeadline, true);
  // An older task, or one whose revision is unknown, is bound as before.
  assert.equal('requireHeadline' in context('go-v2.28'), false);
  assert.equal('requireHeadline' in context(), false);
  const critique = launchProfile('critique', 'openai');
  assert.equal(
    'requireHeadline' in
      outputContext(launchTask(critique), launchInstructions(critique), {
        selectedFieldKeys: [],
        contractRevision: 'go-v2.29',
      }),
    false
  );

  const current = context('go-v2.29');
  const solve = structuredClone(outputFixtures().solve) as Record<string, unknown>;
  // An inline solve's model-facing form has no snapshot yet.
  solve.snapshotId = null;
  delete solve.headline;
  assert.deepEqual(outputIssues('inline_solve', solve, current), [{ path: 'headline', rule: 'solve_headline' }]);
  assert.deepEqual(outputIssues('inline_solve', { ...solve, headline }, current), []);
  assert.deepEqual(outputIssues('inline_solve', solve, context('go-v2.28')), []);
  // Over 280 characters is refused by the schema itself.
  assert.ok(outputIssues('inline_solve', { ...solve, headline: 'x'.repeat(281) }, current).length);

  const compact = structuredClone(outputFixtures().compact_solve) as { result: Record<string, unknown> };
  delete compact.result.headline;
  assert.deepEqual(outputIssues('compact_solve', compact, current), [
    { path: 'result.headline', rule: 'solve_headline' },
  ]);
  const withHeadline = { ...compact, result: { ...compact.result, headline } };
  assert.deepEqual(outputIssues('compact_solve', withHeadline, current), []);
  // The value delivery reads keeps the headline (the compact capture spreads this result).
  const read = readOutput('compact_solve', withHeadline, current, 1);
  assert.ok(read.valid);
  assert.equal((read.value as { result: { headline: string } }).result.headline, headline);
  // The rule is said in plain words to the model.
  assert.match(checkWords.solve_headline, /at most 280 characters/);
});

test('N2b: publication carries the headline lines, and a found headline refuses publication whatever the label', () => {
  const report = structuredClone(
    outputFixtures().novelty_check
  ) as NoveltyCheck['providers'][number]['delivery']['output'] & object;
  const check = (output: typeof report, verdict: NoveltyCheck['verdict']) =>
    ({
      id: '00000000-0000-4000-8000-0000000000aa',
      verdict,
      checkedAt: '2026-12-08T00:00:00.000Z',
      input: { problem: { sources: [], standingRecord: null } },
      providers: [{ delivery: { provider: 'openai', output } }],
    }) as unknown as NoveltyCheck;
  const none = { ...report, verdict: 'no_prior_found' as const, sources: [] };
  const supplied = publicationNovelty(check(none, 'no_prior_found'));
  assert.equal(supplied?.verdict, 'no_prior_found');
  assert.ok(supplied && 'headline' in supplied && supplied.headline?.startsWith(noveltyHeadlineText.notFound));
  const record = {
    url: 'https://example.org/earlier',
    title: 'An earlier proof',
    authors: ['A. Author'],
    year: 2020,
    relation: 'same_result' as const,
    evidenceKind: 'proof' as const,
    evidence: 'Proves the same statement.',
    access: 'full_text' as const,
  };
  // The label says nothing was found, but the cited evidence is a readable proof of the same result.
  const found = publicationNovelty(check({ ...none, sources: [record] }, 'no_prior_found'));
  assert.deepEqual(found, {
    id: '00000000-0000-4000-8000-0000000000aa',
    verdict: 'prior_found',
    checkedAt: '2026-12-08T00:00:00.000Z',
  });
});

test('N2b: a prior_partial check is publishable without its own partial evidence, as the server admits it', () => {
  const report = structuredClone(
    outputFixtures().novelty_check
  ) as NoveltyCheck['providers'][number]['delivery']['output'] & object;
  const weaker = {
    url: 'https://example.org/weaker',
    title: 'A weaker bound',
    authors: [],
    year: 2021,
    relation: 'weaker' as const,
    evidenceKind: 'proof' as const,
    evidence: 'Proves the bound for even n only.',
    access: 'full_text' as const,
  };
  const check = (providers: (typeof report)[]) =>
    ({
      id: '00000000-0000-4000-8000-0000000000ab',
      verdict: 'prior_partial',
      checkedAt: '2026-12-08T00:00:00.000Z',
      input: { problem: { sources: [], standingRecord: null } },
      providers: providers.map((output) => ({ delivery: { provider: 'openai', output } })),
    }) as unknown as NoveltyCheck;
  // The label cites nothing partial; the other lane cites the weaker proof: it is the related work.
  const across = publicationNovelty(
    check([
      { ...report, verdict: 'prior_partial', sources: [] },
      { ...report, verdict: 'no_prior_found', sources: [weaker] },
    ])
  );
  assert.ok(across && across.verdict === 'prior_partial');
  assert.equal(across.relatedWork, 'A weaker bound');
  // No lane cites partial evidence: still publishable, with the labelling report's summary as the distinction.
  const bare = publicationNovelty(
    check([{ ...report, verdict: 'prior_partial', sources: [], summary: 'Partly known.' }])
  );
  assert.ok(bare && bare.verdict === 'prior_partial');
  assert.equal(bare.relatedWork, null);
  assert.equal(bare.distinction, 'Partly known.');
  assert.ok(bare.headline?.startsWith(noveltyHeadlineText.notFound));
});

test('N2b: publication binds the headline of the indexed check to the fetched one, not to the index title', () => {
  const report = structuredClone(
    outputFixtures().novelty_check
  ) as NoveltyCheck['providers'][number]['delivery']['output'] & object;
  const output = {
    ...report,
    verdict: 'no_prior_found' as const,
    sources: [
      {
        url: 'https://example.org/related',
        title: 'A related paper',
        authors: [],
        year: null,
        relation: 'related' as const,
        evidenceKind: 'context' as const,
        evidence: 'Background only.',
        access: 'abstract' as const,
      },
    ],
    coverage: [{ url: null, kind: 'incomplete_search' as const, material: true, detail: 'One query failed.' }],
  };
  const fetched = {
    id: '00000000-0000-4000-8000-0000000000ac',
    verdict: 'no_prior_found',
    checkedAt: '2026-12-08T00:00:00.000Z',
    input: { problem: { sources: [], standingRecord: null } },
    providers: [{ delivery: { provider: 'openai', output } }],
  } as unknown as NoveltyCheck;
  // The index keeps the full check plus its one-line title; related work and a gap make the lines longer than it.
  const indexed = { ...structuredClone(fetched), headline: noveltyHeadlineText.notFound } as NoveltyCheck;
  assert.ok(samePublicationNovelty(indexed, fetched));
  const changed = structuredClone(fetched);
  changed.providers[0]!.delivery.output!.coverage[0]!.detail = 'A different gap.';
  assert.ok(!samePublicationNovelty(indexed, changed));
});

test("N2b: the server's unfiltered headline also refuses publication, though the card leaves the target out", () => {
  const report = structuredClone(
    outputFixtures().novelty_check
  ) as NoveltyCheck['providers'][number]['delivery']['output'] & object;
  const target = 'https://example.org/the-target-paper';
  // A report stored by an earlier client: its only same-result proof is the target's own paper.
  const check = {
    id: '00000000-0000-4000-8000-0000000000ad',
    verdict: 'no_prior_found',
    checkedAt: '2026-12-08T00:00:00.000Z',
    input: {
      problem: {
        sources: [{ url: target, role: 'original', sourceId: null, sourceVersion: 'v1' }],
        standingRecord: null,
      },
    },
    providers: [
      {
        delivery: {
          provider: 'openai',
          output: {
            ...report,
            verdict: 'no_prior_found',
            sources: [
              {
                url: target,
                title: 'The target paper',
                authors: [],
                year: 2024,
                relation: 'same_result',
                evidenceKind: 'proof',
                evidence: 'The paper the target comes from.',
                access: 'full_text',
              },
            ],
          },
        },
      },
    ],
  } as unknown as NoveltyCheck;
  assert.equal(checkNoveltyHeadline(check).found, false);
  assert.equal(noveltyBlocksPublication(check), true);
  assert.deepEqual(publicationNovelty(check), {
    id: check.id,
    verdict: 'prior_found',
    checkedAt: check.checkedAt,
  });
});

test("N2b: removing the target's own source lowers only a verdict that removal unsupported", () => {
  const report = structuredClone(
    outputFixtures().novelty_check
  ) as NoveltyCheck['providers'][number]['delivery']['output'] & object;
  const target = 'https://oeis.org/A000045';
  const keys = noveltyDeliverySourceKeys({
    sources: [{ url: target, role: 'original', sourceId: null, sourceVersion: 'v1' }],
    standingRecord: null,
  } as unknown as NoveltyCheck['input']['problem']);
  const source = (url: string, evidenceKind: 'proof' | 'partial_result', access: 'full_text' | 'blocked') => ({
    url,
    title: url,
    authors: [],
    year: null,
    relation: 'same_result' as const,
    evidenceKind,
    evidence: 'Cited.',
    access,
  });
  // The provider's own disagreement (prior_found with only a blocked proof) is kept; the target becomes context.
  const kept = classifyOriginalNoveltySources(
    {
      ...report,
      verdict: 'prior_found',
      sources: [source(target, 'partial_result', 'full_text'), source('https://example.org/paper', 'proof', 'blocked')],
    },
    keys
  );
  assert.equal(kept?.output.verdict, 'prior_found');
  assert.equal(kept?.output.sources[0]?.evidenceKind, 'context');
  // The only readable same-result proof was the target's own: the client lowers the verdict, as before.
  const lowered = classifyOriginalNoveltySources(
    { ...report, verdict: 'prior_found', sources: [source(target, 'proof', 'full_text')] },
    keys
  );
  assert.notEqual(lowered?.output.verdict, 'prior_found');
});

test('hardening: the publication binds its distinction too, pairs a Lean lead with its own report and drops the target’s', () => {
  const report = structuredClone(
    outputFixtures().novelty_check
  ) as NoveltyCheck['providers'][number]['delivery']['output'] & object;
  const target = 'https://example.org/the-target-paper';
  const lead = (url: string) => ({
    url,
    repository: null,
    commit: null,
    file: null,
    declaration: null,
    kind: 'partial_proof' as const,
    matchesTarget: 'weaker' as const,
    leanVersion: null,
    mathlibVersion: null,
  });
  const check = (providers: (typeof report)[]) =>
    ({
      id: '00000000-0000-4000-8000-0000000000ad',
      verdict: 'prior_partial',
      checkedAt: '2026-12-08T00:00:00.000Z',
      input: {
        problem: {
          sources: [{ url: target, role: 'original', sourceId: null, sourceVersion: 'v1' }],
          standingRecord: null,
        },
        lookups: [],
        lean: [],
      },
      providers: providers.map((output) => ({ delivery: { provider: 'openai', output } })),
    }) as unknown as NoveltyCheck;
  const base = { ...report, sources: [], coverage: [] };
  // The labelling lane has no lead; the other lane's lead is stated with that lane's own summary.
  const paired = publicationNovelty(
    check([
      { ...base, verdict: 'prior_partial', summary: 'The labelling summary.', lean: [] },
      {
        ...base,
        verdict: 'no_prior_found',
        summary: 'The lead’s own summary.',
        lean: [lead('https://example.org/lean')],
      },
    ])
  );
  assert.ok(paired && paired.verdict === 'prior_partial');
  assert.equal(paired.relatedWork, 'https://example.org/lean');
  assert.equal(paired.distinction, 'The lead’s own summary.');
  // A changed distinction alone is a different publication, though its headline is the same.
  const indexed = check([{ ...base, verdict: 'prior_partial', summary: 'One distinction.', lean: [] }]);
  const fetched = check([{ ...base, verdict: 'prior_partial', summary: 'Another distinction.', lean: [] }]);
  assert.deepEqual(checkNoveltyHeadline(indexed), checkNoveltyHeadline(fetched));
  assert.ok(!samePublicationNovelty(indexed, fetched));
  assert.ok(samePublicationNovelty(indexed, structuredClone(indexed)));
  // A Lean proof lead at the target's own source is never shown as a proof that may cover the result.
  const own = { ...lead(target), kind: 'proof' as const, matchesTarget: 'exact' as const };
  const headline = checkNoveltyHeadline(check([{ ...base, lean: [own] }]));
  assert.deepEqual(headline.couldNotCheck, []);
  const elsewhere = checkNoveltyHeadline(check([{ ...base, lean: [{ ...own, url: 'https://example.org/lean' }] }]));
  assert.equal(elsewhere.couldNotCheck.length, 1);
  // Nor in the published search limits (PRIOR_ART.md).
  const candidate = /Lean proof candidate/;
  assert.ok(!publicationSearchLimits(check([{ ...base, lean: [own] }])).some((line) => candidate.test(line)));
  assert.ok(
    publicationSearchLimits(check([{ ...base, lean: [{ ...own, url: 'https://example.org/lean' }] }])).some((line) =>
      candidate.test(line)
    )
  );
});
