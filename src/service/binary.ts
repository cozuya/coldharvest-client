import type { z } from 'zod';
import {
  researchOperations,
  researchHeaders,
  researchProtocolVersion,
  researchErrorSchema,
  researchErrorStatus,
  parseTransportJson,
  encodeUploadAuthorityHeader,
  transportBytesDigest,
} from '@coldharvest/contracts/go-v1';
import type { HttpReply } from '../http.ts';
import { ServiceError } from './messages.ts';

export type BinaryOperation = 'putChunk' | 'getContent';
type Registry = typeof researchOperations;
export type BinaryRequest<K extends BinaryOperation> = {
  params: z.input<Registry[K]['params']>;
} & (K extends 'putChunk'
  ? { body: Uint8Array; headers: z.input<Registry['putChunk']['headers']> }
  : { query: z.input<Registry['getContent']['query']> });
export type BinaryResponse<K extends BinaryOperation> = z.output<Registry[K]['response']>;
export async function encodeBinary<K extends BinaryOperation>(name: K, request: BinaryRequest<K>) {
  try {
    const operation = researchOperations[name];
    const params = operation.params.parse(request.params) as Record<string, string>;
    let pathname = operation.path.replace(/:([a-zA-Z]+)/g, (_, key: string) => encodeURIComponent(params[key]!));
    const headers: Record<string, string> = { [researchHeaders.protocol]: researchProtocolVersion };
    let body: Uint8Array | null = null;
    if (name === 'putChunk') {
      const sent = request as BinaryRequest<'putChunk'>;
      const selected = researchOperations.putChunk.headers.parse(sent.headers);
      body = researchOperations.putChunk.body.parse(sent.body);
      if ((await transportBytesDigest(body)) !== selected.sha256) throw new Error();
      headers[researchHeaders.chunkSha256] = selected.sha256;
      headers[researchHeaders.uploadAuthority] = encodeUploadAuthorityHeader(selected.authority);
      headers['content-type'] = 'application/octet-stream';
      headers.accept = 'application/json';
    } else {
      const query = researchOperations.getContent.query.parse((request as BinaryRequest<'getContent'>).query);
      pathname += `?${new URLSearchParams(query)}`;
      headers.accept = 'application/octet-stream';
    }
    return { method: operation.method, pathname, headers, body, maxResponseBytes: operation.maxResponseBytes };
  } catch {
    throw new ServiceError('INVALID_REQUEST');
  }
}
export function decodeBinary<K extends BinaryOperation>(
  name: K,
  request: BinaryRequest<K>,
  reply: HttpReply
): BinaryResponse<K> {
  const operation = researchOperations[name];
  if (reply.body.byteLength > operation.maxResponseBytes) throw new ServiceError('MESSAGE_TOO_LARGE');
  try {
    if (reply.status !== operation.successStatus) {
      if (reply.mediaType !== 'application/json') throw new Error();
      const error = parseTransportJson(researchErrorSchema, reply.body);
      if (researchErrorStatus[error.error.code] !== reply.status) throw new Error();
      throw new ServiceError(error.error.code, error.requestId);
    }
    if (name === 'getContent') {
      if (
        reply.mediaType !== 'application/octet-stream' ||
        reply.body.byteLength > Number((request as BinaryRequest<'getContent'>).query.length)
      )
        throw new Error();
      return researchOperations.getContent.response.parse(reply.body) as BinaryResponse<K>;
    }
    if (reply.mediaType !== 'application/json') throw new Error();
    const result = parseTransportJson(researchOperations.putChunk.response, reply.body);
    const sent = request as BinaryRequest<'putChunk'>;
    if (
      result.artifact.id !== sent.params.artifactId ||
      result.artifact.nextOffset < Number(sent.params.offset) + sent.body.byteLength
    )
      throw new Error();
    return result as BinaryResponse<K>;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('INVALID_RESPONSE');
  }
}
