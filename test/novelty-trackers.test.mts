import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noveltyLookupInputSchema } from '@coldharvest/contracts/go-v2';
import { LookupUnavailable, type LookupReader } from '../src/launch/novelty-http.ts';
import {
  commonsProblems,
  leftToSolveIds,
  listedResults,
  namesProblem,
  titlePairs,
  trackerLookups,
} from '../src/launch/novelty-trackers.ts';

type Context = Parameters<typeof trackerLookups>[0];
const question = (title: string, urls: string[], statement = 'Does every synthetic lattice have a bounded gap?') =>
  ({
    attempt: { problem: { title, statement, sources: urls.map((url) => ({ url, title })), tags: [] } },
    claim: { statement },
    priorLean: [],
  }) as unknown as Context;

/** Answers by address prefix; everything else is missing, as at the real hosts. */
function reader(replies: Record<string, unknown>) {
  const calls: string[] = [];
  const read: LookupReader = async (url, options) => {
    calls.push(url.href);
    const key = Object.keys(replies).find((prefix) => url.href.startsWith(prefix));
    if (key === undefined) {
      if (options.acceptStatus?.includes(404)) return { status: 404, url, headers: {}, body: Buffer.alloc(0) };
      throw new LookupUnavailable('HTTP 404.', 404);
    }
    const value = replies[key];
    return {
      status: 200,
      url,
      headers: {},
      body: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)),
    };
  };
  return { read, calls };
}
const run = (context: Context, read: LookupReader) => {
  const signal = new AbortController().signal;
  return trackerLookups(context, read, signal, signal);
};

test('a question’s own trackers are found from its sources', () => {
  const sources = (...urls: string[]) => ({ sources: urls.map((url) => ({ url })) }) as never;
  assert.deepEqual(
    commonsProblems(
      sources(
        'https://openrsi.foundation/openrsi-physics/#commons/p/PC-2704',
        'https://openrsi.foundation/openrsi-physics/#task-other',
        'https://example.org/#commons/p/PC-1'
      )
    ),
    [2704]
  );
  assert.deepEqual(leftToSolveIds(sources('https://arxiv.org/abs/2603.08378v2', 'https://www.erdosproblems.com/450')), [
    'arxiv-2603.08378',
    'Erdos450.erdos_450',
  ]);
  for (const path of [
    'research/17.87-prior-result.md',
    'a/17_87.lean',
    'Problem_17_87.lean',
    'X/Problem1787/Main.lean',
    'Problem1787b',
  ])
    assert(namesProblem(path, '17.87'), path);
  for (const path of [
    'results/17.871.md',
    'v2.17.87.md',
    'Problem17870',
    '2017-87.md',
    'notes/2026-17-87.md',
    'Problem178',
  ])
    assert(!namesProblem(path, '17.87'), path);
  assert.deepEqual(titlePairs('On the gap of power-law interactions in topological order'), [
    'power-law interactions',
    'topological order',
  ]);
});

test('Physics Commons results lead with what is still open, then the best checked', async () => {
  const f = reader({
    'https://raw.githubusercontent.com/OpenRSI-Foundation/openrsi-physics/main/data/records/PC-002704.json': {
      id: 'PC-2704',
      title: 'Synthetic order',
      still_open: 'The case below twice the dimension.',
      results: [
        { id: 'PCR-0009', title: 'Weaker', grade: 'C', submitted: '2026-12-01', claim: 'A weak claim.' },
        {
          id: 'PCR-0461',
          title: 'Stronger',
          grade: 'A',
          submitted: '2026-12-10',
          claim: 'A strong claim.',
          open: 'One case.',
          evidence: { level: 'Audited' },
          authors: ['Synthetic Author'],
        },
        { id: 'not-an-id', title: 'Skipped' },
      ],
    },
  });
  const rows = await run(
    question('Synthetic order', ['https://openrsi.foundation/openrsi-physics/#commons/p/PC-2704']),
    f.read
  );
  const row = rows.find(({ query }) => query.startsWith('Physics Commons'))!;
  assert.equal(row.service, 'Source links');
  assert.deepEqual(
    row.results.map(({ url }) => url),
    [
      'https://openrsi.foundation/openrsi-physics/#commons/p/PC-2704',
      'https://github.com/OpenRSI-Foundation/physics-commons/issues/461',
      'https://github.com/OpenRSI-Foundation/physics-commons/issues/9',
    ]
  );
  assert.match(row.results[0]!.detail!, /Still open there: The case below/);
  assert.match(
    row.results[1]!.detail!,
    /Submitted 2026-12-10 by Synthetic Author; grade A; Audited\. A strong claim\. Left open: One case\./
  );
  assert(!f.calls.some((url) => /lefttosolve|worldresearchstate/.test(url)));
});

