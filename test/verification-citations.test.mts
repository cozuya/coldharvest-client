import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { readCitationSources, citationSources } from '../src/launch/verification-citations.ts';
import { LookupUnavailable } from '../src/launch/novelty-http.ts';
import { phaseInstructions } from '../src/launch/verification-phase.ts';

const citation = {
  paper: 'Przeździecki, An almost full embedding of the category of graphs into the category of abelian groups',
  theorem: 'Theorem 3.14',
  edition: 'arXiv:1104.5689v2',
  url: 'https://arxiv.org/pdf/1104.5689v2',
  binders: [1],
  statement: 'A functor from Graphs to abelian groups induces the claimed hom-set isomorphisms.',
};

// Adam J. Przeździecki, arXiv:1104.5689v2, §3 opening paragraph and Theorem 3.14.
const graphsDefinition = `A graph X is a set, denoted with the same letter X, with a binary
relation R ⊆ X × X.`;
const graphsTheorem = `Theorem 3.14. There exists a functor G from the category of graphs to
the category of groups which induces natural isomorphisms
∼
=

γ : Z[HomGraphs (X, Y )] −→ Hom(GX, GY )`;

async function checkGraphsBundle(body: Buffer, signal: AbortSignal) {
  const { citations } = await readCitationSources([citation], signal, async (url) => ({
    url,
    status: 200,
    headers: { 'content-type': body.subarray(0, 5).toString() === '%PDF-' ? 'application/pdf' : 'text/plain' },
    body,
  }));
  const source = citations[0]!.source!;
  assert.ok(source.excerpts.some((fragment) => fragment.includes(graphsTheorem.replace(/\n+/gu, '\n'))));
  assert.ok(source.excerpts.every((fragment) => !fragment.includes('with a binary')));
  const graph = source.definitions!.find((def) => def.term.toLowerCase() === 'graphs');
  assert.ok(graph?.passage?.includes(graphsDefinition));
  return source;
}

test('CH-74 supplies the definition of Graphs separately from the cited theorem', async (t) => {
  const paper = [graphsDefinition, '… '.repeat(1000), graphsTheorem].join('\n');
  const source = await checkGraphsBundle(Buffer.from(paper), t.signal);
  assert.ok(source.definitions!.some((def) => def.term === 'groups' && def.passage === null));
  const { definitions, unsearchedTerms, ...oldSource } = source;
  assert.ok(citationSources.safeParse([{ citationUrl: citation.url, source: oldSource }]).success);
});

test('CH-74 cached arXiv PDF supplies the original graph definition and theorem', async (t) => {
  const path = process.env.COLDHARVEST_TEST_CH74_PDF;
  if (!path) return t.skip('Set COLDHARVEST_TEST_CH74_PDF to a local copy of arXiv:1104.5689v2.');
  let body: Buffer;
  try {
    body = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('The optional cached PDF is absent.');
    throw error;
  }
  const source = await checkGraphsBundle(body, t.signal);
  assert.equal(source.sha256, 'a176e4e8dd860237a4c3fbbc9dbe09579fa85cd63a0a7fa8d391c3ae66ad990b');
});

test('numbered and named defining passages come from the exact cited edition', async (t) => {
  const paper = [
    'See Definition 2.1 in the discussion.',
    '2. Notation',
    'A pebble is a pair of stones with an orientation.',
    'Section 2. Some conventions.',
    'Definition 2.10 (neighbor). A nearby unrelated definition.',
    'Definition 2.1 (stone space). A stone space is a compact space with a clopen basis.',
    'Notation 2.2 (F). The symbol F denotes the distinguished family.',
    'Theorem 3.14. For pebbles in every stone space of Definition 2.1, F in §2 gives the assignment to Widgets.',
    'Proof. This mentions UnrelatedName only in the proof.',
  ].join('\n');
  const result = await readCitationSources(
    [{ ...citation, statement: 'The assignment exists.' }],
    t.signal,
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from(paper),
    })
  );
  const deps = result.citations[0]!.source!.definitions!;
  const passage = (term: string) => deps.find((item) => item.term === term)?.passage;
  assert.match(passage('Definition 2.1')!, /Definition 2\.1 \(stone space\)/);
  assert.match(passage('stone space')!, /clopen basis/);
  assert.match(passage('pebble')!, /pair of stones/);
  assert.match(passage('F')!, /distinguished family/);
  assert.match(passage('Section 2')!, /Notation|conventions/);
  assert.equal(passage('Widgets'), null);
  assert.ok(!deps.some((item) => item.term === 'UnrelatedName'));
});

