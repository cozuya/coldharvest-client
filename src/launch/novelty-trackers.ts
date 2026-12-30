// 0.1.35: where a question's own tracker, a list of announced results or a public repository may already answer it.
// Every row is a lead for the reviewers, never a verdict: what a tracker accepted was often checked by a model alone.
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import {
  arxivAddressId,
  numberedProblemQueries,
  lookupItems,
  lookupObject,
  lookupText,
  lookupTopics,
  searches,
  total,
  type LookupContext,
  type LookupRecord,
  type LookupTiming,
} from './novelty-scholarly.ts';
import { noveltyLookupInputSchema } from '@coldharvest/contracts/go-v2';
import { publicReference, type LookupReader } from './novelty-http.ts';

type Hit = LookupRecord['results'][number];
const rowSchema = noveltyLookupInputSchema.shape.lookups.element;
type Problem = LookupContext['attempt']['problem'];
const kept = 8;
const listLimit = 4 * 1024 * 1024;
/** One lead, or none when a site gave an address this client would not open or the frozen input would not take. */
const lead = (title: unknown, address: string, detail: unknown): Hit[] => {
  const url = publicReference(address)?.href;
  return url && url.length <= 2048
    ? [{ title: lookupText(title, 260) ?? url.slice(0, 260), url, detail: lookupText(detail, 600) }]
    : [];
};
const lines = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');
const words = (value: unknown) => lookupText(value, 700);

/** The Physics Commons problems a question was taken from (`openrsi.foundation/openrsi-physics/#commons/p/PC-2704`). */
export const commonsProblems = (problem: Pick<Problem, 'sources'>) => [
  ...new Set(
    problem.sources.flatMap(({ url }) => {
      const id = /^https:\/\/(?:www\.)?openrsi\.foundation\/openrsi-physics\/?#(?:.*\/)?PC-0*([1-9]\d{0,5})$/iu.exec(
        url
      )?.[1];
      return id ? [Number(id)] : [];
    })
  ),
];
const arxivIds = (problem: Pick<Problem, 'sources'>) => [
  ...new Set(problem.sources.flatMap(({ url }) => arxivAddressId(url) ?? [])),
];
/** Left to Solve's ids for a question: its arXiv papers and Erdős problems. */
export const leftToSolveIds = (problem: Pick<Problem, 'sources'>) => [
  ...arxivIds(problem).map((id) => 'arxiv-' + id),
  ...new Set(
    problem.sources.flatMap(({ url }) => {
      const n = /^https:\/\/(?:www\.)?erdosproblems\.com\/([1-9]\d{0,4})\/?$/iu.exec(url)?.[1];
      return n ? [`Erdos${n}.erdos_${n}`] : [];
    })
  ),
];
/** Public archives of Kourovka Notebook work. Their files are named by problem number; no search reads inside them. */
const notebookArchives = ['JUrban/kour1', 'alunik/kourovka-lean', 'pitmonticone/Kourovka'];
/** Whether a path names problem `17.87`: `17.87-proof.md`, `17_87`, `17-87`, `Problem1787`, `Problem1787b`. */
export function namesProblem(path: string, number: string): boolean {
  const [section, item] = number.split('.');
  return new RegExp(
    `(?<![\\d.]|\\d[_-])${section}[._-]${item}(?![\\d])|problem_?${section}${item}(?![\\d])`,
    'iu'
  ).test(path);
}

/** A page's visible text, without its menus' script and style. */
function pageText(html: string): string {
  const out: string[] = [];
  const pending: DefaultTreeAdapterMap['node'][] = [parse(html)];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.nodeName === 'script' || node.nodeName === 'style') continue;
    if (node.nodeName === '#text') out.push((node as DefaultTreeAdapterMap['textNode']).value);
    if ('childNodes' in node) pending.push(...node.childNodes.toReversed());
  }
  return out.join(' ').replace(/\s+/gu, ' ').trim();
}