test('a Notebook question is looked for by number in the archives’ file names', async () => {
  const f = reader({
    'https://api.github.com/repos/JUrban/kour1/git/trees/': {
      truncated: false,
      tree: [
        { path: 'research/17.87-review.md' },
        { path: 'research/17.87-prior-result.md' },
        { path: 'research/17.88.md' },
      ],
    },
    'https://api.github.com/repos/pitmonticone/Kourovka/git/trees/': { truncated: true, tree: [] },
    'https://hexagonmath.org/api/v1/works': { works: [], nextCursor: null },
  });
  const rows = await run(question('Kourovka Notebook 17.87', []), f.read);
  const [first, missing, partial] = rows.filter(({ query }) => /files named for 17\.87$/.test(query));
  assert.deepEqual(
    first!.results.map(({ url }) => url),
    [
      'https://github.com/JUrban/kour1/blob/HEAD/research/17.87-prior-result.md',
      'https://github.com/JUrban/kour1/blob/HEAD/research/17.87-review.md',
    ]
  );
  assert.match(missing!.limitation!, /404/);
  assert.match(partial!.limitation!, /only part of this repository/);
  assert(f.calls.some((url) => new URL(url).searchParams.get('q')?.startsWith('"Kourovka" "17.87"')));
  assert(f.calls.some((url) => new URL(url).searchParams.get('q') === 'Problem 17.87'));
});

test('an arXiv question asks Left to Solve, GitHub and Hexagon, and no answer is said plainly', async () => {
  const f = reader({
    'https://lefttosolve.com/p/arxiv-2603.08378':
      '<html><script>ignored()</script><nav>Menu</nav><main>Problems / arXiv <b>Open problem solved</b></main></html>',
    'https://api.github.com/search/repositories': {
      total_count: 1,
      items: [{ full_name: 'someone/lattice-gap', description: 'A proof.' }, { full_name: 'bad name' }],
    },
    'https://hexagonmath.org/api/v1/works': {
      works: [
        {
          identifier: '2612.00001',
          title: 'Lattice gaps',
          abstract: 'We bound them.',
          publishedAt: '2026-12-20T01:00:00Z',
        },
      ],
      nextCursor: 'more',
    },
  });
  const rows = await run(question('Synthetic lattice gaps', ['https://arxiv.org/abs/2603.08378']), f.read);
  const page = rows.find(({ query }) => query === 'Left to Solve: arxiv-2603.08378')!;
  assert.equal(page.results[0]!.detail, 'Problems / arXiv Open problem solved');
  const github = rows.find(({ query }) => query === 'GitHub: repositories naming arXiv 2603.08378')!;
  assert.deepEqual(
    github.results.map(({ url }) => url),
    ['https://github.com/someone/lattice-gap']
  );
  const hexagon = rows.find(({ query }) => query.startsWith('Hexagon: '))!;
  assert.equal(hexagon.results[0]!.url, 'https://hexagonmath.org/abs/2612.00001');
  assert.match(hexagon.limitation!, /newest matches only/);
  const none = await run(question('Synthetic lattice gaps', ['https://arxiv.org/abs/2603.00001']), reader({}).read);
  assert.deepEqual(
    none.filter(({ query }) => query.startsWith('Left to Solve')).map(({ hits, limitation }) => [hits, limitation]),
    [[0, null]]
  );
});