test('PDF line wraps, contents entries and the noun proof do not displace the quoted definitions', async (t) => {
  const paper = [
    'Introduced in',
    'Definition 2.1 below, the object occurs later.',
    'We apply',
    'Theorem 3.14 below.',
    '2 Preliminaries .......... 5',
    '2 This is a footnote.',
    '2',
    'Early discussion. '.repeat(120),
    '2. Preliminaries',
    'The local convention for this section is fixed here.',
    'Definition 2.1. An arrow is a pair of distinguished objects.',
    'Let c be a positive constant.',
    'Let C be the category of arrows.',
    'SystemX denotes the formal deduction system specified here.',
    'More discussion. '.repeat(110),
    'Theorem 3.14. Every formula has a proof in SystemX in the category C using Definition 2.1 and §2.',
    'Thus it follows. Hence this is so. Also consider the result.',
    'Proof. Use UnrelatedLemma.',
  ].join('\n');
  const result = await readCitationSources(
    [{ ...citation, statement: 'Cited as a result of Smith.' }],
    t.signal,
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from(paper),
    })
  );
  const deps = result.citations[0]!.source!.definitions!;
  const passage = (term: string) => deps.find((item) => item.term === term)?.passage;
  assert.match(passage('SystemX')!, /formal deduction system/);
  assert.match(passage('Definition 2.1')!, /An arrow is a pair/);
  assert.match(passage('Section 2')!, /The local convention/);
  assert.match(passage('C')!, /Let C be the category of arrows/);
  for (const ignored of ['Thus', 'Hence', 'Also', 'Smith', 'UnrelatedLemma']) assert.equal(passage(ignored), undefined);
});

test('a numeric citation extracts one decorated theorem, its defined terms and the full wrapped paragraph', async (t) => {
  const gap = 'Surrounding discussion. '.repeat(90);
  const paper = [
    'Remark 2. Leading material. Example 2. More lead in. Example 2. A third example.',
    'Lemma 1 and Theorem 2 (i) apply. Parts of Theorem 2 (ii) and Theorem 2 (iii) apply.',
    'Here see Definition 1.1 (stone space).',
    'See',
    'Definition 1.1 (stone space) for more.',
    gap,
    '2. The map is injective and its image is closed under',
    'the listed operations.',
    '2 Preliminaries',
    'The convention governing this section follows.',
    'Definition 1.1 (stone space). This is the defining passage about the basis.',
    'Let Graphs denote the category whose objects are sets with a binary relation, in the',
    'notation of the appendix. The morphisms preserve the relation.',
    gap,
    'Theorem',
    '2 [12, Thm. 5] (Smith). In the category Graphs, each stone space of §2 has the property.',
    'Theorem 3 (Auxiliary statement). The category OtherTerm satisfies Definition 9.9.',
  ].join('\n');
  const result = await readCitationSources(
    [{ ...citation, theorem: '2', statement: 'The stated assignment exists.' }],
    t.signal,
    async (url) => ({ url, status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(paper) })
  );
  const source = result.citations[0]!.source!;
  assert.match(source.excerpts[0]!, /2 \[12, Thm\. 5\] \(Smith\)/);
  const passage = (term: string) => source.definitions!.find((entry) => entry.term === term)?.passage;
  assert.match(passage('Section 2')!, /convention governing/);
  assert.match(passage('stone space')!, /defining passage about the basis/);
  assert.match(passage('Graphs')!, /morphisms preserve/);
  for (const irrelevant of ['Smith', 'OtherTerm', 'Definition 9.9']) assert.equal(passage(irrelevant), undefined);
});

