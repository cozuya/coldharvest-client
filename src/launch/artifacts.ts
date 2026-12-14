import type { z } from 'zod';
import {
  jsonArtifactRefSchema,
  parseResearchArtifact,
  transportBytesDigest,
  transportLimits,
  type contentRefSchema,
} from '@coldharvest/contracts/go-v2';
import { LaunchServiceError, type LaunchService } from './service.ts';

export type ContentRef = z.infer<typeof contentRefSchema>;

type ContentService = Pick<LaunchService, 'getContent'>;

/** Fetch aligned content without opening or modifying a workflow journal. */
export async function* artifactPieces(service: ContentService, receipt: string, ref: ContentRef, signal: AbortSignal) {
  for (let offset = 0; offset < ref.byteLength; ) {
    const bytes = Math.min(transportLimits.chunkBytes, ref.byteLength - offset);
    const part = await service.getContent(
      { params: { artifactId: ref.id }, query: { offset: String(offset), bytes: String(bytes) } },
      receipt,
      signal
    );
    if (part.byteLength !== bytes) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
    yield part;
    offset += bytes;
  }
}

export async function readArtifactBytes(
  service: ContentService,
  receipt: string,
  ref: ContentRef,
  limit: number,
  signal: AbortSignal
): Promise<Buffer> {
  if (ref.byteLength > limit) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
  const content = Buffer.alloc(ref.byteLength);
  let offset = 0;
  for await (const part of artifactPieces(service, receipt, ref, signal)) {
    content.set(part, offset);
    offset += part.byteLength;
  }
  if ((await transportBytesDigest(content)) !== ref.sha256)
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
  return content;
}

export async function readArtifactJson<T>(
  service: ContentService,
  receipt: string,
  ref: ContentRef,
  schema: z.ZodType<T>,
  signal: AbortSignal
): Promise<T> {
  if (!jsonArtifactRefSchema.safeParse(ref).success)
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
  const content = await readArtifactBytes(service, receipt, ref, ref.byteLength, signal);
  try {
    return await parseResearchArtifact(ref, schema, content);
  } catch {
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
  }
}
