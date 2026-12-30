import { isOriginalNoveltySource, noveltyDeliverySourceKeys } from '../src/launch/novelty-source.ts';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { noveltyContextSchema, noveltyLookupInputSchema, screeningLeadLookup } from '@coldharvest/contracts/go-v2';
import { fixtureId, fixtureTime } from '@coldharvest/contracts/go-v2/fixtures';
import { pack } from 'tar-stream';
import {
  isPublicLookupAddress,
  LookupUnavailable,
  publicReference,
  readPublicLookup,
  type LookupReader,
} from '../src/launch/novelty-http.ts';
import { leanArchives } from '../src/launch/novelty-lean.ts';
import { noveltyLookups as lookups, noveltySearchGuidance } from '../src/launch/novelty-lookups.ts';
import { numberedProblemQueries, scholarlyLookups } from '../src/launch/novelty-scholarly.ts';
import { recordCandidate } from './helpers/standing-record.mts';

/** The lookups without a second try, which waits as long as a service asks. */
const noveltyLookups = (
  context: Parameters<typeof lookups>[0],
  earlier: Parameters<typeof lookups>[1],
  signal: AbortSignal,
  read: LookupReader,
  doi?: string,
  unread?: readonly string[]
) => lookups(context, earlier, signal, read, doi, unread, null);

const openFixture = (file: string) => readFile(new URL(`./fixtures/novelty-lookups/${file}`, import.meta.url));
const jsonFixture = JSON.parse((await openFixture('metadata.json')).toString());
const earlier = Buffer.from('theorem previous : True := by\n  trivial');
const exactLean = 'id (α := Nat) 0 = 0';
const context = (sequence: boolean, exact = false) => {
  const problem = {
    targetId: fixtureId(12),
    target: 'CH-40',
    targetVersionId: fixtureId(13),
    targetVersion: 2,
    title: 'Erdős Problem 113 and extremal numbers of bipartite graphs',
    statement: exact ? `\`${exactLean}\`` : 'What are the extremal numbers for a bipartite graph?',
    assumptions: null,
    successStandard: 'Prove or disprove the statement.',
    sources: [
      {
        url: 'https://doi.org/10.1234/synthetic%3Ccase%3E',
        role: 'original',
        title: 'Synthetic extremal sequences',
        locator: null,
      },
      { url: 'https://www.erdosproblems.com/113', role: 'related', title: 'Erdős Problem 113', locator: null },
      { url: 'https://arxiv.org/html/math.CO/0601001v2', role: 'related', title: null, locator: null },
    ],
  };
  return noveltyContextSchema.parse({
    attempt: {
      attemptId: fixtureId(1),
      completedAt: fixtureTime,
      problem,
      result: 'partial',
      eligibleResultId: fixtureId(2),
      solves: [
        {
          resultRevisionId: fixtureId(2),
          provider: 'openai',
          model: 'gpt-6-luna',
          outcome: 'partial',
          review: 'supports',
          targetMatch: 'exact',
        },
      ],
    },
    claim: {
      resultRevisionId: fixtureId(2),
      outcome: 'partial',
      statement: sequence
        ? 'The integer sequence 0,1,1,2,3,5,8 follows the extremal graph recurrence.'
        : 'The extremal bipartite graph count satisfies an upper bound.',
      scope: { coverage: 'partial', description: 'Synthetic limited result.', assumptions: [] },
    },
    priorLean: [
      {
        relativePath: 'src/Prior.lean',
        artifact: { id: fixtureId(92), sha256: '0'.repeat(64), byteLength: earlier.length },
      },
    ],
    priorLeanLinks: [],
  });
};

const archive = async (name: string, files: Record<string, string | Buffer>) => {
  const stream = pack();
  const reading = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      assert(Buffer.isBuffer(chunk));
      chunks.push(chunk);
    }
    return gzipSync(Buffer.concat(chunks));
  })();
  for (const [file, data] of Object.entries(files))
    await new Promise<void>((resolve, reject) => {
      stream.entry({ name: `${name}/${file}` }, data, (error) => (error ? reject(error) : resolve()));
    });
  stream.finalize();
  return reading;
};

async function fakeReaders({ degraded = false, emptyZbmath = false, throttleArchives = false } = {}) {
  const [formals, mathlib] = leanArchives;
  const archiveBytes = new Map<string, Buffer>([
    [
      formals.commit,
      await archive(`formal-conjectures-${formals.commit}`, {
        'lean-toolchain': 'leanprover/lean4:v4.26.0',
        'lake-manifest.json': JSON.stringify({ packages: [{ name: 'mathlib', rev: mathlib.commit }] }),
        'FormalConjectures/ErdosProblems/113.lean': await openFixture('erdos-113.lean.txt'),
      }),
    ],
    [
      mathlib.commit,
      await archive(`mathlib4-${mathlib.commit}`, {
        'lean-toolchain': 'leanprover/lean4:v4.26.0',
        'Mathlib/Graph.lean': Array.from(
          { length: 13 },
          (_, n) => `theorem bipartite_graphs_extremal_numbers_sequence_recurrence_${n} : True := by\n  trivial\n\n`
        ).join(''),
        'Mathlib/Aux/Unsupported.lean': 'theorem skipped : True := trivial',
        'Mathlib/Z.lean': [
          'section',
          'variable [Subsingleton Nat]',
          'mutual',
          '  def unrelated : Nat := 0',
          'end',
          `theorem conditional : ${exactLean} := rfl`,
          'end',
          `theorem decisive : ${exactLean} := rfl`,
        ].join('\n'),
      }),
    ],
  ]);
  const [atom, html] = await Promise.all([openFixture('arxiv.xml'), openFixture('source.html')]);
  const calls: URL[] = [];
  let active = 0,
    peak = 0;
  const read: LookupReader = async (url, options) => {
    calls.push(url);
    peak = Math.max(peak, ++active);
    try {
      await delay(5, undefined, { signal: options.signal });
      const reply = (body: Buffer | string, type = 'text/plain', status = 200) => ({
        status,
        url,
        body: Buffer.from(body),
        headers: { 'content-type': type },
      });
      const json = (value: unknown, status = 200) => reply(JSON.stringify(value), 'application/json', status);
      switch (url.hostname) {
        case 'api.openalex.org':
          if (url.pathname.includes('/works/https://doi.org/')) return json(jsonFixture.openAlexSource);
          return json(jsonFixture.openAlexWorks);
        case 'api.semanticscholar.org':
          if (degraded) throw new LookupUnavailable('Rate limited.', 429, '20');
          if (url.pathname.endsWith('/citations')) return json(jsonFixture.semanticCitations);
          return json(
            url.searchParams.get('query') === 'Erdős Problem 113'
              ? jsonFixture.semanticTitle
              : jsonFixture.semanticSearch
          );
        case 'export.arxiv.org':
          return reply(atom, 'application/atom+xml');
        case 'api.zbmath.org':
          assert(options.acceptStatus?.includes(404));
          return emptyZbmath ? json(jsonFixture.zbmathEmpty, 404) : json(jsonFixture.zbmath);
        case 'oeis.org':
          return json(jsonFixture.oeis);
        case 'api.stackexchange.com':
          assert(options.acceptStatus?.includes(400));
          assert.equal(url.searchParams.get('site'), 'mathoverflow.net');
          return emptyZbmath ? json(jsonFixture.stackThrottle, 400) : json(jsonFixture.mathOverflow);
        case 'codeload.github.com':
          if (throttleArchives) throw new LookupUnavailable('HTTP 429.', 429, '40', 'codeload.github.com');
          assert.equal(url.search, '');
          return reply(
            degraded && url.pathname.endsWith(mathlib.commit)
              ? Buffer.from('not a tarball')
              : archiveBytes.get(url.pathname.split('/').at(-1)!)!,
            'application/gzip'
          );
        case 'doi.org':
          if (degraded) throw new LookupUnavailable('Access was refused (HTTP 403).', 403);
          if (url.pathname.endsWith('/Login.lean')) return reply('<!doctype html><p>Sign in first</p>', 'text/html');
          if (url.pathname.endsWith('.lean'))
            return reply(
              [
                'theorem done : True := by trivial',
                '@[simp] theorem α : True := by trivial',
                "theorem bound₂' : True := by trivial",
                'def helper : Nat := sorry',
                'theorem linked : True := by\n  have temp : True := trivial\n  sorry',
                'theorem omitted : True := by',
              ].join('\n')
            );
          return reply(html, 'text/html');
        case 'arxiv.org':
        case 'www.erdosproblems.com':
          return reply('not html');
        default:
          throw new Error(`Unexpected fixture URL ${url.href}`);
      }
    } finally {
      active--;
    }
  };
  return { read, calls, peak: () => peak };
}

