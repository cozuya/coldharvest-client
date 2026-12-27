import { noveltyLookupSchema } from '@coldharvest/contracts/go-v2';
import { startTags } from './html-tags.ts';
import { LookupUnavailable, publicReference, type LookupReader } from './novelty-http.ts';
import { noveltyLookupIdentity } from './novelty-source.ts';
import {
  lookupText,
  numberedProblemQueries,
  searchWords,
  type LookupContext,
  type LookupRecord,
} from './novelty-scholarly.ts';

/**
 * go-v2.66 (Batch D1): a high-relevance DOI's registry metadata, for a check whose reviewer may not be able to read the
 * work itself (a Zenodo record OpenAlex named, which the reviewer could not open). DataCite gives the registry's
 * record. For a Zenodo DOI, Zenodo's page for the record (go-v2.68, Batch F: its robots.txt disallows its `/api` but for
 * a record's files) says whether the record was withdrawn, which version a concept DOI shows and the work's files. The
 * row says what the registry claims. It is never a checked proof.
 */
export const doiMetadataLimit = 3;
export const doiMetadataClaim = 'Registry metadata: a metadata claim, not a checked proof.';
const metadataBytes = 512 * 1024;
const detailMax = 2000;
const zenodoDoi = /^10\.5281\/zenodo\.(\d{1,12})$/u;
// OpenAlex search rows only: their hits carry the work's DOI (a Semantic Scholar hit keeps its own page address), and
// a catalog source's citation lookups name the target's source, never earlier work.
const searchedServices = new Set<LookupRecord['service']>(['OpenAlex']);
const citationQuery = /^(?:Source |Works citing |Citation lookup)/u;

/** The doi.org address of a DOI, each path segment encoded (parentheses too, which some readers mangle). */
export function doiAddress(doi: string) {
  return (
    'https://doi.org/' + doi.split('/').map(encodeURIComponent).join('/').replaceAll('(', '%28').replaceAll(')', '%29')
  );
}

/** The DOI an address names: a doi.org address, or a Zenodo record (whose DOI is `10.5281/zenodo.<id>`). */
export function addressDoi(value: string | null | undefined): string | null {
  if (!value) return null;
  const stated = /^(?:doi:\s*)?(10\.\d{4,9}\/\S+)$/iu.exec(value.trim())?.[1];
  if (stated) return stated.toLowerCase();
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./u, '');
  if (host === 'doi.org' || host === 'dx.doi.org')
    return /^\/(10\.\d{4,9}\/\S+)$/u.exec(path)?.[1]?.toLowerCase() ?? null;
  if (host === 'zenodo.org') {
    const stated = /^\/doi\/(10\.\d{4,9}\/\S+)$/u.exec(path)?.[1];
    if (stated) return stated.toLowerCase();
    const id = /^\/(?:api\/)?records?\/(\d{1,12})(?:\/|$)/u.exec(path)?.[1];
    return id ? '10.5281/zenodo.' + id : null;
  }
  return null;
}

/**
 * The DOIs worth a metadata lookup, most relevant first, at most `doiMetadataLimit`: the participant's supplied paper,
 * then (go-v2.68, Batch F) the addresses an earlier check of this attempt could not read, latest first, then the
 * accepted screen's leads (material first; a recorded DOI before one read from the address), then OpenAlex
 * search results whose titles share at least two words with the problem and claim (the most shared first, then in
 * search order). The target's own sources (by address and by recorded identity) are not earlier work, and an arXiv
 * DOI has its own lookups.
 */