test('a Thm. locator selects its lowercase theorem and skips the other counters and running heads', async (t) => {
  const paper = [
    'Contents',
    '2 Preliminaries 4',
    '2 ADAM PRZEŹDZIECKI',
    '2 Supported by NSF grant DMS-1234567',
    'Lemma 2. See Section 7.',
    'Proof. By inspection.',
    'Recall Theorem 2 (i) here. Recall Theorem 2 (ii) there. Recall Theorem 2 (iii) for later.',
    'Unrelated text. '.repeat(150),
    '2 Preliminaries',
    'Definition 1.3 (stone space). Clopen sets give its basis.',
    'Descriptions. '.repeat(150),
    'Theorem 2. f is a functor on every stone space in §2.',
  ].join('\n');
  const { citations } = await readCitationSources(
    [{ ...citation, theorem: 'Thm. 2', statement: 'The functor exists.' }],
    t.signal,
    async (url) => ({ url, status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(paper) })
  );
  const source = citations[0]!.source!;
  assert.match(source.excerpts[0]!, /Theorem 2\. f is a functor/);
  const passage = (term: string) => source.definitions!.find((entry) => entry.term === term)?.passage;
  assert.match(passage('Section 2')!, /2 Preliminaries\nDefinition/);
  assert.match(passage('stone space')!, /Clopen sets give its basis/);
  assert.equal(passage('Section 7'), undefined);
});

test('HTML list conditions stay with their definition and the next numbered result ends the theorem', async (t) => {
  const paper = [
    '<article><p>Recall Theorem 2 (i), Theorem 2 (ii) and Theorem 2 (iii).</p>',
    '<h2>2 Preliminaries</h2><h6>Definition 1.1.</h6>',
    '<p>A widget is a pair (X, R) such that:</p><ol><li>(i) X is finite;</li><li>(ii) R is symmetric.</li></ol>',
    '<h6>Definition 1.2.</h6><p>(a) This is a subpart.</p>',
    '<p>' + 'Other text. '.repeat(150) + '</p>',
    '<h6>Theorem 2</h6><p>f gives a functor on each widget of Definition 1.1 in §2.</p>',
    '<h6>Thm. 3.</h6><p>See Definition 9.9.</p></article>',
  ].join('');
  const { citations } = await readCitationSources(
    [{ ...citation, theorem: 'Theorem 2', statement: 'There is a functor.' }],
    t.signal,
    async (url) => ({ url, status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(paper) })
  );
  const source = citations[0]!.source!;
  assert.match(source.excerpts[0]!, /Theorem 2\s+f gives/u);
  const passage = (term: string) => source.definitions!.find((entry) => entry.term === term)?.passage;
  for (const term of ['Section 2', 'Definition 1.1', 'widget'])
    assert.match(passage(term)!, /X is finite;\s*\(ii\) R is symmetric/u);
  assert.equal(passage('Definition 9.9'), undefined);
  assert.equal(passage('a'), undefined);
});

test('wrapped definition titles and object variables are resolved before a named proof', async (t) => {
  const paper = [
    'A graph X is a set with a binary relation.',
    'Definition 1.1',
    '(stone',
    'space). A compact space with a clopen basis.',
    'Recall Theorem 2 (i). Recall Theorem 2 (ii). Recall Theorem 2 (iii).',
    'Padding. '.repeat(240),
    'Theorem 2 f is a functor from graphs to every stone space.',
    'Proof of Theorem 2. Apply Definition 9.9 to the category of Doodads.',
  ].join('\n');
  const result = await readCitationSources(
    [{ ...citation, theorem: 'Theorem 2', statement: 'The construction exists.' }],
    t.signal,
    async (url) => ({ url, status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(paper) })
  );
  const source = result.citations[0]!.source!;
  assert.match(source.excerpts[0]!, /Theorem 2 f is a functor/);
  const passage = (term: string) => source.definitions!.find((entry) => entry.term === term)?.passage;
  assert.match(passage('stone space')!, /clopen basis/);
  assert.match(passage('graph')!, /binary relation/);
  assert.equal(passage('Doodads'), undefined);
  assert.equal(passage('Definition 9.9'), undefined);
});

