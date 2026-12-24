import { sharesRunHistory } from '../src/launch/shared-history.ts';
import {
  noveltyCard,
  noveltyGapCounts,
  noveltyMarkdown,
  noveltyNext,
  noveltyDetailLines,
  noveltyReportLines,
  noveltyTitle,
  singleProviderSearchLimit,
  snippetsOnlyHeadline,
  unreadHeadline,
} from '../src/launch/novelty-report.ts';
import { renderCard } from '../src/ui/card.ts';
import { providerName } from '../src/ui/names.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  participantPaperQuery,
  combinedNoveltyVerdict,
  nextLowerEffort,
  noveltyCheckSchema,
  sourceKey,
  verificationCheckSchema,
  verificationTypeDigest,
  type NoveltyAttempt,
  type NoveltyCheck,
  type VerificationCheck,
} from '@coldharvest/contracts/go-v2';
import { noveltyDelivery } from '../src/launch/novelty-pending.ts';
import { writeOthersReport } from '../src/launch/novelty-others.ts';
import { localNoteName } from '../src/launch/novelty-local-report.ts';
import type { LocalNoveltyNote } from '../src/launch/novelty-repair.ts';
import {
  annotatedNovelty,
  exactSourceLookup,
  participantPaperLimit,
  requestedPaperIncluded,
  isOriginalNoveltySource,
  noveltyDeliverySourceKeys,
} from '../src/launch/novelty-source.ts';
import type { LaunchExecutionOutcome } from '../src/providers/types.ts';
import { fixtureId, fixtureTime, outputFixtures, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { checkUnreadSources } from '../src/launch/novelty-unread.ts';
import { LookupUnavailable } from '../src/launch/novelty-http.ts';
import { TransportError, type HttpClient } from '../src/http.ts';
import { verificationHintSelector } from '../src/launch/verification-selector.ts';
import {
  attemptsForTarget,
  targetSelectorLine,
  NoveltyIndex,
  needsFidelityRereview,
  noveltyIndexFile,
  type NoveltyIndexReads,
  verificationCandidates,
} from '../src/launch/novelty-index.ts';
import { verifyMarkdown } from '../src/launch/verify-output.ts';
import { attemptVerificationChecks } from '../src/launch/results.ts';
import { LaunchServiceError } from '../src/launch/service.ts';
import { publicationNovelty, publicationSearchLimits } from '../src/launch/publish/evidence.ts';
import { recordCandidate, recordLeanPlan } from './helpers/standing-record.mts';
import { publicationDraftHintSelector } from '../src/launch/verification-selector.ts';
import { journalPublicationHandoffs, publicationDraftPrefixMatches } from '../src/launch/publish/recovery.ts';
import { retainPublication } from '../src/launch/publish/record.ts';
import { LaunchService } from '../src/launch/service.ts';
import { catalogResolution } from './helpers/launch-native.mts';
import { verificationObservations } from '../src/launch/verification-inputs.ts';
import {
  verificationMathlibPin,
  verificationPinFiles,
  verificationToolchainFile,
} from '../src/launch/verification-pins.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { stagingPrefix } from '../src/persistence/atomic-file.ts';

const makeAttempt = (n: number, target: number): NoveltyAttempt => ({
  attemptId: fixtureId(n),
  completedAt: fixtureTime,
  problem: {
    targetId: fixtureId(10 + target),
    target: `CH-${target}`,
    targetVersionId: fixtureId(100 + target),
    targetVersion: 1,
    title: 'Synthetic permutation question',
    statement: 'Identify the limit of the sequence.',
    assumptions: null,
    successStandard: 'Prove the stated limit.',
    sources: [],
  },
  result: 'partial',
  solves: [
    {
      resultRevisionId: fixtureId(200 + n),
      provider: 'openai',
      model: 'gpt-6-luna',
      outcome: 'partial',
      review: 'supports',
      targetMatch: 'exact',
    },
  ],
  eligibleResultId: fixtureId(200 + n),
});
const makeCheck = (attempt: NoveltyAttempt, n: number, checkedAt: string): NoveltyCheck => ({
  id: fixtureId(n),
  attemptId: attempt.attemptId,
  targetId: attempt.problem.targetId,
  resultRevisionId: attempt.eligibleResultId!,
  checkedAt,
  verdict: 'inconclusive',
  input: {
    problem: attempt.problem,
    claim: {
      resultRevisionId: attempt.eligibleResultId!,
      outcome: 'partial',
      statement: 'The limit of a synthetic sequence is one.',
      scope: { coverage: 'partial', description: 'Convergence was proved for one subsequence.', assumptions: [] },
    },
    lookups: [{ service: 'OpenAlex', query: 'permutation sequence limit', hits: 0, results: [], limitation: null }],
    lean: [
      {
        url: 'https://example.org/Test.lean',
        repository: null,
        commit: null,
        file: 'Test.lean',
        declaration: 'syntheticLimit',
        kind: 'statement',
        matchesTarget: 'exact',
        leanVersion: null,
        mathlibVersion: null,
      },
    ],
    currentDate: '2026-01-02',
  },
  providers: [
    {
      profile: profileFixture('novelty'),
      outputRole: 'novelty_check',
      instructions: 'Search for a synthetic claim.',
      delivery: {
        provider: 'synthetic-provider',
        output: outputFixtures().novelty_check,
        failure: null,
        spendMicrousd: 216,
      },
    },
  ],
});

test('HB31: a check of another participant’s result keeps its local notes in the checker’s own report', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-others-report-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const attempt = makeAttempt(1, 40);
  const check = makeCheck(attempt, 31, fixtureTime);
  const folder = path.join(root, check.id);
  await fs.mkdir(folder, { mode: 0o700 });
  const note: LocalNoveltyNote = { kind: 'downgrade', note: 'A synthetic local note the public summary left out.' };
  await fs.writeFile(path.join(folder, localNoteName(check.providers[0]!.delivery)), JSON.stringify(note), {
    mode: 0o600,
  });
  const written = await writeOthersReport(root, attempt.attemptId, check);
  assert.equal(written, path.join(await fs.realpath(root), 'others', attempt.attemptId, 'novelty-' + check.id + '.md'));
  assert.match(await fs.readFile(written!, 'utf8'), /A synthetic local note the public summary left out\./);
  // Written once: a recovery that finds it keeps it.
  assert.equal(await writeOthersReport(root, attempt.attemptId, check), written);
});

test('pending checks retain their original source-matching policy across upgrades', () => {
  const attempt = makeAttempt(1, 133);
  const original = 'https://arxiv.org/abs/2604.27971v1';
  const later = 'https://arxiv.org/abs/2604.27971v2';
  attempt.problem.sources = [{ url: original, role: 'original', title: 'Target', locator: null }];
  const legacy = ['arxiv:2604.27971'];
  const pinnedLegacy = ['arxiv:2604.27971@v1', 'arxiv:2604.27971@unversioned'];
  const exact = noveltyDeliverySourceKeys(attempt.problem);
  assert.ok(isOriginalNoveltySource(later, legacy));
  assert.ok(isOriginalNoveltySource('https://arxiv.org/abs/2604.27971', pinnedLegacy));
  assert.ok(!isOriginalNoveltySource(later, pinnedLegacy));
  assert.ok(isOriginalNoveltySource(original, exact));
  assert.ok(!isOriginalNoveltySource(later, exact));
});

test('explicit edition and DOI spellings are recorded identifiers, not lookup aliases', () => {
  const { problem } = makeAttempt(1, 133);
  problem.refutation = {
    sourceUrl: 'https://arxiv.org/abs/2604.27971',
    bylineUrls: [],
    sourceVersion: 'arXiv:2604.27971 v1',
    locator: 'Theorem 1',
  };
  for (const label of ['arXiv:2604.27971 v1', 'arXiv:2604.27971v1 (2026-04-12)']) {
    problem.refutation.sourceVersion = label;
    const keys = noveltyDeliverySourceKeys(problem);
    assert.ok(isOriginalNoveltySource('https://arxiv.org/pdf/2604.27971v1', keys), label);
    assert.ok(!isOriginalNoveltySource('https://arxiv.org/pdf/2604.27971v2', keys), label);
  }
  problem.refutation.sourceUrl = 'https://publisher.example/paper.pdf';
  problem.refutation.sourceVersion = 'doi:10.5555/versioned';
  const keys = noveltyDeliverySourceKeys(problem);
  assert.ok(isOriginalNoveltySource('https://doi.org/10.5555/versioned', keys));
  assert.ok(isOriginalNoveltySource('https://publisher.example/paper.pdf#page=3', keys));
  assert.ok(!isOriginalNoveltySource('https://publisher.example/paper.pdf?edition=2#page=3', keys));
  assert.ok(!isOriginalNoveltySource('https://doi.org/10.5555/correction', keys));
  problem.refutation.sourceUrl = 'https://publisher.example/paper.pdf#page=3';
  const page = noveltyDeliverySourceKeys(problem);
  assert.ok(isOriginalNoveltySource('https://publisher.example/paper.pdf', page));
  assert.ok(isOriginalNoveltySource('https://publisher.example/paper.pdf#page=4', page));
  assert.ok(!isOriginalNoveltySource('https://publisher.example/paper.pdf?edition=2#page=4', page));

  for (const route of ['format', 'ps', 'html']) {
    problem.refutation.sourceUrl = `https://arxiv.org/${route}/2604.27971v1?view=1`;
    problem.refutation.sourceVersion = 'arXiv:2604.27971v1';
    const recorded = noveltyDeliverySourceKeys(problem);
    assert.ok(isOriginalNoveltySource(problem.refutation.sourceUrl, recorded), route);
    assert.ok(!isOriginalNoveltySource(`https://arxiv.org/${route}/2604.27971v2?view=1`, recorded), route);
    if (route === 'html') assert.ok(isOriginalNoveltySource(problem.refutation.sourceUrl + '#S1', recorded));
  }
});

test('recorded arXiv editions preserve exact URLs and explicit historical identifiers', () => {
  const { problem } = makeAttempt(1, 133);
  const original = (url: string) => ({ url, role: 'original' as const, title: 'Target', locator: null });
  const exact = 'https://arxiv.org/pdf/math.CO/0601001v1?download=1';
  problem.sources = [original(exact), original('https://arxiv.org/abs/math/0601001')];
  const catalog = noveltyDeliverySourceKeys(problem);
  assert.ok(isOriginalNoveltySource(exact, catalog));
  assert.ok(isOriginalNoveltySource('https://arxiv.org/pdf/math/0601001v1', catalog));
  assert.ok(!isOriginalNoveltySource('https://arxiv.org/abs/math/0601001', catalog));

  const baseline = recordCandidate().standingRecord;
  baseline.baseline.source.url = 'https://doi.org/10.48550%2FarXiv.math/0601001';
  baseline.baseline.source.sourceId = null;
  baseline.baseline.sourceVersion = 'Version 1 (April 2026)';
  problem.standingRecord = baseline;
  const section = 'https://arxiv.org/html/math.CO/0601001v1/S1.html?view=1';
  problem.sources = [original('https://arxiv.org/abs/math.CO/0601001v2'), original(section)];
  const pinned = noveltyDeliverySourceKeys(problem);
  assert.ok(isOriginalNoveltySource('https://arxiv.org/abs/math/0601001v1', pinned));
  assert.ok(!isOriginalNoveltySource(baseline.baseline.source.url, pinned));
  assert.ok(!isOriginalNoveltySource(problem.sources[0]!.url, pinned));
  assert.ok(isOriginalNoveltySource(section, pinned));

  baseline.baseline.sourceVersion = 'Preprint circulated in April';
  problem.sources.pop();
  const unresolved = noveltyDeliverySourceKeys(problem);
  assert.ok(isOriginalNoveltySource(problem.sources[0]!.url, unresolved));
  assert.ok(!isOriginalNoveltySource(baseline.baseline.source.url, unresolved));

  problem.refutation = {
    sourceUrl: 'https://example.org/paper.pdf',
    bylineUrls: ['https://example.org/bibliography'],
    sourceVersion: 'arXiv:2604.27971v1',
    locator: 'Theorem 1',
  };
  const refutation = noveltyDeliverySourceKeys(problem);
  assert.ok(isOriginalNoveltySource('https://arxiv.org/abs/2604.27971v1', refutation));
  assert.ok(!isOriginalNoveltySource('https://arxiv.org/abs/2604.27971v2', refutation));
});

