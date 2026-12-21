import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noveltyLookupSchema } from '@coldharvest/contracts/go-v2';
import { addressDoi, doiMetadataCandidates, doiMetadataClaim, doiMetadataLookups } from '../src/launch/novelty-doi.ts';
import { LookupUnavailable, type LookupReader } from '../src/launch/novelty-http.ts';
import type { LookupContext, LookupRecord } from '../src/launch/novelty-scholarly.ts';

// go-v2.66 (Batch D1): a high-relevance DOI's registry metadata, read from synthetic DataCite and Zenodo replies.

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

type Reply = { status?: number; body?: unknown };
const reader = (replies: Record<string, Reply>) => {
  const calls: string[] = [];
  const read: LookupReader = async (url) => {
    calls.push(url.href);
    const reply = replies[url.href];
    if (!reply) throw new LookupUnavailable('HTTP 404.', 404, null, url.hostname);
    if (reply.status) throw new LookupUnavailable(`HTTP ${reply.status}.`, reply.status, null, url.hostname);
    return { status: 200, url, headers: {}, body: Buffer.from(JSON.stringify(reply.body)) };
  };
  return { read, calls };
};
const datacite = (doi: string, attributes: Record<string, unknown>) => ({
  ['https://api.datacite.org/dois/' + doi]: { body: { data: { id: doi, attributes } } },
});
const conceptRecord = {
  'https://zenodo.org/api/records/7000001': {
    body: {
      id: 7000002,
      conceptrecid: '7000001',
      doi: '10.5281/zenodo.7000002',
      metadata: {
        title: 'A counterexample in dimension four',
        publication_date: '2026-12-15',
        creators: [{ name: 'Author, A.' }],
        description: '<p>We give a <b>negative</b> answer in dimension four.</p>',
        version: 'v3',
      },
      files: [{ key: 'notes.txt' }, { key: 'Counterexample_v3.pdf' }],
    },
  },
};
const lookup = async (doi: string, replies: Record<string, Reply>) => {
  const { read, calls } = reader(replies);
  const signal = new AbortController().signal;
  const rows = await doiMetadataLookups(context(), [], read, signal, new AbortController().signal, doi);
  for (const row of rows) noveltyLookupSchema.parse(row);
  return { rows, calls };
};

test('go-v2.66 (Batch D1): a Zenodo concept DOI resolves to its version, with its full text and abstract', async () => {
  const { rows, calls } = await lookup('10.5281/zenodo.7000001', {
    ...datacite('10.5281/zenodo.7000001', {
      titles: [{ title: 'A counterexample in dimension four' }],
      creators: [{ givenName: 'A.', familyName: 'Author' }],
      dates: [{ date: '2026-12-15', dateType: 'Issued' }],
      relatedIdentifiers: [{ relatedIdentifier: '10.5281/zenodo.7000002', relationType: 'HasVersion' }],
    }),
    ...conceptRecord,
  });
  assert.deepEqual(calls, [
    'https://api.datacite.org/dois/10.5281/zenodo.7000001',
    'https://zenodo.org/api/records/7000001',
  ]);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row!.service, 'DOI metadata');
  assert.equal(row!.query, 'DOI 10.5281/zenodo.7000001');
  assert.equal(row!.limitation, null);
  assert.equal(row!.results[0]!.url, 'https://zenodo.org/records/7000002/files/Counterexample_v3.pdf');
  const detail = row!.results[0]!.detail!;
  assert.ok(detail.startsWith(doiMetadataClaim + ' From DataCite and Zenodo.'), detail);
  assert.match(detail, /The concept DOI resolves to version DOI 10\.5281\/zenodo\.7000002 \(version v3\)\./);
  assert.match(detail, /Authors: Author, A\.\./);
  assert.match(detail, /Dated 2026-12-15\./);
  assert.match(detail, /Abstract: We give a negative answer in dimension four\.$/);
});

test('go-v2.66 (Batch D1): conflicting dates are both named; a failed fetch leaves a visible gap', async () => {
  const conflicting = await lookup('10.5281/zenodo.7000001', {
    ...datacite('10.5281/zenodo.7000001', { dates: [{ date: '2026-12-01', dateType: 'Issued' }] }),
    ...conceptRecord,
  });
  assert.match(
    conflicting.rows[0]!.results[0]!.detail!,
    /The dates differ: DataCite gives 2026-12-01, Zenodo gives 2026-12-15\./
  );
  // The registry is down: Zenodo's record still answers, and the row says what could not be read.
  const registryDown = await lookup('10.5281/zenodo.7000001', {
    'https://api.datacite.org/dois/10.5281/zenodo.7000001': { status: 503 },
    ...conceptRecord,
  });
  assert.equal(registryDown.rows[0]!.limitation, 'DataCite metadata could not be read: HTTP 503.');
  assert.ok(registryDown.rows[0]!.results[0]!.detail!.startsWith(doiMetadataClaim + ' From Zenodo.'));
  // Neither answers: an empty row with both gaps, never a guessed result.
  const none = await lookup('10.5281/zenodo.7000001', {
    'https://api.datacite.org/dois/10.5281/zenodo.7000001': { status: 503 },
    'https://zenodo.org/api/records/7000001': { status: 429 },
  });
  assert.deepEqual(none.rows[0]!.results, []);
  assert.equal(
    none.rows[0]!.limitation,
    'DataCite metadata could not be read: HTTP 503. The Zenodo record could not be read: HTTP 429.'
  );
});