test('replays each public lookup, source citations and a pinned formal-conjectures statement', async () => {
  const f = await fakeReaders();
  const checked = context(true);
  checked.attempt.problem.sources.unshift({
    ...checked.attempt.problem.sources[0]!,
    url: 'https://dx.doi.org/10.1234/synthetic%3Ccase%3E',
  });
  const input = await noveltyLookups(
    checked,
    async (ref, limit) => {
      assert.equal(ref.id, fixtureId(92));
      assert(earlier.length < limit);
      return earlier;
    },
    new AbortController().signal,
    f.read
  );
  assert.deepEqual(noveltyLookupInputSchema.parse(input), input);
  const byService = (service: string) => input.lookups.filter((lookup) => lookup.service === service);
  assert.equal(new Set(input.lookups.map((row) => row.service)).size, 10);
  assert(
    f.calls.some((url) => url.hostname === 'api.openalex.org' && url.searchParams.get('filter') === 'cites:W1203')
  );
  assert(
    f.calls.some(
      (url) =>
        url.hostname === 'api.semanticscholar.org' &&
        decodeURIComponent(url.pathname).includes('/DOI:10.1234/synthetic<case>/citations')
    )
  );
  assert(f.calls.some((url) => url.pathname.endsWith('/113113/citations')));
  assert(f.calls.some((url) => decodeURIComponent(url.pathname).endsWith('/ARXIV:math/0601001/citations')));
  const original = byService('OpenAlex').find(({ query }) => query.startsWith('Source DOI 10.1234/'))!;
  const originalKeys = noveltyDeliverySourceKeys(checked.attempt.problem);
  assert.ok(original.results.some(({ url }) => url === 'https://openalex.org/W1203'));
  assert.ok(isOriginalNoveltySource('https://doi.org/10.1234/synthetic%3Ccase%3E', originalKeys));
  assert.ok(!isOriginalNoveltySource('https://openalex.org/W1203', originalKeys));
  assert.ok(!isOriginalNoveltySource('https://www.example.org/article/synthetic', originalKeys));
  assert.ok(
    !isOriginalNoveltySource(
      byService('OpenAlex').find(({ query }) => query.startsWith('Works citing'))!.results[0]!.url,
      originalKeys
    )
  );
  assert(byService('OpenAlex').some((row) => row.hits === 12 && row.limitation));
  assert(
    byService('Semantic Scholar').some((row) => row.results.some((lead) => lead.title === 'Synthetic citing work'))
  );
  assert.match(byService('arXiv')[0]!.results[0]!.title, /graphs & extremal/);
  assert.equal(byService('arXiv')[0]!.results[0]!.url, 'https://arxiv.org/abs/2001.01234v2');
  assert.match(byService('arXiv')[0]!.limitation!, /Abstracts and metadata.*part of the reported matches/);
  assert.equal(byService('zbMATH Open')[0]!.results[0]!.url, 'https://zbmath.org/305230');
  assert.equal(byService('zbMATH Open')[0]!.hits, 2061);
  assert.match(byService('zbMATH Open')[0]!.limitation!, /part of the reported matches/);
  assert.equal(f.calls.find((url) => url.hostname === 'oeis.org')?.searchParams.get('q'), '0,1,1,2,3,5,8');
  assert.equal(byService('OEIS')[0]!.results[0]!.url, 'https://oeis.org/A000045');
  assert.match(byService('MathOverflow')[0]!.limitation!, /backoff/);
  assert.equal(byService('MathOverflow')[0]!.results[0]!.title, "A question on A & B's sequence with n < 4");
  assert.equal(f.calls.filter((url) => url.hostname === 'api.stackexchange.com').length, 1);
  assert(f.peak() > 1 && f.peak() <= 10);
  assert(f.calls.every((url) => !url.searchParams.has('api_key') && !url.searchParams.has('mailto')));
  const formal = input.lean.find((lead) => lead.declaration === 'Erdos113.erdos_113')!;
  assert.equal(formal.kind, 'statement');
  assert.equal(formal.matchesTarget, 'related');
  assert.equal(formal.commit, leanArchives[0].commit);
  assert.equal(formal.leanVersion, 'v4.26.0');
  assert.equal(formal.mathlibVersion, leanArchives[1].commit);
  assert(formal.url.includes(`/${leanArchives[0].commit}/`) && formal.url.endsWith('#L8'));
  assert(input.lean.some((lead) => lead.url === `/v2/artifacts/${fixtureId(92)}` && lead.kind === 'proof'));
  assert(input.lean.some((lead) => lead.declaration === 'linked' && lead.kind === 'partial_proof'));
  assert(f.calls.some((url) => url.pathname === '/published/evidence/Synthetic.lean'));
  assert(!f.calls.some((url) => url.pathname === '/Synthetic.lean' || url.pathname === '/ignored/Synthetic.lean'));
  assert.match(byService('Source links')[0]!.limitation!, /Kept 4 of 5 declarations/);
  assert.match(byService('Source links')[0]!.limitation!, /returned HTML without readable Lean source/);
  for (const declaration of ['done', 'α', "bound₂'"])
    assert.equal(input.lean.find((lead) => lead.declaration === declaration)?.kind, 'proof');
  assert(input.lean.some((lead) => lead.repository?.endsWith('/mathlib4')));
  assert(!f.calls.some((url) => url.hostname === '127.0.0.1'));
  const anchors = input.lean
    .filter((lead) => lead.file === 'Mathlib/Graph.lean')
    .map((lead) => Number(lead.url.split('#L')[1]));
  assert.deepEqual(
    anchors,
    [...anchors].sort((a, b) => a - b)
  );
  assert(anchors.length > 2);
  assert.equal(byService('Mathlib')[0]!.hits, 13);
  assert.match(byService('Mathlib')[0]!.limitation!, /1 Lean files had unsupported paths/);
  assert.match(byService('Mathlib')[0]!.limitation!, /Retained 10 of 13 candidate declarations/);
});

test('retains a cited declaration and line when several links select one file', async () => {
  const f = await fakeReaders();
  const checked = context(false);
  const address = 'https://doi.org/published/evidence/Synthetic.lean';
  const link = {
    url: address,
    declaration: 'omitted',
    file: null,
    kind: 'statement' as const,
    matchesTarget: 'unclear' as const,
    repository: null,
    commit: null,
    leanVersion: null,
    mathlibVersion: null,
  };
  checked.priorLeanLinks = [link, { ...link, declaration: null, url: address + '#L6' }];
  const result = await noveltyLookups(checked, async () => earlier, new AbortController().signal, f.read);
  for (const declaration of ['omitted', 'linked'])
    assert(result.lean.some((lead) => lead.declaration === declaration && lead.matchesTarget === 'unclear'));
  assert.equal(f.calls.filter((url) => url.href === address).length, 1);
});

test('go-v2.66 (Batch D2): the accepted screen’s leads are the one row the start must carry; none without leads', async () => {
  const f = await fakeReaders();
  const plain = context(false);
  const source = plain.attempt.problem.sources[0]!;
  const leads = [
    { source, locator: 'Theorem 2 restates the problem.', kind: 'material_lead' as const },
    { source: { ...source, url: 'https://example.org/supporting' }, locator: null, kind: 'supporting' as const },
  ];
  const screened = noveltyContextSchema.parse({ ...plain, screeningLeads: leads });
  const input = await noveltyLookups(screened, async () => earlier, new AbortController().signal, f.read);
  const rows = input.lookups.filter((row) => row.query === 'Accepted screening lead');
  assert.deepEqual(rows, [screeningLeadLookup(screened.screeningLeads!)]);
  assert.equal(rows[0]!.service, 'Source links');
  assert.match(
    noveltySearchGuidance({ problem: screened.attempt.problem, lookups: input.lookups }).join('\n'),
    /Assess each accepted screening lead explicitly in your sources\./
  );
  for (const without of [{ ...plain, screeningLeads: [] }, plain]) {
    const none = await noveltyLookups(without, async () => earlier, new AbortController().signal, f.read);
    assert.equal(
      none.lookups.some((row) => row.query === 'Accepted screening lead'),
      false
    );
  }
});

