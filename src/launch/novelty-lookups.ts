import { canonicalTransportJson, noveltyLookupInputSchema, screeningLeadLookup } from '@coldharvest/contracts/go-v2';
import { LookupUnavailable, readPublicLookup, type LookupReader } from './novelty-http.ts';
import { leanLookups, type LeanReader } from './novelty-lean.ts';
import { participantPaper } from './novelty-source.ts';
import {
  numberedProblemQueries,
  scholarlyLookups,
  type LookupContext,
  type LookupRecord,
} from './novelty-scholarly.ts';

const totalLookupTime = 70_000;
const inputLimit = 96 * 1024;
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
  if (input.lookups.some((row) => row.service === 'Source links' && row.query === participantPaper))
    guidance.push(
      'Open the participant-supplied DOI and assess it explicitly in your sources. It is an unverified lead. If the landing page is unavailable, record that gap and search the web for the bare DOI in quotes to find another copy. Cite the copy actually consulted with its true access level. Continue the independent search.'
    );
  if (guidance.length)
    guidance.push(
      'Look for partial answers as well as complete solutions. Compare the exact hypotheses, parameter ranges and conclusions with this result. Cite substantive partial results and specify what remains uncovered. Distinguish claims seen in an abstract or review from the full text.'
    );
  return guidance;
}

/** The exact public lookup receipt frozen by startNoveltyCheck before model admission. */
export async function noveltyLookups(
  context: LookupContext,
  earlier: LeanReader,
  signal: AbortSignal,
  reader: LookupReader = readPublicLookup,
  doi?: string
) {
  const clock = AbortSignal.timeout(totalLookupTime);
  const within = (current: AbortSignal) => AbortSignal.any([current, clock]);
  const expired = () => new LookupUnavailable('The direct lookup time limit elapsed.');
  const throttled = new Set<string>();
  const hostKey = (host: string) => host.toLowerCase().replace(/\.$/, '');
  const checkHost = (url: URL) => {
    if (throttled.has(hostKey(url.hostname)))
      throw new LookupUnavailable('Rate limited by this host. Remaining same-host requests were omitted.');
  };
  const read: LookupReader = async (url, options) => {
    options.signal.throwIfAborted();
    if (clock.aborted) throw expired();
    checkHost(url);
    const response = await reader(url, {
      ...options,
      signal: within(options.signal),
      beforeRequest: checkHost,
    }).catch((error) => {
      options.signal.throwIfAborted();
      if (clock.aborted) throw expired();
      if (error instanceof LookupUnavailable && (error.status === 429 || error.retryAfter !== null))
        throttled.add(hostKey(error.hostname ?? url.hostname));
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

  const [scholarly, formal] = await Promise.all([
    scholarlyLookups(context, read, signal, clock),
    leanLookups(context, read, readEarlier, signal, clock),
  ]);
  signal.throwIfAborted();
  // Keep each search and its reported count even when the stored input cannot hold every lead.
  const lookups = [...scholarly, ...formal.map(({ lookup }) => lookup)];
  // This is a link supplied for assessment, not a successful literature search or a verified citation.
  // Keep it separate so trimming the largest result list cannot silently discard the requested paper.
  const supplied: LookupRecord[] = doi
    ? [
        {
          service: 'Source links',
          query: participantPaper,
          hits: 1,
          results: [
            {
              title: 'DOI ' + doi,
              url:
                'https://doi.org/' +
                doi.split('/').map(encodeURIComponent).join('/').replaceAll('(', '%28').replaceAll(')', '%29'),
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
  const input = { lookups: [...supplied, ...(screened ? [screened] : []), ...lookups], lean };
  const leanSummary = lookups.find(({ service }) => service === 'ColdHarvest')!;
  if (distinct.size > lean.length)
    leanSummary.limitation = [leanSummary.limitation, 'The check input retains up to 32 distinct Lean leads.']
      .filter(Boolean)
      .join(' ');
  while (Buffer.byteLength(JSON.stringify(input)) > inputLimit) {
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
