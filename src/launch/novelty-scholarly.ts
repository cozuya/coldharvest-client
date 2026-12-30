import { exactSourceLookup, noveltyLookupIdentity } from './novelty-source.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { DOMParser, type Element } from '@xmldom/xmldom';
import {
  sourceIdentity,
  sourceKey,
  type noveltyContextSchema,
  type noveltyLookupSchema,
} from '@coldharvest/contracts/go-v2';
import { parseFragment } from 'parse5';
import type { z } from 'zod';
import { lookupRetryAt, LookupUnavailable, publicReference, type LookupReader } from './novelty-http.ts';
import { checksRecordImprovement } from './novelty-index.ts';

export type LookupContext = z.infer<typeof noveltyContextSchema>;
export type LookupRecord = z.infer<typeof noveltyLookupSchema>;
type Hit = LookupRecord['results'][number];
type Source = LookupContext['attempt']['problem']['sources'][number];
const pageSize = 5;
const metadataLimit = 768 * 1024;

export function lookupText(value: unknown, max: number): string | null {
  return typeof value === 'string'
    ? value
        .toWellFormed()
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
        .toWellFormed() || null
    : null;
}
const items = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new LookupUnavailable('Unrecognized response format.');
  return value;
};
const object = (value: unknown): Readonly<Record<string, unknown>> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const hit = (title: unknown, url: unknown, detail: unknown = null): Hit[] => {
  const name = lookupText(title, 260),
    address = publicReference(url)?.href;
  return name && address ? [{ title: name, url: address, detail: lookupText(detail, 260) }] : [];
};
export { items as lookupItems, object as lookupObject };
export const total = (count: unknown, fallback: number) =>
  typeof count === 'number' && Number.isSafeInteger(count) && count >= fallback ? count : fallback;

