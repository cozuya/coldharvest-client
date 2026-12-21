// Client #32 (#48 B03): "spend so far" for a native execution, from its private usage ledger. A labelled
// subscription API-equivalent estimate at dated Standard rates: never an invoice, a subscription charge, a forecast
// of the cost to finish, or a balance. Unknown components stay unknown; uncertainty (tier, cache-write lifetime) is
// shown as an explicit assumption or range, never resolved by guessing.
import { createHash } from 'node:crypto';
// `usage-ledger.ts` imports this module too; both use the other only inside functions, at call time.
import {
  aggregateExceedsResponses,
  replayCapture,
  type LedgerEntry,
  type LedgerHarness,
  type LedgerReport,
} from './usage-ledger.ts';
export { aggregateExceedsResponses };
import { readPrivate } from './storage.ts';

export const usageReportFormat = 'coldharvest-usage-report-v1';
export const usageReportFile = 'usage-report.json';
// Standard-tier list prices checked on this date (client #32 asks to recheck; incident figures are historical).
export const spendPricingAsOf = '2026-11-18';
export const spendPricingSources = [
  'https://developers.openai.com/api/docs/pricing',
  'https://developers.openai.com/api/docs/guides/prompt-caching',
  'https://platform.claude.com/docs/en/about-claude/pricing',
] as const;

// Nanodollars per token ($/1M × 1000). OpenAI writes: 30m (default) and 12h lifetimes; Anthropic: 5m and 1h.
type Rates = { input: number; read: number; shortWrite: number; longWrite: number; output: number };
interface ModelRates {
  readonly provider: 'openai' | 'anthropic';
  readonly short: Rates;
  // Rates for a request whose prompt exceeds `threshold` tokens (per request, never per execution).
  readonly long: Rates | null;
  readonly threshold: number | null;
  /** The date these rates were checked, when later than `spendPricingAsOf`. */
  readonly asOf?: string;
}
const r = (input: number, read: number, shortWrite: number, longWrite: number, output: number): Rates => ({
  input,
  read,
  shortWrite,
  longWrite,
  output,
});
const openai = (short: Rates, long: Rates): ModelRates => ({ provider: 'openai', short, long, threshold: 272_000 });
const anthropic = (short: Rates, long: Rates | null = null, threshold: number | null = null): ModelRates => ({
  provider: 'anthropic',
  short,
  long,
  threshold,
});
export const spendRates: Readonly<Record<string, ModelRates>> = Object.freeze({
  // Added from the OpenAI pricing page (Standard, short and long context) on 2026-12-11: the same rates as 6.2 Astra.
  'gpt-6.3-astra': {
    ...openai(r(8000, 400, 10000, 20000, 40000), r(16000, 800, 20000, 40000, 60000)),
    asOf: '2026-12-11',
  },
  // Added from the OpenAI pricing page on 2026-11-30, kept for its runs and receipts. Other rows keep the table date
  // (`spendPricingAsOf`).
  'gpt-6.2-astra': {
    ...openai(r(8000, 400, 10000, 20000, 40000), r(16000, 800, 20000, 40000, 60000)),
    asOf: '2026-11-30',
  },
  'gpt-6-astra': openai(r(10000, 1000, 12500, 25000, 50000), r(20000, 2000, 25000, 50000, 75000)),
  'gpt-6.1-sol': openai(r(2000, 100, 2500, 5000, 10000), r(4000, 200, 5000, 10000, 15000)),
  'gpt-6.1-terra': openai(r(1000, 50, 1250, 2500, 5000), r(2000, 100, 2500, 5000, 7500)),
  'gpt-6-sol': openai(r(2000, 200, 2500, 5000, 10000), r(4000, 400, 5000, 10000, 15000)),
  'gpt-6-luna': openai(r(100, 10, 125, 250, 500), r(200, 20, 250, 500, 750)),
  // Fable 5.2, Mythos 5.2 and Fable 5.1 cache hits cost 0.025x base input. The 5.2 rates cover the full context window.
  'claude-fable-5-2': anthropic(r(8000, 200, 10000, 16000, 40000)),
  'claude-mythos-5-2': anthropic(r(8000, 200, 10000, 16000, 40000)),
  'claude-fable-5-1': anthropic(r(10000, 250, 12500, 20000, 50000)),
  // Opus 5.5 and Sonnet 5.5 cache hits are 0.05x base input on the 2026-11-17 page (footnote 2), unlike Opus 5 /
  // Sonnet 5 (0.1x): $0.20/M and $0.10/M respectively. Recheck the page before changing these rates.
  'claude-opus-5-5': anthropic(r(4000, 200, 5000, 8000, 20000)),
  // #193: Opus 5.6 at Opus 5.5's rates, as the owner set them on 2026-12-21.
  'claude-opus-5-6': { ...anthropic(r(4000, 200, 5000, 8000, 20000)), asOf: '2026-12-21' },
  'claude-opus-5': anthropic(r(5000, 500, 6250, 10000, 25000)),
  'claude-sonnet-5-5': anthropic(r(2000, 100, 2500, 4000, 10000)),
  'claude-sonnet-5': anthropic(r(2000, 200, 2500, 4000, 10000)),
  // Haiku 5.5: a prompt (including cache reads and writes) over 100,000 tokens is priced at 5x in every category.
  'claude-haiku-5-5': anthropic(r(100, 10, 125, 200, 500), r(500, 50, 625, 1000, 2500), 100_000),
});
/** The date a model's Standard rates were checked: its own when it has one, otherwise the table's. */
export const spendPricingDate = (model: string | null): string =>
  (model !== null && Object.hasOwn(spendRates, model) ? spendRates[model]!.asOf : undefined) ?? spendPricingAsOf;

