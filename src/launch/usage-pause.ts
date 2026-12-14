// U1c (go-v2.32): a task stopped at its provider's usage limit pauses the attempt for `ch resume`. The reset time
// the provider reported is private account telemetry: it stays in the local journal and is only shown here.
import { providerName } from '../ui/names.ts';
import type { UsageStop } from './driver.ts';
import type { LaunchInvocation } from './journal.ts';
import type { LaunchWorkflow } from './session.ts';

/** When a usage window resets, in the participant's local time: `Tue, Dec 9, 2:30 PM`. */
export function resetTime(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(iso));
}
/** A wait as `2 d 3 h`, `6 h 40 min`, `12 min` or `under 1 min`. */
export function remaining(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 1) return 'under 1 min';
  const days = Math.floor(minutes / 1440),
    hours = Math.floor((minutes % 1440) / 60),
    rest = minutes % 60;
  if (days) return hours ? `${days} d ${hours} h` : `${days} d`;
  if (hours) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  return `${rest} min`;
}
/** The participant's line for one provider's stop at its usage limit. */
export function usageStopLine(stop: UsageStop, name: string, timeZone?: string): string {
  const provider = providerName(stop.provider);
  if (stop.mode === 'api_key') return `Your ${provider} API credit ran out. Add credit, then run ${name} resume.`;
  return stop.resetsAt
    ? `You've hit your ${provider} usage limit (resets ${resetTime(stop.resetsAt, timeZone)}). Your work is saved: run ${name} resume then.`
    : `You've hit your ${provider} usage limit. Your work is saved: run ${name} resume when your usage resets.`;
}
/**
 * The subscription usage reset an attempt the service paused for its usage limit still waits on: the latest reset
 * any provider stated for its most recent usage stop of this attempt, when it is later than `now`. Null otherwise
 * (an unknown reset, an API-key stop, or a pause for another reason), and `ch resume` continues.
 */
export function pendingUsageReset(
  workflow: Pick<LaunchWorkflow, 'status' | 'pauseReason'>,
  executions: LaunchInvocation['executions'],
  now: number
): { provider: string; resetsAt: string } | null {
  if (workflow.status !== 'paused' || workflow.pauseReason !== 'usage_exhausted') return null;
  return knownUsageReset(executions, now);
}
/**
 * The latest subscription usage reset still ahead of `now` that a provider stated for its most recent stop in this
 * attempt, whatever the attempt is paused for; null when there is none.
 */
export function knownUsageReset(
  executions: LaunchInvocation['executions'],
  now: number
): { provider: string; resetsAt: string } | null {
  // Each provider's latest dispatch decides: a later one that ran after a reset supersedes an older stop.
  const latest = new Map<string, LaunchInvocation['executions'][number]>();
  for (const execution of executions) if (execution.dispatch) latest.set(execution.provider, execution);
  let waiting: { provider: string; resetsAt: string } | null = null;
  for (const execution of latest.values()) {
    const resetsAt = execution.usageStop?.resetsAt;
    if (execution.mode !== 'subscription' || !resetsAt || Date.parse(resetsAt) <= now) continue;
    if (!waiting || Date.parse(resetsAt) > Date.parse(waiting.resetsAt))
      waiting = { provider: execution.provider, resetsAt };
  }
  return waiting;
}
/**
 * #164: the usage stops this journal recorded for an attempt the service paused at its usage limit: each provider's
 * latest dispatch, when that stopped at its limit. A command that takes the attempt back after an outage says them as
 * the drive it replaced would have (add credit, or wait for the reset).
 */
export function journaledUsageStops(executions: LaunchInvocation['executions']): UsageStop[] {
  const latest = new Map<string, LaunchInvocation['executions'][number]>();
  for (const execution of executions) if (execution.dispatch) latest.set(execution.provider, execution);
  return [...latest.values()].flatMap((execution) =>
    execution.usageStop
      ? [{ provider: execution.provider, mode: execution.mode, resetsAt: execution.usageStop.resetsAt ?? null }]
      : []
  );
}
/** What `ch resume` says, without dispatching, before the reset it waits on. */
export function usageWaitLine(
  waiting: { provider: string; resetsAt: string },
  name: string,
  now: number,
  timeZone?: string
): string {
  return (
    `You've hit your ${providerName(waiting.provider)} usage limit (resets ${resetTime(waiting.resetsAt, timeZone)}, ` +
    `in ${remaining(Date.parse(waiting.resetsAt) - now)}). Your work is saved: run ${name} resume then, or ` +
    `${name} resume --now to try sooner. Nothing was started.`
  );
}
