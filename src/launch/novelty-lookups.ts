import { canonicalTransportJson, noveltyLookupInputSchema } from '@coldharvest/contracts/go-v2';
import { LookupUnavailable, readPublicLookup, type LookupReader } from './novelty-http.ts';
import { leanLookups, type LeanReader } from './novelty-lean.ts';
import { scholarlyLookups, type LookupContext } from './novelty-scholarly.ts';

const totalLookupTime = 70_000;
const inputLimit = 96 * 1024;
const omitted = 'Some leads were omitted to fit the lookup input limit.';

/** The exact public lookup receipt frozen by startNoveltyCheck before model admission. */
export async function noveltyLookups(
  context: LookupContext,
  earlier: LeanReader,
  signal: AbortSignal,
  reader: LookupReader = readPublicLookup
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
  const candidates = formal.flatMap(({ lean }) => lean).sort((a, b) => b.score - a.score);
  const distinct = new Map(candidates.map(({ lead }) => [canonicalTransportJson(lead), lead]));
  const lean = [...distinct.values()].slice(0, 32);
  const input = { lookups, lean };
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
