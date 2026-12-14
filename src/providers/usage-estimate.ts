import type { ExecutionProfile, ProfileObservation } from '@coldharvest/contracts/go-v1';
import { spendPricingDate, spendRates } from './usage-report.ts';

// Dated Standard/global API-equivalent rates, never an invoice or subscription charge.
// Integers are nanodollars per token; round once after summing physical requests.
export const pricingAsOf = '2026-10-28';
export type PricingUsage = {
  input: number | null;
  output: number | null;
  read: number | null;
  write: number | null;
  shortWrite: number | null;
  longWrite: number | null;
};
const count = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
const knownModel = (profile: ExecutionProfile) =>
  (profile.role === 'novelty' || profile.role === 'target_resolution') &&
  profile.model.modelId === (profile.model.provider === 'openai' ? 'gpt-6-luna' : 'claude-haiku-5-5');

export function verificationRates({ modelId, provider }: { modelId: string; provider: string }) {
  const rates = Object.hasOwn(spendRates, modelId) ? spendRates[modelId] : undefined;
  return rates?.provider === provider ? rates : null;
}

function ratesFor(profile: ExecutionProfile, verificationReview: boolean) {
  return verificationReview || knownModel(profile) ? verificationRates(profile.model) : null;
}

export function estimateTokens(
  profile: ExecutionProfile,
  entries: readonly PricingUsage[],
  verificationReview = false
): number | null {
  const rates = ratesFor(profile, verificationReview);
  if (!rates || profile.model.mode !== 'api_key' || !entries.length) return null;
  const openai = profile.model.provider === 'openai';
  let nano = 0n;
  for (const e of entries) {
    if (!count(e.input) || !count(e.output)) return null;
    // OpenAI includes every input category in its total. If a cache count was
    // omitted, this total can still be bounded at the dearest applicable input rate.
    if (verificationReview && openai && (!count(e.read) || !count(e.write))) {
      const rate = rates.long && rates.threshold !== null && e.input > rates.threshold ? rates.long : rates.short;
      nano += BigInt(e.input) * BigInt(Math.max(rate.input, rate.read, rate.shortWrite, rate.longWrite));
      nano += BigInt(e.output) * BigInt(rate.output);
      continue;
    }
    if (!count(e.read) || !count(e.write)) return null;
    const ordinary = openai ? e.input - e.read - e.write : e.input;
    const prompt = openai ? e.input : e.input + e.read + e.write;
    if (ordinary < 0 || !Number.isSafeInteger(prompt)) return null;
    const rate = rates.long && rates.threshold !== null && prompt > rates.threshold ? rates.long : rates.short;
    const short = e.shortWrite ?? (e.write === 0 ? 0 : null);
    const long = e.longWrite ?? (e.write === 0 ? 0 : null);
    const write =
      count(short) && count(long) && short + long === e.write
        ? BigInt(short) * BigInt(rate.shortWrite) + BigInt(long) * BigInt(rate.longWrite)
        : verificationReview && (short === null || long === null)
          ? BigInt(e.write) * BigInt(Math.max(rate.shortWrite, rate.longWrite))
          : null;
    if (write === null) return null;
    nano +=
      BigInt(ordinary) * BigInt(rate.input) +
      BigInt(e.output) * BigInt(rate.output) +
      BigInt(e.read) * BigInt(rate.read) +
      write;
  }
  const micro = verificationReview ? (nano + 999n) / 1000n : (nano + 500n) / 1000n;
  return micro <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micro) : null;
}

export function apiEquivalentEstimate(
  profile: ExecutionProfile,
  tokenMicrousd: number | null,
  retrieval: ProfileObservation['retrieval'],
  verificationReview = false
): ProfileObservation['estimate'] {
  if (!ratesFor(profile, verificationReview)) return null;
  const { searchCalls: searches, failedSearchCalls: failed } = retrieval;
  const openai = profile.model.provider === 'openai';
  // Anthropic documents unbilled failed searches; OpenAI failure billing is unknown.
  // Fetch/open/find have no separately priced search action here. Their tokens remain
  // in token usage. Native tool counts are priced as equivalent API search actions.
  const priced =
    count(searches) && count(failed) && failed <= searches && (!openai || failed === 0)
      ? (searches - failed) * 10000
      : null;
  return {
    kind: 'api_equivalent',
    tokenMicrousd,
    toolMicrousd: priced !== null && Number.isSafeInteger(priced) ? priced : null,
    pricingAsOf: verificationReview ? spendPricingDate(profile.model.modelId) : pricingAsOf,
    pricingSource: openai
      ? 'https://developers.openai.com/api/docs/pricing'
      : 'https://platform.claude.com/docs/en/about-claude/pricing',
  };
}
