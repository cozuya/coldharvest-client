// Lease renewal for one command (go-v2). One loop belongs to one command and never acquires another lease.
//
// #57 R3d: a failed or lost heartbeat is not a lost lease. It is retried with backoff for as long as the
// lease the server last confirmed is still running. Server work is cancelled only when the server says the
// lease is gone, when the session can no longer authenticate, or when that window closes with no reply.
// The scope's signal cancels server calls and new dispatches; it is never the provider process's signal:
// a local process that is already running finishes, and its output is kept for `resume`.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { transportLimits } from '@coldharvest/contracts/go-v2';
import { launchMutation, LaunchServiceError } from './service.ts';
import type { LaunchSession, LaunchWorkflow } from './session.ts';

export type LeaseEnd =
  /** The workflow no longer needs this lease: it finished, paused on this worker's own receipt, or was closed. */
  | { reason: 'released' }
  /** The server reports another worker's lease, or this one expired. */
  | { reason: 'lease_lost' }
  /** The session expired or was revoked. Dispatched work stays deliverable after `login`. */
  | { reason: 'authentication'; code: 'AUTH_EXPIRED' | 'AUTH_REVOKED' | 'AUTH_REQUIRED' }
  /** No heartbeat was acknowledged before the last confirmed lease ran out. */
  | { reason: 'unreachable' };
export interface LeaseScope {
  /** Aborted when this worker may no longer start server work. Not for the provider process. */
  readonly signal: AbortSignal;
  /** Why renewal ended, or null while the lease is held. */
  ended(): LeaseEnd | null;
  /** Heartbeats that failed and were retried inside the lease window. */
  retries(): number;
}
export interface LeaseOptions {
  intervalMs?: number;
  /** First retry delay after a failed heartbeat; doubles up to `intervalMs`. */
  backoffMs?: number;
  now?: () => number;
  /**
   * #164: told the moment the scope closes for a reason other than a release, so the participant hears it at once,
   * not when the providers still running have finished.
   */
  ended?: (end: Exclude<LeaseEnd, { reason: 'released' }>) => void;
}
const holding = ['active', 'awaiting_confirmation', 'awaiting_search_continue'];
const authCodes = ['AUTH_EXPIRED', 'AUTH_REVOKED', 'AUTH_REQUIRED'] as const;
const definite = ['LEASE_LOST', 'NOT_LATEST', 'INVALID_TRANSITION', 'FORBIDDEN', 'NOT_FOUND'];