test('panel: what a site returns never costs the check its input, the other rows or its time', async () => {
  const f = reader({
    'https://api.github.com/search/repositories': { total_count: -1.5, items: [{ full_name: 'a/b' }] },
    'https://hexagonmath.org/api/v1/works': 'not json',
    'https://raw.githubusercontent.com/openai/math/main/CONTENTS.md': [
      '- [Credentials](https://user:secret@example.org/x) 2603.08378',
      `- [Too long](https://example.org/${'a'.repeat(2100)}) 2603.08378`,
      '- [Private](https://127.0.0.1/x) 2603.08378',
      '- [Good](https://example.org/good) 2603.08378',
      '- [Other](https://example.org/other) 2222.22222',
    ].join('\n'),
    // Four megabytes that never close a link.
    'https://raw.githubusercontent.com/1337isnot1337/solved-conjectures/main/CONTENTS.md':
      '[Name](https://example.org/a) 2603.08378 ' + ']('.repeat(2_000_000),
  });
  const started = performance.now();
  const rows = await run(question('Synthetic lattice gaps', ['https://arxiv.org/abs/2603.08378']), f.read);
  assert.ok(performance.now() - started < 15_000);
  noveltyLookupInputSchema.parse({ lookups: rows, lean: [] });
  const list = rows.find(({ query }) => query.startsWith('openai/math'))!;
  assert.deepEqual(
    list.results.map(({ url }) => url),
    ['https://example.org/good']
  );
  assert.equal(rows.find(({ query }) => query.startsWith('GitHub'))!.results[0]!.url, 'https://github.com/a/b');
  assert.match(rows.find(({ query }) => query === 'Hexagon: 2603.08378')!.limitation!, /could not be read/);
});

test('repair review: entries of a list keep their own name and link in any layout', () => {
  const base = 'https://github.com/a/b/blob/main/CONTENTS.md';
  const found = (list: string) =>
    listedResults(list, base, ['2222.22222'], []).map(({ title, url }) => [title, url.split('/main/')[1]]);
  const one = [['Second', 'b.md']];
  assert.deepEqual(found('[First](a.md) 1111.11111\r\n\r\n[Second](b.md) 2222.22222\r\n'), one);
  assert.deepEqual(found('- [First](a.md) 1111.11111\n- [Second](b.md) 2222.22222'), one);
  assert.deepEqual(found('- [Second](b.md)\n  - [arXiv:2222.22222](https://arxiv.org/abs/2222.22222)'), one);
  assert.deepEqual(found('- **First.** x [Proof](a.md)\n- **Second** 2222.22222 [Proof](b.md)'), one);
});

test('a list of results is matched by source paper before shared words', () => {
  const list = [
    '# Results',
    '| Problem | Result |',
    '| [Other lattice gaps bounded](results/other/README.md) | lattice gap bounded synthetic |',
    '| [Named paper](results/named/README.md) | Answers [the question](https://arxiv.org/abs/2603.08378). |',
    '',
    '[Longer id](results/longer/README.md) cites arXiv 2603.083781.',
    '',
    '[Unsafe](javascript:alert(1)) lattice gap bounded synthetic',
  ].join('\n');
  const found = listedResults(
    list,
    'https://github.com/a/b/blob/main/CONTENTS.md',
    ['2603.08378'],
    ['lattice', 'gap', 'bounded']
  );
  assert.deepEqual(
    found.map(({ url }) => url),
    [
      'https://github.com/a/b/blob/main/results/named/README.md',
      'https://github.com/a/b/blob/main/results/other/README.md',
    ]
  );
});
