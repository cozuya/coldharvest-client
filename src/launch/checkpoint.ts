// The solve's pre-attempt rating (#50: ratings ride on calls that already happen). The model states it in
// its first output, before any research tool call, and repeats it in its answer. The client observes where
// the checkpoint appeared in the stream; the service records the rating only when it was stated first and
// repeated exactly. A missing, late or contradictory checkpoint never invalidates the research: only that
// rating is omitted, with the reason.
import { isDeepStrictEqual } from 'node:util';
import { ratingCheckpointSchema } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';

export type RatingCheckpoint = z.infer<typeof ratingCheckpointSchema>;
export type PreAttemptReason = 'missing' | 'late' | 'contradictory';
/**
 * What the stream showed: the first checkpoint found, and whether it was stated first, that is in the
 * session's first assistant message and before any tool call had started.
 */
export interface PreAttemptSeen {
  rating: RatingCheckpoint['rating'];
  first: boolean;
}

/** Assistant text is scanned up to this many bytes and this many candidate objects per message. */
const scanBytes = 256 * 1024,
  scanCandidates = 64;

// CH-40's adapters streamed these two spellings as visible assistant text. The upload
// still uses the contract envelope and checks the rating against the final answer.
const visibleCheckpointSchema = z.union([
  ratingCheckpointSchema,
  z.strictObject({ pre_attempt: ratingCheckpointSchema.shape.rating }).transform(({ pre_attempt }) => ({
    kind: 'pre_attempt' as const,
    rating: pre_attempt,
  })),
  z
    .strictObject({ checkpoint: z.literal('pre_attempt'), rating: ratingCheckpointSchema.shape.rating })
    .transform(({ rating }) => ({ kind: 'pre_attempt' as const, rating })),
]);

/**
 * The first pre-attempt checkpoint in a piece of assistant text: the whole text, or a JSON object inside it
 * (models wrap it in prose or a code fence). Accepted spellings use the same strict rating schema. One
 * pass over the text tries each balanced object that names the checkpoint, up to a bound.
 */
export function findPreAttempt(text: string): RatingCheckpoint | null {
  if (Buffer.byteLength(text) > scanBytes || !text.includes('"pre_attempt"')) return null;
  const open: number[] = [];
  let quoted = false,
    candidates = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    // Quotes matter only inside an object: prose around it may hold any number of them.
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = open.length > 0;
    else if (char === '{') open.push(i);
    else if (char === '}' && open.length) {
      const candidate = text.slice(open.pop()!, i + 1);
      if (!candidate.includes('"pre_attempt"')) continue;
      if (++candidates > scanCandidates) return null;
      let value: unknown;
      try {
        value = JSON.parse(candidate);
      } catch {
        continue;
      }
      const parsed = visibleCheckpointSchema.safeParse(value);
      if (parsed.success) return parsed.data;
    }
  }
  return null;
}

type Rated = { preAttempt: RatingCheckpoint['rating'] | null; preAttemptUnavailable: PreAttemptReason | null };
/**
 * Brings a solve's answer and the observed checkpoint together. A rating is kept only when the checkpoint
 * was stated first and the answer repeats it exactly; then `checkpoint` is what
 * is uploaded for the service to compare. Otherwise the answer's rating is omitted with the reason. A reason
 * the model itself gave stands.
 */
export function reconcilePreAttempt<T extends Rated>(
  output: T,
  seen: PreAttemptSeen | null
): { output: T; reason: PreAttemptReason | null; checkpoint: RatingCheckpoint | null } {
  const omitted = (reason: PreAttemptReason) => ({
    output: { ...output, preAttempt: null, preAttemptUnavailable: reason },
    reason,
    checkpoint: null,
  });
  if (output.preAttempt === null) return omitted(output.preAttemptUnavailable ?? 'missing');
  if (!seen) return omitted('missing');
  if (!seen.first) return omitted('late');
  if (!isDeepStrictEqual(seen.rating, output.preAttempt)) return omitted('contradictory');
  return {
    output: { ...output, preAttemptUnavailable: null },
    reason: null,
    checkpoint: { kind: 'pre_attempt', rating: output.preAttempt },
  };
}
