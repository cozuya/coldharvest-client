import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  noveltyHeadline,
  postSolveNoveltyOutputSchema,
  type PostSolveNoveltyOutput,
} from '@coldharvest/contracts/go-v2';
import { outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { LookupUnavailable, pacedReader, politeReader, type LookupReader } from '../src/launch/novelty-http.ts';
import { noveltyDelivery } from '../src/launch/novelty-pending.ts';
import { localNoveltyNoteSchema } from '../src/launch/novelty-repair.ts';
import {
  checkUnreadSources,
  notSourceNote,
  unreadAddresses,
  unreadShape,
  withdrawnNote,
} from '../src/launch/novelty-unread.ts';

// go-v2.68 (Batch F): the shapes the owner's novelty pilot found among the sources checks could not read, on synthetic
// addresses and replies: Zenodo records (some withdrawn), arXiv papers, search pages and service addresses.

type Source = PostSolveNoveltyOutput['sources'][number];
type Gap = PostSolveNoveltyOutput['coverage'][number];
const unreadProof = (url: string, title: string): Source => ({
  url,
  title,
  authors: null,
  year: null,
  relation: 'same_result',
  evidenceKind: 'proof',
  evidence: 'The search result says it settles the question; the page did not open.',
  access: 'blocked',
});
const gap = (url: string | null, detail: string, material = true): Gap => ({
  url,
  kind: 'unavailable',
  material,
  detail,
});
const report = (sources: Source[], coverage: Gap[] = []) =>
  postSolveNoveltyOutputSchema.parse({
    ...outputFixtures().novelty_check,
    verdict: 'no_prior_found',
    summary: 'No earlier record was found.',
    sources,
    coverage,
  });

type Reply = { status?: number; body?: unknown; html?: string; xml?: string; at?: string };
const reader = (replies: Record<string, Reply>) => {
  const calls: string[] = [];
  const read: LookupReader = async (url, options) => {
    calls.push(url.href);
    const reply = replies[url.href];
    if (!reply) throw new LookupUnavailable('HTTP 404.', 404, null, url.hostname);
    if (reply.status && !options.acceptStatus?.includes(reply.status))
      throw new LookupUnavailable(`HTTP ${reply.status}.`, reply.status, null, url.hostname);
    return {
      status: reply.status ?? 200,
      url: new URL(reply.at ?? url.href),
      headers: {},
      body: Buffer.from(reply.html ?? reply.xml ?? JSON.stringify(reply.body)),
    };
  };
  return { read, calls };
};
const noDelay = new Map([['zenodo.org', 0]]);
const check = (
  output: PostSolveNoveltyOutput,
  replies: Record<string, Reply>,
  keys: string[] = [],
  supplied: string[] = []
) => {
  const { read, calls } = reader(replies);
  const announced: string[] = [];
  return checkUnreadSources(
    output,
    {
      read,
      signal: new AbortController().signal,
      crawlDelays: noDelay,
      announce: async () => void announced.push('reading'),
    },
    keys,
    supplied
  ).then((checked) => ({ ...checked, calls, announced }));
};
const unreadOf = (output: PostSolveNoveltyOutput) =>
  noveltyHeadline([{ provider: 'Synthetic', output }]).unread.map(({ url }) => url);

const page = (id: string, files: string[] = []) => ({
  html: `<html><body>${files.map((key) => `<a href="/records/${id}/files/${key}?download=1">${key}</a>`).join('')}</body></html>`,
});
const registry = (doi: string, title: string, date: string) => ({
  ['https://api.datacite.org/dois/' + doi]: {
    body: {
      data: {
        id: doi,
        attributes: {
          titles: [{ title }],
          creators: [{ name: 'Synthetic, A.' }, { name: 'Example, B.' }],
          dates: [{ date, dateType: 'Issued' }],
        },
      },
    },
  },
});
const atom = (entries: { id: string; title: string; published: string }[]) => ({
  xml:
    '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">' +
    entries
      .map(
        ({ id, title, published }) =>
          `<entry><id>http://arxiv.org/abs/${id}v2</id><title>${title}</title><published>${published}T00:00:00Z</published><author><name>Synthetic Author</name></author></entry>`
      )
      .join('') +
    '</feed>',
});

test('go-v2.68 (Batch F): an unread address is a Zenodo record, an arXiv paper, no source at all, or another page', () => {
  const shapes: [string, string][] = [
    ['https://zenodo.org/records/9100001', 'zenodo:9100001'],
    ['https://zenodo.org/record/9100001/files/paper.pdf', 'zenodo:9100001'],
    ['https://doi.org/10.5281/zenodo.9100002', 'zenodo:9100002'],
    ['https://dx.doi.org/10.5281/ZENODO.9100002', 'zenodo:9100002'],
    ['https://zenodo.org/doi/10.5281/zenodo.9100003', 'zenodo:9100003'],
    ['https://arxiv.org/abs/2601.00001v2', 'arxiv:2601.00001'],
    ['https://arxiv.org/pdf/2601.00001', 'arxiv:2601.00001'],
    ['https://export.arxiv.org/abs/math/0601001', 'arxiv:math/0601001'],
    ['https://doi.org/10.48550/arXiv.2601.00002', 'arxiv:2601.00002'],
    ['https://arxiv.org/html/2601.00003', 'arxiv:2601.00003'],
    ['https://arxiv.org/html/2601.00003v2', 'arxiv:2601.00003'],
    // Searches and service addresses: not sources.
    ['https://github.com/example/notes/issues?q=synthetic', 'not_source'],
    ['https://api.semanticscholar.org/', 'not_source'],
    ['https://api.openalex.org/works', 'not_source'],
    ['https://www.semanticscholar.org/search?q=torsion-free', 'not_source'],
    ['https://scholar.google.com/scholar?q=torsion-free', 'not_source'],
    ['https://zenodo.org/search?q=torsion-free', 'not_source'],
    ['https://export.arxiv.org/api/query?search_query=all:torsion', 'not_source'],
    ['https://api.openalex.org/works?search=torsion', 'not_source'],
    ['https://journal.example.edu/', 'not_source'],
    // Specific documents the client leaves as the report gave them.
    ['https://doi.org/10.1006/jsyn.1999.0001', 'other'],
    ['https://www.mathnet.example.ru/php/archive.phtml?wshow=paper&jrnid=sm&paperid=1', 'other'],
    ['https://repository.example.edu/handle/123/456', 'other'],
    ['https://api.crossref.org/works/10.1006/jsyn.1999.0001', 'other'],
    ['https://zenodo.org/communities/synthetic', 'other'],
    // A document's address may carry a query: only a search path or a listing endpoint's search is no source.
    ['https://www.jstor.example.org/stable/1234567?searchText=number', 'other'],
    ['https://zbmath.example.org/?q=an:0123.45678', 'other'],
    ['https://blog.example.net/?s=torsion', 'other'],
    ['https://example.org/search/paper.pdf', 'other'],
    ['https://github.com/example/search', 'other'],
    ['https://theses.example.edu/bitstream/handle/1/2/thesis.pdf?sequence=2', 'other'],
    ['https://papers.example.org/p/paper.pdf?v=8b3d949298ef', 'other'],
    ['https://doi.org/10.1006/jsyn.1996.0162', 'other'],
    ['https://github.com/example/notes/issues/12?q=synthetic', 'other'],
  ];
  for (const [url, expected] of shapes) {
    const shape = unreadShape(url);
    const named = shape.kind === 'zenodo' || shape.kind === 'arxiv' ? shape.kind + ':' + shape.id : shape.kind;
    assert.equal(named, expected, url);
  }
});

test('go-v2.80: a gap in a paper the person supplied stays, even where its record was withdrawn', async () => {
  const output = report([], [gap('https://zenodo.org/records/9100003', 'Pages 41-80 were not given.')]);
  const gone = { 'https://zenodo.org/records/9100003': { status: 410, html: 'Gone' } };
  const checked = await check(output, gone, [], ['https://zenodo.org/records/9100003']);
  assert.deepEqual([checked.output, checked.notes, checked.calls], [output, [], []]);
  assert.deepEqual(unreadOf((await check(output, gone)).output), []);
});

test('go-v2.68 (Batch F): withdrawn records and non-sources leave the unread list; read records are named and stay', async () => {
  const output = report(
    [
      unreadProof('https://zenodo.org/records/9100001', 'Deleted preprint'),
      unreadProof('https://doi.org/10.5281/zenodo.9100002', 'Earlier preprint'),
      unreadProof('https://arxiv.org/abs/2601.00001', 'An arXiv paper'),
      unreadProof('https://doi.org/10.1006/jsyn.1999.0001', 'A paywalled paper'),
      // A readable related source is no unread one, so it is never read again.
      { ...unreadProof('https://zenodo.org/records/9100009', 'Background'), access: 'snippet', relation: 'related' },
    ],
    [
      gap('https://api.semanticscholar.org/', 'The Semantic Scholar API refused the search.'),
      gap('https://github.com/example/notes/issues?q=synthetic', 'The issue search did not load.'),
      gap('https://zenodo.org/records/9100003', 'The Zenodo record that may settle this did not open.'),
      gap(null, 'MathOverflow could not be searched.'),
    ]
  );
  assert.deepEqual(unreadOf(output), [
    'https://zenodo.org/records/9100001',
    'https://doi.org/10.5281/zenodo.9100002',
    'https://arxiv.org/abs/2601.00001',
    'https://doi.org/10.1006/jsyn.1999.0001',
    'https://api.semanticscholar.org/',
    'https://github.com/example/notes/issues?q=synthetic',
    'https://zenodo.org/records/9100003',
  ]);
  const checked = await check(output, {
    'https://zenodo.org/records/9100001': { status: 410, html: 'Gone' },
    'https://zenodo.org/records/9100002': page('9100002', ['preprint.pdf']),
    ...registry('10.5281/zenodo.9100002', 'An earlier preprint', '2024-03-01'),
    'https://zenodo.org/records/9100003': { status: 410, html: 'Gone' },
    'https://export.arxiv.org/api/query?id_list=2601.00001&max_results=1': atom([
      { id: '2601.00001', title: 'An arXiv paper', published: '2026-01-02' },
    ]),
  });
  // Each record is read once: a Zenodo record from its page (never Zenodo's record API), arXiv through its API.
  assert.deepEqual(checked.calls.toSorted(), [
    'https://api.datacite.org/dois/10.5281/zenodo.9100001',
    'https://api.datacite.org/dois/10.5281/zenodo.9100002',
    'https://api.datacite.org/dois/10.5281/zenodo.9100003',
    'https://export.arxiv.org/api/query?id_list=2601.00001&max_results=1',
    'https://zenodo.org/records/9100001',
    'https://zenodo.org/records/9100002',
    'https://zenodo.org/records/9100003',
  ]);
  assert.deepEqual(checked.announced, ['reading']);
  // What is left unread: the records the client read but did not compare, and a page the client cannot read.
  assert.deepEqual(unreadOf(checked.output), [
    'https://doi.org/10.5281/zenodo.9100002',
    'https://arxiv.org/abs/2601.00001',
    'https://doi.org/10.1006/jsyn.1999.0001',
  ]);
  const [withdrawn, earlier, arxiv, paywalled, background] = checked.output.sources;
  assert.deepEqual(withdrawn, {
    ...output.sources[0],
    title: 'Deleted preprint (withdrawn: no longer exists)',
    access: 'unavailable',
    evidenceKind: 'context',
    relation: 'related',
  });
  assert.deepEqual([earlier, arxiv, paywalled, background], output.sources.slice(1));
  assert.deepEqual(checked.output.coverage, [
    { ...output.coverage[0], url: null },
    { ...output.coverage[1], url: null },
    {
      ...output.coverage[2],
      url: null,
      material: false,
      detail:
        'No longer exists: https://zenodo.org/records/9100003 (Zenodo answers 410 Gone: deleted or withdrawn). The Zenodo record that may settle this did not open.',
    },
    output.coverage[3],
  ]);
  // The headline names the withdrawn record among the related work, never as unread.
  const headline = noveltyHeadline([{ provider: 'Synthetic', output: checked.output }]);
  assert.ok(headline.related.some(({ title }) => title === 'Deleted preprint (withdrawn: no longer exists)'));
  assert.deepEqual(checked.notes, [
    withdrawnNote('https://zenodo.org/records/9100001'),
    'DataCite lists https://doi.org/10.5281/zenodo.9100002 as "An earlier preprint" by Synthetic, A.; Example, B., dated 2024-03-01; Zenodo names its files preprint.pdf. This is registry metadata; the client did not compare the work with this result.',
    'https://arxiv.org/abs/2601.00001: the arXiv API lists the latest version of arXiv 2601.00001 as "An arXiv paper" by Synthetic Author, first posted 2026-01-02. The client did not compare it with this result.',
    notSourceNote('https://api.semanticscholar.org/'),
    notSourceNote('https://github.com/example/notes/issues?q=synthetic'),
    withdrawnNote('https://zenodo.org/records/9100003'),
  ]);
});

test('go-v2.68 (Batch F): an address that could not be read again stays as the report gave it', async () => {
  const output = report([
    unreadProof('https://zenodo.org/records/9100001', 'A record'),
    unreadProof('https://arxiv.org/abs/2601.00001', 'A paper'),
  ]);
  // Zenodo is busy and arXiv is down: nothing changes, nothing is said.
  const failed = await check(output, {
    'https://zenodo.org/records/9100001': { status: 429 },
    'https://export.arxiv.org/api/query?id_list=2601.00001&max_results=1': { status: 503 },
  });
  assert.deepEqual(failed.output, output);
  assert.deepEqual(failed.notes, []);
  // A listed record whose registry entry cannot be read is not named; arXiv without that entry names nothing.
  const unnamed = await check(output, {
    'https://zenodo.org/records/9100001': page('9100001'),
    'https://export.arxiv.org/api/query?id_list=2601.00001&max_results=1': atom([]),
  });
  assert.deepEqual(unnamed.output, output);
  assert.deepEqual(unnamed.notes, []);
  // Nothing to read: no request and no announcement.
  const quiet = await check(report([unreadProof('https://doi.org/10.1006/jsyn.1999.0001', 'Paywalled')]), {});
  assert.deepEqual([quiet.calls, quiet.announced, quiet.notes], [[], [], []]);
});

test('go-v2.68 (Batch F): the target’s own source is never read again, and at most three Zenodo records are', async () => {
  const output = report(
    ['9100001', '9100002', '9100003', '9100004', '9100005'].map((id) =>
      unreadProof('https://zenodo.org/records/' + id, 'Record ' + id)
    )
  );
  const own = 'recorded:url:https://zenodo.org/records/9100001';
  const replies = Object.fromEntries(
    ['9100001', '9100002', '9100003', '9100004', '9100005'].map((id) => [
      'https://zenodo.org/records/' + id,
      { status: 410, html: 'Gone' },
    ])
  );
  const { calls, output: checked } = await check(output, replies, [own]);
  assert.deepEqual(calls, [
    'https://api.datacite.org/dois/10.5281/zenodo.9100002',
    'https://zenodo.org/records/9100002',
    'https://api.datacite.org/dois/10.5281/zenodo.9100003',
    'https://zenodo.org/records/9100003',
    'https://api.datacite.org/dois/10.5281/zenodo.9100004',
    'https://zenodo.org/records/9100004',
  ]);
  assert.deepEqual(unreadOf(checked), ['https://zenodo.org/records/9100001', 'https://zenodo.org/records/9100005']);
});

test('go-v2.68 (Batch F): an abandoned check stops while it waits for Zenodo', async () => {
  const output = report([
    unreadProof('https://zenodo.org/records/9100001', 'A'),
    unreadProof('https://zenodo.org/records/9100002', 'B'),
  ]);
  const stop = new AbortController();
  const { read } = reader({
    'https://zenodo.org/records/9100001': { status: 410, html: 'Gone' },
    'https://zenodo.org/records/9100002': { status: 410, html: 'Gone' },
  });
  const pending = checkUnreadSources(output, {
    read: async (url, options) => {
      const reply = await read(url, options);
      stop.abort();
      return reply;
    },
    signal: stop.signal,
    crawlDelays: new Map([['zenodo.org', 60_000]]),
  });
  await assert.rejects(pending, { name: 'AbortError' });
});

test('go-v2.68 (Batch F): a delivered report says what the client found, in its summary', async () => {
  const output = report(
    [unreadProof('https://zenodo.org/records/9100001', 'Deleted preprint')],
    [gap('https://api.semanticscholar.org/', 'The Semantic Scholar API refused the search.')]
  );
  const { read } = reader({ 'https://zenodo.org/records/9100001': { status: 410, html: 'Gone' } });
  const adjustments: string[] = [];
  const delivery = await noveltyDelivery(
    'anthropic',
    'subscription',
    null,
    null,
    null,
    [],
    output,
    [],
    [],
    (note) => void adjustments.push(note.kind),
    { read, signal: new AbortController().signal, crawlDelays: noDelay }
  );
  assert.equal(
    delivery.output!.summary,
    'No earlier record was found.\n\n' +
      withdrawnNote('https://zenodo.org/records/9100001') +
      ' ' +
      notSourceNote('https://api.semanticscholar.org/')
  );
  assert.deepEqual(unreadOf(delivery.output!), []);
  assert.deepEqual(adjustments, []);
});

test('go-v2.68 (Batch F): a 410 counts only at a record page, and a host that asks for a pause is asked no more', async () => {
  const output = report([
    unreadProof('https://zenodo.org/records/9100001', 'A'),
    unreadProof('https://zenodo.org/records/9100002', 'B'),
  ]);
  // Zenodo redirected the record elsewhere, which answered 410: no withdrawal of this record. Then it asked for a pause.
  const {
    output: checked,
    calls,
    notes,
  } = await check(output, {
    'https://zenodo.org/records/9100001': { status: 410, at: 'https://zenodo.org/communities/elsewhere', html: 'Gone' },
    'https://zenodo.org/records/9100002': { status: 429 },
  });
  assert.deepEqual([checked, notes], [output, []]);
  assert.deepEqual(calls, [
    'https://api.datacite.org/dois/10.5281/zenodo.9100001',
    'https://zenodo.org/records/9100001',
    'https://api.datacite.org/dois/10.5281/zenodo.9100002',
    'https://zenodo.org/records/9100002',
  ]);
  const throttled = await check(
    report([
      unreadProof('https://zenodo.org/records/9100001', 'A'),
      unreadProof('https://zenodo.org/records/9100002', 'B'),
    ]),
    { 'https://zenodo.org/records/9100001': { status: 429 }, 'https://zenodo.org/records/9100002': { status: 410 } }
  );
  assert.deepEqual(throttled.calls, [
    'https://api.datacite.org/dois/10.5281/zenodo.9100001',
    'https://zenodo.org/records/9100001',
    'https://api.datacite.org/dois/10.5281/zenodo.9100002',
  ]);
  assert.deepEqual(throttled.notes, []);
  // Another record's 410 counts once DataCite lists it as a version of this one.
  const version = await check(report([unreadProof('https://doi.org/10.5281/zenodo.9100001', 'A concept')]), {
    'https://api.datacite.org/dois/10.5281/zenodo.9100001': {
      body: {
        data: {
          id: '10.5281/zenodo.9100001',
          attributes: {
            titles: [{ title: 'A concept' }],
            relatedIdentifiers: [
              { relatedIdentifier: '10.5281/zenodo.9100002', relatedIdentifierType: 'DOI', relationType: 'HasVersion' },
            ],
          },
        },
      },
    },
    'https://zenodo.org/records/9100001': { status: 410, at: 'https://zenodo.org/records/9100002', html: 'Gone' },
  });
  assert.deepEqual(version.notes, [withdrawnNote('https://doi.org/10.5281/zenodo.9100001')]);
});

test('go-v2.68 (Batch F): a host’s pause asked in one lane holds for the other', async () => {
  const { read, calls } = reader({
    'https://zenodo.org/records/9100001': { status: 429 },
    'https://zenodo.org/records/9100002': { status: 410, html: 'Gone' },
  });
  const shared = politeReader(read, new Map([['zenodo.org', 30]]));
  const signal = new AbortController().signal;
  const lanes = await Promise.all(
    ['9100001', '9100002'].map((id) =>
      checkUnreadSources(report([unreadProof('https://zenodo.org/records/' + id, id)]), { read: shared, signal })
    )
  );
  assert.deepEqual(
    calls.filter((url) => url.startsWith('https://zenodo.org/')),
    ['https://zenodo.org/records/9100001']
  );
  assert.deepEqual(
    lanes.map(({ notes }) => notes),
    [[], []]
  );
});

test('go-v2.68 (Batch F): checks that share a reader share Zenodo’s pace (two lanes at once)', async () => {
  const log: { url: string; start: number; end: number }[] = [];
  const { read } = reader({
    'https://zenodo.org/records/9100001': { status: 410, html: 'Gone' },
    'https://zenodo.org/records/9100002': { status: 410, html: 'Gone' },
  });
  const shared = pacedReader(
    async (url, options) => {
      const start = performance.now();
      const reply = await read(url, options);
      log.push({ url: url.href, start, end: performance.now() });
      return reply;
    },
    new Map([['zenodo.org', 80]])
  );
  const signal = new AbortController().signal;
  const lanes = await Promise.all(
    ['9100001', '9100002'].map((id) =>
      checkUnreadSources(report([unreadProof('https://zenodo.org/records/' + id, id)]), { read: shared, signal })
    )
  );
  assert.deepEqual(
    lanes.map(({ output }) => unreadOf(output)),
    [[], []]
  );
  assert.equal(log.length, 2);
  assert.ok(log[1]!.start - log[0]!.end >= 75, JSON.stringify(log));
});

test('go-v2.68 (Batch F): a report at its byte limit still loses a withdrawn record from the unread list', async () => {
  const filler = (n: number): Source => ({
    url: 'https://example.org/background/' + n,
    title: 'Background ' + n,
    authors: null,
    year: null,
    relation: 'related',
    evidenceKind: 'context',
    evidence: 'x'.repeat(2000),
    access: 'full_text',
  });
  const sources = [unreadProof('https://zenodo.org/records/9100001', 'Deleted preprint'), ...[1, 2, 3].map(filler)];
  const coverage: Gap[] = [];
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const draft = () => ({
    ...outputFixtures().novelty_check,
    verdict: 'no_prior_found' as const,
    summary: 'No earlier record was found.',
    sources,
    coverage,
  });
  while (bytes(draft()) < 64 * 1024 - 2200) {
    if (sources.length < 24) sources.push(filler(sources.length));
    else coverage.push(gap(null, 'y'.repeat(2000), false));
  }
  coverage.push(gap(null, 'z', false));
  coverage.at(-1)!.detail = 'z'.repeat(64 * 1024 - 2 - bytes(draft()) + 1);
  const output = report(sources, coverage);
  assert.ok(bytes(output) >= 64 * 1024 - 2 && bytes(output) <= 64 * 1024, String(bytes(output)));
  const checked = await check(output, { 'https://zenodo.org/records/9100001': { status: 410, html: 'Gone' } });
  // The full change does not fit; the relation alone takes the record off the list, and the note says why.
  assert.deepEqual(checked.output.sources[0], { ...output.sources[0], relation: 'related' });
  assert.deepEqual(unreadOf(checked.output), []);
  assert.deepEqual(checked.notes, [withdrawnNote('https://zenodo.org/records/9100001')]);
});

test('go-v2.68 (Batch F): notes that fit neither the summary nor the local record are cut to the record’s limit', async () => {
  const urls = Array.from(
    { length: 12 },
    (_, n) => 'https://github.com/example/notes/issues?q=' + String(n).padEnd(950, 'q')
  );
  const output = report(
    [],
    urls.map((url) => gap(url, 'The issue search did not load.'))
  );
  const full = { ...output, summary: 's'.repeat(6000) };
  const notes: string[] = [];
  const delivery = await noveltyDelivery(
    'anthropic',
    'subscription',
    null,
    null,
    null,
    [],
    full,
    [],
    [],
    (note) => {
      localNoveltyNoteSchema.parse(note);
      notes.push(note.kind === 'proof' ? '' : note.note);
    },
    { read: reader({}).read, signal: new AbortController().signal, crawlDelays: noDelay }
  );
  assert.equal(delivery.output!.summary, full.summary);
  assert.deepEqual(unreadOf(delivery.output!), []);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.length, 12_000);
  assert.ok(notes[0]!.startsWith(notSourceNote(urls[0]!)) && notes[0]!.endsWith('…'));
});

