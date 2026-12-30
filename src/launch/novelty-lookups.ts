import {
  canonicalTransportJson,
  noveltyLookupInputSchema,
  participantPaperQuery,
  screeningLeadLookup,
  screeningLeadQuery,
} from '@coldharvest/contracts/go-v2';
import { dataCiteSearch, doiAddress, doiMetadataLookups } from './novelty-doi.ts';
import { LookupUnavailable, lookupRetryAt, politeReader, readPublicLookup, type LookupReader } from './novelty-http.ts';
import { leanLookups, type LeanReader } from './novelty-lean.ts';
import {
  isNotSearched,
  numberedProblemQueries,
  retriedLookups,
  scholarlyLookups,
  type LookupContext,
  type LookupRecord,
} from './novelty-scholarly.ts';

import { trackerLookups } from './novelty-trackers.ts';

const totalLookupTime = 70_000;
/** DataCite answers slowly. The DOI metadata reads start after it and need the rest of the time (Zenodo: 10 s apart). */
const dataCiteMs = 30_000;
const inputLimit = 96 * 1024;
const paperRoom = 16 * 1024;
const omitted = 'Some leads were omitted to fit the lookup input limit.';

// Keep the actual title, references and DOI in the frozen research data, never in instructions.
export function noveltySearchGuidance(input: {
  problem: LookupContext['attempt']['problem'];
  lookups: LookupRecord[];
}) {
  const guidance: string[] = [];
  if (numberedProblemQueries(input.problem).length)
    guidance.push(
      'In addition to mathematical terms, search the open web by collection name and quoted problem number. Follow explicit cross-references in the question. Search their numbers separately and together, including preprint repositories such as Zenodo and author pages. Check sources for the original proposer and edition before attributing either. Do not infer first publication from a later edition.'
    );
  if (input.lookups.some((row) => row.service === 'Source links' && row.query === participantPaperQuery))
    guidance.push(
      'Open the participant-supplied DOI and assess it explicitly in your sources. It is an unverified lead. If the landing page is unavailable, search the web for the bare DOI in quotes to find another copy. If you still cannot read the paper in full and it could change the verdict, return a material coverage gap whose url is exactly this lead’s address. Cite the copy actually consulted with its true access level. Continue the independent search.'
    );
  if (input.lookups.some((row) => row.service === 'Source links' && row.query === screeningLeadQuery))
    guidance.push(
      'Assess each accepted screening lead explicitly in your sources. Each is an unverified lead from the screen of this attempt: open it, compare it with this result, and if it cannot be read, record that gap. Continue the independent search.'
    );
  if (input.lookups.some((row) => row.service === 'DOI metadata'))
    guidance.push(
      'A DOI metadata row is what a DOI registry says of a work: a metadata claim, not a checked proof. Open the full text it names when there is one and assess the work itself. If you cannot read it, record that gap and say what the metadata claims, without treating the claim as a proof.'
    );
  if (guidance.length)
    guidance.push(
      'Look for partial answers as well as complete solutions. Compare the exact hypotheses, parameter ranges and conclusions with this result. Cite substantive partial results and specify what remains uncovered. Distinguish claims seen in an abstract or review from the full text.'
    );
  // 0.1.35: the paper that poses the question. That its file is too large to open settles nothing.
  if (input.problem.sources.some(({ role }) => role === 'original'))
    guidance.push(
      "A source whose role is original states the question; it is not earlier work. If one is too large to download or will not open, read its abstract page or another copy, and record it as a coverage gap that is not material: it never makes the check inconclusive by itself. This does not hold for the question's other sources."
    );
  // 0.1.35: what the client looked up beside the literature, and what only a reviewer can search.
  guidance.push(
    "Rows of the question's own tracker, Left to Solve, GitHub, Hexagon and lists of announced results are unverified leads: open each that may concern this question and compare it with this result, whatever the tracker calls it. A page, preprint or repository published from this very result (a ColdHarvest run's own) is not earlier work. Open the README of a repository you cite, and any preprint it names. Search Hexagon (hexagonmath.org) and GitHub also under the topic's other names."
  );
  if (input.lookups.some(isNotSearched))
    guidance.push(
      'A lookup row marked "Not searched" is a service that did not answer: it says nothing about earlier work. Cover it with your own web search instead.'
    );
  // go-v2.68 (Batch F, the owner's novelty pilot): the shapes an unread source took, and how each can still be read.
  guidance.push(
    "Before recording a source as unread, try its public records. For a Zenodo record that will not open (zenodo.org/records/N or doi.org/10.5281/zenodo.N), read its registry record at https://api.datacite.org/dois/10.5281/zenodo.N and its files at https://zenodo.org/api/records/N/files/FILE/content; do not read the rest of Zenodo's API. For an arXiv paper that will not open, read https://export.arxiv.org/api/query?id_list=ID. A page that answers 410 Gone was deleted or withdrawn: cite it with access unavailable, evidence kind context and relation related, say that it no longer exists, and do not record it as a coverage gap. A search page or a service address is not a source: never cite one, and never give one as a coverage gap's address."
  );
  return guidance;
}