/** The entries of a published list of results that name the question's paper, or share enough of its own words. */
export function listedResults(markdown: string, base: string, ids: readonly string[], topic: readonly string[]): Hit[] {
  // One entry is a table row, a top-level list item, or a block between blank lines, with the link that names it.
  const scored = markdown
    .replaceAll('\r\n', '\n')
    .split(/\n[ \t]*\n|\n(?=[ \t]*\||[-*] )/u)
    .flatMap((entry) => {
      // Bounded before any pattern reads it: a list is another site's text.
      const block = entry.slice(0, 8_000);
      const link = /\[([^\]\[]{3,400})\]\(([^)\s]{1,2048})\)/u.exec(block);
      if (!link) return [];
      const url = URL.parse(link[2]!, base);
      if (url?.protocol !== 'https:') return [];
      const lower = block.normalize('NFKC').toLowerCase();
      const named = ids.some((id) => new RegExp(`(?<![\\d.])${RegExp.escape(id)}(?!\\d)`, 'iu').test(block));
      const shared = topic.filter((word) => new RegExp(`(?<!\\p{L})${RegExp.escape(word)}`, 'u').test(lower)).length;
      if (!named && shared < Math.max(3, Math.ceil(topic.length * 0.6))) return [];
      // An entry that opens with its name in bold links only to its proof or paper.
      const bold = /\*\*([^*]{3,260})\*\*/u.exec(block.slice(0, link.index))?.[1];
      const detail = block.replaceAll(/[*_`<>|]|\]\([^()\s]{0,2048}\)|\[/gu, ' ');
      return lead(bold ?? link[1], url.href, detail).map((hit) => ({ score: named ? 1000 : shared, hit }));
    });
  return scored.sort((a, b) => b.score - a.score).map(({ hit }) => hit);
}

export async function trackerLookups(
  context: LookupContext,
  read: LookupReader,
  signal: AbortSignal,
  clock: AbortSignal
): Promise<LookupRecord[]> {
  const { problem } = context.attempt;
  const timing: LookupTiming = { signal, limit: AbortSignal.any([signal, clock]) };
  const group = (spacingMs: number) => searches('Source links', read, timing, spacingMs, kept);
  const body = async (address: string, accept: string, maxBytes = listLimit, acceptStatus?: readonly number[]) => {
    const reply = await read(new URL(address), { accept, maxBytes, signal, ...(acceptStatus && { acceptStatus }) });
    return { status: reply.status, text: reply.body.toString('utf8') };
  };
  const json = async (address: string) => lookupObject(JSON.parse((await body(address, 'application/json')).text));
  const papers = arxivIds(problem).slice(0, 2);
  const topic = lookupTopics(context);
  const number = /kourovka/iu.test(problem.title)
    ? numberedProblemQueries(problem)[0]?.match(/\d{1,2}\.\d{1,3}$/u)?.[0]
    : undefined;
  const phrases = number ? [] : titlePairs(problem.title);

  const commons = async () => {
    const s = group(0);
    for (const n of commonsProblems(problem).slice(0, 2))
      await s.query(`Physics Commons: results accepted for PC-${n}`, async () => {
        const record = await json(
          `https://raw.githubusercontent.com/OpenRSI-Foundation/openrsi-physics/main/data/records/PC-${String(n).padStart(6, '0')}.json`
        );
        const results = lookupItems(record.results ?? []).map(lookupObject);
        const open = words(record.still_open);
        const page: Hit[] = open
          ? [
              ...lead(
                record.title,
                `https://openrsi.foundation/openrsi-physics/#commons/p/PC-${n}`,
                'Still open there: ' + open
              ),
            ]
          : [];
        return {
          hits: results.length + page.length,
          // The best checked first, then the oldest: who answered first matters most.
          results: page.concat(
            results
              .toSorted((a, b) =>
                [a.grade ?? 'Z', a.submitted ?? ''].join(' ') < [b.grade ?? 'Z', b.submitted ?? ''].join(' ') ? -1 : 1
              )
              .flatMap((result) => {
                const issue = /^PCR-0*(\d{1,7})$/u.exec(String(result.id))?.[1];
                const authors = Array.isArray(result.authors) ? result.authors.slice(0, 3).join(', ') : null;
                return issue
                  ? [
                      ...lead(
                        result.title,
                        `https://github.com/OpenRSI-Foundation/physics-commons/issues/${issue}`,
                        lines(
                          `Submitted ${words(result.submitted) ?? 'on an unknown day'}${authors ? ' by ' + authors : ''}; grade ${words(result.grade) ?? 'unknown'}; ${words(lookupObject(result.evidence).level) ?? 'check unknown'}.`,
                          words(result.claim),
                          result.holds_under ? 'Holds under: ' + words(result.holds_under) : null,
                          result.open ? 'Left open: ' + words(result.open) : null
                        )
                      ),
                    ]
                  : [];
              })
          ),
        };
      });
    return s.records;
  };
  const leftToSolve = async () => {
    const s = group(1000);
    for (const id of leftToSolveIds(problem).slice(0, 3))
      await s.query(`Left to Solve: ${id}`, async () => {
        const url = 'https://lefttosolve.com/p/' + encodeURIComponent(id);
        const page = await body(url, 'text/html', listLimit, [404]);
        if (page.status === 404) return { hits: 0, results: [] };
        const text = pageText(page.text);
        const from = text.indexOf('Problems / ');
        return { results: [...lead('Left to Solve: ' + id, url, from < 0 ? text : text.slice(from))] };
      });
    return s.records;
  };
  const github = async () => {
    // GitHub answers ten searches a minute without a key.
    const s = group(1500);
    for (const archive of number ? notebookArchives : [])
      await s.query(`GitHub ${archive}: files named for ${number}`, async () => {
        const listing = await json(`https://api.github.com/repos/${archive}/git/trees/HEAD?recursive=1`);
        const files = lookupItems(listing.tree)
          .map((item) => lookupObject(item).path)
          .filter((path): path is string => typeof path === 'string' && namesProblem(path, number!));
        const rank = (path: string) =>
          /prior|result/iu.test(path) ? 0 : /proof|readme/iu.test(path) ? 1 : path.endsWith('.lean') ? 2 : 3;
        return {
          hits: files.length,
          results: files
            .toSorted((a, b) => rank(a) - rank(b) || a.length - b.length)
            .flatMap((path) =>
              lead(
                path,
                `https://github.com/${archive}/blob/HEAD/${path.split('/').map(encodeURIComponent).join('/')}`,
                null
              )
            ),
          ...(listing.truncated === true && { limitation: 'GitHub listed only part of this repository.' }),
        };
      });
    const search = (label: string, terms: string) =>
      s.query(label, async () => {
        const url = new URL('https://api.github.com/search/repositories');
        url.searchParams.set('q', terms + ' in:name,description,readme');
        url.searchParams.set('per_page', String(kept));
        const found = await json(url.href);
        return {
          hits: total(found.total_count, 0),
          results: lookupItems(found.items).flatMap((item) => {
            const { full_name: name, description } = lookupObject(item);
            return typeof name === 'string' && /^[\w.-]+\/[\w.-]+$/u.test(name)
              ? [...lead(name, 'https://github.com/' + name, description)]
              : [];
          }),
          limitation: 'Repository names, descriptions and READMEs only.',
        };
      });
    for (const id of papers) await search(`GitHub: repositories naming arXiv ${id}`, `"${id}"`);
    // Quoted phrases: loose words match the README of any large repository.
    const quoted = number ? ['Kourovka', number] : phrases.length ? phrases.slice(0, 2) : topic.slice(0, 3);
    if (quoted.length) await search(`GitHub: ${quoted.join(' · ')}`, quoted.map((phrase) => `"${phrase}"`).join(' '));
    return s.records;
  };
  const hexagon = async () => {
    const s = group(1000);
    // Hexagon matches one phrase of at most 50 bytes, so a topic is asked as its neighbouring word pairs.
    const topical = number ? ['Problem ' + number] : phrases.length ? phrases : topic.slice(0, 1);
    for (const phrase of [...papers, ...topical])
      await s.query(`Hexagon: ${phrase}`, async () => {
        const url = new URL('https://hexagonmath.org/api/v1/works');
        url.searchParams.set('q', phrase);
        url.searchParams.set('limit', String(kept));
        const { works, nextCursor } = await json(url.href);
        const rows = lookupItems(works).map(lookupObject);
        return {
          results: rows.flatMap(({ identifier, title, abstract, publishedAt }) =>
            typeof identifier === 'string' && /^\d{4}\.\d{4,6}$/u.test(identifier)
              ? [
                  ...lead(
                    title,
                    'https://hexagonmath.org/abs/' + identifier,
                    lines(typeof publishedAt === 'string' && `Published ${publishedAt.slice(0, 10)}.`, words(abstract))
                  ),
                ]
              : []
          ),
          ...(nextCursor ? { limitation: 'The newest matches only.' } : {}),
        };
      });
    return s.records;
  };
  const lists = async () => {
    const s = group(0);
    for (const [name, address, base] of [
      [
        'openai/math',
        'https://raw.githubusercontent.com/openai/math/main/CONTENTS.md',
        'https://github.com/openai/math/blob/main/CONTENTS.md',
      ],
      [
        'solved-conjectures',
        'https://raw.githubusercontent.com/1337isnot1337/solved-conjectures/main/CONTENTS.md',
        'https://github.com/1337isnot1337/solved-conjectures/blob/main/CONTENTS.md',
      ],
    ] as const)
      await s.query(
        `${name}: listed results on ${papers.map((id) => 'arXiv ' + id).join(', ') || topic.slice(0, 6).join(' ')}`,
        async () => {
          const { text } = await body(address, 'text/plain');
          const found = listedResults(text, base, number ? [...papers, number] : papers, topic);
          return { hits: found.length, results: found, limitation: 'Titles and short descriptions only.' };
        }
      );
    return s.records;
  };
  // A row the frozen input would refuse is left out, never the check with it.
  return (await Promise.all([commons(), leftToSolve(), github(), hexagon(), lists()]))
    .flat()
    .filter((row) => rowSchema.safeParse(row).success);
}

/** Up to three pairs of neighbouring content words of a title, the longest first, each within Hexagon's 50 bytes. */
export function titlePairs(title: string): string[] {
  const parts = title.normalize('NFKC').match(/[\p{L}][\p{L}\p{M}’'-]*|[^\s\p{L}]+/gu) ?? [];
  const small = new Set('a an and are as at be by for from in is it its of on or that the to via with'.split(' '));
  const content = (word: string | undefined) =>
    word !== undefined && word.length > 2 && /^\p{L}/u.test(word) && !small.has(word.toLowerCase());
  return [
    ...new Set(
      parts.flatMap((word, i) =>
        content(word) && content(parts[i + 1]) ? [(word + ' ' + parts[i + 1]!).toLowerCase()] : []
      )
    ),
  ]
    .filter((pair) => Buffer.byteLength(pair) <= 50)
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
}
