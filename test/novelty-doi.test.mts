import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { noveltyLookupSchema } from '@coldharvest/contracts/go-v2';
import {
  addressDoi,
  dataCiteSearch,
  doiMetadataCandidates,
  doiMetadataClaim,
  doiMetadataLookups,
  zenodoWithdrawn,
} from '../src/launch/novelty-doi.ts';
import { LookupUnavailable, pacedReader, type LookupReader } from '../src/launch/novelty-http.ts';
import type { LookupContext, LookupRecord } from '../src/launch/novelty-scholarly.ts';

// go-v2.66 (Batch D1): a high-relevance DOI's registry metadata, read from synthetic DataCite replies and Zenodo record
// pages (go-v2.68, Batch F: Zenodo's robots.txt disallows its `/api` but for a record's files).

const source = (url: string, sourceId: string | null = null) => ({
  url,
  title: 'Synthetic source',
  locator: null,
  role: 'related' as const,
  sourceId,
});
const context = (leads: { url: string; kind: 'material_lead' | 'supporting' }[] = []) =>
  ({
    attempt: {
      problem: {
        title: 'Kourovka Notebook 20.35',
        statement: 'Is every torsion-free group with algebraic images cyclic in each finite dimension?',
        sources: [{ ...source('https://doi.org/10.1000/catalog-source'), role: 'original' as const }],
      },
    },
    claim: { statement: 'A torsion-free group whose algebraic images are cyclic in every finite dimension.' },
    screeningLeads: leads.map(({ url, kind }) => ({ source: source(url), locator: null, kind })),
  }) as unknown as LookupContext;
const searchRow = (service: LookupRecord['service'], query: string, hits: [string, string][]): LookupRecord => ({
  service,
  query,
  hits: hits.length,
  results: hits.map(([title, url]) => ({ title, url, detail: null })),
  limitation: null,
});

test('go-v2.66 (Batch D1): a DOI is read from doi.org, a stated DOI and a Zenodo record address', () => {
  assert.equal(addressDoi('https://doi.org/10.5281/ZENODO.7000001'), '10.5281/zenodo.7000001');
  assert.equal(addressDoi('https://dx.doi.org/10.1234/a%28b%29'), '10.1234/a(b)');
  assert.equal(addressDoi('doi: 10.6084/m9.figshare.1'), '10.6084/m9.figshare.1');
  assert.equal(addressDoi('https://zenodo.org/records/7000002/files/paper.pdf'), '10.5281/zenodo.7000002');
  assert.equal(addressDoi('https://zenodo.org/api/records/7'), '10.5281/zenodo.7');
  assert.equal(addressDoi('https://zenodo.org/doi/10.5281/zenodo.7000001'), '10.5281/zenodo.7000001');
  for (const other of ['https://example.org/10.1234/x', 'https://zenodo.org/communities/x', 'not a url', null])
    assert.equal(addressDoi(other), null);
});

test('go-v2.66 (Batch D1): the supplied paper, then the leads, then relevant search results; at most three', () => {
  const records = [
    searchRow('OpenAlex', 'Kourovka Notebook 20.35', [
      ['Unrelated survey of rings', 'https://doi.org/10.1000/unrelated'],
      ['Algebraic images of a torsion-free group', 'https://doi.org/10.5281/zenodo.1'],
      ['Cyclic algebraic images of torsion-free groups in finite dimension', 'https://doi.org/10.1000/strong'],
      ['The arXiv copy: torsion-free group algebraic images', 'https://doi.org/10.48550/arXiv.2601.00001'],
    ]),
    // A catalog source's citation lookup names works citing the target's source, not this result's earlier work.
    searchRow('OpenAlex', 'Works citing W1 (10.1000/catalog-source)', [
      ['Torsion-free group algebraic images cyclic dimension', 'https://doi.org/10.1000/citing'],
    ]),
    searchRow('Semantic Scholar', 'torsion-free algebraic images', [
      ['Torsion-free group images', 'https://doi.org/10.1000/catalog-source'],
    ]),
  ];
  assert.deepEqual(doiMetadataCandidates(context(), records), ['10.1000/strong', '10.5281/zenodo.1']);
  assert.deepEqual(
    doiMetadataCandidates(
      context([
        { url: 'https://zenodo.org/records/9', kind: 'material_lead' },
        { url: 'https://example.org/no-doi', kind: 'supporting' },
      ]),
      records,
      '10.7777/Supplied'
    ),
    ['10.7777/supplied', '10.5281/zenodo.9', '10.1000/strong']
  );
});