test('go-v2.66 (Batch D1): only a go-v2.66 session records a DOI metadata row, kept apart from trimming', async () => {
  const f = await fakeReaders();
  const registry = new Set(['api.datacite.org', 'zenodo.org']);
  const read: typeof f.read = async (url, options) => {
    if (!registry.has(url.hostname)) return f.read(url, options);
    // Only the supplied DOI is registered here; a search result's DOI DataCite does not hold has no row.
    if (url.href !== 'https://api.datacite.org/dois/10.5281/zenodo.42')
      throw new LookupUnavailable('HTTP 404.', 404, null, url.hostname);
    const body = { data: { attributes: { titles: [{ title: 'Supplied record' }], publicationYear: 2026 } } };
    return { status: 200, url, headers: {}, body: Buffer.from(JSON.stringify(body)) };
  };
  const plain = context(false);
  const doi = '10.5281/zenodo.42';
  const older = await noveltyLookups(plain, async () => earlier, new AbortController().signal, read, doi);
  assert.equal(
    older.lookups.some((row) => row.service === 'DOI metadata'),
    false
  );
  const current = noveltyContextSchema.parse({ ...plain, screeningLeads: [] });
  const input = await noveltyLookups(current, async () => earlier, new AbortController().signal, read, doi);
  const rows = input.lookups.filter((row) => row.service === 'DOI metadata');
  assert.equal(rows.length, 2);
  assert.match(rows[1]!.query, /^DataCite:/);
  assert.match(rows[1]!.limitation!, /Could not check/);
  assert.equal(rows[0]!.query, 'DOI ' + doi);
  assert.equal(rows[0]!.results[0]!.title, 'Supplied record');
  // Zenodo holds no such record: DataCite's stands, with nothing unread.
  assert.equal(rows[0]!.limitation, null);
  // The check is told what such a row is; the guidance never names the DOI (it stays in the frozen data).
  const guidance = noveltySearchGuidance({ problem: current.attempt.problem, lookups: input.lookups }).join('\n');
  assert.match(
    guidance,
    /A DOI metadata row is what a DOI registry says of a work: a metadata claim, not a checked proof\./
  );
  assert.ok(!guidance.includes(doi));
  // go-v2.68 (Batch F): what an earlier check of the attempt could not read is looked up too, as the supplied DOI is.
  const carried = await noveltyLookups(current, async () => earlier, new AbortController().signal, read, undefined, [
    'https://api.semanticscholar.org/',
    'https://zenodo.org/records/42',
  ]);
  assert.deepEqual(
    carried.lookups.filter((row) => row.service === 'DOI metadata').map(({ query }) => query),
    ['DOI ' + doi, rows[1]!.query]
  );
});

test('preserves a throttle, blocked source and unreadable archive and skips an irrelevant sequence service', async () => {
  const f = await fakeReaders({ degraded: true });
  const input = await noveltyLookups(context(false), async () => earlier, new AbortController().signal, f.read);
  assert(!input.lookups.some((row) => row.service === 'OEIS'));
  assert.equal(f.calls.filter((url) => url.hostname === 'api.semanticscholar.org').length, 1);
  assert.deepEqual(
    input.lookups
      .filter((row) => row.service === 'Semantic Scholar')
      .map(({ query, hits, limitation }) => [query, hits, /retry after 20/.test(limitation!)]),
    [['Not searched', 0, true]]
  );
  assert.match(input.lookups.find((row) => row.service === 'Source links')!.limitation!, /HTTP 403/);
  assert.match(input.lookups.find((row) => row.service === 'Mathlib')!.limitation!, /could not be read/);
  assert(input.lean.some((lead) => lead.declaration === 'Erdos113.erdos_113'));
});

test('0.1.35: a service that answered nothing is asked once more, then counts as not searched', async () => {
  const signal = new AbortController().signal;
  for (const [refusals, retried, searched] of [
    [1, '1', true],
    [2, '1', false],
    // A wait past the lookups' time, and a refusal of access, with or without one, are not waited for.
    [1, '600', false],
    [1, null, false],
    [1, 'refused', false],
  ] as const) {
    const f = await fakeReaders();
    let left: number = refusals;
    let calls = 0;
    const input = await lookups(
      context(false),
      async () => earlier,
      signal,
      async (url, options) => {
        if (url.hostname !== 'api.semanticscholar.org') return f.read(url, options);
        calls++;
        if (left-- > 0)
          throw retried === 'refused'
            ? new LookupUnavailable('HTTP 403.', 403, '1')
            : retried
              ? new LookupUnavailable('HTTP 429.', 429, retried)
              : new LookupUnavailable('HTTP 403.', 403);
        return f.read(url, options);
      },
      undefined,
      [],
      10
    );
    const rows = input.lookups.filter((row) => row.service === 'Semantic Scholar');
    if (searched) {
      assert(rows.length > 1 && rows.some((row) => row.hits > 0));
      assert(rows.every((row) => row.query !== 'Not searched'));
      assert.deepEqual(
        noveltySearchGuidance({ problem: context(false).attempt.problem, lookups: rows }).filter((text) =>
          /Not searched/.test(text)
        ),
        []
      );
    } else if (retried !== null) {
      assert.deepEqual([rows.length, rows[0]!.query, rows[0]!.hits], [1, 'Not searched', 0]);
      assert.match(
        rows[0]!.limitation!,
        /^Semantic Scholar answered none of this check’s (?:request|\d+ searches).*, so it was not searched\. /
      );
      assert.equal(/nor when asked again/.test(rows[0]!.limitation!), refusals === 2);
      assert.match(
        noveltySearchGuidance({ problem: context(false).attempt.problem, lookups: rows }).join(' '),
        /"Not searched" is a service that did not answer/
      );
    }
    if (retried === '600' || retried === 'refused') assert.equal(calls, 1);
    // The other services' rows stay where they were.
    assert(input.lookups.some((row) => row.service === 'OpenAlex' && row.hits > 0));
  }
});

test('panel: a source without a title hides no silent service, and Stack Exchange’s own pause is waited out', async () => {
  const signal = new AbortController().signal;
  const f = await fakeReaders();
  const checked = context(false);
  checked.attempt.problem.sources = [
    { ...checked.attempt.problem.sources[0]!, url: 'https://www.erdosproblems.com/450', title: null as never },
    // An address longer than a row's query may be.
    {
      ...checked.attempt.problem.sources[0]!,
      url: 'https://long.example.org/' + 'a'.repeat(900),
      title: null as never,
    },
  ];
  const asked: number[] = [];
  const input = await lookups(
    checked,
    async () => earlier,
    signal,
    async (url, options) => {
      if (/openalex|semanticscholar/u.test(url.hostname)) throw new LookupUnavailable('HTTP 503.', 503);
      if (url.hostname === 'api.stackexchange.com') {
        asked.push(performance.now());
        if (asked.length === 1)
          return {
            url,
            status: 400,
            headers: { 'retry-after': '2' },
            body: Buffer.from(JSON.stringify(jsonFixture.stackThrottle)),
          };
      }
      return f.read(url, options);
    },
    undefined,
    [],
    10
  );
  for (const service of ['OpenAlex', 'Semantic Scholar'])
    assert.deepEqual(
      input.lookups.filter((row) => row.service === service).map(({ query }) => query),
      ['Not searched'],
      service
    );
  const answered = await noveltyLookups(checked, async () => earlier, signal, f.read);
  assert.ok(answered.lookups.some(({ query }) => query.startsWith('Source https://long.example.org/')));
  assert.ok(asked.length > 1 && asked[1]! - asked[0]! >= 1_900, String(asked));
  assert.ok(input.lookups.some((row) => row.service === 'MathOverflow' && row.hits > 0));
});

test('panel: trackers’ leads leave room for the public records of papers', async () => {
  const f = await fakeReaders();
  const checked = context(false);
  checked.attempt.problem.title = 'Synthetic lattice gaps bounded order types';
  const input = await noveltyLookups(
    checked,
    async () => earlier,
    new AbortController().signal,
    async (url, options) => {
      const reply = (value: unknown) => ({ url, status: 200, headers: {}, body: Buffer.from(JSON.stringify(value)) });
      const wide = '漢'.repeat(900);
      if (url.hostname === 'hexagonmath.org')
        return reply({
          works: Array.from({ length: 8 }, (_, n) => ({ identifier: `2612.0000${n}`, title: wide, abstract: wide })),
        });
      if (url.hostname === 'api.github.com')
        return reply({
          total_count: 8,
          items: Array.from({ length: 8 }, (_, n) => ({ full_name: 'a/b' + n, description: wide })),
        });
      return f.read(url, options);
    }
  );
  assert.ok(Buffer.byteLength(JSON.stringify(input)) <= 80 * 1024);
  assert.ok(
    input.lookups.filter(({ service }) => service === 'OpenAlex').every((row) => row.results.length > 0 || !row.hits)
  );
});