/** The exact public lookup receipt frozen by startNoveltyCheck before model admission. */
export async function noveltyLookups(
  context: LookupContext,
  earlier: LeanReader,
  signal: AbortSignal,
  reader: LookupReader = readPublicLookup,
  doi?: string,
  earlierUnread: readonly string[] = [],
  /** How long after its first requests a service that answered none is asked again; null: it is not (a test's reader). */
  retryWaitMs: number | null = 5_000
) {
  const deadline = Date.now() + totalLookupTime;
  const clock = AbortSignal.timeout(totalLookupTime);
  const within = (current: AbortSignal) => AbortSignal.any([current, clock]);
  const expired = () => new LookupUnavailable('The direct lookup time limit elapsed.');
  const throttled = new Map<string, number>();
  const hostKey = (host: string) => host.toLowerCase().replace(/\.$/, '');
  const checkHost = (url: URL) => {
    if ((throttled.get(hostKey(url.hostname)) ?? 0) > Date.now())
      throw new LookupUnavailable('Rate limited by this host. Remaining same-host requests were omitted.');
  };
  // go-v2.68 (Batch F): a host whose robots.txt asks for a crawl delay (Zenodo's) is read at that pace.
  const paced = politeReader(reader);
  const read: LookupReader = async (url, options) => {
    options.signal.throwIfAborted();
    if (clock.aborted) throw expired();
    checkHost(url);
    const response = await paced(url, {
      ...options,
      signal: within(options.signal),
      beforeRequest: checkHost,
    }).catch((error) => {
      options.signal.throwIfAborted();
      if (clock.aborted) throw expired();
      if (error instanceof LookupUnavailable && (error.status === 429 || error.retryAfter !== null))
        throttled.set(hostKey(error.hostname ?? url.hostname), lookupRetryAt(error.retryAfter));
      throw error;
    });
    if (response.body.length > options.maxBytes)
      throw new LookupUnavailable('Response exceeded the lookup size limit.');
    return response;
  };
  const readEarlier: LeanReader = async (ref, limit, current) => {
    if (clock.aborted) throw expired();
    const contents = await earlier(ref, limit, within(current)).catch((error) => {
      current.throwIfAborted();
      if (clock.aborted) throw expired();
      throw error;
    });
    if (contents.length > limit) throw new LookupUnavailable('Lean source exceeded the lookup size limit.');
    return contents;
  };

  const { title, statement, sources } = context.attempt.problem;
  const searched = Promise.all([
    scholarlyLookups(context, read, signal, clock),
    context.screeningLeads === undefined
      ? null
      : dataCiteSearch(title, statement, read, signal, sources, [], dataCiteMs),
  ]).then(([rows, registry]) => (registry ? [registry, ...rows] : rows));
  // go-v2.66 (Batch D1): a high-relevance DOI's registry metadata, at most three rows of one result, kept apart from
  // trimming. Only a go-v2.66 session records one; its context carries the screen's leads (an older one's never does).
  // They start once the searches end, beside the Lean scans, so a slow archive never spends their time.
  const [scholarly, formal, registered, tracked] = await Promise.all([
    // 0.1.35: beside the DOI reads, so a service that is asked again never spends their time.
    searched.then((rows) =>
      retriedLookups(context, rows, read, signal, clock, {
        waitMs: retryWaitMs,
        throttledUntil: (host) => throttled.get(host) ?? 0,
        deadline,
      })
    ),
    leanLookups(context, read, readEarlier, signal, clock),
    searched.then((records) =>
      context.screeningLeads === undefined
        ? []
        : doiMetadataLookups(context, records, read, signal, clock, doi, earlierUnread)
    ),
    trackerLookups(context, read, signal, clock),
  ]);
  signal.throwIfAborted();
  // Keep each search and its reported count even when the stored input cannot hold every lead.
  const lookups = [...scholarly, ...formal.map(({ lookup }) => lookup)];
  // The input holds 80 rows; the literature's come first.
  lookups.push(...tracked.slice(0, Math.max(0, 76 - registered.length - lookups.length)));
  // This is a link supplied for assessment, not a successful literature search or a verified citation.
  // Keep it separate so trimming the largest result list cannot silently discard the requested paper.
  const supplied: LookupRecord[] = doi
    ? [
        {
          service: 'Source links',
          query: participantPaperQuery,
          hits: 1,
          results: [
            {
              title: 'DOI ' + doi,
              url: doiAddress(doi),
              detail: 'Unverified lead for review.',
            },
          ],
          limitation: null,
        },
      ]
    : [];
  const candidates = formal.flatMap(({ lean }) => lean).sort((a, b) => b.score - a.score);
  const distinct = new Map(candidates.map(({ lead }) => [canonicalTransportJson(lead), lead]));
  const lean = [...distinct.values()].slice(0, 32);
  // go-v2.66 (Batch D2): the accepted screen's leads, frozen into the one row the service requires exactly (none
  // without leads). Like the supplied paper, it is kept apart from the rows trimming may shorten.
  const screened = screeningLeadLookup(context.screeningLeads ?? []);
  const input = { lookups: [...supplied, ...(screened ? [screened] : []), ...registered, ...lookups], lean };
  const leanSummary = lookups.find(({ service }) => service === 'ColdHarvest')!;
  if (distinct.size > lean.length)
    leanSummary.limitation = [leanSummary.limitation, 'The check input retains up to 32 distinct Lean leads.']
      .filter(Boolean)
      .join(' ');
  // Trackers' leads give way first, and leave room for the public records of the papers the check goes on to read.
  const size = () => Buffer.byteLength(JSON.stringify(input));
  for (let row; size() > inputLimit - paperRoom; ) {
    row = tracked.reduce<LookupRecord | undefined>(
      (most, next) => (next.results.length > (most?.results.length ?? 0) ? next : most),
      undefined
    );
    if (!row) break;
    row.results.pop();
    if (!row.limitation?.includes(omitted)) row.limitation = [row.limitation, omitted].filter(Boolean).join(' ');
  }
  while (size() > inputLimit) {
    const largest = lookups.reduce((current, row) => (current.results.length >= row.results.length ? current : row));
    if (largest.results.length) {
      largest.results.pop();
      if (!largest.limitation?.includes(omitted))
        largest.limitation = [largest.limitation, omitted].filter(Boolean).join(' ');
    } else if (lean.length) {
      lean.pop();
      if (!leanSummary.limitation?.includes(omitted))
        leanSummary.limitation = [leanSummary.limitation, omitted].filter(Boolean).join(' ');
    } else {
      break;
    }
  }
  return noveltyLookupInputSchema.parse(input);
}