test('go-v2.68 (Batch F): an address an earlier check could not read comes after the supplied paper, before the leads', () => {
  assert.deepEqual(
    doiMetadataCandidates(
      context([{ url: 'https://zenodo.org/records/9', kind: 'material_lead' }]),
      [],
      '10.7777/Supplied',
      ['https://zenodo.org/records/5', 'https://example.org/search?q=x', 'https://doi.org/10.5281/zenodo.6']
    ),
    ['10.7777/supplied', '10.5281/zenodo.5', '10.5281/zenodo.6']
  );
  // The target's own source is never earlier work, whoever could not read it.
  assert.deepEqual(doiMetadataCandidates(context(), [], undefined, ['https://doi.org/10.1000/catalog-source']), []);
});

type Reply = { status?: number; body?: unknown; html?: string; at?: string };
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
      body: Buffer.from(reply.html ?? JSON.stringify(reply.body)),
    };
  };
  return { read, calls };
};
const datacite = (doi: string, attributes: Record<string, unknown>) => ({
  ['https://api.datacite.org/dois/' + doi]: { body: { data: { id: doi, attributes } } },
});
// A concept's page is its latest version's (Zenodo redirects), linking that version's files.
const conceptPage = {
  'https://zenodo.org/records/7000001': {
    at: 'https://zenodo.org/records/7000002',
    html:
      '<!doctype html><html><body><h1>A counterexample in dimension four</h1>' +
      '<a href="/records/7000002/files/notes.txt?download=1">notes.txt</a>' +
      '<a href="https://zenodo.org/records/7000002/files/Counterexample%20v3.pdf?download=1">Counterexample v3.pdf</a>' +
      '<a href="/records/7000099/files/other.pdf">another record</a></body></html>',
  },
};
const conceptRegistry = datacite('10.5281/zenodo.7000001', {
  titles: [{ title: 'A counterexample in dimension four' }],
  creators: [{ givenName: 'A.', familyName: 'Author' }],
  dates: [{ date: '2026-12-15', dateType: 'Issued' }],
  descriptions: [{ description: 'We give a negative answer in dimension four.', descriptionType: 'Abstract' }],
  version: 'v3',
  relatedIdentifiers: [
    { relatedIdentifier: '10.5281/zenodo.7000002', relatedIdentifierType: 'DOI', relationType: 'HasVersion' },
  ],
});
const lookup = async (doi: string, replies: Record<string, Reply>) => {
  const { read, calls } = reader(replies);
  const signal = new AbortController().signal;
  const rows = await doiMetadataLookups(context(), [], read, signal, new AbortController().signal, doi);
  for (const row of rows) noveltyLookupSchema.parse(row);
  return { rows, calls };
};

test('go-v2.68 (Batch F): a Zenodo concept DOI is read from DataCite and the record page, never Zenodo’s record API', async () => {
  const { rows, calls } = await lookup('10.5281/zenodo.7000001', { ...conceptRegistry, ...conceptPage });
  assert.deepEqual(calls, [
    'https://api.datacite.org/dois/10.5281/zenodo.7000001',
    'https://zenodo.org/records/7000001',
  ]);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row!.service, 'DOI metadata');
  assert.equal(row!.query, 'DOI 10.5281/zenodo.7000001');
  assert.equal(row!.limitation, null);
  assert.equal(row!.results[0]!.title, 'A counterexample in dimension four');
  // The PDF the page links, read through the files API that Zenodo's robots.txt allows.
  assert.equal(row!.results[0]!.url, 'https://zenodo.org/api/records/7000002/files/Counterexample%20v3.pdf/content');
  const detail = row!.results[0]!.detail!;
  assert.ok(detail.startsWith(doiMetadataClaim + ' From DataCite and the Zenodo record page.'), detail);
  assert.match(detail, /The concept DOI resolves to version DOI 10\.5281\/zenodo\.7000002\./);
  assert.match(detail, /Authors: A\. Author\./);
  assert.match(detail, /Dated 2026-12-15\./);
  assert.match(detail, /DOI address: https:\/\/doi\.org\/10\.5281\/zenodo\.7000002\./);
  assert.match(detail, /Abstract: We give a negative answer in dimension four\.$/);
});

