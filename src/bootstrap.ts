// GO-BOOTSTRAP: one POST of exactly `{}` to the fixed local backend, then a strict classification of
// the reply. No UI here; the presenter turns each outcome into words and an exit status. Only a
// validated pong is success: every other reply or failure is reported as such, never retried.
import { BOOTSTRAP_REQUEST_BODY, BOOTSTRAP_ROUTE, bootstrapResponseSchema, errorEnvelopeSchema } from './contract.ts';
import { type HttpReply, type HttpTransport, TransportError } from './http.ts';

export type BootstrapOutcome =
  | { readonly kind: 'pong' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'disconnected' }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'network'; readonly code: string | null }
  | { readonly kind: 'redirect'; readonly status: number }
  | { readonly kind: 'mongo_unavailable'; readonly requestId: string | null }
  | { readonly kind: 'not_found'; readonly requestId: string | null }
  | { readonly kind: 'denied'; readonly status: number; readonly requestId: string | null }
  | {
      readonly kind: 'unexpected_status';
      readonly status: number;
      readonly code: string | null;
      readonly requestId: string | null;
    }
  | { readonly kind: 'protocol_mismatch'; readonly reason: MismatchReason };

export type MismatchReason =
  | 'not_http'
  | 'broken_body'
  | 'not_json'
  | 'invalid_json'
  | 'research_reply'
  | 'unexpected_shape';

// Request IDs are echoed to the terminal, so only a conservative character set is kept.
function safeRequestId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(value) ? value : null;
}

function decode(body: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return null;
  }
}

function json(reply: HttpReply): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const text = reply.mediaType === 'application/json' ? decode(reply.body) : null;
  if (text === null) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function classifyReply(reply: HttpReply): BootstrapOutcome {
  const parsed = json(reply);
  const envelope = parsed.ok ? errorEnvelopeSchema.safeParse(parsed.value) : null;
  const requestId =
    safeRequestId(envelope?.success ? envelope.data.requestId : undefined) ?? safeRequestId(reply.requestIdHeader);
  const code = envelope?.success ? envelope.data.error.code : null;
  if (reply.status >= 300 && reply.status < 400) return { kind: 'redirect', status: reply.status };
  if (reply.status === 503 && code === 'MONGO_UNAVAILABLE') return { kind: 'mongo_unavailable', requestId };
  if (reply.status === 404) return { kind: 'not_found', requestId };
  if (reply.status === 401 || reply.status === 403) return { kind: 'denied', status: reply.status, requestId };
  if (reply.status !== 200) return { kind: 'unexpected_status', status: reply.status, code, requestId };
  if (reply.mediaType !== 'application/json') return { kind: 'protocol_mismatch', reason: 'not_json' };
  if (!parsed.ok) return { kind: 'protocol_mismatch', reason: 'invalid_json' };
  if (bootstrapResponseSchema.safeParse(parsed.value).success) return { kind: 'pong' };
  const kind = (parsed.value as { readonly kind?: unknown } | null)?.kind;
  // A real target or scout task belongs to the later research workflow; this build never acts on it.
  if (kind === 'existing_target' || kind === 'scout_task')
    return { kind: 'protocol_mismatch', reason: 'research_reply' };
  return { kind: 'protocol_mismatch', reason: 'unexpected_shape' };
}

export function bootstrapUrl(origin: string): URL {
  return new URL(BOOTSTRAP_ROUTE.path, origin);
}

// Sends the one bootstrap request. The body is the frozen `{}`: no path, credentials, or versions.
export async function requestBootstrap(
  transport: HttpTransport,
  origin: string,
  signal: AbortSignal
): Promise<BootstrapOutcome> {
  try {
    const reply = await transport.postJson(bootstrapUrl(origin), JSON.stringify(BOOTSTRAP_REQUEST_BODY), signal);
    return signal.aborted ? { kind: 'aborted' } : classifyReply(reply);
  } catch (error) {
    if (signal.aborted) return { kind: 'aborted' };
    if (!(error instanceof TransportError)) throw error;
    if (error.failure === 'network') return { kind: 'network', code: error.code };
    if (error.failure === 'malformed') return { kind: 'protocol_mismatch', reason: 'not_http' };
    if (error.failure === 'broken_body') return { kind: 'protocol_mismatch', reason: 'broken_body' };
    return { kind: error.failure };
  }
}