/** What the workflow projection says about this worker's lease. */
export function leaseStanding(workflow: LaunchWorkflow, workerId: string, now: number): LeaseEnd | null {
  if (workflow.lease) {
    if (workflow.lease.workerId !== workerId) return { reason: 'lease_lost' };
    return Date.parse(workflow.lease.expiresAt) <= now ? { reason: 'lease_lost' } : null;
  }
  if (holding.includes(workflow.status)) return { reason: 'lease_lost' };
  return workflow.pauseReason === 'lease_expired' ? { reason: 'lease_lost' } : { reason: 'released' };
}
export async function withLaunchLease<T>(
  session: LaunchSession,
  signal: AbortSignal,
  work: (scope: LeaseScope) => Promise<T>,
  options: LeaseOptions = {}
): Promise<T> {
  const limit = transportLimits.heartbeatSeconds * 1000,
    intervalMs = options.intervalMs ?? limit,
    backoffMs = options.backoffMs ?? 1000,
    now = options.now ?? Date.now;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > limit)
    throw new LaunchServiceError('INVALID_REQUEST');
  const stop = new AbortController(),
    lost = new AbortController();
  // Renewal stops with the command and with a lost scope: once the window is declared closed, no delayed
  // request may renew a lease this command no longer uses. A release cancels nothing.
  const timerSignal = AbortSignal.any([signal, stop.signal, lost.signal]);
  const entry = await session.entry();
  let ended = null as LeaseEnd | null,
    retries = 0,
    // The window the server last confirmed. Until it closes, a silent server is only a silent server.
    confirmedUntil = entry.workflow?.lease ? Date.parse(entry.workflow.lease.expiresAt) : now();
  const finish = (end: LeaseEnd) => {
    if (ended) return;
    ended = end;
    if (end.reason !== 'released') {
      try {
        options.ended?.(end);
      } catch {
        // A listener's failure never keeps the scope open.
      }
      lost.abort(
        new LaunchServiceError(
          end.reason === 'authentication' ? end.code : end.reason === 'lease_lost' ? 'LEASE_LOST' : 'INVALID_RESPONSE'
        )
      );
    }
  };
  const observe = (workflow: LaunchWorkflow) => {
    const standing = leaseStanding(workflow, session.workerId, now());
    if (standing) finish(standing);
    else confirmedUntil = Date.parse(workflow.lease!.expiresAt);
    return standing === null;
  };
  const beat = () =>
    session.exclusive(async () => {
      // Inside the session queue, after prior mutations: the revision read here is the one renewed.
      if (ended) return;
      const workflow = await session.refresh(timerSignal);
      if (ended || !observe(workflow)) return;
      const reply = await session.service.call(
        'heartbeat',
        { workflowId: workflow.id },
        {
          ...launchMutation(randomUUID()),
          workflowRevision: workflow.revision,
          lease: { workerId: workflow.lease!.workerId, generation: workflow.lease!.generation },
        },
        session.receipt,
        timerSignal
      );
      observe(await session.adopt(reply.workflow));
    });
  // A lease taken some time ago may have less than one interval left: the next heartbeat is sent while
  // two thirds of the confirmed window still remain at most, never after it has closed.
  const next = () => Math.max(1, Math.min(intervalMs, Math.floor((confirmedUntil - now()) / 3)));
  const renew = async () => {
    let wait = next(),
      backoff = backoffMs / 2;
    while (!ended && !timerSignal.aborted) {
      try {
        await delay(wait, undefined, { signal: timerSignal });
        await beat();
        wait = next();
        backoff = backoffMs / 2;
      } catch (error) {
        if (timerSignal.aborted || ended) return;
        if (error instanceof LaunchServiceError && (authCodes as readonly string[]).includes(error.code))
          return finish({ reason: 'authentication', code: error.code as (typeof authCodes)[number] });
        if (error instanceof LaunchServiceError && definite.includes(error.code))
          return finish({ reason: 'lease_lost' });
        // Anything else is a transport failure, a busy server or a revision that moved under this read.
        if (ended || now() >= confirmedUntil) return finish({ reason: 'unreachable' });
        retries++;
        backoff = Math.min(backoff * 2, intervalMs);
        wait = Math.max(1, Math.min(backoff, confirmedUntil - now()));
      }
    }
  };
  // The window closes on its own clock: a heartbeat that hangs, or waits behind other mutations, must not
  // keep the scope usable past the lease the server last confirmed.
  const watch = async () => {
    while (!ended && !timerSignal.aborted) {
      try {
        await delay(Math.max(1, Math.min(confirmedUntil - now(), intervalMs, 1000)), undefined, {
          signal: timerSignal,
        });
      } catch {
        return;
      }
      if (!ended && now() >= confirmedUntil) finish({ reason: 'unreachable' });
    }
  };
  // A lease the journal already shows as expired, missing or another worker's is known lost before any
  // work starts: the callback receives a closed scope, never a moment of false authority.
  if (!entry.workflow) throw new LaunchServiceError('INVALID_REQUEST');
  const initial = leaseStanding(entry.workflow, session.workerId, now());
  if (initial) finish(initial);
  const renewal = Promise.all([renew(), watch()]);
  try {
    return await work({
      signal: AbortSignal.any([signal, lost.signal]),
      ended: () => ended,
      retries: () => retries,
    });
  } finally {
    stop.abort();
    await renewal;
  }
}