test('go-v2.68 (Batch F): a Zenodo record whose page answers 410 Gone is named withdrawn, with DataCite’s metadata', async () => {
  const { rows } = await lookup('10.5281/zenodo.7000001', {
    ...conceptRegistry,
    // DataCite still answers for a deleted record; only Zenodo's page says it is gone.
    'https://zenodo.org/records/7000001': { status: 410, html: '<p>Gone</p>' },
  });
  const [hit] = rows[0]!.results;
  assert.equal(hit!.title, 'A counterexample in dimension four');
  assert.equal(hit!.url, 'https://doi.org/10.5281/zenodo.7000001');
  assert.ok(hit!.detail!.includes(zenodoWithdrawn), hit!.detail!);
  assert.doesNotMatch(hit!.detail!, /Full text|resolves to/);
  assert.equal(rows[0]!.limitation, null);
});

test('go-v2.68 (Batch F): a page that links no file has its file list read; only a PDF is called the full text', async () => {
  const page = (files: string[]) => ({
    'https://zenodo.org/records/7': { html: '<html><body><p>Files are listed below.</p></body></html>' },
    'https://zenodo.org/api/records/7/files': { body: { entries: files.map((key) => ({ key })) } },
  });
  const pdf = await lookup('10.5281/zenodo.7', page(['data.csv', 'paper.pdf']));
  assert.deepEqual(pdf.calls.slice(1), ['https://zenodo.org/records/7', 'https://zenodo.org/api/records/7/files']);
  assert.equal(pdf.rows[0]!.results[0]!.url, 'https://zenodo.org/api/records/7/files/paper.pdf/content');
  assert.ok(pdf.rows[0]!.results[0]!.detail!.startsWith(doiMetadataClaim + ' From the Zenodo record page.'));
  const data = await lookup('10.5281/zenodo.7', page(['data.csv']));
  assert.equal(data.rows[0]!.results[0]!.url, 'https://zenodo.org/records/7');
  assert.doesNotMatch(data.rows[0]!.results[0]!.detail!, /Full text/);
  // The file list failed: the record page stands, naming no file, and the row says why.
  const failed = await lookup('10.5281/zenodo.7', {
    'https://zenodo.org/records/7': page([])['https://zenodo.org/records/7'],
    'https://zenodo.org/api/records/7/files': { status: 503 },
  });
  assert.equal(failed.rows[0]!.results[0]!.url, 'https://zenodo.org/records/7');
  assert.equal(failed.rows[0]!.limitation, 'The Zenodo file list could not be read: HTTP 503.');
  const malformed = await lookup('10.5281/zenodo.7', {
    'https://zenodo.org/records/7': page([])['https://zenodo.org/records/7'],
    'https://zenodo.org/api/records/7/files': { body: { entries: 'unexpected' } },
  });
  assert.equal(malformed.rows[0]!.limitation, 'The Zenodo file list could not be read: Unrecognized response format.');
  // The record has no file list (404): nothing is missing.
  const unlisted = await lookup('10.5281/zenodo.7', {
    'https://zenodo.org/records/7': page([])['https://zenodo.org/records/7'],
  });
  assert.equal(unlisted.rows[0]!.results[0]!.url, 'https://zenodo.org/records/7');
  assert.equal(unlisted.rows[0]!.limitation, null);
});