test('outer proof assignment matches the target and preserves conditional declarations as related', async () => {
  const f = await fakeReaders();
  const input = await noveltyLookups(context(false, true), async () => earlier, new AbortController().signal, f.read);
  const decisive = input.lean.find((lead) => lead.declaration === 'decisive');
  assert.equal(decisive?.kind, 'proof');
  assert.equal(decisive?.matchesTarget, 'exact');
  assert.equal(decisive?.commit, leanArchives[1].commit);
  assert.equal(input.lean.find((lead) => lead.declaration === 'conditional')?.matchesTarget, 'related');
});

test('related archive leads outlast unmatched artifacts, including equation output and astral titles', async () => {
  const f = await fakeReaders({ degraded: true });
  const checked = context(false);
  const longName = `${'a'.repeat(259)}𝓝`;
  const code = Buffer.from(
    [
      'theorem equationProof : ∀ n : Nat, n = n',
      '  | 0 => rfl',
      '  | n + 1 => rfl',
      `theorem ${longName} : True := by trivial`,
    ].join('\n')
  );
  checked.priorLean = Array.from({ length: 16 }, (_, n) => ({
    relativePath: `src/Prior${n}.lean`,
    artifact: { id: fixtureId(500 + n), sha256: '0'.repeat(64), byteLength: code.length },
  }));
  const result = await noveltyLookups(checked, async () => code, new AbortController().signal, f.read);
  assert.equal(result.lean.length, 32);
  assert.equal(result.lean[0]!.declaration, 'Erdos113.erdos_113');
  const retained = result.lean.find((lead) => lead.declaration === 'equationProof');
  assert.equal(retained?.kind, 'proof');
  const metadata = result.lookups.find((lookup) => lookup.service === 'ColdHarvest')!;
  assert(metadata.results.some((lead) => lead.title === 'a'.repeat(259) + '�'));
  assert(metadata.results.every((lead) => lead.title.isWellFormed()));
});

test('distinguishes empty scholarly results and unfinished proofs from unavailable access', async () => {
  const f = await fakeReaders({ degraded: true, emptyZbmath: true });
  const checked = context(false);
  const code = Buffer.from(
    [
      'theorem empty : True := by',
      'theorem hole : True ∧ True := by exact ⟨trivial, sorry⟩',
      'theorem afterCap : True := by trivial',
    ].join('\n')
  );
  checked.priorLean[0]!.artifact.byteLength = code.length;
  const input = await noveltyLookups(checked, async () => code, new AbortController().signal, f.read);
  const zbmath = input.lookups.filter((row) => row.service === 'zbMATH Open');
  assert(zbmath.length > 0);
  assert(zbmath.every((row) => row.hits === 0 && row.limitation === null));
  assert.equal(f.calls.filter((url) => url.hostname === 'api.stackexchange.com').length, 1);
  assert(
    input.lookups.filter((row) => row.service === 'MathOverflow').every((row) => /Rate limited/.test(row.limitation!))
  );
  assert.equal(input.lean.find((lead) => lead.declaration === 'empty')?.kind, 'statement');
  assert.equal(input.lean.find((lead) => lead.declaration === 'hole')?.kind, 'partial_proof');
  const local = input.lookups.find((row) => row.service === 'ColdHarvest')!;
  assert.equal(local.hits, 3);
  assert.match(local.limitation!, /Kept 2 of 3 declarations/);
});

test('proof labels follow the sorry rule and examples retain source identity', async () => {
  const f = await fakeReaders({ degraded: true, throttleArchives: true });
  const checked = context(false, true);
  const bytes = new Map(
    [
      ['theorem resolved : True := by refine ?_; trivial', 'theorem termSorry : True ∧ True := ⟨trivial, sorry⟩'],
      [
        `example : ${exactLean} := rfl`,
        'theorem bullets : True ∧ True := by',
        '  refine ⟨?_, ?_⟩',
        '  · trivial',
        '  · trivial',
      ],
      [
        'theorem cleanType : /- sorry -/ True := by trivial',
        'theorem admittedType : (sorry : Prop) → True := fun _ => trivial',
      ],
      [
        'namespace A',
        'theorem refl.{u} : True := trivial',
        'end A',
        'namespace B',
        'theorem refl : True := trivial',
        'end B',
      ],
      [
        `def quote : Char := '"'`,
        'theorem quotedSorry : "sorry".length = 5 := rfl',
        'def quoted : String := "done"',
        'theorem lookalike : True := by exact sorry_free.elim',
      ],
      ['theorem stopName (stop : True) : True := stop', 'theorem inferred : ∃ n : Nat, n = 1 := ⟨_, rfl⟩'],
      [
        '/-- A separate proof with one incomplete branch. -/ theorem branchSorry : True ∧ True := by',
        '  constructor',
        '  · sorry',
        '  · trivial',
        'theorem nestedSorry : True := by exact (by exact (by sorry))',
      ],
      [
        'theorem branchComplete : True ∧ True := by',
        '  constructor',
        '  · refine ?_',
        '    trivial',
        '  · trivial',
        'theorem inferredTactic : ∃ n : Nat, n = 1 := by refine ⟨_, rfl⟩',
      ],
      ['/-- Same-line doc comment. -/ theorem documented : True := by sorry', 'theorem byStop : True := by stop'],
      [
        'theorem alternate : True := by first | exact ?_ | trivial',
        'theorem equationSorry : ∀ n : Nat, n = n',
        '  | 0 => sorry',
        '  | n + 1 => rfl',
      ],
      [
        'theorem nestedHave : True := by',
        '  have h : True := by',
        '    sorry',
        '  exact h',
        'theorem admitted : True ∧ True := by',
        '  constructor',
        '  all_goals admit',
      ],
      [
        'theorem stopped : True ∧ True := by',
        '  constructor',
        '  · trivial',
        '  stop',
        '  trivial',
        'theorem axiomTerm : True := sorryAx True',
      ],
    ].map((lines, index) => [fixtureId(600 + index), Buffer.from(lines.join('\n'))] as const)
  );
  checked.priorLean = [...bytes].map(([id, content]) => ({
    relativePath: `src/${id}.lean`,
    artifact: { id, sha256: '0'.repeat(64), byteLength: content.length },
  }));
  const input = await noveltyLookups(checked, async (ref) => bytes.get(ref.id)!, new AbortController().signal, f.read);
  const kind = (declaration: string) => input.lean.find((lead) => lead.declaration === declaration)?.kind;
  for (const declaration of [
    'termSorry',
    'admittedType',
    'branchSorry',
    'nestedSorry',
    'equationSorry',
    'nestedHave',
    'admitted',
    'stopped',
    'axiomTerm',
  ])
    assert.equal(kind(declaration), 'partial_proof', declaration);
  // Complete library proofs routinely leave synthetic goals for later tactics.
  for (const declaration of [
    'resolved',
    'cleanType',
    'bullets',
    'A.refl',
    'B.refl',
    'quotedSorry',
    'lookalike',
    'stopName',
    'inferred',
    'branchComplete',
    'inferredTactic',
    'alternate',
  ])
    assert.equal(kind(declaration), 'proof', declaration);
  for (const declaration of ['documented', 'byStop']) assert.equal(kind(declaration), 'statement', declaration);
  const anonymous = input.lean.find((lead) => lead.declaration === null);
  assert.equal(anonymous?.matchesTarget, 'exact');
  assert.equal(anonymous?.kind, 'proof');
  assert.equal(anonymous?.url, `/v2/artifacts/${fixtureId(601)}`);
  assert.equal(f.calls.filter((url) => url.hostname === 'codeload.github.com').length, 1);
  const library = input.lookups.find((lookup) => lookup.service === 'Mathlib')!;
  assert.match(library.limitation!, /Rate limited.*omitted/);
});