export function doiMetadataCandidates(
  context: LookupContext,
  records: readonly LookupRecord[],
  supplied?: string,
  earlierUnread: readonly string[] = []
) {
  const own = new Set(
    context.attempt.problem.sources.flatMap((source) =>
      [addressDoi(source.url), addressDoi(noveltyLookupIdentity(source))].filter((doi): doi is string => !!doi)
    )
  );
  const chosen: string[] = [];
  const add = (doi: string | null) => {
    if (doi && !own.has(doi) && !doi.startsWith('10.48550/') && !chosen.includes(doi)) chosen.push(doi);
  };
  add(addressDoi(supplied));
  for (const address of earlierUnread) add(addressDoi(address));
  for (const { source } of context.screeningLeads ?? []) add(addressDoi(source.sourceId) ?? addressDoi(source.url));
  const words = new Set([
    ...searchWords(context.attempt.problem.title),
    ...searchWords(context.attempt.problem.statement),
    ...searchWords(context.claim.statement),
  ]);
  const scored = records
    .filter((row) => searchedServices.has(row.service) && !citationQuery.test(row.query))
    .flatMap((row) => row.results)
    .flatMap((hit, order) => {
      const doi = addressDoi(hit.url);
      const shared = searchWords(hit.title).filter((word) => words.has(word)).length;
      return doi && shared >= 2 ? [{ doi, shared, order }] : [];
    })
    .sort((a, b) => b.shared - a.shared || a.order - b.order);
  for (const { doi } of scored) add(doi);
  return chosen.slice(0, doiMetadataLimit);
}

type Fields = Readonly<Record<string, unknown>>;
const object = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown, max = detailMax) => lookupText(value, max);
const day = (value: unknown) => /^\d{4}(?:-\d{2}(?:-\d{2})?)?/u.exec(typeof value === 'string' ? value : '')?.[0];

/** What DataCite says of a DOI's work. Its plain text is read as it is (a `<` there is mathematics). */
export interface Registry {
  readonly title: string | null;
  readonly authors: readonly string[];
  readonly date: string | null;
  readonly abstract: string | null;
  readonly version: string | null;
  readonly landing: string | null;
  /** The DOIs DataCite lists as this work's versions (a Zenodo concept DOI lists each version's). */
  readonly versions: readonly string[];
  /** The license DataCite states for the work (its first rights entry's identifier, else its words), if any. */
  readonly license?: string | null;
}

function dataciteRecord(payload: Fields, doi: string, abstractLimit = detailMax): Registry {
  const data = object(payload.data);
  const attributes = object(data.attributes);
  const named = typeof attributes.doi === 'string' ? attributes.doi : typeof data.id === 'string' ? data.id : null;
  if (!Object.keys(attributes).length || (named !== null && named.toLowerCase() !== doi))
    throw new LookupUnavailable('Unrecognized response format.');
  const issued = list(attributes.dates)
    .map(object)
    .find((entry) => entry.dateType === 'Issued')?.date;
  return {
    title: text(object(list(attributes.titles)[0]).title, 500),
    authors: list(attributes.creators).flatMap((creator) => {
      const { name, givenName, familyName } = object(creator);
      const full = text(name, 200) ?? text([givenName, familyName].filter(Boolean).join(' '), 200);
      return full ? [full] : [];
    }),
    date: day(issued) ?? day(String(attributes.publicationYear ?? '')) ?? null,
    abstract: text(
      list(attributes.descriptions)
        .map(object)
        .find((entry) => entry.descriptionType === 'Abstract')?.description,
      abstractLimit
    ),
    version: text(attributes.version, 100),
    license: ((rights) => text(rights.rightsIdentifier, 100) ?? text(rights.rights, 200) ?? null)(
      object(list(attributes.rightsList)[0])
    ),
    landing: publicReference(attributes.url)?.href ?? null,
    versions: list(attributes.relatedIdentifiers)
      .map(object)
      .flatMap(({ relatedIdentifier, relatedIdentifierType, relationType }) =>
        relationType === 'HasVersion' &&
        typeof relatedIdentifierType === 'string' &&
        relatedIdentifierType.toUpperCase() === 'DOI' &&
        typeof relatedIdentifier === 'string'
          ? [relatedIdentifier.toLowerCase()]
          : []
      ),
  };
}