test('go-v2.66 (Batch D1): a failed fetch leaves a visible gap; neither answering leaves an empty row', async () => {
  // The registry is down: Zenodo's page still answers, and the row says what could not be read.
  const registryDown = await lookup('10.5281/zenodo.7000001', {
    'https://api.datacite.org/dois/10.5281/zenodo.7000001': { status: 503 },
    'https://zenodo.org/records/7000001': { html: '<a href="/records/7000001/files/a.pdf">a.pdf</a>' },
  });
  assert.equal(registryDown.rows[0]!.limitation, 'DataCite metadata could not be read: HTTP 503.');
  assert.ok(registryDown.rows[0]!.results[0]!.detail!.startsWith(doiMetadataClaim + ' From the Zenodo record page.'));
  assert.equal(registryDown.rows[0]!.results[0]!.title, 'DOI 10.5281/zenodo.7000001');
  // Without DataCite's list of versions, a page that shows another record is no evidence of this one.
  const unverified = await lookup('10.5281/zenodo.7000001', {
    'https://api.datacite.org/dois/10.5281/zenodo.7000001': { status: 503 },
    ...conceptPage,
  });
  assert.deepEqual(unverified.rows[0]!.results, []);
  assert.equal(
    unverified.rows[0]!.limitation,
    'DataCite metadata could not be read: HTTP 503. The Zenodo record page could not be read: The Zenodo record page showed another record, which DataCite does not list as its version.'
  );
  const unlisted = await lookup('10.5281/zenodo.7000001', {
    ...datacite('10.5281/zenodo.7000001', { titles: [{ title: 'A counterexample in dimension four' }] }),
    'https://zenodo.org/records/7000001': { status: 410, at: 'https://zenodo.org/records/7000099', html: 'Gone' },
  });
  assert.doesNotMatch(unlisted.rows[0]!.results[0]!.detail!, /410/);
  assert.match(unlisted.rows[0]!.limitation!, /showed another record/);
  // Neither answers: an empty row with both gaps, never a guessed result.
  const none = await lookup('10.5281/zenodo.7000001', {
    'https://api.datacite.org/dois/10.5281/zenodo.7000001': { status: 503 },
    'https://zenodo.org/records/7000001': { status: 429 },
  });
  assert.deepEqual(none.rows[0]!.results, []);
  assert.equal(
    none.rows[0]!.limitation,
    'DataCite metadata could not be read: HTTP 503. The Zenodo record page could not be read: HTTP 429.'
  );
});

test('go-v2.66 (Batch D1): another registry DOI reads DataCite alone; a DOI DataCite does not hold has no row', async () => {
  const { rows, calls } = await lookup('10.6084/m9.figshare.1', {
    ...datacite('10.6084/m9.figshare.1', {
      titles: [{ title: 'Data for a bound' }],
      creators: [{ name: 'Synthetic, B.' }],
      publicationYear: 2025,
      descriptions: [{ description: 'Shows that a < b for every <i> index.', descriptionType: 'Abstract' }],
      version: '2',
      url: 'https://figshare.com/articles/1',
    }),
  });
  assert.deepEqual(calls, ['https://api.datacite.org/dois/10.6084/m9.figshare.1']);
  assert.equal(rows[0]!.results[0]!.url, 'https://figshare.com/articles/1');
  const detail = rows[0]!.results[0]!.detail!;
  assert.match(detail, /From DataCite\. Version 2\. Authors: Synthetic, B\.\. Dated 2025\./);
  assert.match(detail, /DOI address: https:\/\/doi\.org\/10\.6084\/m9\.figshare\.1\./);
  // DataCite's plain text is kept as it is.
  assert.match(detail, /Abstract: Shows that a < b for every <i> index\.$/);
  assert.deepEqual((await lookup('10.1000/crossref-only', {})).rows, []);
});

test('go-v2.66 (Batch D1): a lead’s recorded DOI comes before a Zenodo address; the target’s recorded DOI is excluded', () => {
  const leads = context();
  (leads as { screeningLeads: unknown[] }).screeningLeads = [
    { source: source('https://zenodo.org/records/5', '10.1000/Journal'), locator: null, kind: 'material_lead' },
    { source: source('https://zenodo.org/records/6', '10.1000/catalog-source'), locator: null, kind: 'supporting' },
  ];
  assert.deepEqual(doiMetadataCandidates(leads, []), ['10.1000/journal']);
});