export type Microusd = number | null;
/**
 * An upper bound, in micro-USD, on the requests a harness counted in its own aggregate and gave no response
 * identity (Claude Code's web-search helper requests): how far the aggregate exceeds the identified
 * responses, per component, priced at the dearest dated rate for the component among the models the
 * aggregate itself reports usage for. It is read from a replay of the execution's closed capture, not from a
 * file written earlier, so it is what the ledger says of those frames today.
 *
 * Those requests can also have run web searches of their own, each with its fee, which the stream shows only
 * as the tool call that caused them: the aggregate's own count of searches is returned beside the bound.
 *
 * Null (nothing is bounded, the spend stays unmeasured) unless all of this holds: the capture can be read;
 * the aggregate exceeding the responses is the replay's only gap; the aggregate names its models, and every
 * one has dated rates of this provider (an unnamed or unpriced model has no known ceiling); every model
 * stated its count of web searches; and no priced component of the aggregate is below the identified
 * responses (an aggregate that misses a response it should contain is not a total, and what it shows beyond
 * the responses is then not all there is).
 */
export async function unattributedBound(
  directory: string,
  harness: LedgerHarness
): Promise<{ microusd: number; webSearches: number } | null> {
  const { report, read } = await replayCapture(directory, harness);
  if (!read || report.reasons.length !== 1 || report.reasons[0] !== aggregateExceedsResponses) return null;
  const provider = harness === 'codex' ? 'openai' : 'anthropic';
  const named = report.aggregate?.models;
  const { difference } = report;
  const webSearches = report.aggregate?.webSearchRequests;
  if (!difference || !named?.length || webSearches === undefined) return null;
  if (!named.every((name) => Object.hasOwn(spendRates, name) && spendRates[name]!.provider === provider)) return null;
  const dearest = { input: 0, read: 0, write: 0, output: 0 };
  // A request's long-context rate applies above a size the difference does not show: the dearer is taken.
  for (const name of named)
    for (const rate of [spendRates[name]!.short, spendRates[name]!.long])
      if (rate) {
        dearest.input = Math.max(dearest.input, rate.input);
        dearest.read = Math.max(dearest.read, rate.read);
        dearest.write = Math.max(dearest.write, rate.shortWrite, rate.longWrite);
        dearest.output = Math.max(dearest.output, rate.output);
      }
  let nano = 0n;
  for (const [component, rate] of [
    ['ordinaryInput', dearest.input],
    ['cacheRead', dearest.read],
    ['cacheWrite', dearest.write],
    ['output', dearest.output],
  ] as const) {
    const tokens = difference[component];
    if (tokens === null || !Number.isSafeInteger(tokens) || tokens < 0) return null;
    nano += BigInt(tokens) * BigInt(rate);
  }
  const value = (nano + 999n) / 1000n;
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? { microusd: Number(value), webSearches } : null;
}
/** The assumption a report states when the ledger saw web tool calls, which it does not price. */
const webCallsAssumption = (calls: number) => `${calls} web tool calls not priced: token costs only`;
/** The web tool calls a report says the ledger saw and did not price (0 when it states none). */
export function unpricedWebCalls(report: { readonly assumptions: readonly string[] }): number {
  for (const assumption of report.assumptions) {
    const match = /^(\d{1,9}) web tool calls not priced: token costs only$/.exec(assumption);
    if (match) return Number(match[1]);
  }
  return 0;
}
export interface UsageReport {
  readonly format: typeof usageReportFormat;
  readonly ledgerSha256: string;
  readonly harness: LedgerReport['harness'];
  // The model the harness reported running (never the requested setting alone).
  readonly model: string | null;
  readonly kind: 'subscription_api_equivalent' | 'api_key_list_price';
  readonly pricing: { readonly asOf: string; readonly sources: readonly string[]; readonly known: boolean };
  readonly assumptions: readonly string[];
  readonly responses: number;
  readonly pricedResponses: number;
  readonly unpricedResponses: number;
  readonly longContextResponses: number;
  readonly tokens: {
    readonly ordinaryInput: number | null;
    readonly cacheRead: number | null;
    readonly cacheWrite: number | null;
    readonly output: number | null;
    readonly reasoning: number | null;
  };
  // Priced responses only. Cache writes (and the total) are a range when the write lifetime is unknown.
  readonly estimateMicrousd: {
    readonly ordinaryInput: Microusd;
    readonly cacheRead: Microusd;
    readonly cacheWrite: { readonly low: Microusd; readonly high: Microusd };
    readonly output: Microusd;
    readonly total: { readonly low: Microusd; readonly high: Microusd };
  } | null;
  // The estimate covers less than every request (unpriced responses or incomplete accounting).
  readonly lowerBound: boolean;
  readonly accounting: LedgerReport['accounting'];
  readonly reasons: readonly string[];
  // Provider-reported amounts (Codex usageMetadata) are kept private in the ledger, uninterpreted: never a charge.
  readonly providerReportedAmounts: number;
}