test('only the recorded arXiv version is source context and its follow-up can establish prior work', async () => {
  const attempt = makeAttempt(1, 133);
  attempt.attemptId = '9ef0e008-4b3f-4cc5-a51f-cf21d83962c3';
  attempt.problem.sources = [
    {
      role: 'original',
      url: 'https://arxiv.org/pdf/2604.27971v1',
      title: 'Target paper',
      locator: 'Conjecture 12',
    },
  ];
  const check = makeCheck(attempt, 70, fixtureTime);
  const keys = noveltyDeliverySourceKeys(check.input.problem);
  const original = {
    title: 'Target paper (HTML v1)',
    url: 'https://arxiv.org/html/2604.27971v1#S5',
    authors: ['Author Example'],
    year: 2026,
    access: 'snippet' as const,
    evidenceKind: 'partial_result' as const,
    evidence: 'States the conjecture and proves a special case.',
    relation: 'weaker' as const,
  };
  const findingId = fixtureId(72);
  check.input.claim.findings = [{ findingId, statement: 'A synthetic finding.' }];
  const report = {
    ...outputFixtures().novelty_check,
    lean: [],
    coverage: [],
    verdict: 'prior_partial' as const,
    sources: [original],
    findings: [{ findingId, status: 'known' as const, sourceIndices: [0], note: 'Cites the target paper.' }],
  };
  const deliver = (provider: string, output: unknown, audit?: (note: LocalNoveltyNote) => void) =>
    noveltyDelivery(
      provider,
      'subscription',
      null,
      { state: 'returned', failure: null, research: { output } } as unknown as LaunchExecutionOutcome,
      null,
      [],
      null,
      [findingId],
      keys,
      audit
    );
  const first = check.providers[0]!;
  first.delivery = await deliver(first.profile.model.provider, report);
  for (const url of [
    'https://arxiv.org/abs/2604.27971',
    'https://arxiv.org/html/2604.27971v2',
    'https://ar5iv.labs.arxiv.org/html/2604.27971v2',
  ]) {
    const mirror = await deliver('other-provider', { ...report, sources: [{ ...original, url }] });
    assert.equal(mirror.output?.verdict, 'prior_partial');
    assert.equal(mirror.output?.sources[0]?.evidenceKind, 'partial_result');
  }
  const stoppedAtSource = await deliver(first.profile.model.provider, {
    ...report,
    verdict: 'prior_found',
    sources: [{ ...original, evidenceKind: 'proof', relation: 'same_result' }],
    lean: [{ ...check.input.lean[0], url: original.url, kind: 'statement' }],
  });
  // N2b (go-v2.29): with the target's own source as context, a verdict its remaining evidence no longer supports is
  // lowered by the client (its source adjustment), so the server publishes what the client shows.
  assert.equal(stoppedAtSource.output?.verdict, 'inconclusive');
  assert.equal(stoppedAtSource.output?.sources[0]?.evidenceKind, 'context');
  assert.equal(stoppedAtSource.output?.lean[0]?.kind, 'statement');
  const sourceProofLead = await deliver(first.profile.model.provider, {
    ...report,
    verdict: 'no_prior_found',
    sources: [{ ...original, evidenceKind: 'context' }],
    lean: [{ ...check.input.lean[0], url: original.url, kind: 'proof' }],
  });
  assert.equal(sourceProofLead.output?.verdict, 'no_prior_found');
  assert.equal(sourceProofLead.output?.lean[0]?.kind, 'proof');
  assert.equal(sourceProofLead.output?.lean[0]?.matchesTarget, 'unclear');
  assert.equal(sourceProofLead.output?.lean[0]?.declaration, check.input.lean[0]?.declaration);
  const sourceLeadCheck = { ...check, providers: [{ ...first, delivery: sourceProofLead }] };
  assert.match(noveltyMarkdown([sourceLeadCheck]), /proof, target source/u);
  assert.match(noveltyDetailLines(sourceLeadCheck).join('\n'), /Target source · Lean proof lead/u);
  const atLimit = {
    ...report,
    verdict: 'no_prior_found',
    sources: [{ ...original, evidenceKind: 'statement' }],
    searches: Array.from({ length: 24 }, () => ({ service: 'arXiv', query: 'Example', outcome: 'x'.repeat(1950) })),
    coverage: Array.from({ length: 6 }, () => ({
      url: null,
      material: false,
      kind: 'incomplete_search',
      detail: 'x'.repeat(1950),
    })),
    summary: '',
  };
  const bound = ' The bound holds for n < 100.';
  atLimit.summary = 'x'.repeat(64 * 1024 - Buffer.byteLength(JSON.stringify(atLimit)) - bound.length) + bound;
  const bounded = await deliver(first.profile.model.provider, atLimit);
  assert.equal(bounded.output?.verdict, 'no_prior_found');
  assert.equal(bounded.output?.findings?.[0]?.status, 'unclear');
  assert.equal(bounded.output?.searches.length, atLimit.searches.length);
  assert.ok(bounded.output?.summary.includes(bound));
  assert.match(bounded.output?.searches[0]?.outcome ?? '', /Omitted to fit/u);
  const queryHeavy = {
    ...atLimit,
    sources: Array.from({ length: 24 }, (_, index) => ({
      ...original,
      url: original.url.split('#')[0] + '#section=' + String(index).padEnd(1900, 'x'),
      title: 'x'.repeat(150),
      authors: null,
      evidenceKind: 'context',
      evidence: 'x',
    })),
    searches: Array.from({ length: 24 }, () => ({ service: 'arXiv', query: 'x'.repeat(450), outcome: 'x' })),
    coverage: [],
    summary: '',
  };
  queryHeavy.summary = 'x';
  queryHeavy.sources[0]!.title = 'x'.repeat(
    queryHeavy.sources[0]!.title.length + 64 * 1024 - Buffer.byteLength(JSON.stringify(queryHeavy))
  );
  const queryHeavyDelivery = await deliver(first.profile.model.provider, queryHeavy);
  assert.equal(queryHeavyDelivery.output?.verdict, 'no_prior_found');
  assert.equal(queryHeavyDelivery.output?.sources[0]?.url, queryHeavy.sources[0]?.url);
  assert.equal(queryHeavyDelivery.output?.findings?.[0]?.status, 'unclear');
  // #122: a report that fits after its first optional change keeps every other field and row, with no local record.
  const firstChange: LocalNoveltyNote[] = [];
  const firstOnly = await deliver(first.profile.model.provider, atLimit, (note) => firstChange.push(note));
  assert.deepEqual(firstOnly.output?.searches.slice(1), atLimit.searches.slice(1));
  assert.equal(firstOnly.output?.searches[0]?.query, atLimit.searches[0]?.query);
  assert.deepEqual(firstOnly.output?.coverage, atLimit.coverage);
  assert.ok(firstOnly.output?.summary.startsWith(atLimit.summary + '\n\n'));
  assert.doesNotMatch(firstOnly.output?.summary ?? '', /omitted/u);
  assert.deepEqual(firstChange, []);
  // #122: material gap URLs with no long optional prose. Background rows go before Lean leads, Lean leads before
  // material limits, and the first material limit always stays; the omission is public when it fits and always local.
  const rowUrl = (index: number, length: number) => {
    const prefix = 'https://example.org/row/' + index + '/';
    return prefix + 'g'.repeat(length - prefix.length);
  };
  const materialGaps = (leads: number, contexts: number) => {
    const gaps = {
      ...report,
      verdict: 'inconclusive' as const,
      sources: [
        { ...original, evidenceKind: 'statement' as const, evidence: 'Statement.' },
        ...Array.from({ length: contexts }, (_, index) => ({
          ...original,
          url: rowUrl(100 + index, 1900),
          title: 'Background',
          evidenceKind: 'context' as const,
          relation: 'related' as const,
          evidence: 'Background.',
        })),
      ],
      searches: [{ service: 'arXiv', query: 'Target', outcome: 'Read.' }],
      coverage: Array.from({ length: 24 }, (_, index) => ({
        url: rowUrl(index, 1900),
        material: true,
        kind: 'paywall' as const,
        detail: 'Paywalled.',
      })),
      // The last two leads are a matching partial proof and an exact proof: verdict evidence or a warning about
      // earlier work, never omitted.
      lean: Array.from({ length: leads }, (_, index) => ({
        ...check.input.lean[0]!,
        url: rowUrl(200 + index, 1900),
        kind:
          index === leads - 1
            ? ('partial_proof' as const)
            : index === leads - 2
              ? ('proof' as const)
              : ('statement' as const),
        matchesTarget: index === leads - 2 ? ('exact' as const) : ('related' as const),
      })),
      summary: 'Short summary.',
    };
    // Bring the provider's report to exactly the limit by adjusting URL lengths only.
    const rows: { url: string | null }[] = [...gaps.coverage, ...gaps.lean, ...gaps.sources.slice(1)];
    for (const row of rows.toReversed()) {
      const excess = Buffer.byteLength(JSON.stringify(gaps)) - 64 * 1024;
      const index = Number(/\/row\/(\d+)\//u.exec(row.url!)![1]);
      row.url = rowUrl(index, Math.max(1000, Math.min(2048, row.url!.length - excess)));
    }
    assert.equal(Buffer.byteLength(JSON.stringify(gaps)), 64 * 1024);
    return gaps;
  };
  for (const [leads, contexts] of [
    [8, 0],
    [0, 7],
  ] as const) {
    const gaps = materialGaps(leads, contexts);
    const retainedRows: LocalNoveltyNote[] = [];
    const fitted = await deliver(first.profile.model.provider, gaps, (note) => retainedRows.push(note));
    const output = fitted.output!;
    assert.equal(output.verdict, 'inconclusive');
    assert.equal(output.findings?.[0]?.status, 'unclear');
    assert.deepEqual(output.findings?.[0]?.sourceIndices, [0]);
    assert.deepEqual(
      output.sources.map(({ url }) => url),
      gaps.sources.map(({ url }) => url)
    );
    assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 64 * 1024);
    // The provider's report is not changed; the capture keeps it whole.
    assert.equal(gaps.coverage.length, 24);
    assert.equal(gaps.lean.length, leads);
    const omittedRow = leads ? gaps.lean.at(-3)!.url : gaps.coverage.at(-1)!.url!;
    if (leads) {
      assert.deepEqual(output.coverage, gaps.coverage);
      assert.deepEqual(output.lean, [...gaps.lean.slice(0, -3), ...gaps.lean.slice(-2)]);
      assert.match(output.summary, /ColdHarvest omitted 1 Lean lead from this report/u);
    } else {
      assert.deepEqual(output.coverage, gaps.coverage.slice(0, -1));
      assert.match(output.summary, /ColdHarvest omitted 1 coverage limit from this report/u);
    }
    assert.match(output.summary, /finding .*known → unclear/u);
    assert.equal(retainedRows.length, 1);
    assert.equal(retainedRows[0]?.kind, 'source_adjustment');
    assert.ok(retainedRows[0]?.kind === 'source_adjustment' && retainedRows[0].note.includes(omittedRow));
    assert.doesNotMatch(retainedRows[0]?.kind === 'source_adjustment' ? retainedRows[0].note : '', /known → unclear/u);
  }
  const second = structuredClone(first);
  second.profile.model.provider = 'other-provider';
  second.delivery = await deliver('other-provider', report);
  check.providers.push(second);
  check.verdict = combinedNoveltyVerdict(check.providers.map(({ delivery }) => delivery));
  assert.equal(check.verdict, 'inconclusive');
  assert.equal(first.delivery.output?.sources[0]?.evidenceKind, 'context');
  assert.equal(first.delivery.output?.findings?.[0]?.status, 'unclear');
  assert.equal(report.sources[0]!.evidenceKind, 'partial_result');
  const parsed = noveltyCheckSchema.parse(check);
  const card = noveltyCard(parsed, { time: null, report: null });
  // N2b: the target's own source is never a record of earlier work, so the headline is not found; it is the only
  // source here, so no earlier work was read.
  assert.equal(card.title, 'No earlier record found');
  assert.equal(card.tone, 'warning');
  assert.ok(!JSON.stringify(card).includes('HTML v1'));
  const markdown = noveltyMarkdown([parsed]);
  assert.match(markdown, /Target paper \(HTML v1\).*target source/u);
  assert.match(markdown, /Target source citations are shown separately from earlier work/u);
  const completed = { ...parsed, verdict: 'no_prior_found' as const };
  const indexedAttempt = { ...attempt, verified: [] };
  assert.deepEqual(noveltyNext(completed, 'ch', verificationHintSelector(attempt, [indexedAttempt]), null), {
    label: 'Check the proof in Lean',
    command: 'ch verify CH-133',
  });
  const prefix = verificationHintSelector(attempt, [indexedAttempt, { ...makeAttempt(2, 133), verified: [] }]);
  assert.deepEqual(noveltyNext(completed, 'ch', prefix, null), {
    label: 'Check the proof in Lean',
    command: 'ch verify 9ef0e008',
  });
  // N2b: a verdict label never decides the next step; nothing found leads to verification.
  const inconclusive = { ...parsed, verdict: 'inconclusive' as const };
  assert.deepEqual(noveltyNext(inconclusive, 'ch', verificationHintSelector(attempt, [indexedAttempt]), null), {
    label: 'Check the proof in Lean',
    command: 'ch verify CH-133',
  });

  const followUp = {
    ...original,
    title: 'The follow-up',
    url: 'https://arxiv.org/abs/2611.12345',
    evidenceKind: 'proof',
    relation: 'same_result',
  };
  second.delivery = await deliver('other-provider', {
    ...report,
    verdict: 'prior_found',
    sources: [original, followUp],
    findings: [{ ...report.findings[0], sourceIndices: [0, 1] }],
  });
  check.verdict = combinedNoveltyVerdict(check.providers.map(({ delivery }) => delivery));
  const followed = noveltyCard(noveltyCheckSchema.parse(check), { time: null, report: null });
  {
    // #156 N2b-1: a citation URL at the contract's 2,048 characters is printed whole, on both paths.
    const base = 'https://arxiv.org/abs/2611.12345?long=';
    const longUrl = base + 'q'.repeat(2048 - base.length);
    const delivery = second.delivery;
    second.delivery = await deliver('other-provider', {
      ...report,
      verdict: 'prior_found',
      // The longest citation the contract allows: 30 authors of 200 characters and a 500-character title.
      sources: [
        original,
        {
          ...followUp,
          url: longUrl,
          title: 'T'.repeat(500),
          authors: Array.from({ length: 30 }, (_, index) => String(index).padEnd(200, 'a')),
        },
      ],
      findings: [{ ...report.findings[0], sourceIndices: [0, 1] }],
    });
    const long = noveltyCheckSchema.parse(check);
    assert(noveltyReportLines(long).some((line) => line.includes(longUrl)));
    assert(renderCard(noveltyCard(long, { time: null, report: null }), null).some((line) => line.includes(longUrl)));
    second.delivery = delivery;
  }
  assert.equal(check.verdict, 'prior_found');
  assert.match(second.delivery.output?.summary ?? '', /The client excluded .*finding .*known → unclear/u);
  assert.ok(second.delivery.output?.summary.startsWith(report.summary + '\n\n'));
  assert.equal(second.delivery.output?.findings?.[0]?.status, 'unclear');
  assert.deepEqual(second.delivery.output?.findings?.[0]?.sourceIndices, [0, 1]);
  // N2b: the follow-up is an earlier record; the target's own source never is.
  assert.equal(followed.title, 'Earlier work found');
  assert.match(String(followed.rows[0]), /^- .*The follow-up\. https:\/\/arxiv\.org\/abs\/2611\.12345$/);
  const contextualCitation = await deliver('other-provider', {
    ...report,
    verdict: 'prior_found',
    sources: [{ ...original, evidenceKind: 'context' }, followUp],
    findings: [{ ...report.findings[0], sourceIndices: [0, 1] }],
  });
  assert.equal(contextualCitation.output?.findings?.[0]?.status, 'known');
  const priorPartial = await deliver('other-provider', {
    ...report,
    verdict: 'prior_found',
    sources: [
      { ...original, evidenceKind: 'proof', relation: 'same_result' },
      { ...followUp, evidenceKind: 'partial_result', relation: 'weaker' },
    ],
  });
  // N2b (go-v2.29): with the target's own source as context, a verdict its remaining evidence no longer supports is
  // lowered by the client (its source adjustment), so the server publishes what the client shows.
  assert.equal(priorPartial.output?.verdict, 'prior_partial');
  assert.match(priorPartial.output?.summary ?? '', /verdict prior_found → prior_partial/u);
  assert.ok(priorPartial.output?.summary.startsWith(report.summary + '\n\n'));
  const summaryStart = 'Client assessment: My description.\n';
  const longSummary = summaryStart + 's'.repeat(6000 - summaryStart.length);
  assert.equal(longSummary.length, 6000);
  const retained: LocalNoveltyNote[] = [];
  const longReport = await deliver('other-provider', { ...report, summary: longSummary }, (note) => {
    retained.push(note);
  });
  assert.equal(retained[0]?.kind, 'source_adjustment');
  assert.match(retained[0]?.note ?? '', /verdict prior_partial → inconclusive/u);
  assert.equal(longReport.output?.summary, longSummary);
  const publishedSummary = noveltyMarkdown([{ ...check, providers: [{ ...first, delivery: longReport }] }]);
  assert.ok(publishedSummary.includes(longSummary));
  const onlyFollowUpWasReadable = await deliver('other-provider', {
    ...report,
    verdict: 'prior_found',
    sources: [{ ...original, access: 'blocked' }, followUp],
    findings: [{ ...report.findings[0], sourceIndices: [0, 1] }],
  });
  assert.equal(onlyFollowUpWasReadable.output?.findings?.[0]?.status, 'known');

  const originalUrl = attempt.problem.sources[0]!.url;
  const refutation = {
    ...attempt.problem,
    refutation: {
      sourceVersion: 'arXiv:2604.27971v1',
      locator: 'Claim 12',
      sourceUrl: originalUrl,
      bylineUrls: [originalUrl],
    },
  };
  const erratum = { ...followUp, title: 'Erratum to the pinned claim', url: 'https://arxiv.org/pdf/2604.27971v3' };
  const disproofReport = { ...report, verdict: 'prior_found', sources: [erratum] };
  const disproof = await noveltyDelivery(
    'other-provider',
    'subscription',
    null,
    { state: 'returned', failure: null, research: { output: disproofReport } } as unknown as LaunchExecutionOutcome,
    null,
    [],
    null,
    [findingId],
    noveltyDeliverySourceKeys(refutation)
  );
  const pinnedEditionUrl = 'https://arxiv.org/html/2604.27971v1';
  const pinnedEditionReport = {
    ...disproofReport,
    sources: [{ ...erratum, url: pinnedEditionUrl }],
  };
  const pinnedEdition = await noveltyDelivery(
    'other-provider',
    'subscription',
    null,
    {
      state: 'returned',
      failure: null,
      research: { output: pinnedEditionReport },
    } as unknown as LaunchExecutionOutcome,
    null,
    [],
    null,
    [findingId],
    noveltyDeliverySourceKeys(refutation)
  );
  assert.equal(pinnedEdition.output?.verdict, 'inconclusive');
  const standingRecord = recordCandidate().standingRecord;
  standingRecord.baseline.source.url = 'https://arxiv.org/abs/2604.27971';
  standingRecord.baseline.source.sourceId = 'arXiv:2604.27971v1';
  standingRecord.baseline.sourceVersion = 'arXiv:2604.27971v1';
  const recordKeys = noveltyDeliverySourceKeys({ ...attempt.problem, standingRecord });
  assert.ok(isOriginalNoveltySource(pinnedEditionUrl, recordKeys));
  assert.ok(isOriginalNoveltySource('https://doi.org/10.48550/arXiv.2604.27971v1', recordKeys));
  assert.ok(!isOriginalNoveltySource(erratum.url, recordKeys));
  assert.ok(!isOriginalNoveltySource('https://arxiv.org/abs/2604.27971', recordKeys));
  assert.ok(isOriginalNoveltySource('https://arxiv.org/pdf/2604.27971v1', recordKeys));
  const mirroredRecord = structuredClone(standingRecord);
  mirroredRecord.baseline.source.url = 'https://example.org/record.pdf';
  mirroredRecord.baseline.source.sourceId = 'https://arxiv.org/pdf/2604.27971v1.pdf#page=2';
  mirroredRecord.baseline.sourceVersion = 'First edition';
  const mirroredKeys = noveltyDeliverySourceKeys({ ...attempt.problem, standingRecord: mirroredRecord });
  assert.ok(isOriginalNoveltySource(pinnedEditionUrl, mirroredKeys));
  assert.ok(!isOriginalNoveltySource(erratum.url, mirroredKeys));
  const otherOriginal = { ...attempt.problem.sources[0]!, url: 'https://arxiv.org/abs/2501.01234' };
  const exactCopy = 'https://example.org/pinned-copy.html';
  const copyKeys = noveltyDeliverySourceKeys({
    ...refutation,
    sources: [...refutation.sources, otherOriginal],
    refutation: { ...refutation.refutation, bylineUrls: [exactCopy, ...refutation.refutation.bylineUrls] },
  });
  assert.ok(!isOriginalNoveltySource(exactCopy, copyKeys));
  assert.ok(!isOriginalNoveltySource('https://arxiv.org/pdf/2501.01234v2', copyKeys));
  const recordWithContext = noveltyDeliverySourceKeys({
    ...attempt.problem,
    standingRecord,
    sources: [...attempt.problem.sources, otherOriginal],
  });
  assert.ok(isOriginalNoveltySource('https://arxiv.org/pdf/2501.01234', recordWithContext));
  assert.ok(!isOriginalNoveltySource('https://arxiv.org/pdf/2501.01234v2', recordWithContext));
  for (const description of ['v. 1', 'arXiv:2604.27971 (v1)', 'arXiv:2604.27971v1 (April 2026)']) {
    const explicitPin = structuredClone(mirroredRecord);
    explicitPin.baseline.source.url = 'https://arxiv.org/pdf/2604.27971';
    explicitPin.baseline.source.sourceId = 'https://';
    explicitPin.baseline.sourceVersion = description;
    const explicitKeys = noveltyDeliverySourceKeys({ ...attempt.problem, standingRecord: explicitPin });
    assert.ok(isOriginalNoveltySource(pinnedEditionUrl, explicitKeys), description);
    assert.ok(!isOriginalNoveltySource(erratum.url, explicitKeys), description);
  }
  const viewer = structuredClone(mirroredRecord);
  viewer.baseline.source.url += '?viewer=v2';
  const viewerKeys = noveltyDeliverySourceKeys({ ...attempt.problem, standingRecord: viewer });
  assert.ok(isOriginalNoveltySource(pinnedEditionUrl, viewerKeys));
  assert.ok(!isOriginalNoveltySource(erratum.url, viewerKeys));

  const question = 'https://mathoverflow.net/questions/12345/a-question';
  const questionKeys = noveltyDeliverySourceKeys({
    ...attempt.problem,
    sources: [{ ...original, role: 'original', locator: null, url: question }],
  });
  assert.ok(isOriginalNoveltySource(question, questionKeys));
  assert.ok(!isOriginalNoveltySource('https://mathoverflow.net/q/12345', questionKeys));
  for (const answerUrl of [
    question + '#67890',
    question + '/67890#67890',
    'https://mathoverflow.net/a/67890',
    question + '#comment98765_12345',
  ]) {
    assert.ok(!isOriginalNoveltySource(answerUrl, questionKeys), answerUrl);
    const answer = await noveltyDelivery(
      'other-provider',
      'subscription',
      null,
      {
        state: 'returned',
        failure: null,
        research: {
          output: {
            ...disproofReport,
            sources: [{ ...erratum, url: answerUrl }],
          },
        },
      } as unknown as LaunchExecutionOutcome,
      null,
      [],
      null,
      [findingId],
      questionKeys
    );
    assert.equal(answer.output?.verdict, 'prior_found');
  }

  const revisedRecord = await noveltyDelivery(
    'other-provider',
    'subscription',
    null,
    { state: 'returned', failure: null, research: { output: disproofReport } } as unknown as LaunchExecutionOutcome,
    null,
    [],
    null,
    [findingId],
    recordKeys
  );
  assert.equal(revisedRecord.output?.verdict, 'prior_found');
  assert.equal(disproof.output?.verdict, 'prior_found');
  const refutationCard = noveltyCard(
    { ...check, input: { ...check.input, problem: refutation }, providers: [{ ...second, delivery: disproof }] },
    { time: null, report: null }
  );
  const editionGap = {
    ...check,
    input: { ...check.input, problem: refutation },
    providers: [
      {
        ...second,
        delivery: {
          ...disproof,
          output: {
            ...disproof.output!,
            sources: [{ ...disproof.output!.sources[0]!, access: 'full_text' as const }],
            coverage: [
              {
                url: pinnedEditionUrl,
                kind: 'unavailable' as const,
                material: false,
                detail: 'Pinned edition inaccessible.',
              },
            ],
          },
        },
      },
    ],
  };
  assert.deepEqual(noveltyGapCounts(editionGap), ['1 source unreachable']);
  // N2b: one answer for every work type, in the owner's words; the erratum is the record.
  assert.equal(refutationCard.title, 'Earlier work found');
  assert.match(String(refutationCard.rows[0]), /^- .*Erratum/u);
});

test('novelty reports show differing finding assessments with each provider’s own source indices', () => {
  const attempt = makeAttempt(1, 96);
  const check = makeCheck(attempt, 22, '2026-12-01T12:00:00.000Z');
  const a = fixtureId(21),
    b = fixtureId(23);
  check.input.claim.findings = [
    { findingId: a, statement: 'First lemma' },
    { findingId: b, statement: 'Second lemma' },
  ];
  const report = check.providers[0]!.delivery.output!;
  report.sources = [
    {
      title: 'Prior lemma',
      url: 'https://example.org/prior',
      authors: null,
      year: null,
      access: 'full_text',
      evidenceKind: 'proof',
      evidence: 'Proves the first lemma.',
      relation: 'weaker',
    },
  ];
  report.findings = [
    { findingId: a, status: 'known', note: 'Prior lemma.', sourceIndices: [0] },
    { findingId: b, status: 'unclear', note: 'More work needed.', sourceIndices: [] },
  ];
  const source = report.sources[0]!;
  const md = noveltyMarkdown([check]);
  assert.ok(
    md.includes('First lemma') &&
      md.includes('Second lemma') &&
      md.includes('[' + source.title + '](' + source.url + ')')
  );
  assert.match(md, /1 known, 1 unclear/);
});

