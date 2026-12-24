import { postSolveNoveltyOutputSchema, sourceKey, type PostSolveNoveltyOutput } from '@coldharvest/contracts/go-v2';
import { addressDoi, registryRecord, zenodoLanding, type Registry } from './novelty-doi.ts';
import { politeReader, type LookupReader } from './novelty-http.ts';
import { arxivAddressId, arxivRecords, type ArxivRecord } from './novelty-scholarly.ts';
import { isOriginalNoveltySource } from './novelty-source.ts';

/**
 * go-v2.68 (Batch F, the owner's novelty pilot): before a report names a source it could not read, the client looks
 * at each such address again (a same-or-stronger proof it could not read, or a material coverage gap's address).
 *
 * - A search page or a service address is not a source: it is not listed as unread (a gap keeps its words).
 * - A Zenodo record (`zenodo.org/records/N`, `doi.org/10.5281/zenodo.N`) is read from its page, which Zenodo's
 *   robots.txt allows (its `/api` it does not), at its crawl delay. A page that answers 410 Gone is a record that no
 *   longer exists: it is named so and is not unread. A listed one is named with DataCite's metadata.
 * - An arXiv paper is read through arXiv's API and named with its record.
 *
 * A record the client read is still unread: the client never compares a work with the result, so the reviewer's
 * "could not read" stands until a reviewer reads it. Nothing else in the report changes.
 */
export const unreadCheckTime = 45_000;
const zenodoReads = 3;
const arxivReads = 10;

export type UnreadShape =
  | { readonly kind: 'not_source' }
  | { readonly kind: 'zenodo'; readonly id: string; readonly doi: string }
  | { readonly kind: 'arxiv'; readonly id: string }
  | { readonly kind: 'other' };

// Query parameters that make an address a search (`?q=`, `?query=`, `?search_query=`, WordPress's `?s=`).
const searchParameters = new Set([
  'q',
  'query',
  'search',
  'search_query',
  'searchtext',
  'searchterm',
  'term',
  'terms',
  'keyword',
  'keywords',
  's',
]);

// Endpoints whose search query makes them a search (`/search?q=`, `github.com/o/r/issues?q=`, `/scholar?q=`,
// `/api/query?search_query=`, `/works?search=`).
const listingEndpoints = new Set(['search', 'issues', 'pulls', 'discussions', 'scholar', 'results', 'query', 'works']);

/** What an unread address is: a Zenodo record, an arXiv paper, no source at all (a search, a site or API root), or other. */
export function unreadShape(value: string): UnreadShape {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return { kind: 'other' };
  const doi = addressDoi(value);
  const zenodo = doi ? /^10\.5281\/zenodo\.(\d{1,12})$/u.exec(doi)?.[1] : undefined;
  if (doi && zenodo) return { kind: 'zenodo', id: zenodo, doi };
  const arxiv = arxivAddressId(value);
  if (arxiv) return { kind: 'arxiv', id: arxiv };
  const segments = url.pathname.split('/').filter(Boolean);
  const host = url.hostname.toLowerCase();
  // A query alone never makes an address a search, nor does a `search` segment: a document's address may carry either
  // (`/stable/1234?searchText=`, `zbmath.org/?q=an:...`, `/search/paper.pdf`). An endpoint asked a search query is one.
  const last = segments.at(-1)?.toLowerCase();
  const searched = [...url.searchParams.keys()].some((name) => searchParameters.has(name.toLowerCase()));
  if (
    (searched && last !== undefined && listingEndpoints.has(last)) ||
    (!segments.length && !url.search) ||
    (host.startsWith('api.') && segments.length <= 1 && !url.search)
  )
    return { kind: 'not_source' };
  return { kind: 'other' };
}