async function readJson(url: string, read: LookupReader, signal: AbortSignal, timeoutMs?: number) {
  const reply = await read(new URL(url), {
    accept: 'application/json',
    maxBytes: metadataBytes,
    signal,
    ...(timeoutMs && { timeoutMs }),
  });
  const parsed: unknown = JSON.parse(reply.body.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new LookupUnavailable('Unrecognized response format.');
  return parsed as Fields;
}

/** go-v2.68 (Batch F): DataCite's record of a DOI. A DOI DataCite does not hold fails with status 404. */
export async function registryRecord(doi: string, read: LookupReader, signal: AbortSignal) {
  return dataciteRecord(
    await readJson('https://api.datacite.org/dois/' + doi.split('/').map(encodeURIComponent).join('/'), read, signal),
    doi
  );
}

const landingBytes = 4 * 1024 * 1024;
/** The words a check uses for a record Zenodo withdrew. */
export const zenodoWithdrawn =
  'Zenodo answers 410 Gone for this record: it was deleted or withdrawn, and no one can read it.';

/**
 * go-v2.68 (Batch F, the owner's novelty pilot): what Zenodo's page for a record says. A page that answers 410 Gone is
 * a record Zenodo deleted or withdrew (DataCite still answers for its DOI). A listed page is the version it shows (a
 * concept's page is its latest version's) with the files it links; when it links none, the record's file list names
 * them. A record Zenodo does not hold fails with status 404.
 */
export type ZenodoLanding =
  | { readonly withdrawn: true }
  | {
      readonly withdrawn: false;
      readonly id: string;
      readonly files: readonly string[];
      /** Why the record's file list could not be read, when the page linked no file and the list failed. */
      readonly unlisted: string | null;
    };

const onZenodo = (url: URL) =>
  url.hostname
    .toLowerCase()
    .replace(/\.$/u, '')
    .replace(/^www\./u, '') === 'zenodo.org';
function linkedFiles(html: string, id: string) {
  const files = new Set<string>();
  const path = new RegExp(`^/records/${id}/files/([^/]+)$`, 'u');
  // Read with the tokenizer alone, so no page can multiply into a tree too large to hold (`startTags`).
  startTags(html, (name, attribute) => {
    const href = name === 'a' ? attribute('href') : null;
    const url = href === null ? null : URL.parse(href, 'https://zenodo.org/');
    const key = url && onZenodo(url) ? path.exec(url.pathname)?.[1] : undefined;
    if (key)
      try {
        files.add(decodeURIComponent(key));
      } catch {
        // An address that does not decode names no file.
      }
    return false;
  });
  return [...files];
}

export async function zenodoLanding(
  id: string,
  read: LookupReader,
  signal: AbortSignal,
  versions: readonly string[] = []
): Promise<ZenodoLanding> {
  const reply = await read(new URL('https://zenodo.org/records/' + id), {
    accept: 'text/html',
    maxBytes: landingBytes,
    signal,
    acceptStatus: [410],
  });
  // Only a record page's answer counts: a 410 from wherever a redirect led is no withdrawal of this record.
  const shown = onZenodo(reply.url) ? /^\/records?\/(\d{1,12})\/?$/u.exec(reply.url.pathname)?.[1] : undefined;
  if (!shown) throw new LookupUnavailable('The Zenodo record page moved to an unrecognized address.');
  // Another record's page counts only as a version DataCite lists for this one (a concept's page is its latest's).
  if (shown !== id && !versions.includes('10.5281/zenodo.' + shown))
    throw new LookupUnavailable(
      'The Zenodo record page showed another record, which DataCite does not list as its version.'
    );
  if (reply.status === 410) return { withdrawn: true };
  let files = linkedFiles(reply.body.toString('utf8'), shown);
  let unlisted: string | null = null;
  if (!files.length)
    try {
      // Zenodo's robots.txt allows a record's file list (`/api/records/*/files`), though not the rest of its API.
      const listed = await readJson(`https://zenodo.org/api/records/${shown}/files`, read, signal);
      if (!Array.isArray(listed.entries)) throw new LookupUnavailable('Unrecognized response format.');
      files = listed.entries.flatMap((entry) => {
        const key = object(entry).key;
        return typeof key === 'string' && key ? [key] : [];
      });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof LookupUnavailable && error.status === 404))
        unlisted = error instanceof LookupUnavailable ? error.message : 'Response could not be read.';
    }
  return { withdrawn: false, id: shown, files: files.slice(0, 64), unlisted };
}

/** A record's file through Zenodo's files API, which its robots.txt allows. */
export const zenodoFileAddress = (id: string, key: string) =>
  publicReference(`https://zenodo.org/api/records/${id}/files/${encodeURIComponent(key)}/content`)?.href ?? null;

const failure = (error: unknown, timing: AbortSignal) =>
  timing.aborted
    ? 'The direct lookup time limit elapsed.'
    : error instanceof LookupUnavailable
      ? error.message
      : 'Response could not be read.';