test('go-v2.66 (Batch D1): a page that moved elsewhere, an unrecognized reply and a missing record are no evidence', async () => {
  // Zenodo's page moved to an address that is no record: DataCite's record stands alone, and the row says so.
  const moved = await lookup('10.5281/zenodo.7000001', {
    ...datacite('10.5281/zenodo.7000001', { titles: [{ title: 'The requested work' }] }),
    'https://zenodo.org/records/7000001': { at: 'https://zenodo.org/communities/elsewhere', html: '<p>Elsewhere</p>' },
  });
  assert.equal(moved.rows[0]!.results[0]!.title, 'The requested work');
  assert.ok(moved.rows[0]!.results[0]!.detail!.startsWith(doiMetadataClaim + ' From DataCite.'));
  assert.equal(
    moved.rows[0]!.limitation,
    'The Zenodo record page could not be read: The Zenodo record page moved to an unrecognized address.'
  );
  // DataCite answers without a record, or with another DOI's: a limitation, never a hit.
  for (const body of [{}, { data: { id: '10.1000/other', attributes: { titles: [{ title: 'Other' }] } } }]) {
    const { rows } = await lookup('10.6084/m9.figshare.1', {
      'https://api.datacite.org/dois/10.6084/m9.figshare.1': { body },
    });
    assert.deepEqual(rows[0]!.results, []);
    assert.equal(rows[0]!.limitation, 'DataCite metadata could not be read: Unrecognized response format.');
  }
  // Neither DataCite nor Zenodo holds a Zenodo-shaped DOI: no row, as for any DOI DataCite does not hold.
  assert.deepEqual((await lookup('10.5281/zenodo.404', {})).rows, []);
});

test('go-v2.68 (Batch F): Zenodo is asked one request at a time, at its crawl delay; other hosts at once', async () => {
  const log: { host: string; start: number; end: number }[] = [];
  const slow: LookupReader = async (url) => {
    const start = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 20));
    log.push({ host: url.hostname, start, end: performance.now() });
    return { status: 200, url, headers: {}, body: Buffer.from('') };
  };
  const read = pacedReader(slow, new Map([['zenodo.org', 80]]));
  const signal = new AbortController().signal;
  const options = { accept: 'text/html', maxBytes: 1024, signal };
  await Promise.all([
    read(new URL('https://zenodo.org/records/1'), options),
    read(new URL('https://www.zenodo.org/records/2'), options),
    read(new URL('https://api.datacite.org/dois/x'), options),
  ]);
  const zenodo = log.filter(({ host }) => host.endsWith('zenodo.org'));
  assert.equal(zenodo.length, 2);
  assert.ok(zenodo[1]!.start - zenodo[0]!.end >= 75, JSON.stringify(log));
  // DataCite was read while Zenodo's first request was still open.
  assert.ok(log.find(({ host }) => host === 'api.datacite.org')!.start < zenodo[0]!.end);
  // A wait ends when the lookup is abandoned.
  const abandoned = new AbortController();
  const first = read(new URL('https://zenodo.org/records/3'), { ...options, signal: abandoned.signal });
  const second = read(new URL('https://zenodo.org/records/4'), { ...options, signal: abandoned.signal });
  await first;
  abandoned.abort();
  await assert.rejects(second, { name: 'AbortError' });
});

const jsonReply = (url: URL, payload: unknown) => ({
  url,
  status: 200,
  headers: {},
  body: Buffer.from(JSON.stringify(payload)),
});

test('DataCite CH-143476 finds six Zenodo records by source authors and retains both dates', async (t) => {
  const fixture = JSON.parse(
    await readFile(new URL('./fixtures/novelty-lookups/datacite-ch-143476.json', import.meta.url), 'utf8')
  );
  const requests: URL[] = [];
  const read: LookupReader = async (url) => {
    requests.push(url);
    const query = url.searchParams.get('query');
    if (!query) return jsonReply(url, fixture.paper);
    if (query.startsWith('titles.title:(')) return jsonReply(url, { data: [fixture.paper.data] });
    return jsonReply(url, fixture[query] ?? { data: [] });
  };
  const row = noveltyLookupSchema.parse(
    await dataCiteSearch('Equilibrium', 'Is it asymptotically stable?', read, t.signal, [
      source('https://example.org/'),
      { ...source('https://arxiv.org/abs/2307.00846v2'), title: null },
      source('https://doi.org/10.1000/ignored'),
    ])
  );
  assert.equal(requests.shift()?.href, 'https://api.datacite.org/dois/10.48550/arXiv.2307.00846');
  assert.ok(
    requests.every((url) => url.searchParams.get('sort') === '-created' && url.searchParams.get('page[size]') === '6')
  );
  assert.deepEqual(
    requests.slice(0, 3).map((url) => url.searchParams.get('query')),
    [
      'descriptions.description:("Agbo Bidi" AND Almeida)',
      'titles.title:(stabilization AND populations)',
      'descriptions.description:(Almeida AND Coron)',
    ]
  );
  assert.equal(row.hits, 1);
  assert.equal(row.results[0]?.url, 'https://doi.org/10.5281/zenodo.000005');
  assert.equal(
    row.results[0]?.detail,
    '2026-12-01 to 2026-12-06. We answer the question of Agbo Bidi, Almeida and Coron.'
  );
});