test('the short CH-40 novelty report keeps exact leads and primary-source limits ahead of generic hits', () => {
  const check = makeCheck(makeAttempt(1, 40), 20, fixtureTime);
  check.verdict = 'no_prior_found';
  const original = {
    url: 'https://example.org/original',
    title: 'Original paper',
    locator: 'Question 1',
    role: 'original' as const,
  };
  check.input.problem.sources = [original];
  check.input.lookups.push({
    service: 'Semantic Scholar',
    query: 'prior proof',
    hits: 0,
    results: [],
    limitation: 'Rate limited by the service.',
  });
  const output = check.providers[0]!.delivery.output!;
  output.verdict = 'no_prior_found';
  output.summary = 'Long raw provider narrative.';
  output.sources = [
    {
      url: original.url,
      title: original.title,
      authors: null,
      year: null,
      access: 'snippet',
      evidenceKind: 'context',
      evidence: 'The question was posed as open.',
      relation: 'related',
    },
  ];
  output.coverage = [
    {
      kind: 'unavailable',
      detail: 'The proceedings booklet exceeded the lookup size limit.',
      url: null,
      material: false,
    },
    {
      kind: 'incomplete_search',
      detail: 'Semantic Scholar was rate-limited, and OpenAlex found no citing works.',
      url: null,
      material: false,
    },
  ];
  const lead = check.input.lean[0]!;
  check.input.lean = [{ ...lead, declaration: 'unrelatedLean', matchesTarget: 'related' }, lead];
  const second = structuredClone(check.providers[0]!);
  second.profile.model.provider = second.delivery.provider = 'other-provider';
  check.providers.push(second);
  const lines = noveltyDetailLines(noveltyCheckSchema.parse(check));
  // N2b: the headline is the contract's; the client's reading of the evidence is the report's detail.
  assert.equal(noveltyReportLines(noveltyCheckSchema.parse(check))[0], unreadHeadline);
  assert.match(lines.join(' '), /Original paper.*snippet.*question was posed as open/);
  assert.match(lines.join(' '), /Lean statement candidate.*syntheticLimit.*Match unverified/);
  assert.match(
    lines.at(-1)!,
    /original source.*snippets or abstracts.*proceedings booklet.*size limit.*Semantic Scholar.*rate-limited/
  );
  assert.doesNotMatch(lines.join(' '), /unrelatedLean|raw provider narrative|OpenAlex searches were rate-limited/);
  assert.equal(output.summary, 'Long raw provider narrative.');
});