/** One DOI's row: null when the DOI is not registered with DataCite and is no Zenodo record (other lookups cover it). */
async function doiMetadata(doi: string, read: LookupReader, signal: AbortSignal, limit: AbortSignal) {
  const limitations: string[] = [];
  let registry: Registry | null = null;
  let unregistered = false;
  try {
    registry = await registryRecord(doi, read, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof LookupUnavailable && error.status === 404) unregistered = true;
    else limitations.push('DataCite metadata could not be read: ' + failure(error, limit));
  }
  const zenodoId = zenodoDoi.exec(doi)?.[1];
  let landing: ZenodoLanding | null = null;
  let absent = !zenodoId;
  if (zenodoId)
    try {
      landing = await zenodoLanding(zenodoId, read, signal, registry?.versions);
      if (!landing.withdrawn && landing.unlisted)
        limitations.push('The Zenodo file list could not be read: ' + landing.unlisted);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof LookupUnavailable && error.status === 404) absent = true;
      else limitations.push('The Zenodo record page could not be read: ' + failure(error, limit));
    }
  if (unregistered && absent) return null;
  const row: LookupRecord = {
    service: 'DOI metadata',
    query: text('DOI ' + doi, 500)!,
    hits: 0,
    results: [],
    limitation: null,
  };
  if (registry || landing) {
    const listed = landing && !landing.withdrawn ? landing : null;
    const sources = [registry && 'DataCite', landing && 'the Zenodo record page'].filter(Boolean).join(' and ');
    const resolved = listed && listed.id !== zenodoId ? '10.5281/zenodo.' + listed.id : null;
    const version = registry?.version ?? null;
    const authors = registry?.authors ?? [];
    const pdf = listed?.files.find((key) => /\.pdf$/iu.test(key));
    const fullText = listed && pdf ? zenodoFileAddress(listed.id, pdf) : null;
    const head = [
      doiMetadataClaim + ' From ' + sources + '.',
      landing?.withdrawn ? zenodoWithdrawn : null,
      resolved ? `The concept DOI resolves to version DOI ${resolved}.` : version ? 'Version ' + version + '.' : null,
      authors.length
        ? 'Authors: ' +
          authors.slice(0, 6).join('; ') +
          (authors.length > 6 ? `; and ${authors.length - 6} more` : '') +
          '.'
        : null,
      registry?.date ? 'Dated ' + registry.date + '.' : null,
      fullText ? 'Full text named by the record: ' + fullText + '.' : null,
      'DOI address: ' + doiAddress(resolved ?? doi) + '.',
    ]
      .filter(Boolean)
      .join(' ');
    const abstract = registry?.abstract ?? null;
    const room = detailMax - head.length - ' Abstract: '.length;
    const detail = abstract && room > 40 ? head + ' Abstract: ' + text(abstract, room) : head;
    const address = landing?.withdrawn
      ? doiAddress(doi)
      : (fullText ??
        (listed ? 'https://zenodo.org/records/' + listed.id : null) ??
        registry?.landing ??
        doiAddress(doi));
    row.results = [{ title: registry?.title ?? 'DOI ' + doi, url: address, detail: text(detail)! }];
    row.hits = 1;
  }
  row.limitation = limitations.join(' ') || null;
  return row;
}

/** go-v2.66 (Batch D1): the metadata rows for the candidates, one per DOI, read one at a time within the lookup time. */
export async function doiMetadataLookups(
  context: LookupContext,
  records: readonly LookupRecord[],
  read: LookupReader,
  signal: AbortSignal,
  clock: AbortSignal,
  supplied?: string,
  earlierUnread: readonly string[] = []
) {
  const limit = AbortSignal.any([signal, clock]);
  const rows: LookupRecord[] = [];
  for (const doi of doiMetadataCandidates(context, records, supplied, earlierUnread)) {
    signal.throwIfAborted();
    const row = await doiMetadata(doi, read, signal, limit);
    if (row) rows.push(row);
  }
  return rows;
}

