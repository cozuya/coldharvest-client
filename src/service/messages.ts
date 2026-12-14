// Encode and validate only the accepted server registry. No route/DTO copies and no raw remote
// errors in terminal diagnostics: backend and provider content can contain private inputs.
import type { z } from 'zod';
import { profileBinding } from './profiles.ts';
import {
  researchOperations,
  researchProtocolVersion,
  researchErrorSchema,
  researchErrorStatus,
  parseTransportJson,
  canonicalTransportJson,
  type ResearchOperation,
  type ResearchErrorCode,
} from '@coldharvest/contracts/go-v1';
import type { HttpReply } from '../http.ts';

export type JsonOperation = Exclude<ResearchOperation, 'getContent' | 'putChunk'>;
export type ServiceResponse<K extends JsonOperation> = z.output<(typeof researchOperations)[K]['response']>;
export type ServiceBody<K extends JsonOperation> = z.input<(typeof researchOperations)[K]['body']>;
export type ServiceParams<K extends JsonOperation> = z.input<(typeof researchOperations)[K]['params']>;
type ClientError = 'INVALID_REQUEST' | 'INVALID_RESPONSE' | 'MESSAGE_TOO_LARGE';
export class ServiceError extends Error {
  readonly code: ResearchErrorCode | ClientError;
  readonly requestId: string | null;
  readonly operation: JsonOperation | undefined;
  constructor(code: ServiceError['code'], requestId: string | null = null, operation?: JsonOperation) {
    super(`ColdHarvest service: ${code}.`);
    this.code = code;
    this.requestId = requestId;
    this.operation = operation;
  }
}
export interface EncodedMessage<K extends JsonOperation = JsonOperation> {
  readonly operation: K;
  readonly method: 'GET' | 'POST';
  readonly pathname: string;
  readonly body: string | null;
  readonly protocol: typeof researchProtocolVersion;
  readonly maxResponseBytes: number;
  readonly params: Readonly<Record<string, unknown>>;
  readonly query: Readonly<Record<string, string | undefined>>;
}

export function encodeMessage<K extends JsonOperation>(
  name: K,
  params: unknown,
  body: unknown,
  query: unknown = {}
): EncodedMessage<K> {
  const operation = researchOperations[name];
  try {
    const parsedParams = operation.params.parse(params) as Record<string, string>;
    const parsed = operation.body.parse(body);
    const encoded = parsed === undefined ? null : JSON.stringify(parsed);
    if (encoded !== null && Buffer.byteLength(encoded) > operation.maxRequestBytes)
      throw new ServiceError('MESSAGE_TOO_LARGE');
    let pathname = operation.path.replace(/:([a-zA-Z]+)/g, (_, key: string) => encodeURIComponent(parsedParams[key]!));
    let parsedQuery: Record<string, string | undefined> = {};
    if ('query' in operation) {
      parsedQuery = operation.query.parse(query);
      const search = new URLSearchParams(
        Object.entries(parsedQuery).filter((pair): pair is [string, string] => pair[1] !== undefined)
      );
      if (search.size) pathname += `?${search}`;
    } else if (query === null || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).length)
      throw new ServiceError('INVALID_REQUEST');
    return {
      operation: name,
      method: operation.method,
      pathname,
      body: encoded,
      protocol: researchProtocolVersion,
      maxResponseBytes: operation.maxResponseBytes,
      params: parsedParams,
      query: parsedQuery,
    };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('INVALID_REQUEST');
  }
}

