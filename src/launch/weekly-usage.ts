// U3 (go-v2.44, #148): a command's usage as an estimated share of a $200-plan week, and the provider's own reading of
// the account's week. The share uses the conversion pinned in the invocation's plan, so the end card and the run page
// state the same estimate; the reading is account-wide (it includes everything else run on the subscription) and is
// shown on this machine only.
import {
  weeklyUsageProviders,
  weeklyUsageText,
  type UsageConversion,
  type WeeklyUsageProvider,
} from '@coldharvest/contracts/go-v2';

/** One dispatched execution of the command, as its end card sums it. */
export interface WeeklyUsageExecution {
  provider: string;
  mode: 'subscription' | 'api_key';
  state: string;
  /** The delivered API-equivalent estimate; null when none was delivered or it was not priced. */
  estimate: { amountMicrousd: number | null; completeness: string } | null;
}

const isProvider = (provider: string): provider is WeeklyUsageProvider =>
  (weeklyUsageProviders as readonly string[]).includes(provider);

/** A lower bound below this share is not shown: it would read as "at least 0.0%" (server #147). */
const smallestLowerBound = 0.1;

/**
 * Each provider whose subscription the command used: its share of that plan's week, from the subscription
 * executions' API-equivalent dollars (API-key spend and executions refused before they ran are not subscription
 * use). The share is a lower bound when any of those executions has no complete estimate.
 */
export function weeklyUsageShares(
  executions: readonly WeeklyUsageExecution[],
  conversion: UsageConversion | null | undefined
): string[] {
  return conversion ? weeklyUsageSharesAcross([{ executions, conversion }]) : [];
}
/**
 * 0.1.25: the shares of several attempts of one command, each converted with the conversion pinned in its own plan.
 * Usage an attempt's conversion cannot convert makes its provider's share a lower bound; a provider none can convert
 * is not shown. `unread`: an attempt's usage could not be read at all, so every share is a lower bound.
 */
export function weeklyUsageSharesAcross(
  attempts: readonly {
    readonly executions: readonly WeeklyUsageExecution[];
    readonly conversion: UsageConversion | null | undefined;
  }[],
  unread = false
): string[] {
  const percent = new Map<WeeklyUsageProvider, { exact: number; complete: boolean; converted: boolean }>();
  for (const { executions, conversion } of attempts) {
    const used = new Map<WeeklyUsageProvider, { microusd: number; complete: boolean }>();
    for (const execution of executions) {
      if (execution.mode !== 'subscription' || execution.state === 'rejected_before_execution') continue;
      if (!isProvider(execution.provider)) continue;
      const sum = used.get(execution.provider) ?? { microusd: 0, complete: true };
      const amount = execution.estimate?.amountMicrousd ?? null;
      if (amount !== null) sum.microusd += amount;
      if (amount === null || execution.estimate?.completeness !== 'complete') sum.complete = false;
      used.set(execution.provider, sum);
    }
    for (const [provider, sum] of used) {
      const total = percent.get(provider) ?? { exact: 0, complete: true, converted: false };
      const factor = conversion?.providers.find((entry) => entry.provider === provider);
      if (factor) {
        total.exact += sum.microusd / factor.microusdPerPercent;
        total.converted = true;
      }
      if (!factor || !sum.complete) total.complete = false;
      percent.set(provider, total);
    }
  }
  const shares: string[] = [];
  for (const provider of weeklyUsageProviders) {
    const total = percent.get(provider);
    if (!total?.converted) continue;
    if (total.complete && !unread) shares.push(weeklyUsageText.share(total.exact, provider));
    else if (total.exact >= smallestLowerBound) shares.push(weeklyUsageText.atLeastShare(total.exact, provider));
  }
  return shares;
}

/** A provider's own reading of the account's weekly window, as its harness reported it during an execution. */
export interface WeeklyReading {
  provider: WeeklyUsageProvider;
  usedPercent: number;
  /** When that window resets (epoch milliseconds); null when the report did not say. */
  resetsAt: number | null;
}

const markers = { claude: '"rate_limit_event"', codex: 'account/rateLimits/updated' } as const;