// DataCite combines plain words with AND and does not stem possessives. Search distinctive
// title prefixes alone first, so adding a term cannot hide the only relevant record.
export function dataCiteQueries(title: string, statement: string) {
  const words = searchWords(title + ' ' + statement);
  const names = new Set<string>();
  for (const sentence of statement.normalize('NFKC').split(/[.!?…\n]+/u)) {
    const words = sentence.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’]s\b)?/gu);
    let first = true;
    for (const [token] of words) {
      const word = token.replace(/['’]s$/u, '');
      if ((!first || word !== token) && /^\p{Lu}/u.test(word)) names.add(word.toLowerCase());
      first = false;
    }
  }
  const score = (word: string) => (names.has(word) ? 50 : 0) + word.length;
  const terms = words
    .filter(
      (word) =>
        !/^(?:kourovka|notebook|questions?|exists?|finite|given|determine|consider|suppose|assume|find|give|decide|whether|following|every|there|such|integers?)$/u.test(
          word
        )
    )
    .sort((a, b) => score(b) - score(a))
    .slice(0, 3);
  const singles = terms.map((word) => 'titles.title:' + word + '*');
  return [...singles, ...singles.slice(1).map((term) => singles[0] + ' AND ' + term)];
}

/** The part of an abstract searched for an author's sentence: a registry record's text has no useful upper bound. */
const abstractScanMax = 8000;

type CatalogSource = LookupContext['attempt']['problem']['sources'][number];

function sourceDoi(source: CatalogSource) {
  const id = noveltyLookupIdentity(source);
  return id.startsWith('arxiv:') ? '10.48550/arXiv.' + id.slice(6) : (addressDoi(id) ?? addressDoi(source.url));
}

function familyName(name: string) {
  return name.includes(',') ? name.split(',')[0]! : queryName(name).split(' ').at(-1)!;
}

function queryName(value: string) {
  return value
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N} -]/gu, ' ')
    .split(/\s+/u)
    .map((word) => word.replace(/^-+|-+$/gu, ''))
    .filter((word) => word && !/^(?:AND|OR|NOT)$/iu.test(word))
    .join(' ')
    .slice(0, 70)
    .trim();
}

function sourceQueries(names: string[], sourceTitle: string, title: string, statement: string) {
  const words = searchWords(sourceTitle).sort((a, b) => b.length - a.length);
  const queries = new Set<string>();
  const quote = (name: string) => (name.includes(' ') ? '"' + name + '"' : name);
  function authors(pair: string[]) {
    if (pair.length >= 2) queries.add('descriptions.description:(' + pair.slice(0, 2).map(quote).join(' AND ') + ')');
  }
  authors(names.length === 1 && words[0] ? [names[0]!, words[0]] : names);
  if (words.length >= 2) queries.add('titles.title:(' + words.slice(0, 2).join(' AND ') + ')');
  // Abstracts may shorten a compound surname. Try the other two authors as well.
  if (names.slice(0, 2).some((name) => name.includes(' '))) authors(names.filter((name) => !name.includes(' ')));
  for (const label of numberedProblemQueries({ title, statement })) {
    const split = label.lastIndexOf(' ');
    const name = queryName(label.slice(0, split));
    if (!name) continue;
    const terms = '(' + quote(name) + ' AND "' + label.slice(split + 1) + '")';
    queries.add('titles.title:' + terms + ' OR descriptions.description:' + terms);
  }
  return [...queries];
}

function excerpt(abstract: string | null, names: string[]) {
  if (!abstract) return null;
  const authors = names.map((name) => new RegExp('(?<![\\p{L}\\p{N}])' + name + '(?![\\p{L}\\p{N}])', 'iu'));
  if (authors.length)
    for (const { segment, index } of new Intl.Segmenter('en', { granularity: 'sentence' }).segment(abstract)) {
      if (authors.some((name) => name.test(segment))) return text(abstract.slice(index), 400);
    }
  return text(abstract, 400);
}