/** The addresses a report gives as unread (a same-or-stronger proof it could not read, a material gap's address). */
export function unreadAddresses(output: PostSolveNoveltyOutput, originalKeys: readonly string[] = []) {
  return [
    ...new Set([
      ...output.sources.filter(decisive).map(({ url }) => url),
      ...output.coverage.flatMap(({ material, url }) => (material && url !== null ? [url] : [])),
    ]),
  ].filter((url) => {
    // A Zenodo record is the target's own under either of its addresses.
    const shape = unreadShape(url);
    return ![
      url,
      ...(shape.kind === 'zenodo' ? ['https://doi.org/' + shape.doi, 'https://zenodo.org/records/' + shape.id] : []),
    ].some((address) => isOriginalNoveltySource(address, originalKeys));
  });
}

type Source = PostSolveNoveltyOutput['sources'][number];
const decisive = (source: Source) =>
  (source.access === 'blocked' || source.access === 'unavailable') &&
  source.evidenceKind === 'proof' &&
  (source.relation === 'same_result' || source.relation === 'stronger');

const withdrawnTitle = ' (withdrawn: no longer exists)';
const bounded = (value: string, max: number) =>
  value.length <= max
    ? value
    : value
        .slice(0, max - 1)
        .toWellFormed()
        .trimEnd() + '…';
const people = (authors: readonly string[]) =>
  authors.length ? ' by ' + authors.slice(0, 3).join('; ') + (authors.length > 3 ? ' and others' : '') : '';
const quoted = (title: string | null) => (title ? `"${title}"` : 'an untitled work');

export const notSourceNote = (url: string) =>
  `${url} is a search page or a service address, not a source, so the check does not list it as an unread source.`;
export const withdrawnNote = (url: string) =>
  `${url} no longer exists: Zenodo answers 410 Gone for it (deleted or withdrawn), so no one can read it. The check does not list it as an unread source.`;
const zenodoNote = (url: string, registry: Registry, files: readonly string[]) =>
  `DataCite lists ${url} as ${quoted(registry.title)}${people(registry.authors)}${
    registry.date ? ', dated ' + registry.date : ''
  }${files.length ? '; Zenodo names its files ' + files.slice(0, 3).join(', ') : ''}. This is registry metadata; the client did not compare the work with this result.`;
// arXiv's API answers with a paper's latest version (first posted on its first version's date), whatever edition the
// report cited, so the note says which it names.
const arxivNote = (url: string, id: string, record: ArxivRecord) =>
  `${url}: the arXiv API lists the latest version of arXiv ${id} as ${quoted(record.title)}${people(record.authors)}${
    record.published ? ', first posted ' + record.published : ''
  }. The client did not compare it with this result.`;

export interface UnreadCheck {
  readonly output: PostSolveNoveltyOutput;
  /** What the client found, one note per address it changed or named, in the report's order. */
  readonly notes: readonly string[];
}

export interface UnreadReading {
  readonly read: LookupReader;
  readonly signal: AbortSignal;
  /** Called once before the first record is read, when there is one to read. */
  readonly announce?: () => Promise<void>;
  /** The hosts read at a crawl delay, and that delay (Zenodo's ten seconds unless a test shortens it). */
  readonly crawlDelays?: ReadonlyMap<string, number>;
}