/**
 * One raw harness stream line's weekly reading: Claude Code's `rate_limit_event` (the `seven_day` window's
 * utilization, a fraction, from `unifiedWindows` or a report naming that window) or Codex's
 * `account/rateLimits/updated` (the 7-day window of the `codex` limit, in percent). Null for any other line.
 */
export function weeklyReading(line: string, harness: 'claude' | 'codex'): WeeklyReading | null {
  if (!line.includes(markers[harness])) return null;
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return null;
  }
  const week = harness === 'claude' ? claudeWeek(frame) : codexWeek(frame);
  return week && { provider: harness === 'claude' ? 'anthropic' : 'openai', ...week };
}

/** The last weekly reading in one execution's raw harness stream; null when it states none. */
export function lastWeeklyReading(stream: string, harness: 'claude' | 'codex'): WeeklyReading | null {
  const lines = stream.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const reading = weeklyReading(lines[index]!, harness);
    if (reading) return reading;
  }
  return null;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const percent = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
const resetInstant = (seconds: unknown) =>
  typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds < 4_102_444_800
    ? seconds * 1000
    : null;
type Week = { usedPercent: number; resetsAt: number | null };
const week = (used: number | null, resetsAt: unknown): Week | null =>
  used === null ? null : { usedPercent: used, resetsAt: resetInstant(resetsAt) };

function claudeWeek(frame: unknown): Week | null {
  const message = record(frame);
  if (message.type !== 'rate_limit_event') return null;
  const info = record(message.rate_limit_info);
  const window = record(record(info.unifiedWindows).seven_day);
  // #156 U3f-2: a report naming the seven-day window may state its reset beside it rather than in the window.
  if (typeof window.utilization === 'number')
    return week(
      percent(window.utilization * 100),
      window.resetsAt ?? (info.rateLimitType === 'seven_day' ? info.resetsAt : undefined)
    );
  // A report naming the seven-day window states its utilization beside it.
  if (info.rateLimitType === 'seven_day' && typeof info.utilization === 'number')
    return week(percent(info.utilization * 100), info.resetsAt);
  return null;
}

function codexWeek(frame: unknown): Week | null {
  const message = record(frame);
  if (message.method !== 'account/rateLimits/updated') return null;
  const limits = record(record(message.params).rateLimits);
  if (limits.limitId !== undefined && limits.limitId !== null && limits.limitId !== 'codex') return null;
  for (const window of [limits.primary, limits.secondary]) {
    const { windowDurationMins, usedPercent, resetsAt } = record(window);
    if (windowDurationMins === 7 * 24 * 60) return week(percent(usedPercent), resetsAt);
  }
  return null;
}

const readingNames: Record<WeeklyUsageProvider, string> = { anthropic: 'Claude', openai: 'ChatGPT' };
/** Readings whose stated resets are this close are of one window (a provider may restate its reset slightly). */
const sameWindowMs = 60 * 60 * 1000;

/**
 * "Your week: now 71% (Claude) · 40% (ChatGPT)": each provider's current window. Lanes run in parallel and an
 * invocation may resume after its week reset, so neither the order of the readings nor their size says which is
 * current: the newest window (by its stated reset) is, and a window that has already reset is not shown. Within one
 * window the share only grows, so its highest reading is the latest. Readings that do not state their reset count
 * only when none does. Null when there is nothing to show.
 */
export function yourWeekText(readings: readonly WeeklyReading[], now: number): string | null {
  const parts = weeklyUsageProviders.flatMap((provider) => {
    const own = readings.filter((reading) => reading.provider === provider);
    const timed = own.filter((reading) => reading.resetsAt !== null);
    let current: WeeklyReading[];
    if (timed.length) {
      // #156 U3f-1: a window that has already reset is no candidate, even beside a current one it is close to.
      const future = timed.filter((reading) => reading.resetsAt! > now);
      if (!future.length) return [];
      const newest = Math.max(...future.map((reading) => reading.resetsAt!));
      current = future.filter((reading) => reading.resetsAt! >= newest - sameWindowMs);
    } else current = own;
    if (!current.length) return [];
    const used = Math.max(...current.map((reading) => reading.usedPercent));
    return [`${Math.round(used)}% (${readingNames[provider]})`];
  });
  return parts.length ? parts.join(' · ') : null;
}