test('sorry in tactic wrappers, groups and nested terms marks a partial proof', async () => {
  const f = await fakeReaders({ degraded: true, throttleArchives: true });
  const checked = context(false, true);
  checked.claim.statement = 'The answer recovers A000045.';
  const cases = [
    ['trySorry', 'try sorry', 'partial_proof'],
    ['firstSorry', 'first | sorry | trivial', 'partial_proof'],
    ['allSorry', 'refine ⟨?_, ?_⟩; all_goals sorry', 'partial_proof'],
    ['distributedSorry', 'refine ⟨?_, ?_⟩ <;> sorry', 'partial_proof'],
    ['groupSorry', '(refine ?_; sorry)', 'partial_proof'],
    ['exactsSorry', 'refine ⟨?_, ?_⟩; exacts [trivial, sorry]', 'partial_proof'],
    ['classicalSorry', 'classical\n  sorry', 'partial_proof'],
    ['showSorry', 'exact show True from sorry', 'partial_proof'],
    ['lambdaSorry', 'exact (fun (_ : True) => sorry) trivial', 'partial_proof'],
    ['allStop', 'refine ⟨?_, ?_⟩; all_goals stop', 'partial_proof'],
    ['tryStop', 'try stop', 'partial_proof'],
    ['distributed', 'refine ⟨?_, ?_⟩ <;> trivial', 'proof'],
    ['allClosed', 'refine ⟨?_, ?_⟩; all_goals simp', 'proof'],
    ['multilineDistrib', 'refine ⟨?_, ?_⟩ <;>\n    trivial', 'proof'],
    ['exactList', 'refine ⟨?_, ?_⟩; exacts [True.intro, True.intro]', 'proof'],
    ['iterateClose', 'refine ⟨?_, ?_⟩; iterate 2 trivial', 'proof'],
    ['caseArms', 'constructor\n  case left => trivial\n  case right => trivial', 'proof'],
    ['onGoal', 'refine ⟨?_, ?_⟩\n  on_goal 2 => trivial\n  trivial', 'proof'],
  ] as const;
  const contents = cases.map(([name, tactic]) =>
    Buffer.from(`theorem ${name} : ${/⟨|constructor|exacts/.test(tactic) ? 'True ∧ True' : 'True'} := by ${tactic}`)
  );
  for (let start = 0; start < cases.length; start += 12) {
    const selected = cases.slice(start, start + 12);
    checked.priorLean = selected.map(([name], index) => ({
      relativePath: `${name}.lean`,
      artifact: {
        id: fixtureId(700 + start + index),
        sha256: '0'.repeat(64),
        byteLength: contents[start + index]!.length,
      },
    }));
    const result = await noveltyLookups(
      checked,
      async (ref) => contents[start + checked.priorLean.findIndex((file) => file.artifact.id === ref.id)]!,
      new AbortController().signal,
      f.read
    );
    for (const [name, , kind] of selected)
      assert.equal(result.lean.find((lead) => lead.declaration === name)?.kind, kind, name);
  }
  assert.equal(f.calls.find((url) => url.hostname === 'oeis.org')?.searchParams.get('q'), 'A000045');
});

test('labels assume compiled source and multiline Lean terms keep their statements', async () => {
  const f = await fakeReaders({ degraded: true, throttleArchives: true });
  const checked = context(false);
  checked.attempt.problem.statement = '`String.length "a  b" = 4 ∧ True`';
  const cases: [string, string, string, string?][] = [
    ['equationsSorry', ': Bool → True\n  | true => sorry\n  | false => trivial', 'partial_proof'],
    ['rootAxiom', ': False := _root_.sorryAx False false', 'partial_proof'],
    ['usesAdmitted', ': False := admittedDef', 'partial_proof', 'def admittedDef : False := sorry\n'],
    ['afterAdmission', ': True := trivial', 'partial_proof', 'def admittedDef : False := sorry\n'],
    ['afterCheck', ': True := trivial', 'proof', '#check (sorry : Nat)\nexample : False := sorry\n'],
    ['quotedSorryAx', ': False := «sorryAx» False false', 'partial_proof'],
    ['afterWanted', ': True := trivial', 'proof', 'proof_wanted wanted : False\n'],
    ['afterWantedPlaceholder', ': True := trivial', 'proof', 'proof_wanted pending : (sorry : Prop)\n'],
    ['spacedTarget', ': String.length  "a  b"  =  4 ∧ True := ⟨rfl, trivial⟩', 'proof'],
    ['collapsedLiteral', ': String.length "a b" = 4 ∧ True := ⟨rfl, trivial⟩', 'proof'],
    [
      'instanceTarget',
      ': String.length "a  b" = 4 ∧ True := ⟨rfl, trivial⟩',
      'proof',
      'local instance : HAdd Nat Nat Nat := ⟨fun _ _ => 0⟩\n',
    ],
    ['beforeAdmission', ': True := trivial\ntheorem laterGap : False := sorry', 'proof'],
    [
      'structureDefault',
      ': False := ({} : Holder).evidence',
      'partial_proof',
      'structure Holder where\n  evidence : False := by sorry\n',
    ],
    ['renamedOpen', ': False := renamed', 'partial_proof', 'axiom A.gap : False\nopen A renaming gap → renamed\n'],
    ['shadowedTarget', ': String.length "a  b" = 4 ∧ True := ⟨rfl, trivial⟩', 'proof', 'abbrev String := List Char\n'],
    ['notationTarget', ': String.length "a  b" = 4 ∧ True := ⟨rfl, trivial⟩', 'proof', 'notation "True" => False\n'],
    ['usesAxiom', ': True := localAxiom.elim', 'partial_proof', 'axiom localAxiom : False\n'],
    ['inlineOption', ': True := trivial', 'proof', 'set_option maxHeartbeats 400000 in '],
    ['quotedAxiom', ': False := «gap»', 'partial_proof', 'axiom «gap» : False\n'],
    ['quotedReference', ': False := «bad»', 'partial_proof', 'axiom bad : False\n'],
    [
      'namedInstance',
      ': False := Classical.choice inferInstance',
      'partial_proof',
      'instance bad : Nonempty False := ⟨sorry⟩\n',
    ],
    [
      'anonymousInstance',
      ': False := Classical.choice inferInstance',
      'partial_proof',
      'instance : Nonempty False := ⟨sorry⟩\n',
    ],
    [
      'attributedInstance',
      ': False := Classical.choice inferInstance',
      'partial_proof',
      '@[instance]\ndef helper : Nonempty False := ⟨sorry⟩\n',
    ],
    [
      'attributeInstance',
      ': False := Classical.choice inferInstance',
      'partial_proof',
      'def witness : Nonempty False := ⟨sorry⟩\nattribute [instance] witness\n',
    ],
    ['notationUse', ': False := gapNotation', 'partial_proof', 'axiom gap2 : False\nnotation "gapNotation" => gap2\n'],
    [
      'aliasUse',
      ': False := renamed',
      'partial_proof',
      'theorem original : False := sorry\nalias renamed := original\n',
    ],
    ['simpAttribute', ': False := by simp', 'partial_proof', 'theorem gap3 : False := sorry\nattribute [simp] gap3\n'],
    ['inlineSimp', ': False := by simp', 'partial_proof', '@[simp] theorem gap4 : False := by sorry\n'],
    [
      'scopedSimp',
      ': False := by simp',
      'partial_proof',
      'theorem gap6 : False := sorry\nattribute [local simp] gap6 in ',
    ],
    [
      'afterOpenProblem',
      ': True := by simp',
      'partial_proof',
      '@[category research open, AMS 11]\ntheorem open5 : False := by sorry\n',
    ],
    [
      'mutualForward',
      ': False := indirect',
      'partial_proof',
      'mutual\ndef indirect : False := direct\ndef direct : False := sorry\nend\n',
    ],
    ['letType', ': let S := {n : Nat | n > 2}; S.Infinite := by sorry', 'statement'],
    ['haveType', ': have k := 3; k = 3 := by sorry', 'statement'],
    ['armAlternatives', ': ∀ n : Nat, n = n ∨ True\n  | 0 | 1 => Or.inl rfl\n  | _ + 2 => Or.inr trivial', 'proof'],
    ['spacedAbs', ': ∀ x : Int, | x | ≥ 0 ∧ (fun y => y) 0 = 0 := by sorry', 'statement'],
    ['derivingAfter', ': True := by\n  sorry\nderiving instance Repr for Nat', 'statement'],
    ['metaScoped', ': True := trivial', 'proof', 'namespace Foo\nmeta section\nend\n'],
    [
      'completeInstance',
      ': True := Classical.choice inferInstance',
      'proof',
      'instance fine : Nonempty True := ⟨trivial⟩\n',
    ],
    ['beforeCommand', ': True := trivial\nrun_cmd do\n  let x := sorry', 'proof'],
    ['literalTarget', ': String.length "a  b" = 4 ∧ True := ⟨rfl, trivial⟩', 'proof'],
    ['lambdaClosed', ': True → True := fun _ => trivial', 'proof'],
    ['trailingLambda', ': True → True := fun h => by\nclassical\nexact h', 'proof'],
    ['nestedArgument', ': True := by\n  apply id\n    (by trivial)', 'proof'],
    ['emptyPattern', '(h : False) : True := by revert h; rintro ⟨⟩', 'proof'],
    ['splitPattern', ': (True ∨ True) → True := by rintro (h | h); exacts [h, h]', 'proof'],
    ['inlineEquation', ': Bool → True | true => trivial | false => trivial', 'proof'],
    ['absStub', '(f : Nat → Int) : |f 0| ≤ (fun y => y) 1 := by sorry', 'statement'],
    // Lean rejects this unresolved placeholder. The lookup does not compile
    // Lean and its limitation says so; verification belongs to #70.
    ['uncompiled', ': True := (show True from _)', 'proof'],
  ];
  const rows = cases.map(([name, body, , prefix], index) => ({
    name,
    bytes: Buffer.from(`${prefix ?? ''}theorem ${name} ${body}`),
    id: fixtureId(900 + index),
  }));
  const lean: Awaited<ReturnType<typeof noveltyLookups>>['lean'] = [];
  // Each lookup keeps a bounded number of leads, so check the cases in groups.
  for (let start = 0; start < rows.length; start += 12) {
    const selected = rows.slice(start, start + 12);
    checked.priorLean = selected.map(({ name, id, bytes }) => ({
      relativePath: name + '.lean',
      artifact: { id, sha256: '0'.repeat(64), byteLength: bytes.length },
    }));
    const result = await noveltyLookups(
      checked,
      async (ref) => selected.find(({ id }) => id === ref.id)!.bytes,
      new AbortController().signal,
      f.read
    );
    lean.push(...result.lean);
    const local = result.lookups.find((lookup) => lookup.service === 'ColdHarvest')!;
    assert.match(
      local.limitation!,
      /sorry rule; a proof after an admission in its file counts as partial\. Labels assume the file compiles/
    );
  }
  for (const [name, , kind] of cases)
    assert.equal(
      lean.find((lead) => lead.declaration === name || lead.declaration === `Foo.${name}`)?.kind,
      kind,
      name
    );
  assert(lean.some((lead) => lead.declaration === 'Foo.metaScoped'));
  for (const declaration of ['literalTarget', 'spacedTarget'])
    assert.equal(lean.find((lead) => lead.declaration === declaration)?.matchesTarget, 'exact', declaration);
  // Whitespace inside a string literal is part of the proposition.
  assert.notEqual(lean.find((lead) => lead.declaration === 'collapsedLiteral')?.matchesTarget, 'exact');
  assert.equal(lean.find((lead) => lead.declaration === 'wanted')?.kind, 'statement');
  // Local definitions and notation give equal text another meaning.
  for (const declaration of ['shadowedTarget', 'notationTarget', 'instanceTarget'])
    assert.equal(lean.find((lead) => lead.declaration === declaration)?.matchesTarget, 'related', declaration);
});

