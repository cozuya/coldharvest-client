import { startTags } from './html-tags.ts';
import { LookupUnavailable, publicReference, type LookupReader } from './novelty-http.ts';
import { noveltyLookupIdentity } from './novelty-source.ts';
import { lookupText, searchWords, type LookupContext, type LookupRecord } from './novelty-scholarly.ts';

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

function dataciteRecord(payload: Fields, doi: string): Registry {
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
        .find((entry) => entry.descriptionType === 'Abstract')?.description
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

async function readJson(url: string, read: LookupReader, signal: AbortSignal) {
  const reply = await read(new URL(url), { accept: 'application/json', maxBytes: metadataBytes, signal });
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
