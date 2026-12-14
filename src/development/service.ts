// Only the unpublished development entry may construct this adapter. There is no origin option.
import { researchHeaders, transportLimits } from '@coldharvest/contracts/go-v1';
import {
  encodeBinary,
  decodeBinary,
  type BinaryOperation,
  type BinaryRequest,
  type BinaryResponse,
} from '../service/binary.ts';
import type { BuildProfile } from '../profile.ts';
import { createNodeHttpClient, type HttpClient } from '../http.ts';
import {
  decodeMessage,
  encodeMessage,
  ServiceError,
  type JsonOperation,
  type ServiceBody,
  type ServiceParams,
  type ServiceResponse,
} from '../service/messages.ts';

export function requireDevelopment(profile: BuildProfile): void {
  if (profile.label !== 'LOCAL DEVELOPMENT' || profile.backendOrigin !== 'http://127.0.0.1:3030')
    throw new ServiceError('AUTH_REQUIRED');
}
export class DevelopmentService {
  private readonly client: HttpClient;
  constructor(profile: BuildProfile, client?: HttpClient) {
    requireDevelopment(profile);
    this.client = client ?? createNodeHttpClient({ timeoutMs: 10000, maxBodyBytes: transportLimits.chunkBytes });
  }
  async call<K extends JsonOperation>(
    operation: K,
    params: ServiceParams<K>,
    body: ServiceBody<K>,
    receipt: string | null,
    signal: AbortSignal,
    query: unknown = {}
  ): Promise<ServiceResponse<K>> {
    if (operation !== 'devLogin' && (receipt === null || !/^[A-Za-z0-9_-]{43,512}$/.test(receipt)))
      throw new ServiceError('AUTH_REQUIRED');
    const message = encodeMessage(operation, params, body, query);
    const reply = await this.client.request(
      new URL(message.pathname, 'http://127.0.0.1:3030'),
      {
        method: message.method,
        maxResponseBytes: message.maxResponseBytes,
        body: message.body === null ? null : Buffer.from(message.body),
        headers: {
          accept: 'application/json',
          ...(message.body === null ? {} : { 'content-type': 'application/json' }),
          [researchHeaders.protocol]: message.protocol,
          ...(receipt === null ? {} : { [researchHeaders.authorization]: `Bearer ${receipt}` }),
        },
      },
      signal
    );
    return decodeMessage(message, reply);
  }
  async binary<K extends BinaryOperation>(
    operation: K,
    request: BinaryRequest<K>,
    receipt: string,
    signal: AbortSignal
  ): Promise<BinaryResponse<K>> {
    if (!/^[A-Za-z0-9_-]{43,512}$/.test(receipt)) throw new ServiceError('AUTH_REQUIRED');
    const message = await encodeBinary(operation, request);
    const reply = await this.client.request(
      new URL(message.pathname, 'http://127.0.0.1:3030'),
      {
        ...message,
        headers: { ...message.headers, [researchHeaders.authorization]: `Bearer ${receipt}` },
      },
      signal
    );
    return decodeBinary(operation, request, reply);
  }
}
