// #164: after this command's lease ended because the service stopped answering (a restart, a deploy, a stalled
// database), the command waits for the service to answer again and then takes the attempt back itself, the way
// `resume` would: what the providers returned meanwhile is delivered first, and nothing is redone.
import { setTimeout as delay } from 'node:timers/promises';
import { securityFailure, TransportError } from '../http.ts';
import { LaunchServiceError } from './service.ts';

const authCodes = ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'AUTH_REVOKED'] as const;
type AuthCode = (typeof authCodes)[number];
// What a read of the workflow can answer for good: waiting longer does not change it. #179: so is a request this
// client cannot form or the service will not take as sent, and a setup or capability the account lacks.
const settled = [
  'NOT_FOUND',
  'FORBIDDEN',
  'PROTOCOL_UNSUPPORTED',
  'DEV_MODE_UNAVAILABLE',
  'IN_MAINTENANCE',
  'BAD_REQUEST',
  'INVALID_REQUEST',
  'BODY_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'SETUP_REQUIRED',
  'CAPABILITY_UNAVAILABLE',
  'NONINTERACTIVE_CLOSED',
];
// The service's own answer that it is away for now (503): its storage, or, behind the website, an API that is
// restarting, being deployed or in maintenance; the website answers that way whenever the API does not.
const away = ['MONGO_UNAVAILABLE', 'STORAGE_UNAVAILABLE'];

export interface ReconnectOptions {
  /** How long to keep asking before the command stops and leaves the attempt for `resume`. */
  limitMs?: number;
  /** The first wait between two asks; it doubles up to `maxDelayMs`. */
  firstDelayMs?: number;
  maxDelayMs?: number;
  now?: () => number;
  /**
   * The failure that ended the drive, and how many times this command has reconnected (1 for the first). A 503 is the
   * service answering: its reads may already work while the failed write does not, so the first ask waits for the
   * service's retry time, and at least a back-off that grows with each reconnection. So does any failure after a drive
   * that took the attempt back and wrote nothing (`stalled`: reads answer, writes still fail without an answer).
   */
  after?: { error: unknown; round: number; stalled?: boolean };
}

export type Reconnected =
  | { kind: 'restored' }
  | { kind: 'authentication'; code: AuthCode }
  /** No answer within the limit. */
  | { kind: 'stopped' }
  /** An answer that waiting does not change: reported as the service gave it. */
  | { kind: 'refused'; error: LaunchServiceError | TransportError };

/**
 * A failure that waiting may end: the service did not answer at all (no reply, a dropped connection, a timeout), or
 * answered that it is away for now (503). A refused certificate or a protocol this client cannot agree is refused
 * again however long it waits, and any other reply is the service's answer: both are reported as they are.
 */
export const outage = (error: unknown) =>
  (error instanceof TransportError && !securityFailure(error)) ||
  (error instanceof LaunchServiceError && away.includes(error.code));

/**
 * Asks `probe` (a read of the workflow) until it answers, with back-off, for at most `limitMs`. Any failure but an
 * ended sign-in or a lasting refusal counts as the service still being away. The participant's interrupt ends the wait.
 */
export async function awaitService(
  probe: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
  options: ReconnectOptions = {}
): Promise<Reconnected> {
  const now = options.now ?? Date.now;
  const until = now() + (options.limitMs ?? 30 * 60_000);
  const max = options.maxDelayMs ?? 30_000;
  let wait = options.firstDelayMs ?? 2_000;
  if (options.after && (options.after.error instanceof LaunchServiceError || options.after.stalled)) {
    const { error, round } = options.after;
    const said = error instanceof LaunchServiceError ? (error.retryAfterSeconds ?? 0) * 1000 : 0;
    const first = Math.max(said, Math.min(wait * 2 ** Math.max(0, round - 1), max));
    const rest = until - now();
    if (rest <= 0) return { kind: 'stopped' };
    await delay(Math.min(first, rest), undefined, { signal });
  }
  for (;;) {
    signal.throwIfAborted();
    // Each ask is bounded by what is left of the limit: an answer after it does not count.
    const left = until - now();
    if (left <= 0) return { kind: 'stopped' };
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(left)]);
    try {
      await probe(bounded);
      if (until - now() < 0) return { kind: 'stopped' };
      return { kind: 'restored' };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof LaunchServiceError) {
        if ((authCodes as readonly string[]).includes(error.code))
          return { kind: 'authentication', code: error.code as AuthCode };
        if (settled.includes(error.code)) return { kind: 'refused', error };
      } else if (error instanceof TransportError && securityFailure(error)) return { kind: 'refused', error };
      else if (!(error instanceof TransportError) && !bounded.aborted) throw error;
      // The service said how long to wait (a request budget, or a restart behind the website): never ask sooner.
      if (error instanceof LaunchServiceError && error.retryAfterSeconds !== null)
        wait = Math.max(wait, error.retryAfterSeconds * 1000);
    }
    const rest = until - now();
    if (rest <= 0) return { kind: 'stopped' };
    await delay(Math.min(wait, rest), undefined, { signal });
    wait = Math.min(wait * 2, max);
  }
}