export function decodeMessage<K extends JsonOperation>(
  message: EncodedMessage<K>,
  reply: HttpReply
): ServiceResponse<K> {
  const operation = researchOperations[message.operation];
  try {
    if (reply.body.byteLength > operation.maxResponseBytes) throw new ServiceError('MESSAGE_TOO_LARGE');
    if (reply.mediaType !== 'application/json') throw new ServiceError('INVALID_RESPONSE');
    if (reply.status !== operation.successStatus) {
      const error = parseTransportJson(researchErrorSchema, reply.body);
      if (researchErrorStatus[error.error.code] !== reply.status) throw new ServiceError('INVALID_RESPONSE');
      throw new ServiceError(error.error.code, error.requestId);
    }
    const parsed = parseTransportJson<unknown>(operation.response, reply.body) as ServiceResponse<K>;
    const value = parsed as unknown as Record<string, unknown>;
    const sent = message.body === null ? null : (JSON.parse(message.body) as Record<string, unknown>);
    if (sent?.idempotencyKey !== undefined && value.idempotencyKey !== sent.idempotencyKey)
      throw new ServiceError('INVALID_RESPONSE');
    const workflow = value.workflow as Record<string, unknown> | undefined;
    if (sent?.invocationId && workflow?.invocationId !== sent.invocationId) throw new ServiceError('INVALID_RESPONSE');
    const task = value.task as Record<string, unknown> | undefined;
    const artifact = value.artifact as Record<string, unknown> | undefined;
    // Evidence and snapshot receipts carry top-level IDs; artifact/task receipts carry objects.
    // Bind the IDs available in this operation. complete/failure only carry the operation key;
    // workflow consumers additionally reconcile those receipts against their durable invocation.
    for (const [key, actual] of [
      ['workflowId', workflow?.id ?? value.workflowId ?? artifact?.workflowId],
      ['taskId', task?.id ?? value.taskId ?? artifact?.taskId],
      ['artifactId', artifact?.id],
      ['snapshotId', value.snapshotId],
      ['executionId', value.executionId],
      ['dispatchId', value.dispatchId],
    ] as const) {
      const expected = message.params[key] ?? sent?.[key];
      if (expected !== undefined && actual !== undefined && actual !== expected)
        throw new ServiceError('INVALID_RESPONSE');
    }
    const dispatch = value.dispatch as Record<string, unknown> | undefined;
    if (sent?.clientExecutionId !== undefined && dispatch?.clientExecutionId !== sent.clientExecutionId)
      throw new ServiceError('INVALID_RESPONSE');
    if (message.operation === 'registerInput' || message.operation === 'dispatch') {
      const receipt = parsed as ServiceResponse<'registerInput'> | ServiceResponse<'dispatch'>;
      if (profileBinding(receipt.task).profileSha256 !== sent?.profileSha256)
        throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'registerInput') {
      const receipt = parsed as ServiceResponse<'registerInput'>;
      const input = sent as ServiceBody<'registerInput'>;
      if (
        canonicalTransportJson(receipt.input.artifact) !== canonicalTransportJson(input.artifact) ||
        canonicalTransportJson(receipt.input) !== canonicalTransportJson(receipt.task.acceptedInput)
      )
        throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'dispatch') {
      const receipt = parsed as ServiceResponse<'dispatch'>;
      if (
        receipt.dispatch.inputId !== sent?.inputId ||
        canonicalTransportJson(receipt.dispatch) !== canonicalTransportJson(receipt.task.execution)
      )
        throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'registerContinuationInput') {
      const receipt = parsed as ServiceResponse<'registerContinuationInput'>;
      const input = sent as ServiceBody<'registerContinuationInput'>;
      if (
        receipt.input.sequence !== input.sequence ||
        canonicalTransportJson(receipt.input.artifact) !== canonicalTransportJson(input.artifact)
      )
        throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'getExecutionInputs') {
      const page = parsed as ServiceResponse<'getExecutionInputs'>;
      if (
        page.from !== Number(message.query.from ?? '0') ||
        (message.query.through !== undefined && page.through !== Number(message.query.through))
      )
        throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'getEvidence') {
      const page = parsed as ServiceResponse<'getEvidence'>;
      if (
        page.after !== Number(message.query.after ?? '0') ||
        (message.query.through !== undefined && page.through !== Number(message.query.through))
      )
        throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'startCollection') {
      const receipt = parsed as ServiceResponse<'startCollection'>;
      if (receipt.workflow.cycles.allowed !== sent?.count) throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'registerArtifact') {
      const receipt = parsed as ServiceResponse<'registerArtifact'>;
      for (const key of ['sha256', 'byteLength', 'purpose'] as const)
        if (receipt.artifact[key] !== sent?.[key]) throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'finalizeArtifact') {
      const receipt = parsed as ServiceResponse<'finalizeArtifact'>;
      if (receipt.artifact.sha256 !== sent?.sha256 || receipt.artifact.state !== 'finalized')
        throw new ServiceError('INVALID_RESPONSE');
    }
    if (message.operation === 'finalizeSnapshot') {
      const receipt = parsed as ServiceResponse<'finalizeSnapshot'>;
      if (canonicalTransportJson(receipt.manifest) !== canonicalTransportJson(sent?.manifest))
        throw new ServiceError('INVALID_RESPONSE');
    }
    return parsed;
  } catch (error) {
    if (error instanceof ServiceError) throw new ServiceError(error.code, error.requestId, message.operation);
    // Includes a legacy pong, malformed UTF-8/JSON, and mismatched operation shapes.
    throw new ServiceError('INVALID_RESPONSE', null, message.operation);
  }
}