interface Priced {
  ordinaryInput: bigint;
  cacheRead: bigint;
  writeLow: bigint;
  writeHigh: bigint;
  output: bigint;
  long: boolean;
  lifetimeKnown: boolean;
}
function priceResponse(entry: LedgerEntry, rates: ModelRates): Priced | null {
  const { ordinaryInput, cacheRead, cacheWrite, output, input } = entry.usage;
  if (ordinaryInput === null || cacheRead === null || cacheWrite === null || output === null || input === null)
    return null;
  // Only a reported Standard tier, or no reported tier, is priced (the latter as a stated assumption).
  if (entry.serviceTier !== null && entry.serviceTier !== 'standard') return null;
  const long = rates.threshold !== null && rates.long !== null && input > rates.threshold;
  const rate = long ? rates.long! : rates.short;
  const split =
    rates.provider === 'openai'
      ? { short: entry.usage.cacheWrite30m, long: entry.usage.cacheWrite12h }
      : { short: entry.usage.cacheWrite5m, long: entry.usage.cacheWrite1h };
  // No cache writes: no lifetime to know.
  const lifetimeKnown =
    cacheWrite === 0 || (split.short !== null && split.long !== null && split.short + split.long === cacheWrite);
  const writeExact =
    cacheWrite === 0
      ? 0n
      : lifetimeKnown
        ? BigInt(split.short!) * BigInt(rate.shortWrite) + BigInt(split.long!) * BigInt(rate.longWrite)
        : null;
  return {
    ordinaryInput: BigInt(ordinaryInput) * BigInt(rate.input),
    cacheRead: BigInt(cacheRead) * BigInt(rate.read),
    writeLow: writeExact ?? BigInt(cacheWrite) * BigInt(rate.shortWrite),
    writeHigh: writeExact ?? BigInt(cacheWrite) * BigInt(rate.longWrite),
    output: BigInt(output) * BigInt(rate.output),
    long,
    lifetimeKnown,
  };
}
// Round once, after summing every request, to whole microdollars.
const micro = (nano: bigint): Microusd => {
  const value = (nano + 500n) / 1000n;
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
};