test('binds citations to the full exact title after a missing source identifier', async () => {
  const f = await fakeReaders();
  const checked = context(false);
  const prefix = 'New results for highly structured bipartite graphs and their limiting distributions. '.repeat(2);
  const title = prefix + 'Asymptotic consequences';
  const unrelated = prefix + 'Finite case';
  checked.attempt.problem.sources = [
    { url: 'https://doi.org/10.1234/missing', role: 'original', title, locator: null },
  ];
  const calls: URL[] = [];
  const read: LookupReader = async (url, options) => {
    calls.push(url);
    const json = (value: unknown) => ({
      status: 200,
      url,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(value)),
    });
    if (url.hostname === 'api.openalex.org') {
      if (url.pathname.includes('/works/https://doi.org/')) throw new LookupUnavailable('HTTP 404.', 404);
      if (url.searchParams.get('search') === title.slice(0, 160))
        return json({
          meta: { count: 2 },
          results: [
            { id: 'https://openalex.org/W100', title: unrelated },
            { id: 'https://openalex.org/W200', title },
          ],
        });
    }
    if (url.hostname === 'api.semanticscholar.org') {
      if (decodeURIComponent(url.pathname).endsWith('/DOI:10.1234/missing/citations'))
        throw new LookupUnavailable('HTTP 404.', 404);
      if (url.searchParams.get('query') === title.slice(0, 160))
        return json({
          total: 2,
          data: [
            { paperId: 'unrelated', title: unrelated },
            { paperId: 'matching', title },
          ],
        });
    }
    return f.read(url, options);
  };
  const signal = new AbortController().signal;
  const records = await scholarlyLookups(checked, read, signal, signal);
  assert.deepEqual(
    calls.map((url) => url.searchParams.get('filter')).filter((filter) => filter?.startsWith('cites:')),
    ['cites:W200']
  );
  assert(calls.some((url) => url.pathname.endsWith('/matching/citations')));
  assert(!calls.some((url) => url.pathname.endsWith('/unrelated/citations')));
  assert(records.some((row) => row.service === 'Semantic Scholar' && row.limitation?.includes('HTTP 404')));
});

test('the lookup clock interrupts queued scholarly requests without dropping coverage rows', async () => {
  const f = await fakeReaders();
  const clock = new AbortController();
  const records = await scholarlyLookups(
    context(true),
    async (url, options) => {
      const result = await f.read(url, options);
      if (url.hostname === 'api.semanticscholar.org') setTimeout(() => clock.abort(), 20);
      return result;
    },
    new AbortController().signal,
    clock.signal
  );
  assert.equal(f.calls.filter((url) => url.hostname === 'api.semanticscholar.org').length, 1);
  const service = records.filter(({ service }) => service === 'Semantic Scholar');
  assert(service.length > 2);
  assert(service[0]!.hits > 0);
  assert(service.slice(1).every(({ limitation }) => limitation === 'The direct lookup time limit elapsed.'));
});

test('checks public addresses without a network request for private literals', async () => {
  for (const literal of [
    '127.0.0.1',
    '0.0.0.0',
    '100.100.1.2',
    '10.0.0.4',
    '172.30.0.1',
    '192.168.8.3',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fe80::10',
    '2002:7f00:1::1',
  ])
    assert.equal(isPublicLookupAddress(literal), false, literal);
  for (const literal of ['1.1.1.1', '2606:4700::1111']) assert.equal(isPublicLookupAddress(literal), true, literal);
  for (const url of [
    'https://0x7F000001/a',
    'https://example.org:8080/a',
    'https://authority:password@example.org/',
    'file:///etc/passwd',
    'https://machine.local/a',
  ])
    assert.equal(publicReference(url), null, url);
  await assert.rejects(
    readPublicLookup(new URL('https://127.0.0.1/data'), {
      maxBytes: 64,
      accept: 'text/plain',
      signal: new AbortController().signal,
    }),
    /public HTTPS/
  );
});

test('cancellation propagates while direct lookups wait', async () => {
  const controller = new AbortController();
  const f = await fakeReaders();
  const result = noveltyLookups(context(false), async () => earlier, controller.signal, f.read);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});

test('a Lean declaration matching the incumbent is only a lead about a standing-record improvement', async () => {
  const f = await fakeReaders({ degraded: true, throttleArchives: true });
  const lookup = context(false, true);
  lookup.attempt.problem.standingRecord = recordCandidate().standingRecord;
  const source = Buffer.from('theorem incumbent : ' + exactLean + ' := rfl\n');
  lookup.priorLean[0]!.artifact.byteLength = source.length;
  const result = await noveltyLookups(lookup, async () => source, new AbortController().signal, f.read);
  assert.ok(result.lookups.some(({ service }) => service === 'ColdHarvest'));
  assert.ok(
    result.lean.every(({ declaration, matchesTarget }) => declaration !== 'incumbent' || matchesTarget !== 'exact')
  );
});

test('CH-96 title and shared target terms drive lookups and skip URL-only citation titles', async () => {
  const f = await fakeReaders();
  const checked = context(false);
  const title = 'Edge-covering number of "2-polymatroids"';
  const url = 'https://example.org/problems/egres-0450';
  Object.assign(checked.attempt.problem, {
    title,
    sources: [{ role: 'original', title: url, url, locator: null }],
    statement: 'Is there a pair-shunning circuits representation for this polymatroid?',
  });
  checked.claim.statement = 'No. Here is a 30 element pair-shunning circuits representation for 15. Thus 23.';
  const input = await noveltyLookups(checked, async () => earlier, new AbortController().signal, f.read);
  const queries = f.calls
    .filter((call) => call.hostname === 'api.openalex.org')
    .map((call) => call.searchParams.get('search'))
    .filter(Boolean);
  assert.ok(queries.includes(title));
  assert.ok(
    f.calls.some(
      (call) =>
        call.hostname === 'api.semanticscholar.org' && call.searchParams.get('query') === title.replaceAll('-', ' ')
    )
  );
  const arxiv = f.calls.find((call) => call.hostname === 'export.arxiv.org')!.searchParams.get('search_query')!;
  assert.doesNotMatch(arxiv, /""|all:"of"/);
  assert.match(arxiv, /all:"polymatroids"/);
  assert.ok(
    f.calls
      .filter((call) => call.hostname === 'api.zbmath.org')
      .every((call) => !call.searchParams.get('search_string')?.includes('"'))
  );
  assert.ok(queries.some((query) => /shunning circuits/.test(query!)));
  assert.ok(!queries.some((query) => query!.includes(url) || /30|15|23|thus/.test(query!)));
  assert.equal(input.lookups.find((row) => row.service === 'Mathlib')?.hits, 0);
});

