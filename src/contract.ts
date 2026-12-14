// TEMPORARY bootstrap contract for the first `go` handshake (issue #2 §4–5).
// The backend's authoritative Zod contracts (cozuya/coldharvest #5, packages/contracts) did not
// exist when this was written. Replace this file with the backend's schema once it is published;
// do not grow it into a second API specification. `kind: "pong"` is a bootstrap sentinel, not a
// target, scout task, or research result.
import { z } from 'zod';

export const BOOTSTRAP_ROUTE = { method: 'POST', path: '/v1/target-requests' } as const;

// The backend uses a strict empty-object schema; the client must never add fields to this body.
export const bootstrapRequestSchema = z.strictObject({});
export const BOOTSTRAP_REQUEST_BODY: z.infer<typeof bootstrapRequestSchema> = Object.freeze({});

// Only the exact sentinel succeeds. A later `existing_target`/`scout_task` reply, extra fields,
// or any other shape is a protocol mismatch for this limited build.
export const bootstrapResponseSchema = z.strictObject({ kind: z.literal('pong') });
export type BootstrapResponse = z.infer<typeof bootstrapResponseSchema>;

// Backend error envelope, e.g. {"error":{"code":"MONGO_UNAVAILABLE","message":"…"},"requestId":"…"}.
// Its strings are untrusted terminal text: sanitize and bound them before display.
export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    message: z.string().max(2000),
  }),
  requestId: z.string().min(1).max(200).optional(),
});
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;
