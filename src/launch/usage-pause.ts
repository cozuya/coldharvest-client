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
/** 0.1.34: under the limit's line, when Codex would have gone on with the account's paid credits. */
export const creditsHeldLine = (unread: boolean) =>
  (unread
    ? 'Codex could not say how much of your plan is left, so ch stopped it before it could spend your paid credits.'
    : 'ch stopped Codex before it spent your paid credits.') +
  ' A Codex step that was running starts over when you continue.';
/** One line per affected provider. The entire group shares one recovery command. */
export function usageStopLine(stop: UsageStop, timeZone?: string): string {
  const provider = providerName(stop.provider);
  if (stop.mode === 'api_key') return `${provider} API credit ran out. Add credit before continuing.`;
  return stop.resetsAt
    ? `${provider} usage limit · resets ${resetTime(stop.resetsAt, timeZone)} local time`
    : `${provider} usage limit · reset time unknown. Wait for the limit to reset.`;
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
/** A different run can hold this one only while waiting on a subscription they share. */
export function sharedUsageReset(
  routes: readonly { provider: string; mode: string }[],
  siblings: readonly { workflow: LaunchWorkflow }[],
  invocations: readonly Pick<LaunchInvocation, 'invocationId' | 'workflow' | 'executions'>[],
  now: number
) {
  const providers = new Set(routes.filter((route) => route.mode === 'subscription').map((route) => route.provider));
  let waiting: ReturnType<typeof pendingUsageReset> = null;
  for (const { workflow } of siblings) {
    const local = invocations.find((entry) => entry.invocationId === workflow.invocationId);
    if (!local) continue;
    // Earlier runs in this batch may have paused or finished since the initial reads.
    const current = local.workflow && local.workflow.revision > workflow.revision ? local.workflow : workflow;
    const reset = pendingUsageReset(
      current,
      local.executions.filter((e) => providers.has(e.provider)),
      now
    );
    if (reset && (!waiting || Date.parse(reset.resetsAt) > Date.parse(waiting.resetsAt))) waiting = reset;
  }
  return waiting;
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
  timeZone?: string,
  slotOption = ''
): string {
  return (
    `${providerName(waiting.provider)} usage limit · resets ${resetTime(waiting.resetsAt, timeZone)} local time ` +
    `(in ${remaining(Date.parse(waiting.resetsAt) - now)}). Nothing started. Use ${name} resume${slotOption} --now to try sooner.`
  );
}