test('inline subpart references neither displace the main theorem nor end its statement', async (t) => {
  const paper = [
    'Recall Theorem 2 (i). Also recall Theorem 2 (ii) and Theorem 2 (iii).',
    'Definition 1.1. A pebble is a pair of stones.',
    'Padding. '.repeat(220),
    'Main Theorem 2. Consider pebbles satisfying',
    'Definition 1.1 (a) in the category Widgets.',
  ].join('\n');
  const result = await readCitationSources(
    [{ ...citation, theorem: 'Theorem 2', statement: 'The assignment exists.' }],
    t.signal,
    async (url) => ({ url, status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(paper) })
  );
  const source = result.citations[0]!.source!;
  assert.match(source.excerpts[0]!, /Main Theorem 2/);
  assert.match(source.definitions!.find((item) => item.term === 'Definition 1.1')?.passage ?? '', /pair of stones/);
  assert.ok(source.definitions!.some((item) => item.term === 'Widgets' && item.passage === null));
});

test('a publisher refusal stops the review unread and is marked as one a new draft can avoid', async (t) => {
  const paywalled = {
    ...citation,
    edition: 'Elsevier version of record, PII S0000000000000000',
    url: 'https://www.sciencedirect.com/science/article/pii/S0000000000000000',
  };
  const refusing = (status: number) => async () => {
    throw new LookupUnavailable(`Access was refused (HTTP ${status}).`, status);
  };
  for (const status of [401, 403]) {
    const result = await readCitationSources([paywalled], t.signal, refusing(status));
    assert.equal(result.citations[0]!.source, null);
    assert.equal(
      result.unavailable,
      `The cited edition was unavailable for independent review. Access was refused (HTTP ${status}).`
    );
    assert.equal(result.refused, true);
  }
  // Another permanent stop is not a refusal, and a transient one leaves the draft to be retried.
  const missing = await readCitationSources([paywalled], t.signal, async () => {
    throw new LookupUnavailable('HTTP 404.', 404);
  });
  assert.match(missing.unavailable!, /HTTP 404/);
  assert.equal(missing.refused, false);
  const busy = await readCitationSources([paywalled], t.signal, async () => {
    throw new LookupUnavailable('HTTP 429.', 429);
  });
  assert.equal(busy.unavailable, null);
  assert.equal(busy.refused, false);
  // With several citations, the refusal is reported only when it is the stop the participant is shown.
  const second = { ...paywalled, url: 'https://journal.example.org/article/2', theorem: 'Theorem 2' };
  const reads = (statuses: Record<string, number>) => async (url: URL) => {
    const status = statuses[url.href]!;
    throw new LookupUnavailable(status === 403 ? 'Access was refused (HTTP 403).' : `HTTP ${status}.`, status);
  };
  const refusedThenMissing = await readCitationSources(
    [paywalled, second],
    t.signal,
    reads({ [paywalled.url]: 403, [second.url]: 404 })
  );
  assert.match(refusedThenMissing.unavailable!, /HTTP 404/);
  assert.equal(refusedThenMissing.refused, false);
  const missingThenRefused = await readCitationSources(
    [paywalled, second],
    t.signal,
    reads({ [paywalled.url]: 404, [second.url]: 403 })
  );
  assert.match(missingThenRefused.unavailable!, /HTTP 403/);
  assert.equal(missingThenRefused.refused, true);
});

test('the statement drafter is told the review reads each cited edition without a subscription', () => {
  const statement = phaseInstructions.statement;
  assert.match(statement, /retrieves each cited edition itself, without credentials or a subscription/);
  assert.match(statement, /Cite an edition of the paper anyone can open/);
  // The client finds the theorem by its locator in the retrieved edition, whose numbering can differ.
  assert.match(statement, /give the theorem locator as that edition numbers it/);
  assert.match(statement, /Cite a paywalled version of record only when the paper has no open edition/);
  // Another work quoting the theorem is not offered as its edition: the review would not establish it.
  assert.doesNotMatch(statement, /attributes it/);
  // The reviewer's rules are unchanged: it still judges only the retrieved edition.
  assert.match(phaseInstructions.review, /Mark the citation unmatched if its edition cannot be established/);
});