export function buildUsageReport(
  ledger: LedgerReport,
  ledgerBytes: Buffer,
  model: string | null,
  requestedModel: string | null,
  apiKey = false
): UsageReport {
  // Own properties only: a reported model name can never select an inherited object member.
  const rates = model !== null && Object.hasOwn(spendRates, model) ? spendRates[model] : undefined;
  // Claude Code messages carry their own model and must match the execution's. Codex responses carry none: they
  // are attributable only when the reported model never changed from the request (a reroute replaces the reported
  // model, and earlier responses ran on another one), so a changed Codex model leaves every response unpriced.
  // The ledger also keeps model changes announced in the capture, including ones received only while the process
  // drained (which never reach the outcome's identity).
  const rerouted =
    ledger.harness === 'codex' &&
    (model !== requestedModel ||
      // A ledger written before model-change evidence existed cannot establish model continuity.
      ledger.announcedModels === undefined ||
      ledger.announcedModels.some((announced) => announced !== requestedModel));
  // Claude responses without their own model are not attributable, so they stay unpriced.
  // A response whose repeated reports conflict has no established usage (the ledger keeps the maxima only for
  // review), so it is unpriced rather than counted toward an "at least" claim.
  const priced = ledger.responses.map((entry) =>
    rates && !rerouted && !entry.conflict && (ledger.harness === 'codex' ? entry.model === null : entry.model === model)
      ? priceResponse(entry, rates)
      : null
  );
  const known = priced.filter((value): value is Priced => value !== null);
  const sum = (key: keyof Omit<Priced, 'long' | 'lifetimeKnown'>) => known.reduce((total, p) => total + p[key], 0n);
  const assumptions: string[] = [];
  // Fixed text only: an unexpected model name stays in the private report, never in operator prose.
  if (!rates)
    assumptions.push(model === null ? 'no observed model: no rates applied' : 'no dated rates for the observed model');
  else if (rerouted)
    assumptions.push(
      ledger.announcedModels === undefined && model === requestedModel
        ? 'model continuity unknown (the ledger predates model-change evidence): responses unpriced'
        : 'the reported model changed during the execution: responses unpriced'
    );
  if (known.length && ledger.responses.some((entry, i) => priced[i] && entry.serviceTier === null))
    assumptions.push('Standard tier assumed: the harness reports no service tier');
  if (known.some((p) => !p.lifetimeKnown))
    assumptions.push(
      rates?.provider === 'openai'
        ? 'cache-write lifetime unknown: priced from the 30-minute (low) to the 12-hour (high) write rate'
        : 'cache-write lifetime unknown: priced from the 5-minute (low) to the 1-hour (high) write rate'
    );
  // Web tool calls carry their own API-equivalent fees, which this token estimate does not include.
  const webCalls = ledger.responses.reduce((total, entry, i) => total + (priced[i] ? entry.calls.web : 0), 0);
  if (webCalls) assumptions.push(webCallsAssumption(webCalls));
  const fixed = sum('ordinaryInput') + sum('cacheRead') + sum('output');
  return {
    format: usageReportFormat,
    ledgerSha256: createHash('sha256').update(ledgerBytes).digest('hex'),
    harness: ledger.harness,
    model,
    kind: apiKey ? 'api_key_list_price' : 'subscription_api_equivalent',
    pricing: { asOf: spendPricingDate(model), sources: [...spendPricingSources], known: !!rates },
    assumptions,
    responses: ledger.responses.length,
    pricedResponses: known.length,
    unpricedResponses: ledger.responses.length - known.length,
    longContextResponses: known.filter((p) => p.long).length,
    tokens: {
      ordinaryInput: ledger.totals.ordinaryInput,
      cacheRead: ledger.totals.cacheRead,
      cacheWrite: ledger.totals.cacheWrite,
      output: ledger.totals.output,
      reasoning: ledger.totals.reasoning,
    },
    estimateMicrousd: known.length
      ? {
          ordinaryInput: micro(sum('ordinaryInput')),
          cacheRead: micro(sum('cacheRead')),
          cacheWrite: { low: micro(sum('writeLow')), high: micro(sum('writeHigh')) },
          output: micro(sum('output')),
          total: { low: micro(fixed + sum('writeLow')), high: micro(fixed + sum('writeHigh')) },
        }
      : null,
    lowerBound: known.length < ledger.responses.length || ledger.accounting !== 'complete' || webCalls > 0,
    accounting: ledger.accounting,
    reasons: [...ledger.reasons],
    // Ledgers written before this field existed omit it: absent is unreported.
    providerReportedAmounts: ledger.responses.filter((entry) => typeof entry.reportedAmount === 'string').length,
  };
}