test('go-v2.66 (Batch D1): another registry DOI reads DataCite alone; a DOI DataCite does not hold has no row', async () => {
  const { rows } = await lookup('10.6084/m9.figshare.1', {
    ...datacite('10.6084/m9.figshare.1', {
      titles: [{ title: 'Data for a bound' }],
      creators: [{ name: 'Synthetic, B.' }],
      publicationYear: 2025,
      descriptions: [{ description: 'Shows that a < b for every <i> index.', descriptionType: 'Abstract' }],
      version: '2',
      url: 'https://figshare.com/articles/1',
    }),
  });
  assert.equal(rows[0]!.results[0]!.url, 'https://figshare.com/articles/1');
  const detail = rows[0]!.results[0]!.detail!;
  assert.match(detail, /From DataCite\. Version 2\. Authors: Synthetic, B\.\. Dated 2025\./);
  assert.match(detail, /DOI address: https:\/\/doi\.org\/10\.6084\/m9\.figshare\.1\./);
  // DataCite's plain text is kept as it is.
  assert.match(detail, /Abstract: Shows that a < b for every <i> index\.$/);
  assert.deepEqual((await lookup('10.1000/crossref-only', {})).rows, []);
});

test('go-v2.66 (Batch D1): a lead\u2019s recorded DOI comes before a Zenodo address; the target\u2019s recorded DOI is excluded', () => {
  const leads = context();
  (leads as { screeningLeads: unknown[] }).screeningLeads = [
    { source: source('https://zenodo.org/records/5', '10.1000/Journal'), locator: null, kind: 'material_lead' },
    { source: source('https://zenodo.org/records/6', '10.1000/catalog-source'), locator: null, kind: 'supporting' },
  ];
  assert.deepEqual(doiMetadataCandidates(leads, []), ['10.1000/journal']);
});

test('go-v2.66 (Batch D1): a record that is not the DOI\u2019s, an unrecognized reply and a missing record are no evidence', async () => {
  // Zenodo answers with another concept's record: it is left out, and DataCite's record stands alone.
  const other = await lookup('10.5281/zenodo.7000001', {
    ...datacite('10.5281/zenodo.7000001', { titles: [{ title: 'The requested work' }] }),
    'https://zenodo.org/api/records/7000001': {
      body: { id: 99, conceptrecid: '98', metadata: { title: 'Another work' }, files: [{ key: 'x.pdf' }] },
    },
  });
  assert.equal(other.rows[0]!.results[0]!.title, 'The requested work');
  assert.ok(other.rows[0]!.results[0]!.detail!.startsWith(doiMetadataClaim + ' From DataCite.'));
  assert.equal(other.rows[0]!.limitation, 'The Zenodo record API returned another work, which is left out.');
  // DataCite answers without a record, or with another DOI's: a limitation, never a hit.
  for (const body of [{}, { data: { id: '10.1000/other', attributes: { titles: [{ title: 'Other' }] } } }]) {
    const { rows } = await lookup('10.6084/m9.figshare.1', {
      'https://api.datacite.org/dois/10.6084/m9.figshare.1': { body },
    });
    assert.deepEqual(rows[0]!.results, []);
    assert.equal(rows[0]!.limitation, 'DataCite metadata could not be read: Unrecognized response format.');
  }
  // Neither registry holds a Zenodo-shaped DOI: no row, as for any DOI DataCite does not hold.
  assert.deepEqual((await lookup('10.5281/zenodo.404', {})).rows, []);
});

test('go-v2.66 (Batch D1): only a PDF is called the full text; another attachment leaves the record page', async () => {
  const { rows } = await lookup('10.5281/zenodo.7', {
    'https://zenodo.org/api/records/7': {
      body: { id: 7, conceptrecid: '6', metadata: { title: 'Measurements' }, files: [{ key: 'data.csv' }] },
    },
  });
  assert.equal(rows[0]!.results[0]!.url, 'https://zenodo.org/records/7');
  assert.doesNotMatch(rows[0]!.results[0]!.detail!, /Full text/);
});