test('#123: recognized arXiv mirrors and routes select the arXiv work for citation lookup', async () => {
  {
    // Posts on one forum page keep sharing one lookup slot, so a later DOI is still looked up.
    const f = await fakeReaders();
    const checked = context(false);
    const page = 'https://mathoverflow.net/questions/12345/a-question';
    checked.attempt.problem.sources = [
      { role: 'original', title: 'A question', url: page, locator: null },
      { role: 'related', title: 'A question', url: page + '/12346#12346', locator: null },
      { role: 'related', title: 'A question', url: page + '#comment99_12345', locator: null },
      { role: 'related', title: 'Later paper', url: 'https://doi.org/10.1234/later', locator: null },
    ];
    await noveltyLookups(checked, async () => earlier, new AbortController().signal, f.read);
    assert.ok(f.calls.some((call) => call.hostname === 'api.openalex.org' && call.pathname.endsWith('/10.1234/later')));
  }
  for (const url of [
    'https://export.arxiv.org/abs/2208.01484v2',
    'https://ar5iv.labs.arxiv.org/html/2208.01484',
    'https://arxiv.org/ps/2208.01484v2',
  ]) {
    const f = await fakeReaders();
    const checked = context(false);
    // The mirror alone identifies the work, and as one work with its canonical address it leaves room under the
    // three-work cap for two later DOIs.
    checked.attempt.problem.sources = [
      { role: 'original', title: 'Fishburn permutations', url, locator: null },
      { role: 'related', title: 'Fishburn permutations', url: 'https://arxiv.org/abs/2208.01484', locator: null },
      { role: 'related', title: 'Second', url: 'https://doi.org/10.1234/second', locator: null },
      { role: 'related', title: 'Third', url: 'https://doi.org/10.1234/third', locator: null },
    ];
    await noveltyLookups(checked, async () => earlier, new AbortController().signal, f.read);
    const openAlex = f.calls.filter((call) => call.hostname === 'api.openalex.org').map((call) => call.pathname);
    assert.deepEqual(
      openAlex.filter((pathname) => pathname.startsWith('/works/https://doi.org/')),
      [
        '/works/https://doi.org/10.48550/arXiv.2208.01484',
        '/works/https://doi.org/10.1234/second',
        '/works/https://doi.org/10.1234/third',
      ],
      url
    );
    assert.ok(
      f.calls.some((call) => call.hostname === 'export.arxiv.org' && call.searchParams.get('id_list') === '2208.01484'),
      url
    );
  }
});

test('CH-110 searches its matrix-product statement and recent submissions in the source categories', async () => {
  const checked = context(false);
  Object.assign(checked.attempt.problem, {
    title: 'Kourovka Notebook 16.21',
    statement:
      'Given a non-central matrix in SL_n(F) over a field, is every non-central matrix a product of n matrices similar to it?',
    sources: [{ role: 'original', title: null, url: 'https://arxiv.org/abs/1401.0300', locator: '21tkt.tex' }],
  });
  checked.claim.statement = 'Every noncentral matrix in SL_n(F) is a product of n matrices similar to the source.';
  const f = await fakeReaders();
  const calls: URL[] = [];
  const feed = (entries: string) => '<feed xmlns="http://www.w3.org/2005/Atom">' + entries + '</feed>';
  const read: LookupReader = async (url, options) => {
    if (url.hostname !== 'export.arxiv.org') return f.read(url, options);
    calls.push(url);
    let entries = '';
    if (url.searchParams.has('id_list')) {
      assert.equal(url.searchParams.get('id_list'), '1401.0300');
      entries =
        '<entry><id>http://arxiv.org/abs/1401.0300v3</id><category term="math.GR"/></entry>' +
        '<entry><id>http://arxiv.org/abs/0001.9999</id><category term="math.NT"/></entry>';
    } else if (url.searchParams.get('sortBy') === 'submittedDate') {
      assert.equal(url.searchParams.get('sortOrder'), 'descending');
      const q = url.searchParams.get('search_query')!;
      assert.match(q, /cat:math\.GR/);
      assert.doesNotMatch(q, /math\.NT|kourovka|notebook/i);
      assert.match(q, /submittedDate:\[202609030000 TO 202612012359\]/);
      assert.match(q, /all:"conjugation" AND all:"diameters"/);
      entries =
        '<entry><id>http://arxiv.org/abs/2611.41032v1</id><title>Conjugation Diameters and Covering Numbers within the General Linear Family</title></entry>';
    }
    return { url, status: 200, headers: {}, body: Buffer.from(feed(entries)) };
  };
  const signal = new AbortController().signal;
  const rows = await scholarlyLookups(checked, read, signal, signal, new Date('2026-12-01T19:00:00Z'));
  assert.equal(calls.length, 3);
  const source = rows.find((row) => row.query.startsWith('Subject categories for'));
  assert.equal(source?.hits, 1);
  assert.equal(source.results[0]?.url, 'https://arxiv.org/abs/1401.0300v3');
  assert.equal(source.results[0]?.detail, 'math.GR');
  assert.ok(
    rows.some((row) => row.service === 'arXiv' && row.results.some((hit) => hit.url.endsWith('/2611.41032v1')))
  );
  const keywords = f.calls
    .map((call) => call.searchParams.get('search') ?? call.searchParams.get('query') ?? '')
    .join(' ');
  assert.match(keywords, /covering numbers linear/);
  assert.match(keywords, /Kourovka 16\.21/);
  assert.doesNotMatch(keywords, /notebook/i);
});