const stopWords = new Set(
  'about also among and of the are been best both can could does each from have into just only since some such than that their them then there these they this those through under upon using was were what when where which while will with would prove proof show let theorem conjecture lemma for the thus has not its our yes number element problem result'.split(
    ' '
  )
);
export function searchWords(text: string): string[] {
  return [
    ...new Set(
      text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/https?:\/\/\S+|\\[a-z]{2,}/g, ' ')
        .match(/[\p{L}\p{N}]{2,32}/gu)
        ?.filter((word) => word.length > 2 && /\p{L}/u.test(word) && !stopWords.has(word)) ?? []
    ),
  ];
}
// Keep the mathematical search even when a later paper uses only the collection name and number.
function catalogLabel(title: string) {
  return /^(?:([\p{L}\p{M}’' -]{0,70})\b(?:notebook|catalog(?:ue)?|problems?|questions?|conjectures?)\s*(?:no\.?\s*)?[＃#№]?\s*|[＃#]?)([0-9]+(?:[.:-][0-9]+)*)(?:\s*\([a-z]\))?\s*[.)]?$/iu.exec(
    title.trim()
  );
}

export function numberedProblemQueries(problem: Pick<LookupContext['attempt']['problem'], 'title' | 'statement'>) {
  const label = catalogLabel(problem.title);
  const name = label?.[1]?.trim();
  const number = label?.[2];
  if (!name || !number || number.length > 32) return [];
  const numbers = new Set([number]);
  // A bare decimal in a formula is not a cross-reference. Follow at most two explicit pointers
  // in the original question, and only within the collection's numbering convention.
  const pointers =
    /\b(?:see(?: also)?|cf\.)\s+(?:(?:problem|question|conjecture)\s+)?[#№]?(\d{1,9}(?:\.\d{1,9})?)(?=\.?(?:$|[),;\s]))/giu;
  for (const match of problem.statement.matchAll(pointers)) {
    const ref = match[1]!;
    if (ref.includes('.') === number.includes('.')) numbers.add(ref);
    if (numbers.size === 3) break;
  }
  return [...numbers].map((id) => name + ' ' + id);
}
const questionWords = new Set(
  'given true false over every each exactly similar following answer such there exists suppose whether possible'.split(
    ' '
  )
);
function statementTerms(text: string) {
  return searchWords(text.replace(/\bnon[-\s]central\b/gi, 'noncentral')).filter((word) => !questionWords.has(word));
}

export function topicalWords(context: LookupContext) {
  const title = searchWords(context.attempt.problem.title);
  const claim = new Set(searchWords(context.claim.statement));
  const shared = searchWords(context.attempt.problem.statement).filter(
    (word) => claim.has(word) && !title.includes(word)
  );
  return { title, shared: shared.slice(0, 4) };
}
/** The words that name a question's topic, for a search that takes words and no operators. */
export function lookupTopics(context: LookupContext): string[] {
  const { title, shared } = topicalWords(context);
  const found = [...new Set([...title, ...shared])].filter((word) => !/^kourovka$/iu.test(word));
  return (found.length > 2 ? found : [...found, ...statementTerms(context.attempt.problem.statement)]).slice(0, 8);
}
function searchTerms(context: LookupContext) {
  const { title, standingRecord } = context.attempt.problem;
  const improvement = context.claim.standingRecordResult;
  if (
    standingRecord &&
    improvement &&
    checksRecordImprovement({ problem: context.attempt.problem, claim: context.claim })
  ) {
    const { family, parameters, metric } = standingRecord.problem;
    const familyName = lookupText(family, 65) ?? lookupText(title, 65) ?? 'standing record';
    const parametersText = parameters.map(({ name, value }) => name + ' ' + value).join(' ');
    const value = improvement.value;
    const exact = value.denominator === '1' ? value.numerator : value.numerator + '/' + value.denominator;
    const direction = metric.direction === 'minimize' ? 'at most' : 'at least';
    const bound = metric.kind.replaceAll('_', ' ');
    return [
      ...new Set([
        lookupText([familyName, parametersText].join(' '), 160)!,
        lookupText([familyName, direction, exact, metric.unit, bound, parametersText].join(' '), 160)!,
      ]),
    ];
  }
  // A title with no words to search (only symbols, say) falls back to the statement's own words, never to a discipline:
  // targets come from every field, so a fixed subject such as mathematics would send a biology result's lookups elsewhere.
  const subject =
    (/[\p{L}\p{N}]/u.test(title) ? lookupText(title, 160) : null) ??
    lookupText(statementTerms(context.attempt.problem.statement).slice(0, 5).join(' '), 160);
  if (catalogLabel(title)) {
    const content = [context.attempt.problem.statement, context.claim.statement, context.claim.scope.description].join(
      ' '
    );
    const words = statementTerms(context.attempt.problem.statement);
    const claim = new Set(statementTerms(context.claim.statement));
    const shared = [...words.filter((word) => claim.has(word)), ...words.filter((word) => !claim.has(word))];
    if (!shared.length) shared.push(...claim);
    // Formula-only targets can still name objects with a TeX command or a single letter.
    if (!shared.length) {
      const tokens = context.attempt.problem.statement.match(/[\p{L}\p{N}]+/gu) ?? [];
      shared.push(...tokens.filter((word) => !/^(?:is|are|if|then)$/i.test(word)));
    }
    const topical = lookupText(shared.slice(0, 5).join(' '), 160);
    const queries = topical ? [topical] : [];
    // Products of elements similar to a fixed matrix are products of a conjugacy class.
    // Authors also describe the length needed to cover the group by its diameter or covering number.
    if (
      /\bproduct(?:s)?\b/i.test(content) &&
      (/\bconjugacy\s+class|\bconjugates?\b.*\bgroup\b|\bgroup\b.*\bconjugates?\b/i.test(content) ||
        (/\bmatri(?:x|ces)\b/i.test(content) && /\bsimilar(?:ity)?\b/i.test(content)))
    ) {
      queries.push('conjugacy class products');
      if (/\b(?:GL|SL)(?=[_({\s])|\b(?:general|special) linear\b/i.test(content))
        queries.push('conjugation diameters linear', 'covering numbers linear');
    }
    return queries.length ? queries : subject ? [subject] : [];
  }
  const terms = topicalWords(context);
  const focused = [...terms.title.slice(0, 4), ...terms.shared].join(' ');
  return [
    ...new Set([...(subject ? [subject] : []), ...(focused && terms.shared.length ? [lookupText(focused, 160)!] : [])]),
  ];
}
// Catalog reads supply the URL, role, title and locator. Use the same URL
// identity for citation requests and the distinct-work cap.
function citationFields(source: Source) {
  const id = noveltyLookupIdentity(source);
  return {
    doi: id?.startsWith('doi:') ? id.slice(4) : null,
    arxiv: id?.startsWith('arxiv:') ? id.slice(6) : null,
    title: /^https?:\/\//i.test(source.title?.trim() ?? '') ? null : lookupText(source.title, Infinity),
  };
}

// Bound service query strings independently of the equality used to bind a work.
const titleKey = (title: unknown) => lookupText(title, Infinity)?.normalize('NFKC').toLowerCase();

const apiUrl = (base: string, params: Record<string, string | number>) => {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url;
};

interface Found {
  results: Hit[];
  hits?: number;
  limitation?: string;
  workId?: string | undefined;
  missingId?: true;
  backoff?: string;
}
export type LookupTiming = { signal: AbortSignal; limit: AbortSignal };
/** The rows whose request was sent and got no usable answer, or was left out because an earlier one was refused. */
const unanswered = new WeakSet<LookupRecord>();
/** The rows that only say what was never asked. */
const leftOut = new WeakSet<LookupRecord>();
/** Unanswered rows whose service refused access outright, whatever else it said. */
const refused = new WeakSet<LookupRecord>();
/** When the service of an unanswered row asked to be asked again (as `Date.now()`). */
const retryAt = new WeakMap<LookupRecord, number>();
/** One service's rows, asked one request at a time; `kept`: how many results of each query a row keeps. */
export function searches(
  service: LookupRecord['service'],
  read: LookupReader,
  timing: LookupTiming,
  spacingMs = 0,
  kept = pageSize
) {
  const { signal, limit } = timing;
  const records: LookupRecord[] = [];
  let lastStarted = -Infinity,
    blocked: string | null = null;
  const load = async (url: URL, accept: string) =>
    (await read(url, { accept, maxBytes: metadataLimit, signal })).body.toString('utf8');
  const jsonReply = async (url: URL, acceptStatus?: readonly number[]) => {
    const response = await read(url, {
      accept: 'application/json',
      maxBytes: metadataLimit,
      signal,
      ...(acceptStatus ? { acceptStatus } : {}),
    });
    const parsed: unknown = JSON.parse(response.body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new LookupUnavailable('Unrecognized response format.');
    return { status: response.status, payload: object(parsed), headers: response.headers };
  };
  const data = async (url: URL) => (await jsonReply(url)).payload;
  const query = async (label: string, work: () => Promise<Found>) => {
    const row: LookupRecord = { service, query: lookupText(label, 500)!, hits: 0, results: [], limitation: blocked };
    if (!blocked)
      try {
        const wait = spacingMs - (performance.now() - lastStarted);
        if (wait > 0) await delay(wait, undefined, { signal: limit });
        limit.throwIfAborted();
        lastStarted = performance.now();
        const value = await work();
        row.hits = value.hits ?? value.results.length;
        row.results = [...new Map(value.results.map((lead) => [lead.url, lead])).values()].slice(0, kept);
        row.limitation =
          [
            value.limitation,
            row.hits > row.results.length ? 'The retained results cover only part of the reported matches.' : null,
          ]
            .filter(Boolean)
            .join(' ') || null;
        if (value.backoff) {
          blocked = value.backoff;
          row.limitation = [row.limitation, value.backoff].filter(Boolean).join(' ');
        }
        records.push(row);
        return value;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof LookupUnavailable) {
          if (error.status === 401 || error.status === 403) refused.add(row);
          else if (error.status === 429 || error.retryAfter !== null) retryAt.set(row, lookupRetryAt(error.retryAfter));
        }
        row.limitation = limit.aborted
          ? 'The direct lookup time limit elapsed.'
          : error instanceof LookupUnavailable
            ? error.message
            : 'Response could not be read.';
        if (service === 'arXiv' && error instanceof LookupUnavailable && error.status === 403) {
          const retry = lookupText(error.retryAfter, 100);
          blocked =
            'arXiv refused access (HTTP 403). Remaining arXiv API requests were omitted.' +
            (retry ? ' Retry-After: ' + retry + '.' : '');
          row.limitation = blocked;
        } else if (error instanceof LookupUnavailable && (error.status === 429 || error.retryAfter !== null)) {
          const retry = lookupText(error.retryAfter, 100);
          blocked = retry ? `Rate limited. The service asked to retry after ${retry}.` : 'Rate limited by the service.';
          row.limitation = blocked;
        }
      }
    records.push(row);
    unanswered.add(row);
    return null;
  };
  const omit = (query: string, reason: string) => {
    const row: LookupRecord = {
      service,
      query: lookupText(query, 500)!,
      hits: 0,
      results: [],
      limitation: blocked ?? reason,
    };
    leftOut.add(row);
    records.push(row);
  };
  return { records, query, data, load, jsonReply, omit };
}

async function openAlex(terms: string[], sources: Source[], read: LookupReader, timing: LookupTiming) {
  const s = searches('OpenAlex', read, timing, 150);
  const base = 'https://api.openalex.org/works';
  const select = 'id,doi,title,publication_year,primary_location';
  const result = (raw: unknown) => {
    const work = object(raw);
    return hit(work.title, work.doi ?? object(work.primary_location).landing_page_url ?? work.id);
  };
  const search = async (params: Record<string, string | number>) => {
    const payload = await s.data(apiUrl(base, { ...params, 'per-page': pageSize, select }));
    const rows = items(payload.results);
    return { hits: total(object(payload.meta).count, rows.length), results: rows.flatMap(result), rows };
  };
  for (const source of sources) {
    const { doi, arxiv, title } = citationFields(source);
    const id = doi ?? (arxiv ? `10.48550/arXiv.${arxiv}` : null);
    if (!id && !title) {
      s.omit(`Source ${source.url}`, 'No DOI, arXiv ID or source title for citation lookup.');
      continue;
    }
    const workId = (input: unknown) => /^https:\/\/openalex\.org\/(W\d+)$/i.exec(String(object(input).id))?.[1];
    let identity = id
      ? await s.query(`Source DOI ${id}`, async () => {
          const row = await s.data(
            apiUrl(`${base}/https://doi.org/${id.split('/').map(encodeURIComponent).join('/')}`, { select })
          );
          const resolved = workId(row);
          const aliases = new Set([row.doi, object(row.primary_location).landing_page_url, row.id]);
          return {
            workId: resolved,
            results: resolved ? [...aliases].flatMap((url) => hit(row.title, url, exactSourceLookup)) : result(row),
            hits: 1,
          };
        })
      : null;
    if (!identity?.workId && title)
      identity = await s.query(`Source title ${title}`, async () => {
        const found = await search({ search: lookupText(title, 160)! });
        const match = found.rows.find((row) => titleKey(object(row).title) === titleKey(title));
        return {
          ...found,
          workId: workId(match),
          ...(match ? {} : { limitation: 'No exact source title was identified for citation lookup.' }),
        };
      });
    if (identity?.workId)
      await s.query(`Works citing ${identity.workId} (${id ?? title})`, () =>
        search({ filter: `cites:${identity.workId}` })
      );
  }
  for (const term of terms) await s.query(term, () => search({ search: term }));
  return s.records;
}

async function semanticScholar(terms: string[], sources: Source[], read: LookupReader, timing: LookupTiming) {
  const s = searches('Semantic Scholar', read, timing, 1050);
  const base = 'https://api.semanticscholar.org/graph/v1/paper';
  const fields = 'title,url,externalIds';
  const result = (input: unknown) => {
    const paper = object(input);
    return hit(
      paper.title,
      paper.url ?? (paper.paperId ? `https://www.semanticscholar.org/paper/${paper.paperId}` : null)
    );
  };
  const citations = (workId: string) =>
    s.query(`Works citing ${workId}`, async () => {
      const payload = await s
        .data(apiUrl(`${base}/${encodeURIComponent(workId)}/citations`, { fields, limit: pageSize }))
        .catch((error) => {
          if (error instanceof LookupUnavailable && error.status === 404 && error.retryAfter === null) return null;
          throw error;
        });
      if (!payload)
        return { results: [], missingId: true, limitation: 'Citation lookup for this identifier returned HTTP 404.' };
      const rows = items(payload.data);
      return {
        hits: rows.length,
        results: rows.flatMap((row) => result(object(row).citingPaper)),
        ...(payload.next !== undefined && payload.next !== null
          ? { limitation: 'First page of citing works only.' }
          : {}),
      };
    });
  for (const source of sources) {
    const { doi, arxiv, title } = citationFields(source);
    const workId = doi ? `DOI:${doi}` : arxiv ? `ARXIV:${arxiv}` : null;
    if (!workId && !title) {
      s.omit(`Source ${source.url}`, 'No DOI, arXiv ID or source title for citation lookup.');
      continue;
    }
    const direct = workId ? await citations(workId) : null;
    if ((!workId || direct?.missingId) && title) {
      const match = await s.query(`Source title ${title}`, async () => {
        // The same Graph API results envelope as the ordinary works search.
        const payload = await s.data(
          apiUrl(`${base}/search`, { query: lookupText(title.replace(/[-‐‑]/gu, ' '), 160)!, fields, limit: pageSize })
        );
        const rows = items(payload.data).map(object);
        const exact = rows.find((row) => titleKey(row.title) === titleKey(title));
        return {
          workId: typeof exact?.paperId === 'string' ? exact.paperId : undefined,
          hits: total(payload.total, rows.length),
          results: rows.flatMap(result),
          ...(exact ? {} : { limitation: 'No exact source title was identified for citation lookup.' }),
        };
      });
      if (match?.workId) await citations(match.workId);
    }
  }
  for (const term of new Set(terms.map((term) => term.replace(/[-‐‑]/gu, ' '))))
    await s.query(term, async () => {
      const payload = await s.data(apiUrl(`${base}/search`, { query: term, fields, limit: pageSize }));
      const rows = items(payload.data);
      return { hits: total(payload.total, rows.length), results: rows.flatMap(result) };
    });
  return s.records;
}

const atom = 'http://www.w3.org/2005/Atom';
const atomText = (node: Element, local: string) => node.getElementsByTagNameNS(atom, local).item(0)?.textContent;
function atomEntries(xml: string) {
  if (/<!DOCTYPE/i.test(xml)) throw new LookupUnavailable('Unexpected document type in an Atom feed.');
  const feed = new DOMParser({
    onError(level) {
      if (level !== 'warning') throw new Error('Invalid Atom feed.');
    },
  }).parseFromString(xml, 'application/xml').documentElement;
  if (feed?.localName !== 'feed' || feed.namespaceURI !== atom)
    throw new LookupUnavailable('Unrecognized Atom response.');
  const entries = Array.from(feed.getElementsByTagNameNS(atom, 'entry'));
  if (entries.some((entry) => /^https?:\/\/arxiv\.org\/api\/errors(?:#|$)/i.test(atomText(entry, 'id') ?? '')))
    throw new LookupUnavailable('arXiv returned an API error instead of search results.');
  const count = feed.getElementsByTagNameNS('http://a9.com/-/spec/opensearch/1.1/', 'totalResults').item(0);
  return { entries, hits: total(Number(count?.textContent), entries.length) };
}

/** An arXiv address's identifier (`2301.00001`, `math/0501234`), from arxiv.org, export.arxiv.org or an arXiv DOI. */
export function arxivAddressId(value: string): string | null {
  const url = URL.parse(value);
  if (!url) return null;
  if (/^(?:export|www)\.arxiv\.org\.?$/iu.test(url.hostname)) url.hostname = 'arxiv.org';
  try {
    const key = sourceKey(url.href);
    return key.startsWith('arxiv:') ? key.slice('arxiv:'.length) : null;
  } catch {
    return null;
  }
}

export interface ArxivRecord {
  readonly title: string | null;
  readonly authors: readonly string[];
  readonly published: string | null;
}

/**
 * go-v2.68 (Batch F, the owner's novelty pilot): arXiv's own records for these identifiers, read in one request to its
 * API. An identifier arXiv returns no entry for is absent from the result.
 */
export async function arxivRecords(ids: readonly string[], read: LookupReader, signal: AbortSignal) {
  const reply = await read(
    apiUrl('https://export.arxiv.org/api/query', { id_list: ids.join(','), max_results: ids.length }),
    {
      accept: 'application/atom+xml, application/xml',
      maxBytes: metadataLimit,
      signal,
    }
  );
  const { entries } = atomEntries(reply.body.toString('utf8'));
  const records = new Map<string, ArxivRecord>();
  for (const entry of entries) {
    const id = arxivAddressId(atomText(entry, 'id') ?? '');
    if (!id || !ids.includes(id) || records.has(id)) continue;
    records.set(id, {
      title: lookupText(atomText(entry, 'title'), 500),
      authors: Array.from(entry.getElementsByTagNameNS(atom, 'author')).flatMap((author) => {
        const name = lookupText(atomText(author, 'name'), 200);
        return name ? [name] : [];
      }),
      published: /^\d{4}-\d{2}-\d{2}/u.exec(atomText(entry, 'published') ?? '')?.[0] ?? null,
    });
  }
  return records;
}

async function arxiv(terms: string[], sourceIds: string[], read: LookupReader, timing: LookupTiming, now: Date) {
  const s = searches('arXiv', read, timing, 3000);
  const load = async (params: Record<string, string | number>) =>
    atomEntries(
      await s.load(apiUrl('https://export.arxiv.org/api/query', params), 'application/atom+xml, application/xml')
    );
  const find = async (query: string, recent = false) => {
    const { entries, hits } = await load({
      search_query: query,
      start: 0,
      max_results: pageSize,
      ...(recent && { sortBy: 'submittedDate', sortOrder: 'descending' }),
    });
    return {
      hits,
      results: entries.flatMap((entry) =>
        hit(atomText(entry, 'title'), atomText(entry, 'id'), atomText(entry, 'summary'))
      ),
      limitation: 'Abstracts and metadata only.',
    };
  };
  const combined = terms
    .map(
      (term) =>
        '(' +
        term
          .split(' ')
          .slice(0, 5)
          .map((word) => 'all:"' + word + '"')
          .join(' AND ') +
        ')'
    )
    .join(' OR ');
  if (combined) await s.query(combined, () => find(combined));
  else s.omit('Target statement', 'No searchable mathematical terms.');

  const categories = new Set<string>();
  if (sourceIds.length)
    await s.query('Subject categories for ' + sourceIds.join(', '), async () => {
      const { entries } = await load({ id_list: sourceIds.join(','), max_results: sourceIds.length });
      const matches = new Map<string, Hit>();
      for (const entry of entries) {
        const url = publicReference(atomText(entry, 'id'));
        if (!url) continue;
        const identity = sourceIdentity({ url: url.href });
        const id = sourceIds.find((id) => identity === 'arxiv:' + id);
        if (!id) continue;
        const subjects = new Set<string>();
        for (const tag of Array.from(entry.getElementsByTagNameNS(atom, 'category'))) {
          const term = tag.getAttribute('term');
          if (term && /^[a-z][a-z0-9-]{0,16}(?:\.[a-zA-Z][a-zA-Z0-9-]{0,16})?$/.test(term)) {
            subjects.add(term);
            categories.add(term);
          }
        }
        matches.set(id, {
          title: lookupText(atomText(entry, 'title'), 260) ?? 'arXiv:' + id,
          url: url.href,
          detail: lookupText([...subjects].join(', '), 260),
        });
      }
      return {
        results: [...matches.values()],
        ...(!categories.size && { limitation: 'No arXiv subject categories identified for the catalog sources.' }),
        ...(categories.size > 12 && { limitation: 'Recent search limited to the first 12 identified categories.' }),
      };
    });
  const day = (date: Date) => date.toISOString().slice(0, 10).replaceAll('-', '');
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - 89);
  if (categories.size && combined) {
    const category = [...categories]
      .slice(0, 12)
      .map((term) => 'cat:' + term)
      .join(' OR ');
    const query =
      '(' + category + ') AND submittedDate:[' + day(start) + '0000 TO ' + day(now) + '2359] AND (' + combined + ')';
    await s.query('Newest submissions: ' + query, () => find(query, true));
  } else {
    s.omit(
      'Newest submissions in the source categories (last 90 days)',
      combined
        ? 'Recent search omitted because the source categories are unavailable.'
        : 'No searchable mathematical terms.'
    );
  }
  return s.records;
}

async function zbmath(terms: string[], read: LookupReader, timing: LookupTiming) {
  const s = searches('zbMATH Open', read, timing, 250);
  for (const term of terms)
    await s.query(term, async () => {
      const { payload, status } = await s.jsonReply(
        apiUrl('https://api.zbmath.org/v1/document/_search', {
          search_string: term,
          results_per_page: pageSize,
          page: 0,
        }),
        [404]
      );
      const access = object(payload.status);
      if (status === 404) {
        if (
          payload.result === null &&
          access.status_code === 404 &&
          /no results found/i.test(String(access.internal_code))
        )
          return { hits: 0, results: [] };
        throw new LookupUnavailable('HTTP 404.', 404);
      }
      const rows = items(payload.result ?? payload.results);
      return {
        hits: total(access.nr_total_results ?? object(payload.meta).total ?? access.number_of_results, rows.length),
        results: rows.flatMap((value) => {
          const row = object(value),
            id = row.id ?? row.document_id;
          const url =
            typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id))
              ? `https://zbmath.org/${id}`
              : row.url;
          return hit(object(row.title).title ?? row.title, url);
        }),
        limitation: 'Bibliographic records only.',
      };
    });
  return s.records;
}

async function oeis(context: LookupContext, terms: string[], read: LookupReader, timing: LookupTiming) {
  const s = searches('OEIS', read, timing, 1000);
  const text = context.claim.statement;
  if (!/\b(?:sequences?|recurrences?|integer terms)\b|\bA\d{6}\b|(?:\b-?\d+\s*,\s*){2}-?\d+\b/i.test(text))
    return s.records;
  const sequence = /(?:-?\d{1,18}\s*,\s*){3,7}-?\d{1,18}/.exec(text)?.[0]?.replace(/\s+/g, '');
  const search = /\bA\d{6}\b/iu.exec(text)?.[0].toUpperCase() ?? sequence ?? terms.at(-1);
  if (!search) return s.records;
  await s.query(search, async () => {
    const raw: unknown = JSON.parse(
      await s.load(apiUrl('https://oeis.org/search', { q: search, fmt: 'json' }), 'application/json')
    );
    const found = Array.isArray(raw) ? raw : object(raw).results;
    const rows = raw === null || found === null ? [] : items(found);
    return {
      hits: total(object(raw).count, rows.length),
      results: rows.flatMap((value) => {
        const row = object(value);
        return hit(
          row.name,
          Number.isSafeInteger(row.number) ? `https://oeis.org/A${String(row.number).padStart(6, '0')}` : null,
          row.data
        );
      }),
      limitation: 'Sequence matches provide leads.',
    };
  });
  return s.records;
}

async function mathOverflow(terms: string[], read: LookupReader, timing: LookupTiming) {
  const s = searches('MathOverflow', read, timing, 250);
  for (const term of terms)
    await s.query(term, async () => {
      const { payload, status, headers } = await s.jsonReply(
        apiUrl('https://api.stackexchange.com/2.3/search/advanced', {
          site: 'mathoverflow.net',
          q: term,
          pagesize: pageSize,
          sort: 'relevance',
        }),
        [400]
      );
      if (status === 400) {
        if (payload.error_id === 502 || payload.error_name === 'throttle_violation')
          throw new LookupUnavailable('Rate limited by the service.', 429, headers['retry-after'] ?? null);
        throw new LookupUnavailable('HTTP 400.', 400);
      }
      const rows = items(payload.items);
      return {
        hits: rows.length,
        results: rows.flatMap((value) => {
          const { title, link } = object(value);
          if (typeof title !== 'string') return [];
          // The API provides entity-escaped titles. Treat them as text when decoding.
          const decoded = parseFragment(title.replaceAll('<', '&lt;'))
            .childNodes.map((node) => ('value' in node ? node.value : ''))
            .join('');
          return hit(decoded, link);
        }),
        ...(payload.has_more === true ? { limitation: 'First page of public posts only.' } : {}),
        ...(typeof payload.backoff === 'number' && payload.backoff > 0
          ? { backoff: `The service requested a ${payload.backoff}s backoff. Remaining calls were omitted.` }
          : {}),
      };
    });
  return s.records;
}

/** 0.1.35: the query of the one row that stands for a service which answered none of a check's requests. */
export const notSearchedQuery = 'Not searched';
/** Whether a row is that one: a problem may itself be titled so. */
export const isNotSearched = ({ query, hits, limitation }: Pick<LookupRecord, 'query' | 'hits' | 'limitation'>) =>
  query === notSearchedQuery && hits === 0 && /^[\w ]+ answered none of this check’s /u.test(limitation ?? '');
const serviceHosts = {
  OpenAlex: 'api.openalex.org',
  'Semantic Scholar': 'api.semanticscholar.org',
  arXiv: 'export.arxiv.org',
  'zbMATH Open': 'api.zbmath.org',
  OEIS: 'oeis.org',
  MathOverflow: 'api.stackexchange.com',
} as const;
type ScholarlyService = keyof typeof serviceHosts;

/**
 * 0.1.35: a service that answered none of its requests was not searched, whatever the reason: its rows are one that
 * says so. Unless it refused access outright (HTTP 401 or 403), it is asked once more first, after `waitMs` or when its
 * rate limit ends, when `deadline` (as `Date.now()`) leaves the time.
 */
export async function retriedLookups(
  context: LookupContext,
  records: LookupRecord[],
  read: LookupReader,
  signal: AbortSignal,
  clock: AbortSignal,
  {
    waitMs,
    throttledUntil,
    deadline,
  }: { waitMs: number | null; throttledUntil: (host: string) => number; deadline: number }
): Promise<LookupRecord[]> {
  const silent = (rows: LookupRecord[]) => rows.length > 0 && rows.every((row) => unanswered.has(row));
  const settled = await Promise.all(
    (Object.keys(serviceHosts) as ScholarlyService[]).map(
      async (service): Promise<[ScholarlyService, LookupRecord[]] | null> => {
        const first = records.filter((row) => row.service === service && !leftOut.has(row));
        if (!silent(first)) return null;
        // A little past the pause: a timer may end a moment early, and the reader would then refuse the request itself.
        const until =
          50 +
          Math.max(
            Date.now() + (waitMs ?? 0),
            throttledUntil(serviceHosts[service]),
            ...first.map((row) => retryAt.get(row) ?? 0)
          );
        const again =
          waitMs === null || first.some((row) => refused.has(row)) || until + retryMs > deadline
            ? null
            : await delay(until - Date.now(), undefined, { signal: AbortSignal.any([signal, clock]) })
                .then(() => scholarlyLookups(context, read, signal, clock, new Date(), service))
                .catch(() => {
                  signal.throwIfAborted();
                  return null;
                });
        if (again?.some((row) => !unanswered.has(row) && !leftOut.has(row))) return [service, again];
        const row: LookupRecord = {
          service,
          query: notSearchedQuery,
          hits: 0,
          results: [],
          limitation: lookupText(
            `${service} answered none of this check’s ${first.length === 1 ? 'request' : first.length + ' searches'}${again ? ', nor when asked again' : ''}, so it was not searched. ${first[0]!.limitation}`,
            2000
          ),
        };
        return [service, [row]];
      }
    )
  );
  const replaced = new Map(settled.filter((entry) => entry !== null));
  if (!replaced.size) return records;
  const placed = new Set<string>();
  return records.flatMap((row) => {
    const rows = replaced.get(row.service as ScholarlyService);
    if (!rows) return [row];
    if (placed.has(row.service)) return [];
    placed.add(row.service);
    return rows;
  });
}
/** What a second try needs at least: its requests start a second or more apart. */
const retryMs = 3_000;

export async function scholarlyLookups(
  context: LookupContext,
  read: LookupReader,
  signal: AbortSignal,
  clock: AbortSignal,
  now = new Date(),
  /** Only this service's rows. */
  only: ScholarlyService | null = null
) {
  const timing = { signal, limit: AbortSignal.any([signal, clock]) };
  const asked = (service: ScholarlyService, work: () => Promise<LookupRecord[]>) =>
    only === null || only === service ? work() : [];
  const terms = searchTerms(context);
  const namedTerms = [...new Set([...terms, ...numberedProblemQueries(context.attempt.problem)])];
  const rankedTerms =
    context.attempt.problem.refutation && terms.length
      ? [...namedTerms, lookupText(`refutation counterexample ${terms[0]}`, 160)!]
      : namedTerms;
  const available = context.attempt.problem.sources;
  const distinct = new Map<string, Source>();
  for (const source of [
    ...available.filter((source) => source.role === 'original'),
    ...available.filter((source) => source.role !== 'original'),
  ]) {
    const key = noveltyLookupIdentity(source);
    if (!distinct.has(key)) distinct.set(key, source);
  }
  const sources = [...distinct.values()].slice(0, 3);
  // Limit outstanding services while all requests to an individual service remain sequential.
  // These endpoints parse operators in query text. Search words literally and keep numerical parameters.
  const literalTerms = terms.flatMap((term) => {
    const words = term.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? [];
    const topical = words.filter((word) => !stopWords.has(word.toLowerCase()));
    return words.length ? [(topical.length ? topical : words).join(' ')] : [];
  });
  const primary = await Promise.all([
    asked('OpenAlex', () => openAlex(rankedTerms, sources, read, timing)),
    asked('Semantic Scholar', () => semanticScholar(rankedTerms, sources, read, timing)),
    asked('arXiv', () =>
      arxiv(
        literalTerms,
        [...distinct.values()].flatMap((source) => citationFields(source).arxiv ?? []).slice(0, 3),
        read,
        timing,
        now
      )
    ),
  ]);
  const secondary = await Promise.all([
    asked('zbMATH Open', () => zbmath(literalTerms, read, timing)),
    asked('OEIS', () => oeis(context, literalTerms, read, timing)),
    asked('MathOverflow', () => mathOverflow(namedTerms, read, timing)),
  ]);
  const records = [...primary.flat(), ...secondary.flat()];
  for (const service of ['OpenAlex', 'Semantic Scholar'] as const)
    if (distinct.size > sources.length && (only === null || only === service)) {
      const row: LookupRecord = {
        service,
        query: 'Citation lookup for further catalog sources',
        hits: 0,
        results: [],
        limitation: 'Citation lookup was limited to three source works.',
      };
      leftOut.add(row);
      records.push(row);
    }
  return records;
}