/** The report with its unread addresses looked at again, and the notes that say what was found. */
export async function checkUnreadSources(
  output: PostSolveNoveltyOutput,
  { read, signal, announce, crawlDelays }: UnreadReading,
  originalKeys: readonly string[] = [],
  /** go-v2.80: papers a person supplied: a gap there names a part the reviewer was not given, whatever the address does. */
  supplied: readonly string[] = []
): Promise<UnreadCheck> {
  const given = new Set(supplied.map(sourceKey));
  const unread = unreadAddresses(output, originalKeys).filter((url) => !given.has(sourceKey(url)));
  if (!unread.length) return { output, notes: [] };
  const shapes = unread.map((url) => ({ url, shape: unreadShape(url) }));
  const limit = AbortSignal.any([signal, AbortSignal.timeout(unreadCheckTime)]);
  // One request at a time to Zenodo at its pace (shared with whatever shares `read`), and none to a host that asked
  // to be left alone.
  const reading = politeReader(read, crawlDelays);
  const withdrawn = new Set<string>();
  const named = new Map<string, string>();
  const quietly = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch {
      // A record that could not be read leaves its address as the report gave it.
      signal.throwIfAborted();
    }
  };
  const zenodo = new Map<string, { doi: string; urls: string[] }>();
  for (const { url, shape } of shapes)
    if (shape.kind === 'zenodo') {
      const record = zenodo.get(shape.id) ?? { doi: shape.doi, urls: [] };
      record.urls.push(url);
      zenodo.set(shape.id, record);
    }
  const arxiv = shapes.flatMap(({ url, shape }) => (shape.kind === 'arxiv' ? [{ url, id: shape.id }] : []));
  const ids = [...new Set(arxiv.map(({ id }) => id))].slice(0, arxivReads);
  if (zenodo.size || ids.length) await announce?.();
  await Promise.all([
    (async () => {
      for (const [id, { doi, urls }] of [...zenodo].slice(0, zenodoReads)) {
        if (limit.aborted) break;
        await quietly(async () => {
          // DataCite first: it names the record, and the versions a redirected page may show.
          const registry = await registryRecord(doi, reading, limit).catch(() => {
            signal.throwIfAborted();
            return null;
          });
          const landing = await zenodoLanding(id, reading, limit, registry?.versions);
          if (landing.withdrawn) {
            for (const url of urls) withdrawn.add(url);
            return;
          }
          if (registry) for (const url of urls) named.set(url, zenodoNote(url, registry, landing.files));
        });
      }
    })(),
    ids.length
      ? quietly(async () => {
          const records = await arxivRecords(ids, reading, limit);
          for (const { url, id } of arxiv) {
            const record = records.get(id);
            if (record) named.set(url, arxivNote(url, id, record));
          }
        })
      : null,
  ]);
  signal.throwIfAborted();
  const notSource = new Set(shapes.flatMap(({ url, shape }) => (shape.kind === 'not_source' ? [url] : [])));
  const dropped = (url: string | null): url is string => url !== null && (notSource.has(url) || withdrawn.has(url));
  // The whole change when it fits the report's limits, else only what takes the address off the unread list (a source's
  // relation, a gap's address), which never grows the report; the notes then say the rest.
  const revise = (full: boolean): PostSolveNoveltyOutput => ({
    ...output,
    sources: output.sources.map((source) =>
      !decisive(source) || !dropped(source.url)
        ? source
        : !full
          ? { ...source, relation: 'related' as const }
          : withdrawn.has(source.url)
            ? {
                ...source,
                access: 'unavailable' as const,
                evidenceKind: 'context' as const,
                relation: 'related' as const,
                title: source.title.slice(0, 500 - withdrawnTitle.length).toWellFormed() + withdrawnTitle,
              }
            : { ...source, evidenceKind: 'context' as const, relation: 'related' as const }
    ),
    coverage: output.coverage.map((gap) =>
      !gap.material || !dropped(gap.url)
        ? gap
        : !withdrawn.has(gap.url)
          ? { ...gap, url: null }
          : !full
            ? { ...gap, url: null, material: false }
            : {
                ...gap,
                url: null,
                material: false,
                detail: bounded(
                  `No longer exists: ${gap.url} (Zenodo answers 410 Gone: deleted or withdrawn). ${gap.detail}`,
                  2000
                ),
              }
    ),
  });
  const notes = (changed: boolean) =>
    unread.flatMap((url) =>
      changed && notSource.has(url)
        ? [notSourceNote(url)]
        : changed && withdrawn.has(url)
          ? [withdrawnNote(url)]
          : named.has(url)
            ? [named.get(url)!]
            : []
    );
  for (const full of [true, false]) {
    const parsed = postSolveNoveltyOutputSchema.safeParse(revise(full));
    if (parsed.success) return { output: parsed.data, notes: notes(true) };
  }
  return { output, notes: notes(false) };
}