// Whole cents, rounded half up in integer arithmetic (binary floating point would round 2.105 down).
const usd = (value: Microusd) => {
  if (value === null) return 'unavailable';
  const cents = Math.floor((value + 5_000) / 10_000);
  return `$${Math.floor(cents / 100).toLocaleString('en-US')}.${String(cents % 100).padStart(2, '0')}`;
};
const range = (low: Microusd, high: Microusd) => (low === high ? usd(low) : `${usd(low)}–${usd(high)}`);
const count = (value: number | null) => (value === null ? 'unavailable' : value.toLocaleString('en-US'));

/** Private operator text (fixed labels and numbers only; no provider prose). */
export function spendLines(report: UsageReport, label?: string): string[] {
  const e = report.estimateMicrousd;
  const basis =
    report.kind === 'api_key_list_price'
      ? 'estimated at API list rates'
      : 'subscription API-equivalent estimate at Standard rates';
  const lines = [
    e
      ? `${label ? `${label} — ` : ''}Spend so far: ${range(e.total.low, e.total.high)}${report.lowerBound ? ' at least' : ''} — ${basis} (${report.pricing.asOf})${report.kind === 'api_key_list_price' ? '.' : '; not a charge, invoice or forecast.'} Input ${usd(e.ordinaryInput)}, cache reads ${usd(e.cacheRead)}, cache writes ${range(e.cacheWrite.low, e.cacheWrite.high)}, output ${usd(e.output)}.`
      : `${label ? `${label} — ` : ''}Spend so far: no estimate (${report.assumptions[0] ?? 'no priced responses'}).`,
    `Requests: ${report.responses} responses (${report.unpricedResponses} unpriced, ${report.longContextResponses} long-context). Tokens: input ${count(report.tokens.ordinaryInput)}, cache reads ${count(report.tokens.cacheRead)}, cache writes ${count(report.tokens.cacheWrite)}, output ${count(report.tokens.output)} (reasoning ${count(report.tokens.reasoning)}, included in output).`,
    `Accounting: ${report.accounting.replace('_', ' ')}${report.reasons.length ? ` (${report.reasons.join(', ')})` : ''}.`,
  ];
  if (report.assumptions.length && e) lines.push(`Assumptions: ${report.assumptions.join('; ')}.`);
  return lines;
}