test('short novelty findings follow the evidence for the verdict and distinguish archive inspection from transfer', () => {
  const check = makeCheck(makeAttempt(1, 40), 20, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  const citation = {
    url: 'https://example.org/original',
    title: 'Original question',
    authors: null,
    year: null,
    access: 'full_text' as const,
    evidenceKind: 'context' as const,
    relation: 'related' as const,
    evidence: 'The original question was open.',
  };
  check.input.problem.sources = [{ url: citation.url, title: citation.title, locator: null, role: 'original' }];
  check.verdict = output.verdict = 'prior_partial';
  output.sources = [
    citation,
    {
      ...citation,
      url: 'https://example.org/related',
      title: 'Related proof',
      evidenceKind: 'proof',
      evidence: 'Proves a special case.',
    },
  ];
  output.lean = [];
  output.coverage = [];
  assert.match(noveltyDetailLines(check)[0]!, /Related proof.*Proves a special case/);
  output.sources = [citation];
  output.lean = [
    { ...check.input.lean[0]!, kind: 'partial_proof', matchesTarget: 'weaker', declaration: 'weakerLemma' },
  ];
  assert.match(
    noveltyDetailLines(check)[0]!,
    /partial proof candidate for a claim weaker than the original target.*weakerLemma/
  );
  const exact = { ...check.input.lean[0]!, declaration: 'exactCandidate', kind: 'proof' as const };
  check.input.lean = [exact];
  const lines = noveltyDetailLines(noveltyCheckSchema.parse(check));
  assert.match(lines[0]!, /proof candidate for the original target.*exactCandidate/);
  assert.match(lines[1]!, /partial proof candidate for a claim weaker than the original target.*weakerLemma/);
  check.verdict = output.verdict = 'inconclusive';
  output.coverage = [
    { url: null, kind: 'incomplete_search', material: true, detail: 'One exact-target search is unfinished.' },
  ];
  const incomplete = noveltyDetailLines(noveltyCheckSchema.parse(check));
  assert.equal(noveltyReportLines(noveltyCheckSchema.parse(check))[0], unreadHeadline);
  assert.match(incomplete.join(' '), /exactCandidate.*weakerLemma.*exact-target search is unfinished/);
  const related = { ...exact, declaration: 'relatedClaim', matchesTarget: 'related' as const };
  output.lean.push(related);
  check.input.lean = [{ ...exact, kind: 'statement' }];
  const withRelated = noveltyDetailLines(noveltyCheckSchema.parse(check)).join(' ');
  assert.match(withRelated, /proof candidate for a claim related to the original target.*relatedClaim/);
  output.sources.push({
    ...citation,
    url: 'https://example.org/weaker',
    evidenceKind: 'proof',
    title: 'A weaker result',
    relation: 'weaker',
  });
  assert.match(noveltyDetailLines(noveltyCheckSchema.parse(check))[0]!, /A weaker result/);
  output.coverage = [];
  check.verdict = 'inconclusive';
  output.verdict = 'no_prior_found';
  output.lean = [];
  output.sources = [{ ...citation, access: 'blocked' }];
  check.input.lookups[0]!.service = 'Mathlib';
  check.input.lookups[0]!.limitation = '3 Lean files exceeded the per-file size limit.';
  const limits = noveltyDetailLines(check).at(-1)!;
  assert.match(
    limits,
    /Searched by .+ only\..*synthetic-provider reported limited access to original material.*inspection of a downloaded Lean archive/
  );
  assert.doesNotMatch(limits, /source download reached/);
});

test('direct lookup timeouts are visible and provider wording cannot invent a Lean inspection or transfer limit', () => {
  const check = makeCheck(makeAttempt(1, 40), 20, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  output.verdict = check.verdict = 'inconclusive';
  output.coverage = [
    {
      url: null,
      kind: 'incomplete_search',
      material: false,
      detail: 'The paper PDF exceeded the per-file size limit.',
    },
  ];
  check.input.lookups[0]!.limitation = 'The direct lookup time limit elapsed.';
  const limits = () => noveltyDetailLines(noveltyCheckSchema.parse(check)).at(-1)!;
  assert.match(limits(), /direct searches timed out.*paper PDF exceeded the per-file size limit/);
  assert.doesNotMatch(limits(), /downloaded Lean archive|response exceeded its size limit/);
  output.coverage[0]!.detail = 'Daily download limit exhausted.';
  assert.match(limits(), /direct searches timed out.*Daily download limit exhausted/);
  assert.doesNotMatch(limits(), /size limit/);
});

test('the novelty report names a refused arXiv search', () => {
  const check = makeCheck(makeAttempt(1, 40), 20, fixtureTime);
  check.input.lookups[0]!.service = 'arXiv';
  check.input.lookups[0]!.limitation = 'arXiv refused access (HTTP 403). Remaining arXiv API requests were omitted.';
  assert.match(noveltyDetailLines(check).join(' '), /arXiv refused a direct search .*HTTP 403.*coverage is incomplete/);
});

test('historical HTTP references do not make a distinct HTTPS address target context', () => {
  const check = makeCheck(makeAttempt(1, 40), 20, fixtureTime);
  check.input.problem.sources = [
    { url: 'http://publisher.org/journal/target', title: 'Original paper', role: 'original', locator: null },
  ];
  check.input.lookups[0]!.limitation = 'The direct lookup time limit elapsed.';
  const output = check.providers[0]!.delivery.output!;
  output.verdict = check.verdict = 'inconclusive';
  output.sources = [
    {
      url: 'https://publisher.org/journal/target',
      title: 'Original paper',
      authors: null,
      year: null,
      relation: 'related',
      evidenceKind: 'context',
      access: 'abstract',
      evidence: 'The abstract poses the problem.',
    },
  ];
  output.coverage = [
    { kind: 'incomplete_search', url: null, material: true, detail: 'Some searches are unfinished.' },
    { kind: 'incomplete_search', url: null, material: true, detail: 'The catalogue check was inconclusive.' },
    {
      kind: 'paywall',
      url: 'https://publisher.org/prior',
      material: true,
      detail: 'A paywalled paper claims the exact result.',
    },
  ];
  const failed = structuredClone(check.providers[0]!);
  failed.delivery.provider = failed.profile.model.provider = 'other-provider';
  failed.delivery.output = null;
  failed.delivery.failure = 'Authentication expired';
  check.providers.push(failed);
  const lines = noveltyDetailLines(noveltyCheckSchema.parse(check));
  assert.match(lines[0]!, /Original paper/);
  assert.doesNotMatch(lines.join('\n'), /Target source|original source/u);
  for (const expected of [
    'A paywalled paper claims the exact result.',
    'full report for all 3 material search limits',
    'other-provider',
    'direct searches timed out',
  ])
    assert.ok(lines.at(-1)!.includes(expected), expected);
  output.coverage = ['a', 'b', 'c'].map((id) => ({
    kind: 'paywall',
    url: 'https://publisher.org/' + id,
    material: true,
    detail: 'Full text was behind a paywall.',
  }));
  const distinct = noveltyDetailLines(noveltyCheckSchema.parse(check)).at(-1)!;
  assert.match(distinct, /publisher.org\/a.*publisher.org\/b.*all 3 material search limits/);
  output.coverage = [];
  output.summary = 'The paper could not be confirmed as a proof of the target.';
  const unstructured = noveltyDetailLines(noveltyCheckSchema.parse(check)).at(-1)!;
  assert.ok(unstructured.includes(check.providers[0]!.delivery.provider + ' reported: ' + output.summary));
});

test('a different arXiv version supplies prior-work evidence without being a target-source access gap', () => {
  const check = makeCheck(makeAttempt(1, 40), 20, fixtureTime);
  const original = 'https://arxiv.org/abs/2511.02442';
  const pdf = 'https://arxiv.org/pdf/2511.02442v3';
  check.input.problem.sources = [{ url: original, title: 'Original paper', locator: null, role: 'original' }];
  const output = check.providers[0]!.delivery.output!;
  output.verdict = check.verdict = 'prior_found';
  output.lean = [];
  output.sources = [
    {
      url: original,
      title: 'Original paper',
      access: 'snippet',
      authors: null,
      year: null,
      evidenceKind: 'proof',
      relation: 'same_result',
      evidence: 'The excerpt reports a proof.',
    },
  ];
  output.coverage = [{ kind: 'paywall', url: pdf, material: false, detail: 'One copy was unavailable.' }];
  const second = structuredClone(check.providers[0]!);
  second.profile.model.provider = second.delivery.provider = 'other-provider';
  second.delivery.output!.sources = [
    { ...output.sources[0]!, url: pdf, access: 'full_text', evidence: 'The full text proves the result.' },
  ];
  second.profile = profileFixture('novelty', 'api_key');
  second.profile.model.provider = second.delivery.provider;
  second.delivery.output!.coverage = [];
  check.providers.push(second);
  const lines = noveltyDetailLines(noveltyCheckSchema.parse(check));
  assert.match(lines[0]!, /full text proves the result/);
  assert.match(lines.at(-1)!, /snippets or abstracts/);
  assert.doesNotMatch(lines.at(-1)!, /reported limited access to original material/);
  const saved = second.delivery.output!;
  second.delivery.output = null;
  second.delivery.failure = 'expired authentication';
  assert.match(
    noveltyDetailLines(noveltyCheckSchema.parse(check)).at(-1)!,
    /other-provider returned no usable report \(expired authentication\)/
  );
  second.delivery.output = saved;
  second.delivery.failure = null;
  for (const lane of check.providers) {
    lane.delivery.output!.verdict = 'inconclusive';
    lane.delivery.output!.sources = [];
    lane.delivery.output!.coverage = [
      { kind: 'snippet_only', url: original, material: true, detail: 'The full paper still needs review.' },
    ];
  }
  check.verdict = 'inconclusive';
  assert.match(
    noveltyDetailLines(noveltyCheckSchema.parse(check)).at(-1)!,
    /original source.*snippets or abstracts.*full paper still needs review/
  );
});

async function fixture(t: TestContext, match: 'exact' | 'weaker' = 'exact', leanDiscipline?: 'lean' | 'other') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const file = noveltyIndexFile(env);
  const signal = new AbortController().signal;
  const first = makeAttempt(1, 40),
    second = makeAttempt(2, 5);
  first.solves[0]!.targetMatch = match;
  // go-v2.56: the service's hint on the first attempt, when a test gives one.
  if (leanDiscipline) Object.assign(first, { leanDiscipline });
  const newer = makeCheck(first, 20, '2026-01-03T00:00:00.000Z');
  const older = makeCheck(first, 21, '2026-01-02T00:00:00.000Z');
  const content = new Map<string, Buffer>();
  const ref = (value: unknown) => {
    const id = randomUUID();
    const bytes = Buffer.from(JSON.stringify(value));
    content.set(id, bytes);
    return { id, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const attempts = new Map([first, second].map((row) => [row.attemptId, ref(row)]));
  const readings = new Map([newer, older].map((row) => [row.id, ref(row)]));
  const verificationPages = new Map<string, VerificationCheck[]>();
  const verificationReadings = new Map<string, ReturnType<typeof ref>>();
  const state = {
    brokenContent: false,
    stalledPage: false,
    emptyAttempts: false,
    singleAttempt: false,
    verificationLists: 0,
    // #179: how many novelty checks were read, and a summary the service now gives the newer check.
    noveltyCheckReads: 0,
    newerVerdict: null as string | null,
    // #156: each target's catalog number now (by target id), and how many times one was read.
    numbers: new Map<string, number>(),
    targetReads: 0,
    // The service cannot be reached.
    catalogDown: false,
  };
  const json = (value: object) => ({
    body: Buffer.from(JSON.stringify({ protocol: 'go-v2', ...value })),
    status: 200,
    mediaType: 'application/json',
    requestIdHeader: null,
  });
  const stub: HttpClient = {
    async request(url, _, requestSignal) {
      requestSignal.throwIfAborted();
      const p = url.pathname.split('/');
      const after = url.searchParams.get('after');
      if (p[2] === 'artifacts') {
        const bytes = content.get(p[3]!)!;
        const body = Buffer.from(
          bytes.subarray(
            Number(url.searchParams.get('offset')),
            Number(url.searchParams.get('offset')) + Number(url.searchParams.get('bytes'))
          )
        );
        if (state.brokenContent) body[0] = 0;
        return { ...json({}), body, mediaType: 'application/octet-stream' };
      }
      if (p[2] === 'verify') {
        if (p[3] === 'checks') return json({ check: verificationReadings.get(p[4]!) });
        state.verificationLists++;
        const records = verificationPages.get(p[4]!) ?? [];
        const row = records[after ? records.findIndex(({ id }) => id === after) + 1 : 0];
        if (!row) return json({ checks: [], next: null });
        const { id, checkedAt, status, resultRevisionId } = row;
        return json({
          checks: [{ id, checkedAt, status, resultRevisionId }],
          next: row === records.at(-1) ? null : id,
        });
      }
      if (p[2] === 'catalog') {
        state.targetReads++;
        if (state.catalogDown) throw new TransportError('refused');
        const targetNo = state.numbers.get(p[4]!);
        if (targetNo === undefined)
          return {
            ...json({
              requestId: fixtureId(97),
              error: { code: 'NOT_FOUND', message: 'Fixture', currentRevision: null, retryAfterSeconds: null },
            }),
            status: 404,
            requestIdHeader: fixtureId(97),
          };
        const card = { ...catalogResolution().card, targetId: p[4]!, targetNo };
        return json({ target: ref(card), summary: ref(card) });
      }
      if (p[3] === 'checks') {
        state.noveltyCheckReads++;
        return json({ check: readings.get(p[4]!) });
      }
      if (p[5] === 'checks') {
        if (p[4] !== first.attemptId) return json({ checks: [], next: null });
        const { id, checkedAt, verdict } = after ? older : newer;
        return json({
          checks: [{ id, checkedAt, verdict: (!after && state.newerVerdict) || verdict }],
          next: after ? null : newer.id,
        });
      }
      if (p[4]) return json({ attempt: attempts.get(p[4]) });
      if (state.emptyAttempts) return json({ attempts: [], next: null });
      return json({
        attempts: [attempts.get(after ? second.attemptId : first.attemptId)],
        next: !state.singleAttempt && (!after || state.stalledPage) ? first.attemptId : null,
      });
    },
  };
  const service = new LaunchService(LOCAL_DEVELOPMENT, stub);
  const makeIndex = (
    participant = fixtureId(401),
    aliases: readonly string[] = [],
    pending = false,
    ready?: () => Promise<void>
  ) => new NoveltyIndex(env, participant, service, 'a'.repeat(43), undefined, aliases, pending, ready);
  const addVerification = (check: VerificationCheck) => {
    const records = verificationPages.get(check.attemptId) ?? [];
    verificationPages.set(check.attemptId, [...records, check]);
    verificationReadings.set(check.id, ref(check));
  };
  // The service's projection of an attempt (it names the target by its number now).
  const setAttempt = (row: NoveltyAttempt) => attempts.set(row.attemptId, ref(row));
  return { home, file, first, second, signal, makeIndex, older, newer, state, addVerification, setAttempt };
}

test('JSONL upsert keeps concurrent attempts and ordered full checks, with local paths and Lean leads', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  assert.equal(await index.read(), null);
  const resultDirectory = path.join(f.home, 'coldharvest-40-1234');
  await Promise.all([
    index.upsert(f.first.attemptId, resultDirectory, f.signal),
    f.makeIndex().upsert(f.second.attemptId, null, f.signal),
  ]);
  const first = await index.upsert(f.first.attemptId, null, f.signal);
  assert.equal(first.resultsPath, resultDirectory);
  assert.equal(first.version, 1);
  assert.deepEqual(first.verified, []);
  assert.deepEqual(
    first.noveltyCheck.map(({ headline, lean, ...check }) => check),
    [f.older, f.newer]
  );
  assert.deepEqual(first.noveltyCheck[0]!.lean, f.older.input.lean);
  // N2b: the index keeps the contract's headline as one line.
  assert.equal(
    first.noveltyCheck[0]!.headline,
    "Couldn't find any record of someone else doing this proof/solution on the internet."
  );
  const lines = (await fs.readFile(f.file, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(lines.map(({ attemptId }) => attemptId).sort(), [f.first.attemptId, f.second.attemptId]);
  assert.equal((await fs.stat(f.file)).mode & 0o077, 0);
  assert.equal(await fs.readlink(f.file), path.join('.coldharvest.locks', 'index.jsonl'));
  assert.deepEqual(await fs.readdir(f.home).then((names) => names.sort()), ['.coldharvest', '.coldharvest.locks']);
});

test('rebuild pages all attempts, recovers a missing or malformed file, and keeps journal and index paths', async (t) => {
  const f = await fixture(t);
  const directory = path.join(f.home, 'previous-results');
  const index = f.makeIndex();
  await fs.writeFile(f.file, 'not json\n', { mode: 0o600 });
  const initial = await index.rebuild(new Map([[f.first.attemptId, directory]]), f.signal);
  assert.deepEqual(
    initial.map(({ attemptId }) => attemptId),
    [f.first.attemptId, f.second.attemptId]
  );
  const again = await index.rebuild(new Map(), f.signal);
  assert.equal(again[0]!.resultsPath, directory);
  await fs.unlink(f.file);
  assert.equal(await index.read(), null);
  assert.equal((await index.readPublicationHandoff(f.first.attemptId, f.signal)).entry?.attemptId, f.first.attemptId);
  assert.equal(
    (await f.makeIndex(fixtureId(402)).readPublicationHandoff(f.first.attemptId, f.signal)).entry,
    undefined
  );
  await index.rebuild(new Map([[f.first.attemptId, directory]]), f.signal);
  assert.deepEqual(await index.read(), initial);
  assert.equal(await f.makeIndex(fixtureId(402)).read(), null);
});

test('#179: a rebuild reads again only the novelty checks the index lacks or the service now summarizes otherwise', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  const first = await index.rebuild(new Map(), f.signal);
  assert.equal(f.state.noveltyCheckReads, 2);
  // Every check is held as the service lists it: none is read again, and the rows are the same.
  assert.deepEqual(await index.rebuild(new Map(), f.signal), first);
  assert.equal(f.state.noveltyCheckReads, 2);
  // A held check the service now summarizes otherwise is read again; the stored copy is not trusted.
  f.state.newerVerdict = f.newer.verdict === 'prior_found' ? 'no_prior_found' : 'prior_found';
  await assert.rejects(
    index.rebuild(new Map(), f.signal),
    (error) => error instanceof LaunchServiceError && error.code === 'INVALID_RESPONSE'
  );
  assert.equal(f.state.noveltyCheckReads, 3);
  // A row an older client wrote without its checks reads them all.
  f.state.newerVerdict = null;
  const rows = (await fs.readFile(f.file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ ...JSON.parse(line), noveltyCheck: [] }));
  await fs.writeFile(f.file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  assert.deepEqual(await index.rebuild(new Map(), f.signal), first);
  assert.equal(f.state.noveltyCheckReads, 5);
});

test('#179: reading the index for verify announces only the reads that reach the service', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  let announced = 0;
  const reading = async <T,>(work: () => Promise<T>) => {
    announced++;
    return work();
  };
  // The first read backfills from the service.
  const first = await index.readForVerification(new Map(), f.signal, reading);
  assert.equal(announced, 1);
  // The next is the index alone.
  assert.deepEqual(await index.readForVerification(new Map(), f.signal, reading), first);
  assert.equal(announced, 1);
});

test('#179 W8g: refresh reads an attempt made on another machine into the index once, confirms its number, and keeps a damaged index for sync', async (t) => {
  const f = await fixture(t);
  await f.makeIndex().rebuild(new Map(), f.signal);
  // This machine's index lacks the second attempt, which was made on another one; the first's target is no longer
  // public, so it keeps a number another target may hold now.
  const rows = (await fs.readFile(f.file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const unlistedAt = '2026-12-10T00:00:00.000Z';
  await fs.writeFile(
    f.file,
    rows
      .filter((row) => row.attemptId !== f.second.attemptId)
      .map((row) => JSON.stringify({ ...row, unlistedAt, numberedAt: undefined }))
      .join('\n') + '\n',
    { mode: 0o600 }
  );
  const index = f.makeIndex();
  assert.deepEqual(
    (await index.readForVerification(new Map(), f.signal)).map(({ attemptId }) => attemptId),
    [f.first.attemptId]
  );
  // The service still names the second attempt's target CH-5, and the catalog says so.
  f.state.numbers.set(f.second.problem.targetId, 5);
  const reads = f.state.targetReads;
  const directory = path.join(f.home, 'first-results');
  const refreshed = await index.refresh(new Map([[f.first.attemptId, directory]]), f.signal);
  assert.deepEqual(
    refreshed.map(({ attemptId }) => attemptId),
    [f.first.attemptId, f.second.attemptId]
  );
  assert.equal(refreshed[0]!.resultsPath, directory);
  // The read does not list the first again as public: its attempts are named only by their IDs.
  assert.deepEqual([refreshed[0]!.unlistedAt, refreshed[0]!.numberedAt], [unlistedAt, undefined]);
  // The attempt it took in is numbered once the catalog confirms its number, as any row not read yet is.
  assert.equal(f.state.targetReads, reads + 1);
  assert.equal(refreshed[1]!.problem.target, 'CH-5');
  assert.ok(refreshed[1]!.numberedAt);
  assert.deepEqual(await index.read(), refreshed);
  // A command whose index read the service's list already reads it no more.
  const later = f.makeIndex();
  await fs.writeFile(f.file, '', { mode: 0o600 });
  await later.readForVerification(new Map(), f.signal);
  const lists = f.state.verificationLists;
  assert.equal((await later.refresh(new Map(), f.signal)).length, 2);
  assert.equal(f.state.verificationLists, lists);
  // An automatic read never replaces a damaged index: an explicit `sync` does.
  await fs.writeFile(f.file, 'not json\n', { mode: 0o600 });
  await assert.rejects(f.makeIndex().refresh(new Map(), f.signal), { reason: 'corrupt' });
  assert.equal(await fs.readFile(f.file, 'utf8'), 'not json\n');
  {
    // Its target reads are announced with the list (one step), never after it ends.
    await fs.writeFile(
      f.file,
      rows
        .filter((row) => row.attemptId !== f.second.attemptId)
        .map((row) => JSON.stringify({ ...row, unlistedAt, numberedAt: undefined }))
        .join('\n') + '\n',
      { mode: 0o600 }
    );
    const again = f.makeIndex();
    await again.readForVerification(new Map(), f.signal);
    let announced = 0;
    let inside = 0;
    const before = f.state.targetReads;
    const reading = async <T,>(work: () => Promise<T>) => {
      announced++;
      const start = f.state.targetReads;
      try {
        return await work();
      } finally {
        inside += f.state.targetReads - start;
      }
    };
    await again.refresh(new Map(), f.signal, reading);
    assert.equal(announced, 1);
    assert.equal(inside, 1, 'the new row target is read inside the announced step');
    assert.equal(f.state.targetReads, before + 1);
  }
});

test('#179 W8g: a number the service gives an indexed target anew is confirmed before a refresh trusts it', async (t) => {
  const f = await fixture(t);
  await f.makeIndex().rebuild(new Map(), f.signal);
  // The service names the first attempt's target CH-41 now; the second's number is the one this index confirmed.
  f.setAttempt({ ...f.first, problem: { ...f.first.problem, target: 'CH-41' } });
  f.state.numbers.set(f.first.problem.targetId, 41);
  const reads = f.state.targetReads;
  const refreshed = await f.makeIndex().refresh(new Map(), f.signal);
  assert.equal(f.state.targetReads, reads + 1);
  assert.deepEqual(
    refreshed.map((entry) => [entry.problem.target, !!entry.numberedAt]),
    [
      ['CH-41', true],
      ['CH-5', true],
    ]
  );
  // A target that is no longer public when its new number is read keeps the number, named only by the attempt's ID.
  f.setAttempt({ ...f.first, problem: { ...f.first.problem, target: 'CH-42' } });
  f.state.numbers.delete(f.first.problem.targetId);
  const [first] = await f.makeIndex().refresh(new Map(), f.signal);
  assert.deepEqual([first!.problem.target, first!.numberedAt, !!first!.unlistedAt], ['CH-42', undefined, true]);
});

test('#156: rows kept from before a renumbering follow the service’s number once, and a former number names the new one', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  await index.upsert(f.first.attemptId, null, f.signal);
  await index.upsert(f.second.attemptId, null, f.signal);
  // Rows written before the renumbering: the numbers their targets had then, never read again.
  const lines = (await fs.readFile(f.file, 'utf8')).trimEnd().split('\n');
  await fs.writeFile(
    f.file,
    lines.map((line) => JSON.stringify({ ...JSON.parse(line), numberedAt: undefined })).join('\n') + '\n',
    { mode: 0o600 }
  );
  // CH-40 is now CH-220193; CH-5's target is no longer public, so it keeps its number.
  f.state.numbers.set(f.first.problem.targetId, 220193);
  // A service that cannot be reached ends the reads and marks nothing, so they are tried again next time.
  f.state.catalogDown = true;
  await index.numberTargets(f.signal);
  assert.equal(f.state.targetReads, 1);
  assert.deepEqual(
    (await index.read())!.map((entry) => [entry.problem.target, entry.numberedAt, entry.unlistedAt]),
    [
      ['CH-40', undefined, undefined],
      ['CH-5', undefined, undefined],
    ]
  );
  f.state.catalogDown = false;
  const entries = (await index.readNumbered(f.signal))!;
  assert.equal(f.state.targetReads, 3);
  const first = entries.find(({ attemptId }) => attemptId === f.first.attemptId)!;
  const second = entries.find(({ attemptId }) => attemptId === f.second.attemptId)!;
  assert.equal(first.problem.target, 'CH-220193');
  assert.deepEqual(first.formerTargets, ['CH-40']);
  assert.ok(first.numberedAt && !first.unlistedAt);
  assert.equal(second.problem.target, 'CH-5');
  assert.equal(second.formerTargets, undefined);
  assert.ok(second.unlistedAt && !second.numberedAt);
  // Each target is read once, the unlisted one included.
  await index.readNumbered(f.signal);
  await index.readForVerification(new Map(), f.signal);
  assert.equal(f.state.targetReads, 3);
  assert.deepEqual(attemptsForTarget(entries, 'CH-220193'), { entries: [first], renumbered: null, uncertain: false });
  // A former number selects nothing; it says the number the target has now.
  assert.deepEqual(attemptsForTarget(entries, 'CH-40'), { entries: [], renumbered: 'CH-220193', uncertain: false });
  assert.equal(
    targetSelectorLine('CH-40', attemptsForTarget(entries, 'CH-40'), 'ch verify'),
    'CH-40 is now CH-220193. Run ch verify CH-220193'
  );
  // An unlisted target's number may be another's now: its attempts are named only by their IDs.
  assert.deepEqual(attemptsForTarget(entries, 'CH-5'), { entries: [], renumbered: null, uncertain: false });
  assert.equal(targetSelectorLine('CH-5', attemptsForTarget(entries, 'CH-5'), 'ch verify'), null);
  // A row not read yet is trusted alone, but not against a row that was read and gives its number to another target.
  const unread = { ...second, problem: { ...second.problem, target: 'CH-220193' }, unlistedAt: undefined };
  assert.deepEqual(attemptsForTarget([unread], 'CH-220193').entries, [unread]);
  assert.deepEqual(attemptsForTarget([first, unread], 'CH-220193'), { entries: [], renumbered: null, uncertain: true });
  // Nor are two rows read at different times that now give one number to two targets.
  const collided = { ...unread, numberedAt: first.numberedAt };
  assert.deepEqual(attemptsForTarget([first, collided], 'CH-220193'), {
    entries: [],
    renumbered: null,
    uncertain: true,
  });
  // A hint names CH-N only when that number selects the attempt alone; an unlisted row is named by its ID.
  assert.equal(verificationHintSelector(first, entries), 'CH-220193');
  assert.notEqual(verificationHintSelector(second, entries), 'CH-5');
  assert.equal(publicationDraftHintSelector(second, entries), second.attemptId);
  assert.notEqual(verificationHintSelector(first, [first, collided]), 'CH-220193');
  assert.match(
    targetSelectorLine('CH-220193', attemptsForTarget([first, unread], 'CH-220193'), 'ch verify')!,
    /^CH-220193 may now be another problem’s number/
  );
  // A sync reads the service's projection, which names the new number; the former one is kept.
  f.setAttempt({ ...f.first, problem: { ...f.first.problem, target: 'CH-220193' } });
  const synced = (await index.rebuild(new Map(), f.signal)).find(({ attemptId }) => attemptId === f.first.attemptId)!;
  assert.equal(synced.problem.target, 'CH-220193');
  assert.deepEqual(synced.formerTargets, ['CH-40']);
  // A row the service renumbers on a later write takes its siblings on the same target with it.
  f.setAttempt({ ...f.first, problem: { ...f.first.problem, target: 'CH-220300' } });
  const sibling = { ...synced, attemptId: fixtureId(3), noveltyCheck: [], verified: [] };
  const all = (await fs.readFile(f.file, 'utf8')).trimEnd().split('\n');
  await fs.writeFile(f.file, [...all, JSON.stringify(sibling)].join('\n') + '\n', { mode: 0o600 });
  await index.upsert(f.first.attemptId, null, f.signal);
  const after = (await index.read())!.filter(({ problem }) => problem.targetId === f.first.problem.targetId);
  assert.deepEqual(
    after.map(({ problem, formerTargets }) => [problem.target, formerTargets]),
    [
      ['CH-220300', ['CH-40', 'CH-220193']],
      ['CH-220300', ['CH-40', 'CH-220193']],
    ]
  );
});

test('another participant backfills through an empty shared index', async (t) => {
  const f = await fixture(t);
  const firstAccount = f.makeIndex();
  const secondAccount = f.makeIndex(fixtureId(402));
  f.state.emptyAttempts = true;
  assert.deepEqual(await firstAccount.rebuild(new Map(), f.signal), []);
  assert.equal(await fs.readFile(f.file, 'utf8'), '');
  f.state.emptyAttempts = false;
  assert.equal(await secondAccount.read(), null);
  const refreshed = (await secondAccount.read()) ?? (await secondAccount.rebuild(new Map(), f.signal));
  assert(refreshed.some(({ eligibleResultId }) => eligibleResultId !== null));
  assert.equal(await firstAccount.read(), null);
});

test('a confirmed guest alias cannot make a partial recipient index selectable before authoritative backfill', async (t) => {
  const f = await fixture(t);
  const guest = fixtureId(401),
    recipient = fixtureId(402);
  f.state.singleAttempt = true;
  const retainedPath = path.join(f.home, 'guest-results');
  await f.makeIndex(guest).rebuild(new Map([[f.first.attemptId, retainedPath]]), f.signal);
  const original = await fs.readFile(f.file);
  f.state.singleAttempt = false;
  let ready = 0;
  const index = f.makeIndex(recipient, [guest], true, async () => {
    ready++;
  });
  assert.equal(await index.read(), null);
  // A previous local copy may still contain guest rows even after another
  // index was rebuilt; never treat the rebound rows as a complete selection.
  assert.equal(await f.makeIndex(recipient, [guest], false).read(), null);
  const damaged = Buffer.concat([original, Buffer.from('malformed other participant row\n')]);
  await fs.writeFile(f.file, damaged);
  await assert.rejects(index.rebindClaimed(new Map(), f.signal), { reason: 'corrupt' });
  assert.equal(ready, 0);
  assert.equal(await index.read(), null);
  assert.deepEqual(await fs.readFile(f.file), damaged);
  await fs.writeFile(f.file, original);
  f.state.brokenContent = true;
  await assert.rejects(index.rebindClaimed(new Map(), f.signal), { code: 'INVALID_RESPONSE' });
  assert.equal(await index.read(), null);
  assert.equal(ready, 0);
  assert.deepEqual(await fs.readFile(f.file), original);
  f.state.brokenContent = false;
  const rebuilt = await index.readForVerification(new Map(), f.signal);
  assert.equal(ready, 1);
  assert.deepEqual(
    rebuilt.map((row) => row.attemptId),
    [f.first.attemptId, f.second.attemptId]
  );
  assert.equal(rebuilt[0]!.resultsPath, retainedPath);
  assert(rebuilt.every((row) => row.participantId === recipient));
  assert.deepEqual(await index.read(), rebuilt);
  assert.equal(await f.makeIndex(guest).read(), null);

  // An older copy restored after the claim finished still holds the guest's own rows. A publication recovery
  // keeps its private receipt but does not write rebound rows: the pending backfill stays visible.
  await fs.writeFile(f.file, original);
  const restored = f.makeIndex(recipient, [guest], false);
  await restored.recordPublication(
    f.first.attemptId,
    {
      repo: 'https://github.com/fixture/claimed',
      githubRepositoryId: 415,
      commit: 'b'.repeat(40),
      createdAt: fixtureTime,
      visibilityAtCreation: 'private',
      verifyCheckId: fixtureId(203),
      noveltyCheckId: fixtureId(204),
      email: { to: [], subject: 'Private draft', body: 'Fixture body' },
      provider: 'openai',
      model: 'gpt-6-astra',
      spendUsd: 0.2,
    },
    f.signal,
    'recovery'
  );
  assert.deepEqual(await fs.readFile(f.file), original);
  assert.equal(await f.makeIndex(recipient, [guest], false).read(), null);

  // Long after the claim, a damaged shared index is still repaired by an explicit sync, while an automatic
  // backfill never discards it.
  await fs.writeFile(f.file, damaged);
  await assert.rejects(f.makeIndex(recipient, [guest], false).rebuild(new Map(), f.signal, undefined, false), {
    reason: 'corrupt',
  });
  const synced = await f.makeIndex(recipient, [guest], false).rebuild(new Map(), f.signal);
  assert.deepEqual(
    synced.map((row) => row.attemptId),
    [f.first.attemptId, f.second.attemptId]
  );
  assert(synced.every((row) => row.participantId === recipient));
});

test('rebuilding a corrupt or deleted run index restores private publication receipts', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  await index.rebuild(new Map(), f.signal);
  const receipt = {
    repo: 'https://github.com/fixture/private',
    githubRepositoryId: 414,
    commit: 'a'.repeat(40),
    createdAt: fixtureTime,
    visibilityAtCreation: 'private',
    verifyCheckId: fixtureId(201),
    noveltyCheckId: fixtureId(202),
    email: { to: [], subject: 'Private draft', body: 'Fixture body' },
    provider: 'openai',
    model: 'gpt-6-astra',
    spendUsd: 0.2,
  } as const;
  f.state.emptyAttempts = true;
  await index.recordPublication(f.first.attemptId, receipt, f.signal, 'recovery');
  assert.deepEqual((await index.readPublicationHandoff(f.first.attemptId, f.signal)).publication, receipt);
  const journals = path.join(f.home, 'private-journals');
  const orphan = path.join(journals, 'publication-git-orphan');
  await fs.mkdir(orphan, { recursive: true, mode: 0o700 });
  const { repo, commit, createdAt, githubRepositoryId, visibilityAtCreation } = receipt;
  const push = { repo, commit, createdAt, githubRepositoryId, visibilityAtCreation };
  const marker = path.join(orphan, 'publication-receipt.json');
  const writePush = (data: typeof push) => fs.writeFile(marker, JSON.stringify(data), { mode: 0o600 });
  await writePush(push);
  const probe = (account: NoveltyIndex) => journalPublicationHandoffs(journals, f.second.attemptId, f.signal, account);
  assert.deepEqual(await probe(index), { incomplete: false, receipts: [] });
  assert.deepEqual(await probe(f.makeIndex(fixtureId(402))), { incomplete: true, receipts: [] });
  await writePush({ ...push, commit: 'b'.repeat(40) });
  assert.equal((await probe(index)).incomplete, true);
  await writePush(push);
  const hidden = await index.rebuild(new Map(), f.signal);
  assert.equal(hidden[0]?.eligibleResultId, null);
  assert.deepEqual(hidden[0]?.published, [receipt]);
  f.state.emptyAttempts = false;
  const privateReceipts = path.join(f.home, '.coldharvest.locks', 'publication-receipts');
  const [name] = await fs.readdir(privateReceipts);
  const staged = path.join(privateReceipts, stagingPrefix(name!) + randomUUID() + '.tmp');
  await fs.link(path.join(privateReceipts, name!), staged);
  const newer = {
    ...receipt,
    repo: 'https://github.com/fixture/later',
    githubRepositoryId: 416,
    createdAt: new Date(Date.parse(receipt.createdAt) + 1000).toISOString(),
  };
  const rows = (await fs.readFile(f.file, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((row) => JSON.parse(row));
  rows.find((row) => row.attemptId === f.first.attemptId).published.push(newer);
  await fs.writeFile(f.file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  assert.deepEqual((await index.readPublicationHandoff(f.first.attemptId, f.signal)).publication, newer);
  await fs.appendFile(f.file, 'not json\n');
  await assert.rejects(
    index.readPublicationHandoff(f.first.attemptId, f.signal),
    /latest publication cannot be determined/
  );
  const offline = await index.readPublicationHandoff(f.first.attemptId, f.signal, [], receipt.githubRepositoryId);
  assert.equal(offline.entry, undefined);
  assert.deepEqual(offline.publication, receipt);
  assert.deepEqual(await probe(index), { incomplete: false, receipts: [] });
  const repaired = await index.rebuild(new Map(), f.signal);
  assert.deepEqual(repaired.find(({ attemptId }) => attemptId === f.first.attemptId)?.published, [receipt]);
  await assert.rejects(fs.stat(staged), { code: 'ENOENT' });
  await fs.unlink(await fs.realpath(f.file));
  await fs.unlink(f.file);
  const recoveredFirstOnSecond = { ...receipt, githubRepositoryId: 415 };
  await index.recordPublication(f.second.attemptId, recoveredFirstOnSecond, f.signal, 'recovery');
  const recovered = await index.rebuild(new Map(), f.signal);
  assert.deepEqual(recovered.find(({ attemptId }) => attemptId === f.first.attemptId)?.published, [receipt]);
  assert.deepEqual(recovered.find(({ attemptId }) => attemptId === f.second.attemptId)?.published, [
    recoveredFirstOnSecond,
  ]);
  await retainPublication(path.join(f.home, '.coldharvest.locks'), fixtureId(401), f.second.attemptId, receipt);
  assert.deepEqual(await probe(index), { incomplete: true, receipts: [] });
  assert.equal(await f.makeIndex(fixtureId(402)).read(), null);
});

test('publication prefix resolves receipt-only and recovery-journal identities without server lookups', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  await index.rebuild(new Map(), f.signal);
  const receipts = path.join(f.home, '.coldharvest.locks');
  const receiptOnly = 'aabbccdd-0000-4000-8000-000000000001';
  const collision = f.first.attemptId.slice(0, -12) + 'fedcba987654';
  const journalOnly = 'cdef1234-0000-4000-8000-000000000001';
  const publication = {
    repo: 'https://github.com/fixture/private',
    githubRepositoryId: 414,
    commit: 'a'.repeat(40),
    createdAt: fixtureTime,
    visibilityAtCreation: 'private',
    verifyCheckId: fixtureId(201),
    noveltyCheckId: fixtureId(202),
    email: { to: [], subject: 'Private draft', body: 'Fixture body' },
    provider: 'openai',
    model: 'gpt-6-astra',
    spendUsd: 0.2,
  } as const;
  await retainPublication(receipts, fixtureId(401), receiptOnly, publication);
  await retainPublication(receipts, fixtureId(401), collision, { ...publication, githubRepositoryId: 415 });
  const root = path.join(f.home, 'private-journals');
  const directory = path.join(root, 'publication-git-receipt');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const { commit, createdAt, githubRepositoryId, ...draft } = publication;
  const push = {
    repo: draft.repo,
    visibilityAtCreation: draft.visibilityAtCreation,
    commit,
    createdAt,
    githubRepositoryId: 416,
  };
  const write = (name: string, data: unknown) =>
    fs.writeFile(path.join(directory, name), JSON.stringify(data), { mode: 0o600 });
  await write('publication-history.json', { attemptId: journalOnly, publication: draft });
  await write('publication-receipt.json', push);
  await write('publication-created.json', push);
  await write('publication-intent.json', {
    repo: draft.repo,
    visibilityAtCreation: draft.visibilityAtCreation,
    commit,
  });
  const match = (prefix: string) => publicationDraftPrefixMatches(root, index, prefix, f.signal);
  assert.deepEqual(await match('aabbccdd'), [{ attemptId: receiptOnly }]);
  assert.deepEqual(await match('cdef1234'), [{ attemptId: journalOnly }]);
  const sharedPrefix = f.first.attemptId.replaceAll('-', '').slice(0, 20);
  assert.ok((await match(sharedPrefix)).some(({ attemptId }) => attemptId === f.first.attemptId));
  assert.ok((await match(sharedPrefix)).some(({ attemptId }) => attemptId === collision));
  assert.deepEqual((await index.readPublicationHandoff(receiptOnly, f.signal)).publication, publication);
  const handoff = await journalPublicationHandoffs(root, journalOnly, f.signal, index);
  assert.deepEqual(handoff.receipts, [{ ...publication, githubRepositoryId: 416 }]);
  await assert.rejects(
    publicationDraftPrefixMatches(root, f.makeIndex(fixtureId(402)), 'aabbccdd', f.signal),
    /no rows for this account/
  );
  const historyOnly = path.join(root, 'publication-git-historyonly');
  await fs.mkdir(historyOnly, { mode: 0o700 });
  await fs.writeFile(path.join(historyOnly, 'publication-history.json'), 'null', { mode: 0o600 });
  await assert.rejects(match('aabbccdd'), /recovery identities/);
  await fs.writeFile(path.join(historyOnly, 'publication-history.json'), JSON.stringify({ attemptId: journalOnly }), {
    mode: 0o600,
  });
  const rows = await index.read(true);
  assert.ok(rows?.length);
  const row = rows[0]!;
  const sameTarget = rows.map((entry) => ({ ...entry, problem: { ...entry.problem, target: row.problem.target } }));
  assert.equal(publicationDraftHintSelector(sameTarget[0]!, sameTarget), row.attemptId);
  await fs.writeFile(path.join(directory, 'publication-history.json'), '{ malformed private data', { mode: 0o600 });
  await assert.rejects(match('aabbccdd'), /recovery identities/);
  await write('publication-history.json', {});
  await assert.rejects(match('aabbccdd'), /recovery identities/);
  assert.deepEqual((await index.readPublicationHandoff(receiptOnly, f.signal)).publication, publication);
  // A missing entire index is not a readable empty index. The exact ID remains recoverable.
  const data = await fs.realpath(f.file);
  await fs.rename(data, data + '.fixture-missing');
  await assert.rejects(match('aabbccdd'), /run index is missing/);
  assert.deepEqual((await index.readPublicationHandoff(receiptOnly, f.signal)).publication, publication);
});

test('go-v2.56: an upsert returns the service’s Lean hint but the shared run index does not keep it', async (t) => {
  const f = await fixture(t, 'exact', 'other');
  const index = f.makeIndex();
  const entry = await index.upsert(f.first.attemptId, null, f.signal);
  assert.equal(entry.leanDiscipline, 'other');
  // A go-v2.55 client's strict schema refuses the key, so every stored row leaves it out.
  const rows = (await fs.readFile(f.file, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(rows.some((row) => row.attemptId === f.first.attemptId));
  for (const row of rows) assert.equal(Object.hasOwn(row, 'leanDiscipline'), false);
  assert.equal((await index.read())!.find((row) => row.attemptId === f.first.attemptId)!.leanDiscipline, undefined);
});

test('the first terminal upsert backfills earlier public attempts and their journal paths', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  const earlierPath = path.join(f.home, 'earlier-attempt');
  await index.upsert(f.second.attemptId, null, f.signal, async () => new Map([[f.first.attemptId, earlierPath]]));
  const rows = await index.read();
  assert.deepEqual(
    rows?.map((row) => [row.attemptId, row.resultsPath]),
    [
      [f.first.attemptId, earlierPath],
      [f.second.attemptId, null],
    ]
  );
});

test('bad artifact bytes and a repeated cursor leave the last complete index in place', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  await index.rebuild(new Map(), f.signal);
  const original = await fs.readFile(f.file);
  f.state.brokenContent = true;
  await assert.rejects(index.upsert(f.first.attemptId, null, f.signal), { code: 'INVALID_RESPONSE' });
  f.state.brokenContent = false;
  f.state.stalledPage = true;
  await assert.rejects(index.rebuild(new Map(), f.signal), { operation: 'listNoveltyAttempts' });
  assert.deepEqual(await fs.readFile(f.file), original);
});

test('the run file refuses links and keeps the original bytes', async (t) => {
  const f = await fixture(t);
  const other = path.join(f.home, 'original');
  await fs.writeFile(other, 'unrelated file', { mode: 0o600 });
  await fs.symlink(other, f.file);
  await assert.rejects(f.makeIndex().rebuild(new Map(), f.signal), { reason: 'unsafe' });
  assert((await fs.lstat(f.file)).isSymbolicLink());
  assert.equal(await fs.readFile(other, 'utf8'), 'unrelated file');
});

async function verification(
  attempt: NoveltyAttempt,
  n: number,
  checkedAt: string,
  status: VerificationCheck['status'],
  options: { resultRevisionId?: string; nativeDecide?: 'go-v2.4' | 'go-v2.5' } = {}
) {
  const resultRevisionId = options.resultRevisionId ?? attempt.eligibleResultId!;
  const nativeAxioms =
    options.nativeDecide === 'go-v2.5'
      ? ['main._native.native_decide.ax_1_1']
      : options.nativeDecide === 'go-v2.4'
        ? ['Lean.ofReduceBool']
        : [];
  const typeSha256 = await verificationTypeDigest('True');
  const formalizer = { provider: 'openai', mode: 'subscription', modelId: 'gpt-6-astra', effort: 'high' };
  const receipt = (n: number) => ({ executionId: fixtureId(n), route: formalizer, spendMicrousd: 1 });
  const ref = { id: fixtureId(299), sha256: 'f'.repeat(64), byteLength: 3 };
  const command = { args: ['synthetic'], exitCode: 0, outcome: 'exited', log: ref };
  const passed = {
    cause: null,
    estimate: { ...receipt(260), route: { ...formalizer, effort: 'low' }, output: outputFixtures().verify_estimate },
    statement: {
      declaration: 'main',
      relativePath: 'Main.lean',
      elaboratedType: 'True',
      typeSha256,
      origin: { kind: 'written' },
      source: ref,
    },
    statementExecution: receipt(261),
    review: { ...receipt(262), typeSha256, verdict: 'matches', note: 'Synthetic review.' },
    toolchain: { lean: 'v4.35.0', mathlib: 'f'.repeat(40), manifestSha256: ref.sha256, toolchainSha256: ref.sha256 },
    manifest: ref,
    proofExecutions: [receipt(263)],
    checker: {
      build: command,
      kernelReplay: command,
      warnings: 0,
      sourceAudit: 'clean',
      nonvacuity: 'unconditional',
      mainTypeSha256: typeSha256,
      unproven: [],
      usesNativeDecide: nativeAxioms.length > 0,
      ...(options.nativeDecide === 'go-v2.5' ? { nativeDecideAxioms: nativeAxioms } : {}),
      declarations: [
        { role: 'main', declaration: 'main', typeSha256, axioms: nativeAxioms },
        { role: 'restatement', declaration: 'restated', typeSha256, axioms: nativeAxioms },
      ],
    },
    spendMicrousd: 4,
  };
  const stopped = {
    cause: 'Synthetic incomplete check.',
    estimate: null,
    statement: null,
    statementExecution: null,
    review: null,
    toolchain: null,
    manifest: null,
    proofExecutions: [],
    checker: null,
    spendMicrousd: 0,
  };
  return verificationCheckSchema.parseAsync({
    id: fixtureId(n),
    checkedAt,
    status,
    resultRevisionId,
    attemptId: attempt.attemptId,
    targetId: attempt.problem.targetId,
    targetVersionId: attempt.problem.targetVersionId,
    contributorId: fixtureId(401),
    attestation: 'client-attested',
    formalizer,
    capMicrousd: 50_000_000,
    elapsedMs: 5,
    ...(status === 'passed' ? passed : stopped),
  });
}

test('verify.md lists every check newest first with its statement, review, checker and spend', async (t) => {
  const f = await fixture(t);
  const [older, newer] = await Promise.all([
    verification(f.first, 91, '2026-01-03T00:00:00.000Z', 'passed', { nativeDecide: 'go-v2.5' }),
    verification(f.first, 90, '2026-01-04T00:00:00.000Z', 'incomplete'),
  ]);
  const readable = 'theorem main : True';
  const markdown = verifyMarkdown([older, newer], new Map([[older.id, readable]]));
  assert.ok(markdown.includes('[Approved Lean type](verify/statements/' + older.id + '.txt)'));
  assert.match(markdown, /^# Lean verification\n\nEach check is attested by the client/);
  assert.ok(markdown.indexOf('## incomplete — 2026-01-04') < markdown.indexOf('## passed — 2026-01-03'));
  assert.match(markdown, /Cause: Synthetic incomplete check\./);
  assert.match(markdown, /### Statement main\n\nSource file: Main\.lean\.\n\n```lean\ntheorem main : True\n```/);
  // go-v2.42 (VF): the reviewer's model and effort; a historical review shows no fidelity review.
  assert.match(markdown, /Review by OpenAI gpt-6-astra \(high, subscription\): matches — Synthetic review\./);
  assert.doesNotMatch(markdown, /Against the catalog problem|Fidelity checklist/);
  const item = (reason: string) => ({ verdict: 'ok' as const, reason });
  const reviewed = verifyMarkdown([
    {
      ...older,
      review: {
        ...older.review!,
        scopeReview: undefined,
        targetVerdict: 'faithful',
        targetNote: 'The type states the catalog problem exactly.',
        checklist: {
          quantifiers: item('Both quantify over every natural.'),
          domainsAndTypes: item('Nat throughout.'),
          hypotheses: item('None on either side.'),
          boundsAndConstants: { verdict: 'issue', reason: 'The bound is strict in the problem.' },
          edgeCases: item('n = 0 included.'),
          junkValues: item('No division or subtraction.'),
        },
      },
    },
  ]);
  assert.match(reviewed, /Against the catalog problem: faithful — The type states the catalog problem exactly\./);
  assert.match(
    reviewed,
    /Fidelity checklist:\n\n- Quantifiers: ok — Both quantify over every natural\.\n- Domains and types: ok — Nat throughout\.\n- Hypotheses: ok — None on either side\.\n- Bounds and constants: issue — The bound is strict in the problem\.\n- Edge cases: ok — n = 0 included\.\n- Lean junk values: ok — No division or subtraction\./
  );
  assert.match(markdown, /Checker: source audit clean, nonvacuity unconditional, 0 warnings\./);
  assert.match(markdown, /Proof attempts: 1\. Cap \$50\.00; spent \$0\.00 API-equivalent; 0 s\./);
  const cited = {
    binders: [1],
    statement: 'A witness exists.',
    paper: 'Synthetic paper',
    theorem: 'Theorem 2',
    edition: 'Edition one',
    url: 'https://math.example.org/paper-v1',
  };
  const core = {
    checked: 'The expressible conclusion.',
    omissions: [{ kind: 'independence' as const, claim: 'Independence over the named theory.' }],
    hypotheses: [],
  };
  for (const [scope, label] of [
    [core, 'Lean-checked (core claim)'],
    [{ ...core, hypotheses: [cited] }, 'Lean-checked under cited hypotheses'],
  ] as const) {
    const unsuccessful = verifyMarkdown([
      { ...newer, statement: { ...older.statement!, scope: { ...scope, hypotheses: [...scope.hypotheses] } } },
    ]);
    assert.match(unsuccessful, /Proposed conclusion:/);
    assert.doesNotMatch(unsuccessful, /Checked conclusion:/);
    const qualified = verifyMarkdown([
      { ...older, statement: { ...older.statement!, scope: { ...scope, hypotheses: [...scope.hypotheses] } } },
    ]);
    assert.ok(qualified.includes('## ' + label));
    assert.ok(qualified.includes(core.checked) && qualified.includes(core.omissions[0]!.claim));
    if (scope.hypotheses.length) assert.ok(qualified.includes(cited.theorem) && qualified.includes(cited.url));
  }
  // Only the passed check has a statement; the stopped one says its cause and no statement.
  assert.equal(markdown.split('### Statement').length - 1, 1);
  assert.equal(
    verifyMarkdown([]).trimEnd(),
    '# Lean verification\n\nEach check is attested by the client that ran Lean locally; it is not an independent certification.'
  );
});

test('the results folder reads stored checks with statements, across chronological pages', async (t) => {
  const f = await fixture(t);
  const checks = await Promise.all([
    verification(f.first, 95, '2026-01-02T00:00:00.000Z', 'passed'),
    verification(f.first, 94, '2026-01-03T00:00:00.000Z', 'incomplete'),
  ]);
  const bytes = new Map(checks.map((check) => [check.id, JSON.stringify(check)]));
  // Pages in check-time order: the second cursor's ID sorts before the first's.
  const pages = [
    { checks: [checks[0]!], next: checks[0]!.id },
    { checks: [checks[1]!], next: null },
  ];
  const calls: [string, unknown][] = [];
  const session = {
    receipt: 'r',
    service: {
      call: async (
        operation: string,
        params: { checkId?: string },
        _body: unknown,
        _receipt: string,
        _signal: AbortSignal,
        query?: { after?: string }
      ) => {
        calls.push([operation, query?.after ?? params.checkId ?? null]);
        if (operation === 'listAttemptVerificationChecks') {
          const page = pages[query?.after ? 1 : 0]!;
          return {
            checks: page.checks.map(({ id, checkedAt, resultRevisionId, status }) => ({
              id,
              checkedAt,
              resultRevisionId,
              status,
            })),
            next: page.next,
          };
        }
        return { check: { id: params.checkId!, sha256: 'f'.repeat(64), byteLength: 3 } };
      },
    },
  };
  // Like the real transfer, the schema it is given is applied synchronously.
  const transfer = {
    json: async <T,>(ref: { id: string }, schema: { parse: (value: unknown) => T }) =>
      schema.parse(JSON.parse(bytes.get(ref.id)!)),
  };
  const read = await attemptVerificationChecks(session as never, transfer as never, f.first.attemptId, f.signal);
  assert.deepEqual(read.map(({ id }) => id).sort(), checks.map(({ id }) => id).sort());
  assert.ok(read.some((check) => check.statement !== null));
  // A page that repeats its cursor is a fault, not an endless read.
  pages[1] = { checks: [checks[1]!], next: checks[0]!.id };
  await assert.rejects(
    attemptVerificationChecks(session as never, transfer as never, f.first.attemptId, f.signal),
    (error) => error instanceof LaunchServiceError && error.code === 'INVALID_RESPONSE'
  );
  // An attempt the service does not offer has no checks.
  const absent = {
    ...session,
    service: {
      call: async () => {
        throw new LaunchServiceError('NOT_FOUND', null, 'listAttemptVerificationChecks');
      },
    },
  };
  assert.deepEqual(
    await attemptVerificationChecks(absent as never, transfer as never, f.first.attemptId, f.signal),
    []
  );
});

test('verification backfills old null rows only once and preserves exact-result history across accounts', async (t) => {
  const f = await fixture(t);
  const other = f.makeIndex(fixtureId(402));
  assert.equal(await other.read(), null);
  const firstPath = path.join(f.home, 'first-result');
  const paths = new Map([[f.first.attemptId, firstPath]]);
  const [oldPass, currentIncomplete, currentPass, laterFailure] = await Promise.all([
    verification(f.first, 91, '2026-01-03T00:00:00.000Z', 'passed', {
      resultRevisionId: fixtureId(246),
      nativeDecide: 'go-v2.4',
    }),
    verification(f.first, 90, '2026-01-04T00:00:00.000Z', 'incomplete'),
    verification(f.second, 93, '2026-01-03T00:00:00.000Z', 'passed', { nativeDecide: 'go-v2.5' }),
    verification(f.second, 92, '2026-01-04T00:00:00.000Z', 'failed'),
  ]);
  for (const row of [oldPass, currentIncomplete, currentPass, laterFailure]) f.addVerification(row);
  await fs.writeFile(
    f.file,
    [f.first, f.second]
      .map((attempt) =>
        JSON.stringify({
          ...attempt,
          version: 1,
          participantId: fixtureId(401),
          resultsPath: paths.get(attempt.attemptId) ?? null,
          noveltyCheck: [],
          verified: null,
        })
      )
      .join('\n') + '\n',
    { mode: 0o600 }
  );
  const index = f.makeIndex();
  const legacy = await index.read();
  assert.equal(legacy?.[0]?.verified, null);
  const [one, two] = await Promise.all([
    index.readForVerification(paths, f.signal),
    f.makeIndex().readForVerification(paths, f.signal),
  ]);
  assert.deepEqual(one, two);
  assert.equal(f.state.verificationLists, 4);
  assert.deepEqual(
    one.map((row) => row.verified?.map(({ id }) => id)),
    [
      [oldPass.id, currentIncomplete.id],
      [currentPass.id, laterFailure.id],
    ]
  );
  assert.equal(one[0]?.verified?.[0]?.leanPath, path.join(firstPath, 'lean'));
  const retained = await index.read();
  assert.deepEqual(retained?.[0]?.verified?.[0]?.checker, oldPass.checker);
  assert.deepEqual(retained?.[1]?.verified?.[0]?.checker, currentPass.checker);
  assert.deepEqual(
    verificationCandidates(one).map(({ resultRevisionId, lastCheck }) => [resultRevisionId, lastCheck?.status]),
    [
      [f.first.eligibleResultId, 'incomplete'],
      [f.second.eligibleResultId, 'failed'],
    ]
  );
  assert.equal(await other.read(), null);
});

test('a newer check of a different result keeps the newly eligible result selectable', async (t) => {
  const f = await fixture(t);
  const current = await verification(f.first, 97, '2026-01-05T00:00:00.000Z', 'passed');
  const superseding = await verification(f.first, 98, '2026-01-06T00:00:00.000Z', 'passed', {
    resultRevisionId: fixtureId(246),
  });
  f.addVerification(current);
  f.addVerification(superseding);
  const rows = await f.makeIndex().rebuild(new Map(), f.signal);
  assert.equal(
    verificationCandidates(rows).find(({ attempt }) => attempt.attemptId === f.first.attemptId)?.lastCheck?.id,
    current.id
  );
});

test('a supported weaker partial stays in the novelty index and is excluded from Lean verification', async (t) => {
  const f = await fixture(t, 'weaker');
  const index = f.makeIndex();
  const rows = await index.rebuild(new Map(), f.signal);
  assert.equal(rows.find((r) => r.attemptId === f.first.attemptId)?.eligibleResultId, f.first.eligibleResultId);
  assert.ok(!verificationCandidates(rows).some((c) => c.attempt.attemptId === f.first.attemptId));
});

test('a native pass without the required inventory remains selectable for an exact recheck', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  const older = await verification(f.first, 95, '2026-01-05T00:00:00.000Z', 'passed', { nativeDecide: 'go-v2.4' });
  const current = await verification(f.second, 96, '2026-01-05T00:00:00.000Z', 'passed', { nativeDecide: 'go-v2.5' });
  f.addVerification(older);
  // go-v2.42 (VF): a pass approved before the fidelity review and back-translation is re-reviewed once published.
  const item = { verdict: 'ok' as const, reason: 'Matches.' };
  f.addVerification({
    ...current,
    review: {
      ...current.review!,
      targetVerdict: 'faithful',
      targetNote: 'Faithful.',
      checklist: {
        quantifiers: item,
        domainsAndTypes: item,
        hypotheses: item,
        boundsAndConstants: item,
        edgeCases: item,
        junkValues: item,
      },
    },
  });
  const rows = await index.rebuild(new Map(), f.signal);
  assert.deepEqual(
    verificationCandidates(rows).map(({ lastCheck }) => lastCheck?.id),
    [older.id]
  );
  // VF2: without its back-translation a pass is re-reviewed only once published; an unpublished pass is published first.
  assert.ok(!needsFidelityRereview(current, undefined));
  assert.ok(needsFidelityRereview(current, [{ verifyCheckId: current.id }] as never));
});

test('HW-C2: the run index keeps the participant’s own checks and skips another contributor’s', async (t) => {
  const f = await fixture(t);
  // go-v2.40: another participant may verify this attempt; their check is listed but is not this account's history.
  const index = f.makeIndex(fixtureId(402));
  f.addVerification(await verification(f.first, 90, '2026-01-04T00:00:00.000Z', 'passed'));
  const rows = await index.rebuild(new Map(), f.signal);
  const entry = rows.find(({ attemptId }) => attemptId === f.first.attemptId);
  assert.deepEqual(entry?.verified, []);
  assert.equal(
    verificationCandidates(rows).find(({ attempt }) => attempt.attemptId === f.first.attemptId)?.lastCheck,
    null
  );
});

test('an unreadable publication receipt leaves unrelated index history available', async (t) => {
  const f = await fixture(t);
  const index = f.makeIndex();
  await index.rebuild(new Map(), f.signal);
  const directory = path.join(f.home, '.coldharvest.locks', 'publication-receipts');
  await fs.mkdir(directory, { mode: 0o700 });
  const receipt = path.join(directory, fixtureId(401) + '.' + f.first.attemptId + '.51.json');
  await fs.writeFile(receipt, 'truncated receipt', { mode: 0o600 });
  const diagnostics: number[] = [];
  const rebuilt = await index.rebuild(new Map(), f.signal, (count) => diagnostics.push(count));
  assert.deepEqual(
    rebuilt.map(({ attemptId }) => attemptId),
    [f.first.attemptId, f.second.attemptId]
  );
  assert.deepEqual(diagnostics, [1]);
  assert.deepEqual(await index.unreadablePublicationReceipts(f.signal), new Set([f.first.attemptId]));
  assert.equal(await fs.readFile(receipt, 'utf8'), 'truncated receipt');
});

test('estimate calibration uses observed comparable passes from the same formalizer and Lean pins', async (t) => {
  const f = await fixture(t);
  const check = await verification(f.first, 70, '2026-01-01T00:00:00.000Z', 'passed');
  f.addVerification({ ...check, toolchain: { ...check.toolchain!, mathlib: verificationMathlibPin.revision } });
  const outdated = await verification(f.second, 71, '2026-01-02T00:00:00.000Z', 'passed');
  f.addVerification(outdated);
  const entries = await f.makeIndex().readForVerification(new Map(), f.signal);
  const context = { attempt: f.first, claim: f.newer.input.claim, noveltyCheckId: null, lean: [], priorLean: [] };
  assert.deepEqual((await verificationObservations(entries, context, check.formalizer!)).samples, [
    { sameTarget: true, elapsedMs: check.elapsedMs, spendMicrousd: check.spendMicrousd },
  ]);
  assert.deepEqual(
    (await verificationObservations(entries, context, { ...check.formalizer!, effort: 'low' })).samples,
    []
  );
  const base = entries.find((entry) => entry.attemptId === f.first.attemptId)!;
  const old = base.verified![0]!;
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const lakefile = digest(
    Buffer.concat([verificationPinFiles['lakefile.toml'], Buffer.from('globs = ["Main","Proof"]\n')])
  );
  const projectDigest = digest(verificationToolchainFile(lakefile));
  assert.notEqual(projectDigest, digest(verificationPinFiles['TOOLCHAIN.json']));
  const files = Object.entries({
    'lakefile.toml': lakefile,
    'TOOLCHAIN.json': projectDigest,
    'lean-toolchain': digest(verificationPinFiles['lean-toolchain']),
    'lake-manifest.json': digest(verificationPinFiles['lake-manifest.json']),
  }).map(([relativePath, sha256]) => ({ relativePath, artifact: { ...old.manifest!, sha256 } }));
  const measured = {
    ...old,
    elapsedMs: 86_400_000, // This check resumed the next day.
    toolchain: {
      ...old.toolchain!,
      manifestSha256: digest(verificationPinFiles['lake-manifest.json']),
      toolchainSha256: projectDigest,
    },
    statementExecution: { ...old.statementExecution!, elapsedMs: 10 },
    review: { ...old.review!, elapsedMs: 20 },
    proofExecutions: old.proofExecutions.map((receipt) => ({ ...receipt, elapsedMs: 30 })),
  };
  let reads = 0;
  const planning = {
    reviewer: measured.review.route,
    origin: 'written' as const,
    readManifest: async () => {
      reads++;
      return { files };
    },
  };
  const series = Array.from({ length: 15 }, (_, i) => ({ ...measured, id: fixtureId(500 + i) }));
  const history = await verificationObservations(
    [
      {
        ...base,
        verified: [
          ...series,
          { ...measured, toolchain: { ...measured.toolchain, toolchainSha256: '0'.repeat(64) } },
          { ...measured, toolchain: { ...measured.toolchain, manifestSha256: '1'.repeat(64) } },
          { ...measured, status: 'failed', review: null },
          { ...measured, status: 'incomplete', spendMicrousd: null },
          { ...measured, status: 'incomplete', spendMicrousd: null, toolchain: null },
        ],
      },
    ],
    context,
    check.formalizer!,
    planning
  );
  assert.equal(history.examined, 12);
  assert.equal(reads, 12);
  assert.equal(history.samples.length, 12);
  assert.deepEqual(history.samples[0], { sameTarget: true, elapsedMs: 60, spendMicrousd: 3 });
  const row = { ...base, verified: [measured] };
  const wrong = { ...measured, toolchain: { ...measured.toolchain, toolchainSha256: '0'.repeat(64) } };
  assert.equal(
    (await verificationObservations([{ ...row, verified: [wrong] }], context, check.formalizer!, planning)).samples
      .length,
    0
  );
  // go-v2.74: a check whose review its planned model declined is still one of that plan, with the declined call's time.
  const { review } = measured;
  const declined = {
    ...measured,
    review: {
      ...review,
      route: { ...review.route, modelId: 'claude-fallback-fixture' },
      refusedBy: {
        executionId: fixtureId(520),
        route: review.route,
        elapsedMs: 7,
        spendMicrousd: 1,
        category: null,
        beforeOutput: true,
      },
    },
    spendMicrousd: measured.spendMicrousd! + 1,
  };
  assert.deepEqual(
    (await verificationObservations([{ ...row, verified: [declined] }], context, check.formalizer!, planning)).samples,
    [{ sameTarget: true, elapsedMs: 67, spendMicrousd: 4 }]
  );
  // The fallback's first call carries the refusal, which leaves the review itself when that call was retried.
  const { refusedBy, ...second } = declined.review;
  const retried = {
    ...declined,
    review: second,
    retriedExecutions: [
      {
        phase: 'review' as const,
        failure: 'transport' as const,
        receipt: { executionId: fixtureId(521), route: second.route, elapsedMs: 5, spendMicrousd: 0, refusedBy },
      },
    ],
  };
  assert.deepEqual(
    (await verificationObservations([{ ...row, verified: [retried] }], context, check.formalizer!, planning)).samples,
    [{ sameTarget: true, elapsedMs: 72, spendMicrousd: 4 }]
  );
  // go-v2.77: so is one whose review ended at the output cap and was done again one effort lower, before or after that.
  const { refusedBy: call } = declined.review;
  const { category: _category, beforeOutput: _beforeOutput, ...limitedBy } = call;
  const lowerRoute = (route: typeof review.route) => ({ ...route, effort: nextLowerEffort(route.effort)! });
  for (const [again, sample] of [
    [
      { ...review, route: lowerRoute(review.route), limitedBy },
      { elapsedMs: 67, spendMicrousd: 4 },
    ],
    [
      {
        ...review,
        route: lowerRoute(declined.review.route),
        limitedBy: { ...limitedBy, route: declined.review.route },
        refusedBy: { ...call, executionId: fixtureId(522) },
      },
      { elapsedMs: 74, spendMicrousd: 4 },
    ],
  ] as const) {
    const capped = { ...measured, review: again, spendMicrousd: measured.spendMicrousd! + 1 };
    assert.deepEqual(
      (await verificationObservations([{ ...row, verified: [capped] }], context, check.formalizer!, planning)).samples,
      [{ sameTarget: true, ...sample }]
    );
  }
  const unavailable = await verificationObservations([row], context, check.formalizer!, {
    ...planning,
    readManifest: async () => null,
  });
  assert.equal(unavailable.unavailablePins, 1);
  assert.equal(unavailable.samples.length, 0);
  const missing = { ...measured, proofExecutions: old.proofExecutions };
  const untimed = await verificationObservations(
    [{ ...row, verified: [missing] }],
    context,
    check.formalizer!,
    planning
  );
  assert.deepEqual(untimed.samples[0], { sameTarget: true, elapsedMs: null, spendMicrousd: 3 });
  assert.equal(
    (await verificationObservations([row], context, check.formalizer!, { ...planning, origin: 'existing' })).samples
      .length,
    0
  );
  assert.equal(
    (
      await verificationObservations([row], context, check.formalizer!, {
        ...planning,
        reviewer: { ...planning.reviewer, modelId: 'other' },
      })
    ).samples.length,
    0
  );
});

test('record novelty distinguishes partial scope from a complete improvement', () => {
  const attempt = makeAttempt(40, 41);
  attempt.problem.standingRecord = recordCandidate().standingRecord;
  attempt.problem.standingRecord.baseline.source.url = 'https://example.org/records/original.pdf';
  attempt.problem.standingRecord.baseline.source.sourceId = '10.5555/record';
  assert.ok(isOriginalNoveltySource('https://doi.org/10.5555/record', noveltyDeliverySourceKeys(attempt.problem)));
  const check = makeCheck(attempt, 42, fixtureTime);
  check.verdict = 'no_prior_found';
  assert.equal(noveltyReportLines(check)[0], unreadHeadline);
  assert.match(noveltyDetailLines(check).join('\n'), /Lean statement candidate for the selected partial result/);
  assert.match(publicationSearchLimits(check).join('\n'), /Some Lean leads gave a statement without a proof/);
  check.input.lean[0]!.matchesTarget = 'unclear';
  assert.match(publicationSearchLimits(check).join('\n'), /an uncertain match to the selected partial result/);
  check.providers[0]!.delivery.output = outputFixtures().novelty_check;
  check.verdict = 'inconclusive';
  assert.match(
    singleProviderSearchLimit(check) ?? '',
    /^Only .+ searched for earlier matching partial results, and it found none\. No second provider has checked\.$/
  );

  check.input.claim.outcome = 'standard_met';
  check.input.claim.scope.coverage = 'full';
  check.input.claim.standingRecordResult = {
    value: { numerator: '12', denominator: '1' },
    witness: 'Evaluate all eight inputs.',
    leanPlan: recordLeanPlan,
    evidencePaths: [],
  };
  assert.match(
    singleProviderSearchLimit(check) ?? '',
    /searched for earlier equivalent or stronger records, and it found none/
  );
  check.verdict = 'no_prior_found';
  assert.equal(noveltyReportLines(check)[0], unreadHeadline);
  assert.match(publicationSearchLimits(check).join('\n'), /an uncertain match to the claimed improvement/);
});

test('#92 B4: the novelty card says the verdict and gaps in fixed words, never a remark about the supplied claim', () => {
  const check = makeCheck(makeAttempt(1, 40), 70, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  output.sources = [
    {
      url: 'https://example.org/related',
      title: 'Enumerations of some pattern-avoiding Fishburn permutations',
      authors: null,
      year: null,
      relation: 'related',
      evidenceKind: 'partial_result',
      evidence: 'Long model prose about overlapping forbidden-pattern sets that never reaches the screen.',
      access: 'abstract',
    },
    {
      url: 'https://example.org/blocked',
      title: 'Blocked',
      authors: null,
      year: null,
      relation: 'related',
      evidenceKind: 'context',
      evidence: 'Unread.',
      access: 'blocked',
    },
  ];
  output.coverage = [
    {
      url: null,
      kind: 'unavailable',
      material: true,
      detail: 'The supplied claim points to a finding and proof/proof.md but gives no URL.',
    },
    { url: null, kind: 'incomplete_search', material: true, detail: 'The GitHub issue query could not be fetched.' },
  ];
  check.input.lookups[0]!.limitation = 'OpenAlex lookup timed out';
  output.verdict = 'inconclusive';
  const parsed = noveltyCheckSchema.parse(check);
  assert.deepEqual(noveltyGapCounts(parsed), [
    '1 source read only as an abstract or snippet',
    '1 source unreachable',
    '1 search left incomplete',
    '1 direct lookup limited',
  ]);
  const card = noveltyCard(parsed, { time: '2m 33s', report: '/x/novelty.md' });
  // N2b (go-v2.29): the card is the contract's headline, in the owner's words, never a verdict label.
  assert.equal(card.tone, 'warning');
  assert.equal(card.title, 'No earlier record found');
  const rows = card.rows.map((row) => (typeof row === 'string' ? row : `${row.label}: ${row.value}`));
  assert.match(rows.shift()!, /^Coverage: Only search results, abstracts or summaries/);
  assert.equal(rows[0], 'Related work:');
  assert.equal(rows[1], '- Enumerations of some pattern-avoiding Fishburn permutations. https://example.org/related');
  assert.equal(rows[2], '- Blocked. https://example.org/blocked');
  assert(rows.includes("Couldn't check: The GitHub issue query could not be fetched."));
  assert(rows.includes('Report: /x/novelty.md'));
  // #179 W8l: the card says how long the check took, not what it cost.
  assert(rows.includes('Time: 2m 33s'));
  assert.doesNotMatch(JSON.stringify(card), /inconclusive|Long model prose|\$/i);
  assert.deepEqual(noveltyReportLines(parsed).slice(0, 3), [snippetsOnlyHeadline, '', 'Related work:']);
  assert.deepEqual(noveltyNext(parsed, 'ch', 'CH-40', '/x/novelty.md'), {
    label: 'Check the proof in Lean',
    command: 'ch verify CH-40',
  });
  // Only a cited readable proof of the same result is a record. The other labels change nothing; prior_found still
  // refuses publication (as the server does), so it warns and never leads to verify.
  for (const verdict of ['no_prior_found', 'prior_partial'] as const) {
    const other = { ...parsed, verdict };
    assert.equal(noveltyCard(other, { time: null, report: null }).tone, 'warning');
    assert.deepEqual(noveltyNext(other, 'ch', 'CH-40', null), {
      label: 'Check the proof in Lean',
      command: 'ch verify CH-40',
    });
  }
  const labelled = { ...parsed, verdict: 'prior_found' as const };
  assert.equal(noveltyCard(labelled, { time: null, report: null }).title, card.title);
  assert.equal(noveltyCard(labelled, { time: null, report: null }).tone, 'warning');
  assert.equal(noveltyNext(labelled, 'ch', 'CH-40', null), 'Review the earlier work flagged in the report');
  const record = structuredClone(check);
  record.providers[0]!.delivery.output!.sources[0] = {
    ...record.providers[0]!.delivery.output!.sources[0]!,
    relation: 'same_result',
    evidenceKind: 'proof',
    authors: ['A. Author', 'B. Author'],
    year: 2024,
    access: 'full_text',
  };
  const found = noveltyCheckSchema.parse(record);
  const foundCard = noveltyCard(found, { time: null, report: null });
  assert.equal(foundCard.tone, 'warning');
  assert.equal(foundCard.title, 'Earlier work found');
  assert.equal(
    foundCard.rows[0],
    '- A. Author, B. Author (2024). Enumerations of some pattern-avoiding Fishburn permutations. https://example.org/related'
  );
  assert.equal(
    noveltyNext(found, 'ch', 'CH-40', null),
    'Read the earlier work in the report before trying this problem again.'
  );
  // The full report puts the headline first, then the client's reading and the providers' own words.
  const markdown = noveltyMarkdown([parsed]);
  assert.match(
    markdown,
    /^# Novelty checks\n\n## No earlier record found \(sources seen as search results or page summaries, not full texts\)\. — /
  );
  assert.doesNotMatch(markdown, /inconclusive/i);
  assert.match(markdown, /### Details\n\n- Closest work|### Details\n\n- Enumerations/);
  assert.match(markdown, /Long model prose about overlapping/);
  assert.match(markdown, /proof\/proof\.md/);
  assert.match(markdown, /- unavailable \(material\): The supplied claim/);
});

test('#92 B4: a source one provider read in full is no gap, and two inconclusive reports need no second one', () => {
  const check = makeCheck(makeAttempt(1, 40), 71, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  const source = (access: 'full_text' | 'abstract' | 'blocked') => ({
    url: 'https://arxiv.org/abs/2208.01484',
    title: 'Fishburn permutations',
    authors: null,
    year: null,
    relation: 'related' as const,
    evidenceKind: 'context' as const,
    evidence: 'Context.',
    access,
  });
  output.sources = [source('abstract')];
  output.coverage = [];
  output.verdict = 'inconclusive';
  const second = structuredClone(check.providers[0]!);
  second.profile.model.provider = second.delivery.provider = 'other-provider';
  second.delivery.output!.sources = [source('full_text')];
  check.providers.push(second);
  const parsed = noveltyCheckSchema.parse(check);
  assert.deepEqual(noveltyGapCounts(parsed), []);
  assert.equal(noveltyCard(parsed, { time: null, report: null }).title, 'No earlier record found');
  // The full report keeps the direct lookups, the searches and each provider's cost.
  check.input.lookups[0]!.limitation = 'rate-limited';
  const markdown = noveltyMarkdown([noveltyCheckSchema.parse(check)]);
  assert.match(
    markdown,
    /### Direct lookups\n\n- OpenAlex: "permutation sequence limit" — 0 hits \(limited: rate-limited\)/
  );
  assert.match(
    markdown,
    /Lean leads supplied to the reviewers:\n\n- syntheticLimit — statement, matches: exact \(https:\/\/example\.org\/Test\.lean\)/
  );
  assert.match(markdown, /API-equivalent cost estimate: \$0\.00\./);
  assert.match(markdown, /Searches:\n\n- /);
});

test('#123: floating arXiv links are work-level citations and pinned revisions keep their own access', () => {
  const abstract = ['1 source read only as an abstract or snippet'];
  const unreachable = ['1 source unreachable'];
  const id = '2208.01484';
  const cases: [string, string, 'abstract' | 'paywall', string[]][] = [
    // A floating reader cannot be shown to have read a pinned revision, nor the reverse.
    [`https://arxiv.org/abs/${id}`, `https://arxiv.org/pdf/${id}v2`, 'paywall', unreachable],
    [`https://arxiv.org/pdf/${id}v2`, `https://arxiv.org/abs/${id}`, 'abstract', abstract],
    [`https://arxiv.org/abs/${id}v1`, `https://arxiv.org/pdf/${id}v2`, 'abstract', abstract],
    // Each address of one edition, and each floating address of the work, is the same citation.
    [`https://arxiv.org/pdf/${id}v2`, `https://arxiv.org/html/${id}v2`, 'paywall', []],
    [`https://arxiv.org/pdf/${id}v2`, `https://arxiv.org/ps/${id}v2`, 'paywall', []],
    [`https://arxiv.org/pdf/${id}v2`, `https://doi.org/10.48550/arXiv.${id}v2`, 'abstract', []],
    [`https://arxiv.org/abs/${id}`, `https://export.arxiv.org/pdf/${id}`, 'abstract', []],
    // arXiv's DOI on a publisher page names its edition as on doi.org.
    [`https://arxiv.org/pdf/${id}v2`, `https://publisher.example/doi/full/10.48550/arXiv.${id}v2`, 'paywall', []],
    [
      `https://arxiv.org/abs/${id}`,
      `https://publisher.example/doi/full/10.48550/arXiv.${id}v2`,
      'paywall',
      unreachable,
    ],
    // Only arXiv keys carry an edition; other addresses keep their own key.
    ['https://example.org/record', 'https://example.org/record@unversioned', 'paywall', unreachable],
  ];
  for (const target of [`https://arxiv.org/abs/${id}`, `https://arxiv.org/abs/${id}v1`])
    for (const [read, other, access, expected] of cases) {
      const check = makeCheck(makeAttempt(1, 40), 73, fixtureTime);
      check.input.problem.sources = [{ url: target, title: 'Target', locator: null, role: 'original' }];
      const source = (url: string, access: 'full_text' | 'abstract') => ({
        url,
        title: 'Fishburn permutations',
        authors: null,
        year: null,
        relation: 'related' as const,
        evidenceKind: 'context' as const,
        evidence: 'Context.',
        access,
      });
      const output = check.providers[0]!.delivery.output!;
      output.verdict = 'inconclusive';
      output.sources = [source(read, 'full_text')];
      output.coverage = [];
      const second = structuredClone(check.providers[0]!);
      second.profile.model.provider = second.delivery.provider = 'other-provider';
      second.delivery.output!.sources = access === 'abstract' ? [source(other, 'abstract')] : [];
      second.delivery.output!.coverage =
        access === 'paywall' ? [{ url: other, kind: 'paywall', material: false, detail: 'Paywalled.' }] : [];
      check.providers.push(second);
      assert.deepEqual(noveltyGapCounts(noveltyCheckSchema.parse(check)), expected, `${target}: ${read} / ${other}`);
    }
});

test('#123: a shared publisher address is not inferred to be either original DOI', () => {
  const check = makeCheck(makeAttempt(1, 40), 74, fixtureTime);
  const publisher = 'https://publisher.example/article/123';
  // An exact lookup may report one landing page or OpenAlex work for both DOIs. Source matching uses
  // recorded identifiers only, so neither origin, nor an independent companion, makes it target context.
  for (const sources of [
    [
      { url: 'https://doi.org/10.1234/first', title: 'First', locator: null, role: 'original' as const },
      { url: 'https://doi.org/10.1234/second', title: 'Second', locator: null, role: 'original' as const },
    ],
    [
      { url: 'https://doi.org/10.1234/first', title: 'First', locator: null, role: 'original' as const },
      { url: 'https://doi.org/10.1234/companion', title: 'Companion', locator: null, role: 'related' as const },
    ],
  ]) {
    check.input.problem.sources = sources;
    // Each DOI's exact lookup names the same landing page and OpenAlex work.
    check.input.lookups = sources.map(({ url }) => ({
      service: 'OpenAlex' as const,
      query: 'Source DOI ' + url.slice('https://doi.org/'.length),
      hits: 1,
      results: [url, publisher, 'https://openalex.org/W123'].map((alias) => ({
        title: 'Shared work',
        url: alias,
        detail: exactSourceLookup,
      })),
      limitation: null,
    }));
    const keys = noveltyDeliverySourceKeys(check.input.problem);
    assert.equal(isOriginalNoveltySource(publisher, keys), false);
    assert.equal(isOriginalNoveltySource('https://openalex.org/W123', keys), false);
    assert.equal(isOriginalNoveltySource(sources[0]!.url, keys), true);
    // Without a known common edition the DOI and the publisher page keep separate access.
    const output = check.providers[0]!.delivery.output!;
    output.verdict = 'inconclusive';
    output.sources = [
      {
        url: sources[0]!.url,
        title: 'First',
        authors: null,
        year: null,
        relation: 'related',
        evidenceKind: 'context',
        evidence: 'Context.',
        access: 'full_text',
      },
    ];
    output.coverage = [{ url: publisher, kind: 'paywall', material: false, detail: 'Paywalled.' }];
    assert.deepEqual(noveltyGapCounts(noveltyCheckSchema.parse(check)), ['1 source unreachable']);
  }
});

test('#123: pre-#105 journal keys keep arXiv PostScript and format routes as plain addresses', () => {
  const publisherV2 = 'https://publisher.example/doi/full/10.48550/arXiv.2604.27971v2';
  const editions = ['arxiv:2604.27971@v1', 'arxiv:2604.27971@unversioned'];
  assert.equal(isOriginalNoveltySource(publisherV2, editions), true);
  for (const url of ['https://arxiv.org/ps/2208.01484v2', 'https://arxiv.org/format/2208.01484']) {
    const legacy = [sourceKey(url)];
    assert.ok(legacy[0]!.startsWith('url:'));
    assert.equal(isOriginalNoveltySource(url, legacy), true);
    assert.equal(isOriginalNoveltySource('https://arxiv.org/abs/2208.01484', legacy), false);
  }
});

test('#122: client notes are published together when they fit, otherwise each one that fits alone', () => {
  const base = { ...outputFixtures().novelty_check, summary: 'S' };
  const change = 'c'.repeat(300);
  const notice = 'n'.repeat(100);
  const withSummary = (length: number) => ({ ...base, summary: 's'.repeat(length) });
  assert.deepEqual(annotatedNovelty(base, [change, notice]).local, []);
  // Room for the change note alone: the notice stays local.
  const changeOnly = annotatedNovelty(withSummary(6000 - 302), [change, notice]);
  assert.ok(changeOnly.output.summary.endsWith('\n\n' + change));
  assert.deepEqual(changeOnly.local, [notice]);
  // Room for the notice alone: it is still published.
  const noticeOnly = annotatedNovelty(withSummary(6000 - 102), [change, notice]);
  assert.ok(noticeOnly.output.summary.endsWith('\n\n' + notice));
  assert.deepEqual(noticeOnly.local, [change]);
  const none = annotatedNovelty(withSummary(6000), [change, notice]);
  assert.equal(none.output.summary, 's'.repeat(6000));
  assert.deepEqual(none.local, [change, notice]);
});

test('#92 B4: the full report states the usage of a provider that returned no usable report', () => {
  const check = makeCheck(makeAttempt(1, 40), 72, fixtureTime);
  const failed = structuredClone(check.providers[0]!);
  failed.profile.model.provider = failed.delivery.provider = 'other-provider';
  failed.delivery.output = null;
  failed.delivery.failure = 'Provider output was invalid';
  failed.delivery.spendMicrousd = 1_500_000;
  check.providers.push(failed);
  const markdown = noveltyMarkdown([noveltyCheckSchema.parse(check)]);
  assert.match(markdown, /No usable report \(Provider output was invalid\)\. API-equivalent cost estimate: \$1\.50\./);
});

test('#92 B4, N2b: a remark about the supplied claim is no search gap; the headline lists it as the contract does', () => {
  const check = makeCheck(makeAttempt(1, 40), 73, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  output.sources = [];
  output.coverage = [
    {
      url: null,
      kind: 'unavailable',
      material: true,
      detail: 'The supplied claim points to a finding and proof/proof.md but gives no URL.',
    },
  ];
  output.verdict = 'inconclusive';
  const parsed = noveltyCheckSchema.parse(check);
  assert.deepEqual(noveltyGapCounts(parsed), []);
  const card = noveltyCard(parsed, { time: null, report: null });
  // N2b (go-v2.29): a coverage gap never changes the headline; the contract shows each as "Couldn't check: …".
  assert.equal(card.title, 'No earlier record found');
  assert.deepEqual(card.rows, [
    { label: 'Coverage', value: 'No earlier work read in full.' },
    "Couldn't check: The supplied claim points to a finding and proof/proof.md but gives no URL.",
    'The search cannot establish novelty.',
  ]);
  // The full report's gap count still leaves it out of the search's gaps.
  assert.doesNotMatch(noveltyMarkdown([parsed]), /Search gaps ·/);
});

test('N2b: a prior_found label without a readable record, and a check with no report, never lead on to verify', () => {
  const attempt = makeAttempt(1, 40);
  const clear = noveltyCheckSchema.parse(makeCheck(attempt, 74, fixtureTime));
  assert.equal(noveltyCard(clear, { time: null, report: null }).tone, 'warning');
  assert.deepEqual(noveltyNext(clear, 'ch', 'CH-1', null), {
    label: 'Check the proof in Lean',
    command: 'ch verify CH-1',
  });

  // Labelled prior_found, but the only same-result proof it cites is blocked: the headline is not found, and
  // publication still refuses the label (as the server does), so verification would be wasted.
  const labelled = makeCheck(attempt, 75, fixtureTime);
  labelled.verdict = 'prior_found';
  const output = labelled.providers[0]!.delivery.output!;
  output.verdict = 'prior_found';
  output.sources = [
    {
      url: 'https://example.org/blocked-proof',
      title: 'A blocked proof',
      authors: [],
      year: null,
      relation: 'same_result',
      evidenceKind: 'proof',
      evidence: 'Behind a paywall.',
      access: 'blocked',
    },
  ];
  const parsed = noveltyCheckSchema.parse(labelled);
  const card = noveltyCard(parsed, { time: null, report: null });
  assert.equal(card.tone, 'warning');
  assert.ok(card.rows.some((row) => typeof row === 'string' && /cannot be published/.test(row)));
  // go-v2.66 (Batch D3): its only proof could not be read, so the search is incomplete and that source leads the card.
  assert.equal(card.title, 'Search incomplete');
  assert.match(String(card.rows[0]), /^Couldn't read a source that may settle this: A blocked proof/);
  assert.equal(noveltyNext(parsed, 'ch', 'CH-1', 'novelty.md'), 'Review the earlier work flagged in novelty.md');

  // Every lane failed: the answer is the contract's, but the card warns and the next step is a fresh check.
  const failed = makeCheck(attempt, 76, fixtureTime);
  failed.verdict = 'inconclusive';
  failed.providers[0]!.delivery.output = null;
  failed.providers[0]!.delivery.failure = 'Provider timed out';
  const none = noveltyCheckSchema.parse(failed);
  assert.equal(noveltyCard(none, { time: null, report: null }).tone, 'warning');
  assert.deepEqual(noveltyNext(none, 'ch', attempt.attemptId, null), {
    label: 'Search again for earlier work',
    command: `ch novelty ${attempt.attemptId}`,
  });
});

test('taking in adopted attempts never replaces a damaged run index, which an automatic backfill otherwise would', async (t) => {
  const f = await fixture(t);
  await f.makeIndex().rebuild(new Map(), f.signal);
  const damaged = Buffer.from('{"version":');
  await fs.writeFile(f.file, damaged);
  await assert.rejects(f.makeIndex().rebuild(new Map(), f.signal, undefined, false, true), { reason: 'corrupt' });
  assert.deepEqual(await fs.readFile(f.file), damaged);
  // Without a claimed guest, the ordinary automatic backfill treats it as empty.
  await f.makeIndex().rebuild(new Map(), f.signal, undefined, false);
  assert.notDeepEqual(await fs.readFile(f.file), damaged);
});

test('a requested DOI is only a lead until the check cites the paper', () => {
  const check = makeCheck(makeAttempt(1, 40), 71, fixtureTime);
  const url = 'https://doi.org/10.1234/synthetic.1';
  check.input.lookups.unshift({
    service: 'Source links',
    query: participantPaperQuery,
    hits: 1,
    limitation: null,
    results: [{ title: 'DOI 10.1234/synthetic.1', url, detail: 'Unverified lead for review.' }],
  });
  const output = check.providers[0]!.delivery.output!;
  output.sources = [];
  const missing = participantPaperLimit(check)!;
  assert.match(missing, /No report cited the supplied DOI/);
  assert.ok(requestedPaperIncluded(check, '10.1234/SYNTHETIC.1'));
  assert.ok(!requestedPaperIncluded(check, '10.1234/synthetic.1/full'));
  const stored = publicationNovelty(check);
  assert.ok(stored && stored.verdict !== 'prior_found');
  assert.equal(stored.paperLimit, missing);
  assert.ok(publicationSearchLimits(check).includes(missing));
  assert.equal(noveltyMarkdown([check]).split(missing).length, 2);
  assert.ok(noveltyReportLines(check).includes(missing));
  assert.ok(JSON.stringify(noveltyCard(check, { time: null, report: null })).includes(missing));
  const cited = {
    url,
    title: 'Earlier cases',
    authors: null,
    year: null,
    relation: 'related' as const,
    evidenceKind: 'partial_result' as const,
    evidence: 'Only for the even case.',
  };
  output.sources = [{ ...cited, access: 'blocked' }];
  assert.match(participantPaperLimit(check)!, /could not access/);
  output.sources = [{ ...cited, access: 'abstract' }];
  assert.match(participantPaperLimit(check)!, /abstract or search summary/);
  output.sources = [{ ...cited, access: 'full_text' }];
  assert.equal(participantPaperLimit(check), null);
  for (const path of ['/pdf', '/full', '/abstract']) {
    output.sources[0]!.url = url + path;
    assert.equal(participantPaperLimit(check), missing);
  }
  check.input.lookups[0]!.results[0]!.url = url + '/%28Example%29';
  output.sources[0]!.url = url + '/(example)';
  assert.ok(requestedPaperIncluded(check, '10.1234/synthetic.1/(example)'));
  assert.equal(participantPaperLimit(check), null);
});

test('CH-1 distinguishes a single report from the prior work it read in full', () => {
  const contract = "Couldn't find any record of someone else doing this proof/solution on the internet.";
  const attempt = makeAttempt(1, 40);
  const own = 'https://example.org/target-source';
  attempt.problem.sources = [{ url: own, role: 'original', title: 'Target', locator: null }];
  const check = makeCheck(attempt, 71, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  const source = (url: string, access: 'full_text' | 'snippet' | 'blocked') => ({
    url,
    title: 'Related',
    authors: null,
    year: null,
    relation: 'related' as const,
    evidenceKind: 'context' as const,
    evidence: 'Read.',
    access,
  });
  const title = (sources: ReturnType<typeof source>[]) => {
    output.sources = sources;
    return noveltyTitle(check as never, contract);
  };
  // Seen only as a search result or page summary (a subscription search records fetch summaries as snippets).
  assert.equal(title([source('https://example.org/snippet', 'snippet')]), snippetsOnlyHeadline);
  // The target's own source read in full is not earlier work.
  assert.equal(
    title([source(own, 'full_text'), source('https://example.org/snippet', 'snippet')]),
    snippetsOnlyHeadline
  );
  // No source at all, or only ones that could not be read: nothing was seen.
  assert.equal(title([]), unreadHeadline);
  assert.equal(title([source('https://example.org/blocked', 'blocked')]), unreadHeadline);
  assert.equal(title([source(own, 'full_text')]), unreadHeadline);
  // The durable headline is separate from the card's notice that only one report came back.
  assert.equal(title([source('https://example.org/paper', 'full_text')]), contract);
  output.coverage = [];
  const read = noveltyCheckSchema.parse(check);
  // The owner's decision (2026-12-13): one usable report that found nothing reads as nothing found, as on the website,
  // with who searched said plainly; a new publication's search limits say how much was searched.
  const card = noveltyCard(read, { time: null, report: null });
  assert.equal(card.title, 'No earlier record found');
  assert.equal(card.tone, 'info');
  assert.deepEqual(card.rows[0], 'Searched by ' + providerName(read.providers[0]!.delivery.provider) + ' only.');
  assert.doesNotMatch(JSON.stringify(card.rows), /second report is required|Search incomplete/);
  assert.ok(noveltyReportLines(read).includes(card.rows[0] as string));
  assert.match(noveltyMarkdown([read]), /Searched by .+ only\./);
  const failed = structuredClone(read.providers[0]!);
  failed.profile.model.provider = failed.delivery.provider = 'other-provider';
  failed.delivery.output = null;
  failed.delivery.failure = 'Provider output was invalid';
  read.providers.unshift(failed);
  const afterFailure = noveltyCheckSchema.parse(read);
  // Another provider's failed report changes nothing: one usable report, and nothing found.
  assert.equal(noveltyCard(afterFailure, { time: null, report: null }).title, 'No earlier record found');
  assert.ok(
    publicationSearchLimits(afterFailure).includes(
      'Only ' +
        providerName(read.providers.at(-1)!.delivery.provider) +
        ' searched for earlier proofs, and it found none. No second provider has checked.'
    )
  );
  // No usable report at all is still an incomplete search.
  const none = structuredClone(afterFailure);
  for (const { delivery } of none.providers)
    Object.assign(delivery, { output: null, failure: 'Provider output was invalid' });
  assert.equal(noveltyCard(noveltyCheckSchema.parse(none), { time: null, report: null }).title, 'Search incomplete');
  output.sources = [source('https://example.org/snippet', 'snippet')];
  const snippets = noveltyCheckSchema.parse(check);
  // Seen only as summaries: nothing found, with the coverage said beside who searched.
  const limited = noveltyCard(snippets, { time: null, report: null });
  assert.deepEqual([limited.title, limited.tone], ['No earlier record found', 'warning']);
  assert.equal(noveltyReportLines(snippets)[0], snippetsOnlyHeadline);
  assert.match(noveltyMarkdown([snippets]), new RegExp(`\\n## ${snippetsOnlyHeadline.replace(/[().]/g, '\\$&')} — `));
});

test("the owner's CH-1 run: a check no report came back from keeps the contract's words beside its Couldn't check lines", () => {
  const check = makeCheck(makeAttempt(1, 40), 73, fixtureTime);
  for (const lane of check.providers) lane.delivery.output = null;
  assert.equal(
    noveltyReportLines(check as never)[0],
    "Couldn't find any record of someone else doing this proof/solution on the internet."
  );
});

test("the owner's CH-1 run: a partial result's novelty check ends with the run that starts from it", () => {
  const check = makeCheck(makeAttempt(1, 40), 72, fixtureTime);
  check.input.claim.outcome = 'partial';
  check.input.claim.findings = [
    { findingId: randomUUID(), statement: 'A lemma.' },
    { findingId: randomUUID(), statement: 'A bound.' },
  ];
  check.providers[0]!.delivery.output!.findings = [];
  // A partial result can be continued with no new hint.
  const partial = noveltyNext(check as never, 'ch', 'CH-40', '/x/novelty.md', false, 'CH-40');
  assert(typeof partial !== 'string');
  assert.equal(partial.command, 'ch run CH-40');
  assert.equal(
    partial.label,
    sharesRunHistory()
      ? 'Build on earlier work. A new hint is optional.'
      : 'To include work from hinted runs, give a hint at the prompt or with --hint.'
  );
  assert.deepEqual(noveltyNext(check as never, 'ch', 'CH-40', '/x/novelty.md', true, 'CH-40'), {
    label: 'Check the proof in Lean',
    command: 'ch verify CH-40',
  });
  // A result that met the standard, or no target number to name, is said as before.
  check.input.claim.outcome = 'standard_met';
  assert.deepEqual(noveltyNext(check as never, 'ch', 'CH-40', null, true, 'CH-40'), {
    label: 'Check the proof in Lean',
    command: 'ch verify CH-40',
  });
  check.input.claim.outcome = 'partial';
  assert.deepEqual(noveltyNext(check as never, 'ch', 'CH-40', null, true), {
    label: 'Check the proof in Lean',
    command: 'ch verify CH-40',
  });
});

// go-v2.68 (Batch F): a record that no longer exists, or an address that is no source, settles nothing. Once the
// client has looked at them again, the check is the plain clear card, and the withdrawn record is named.
test('go-v2.68 (Batch F): a withdrawn record and a search address leave the check complete', async () => {
  const check = makeCheck(makeAttempt(1, 40), 70, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  output.verdict = 'no_prior_found';
  output.sources = [
    {
      url: 'https://example.org/survey',
      title: 'A survey read in full',
      authors: null,
      year: null,
      relation: 'related',
      evidenceKind: 'context',
      evidence: 'Background only.',
      access: 'full_text',
    },
    {
      url: 'https://zenodo.org/records/9100001',
      title: 'A deleted preprint',
      authors: null,
      year: null,
      relation: 'same_result',
      evidenceKind: 'proof',
      evidence: 'The record did not open.',
      access: 'blocked',
    },
  ];
  output.coverage = [
    { url: 'https://api.semanticscholar.org/', kind: 'unavailable', material: true, detail: 'The API refused.' },
  ];
  const before = noveltyCard(
    { ...noveltyCheckSchema.parse(check), verdict: 'no_prior_found' as const },
    { time: null, report: null }
  );
  assert.equal(before.title, 'Search incomplete');
  const checked = await checkUnreadSources(output, {
    read: async (url) => {
      // DataCite holds no record here; the page answers 410.
      if (url.hostname === 'api.datacite.org') throw new LookupUnavailable('HTTP 404.', 404, null, url.hostname);
      assert.equal(url.href, 'https://zenodo.org/records/9100001');
      return { status: 410, url, headers: {}, body: Buffer.from('Gone') };
    },
    signal: new AbortController().signal,
    crawlDelays: new Map(),
  });
  check.providers[0]!.delivery.output = checked.output;
  const card = noveltyCard(
    { ...noveltyCheckSchema.parse(check), verdict: 'no_prior_found' as const },
    { time: null, report: null }
  );
  assert.equal(card.title, 'No earlier record found');
  assert.ok(!card.rows.some((row) => typeof row === 'string' && row.startsWith("Couldn't read a source")));
  assert.ok(
    card.rows.includes('- A deleted preprint (withdrawn: no longer exists). https://zenodo.org/records/9100001')
  );
  assert.ok(card.rows.includes("Couldn't check: The API refused."));
});

// go-v2.66 (Batch D3): nothing was found, but a source that may settle the claim could not be read. The
// card says the search is incomplete and names that source first, beside the headline; the report lines say it too.
test('go-v2.66 (Batch D3): an unread source that may settle the claim stands beside the headline', () => {
  const check = makeCheck(makeAttempt(1, 40), 70, fixtureTime);
  const output = check.providers[0]!.delivery.output!;
  output.sources = [
    {
      url: 'https://example.org/survey',
      title: 'A survey read in full',
      authors: null,
      year: null,
      relation: 'related',
      evidenceKind: 'context',
      evidence: 'Background only.',
      access: 'full_text',
    },
    {
      url: 'https://example.org/record',
      title: 'A counterexample in dimension four',
      authors: null,
      year: null,
      relation: 'same_result',
      evidenceKind: 'proof',
      evidence: 'The record could not be opened.',
      access: 'blocked',
    },
  ];
  output.coverage = [];
  output.verdict = 'no_prior_found';
  // A concluded check (one report of an inconclusive check is a search limit of its own).
  const parsed = { ...noveltyCheckSchema.parse(check), verdict: 'no_prior_found' as const };
  const line =
    "Couldn't read a source that may settle this: A counterexample in dimension four (https://example.org/record).";
  const card = noveltyCard(parsed, { time: null, report: null });
  assert.equal(card.title, 'Search incomplete');
  assert.equal(card.tone, 'warning');
  assert.equal(card.rows[0], line);
  assert.ok(!card.rows.some((row) => typeof row === 'string' && row.startsWith("Couldn't check")));
  assert.equal(noveltyReportLines(parsed)[1], line);
  // Without the unread source the same check is the plain clear card.
  output.sources = output.sources.slice(0, 1);
  const clear = noveltyCard(
    { ...noveltyCheckSchema.parse(check), verdict: 'no_prior_found' as const },
    { time: null, report: null }
  );
  assert.equal(clear.title, 'No earlier record found');
  assert.ok(!clear.rows.includes(line));
});

/**
 * An account of `count` attempts, each on its own CH number, served page by page with no checks; `extra` are attempts
 * the service holds that this machine's index does not (made on another machine). Every request is counted, and the
 * attempt reads in flight at once are measured.
 */
async function account(t: TestContext, count: number, reads?: NoveltyIndexReads) {
  const stamp = reads?.now;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-account-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const content = new Map<string, Buffer>();
  const ref = (value: unknown) => {
    const id = randomUUID();
    const bytes = Buffer.from(JSON.stringify(value));
    content.set(id, bytes);
    return { id, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const attempts: NoveltyAttempt[] = Array.from({ length: count }, (_, i) => makeAttempt(1000 + i, 3000 + i));
  const refs = new Map(attempts.map((attempt) => [attempt.attemptId, ref(attempt)]));
  // `sent`: each request's time as it reached the service (on the test's clock, where it gives one); `broken`: the
  // content an attempt's read gets damaged.
  const state = { requests: 0, reading: 0, mostAtOnce: 0, sent: [] as number[], broken: null as string | null };
  const json = (value: object) => ({
    body: Buffer.from(JSON.stringify({ protocol: 'go-v2', ...value })),
    status: 200,
    mediaType: 'application/json',
    requestIdHeader: null,
  });
  const stub: HttpClient = {
    async request(url, _, requestSignal) {
      requestSignal.throwIfAborted();
      state.requests++;
      if (stamp) state.sent.push(stamp());
      const p = url.pathname.split('/');
      if (p[2] === 'artifacts') {
        const offset = Number(url.searchParams.get('offset'));
        const body = Buffer.from(content.get(p[3]!)!.subarray(offset, offset + Number(url.searchParams.get('bytes'))));
        if (p[3] === state.broken) body[0] = 0;
        return { ...json({}), body, mediaType: 'application/octet-stream' };
      }
      // An attempt's checks: none. Its novelty-check list is where its read is measured, each taking a different time
      // so that reads finish out of order.
      if (p[5] === 'checks') {
        if (p[2] === 'novelty') {
          state.reading++;
          state.mostAtOnce = Math.max(state.mostAtOnce, state.reading);
          await new Promise((resolve) => setTimeout(resolve, 5 + (state.requests % 7)));
          state.reading--;
        }
        return json({ checks: [], next: null });
      }
      if (p[4]) return json({ attempt: refs.get(p[4]) });
      const after = url.searchParams.get('after');
      const listed = [...refs.keys()].sort().filter((id) => !after || id > after);
      const page = listed.slice(0, 40);
      return json({ attempts: page.map((id) => refs.get(id)), next: listed.length > 40 ? page.at(-1)! : null });
    },
  };
  const service = new LaunchService(LOCAL_DEVELOPMENT, stub);
  // Each account is its own participant, so its requests are counted apart from another test's.
  const participant = randomUUID();
  const makeIndex = () =>
    new NoveltyIndex({ HOME: home }, participant, service, 'a'.repeat(43), undefined, [], false, undefined, reads);
  /** An attempt the service holds that the index does not yet. */
  const add = (attempt: NoveltyAttempt) => refs.set(attempt.attemptId, ref(attempt));
  const contentOf = (attemptId: string) => refs.get(attemptId)!.id;
  return { file: noveltyIndexFile({ HOME: home }), attempts, state, makeIndex, add, contentOf };
}

test('a full read takes four attempts at a time, in the service’s order, and stays inside the request budget', async (t) => {
  const a = await account(t, 90);
  const rows = await a.makeIndex().rebuild(new Map(), t.signal);
  assert.deepEqual(
    rows.map(({ attemptId }) => attemptId),
    a.attempts.map(({ attemptId }) => attemptId).sort()
  );
  assert.equal(a.state.mostAtOnce, 4);
  // At most `perMinute` requests reach the service in any minute: past that, a request waits until the oldest leaves
  // the minute. A wait moves the clock to when it ends.
  let clock = 0;
  const paced = await account(t, 12, {
    perMinute: 10,
    now: () => clock,
    sleep: async (milliseconds) => {
      const until = clock + milliseconds;
      await new Promise((resolve) => setImmediate(resolve));
      clock = Math.max(clock, until);
    },
  });
  await paced.makeIndex().rebuild(new Map(), t.signal);
  const { sent } = paced.state;
  // 12 attempts: the list, and for each its content and two check lists.
  assert.equal(sent.length, 1 + 12 * 3);
  assert.ok(sent.at(-1)! >= 3 * 60_000, String(sent.at(-1)));
  for (const at of sent)
    assert.ok(sent.filter((other) => other > at - 60_000 && other <= at).length <= 10, String(sent));
  // A read that fails stops the others and writes nothing.
  const failing = await account(t, 20);
  failing.state.broken = failing.contentOf(failing.attempts[5]!.attemptId);
  await assert.rejects(failing.makeIndex().rebuild(new Map(), t.signal));
  await assert.rejects(fs.stat(failing.file), { code: 'ENOENT' });
  assert.ok(failing.state.requests < 1 + 20 * 3, String(failing.state.requests));
});

test('a CH number’s attempts made on another machine are read by their IDs, at a cost that does not grow with the account', async (t) => {
  const cost = async (size: number) => {
    const a = await account(t, size);
    const index = a.makeIndex();
    await index.rebuild(new Map(), t.signal);
    // Made on another machine, on CH-77.
    const remote = { ...makeAttempt(9001, 77), completedAt: '2026-02-01T00:00:00.000Z' };
    a.add(remote);
    const before = a.state.requests;
    const rows = await index.addTargetAttempts('CH-77', [remote.attemptId], new Map(), t.signal);
    assert.ok(rows);
    assert.equal(rows.length, size + 1);
    const added = rows.at(-1)!;
    assert.equal(added.attemptId, remote.attemptId);
    // The listing gave the target that number now, so the row selects it.
    assert.ok(added.numberedAt);
    assert.deepEqual(attemptsForTarget(rows, 'CH-77').entries, [added]);
    assert.deepEqual(await index.read(), rows);
    // An attempt the index holds already reads nothing.
    const after = a.state.requests;
    assert.deepEqual(await index.addTargetAttempts('CH-77', [remote.attemptId], new Map(), t.signal), rows);
    assert.equal(a.state.requests, after);
    return after - before;
  };
  // The attempt's read, its content, and its two check lists: the same for 100 attempts as for 10.
  assert.equal(await cost(100), 4);
  assert.equal(await cost(10), 4);
});

test('a lookup by ID leaves the index as it was where only a full read can tell', async (t) => {
  const a = await account(t, 3);
  const remote = makeAttempt(9001, 77);
  // No index on this machine yet: the full read makes it.
  assert.equal(await a.makeIndex().addTargetAttempts('CH-77', [remote.attemptId], new Map(), t.signal), null);
  await assert.rejects(fs.stat(a.file), { code: 'ENOENT' });
  const index = a.makeIndex();
  await index.rebuild(new Map(), t.signal);
  // Made on another machine.
  a.add(remote);
  const before = await fs.readFile(a.file, 'utf8');
  // The service puts the attempt on another number now.
  assert.equal(await index.addTargetAttempts('CH-78', [remote.attemptId], new Map(), t.signal), null);
  assert.equal(await fs.readFile(a.file, 'utf8'), before);
  // A row on another target still holds the number.
  const rows = (await fs.readFile(a.file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  rows[0].problem.target = 'CH-77';
  const held = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  await fs.writeFile(a.file, held, { mode: 0o600 });
  assert.equal(await index.addTargetAttempts('CH-77', [remote.attemptId], new Map(), t.signal), null);
  assert.equal(await fs.readFile(a.file, 'utf8'), held);
  // A row of this index on the same target under another number was read before the target changed.
  rows[0].problem.target = 'CH-3000';
  rows[0].problem.targetId = remote.problem.targetId;
  const stale = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  await fs.writeFile(a.file, stale, { mode: 0o600 });
  assert.equal(await index.addTargetAttempts('CH-77', [remote.attemptId], new Map(), t.signal), null);
  assert.equal(await fs.readFile(a.file, 'utf8'), stale);
  rows[0].problem.targetId = a.attempts[0]!.problem.targetId;
  // A row an older client wrote without its verification history.
  rows[0].problem.target = 'CH-3000';
  rows[1].verified = null;
  const older = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  await fs.writeFile(a.file, older, { mode: 0o600 });
  assert.equal(await index.addTargetAttempts('CH-77', [remote.attemptId], new Map(), t.signal), null);
  assert.equal(await fs.readFile(a.file, 'utf8'), older);
});