test('DataCite uses known authors and source title without fetching and gives new leads the first 16 places', async (t) => {
  const sources = [{ ...source('https://doi.org/10.1000/known'), title: 'Dynamics of synchronization' }];
  const queries: string[] = [];
  const read: LookupReader = async (url) => {
    const query = url.searchParams.get('query')!;
    const n = queries.push(query);
    if (n === 1) await new Promise((resolve) => setImmediate(resolve));
    return jsonReply(url, {
      data: Array.from({ length: 6 }, (_, i) => ({
        id: '10.1000/' + n + '-' + i,
        attributes: {
          titles: [{ title: query }],
          registered: '202' + n + '-03-01',
          descriptions: [{ descriptionType: 'Abstract', description: 'A'.repeat(450) }],
        },
      })),
    });
  };
  const search = (authors: string[]) =>
    dataCiteSearch('Kourovka Notebook 10.2', 'Graph coloring', read, t.signal, sources, authors);
  const row = noveltyLookupSchema.parse(await search(['P. Erdős']));
  assert.deepEqual(queries.splice(0, 3), [
    'descriptions.description:(Erdős AND synchronization)',
    'titles.title:(synchronization AND dynamics)',
    'titles.title:(Kourovka AND "10.2") OR descriptions.description:(Kourovka AND "10.2")',
  ]);
  assert.ok(row.hits > 16);
  assert.equal(row.results.length, 16);
  assert.ok(row.results.every((hit) => !hit.title.includes('*')));
  assert.equal(row.results[0]?.detail, '2023-03-01. ' + 'A'.repeat(400));
  queries.length = 0;
  await search(['Simpson-Porco, J.', 'Erdős") OR (*']);
  assert.equal(queries[0], 'descriptions.description:(Simpson-Porco AND Erdős)');
});

test('DataCite still searches when the source DOI belongs to another registry', async (t) => {
  const queries: string[] = [];
  const read: LookupReader = async (url) => {
    queries.push(url.searchParams.get('query') ?? url.pathname);
    if (queries.length === 1) throw new LookupUnavailable('HTTP 404.', 404);
    return jsonReply(url, { data: [] });
  };
  const row = await dataCiteSearch('Graphs', '', read, t.signal, [source('https://doi.org/10.1000/other')]);
  assert.deepEqual(queries, ['/dois/10.1000/other', 'titles.title:(synthetic AND source)', 'titles.title:graphs*']);
  assert.doesNotMatch(row!.limitation!, /Could not check/);
});

test('DataCite limits parallel reads and keeps completed leads when request and search deadlines expire', async (t) => {
  const total = new AbortController();
  const requests: AbortController[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms === 45000) return total.signal;
    assert.equal(ms, 25000);
    const controller = new AbortController();
    requests.push(controller);
    return controller.signal;
  });
  const calls: string[] = [];
  let active = 0,
    peak = 0;
  const read: LookupReader = async (url, { signal, timeoutMs }) => {
    assert.equal(timeoutMs, 25000);
    peak = Math.max(peak, ++active);
    try {
      const n = calls.push(url.searchParams.get('query')!);
      if (n === 1)
        return jsonReply(url, { data: [{ id: '10.1000/one', attributes: { titles: [{ title: 'Found' }] } }] });
      if (n === 4) requests[1]!.abort();
      if (n === 5) total.abort();
      signal.throwIfAborted();
      return await new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    } finally {
      active--;
    }
  };
  const row = await dataCiteSearch('Synthetic titles', 'graph families', read, t.signal);
  assert.equal(peak, 3);
  assert.equal(calls.length, 5);
  assert.equal(row?.results[0]?.title, 'Found');
  for (const query of calls.slice(1)) assert.ok(row?.limitation?.includes(query));
});