const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isMicro = (value: unknown) => value === null || (typeof value === 'number' && Number.isSafeInteger(value));
const isStrings = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === 'string');
/** Structural check of a retained report before any field is rendered (optional telemetry never throws). */
function validReport(value: unknown): value is UsageReport {
  const report = value as UsageReport;
  if (!value || typeof value !== 'object' || report.format !== usageReportFormat) return false;
  const e = report.estimateMicrousd;
  const tokens = report.tokens as Record<string, unknown> | undefined;
  return (
    typeof report.ledgerSha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(report.ledgerSha256) &&
    typeof report.pricing?.asOf === 'string' &&
    isStrings(report.assumptions) &&
    isStrings(report.reasons) &&
    ['complete', 'lower_bound', 'unavailable'].includes(report.accounting) &&
    typeof report.lowerBound === 'boolean' &&
    [report.responses, report.unpricedResponses, report.longContextResponses].every(isCount) &&
    !!tokens &&
    ['ordinaryInput', 'cacheRead', 'cacheWrite', 'output', 'reasoning'].every(
      (key) => tokens[key] === null || isCount(tokens[key])
    ) &&
    (e === null ||
      (!!e &&
        [
          e.ordinaryInput,
          e.cacheRead,
          e.output,
          e.cacheWrite?.low,
          e.cacheWrite?.high,
          e.total?.low,
          e.total?.high,
        ].every(isMicro)))
  );
}
/**
 * The retained report of an execution directory, or null: none yet, unreadable, malformed, or not bound to the
 * ledger beside it.
 */
export async function readUsageReport(directory: string): Promise<UsageReport | null> {
  try {
    const report: unknown = JSON.parse(await readPrivate(directory, usageReportFile, 1024 * 1024));
    if (!validReport(report)) return null;
    const ledger = await readPrivate(directory, 'usage-ledger.json');
    return createHash('sha256').update(ledger).digest('hex') === report.ledgerSha256 ? report : null;
  } catch {
    return null;
  }
}

/** One web search at the Standard list price of both providers' web search tools ($10 per 1,000). */
export const searchMicrousd = 10_000;
/**
 * #67 H07: the API-equivalent estimate a delivered observation states for a native execution, read from its usage
 * report (`spendRates`). Web searches are added at the search price only for an execution that returned its answer,
 * where every search it started has its result: the adapter's own count of searches (never a fetch), less the
 * failed ones on Anthropic, which documents them as unbilled. The estimate is `complete` only when every response
 * was priced, the accounting is complete, the cache-write lifetimes are known and every search is known billable or
 * not. Otherwise it is what is known for certain, a lower bound: Claude Code's web-search helper requests, which its
 * aggregate counts and no response identifies, are left out rather than priced at an upper rate, and so are the
 * searches of an execution that stopped. Null when there is no report, or when it priced nothing: no response was
 * identified (which does not show that nothing ran) or none could be priced. An execution refused before anything
 * was sent is a known zero, which its caller states.
 */
export async function deliveredEstimate(
  directory: string,
  provider: 'openai' | 'anthropic',
  retrieval: { searchCalls: number; fetchCalls: number; failedSearchCalls: number; returned: boolean }
): Promise<{ amountMicrousd: number; completeness: 'complete' | 'lower_bound'; pricingAsOf: string } | null> {
  const report = await readUsageReport(directory);
  const total = report?.estimateMicrousd?.total;
  if (!report || !total || total.low === null) return null;
  const failed = Math.min(retrieval.failedSearchCalls, retrieval.searchCalls);
  // OpenAI does not document whether a failed search is billed: only the successful ones are certain.
  const searches = retrieval.returned ? (retrieval.searchCalls - failed) * searchMicrousd : 0;
  // A web call the adapter could not classify as a search or a fetch may have been a billed search.
  const classified = unpricedWebCalls(report) <= retrieval.searchCalls + retrieval.fetchCalls;
  const searchesKnown = retrieval.returned && classified && (provider === 'anthropic' || failed === 0);
  const complete =
    report.accounting === 'complete' && report.unpricedResponses === 0 && total.low === total.high && searchesKnown;
  return {
    amountMicrousd: Math.floor(total.low) + searches,
    completeness: complete ? 'complete' : 'lower_bound',
    pricingAsOf: report.pricing.asOf,
  };
}
/** Microdollars as dollars and cents, rounded half-up in integer arithmetic, as every spend line shows them. */
export function usdText(microusd: number): string {
  return usd(microusd);
}
