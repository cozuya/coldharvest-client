import { parseFragment } from 'parse5';
import { LookupUnavailable, publicReference, type LookupReader } from './novelty-http.ts';
import { noveltyLookupIdentity } from './novelty-source.ts';
import { lookupText, searchWords, type LookupContext, type LookupRecord } from './novelty-scholarly.ts';

/**
 * go-v2.66 (Batch D1): a high-relevance DOI's registry metadata, for a check whose reviewer may not be able to read the
 * work itself (a Zenodo record OpenAlex named, which the reviewer could not open). DataCite gives the
 * registry's record; Zenodo's record API resolves a concept DOI to its version and names the work's files. The row
 * says what the registry claims. It is never a checked proof.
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
 * then the accepted screen's leads (material first; a recorded DOI before one read from the address), then OpenAlex
 * search results whose titles share at least two words with the problem and claim (the most shared first, then in
 * search order). The target's own sources (by address and by recorded identity) are not earlier work, and an arXiv
 * DOI has its own lookups.
 */
export function doiMetadataCandidates(context: LookupContext, records: readonly LookupRecord[], supplied?: string) {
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
/** An abstract's words: Zenodo gives HTML; DataCite's plain text is read as it is (a `<` there is mathematics). */
function plain(value: unknown, html: boolean) {
  if (typeof value !== 'string') return null;
  if (!html) return text(value);
  const words: string[] = [];
  const visit = (node: object) => {
    if ('value' in node && typeof node.value === 'string' && (node as { nodeName?: string }).nodeName === '#text')
      words.push(node.value);
    if ('childNodes' in node && Array.isArray(node.childNodes)) for (const child of node.childNodes) visit(child);
  };
  visit(parseFragment(value));
  return text(words.join(' '));
}
const day = (value: unknown) => /^\d{4}(?:-\d{2}(?:-\d{2})?)?/u.exec(typeof value === 'string' ? value : '')?.[0];

interface Registry {
  title: string | null;
  authors: string[];
  date: string | null;
  abstract: string | null;
  version: string | null;
  landing: string | null;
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
    abstract: plain(
      list(attributes.descriptions)
        .map(object)
        .find((entry) => entry.descriptionType === 'Abstract')?.description,
      false
    ),
    version: text(attributes.version, 100),
    landing: publicReference(attributes.url)?.href ?? null,
  };
}

interface ZenodoRecord extends Registry {
  id: string;
  conceptId: string | null;
  fullText: string | null;
}
function zenodoRecord(payload: Fields): ZenodoRecord | null {
  const id = String(payload.id ?? '');
  if (!/^\d{1,12}$/u.test(id)) return null;
  const metadata = object(payload.metadata);
  const files = list(payload.files).map(object);
  const file = files.find(({ key }) => typeof key === 'string' && /\.pdf$/iu.test(key));
  const key = typeof file?.key === 'string' ? file.key : null;
  const conceptId = String(payload.conceptrecid ?? '');
  return {
    id,
    conceptId: /^\d{1,12}$/u.test(conceptId) ? conceptId : null,
    title: text(metadata.title, 500),
    authors: list(metadata.creators).flatMap((creator) => {
      const name = text(object(creator).name, 200);
      return name ? [name] : [];
    }),
    date: day(metadata.publication_date) ?? null,
    abstract: plain(metadata.description, true),
    version: text(metadata.version, 100),
    landing: 'https://zenodo.org/records/' + id,
    fullText: key
      ? (publicReference(`https://zenodo.org/records/${id}/files/${encodeURIComponent(key)}`)?.href ?? null)
      : null,
  };
}

const failure = (error: unknown, timing: AbortSignal) =>
  timing.aborted
    ? 'The direct lookup time limit elapsed.'
    : error instanceof LookupUnavailable
      ? error.message
      : 'Response could not be read.';