export async function dataCiteSearch(
  title: string,
  statement: string,
  read: LookupReader,
  signal: AbortSignal,
  sources: readonly CatalogSource[] = [],
  authors: readonly string[] = [],
  totalMs = 45_000
): Promise<LookupRecord | null> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(totalMs)]);
  let paused = false;
  const request = async (url: string) => {
    const current = AbortSignal.any([limit, AbortSignal.timeout(25_000)]);
    try {
      return await readJson(url, read, current, 25_000);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof LookupUnavailable && (error.status === 429 || error.retryAfter !== null)) paused = true;
      throw error;
    }
  };
  const source = sources.find(sourceDoi);
  const doi = source && sourceDoi(source);
  const own = new Set(sources.map((entry) => sourceDoi(entry)?.toLowerCase()));
  let sourceTitle = source?.title ?? '';
  let families = authors.map(familyName).filter(Boolean);
  const missing: string[] = [];
  signal.throwIfAborted();
  if (doi && !families.length) {
    try {
      const payload = await request(
        'https://api.datacite.org/dois/' + doi.split('/').map(encodeURIComponent).join('/')
      );
      const work = dataciteRecord(payload, doi.toLowerCase());
      // A catalog source can be titled by its address, which has no words to search for.
      if (searchWords(sourceTitle).length < 2) sourceTitle = work.title ?? sourceTitle;
      for (const version of work.versions) own.add(version);
      families = list(object(object(payload.data).attributes).creators)
        .map(object)
        .map((creator) => text(creator.familyName) ?? familyName(text(creator.name) ?? ''));
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof LookupUnavailable && error.status === 404)) missing.push('source ' + doi.slice(0, 120));
    }
  }
  const names = [...new Set(families.map(queryName).filter(Boolean))].sort((a, b) => b.length - a.length);
  const first = sourceQueries(names, sourceTitle, title, statement);
  const queries = [...first, ...dataCiteQueries(title, statement)];
  if (!queries.length) return null;
  const pages = new Map<string, unknown[]>();
  const pending = queries.values();
  async function search() {
    for (const query of pending) {
      if (limit.aborted || paused) break;
      const url = new URL('https://api.datacite.org/dois');
      url.search = new URLSearchParams({ query, 'page[size]': '6', sort: '-created' }).toString();
      try {
        const payload = await request(url.href);
        if (Array.isArray(payload.data)) pages.set(query, payload.data.slice(0, 6));
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  await Promise.all([search(), search(), search()]);
  signal.throwIfAborted();

  // Read pages in query order, independent of network timing. Trimming removes leads from the end.
  const found = new Map<
    string,
    { lead: LookupRecord['results'][number]; oldest: string; newest: string; priority: boolean }
  >();
  const seen = new Set<string>();
  for (const query of queries) {
    const page = pages.get(query);
    if (!page) {
      missing.push(query);
      continue;
    }
    for (const data of page) {
      const attributes = object(object(data).attributes);
      const id = addressDoi(text(attributes.doi ?? object(data).id, 300));
      if (!id || own.has(id) || seen.has(id)) continue;
      let work: Registry;
      try {
        work = dataciteRecord({ data }, id, abstractScanMax);
      } catch {
        continue;
      }
      if (work.versions.some((version) => own.has(version))) continue;
      if (sourceTitle && work.title?.toLowerCase() === sourceTitle.toLowerCase()) continue;
      const date =
        day(attributes.registered) ?? day(attributes.created) ?? day(attributes.published) ?? work.date ?? '';
      const lead = noveltyLookupSchema.shape.results.element.safeParse({
        title: work.title,
        url: work.landing ?? doiAddress(id),
        detail: excerpt(work.abstract, names),
      });
      if (!lead.success) continue;
      seen.add(id);
      const key =
        zenodoDoi.test(id) && work.authors.length ? JSON.stringify([work.title, work.authors]).toLowerCase() : id;
      const previous = found.get(key);
      if (!previous) found.set(key, { lead: lead.data, oldest: date, newest: date, priority: first.includes(query) });
      else {
        if (date && (!previous.oldest || date < previous.oldest)) previous.oldest = date;
        if (date > previous.newest) {
          previous.newest = date;
          previous.lead = lead.data;
        }
      }
    }
  }
  const results = [...found.values()]
    .sort((a, b) => Number(b.priority) - Number(a.priority) || b.newest.localeCompare(a.newest))
    .slice(0, 16)
    .map(({ lead, oldest, newest }) => ({
      ...lead,
      detail: text([oldest === newest ? newest : oldest + ' to ' + newest, lead.detail].filter(Boolean).join('. ')),
    }));
  return {
    service: 'DOI metadata',
    query: lookupText('DataCite: ' + queries.join('; '), 500)!,
    hits: found.size,
    results,
    limitation: text(
      (missing.length ? 'Could not check ' + missing.join('; ') + '. ' : '') +
        'Up to six recent records per query and 16 leads. An empty result does not rule out earlier work.',
      1900
    ),
  };
}