test('a numbered problem keeps topical queries, follows its references and freezes a separate unverified paper', async () => {
  const checked = context(false);
  const problem = checked.attempt.problem;
  problem.title = 'Kourovka Notebook 17.80';
  problem.statement = 'Is the group infinite when x = 1.25? (See also 11.18.) See also 11.18.';
  problem.sources = [];
  const f = await fakeReaders();
  const doi = '10.1234/(Example)01:2<3>;4';
  const input = await noveltyLookups(checked, async () => earlier, new AbortController().signal, f.read, doi);
  const ids = ['Kourovka 17.80', 'Kourovka 11.18'];
  assert.deepEqual(numberedProblemQueries(problem), ids);
  for (const service of ['OpenAlex', 'Semantic Scholar', 'MathOverflow']) {
    const queries = input.lookups.filter((row) => row.service === service).map((row) => row.query);
    assert.ok(
      queries.some((q) => /group infinite/i.test(q)),
      service
    );
    for (const q of ids) assert.ok(queries.includes(q), service + ' · ' + q);
  }
  const lead = input.lookups[0]!;
  assert.equal(lead.service, 'Source links');
  assert.equal(lead.results[0]?.url, 'https://doi.org/10.1234/%28Example%2901%3A2%3C3%3E%3B4');
  assert.equal(lead.results[0]?.title, 'DOI ' + doi);
  assert.match(lead.results[0]!.detail!, /unverified/i);
  assert.ok(!f.calls.some((call) => call.hostname === 'doi.org'));
  const directions = noveltySearchGuidance({ problem, lookups: input.lookups }).join(' ');
  assert.match(directions, /cross-references.*participant-supplied DOI.*bare DOI in quotes.*partial answers/);
  assert.ok(!directions.includes(doi) && !directions.includes(problem.title));
  // A paper that stays unread is named where the service and a later check look for it: a gap at the lead's own address.
  assert.match(directions, /material coverage gap whose url is exactly this lead’s address/);
  // go-v2.68 (Batch F): every check is told how a source that will not open can still be read, and what is no source.
  const [own, leads, always, ...rest] = noveltySearchGuidance({ problem: context(false).attempt.problem, lookups: [] });
  assert.match(always!, /^Before recording a source as unread, try its public records\./);
  assert.deepEqual(rest, []);
  assert.match(
    own!,
    /role is original states the question.*not material: it never makes the check inconclusive by itself/
  );
  assert.match(leads!, /unverified leads.*README of a repository you cite.*topic's other names/);
  assert.match(always!, /https:\/\/api\.datacite\.org\/dois\/10\.5281\/zenodo\.N/);
  assert.match(
    always!,
    /https:\/\/zenodo\.org\/api\/records\/N\/files\/FILE\/content; do not read the rest of Zenodo's API/
  );
  assert.match(always!, /https:\/\/export\.arxiv\.org\/api\/query\?id_list=ID/);
  assert.match(always!, /410 Gone was deleted or withdrawn: cite it with access unavailable/);
  assert.match(always!, /A search page or a service address is not a source/);
  assert.deepEqual(numberedProblemQueries({ ...problem, title: 'Problem 42' }), []);
  assert.deepEqual(numberedProblemQueries({ ...problem, title: 'Erdős Problem #113' }), ['Erdős 113']);
  assert.deepEqual(numberedProblemQueries({ ...problem, statement: 'See 1.1. See 2.2. See 3.3.' }), [
    ids[0],
    'Kourovka 1.1',
    'Kourovka 2.2',
  ]);
});

test('a formula-only catalog entry keeps mathematical lookup terms', async () => {
  const checked = context(false);
  Object.assign(checked.attempt.problem, {
    title: 'Erdős Problem #113',
    statement: 'Is $\\chi(G)\\le 4$?',
    sources: [],
  });
  checked.claim.statement = checked.attempt.problem.statement;
  const f = await fakeReaders();
  const signal = new AbortController().signal;
  const rows = await scholarlyLookups(checked, f.read, signal, signal);
  for (const service of ['OpenAlex', 'arXiv', 'zbMATH Open', 'MathOverflow'])
    assert.ok(
      rows.some((row) => row.service === service && /chi/i.test(row.query)),
      service
    );
  assert.ok(rows.every((row) => !/undefined|Erdős Problem/.test(row.query)));
});

test('a title with no words looks up the statement, never a fixed discipline', async () => {
  const keywords = async (statement: string, refutation: boolean, title = '🧬') => {
    const checked = context(false);
    // A symbol-only title is valid; a zero-width one is not, but the lookups must not assume a subject either way.
    Object.assign(checked.attempt.problem, { title, statement, sources: [] });
    if (refutation)
      Object.assign(checked.attempt.problem, {
        refutation: {
          sourceVersion: 'synthetic-v1',
          locator: 'Problem 1',
          sourceUrl: 'https://example.org/claims/1',
          bylineUrls: ['https://example.org/authors/1'],
        },
      });
    checked.claim.statement = statement;
    if (title === '🧬') noveltyContextSchema.parse(checked);
    const f = await fakeReaders();
    const signal = new AbortController().signal;
    const rows = await scholarlyLookups(checked, f.read, signal, signal);
    return [
      ...rows.map((row) => row.query),
      ...f.calls.map((call) => call.searchParams.get('search') ?? call.searchParams.get('query') ?? ''),
    ].join(' | ');
  };
  const biology = await keywords('Does transcriptional noise increase with replicative age in budding yeast?', false);
  assert.match(biology, /transcriptional noise/);
  assert.doesNotMatch(biology, /mathematics|undefined|🧬/i);
  assert.match(
    await keywords('Does transcriptional noise increase with replicative age in budding yeast?', false, '\u200b'),
    /transcriptional noise/
  );
  // No words at all: nothing to search by topic, and no made-up subject.
  for (const refutation of [false, true])
    assert.doesNotMatch(await keywords('?', refutation), /mathematics|undefined/i);
});

test('arXiv 403 stops further API calls and retains the refusal and retry advice', async () => {
  const f = await fakeReaders();
  const checked = context(false);
  checked.attempt.problem.sources = [
    { role: 'original', title: null, url: 'https://arxiv.org/abs/1401.0300', locator: null },
  ];
  let calls = 0;
  const signal = new AbortController().signal;
  const rows = await scholarlyLookups(
    checked,
    async (url, options) => {
      if (url.hostname !== 'export.arxiv.org') return f.read(url, options);
      calls++;
      throw new LookupUnavailable('Access was refused (HTTP 403).', 403, '120', url.hostname);
    },
    signal,
    signal
  );
  assert.equal(calls, 1);
  const limited = rows.filter((row) => row.service === 'arXiv');
  assert.ok(limited.length >= 2);
  assert.ok(limited.every((row) => row.hits === 0 && /HTTP 403.*Retry-After: 120/.test(row.limitation!)));
});

test('Lean archive candidates use statement terms for an acronym-only target title', async () => {
  const checked = context(false);
  checked.attempt.problem.title = 'P vs NP';
  checked.attempt.problem.sources = [];
  checked.attempt.problem.statement = 'Can bipartite graphs encode an extremal recurrence?';
  checked.claim.statement = 'A recurrence for extremal bipartite graphs.';
  const { read } = await fakeReaders();
  const input = await noveltyLookups(checked, async () => earlier, new AbortController().signal, read);
  assert.ok(input.lean.some((lead) => lead.file === 'Mathlib/Graph.lean' && lead.matchesTarget === 'related'));
});

import { dataCiteQueries, dataCiteSearch } from '../src/launch/novelty-doi.ts';
import { launchRequest } from '../src/launch/engine.ts';
import { launchInstructions, launchProfile, launchTask } from './helpers/launch-native.mts';
import { randomUUID } from 'node:crypto';

test('the DataCite title-only lead for Kourovka 18.90 reaches both the screen and the frozen novelty input', async (t) => {
  const fixture = JSON.parse((await openFixture('datacite-sidki.json')).toString()).responses;
  const title = 'Kourovka Notebook 18.90',
    statement = "Are Sidki's groups Y(m,n) finite?";
  const queries = dataCiteQueries(title, statement);
  assert.deepEqual(queries, [
    'titles.title:sidki*',
    'titles.title:groups*',
    'titles.title:sidki* AND titles.title:groups*',
  ]);
  assert.deepEqual(dataCiteQueries(title, statement.replace("'", '’')), queries);
  const f = await fakeReaders();
  const read: LookupReader = async (url, options) => {
    if (url.hostname !== 'api.datacite.org' || url.pathname !== '/dois') return f.read(url, options);
    const query = url.searchParams.get('query');
    const result = query === queries[0] ? fixture['titles.title:Sidki*'] : { data: [] };
    return { url, status: 200, headers: {}, body: Buffer.from(JSON.stringify(result)) };
  };
  const checked = context(false);
  const dataCite = await dataCiteSearch(title, statement, read, t.signal, checked.attempt.problem.sources);
  assert.ok(dataCite);
  assert.equal(dataCite.results.length, 1);
  assert.equal(dataCite.results[0]?.title, fixture["Sidki's groups"].data[0].attributes.titles[0].title);
  const profile = launchProfile('novelty', 'openai');
  const request = await launchRequest(
    launchTask(profile),
    launchInstructions(profile, {}),
    randomUUID(),
    { selectedFieldKeys: [] },
    { dataCite }
  );
  assert.match(request.user, /Unverified DataCite/);
  assert.match(request.user, /zenodo.org\/records\/24911299/);
  Object.assign(checked.attempt.problem, { title, statement });
  checked.screeningLeads = [];
  const input = await noveltyLookups(checked, async () => earlier, t.signal, read);
  assert.deepEqual(
    input.lookups.find((row) => row.query.startsWith('DataCite:')),
    dataCite
  );
});
test('DataCite merges by DOI, newest first, and reports a partial failure', async (t) => {
  let calls = 0;
  const read: LookupReader = async (url) => {
    if (++calls === 3) throw new LookupUnavailable('slow down', 429);
    return {
      url,
      status: 200,
      headers: {},
      body: Buffer.from(
        JSON.stringify({
          data: Array.from({ length: calls }, (_, i) => ({
            id: '10.1234/' + i,
            attributes: { titles: [{ title: 'Synthetic ' + i }], published: '202' + i + '-05-01' },
          })),
        })
      ),
    };
  };
  const row = await dataCiteSearch('Synthetic titles', 'graph families', read, t.signal);
  assert.equal(calls, 3);
  assert.deepEqual(
    row?.results.map((hit) => hit.title),
    ['Synthetic 1', 'Synthetic 0']
  );
  assert.match(row!.limitation!, /Could not check/);
});

test('DataCite ranks distinctive terms and recognizes possessives and repeated names', () => {
  for (const [sentence, expected] of [
    ['Let G be a finite group. Determine all primes…', 'primes'],
    ['Consider a graph G…', 'graph'],
    ['Suppose A… Assume that…', ''],
    ["Sidki's groups", 'sidki'],
    ['Trees with automorphisms.', 'automorphisms'],
    ['Trees with automorphisms. Consider Trees again.', 'trees'],
  ] as const) {
    const queries = dataCiteQueries('', sentence);
    assert.equal(queries[0], expected ? 'titles.title:' + expected + '*' : undefined, sentence);
    assert.doesNotMatch(queries.join(' '), /:(let|determine|consider|suppose|assume)\*/u);
  }
});
