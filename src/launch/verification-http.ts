// Verification sends idempotent mutations and exact artifact chunks. Retry the HTTP request,
// keeping provider dispatches and the local Lean check outside the retry loop.
import { setTimeout as delay } from 'node:timers/promises';
import { transportLimits } from '@coldharvest/contracts/go-v2';
import { createNodeHttpClient, securityFailure, TransportError, type HttpClient, type HttpReply } from '../http.ts';

export function verificationHttpClient(
  client: HttpClient = createNodeHttpClient({ timeoutMs: 10_000, maxBodyBytes: transportLimits.chunkBytes }),
  windowMs = 120_000
): HttpClient {
  return {
    async request(url, message, signal) {
      const timeout = AbortSignal.timeout(windowMs);
      const bounded = AbortSignal.any([signal, timeout]);
      let last: HttpReply | TransportError | undefined;
      let backoff = 250;
      let sends = 0;
      // #156 H8a: a failure reports how many times this window sent the request again.
      const counted = (error: TransportError) =>
        new TransportError(
          error.failure,
          error.code,
          error.afterReply,
          error.resends + Math.max(0, sends - 1),
          sends > 1 ? 'request' : error.resent
        );
      while (!bounded.aborted) {
        try {
          sends++;
          const reply = await client.request(url, message, bounded);
          if (reply.status < 500 || reply.status >= 600) return reply;
          last = reply;
        } catch (error) {
          if (bounded.aborted) break;
          if (
            !(error instanceof TransportError) ||
            !['timeout', 'refused', 'disconnected', 'network', 'broken_body'].includes(error.failure) ||
            // c#160: a refused certificate is refused again; it is reported at once, not after the window.
            securityFailure(error)
          )
            throw error instanceof TransportError ? counted(error) : error;
          last = error;
        }
        await delay(backoff, undefined, { signal: bounded }).catch((error: unknown) => {
          if (!bounded.aborted) throw error;
        });
        backoff = Math.min(5_000, backoff * 2);
      }
      if (signal.aborted) throw counted(new TransportError('aborted'));
      if (!last) throw counted(new TransportError('timeout'));
      if (last instanceof TransportError) throw counted(last);
      return last;
    },
  };
}