test('DataCite skips the source versions and matches a surname as a word in an abstract', async (t) => {
  const sourceDoi = '10.5281/zenodo.100';
  const data = [101, 102, 103].map((n) => ({
    id: '10.5281/zenodo.' + n,
    attributes: {
      titles: [{ title: 'Same title' }],
      creators: [{ name: 'Author ' + n }],
      descriptions: [{ descriptionType: 'Abstract', description: 'Limits of sequences. Li asked this question.' }],
    },
  }));
  const read: LookupReader = async (url) =>
    jsonReply(
      url,
      url.pathname === '/dois'
        ? { data }
        : {
            data: {
              id: sourceDoi,
              attributes: {
                creators: [{ familyName: 'Li' }],
                relatedIdentifiers: [
                  { relationType: 'HasVersion', relatedIdentifierType: 'DOI', relatedIdentifier: data[0]!.id },
                ],
              },
            },
          }
    );
  const row = await dataCiteSearch('Sequences', '', read, t.signal, [source('https://doi.org/' + sourceDoi)]);
  assert.deepEqual(
    row?.results.map((hit) => hit.url),
    ['https://doi.org/10.5281/zenodo.102', 'https://doi.org/10.5281/zenodo.103']
  );
  assert.equal(row?.results[0]?.detail, 'Li asked this question.');
});

test('DataCite search keeps combining marks, reads a title behind an address, and leaves every source out', async (t) => {
  const queries: string[] = [];
  const own = 'A question on finite lattices and their automorphisms';
  const work = (id: string, title: string, description = '') => ({
    id,
    attributes: {
      titles: [{ title }],
      creators: [{ name: 'Someone, Else' }],
      registered: '2026-12-01T00:00:00Z',
      descriptions: [{ descriptionType: 'Abstract', description }],
    },
  });
  const read: LookupReader = async (url) => {
    const query = url.searchParams.get('query');
    if (!query)
      return jsonReply(url, {
        data: {
          id: '10.48550/arxiv.2601.00001',
          attributes: { titles: [{ title: own }], creators: [{ familyName: 'शर्मा' }, { familyName: 'गुप्ता' }] },
        },
      });
    queries.push(query);
    return jsonReply(url, {
      data: [
        work('10.5281/zenodo.1', own.toUpperCase()),
        work('10.1000/second-source', 'The journal version'),
        work('10.5281/zenodo.2', 'An answer', 'x'.repeat(2_000_000) + '. A question of शर्मा.'),
      ],
    });
  };
  const started = Date.now();
  const row = await dataCiteSearch('Lattices', 'Is every lattice modular?', read, t.signal, [
    { ...source('https://arxiv.org/abs/2601.00001'), title: 'https://arxiv.org/abs/2601.00001' },
    source('https://doi.org/10.1000/second-source'),
  ]);
  assert.ok(Date.now() - started < 3000, 'a long abstract must not hold up the caller');
  assert.equal(queries[0], 'descriptions.description:(गुप्ता AND शर्मा)');
  assert.equal(queries[1], 'titles.title:(automorphisms AND question)');
  assert.deepEqual(
    row?.results.map((hit) => hit.title),
    ['An answer']
  );
});

test('DataCite search stops at the total time its caller allows and keeps what it found', async (t) => {
  let calls = 0;
  const read: LookupReader = async (url, options) => {
    if (calls++ === 0)
      return jsonReply(url, {
        data: [{ id: '10.5281/zenodo.9', attributes: { titles: [{ title: 'Found in time' }] } }],
      });
    return new Promise((_, reject) => options.signal!.addEventListener('abort', () => reject(new Error('late'))));
  };
  const row = await dataCiteSearch('Synthetic titles', 'graph families', read, t.signal, [], [], 200);
  assert.deepEqual(
    row?.results.map((hit) => hit.title),
    ['Found in time']
  );
  assert.match(row!.limitation!, /Could not check/);
});