test('go-v2.68 (Batch F): a report’s unread addresses are read even when another of its sources was found', () => {
  const found = report([
    { ...unreadProof('https://example.org/proof', 'A readable proof'), access: 'full_text' },
    unreadProof('https://zenodo.org/records/9100001', 'A record'),
  ]);
  assert.deepEqual(unreadOf(found), []);
  assert.deepEqual(unreadAddresses(found), ['https://zenodo.org/records/9100001']);
  assert.deepEqual(unreadAddresses(found, ['recorded:url:https://zenodo.org/records/9100001']), []);
  // The target's own record under its DOI address.
  assert.deepEqual(unreadAddresses(found, ['recorded:doi:10.5281/zenodo.9100001']), []);
});

test('a shared reader reopens each rate-limited host when its bounded pause expires', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-10T10:00:00Z') });
  const url = new URL('https://example.org/paper');
  const options = { maxBytes: 100, signal: new AbortController().signal, accept: 'text/plain' };
  for (const [retryAfter, ms] of [
    ['1', 1000],
    [null, 60_000],
    ['invalid', 60_000],
    ['-1', 60_000],
    ['3600', 900_000],
    ['date', 5000],
  ] as const) {
    let calls = 0;
    const header = retryAfter === 'date' ? new Date(Date.now() + ms).toUTCString() : retryAfter;
    const read = politeReader(async (url) => {
      if (++calls === 1) throw new LookupUnavailable('wait', header === null ? 429 : 503, header);
      return { url, status: 200, headers: {}, body: Buffer.alloc(0) };
    });
    await assert.rejects(read(url, options), /wait/);
    t.mock.timers.tick(ms - 1);
    await assert.rejects(read(url, options), /Rate limited/);
    assert.equal(calls, 1);
    t.mock.timers.tick(1);
    assert.equal((await politeReader(read)(url, options)).status, 200);
    assert.equal(calls, 2);
  }
});