/** One DOI's row: null when the DOI is not registered with DataCite and is no Zenodo record (other lookups cover it). */
async function doiMetadata(doi: string, read: LookupReader, signal: AbortSignal, limit: AbortSignal) {
  const json = async (url: string) => {
    const reply = await read(new URL(url), { accept: 'application/json', maxBytes: metadataBytes, signal });
    const parsed: unknown = JSON.parse(reply.body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new LookupUnavailable('Unrecognized response format.');
    return parsed as Fields;
  };
  const limitations: string[] = [];
  let registry: Registry | null = null;
  let unregistered = false;
  try {
    registry = dataciteRecord(
      await json('https://api.datacite.org/dois/' + doi.split('/').map(encodeURIComponent).join('/')),
      doi
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof LookupUnavailable && error.status === 404) unregistered = true;
    else limitations.push('DataCite metadata could not be read: ' + failure(error, limit));
  }
  const zenodoId = zenodoDoi.exec(doi)?.[1];
  let zenodo: ZenodoRecord | null = null;
  let absent = !zenodoId;
  if (zenodoId)
    try {
      const record = zenodoRecord(await json('https://zenodo.org/api/records/' + zenodoId));
      if (!record) limitations.push('The Zenodo record could not be read: Unrecognized response format.');
      else if (record.id !== zenodoId && record.conceptId !== zenodoId)
        limitations.push('The Zenodo record API returned another work, which is left out.');
      else zenodo = record;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof LookupUnavailable && error.status === 404) absent = true;
      else limitations.push('The Zenodo record could not be read: ' + failure(error, limit));
    }
  if (unregistered && absent) return null;
  const row: LookupRecord = {
    service: 'DOI metadata',
    query: text('DOI ' + doi, 500)!,
    hits: 0,
    results: [],
    limitation: null,
  };
  if (registry || zenodo) {
    const sources = [registry && 'DataCite', zenodo && 'Zenodo'].filter(Boolean).join(' and ');
    const version = zenodo?.version ?? registry?.version ?? null;
    const resolved = zenodo && zenodoId && zenodo.id !== zenodoId ? '10.5281/zenodo.' + zenodo.id : null;
    const authors = zenodo?.authors.length ? zenodo.authors : (registry?.authors ?? []);
    const dates = [
      registry?.date && { from: 'DataCite', date: registry.date },
      zenodo?.date && { from: 'Zenodo', date: zenodo.date },
    ].filter((entry): entry is { from: string; date: string } => !!entry);
    const conflicting =
      dates.length === 2 && !dates[0]!.date.startsWith(dates[1]!.date) && !dates[1]!.date.startsWith(dates[0]!.date);
    const fullText = zenodo?.fullText ?? null;
    const head = [
      doiMetadataClaim + ' From ' + sources + '.',
      resolved
        ? `The concept DOI resolves to version DOI ${resolved}${version ? ' (version ' + version + ')' : ''}.`
        : version
          ? 'Version ' + version + '.'
          : null,
      authors.length
        ? 'Authors: ' +
          authors.slice(0, 6).join('; ') +
          (authors.length > 6 ? `; and ${authors.length - 6} more` : '') +
          '.'
        : null,
      conflicting
        ? `The dates differ: ${dates.map(({ from, date }) => from + ' gives ' + date).join(', ')}.`
        : dates.length
          ? 'Dated ' + dates[dates.length - 1]!.date + '.'
          : null,
      fullText ? 'Full text named by the record: ' + fullText + '.' : null,
      'DOI address: ' + doiAddress(resolved ?? doi) + '.',
    ]
      .filter(Boolean)
      .join(' ');
    const abstract = zenodo?.abstract ?? registry?.abstract ?? null;
    const room = detailMax - head.length - ' Abstract: '.length;
    const detail = abstract && room > 40 ? head + ' Abstract: ' + text(abstract, room) : head;
    const address = fullText ?? zenodo?.landing ?? registry?.landing ?? doiAddress(doi);
    row.results = [{ title: zenodo?.title ?? registry?.title ?? 'DOI ' + doi, url: address, detail: text(detail)! }];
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
  supplied?: string
) {
  const limit = AbortSignal.any([signal, clock]);
  const rows: LookupRecord[] = [];
  for (const doi of doiMetadataCandidates(context, records, supplied)) {
    signal.throwIfAborted();
    const row = await doiMetadata(doi, read, signal, limit);
    if (row) rows.push(row);
  }
  return rows;
}
