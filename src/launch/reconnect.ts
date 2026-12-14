// #164: after this command's lease ended because the service stopped answering (a restart, a deploy, a stalled
// database), the command waits for the service to answer again and then takes the attempt back itself, the way
// `resume` would: what the providers returned meanwhile is delivered first, and nothing is redone.
import { setTimeout as delay } from 'node:timers/promises';
import { TransportError } from '../http.ts';
import { LaunchServiceError } from './service.ts';

const authCodes = ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'AUTH_REVOKED'] as const;
type AuthCode = (typeof authCodes)[number];
// What a read of the workflow can answer for good: waiting longer does not change it.
const settled = ['NOT_FOUND', 'FORBIDDEN', 'PROTOCOL_UNSUPPORTED', 'DEV_MODE_UNAVAILABLE'];

export interface ReconnectOptions {
  /** How long to keep asking before the command stops and leaves the attempt for `resume`. */
  limitMs?: number;
  /** The first wait between two asks; it doubles up to `maxDelayMs`. */
  firstDelayMs?: number;
  maxDelayMs?: number;
  now?: () => number;
}

export type Reconnected =
  | { kind: 'restored' }
  | { kind: 'authentication'; code: AuthCode }
  /** No answer within the limit. */
  | { kind: 'stopped' }
  /** An answer that waiting does not change: reported as the service gave it. */
  | { kind: 'refused'; error: LaunchServiceError };

/**
 * A failure that says the service did not answer at all (no reply, a dropped connection, a timeout): waiting may end
 * it. Any reply, however it refused, is the service's answer and is reported as it is.
 */
export const outage = (error: unknown) => error instanceof TransportError;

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
      } else if (!(error instanceof TransportError) && !bounded.aborted) throw error;
    }
    const rest = until - now();
    if (rest <= 0) return { kind: 'stopped' };
    await delay(Math.min(wait, rest), undefined, { signal });
    wait = Math.min(wait * 2, max);
  }
}
