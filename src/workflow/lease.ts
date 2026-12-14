import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { transportLimits, researchOperations } from '@coldharvest/contracts/go-v1';
import { ServiceError } from '../service/messages.ts';
import { ResearchSession } from './session.ts';

class LeaseFinished extends Error {}
const monitored = new WeakMap<ResearchSession, { signal: AbortSignal; restart(): void }>();
/**
 * go-v1.8 target recovery (#46): a restart grants this worker a new lease after the scope's renewal ended quietly on
 * the acknowledged failure. Renew it in the same scope (same cancellation); without a scope, the next withLease
 * starts one. Never acquires a lease itself.
 */
export function restartRenewal(session: ResearchSession): void {
  monitored.get(session)?.restart();
}
// One renewal loop belongs to one command. It never acquires another lease or
// retries an uncertain heartbeat; loss cancels current work and prevents new calls.
export async function withLease<T>(
  session: ResearchSession,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
  intervalMs = transportLimits.heartbeatSeconds * 1000
): Promise<T> {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > transportLimits.heartbeatSeconds * 1000)
    throw new ServiceError('INVALID_REQUEST');
  const existing = monitored.get(session);
  if (existing) {
    if (signal !== existing.signal) throw new ServiceError('INVALID_TRANSITION');
    return work(signal);
  }
  const stop = new AbortController(),
    failed = new AbortController();
  const workSignal = AbortSignal.any([signal, failed.signal]);
  const timerSignal = AbortSignal.any([signal, stop.signal]);
  let failure: unknown;
  const check = async (workflow: Awaited<ReturnType<ResearchSession['refresh']>>) => {
    if (workflow.status === 'completed' && workflow.archive === 'complete') throw new LeaseFinished();
    const entry = await session.entry();
    if (!workflow.lease && ['paused', 'stopped', 'awaiting_search_continue'].includes(workflow.status)) {
      const acknowledged = entry.operations?.some((operation) => {
        if (
          operation.state !== 'acknowledged' ||
          !['complete', 'failure', 'pause', 'abandon'].includes(operation.operation)
        )
          return false;
        const parsed = researchOperations[
          operation.operation as 'complete' | 'failure' | 'pause' | 'abandon'
        ].response.safeParse(operation.response);
        const prior = parsed.success ? parsed.data.workflow : null;
        return (
          prior?.id === workflow.id &&
          prior.revision === workflow.revision &&
          prior.status === workflow.status &&
          prior.pauseReason === workflow.pauseReason
        );
      });
      // An exact locally acknowledged terminal receipt ends provider work normally;
      // its archive transfer still needs an uncancelled signal. External stops have
      // no such receipt and must cancel any provider request already in flight.
      if (acknowledged) throw new LeaseFinished();
    }
    if (
      // A target awaiting the participant's Yes/No keeps its lease, like a search awaiting Continue.
      (!['active', 'awaiting_search_continue', 'awaiting_confirmation'].includes(workflow.status) &&
        !(workflow.status === 'completed' && workflow.archive === 'pending')) ||
      !workflow.lease ||
      workflow.lease.workerId !== (session.workerId ?? entry.workerId) ||
      Date.parse(workflow.lease.expiresAt) <= Date.now()
    )
      throw new ServiceError('LEASE_LOST');
  };
  let renewing = false;
  const renewals: Promise<void>[] = [];
  const renew = async () => {
    try {
      for (;;) {
        await delay(intervalMs, undefined, { signal: timerSignal });
        await session.exclusive(async () => {
          // This runs inside the session mutation queue, after prior completions.
          const workflow = await session.refresh(timerSignal);
          await check(workflow);
          // Renewal grants no provider dispatch. Do not append a full workflow
          // receipt every 15 seconds; a lost reply cancels work without retry.
          const reply = await session.service.call(
            'heartbeat',
            { workflowId: workflow.id },
            {
              ...session.mutation(randomUUID()),
              workflowRevision: workflow.revision,
              lease: { workerId: workflow.lease!.workerId, generation: workflow.lease!.generation },
            },
            session.receipt,
            timerSignal
          );
          // A successful renewal response can itself report reservation loss.
          await check(reply.workflow);
          await check(await session.refresh(timerSignal));
        });
      }
    } catch (error) {
      if (!timerSignal.aborted && !(error instanceof LeaseFinished)) {
        failure = error;
        failed.abort(error);
      }
    } finally {
      renewing = false;
    }
  };
  const startRenewal = () => {
    if (renewing || timerSignal.aborted || failure) return;
    renewing = true;
    renewals.push(renew());
  };
  // Resume recovery and its nested research driver share one cancellation/renewal
  // scope. A different caller cannot join that scope with an unrelated signal.
  monitored.set(session, { signal: workSignal, restart: startRenewal });
  startRenewal();
  try {
    const result = await work(workSignal);
    if (failure) throw failure;
    return result;
  } catch (error) {
    // Preserve structured lane/recovery diagnostics whose cause is this exact
    // renewal failure; unrelated abort errors still yield the authority failure.
    if (failure && !(error instanceof Error && error.cause === failure)) throw failure;
    throw error;
  } finally {
    stop.abort();
    await Promise.all(renewals);
    monitored.delete(session);
  }
}
