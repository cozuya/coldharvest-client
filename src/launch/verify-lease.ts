import { randomUUID } from 'node:crypto';
import { verifyHeartbeatSeconds, verifyLeaseSeconds } from '@coldharvest/contracts/go-v2';
import { launchMutation, type LaunchService, LaunchServiceError } from './service.ts';

/**
 * HW-C2 (go-v2.40): a verifier of another participant's result holds the result's one lease while its check runs.
 * Draft writes renew it, but the Lean phases can run for hours without one, so the client also renews it every
 * `verifyHeartbeatSeconds`. A heartbeat that is LEASE_LOST means another verifier (or the solver) has taken the result
 * over: this draft can never be finished, so the check is stopped. Any other failure is retried at the next beat; the
 * lease outlasts two missed beats, and past its last confirmed expiry the check stops.
 */
export class VerificationLease {
  private timer: NodeJS.Timeout | null = null;
  /** The draft whose lease this command took, once `startVerificationCheck` (or a saved run) names it. */
  checkId: string | null = null;
  private readonly controller = new AbortController();
  private readonly service: Pick<LaunchService, 'call'>;
  private readonly receipt: string;
  private readonly intervalMs: number;
  lost = false;

  constructor(
    service: Pick<LaunchService, 'call'>,
    receipt: string,
    outer: AbortSignal,
    intervalMs = verifyHeartbeatSeconds * 1000
  ) {
    this.service = service;
    this.receipt = receipt;
    this.intervalMs = intervalMs;
    if (outer.aborted) this.controller.abort(outer.reason);
    else outer.addEventListener('abort', () => this.controller.abort(outer.reason), { once: true });
  }

  /** The signal the check runs under: aborted by the command's own signal, or when the lease is lost. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Fires when the last confirmed lease would lapse, whatever a pending heartbeat is still waiting for. */
  private expiry: NodeJS.Timeout | null = null;
  /** The service could not confirm the lease before it would have lapsed: this check stopped, its saved run kept. */
  unconfirmed = false;
  /** The saved draft no longer exists (it expired idle, or was released): its work can never be recorded. */
  expired = false;

  /**
   * Starts renewing the lease of this check's draft, replacing an earlier draft's.
   * - `fresh`: a draft `startVerificationCheck` has just created holds a new lease, confirmed for `verifyLeaseSeconds`.
   * - `saved`: a saved draft (or a replayed start, which retakes nothing) is confirmed only by its first heartbeat,
   *   which the caller awaits before any further spend; a missing draft is `expired`.
   * - `delivery`: a draft whose finish may already be recorded. Only LEASE_LOST stops it; the finish itself is fenced.
   * Past the last confirmed expiry the check stops (`unconfirmed`), even while a heartbeat is still pending.
   */
  hold(checkId: string, mode: 'fresh' | 'saved' | 'delivery'): Promise<void> {
    this.stop();
    this.checkId = checkId;
    let confirmed = mode !== 'saved';
    const abort = (reason: Error) => {
      this.stop();
      this.controller.abort(reason);
    };
    const confirmUntil = (until: number) => {
      if (mode === 'delivery') return;
      if (this.expiry) clearTimeout(this.expiry);
      this.expiry = setTimeout(
        () => {
          if (this.checkId !== checkId || this.controller.signal.aborted) return;
          this.unconfirmed = true;
          abort(new VerificationLeaseUnconfirmed());
        },
        Math.max(0, until - Date.now())
      );
      this.expiry.unref();
    };
    if (mode === 'fresh') confirmUntil(Date.now() + verifyLeaseSeconds * 1000);
    const beat = async () => {
      if (this.controller.signal.aborted || this.checkId !== checkId) return;
      const sent = Date.now();
      try {
        await this.service.call(
          'heartbeatVerificationCheck',
          { checkId },
          launchMutation(randomUUID()),
          this.receipt,
          this.controller.signal
        );
        if (this.checkId !== checkId) return;
        confirmed = true;
        confirmUntil(sent + verifyLeaseSeconds * 1000);
      } catch (error) {
        if (this.checkId !== checkId || this.controller.signal.aborted) return;
        const code = error instanceof LaunchServiceError ? error.code : null;
        if (code === 'LEASE_LOST') {
          this.lost = true;
          abort(new VerificationLeaseLost());
        } else if (!confirmed) {
          // A saved draft is never resumed unconfirmed.
          if (code === 'NOT_FOUND') this.expired = true;
          else this.unconfirmed = true;
          abort(code === 'NOT_FOUND' ? new VerificationDraftExpired() : new VerificationLeaseUnconfirmed());
        } else if (code === 'NOT_FOUND') {
          // Finished (or replaced by its renewal) since the last beat: the finish or its successor decides.
          this.stop();
        }
        // Anything else is retried at the next beat while the confirmed lease lasts.
      }
    };
    this.timer = setInterval(() => void beat(), this.intervalMs);
    this.timer.unref();
    return beat();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.expiry) clearTimeout(this.expiry);
    this.timer = null;
    this.expiry = null;
  }

  /**
   * Gives the lease back so another verifier can start at once; the draft cannot be continued after this. Best
   * effort, under its own short deadline: an unreleased lease lapses by itself after `verifyLeaseSeconds`.
   */
  async release(): Promise<void> {
    this.stop();
    if (!this.checkId || this.lost || this.unconfirmed || this.expired) return;
    await this.service
      .call(
        'releaseVerificationCheck',
        { checkId: this.checkId },
        launchMutation(randomUUID()),
        this.receipt,
        AbortSignal.timeout(10_000)
      )
      .catch(() => undefined);
  }
}

export class VerificationLeaseUnconfirmed extends Error {
  constructor() {
    super('The service could not confirm this check’s hold on the result, so the check stopped.');
    this.name = 'AbortError';
  }
}

export class VerificationDraftExpired extends Error {
  constructor() {
    super('The saved check of this result expired before it could continue, so its work was not recorded.');
    this.name = 'AbortError';
  }
}

export class VerificationLeaseLost extends Error {
  constructor() {
    super('Another verifier now holds this result, so this check stopped.');
    this.name = 'AbortError';
  }
}
