// The go-v2 (launch) service codec and its only HTTP caller. Routes, DTOs, limits and error codes come from
// the server-owned registry; nothing here copies a route or a schema. Remote error text never reaches diagnostics
// or logs: callers act on a code and a request ID. C2: a refusal's own sentence (the fixed participant-facing words
// the service writes for a budget, the Terms or maintenance) is shown to the participant only via `serviceWords`.
import { newerRelease, releasePattern } from './release-number.ts';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { type MaintenanceWindow, parseMaintenanceHeader } from '@coldharvest/contracts/go-v2';
import { sanitizeTerminalText } from '../text.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import {
  canonicalTransportJson,
  encodeUploadAuthorityHeader,
  parseTransportJson,
  researchErrorSchema,
  researchErrorStatus,
  researchHeaders,
  researchOperations,
  researchContractRevision,
  supportsCheckClient,
  researchProtocolVersion,
  storedContractRevisionSchema,
  transportBytesDigest,
  transportLimits,
  type ResearchErrorCode,
  type ResearchOperation,
} from '@coldharvest/contracts/go-v2';
import { createNodeHttpClient, TransportError, type HttpClient, type HttpReply } from '../http.ts';
import { BUILD_PROFILE, validProfile, type BuildProfile } from '../profile.ts';
import { MAX_HOLD_MS, type ServiceHolds } from './service-holds.ts';

type Registry = typeof researchOperations;
export type BinaryOperation = 'putChunk' | 'putVerificationChunk' | 'getContent';
export type LaunchOperation = Exclude<ResearchOperation, BinaryOperation>;
export type LaunchResponse<K extends LaunchOperation> = z.output<Registry[K]['response']>;
export type LaunchBody<K extends LaunchOperation> = z.input<Registry[K]['body']>;
export type LaunchParams<K extends LaunchOperation> = z.input<Registry[K]['params']>;
type ClientError = 'INVALID_REQUEST' | 'INVALID_RESPONSE' | 'MESSAGE_TOO_LARGE';
/** Waits, in milliseconds, before each resend of a chunk whose connection failed before any reply (#156 H7). */
const chunkResends = [250, 1_000, 4_000] as const;
const deflate = promisify(gzip);
/**
 * go-v2.73 (#179, CH-226489): a chunk as it is sent. A gateway in front of the service may refuse a body whose text
 * looks like an attack, as a solve's own command log can, and the run could then neither finish nor resume. So every
 * chunk travels compressed, short text that grows included; only one whose compressed body would pass what a request
 * may carry (4 MiB of bytes that do not compress) goes as it is. Its digest stays that of the chunk itself.
 */
async function chunkOnTheWire(body: Uint8Array): Promise<{ body: Uint8Array; headers: Record<string, string> }> {
  const packed = await deflate(body);
  return packed.byteLength <= transportLimits.chunkBytes
    ? { body: packed, headers: { [researchHeaders.encoding]: 'gzip' } }
    : { body, headers: {} };
}
export class LaunchServiceError extends Error {
  readonly code: ResearchErrorCode | ClientError;
  readonly requestId: string | null;
  readonly operation: ResearchOperation | undefined;
  readonly policyRoute: string | undefined;
  /** The server's current workflow, task or settings revision on a conflict that names one. */
  readonly currentRevision: number | null;
  /** #150: how long the service asked this client to wait before trying again, when it refused a request budget. */
  readonly retryAfterSeconds: number | null;
  /**
   * C2: the service's own words for a refusal it sent (the error envelope's message), shown to the participant in
   * place of a code. Null for a failure this client found itself. Untrusted text: sanitize before showing it.
   */
  readonly serverMessage: string | null;
  /** go-v2.54 (#164): the window behind MAINTENANCE_SCHEDULED or IN_MAINTENANCE, when the service sent it. */
  readonly maintenance: MaintenanceWindow | null;
  /**
   * 0.1.26: the HTTP status of an error reply that was not the service's JSON (a web page from something in front of
   * it, such as the site's firewall or gateway). Null otherwise. The code stays INVALID_RESPONSE.
   */
  readonly edgeStatus: number | null;
  constructor(
    code: LaunchServiceError['code'],
    requestId: string | null = null,
    operation?: ResearchOperation,
    currentRevision: number | null = null,
    policyRoute?: string,
    retryAfterSeconds: number | null = null,
    serverMessage: string | null = null,
    maintenance: MaintenanceWindow | null = null,
    edgeStatus: number | null = null
  ) {
    super(`ColdHarvest service: ${code}.`);
    this.edgeStatus = edgeStatus;
    this.maintenance = maintenance;
    this.retryAfterSeconds = retryAfterSeconds;
    this.serverMessage = serverMessage;
    this.policyRoute = policyRoute;
    this.code = code;
    this.requestId = requestId;
    this.operation = operation;
    this.currentRevision = currentRevision;
  }
}
export interface EncodedLaunchMessage<K extends LaunchOperation = LaunchOperation> {
  readonly operation: K;
  readonly method: 'GET' | 'POST';
  readonly pathname: string;
  readonly body: string | null;
  readonly maxResponseBytes: number;
  readonly params: Readonly<Record<string, string>>;
}
const fill = (path: string, params: Record<string, string>) =>
  path.replace(/:([a-zA-Z]+)/g, (_, key: string) => encodeURIComponent(params[key]!));

export function encodeLaunchMessage<K extends LaunchOperation>(
  name: K,
  params: unknown,
  body: unknown,
  query: unknown = {}
): EncodedLaunchMessage<K> {
  return encodeLaunchBody(name, params, query, () => researchOperations[name].body.parse(body));
}

function encodeLaunchBody<K extends LaunchOperation>(
  name: K,
  params: unknown,
  query: unknown,
  parse: () => unknown
): EncodedLaunchMessage<K> {
  const operation = researchOperations[name];
  try {
    const parsedParams = operation.params.parse(params) as Record<string, string>;
    const parsed = parse();
    const encoded = parsed === undefined ? null : JSON.stringify(parsed);
    if (encoded !== null && Buffer.byteLength(encoded) > operation.maxRequestBytes)
      throw new LaunchServiceError('MESSAGE_TOO_LARGE');
    let pathname = fill(operation.path, parsedParams);
    if ('query' in operation) {
      const search = new URLSearchParams(
        Object.entries(operation.query.parse(query) as Record<string, string | number | undefined>)
          .filter((pair): pair is [string, string | number] => pair[1] !== undefined)
          .map(([key, value]) => [key, String(value)])
      );
      if (search.size) pathname += `?${search}`;
    } else if (query === null || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).length)
      throw new LaunchServiceError('INVALID_REQUEST');
    return {
      operation: name,
      method: operation.method,
      pathname,
      body: encoded,
      maxResponseBytes: operation.maxResponseBytes,
      params: parsedParams,
    };
  } catch (error) {
    if (error instanceof LaunchServiceError) throw error;
    throw new LaunchServiceError('INVALID_REQUEST');
  }
}
/**
 * C2: the service's own words for its refusal, safe for the terminal, or null when it sent none worth showing. The
 * service writes fixed participant-facing sentences (a budget, the Terms, maintenance); its generic
 * "… request failed (CODE)." says less than this client's own words for the code, so it is not shown.
 */
export const serviceWords = (error: LaunchServiceError): string | null => {
  const said = error.serverMessage === null ? '' : sanitizeTerminalText(error.serverMessage, { maxLength: 500 }).trim();
  if (!said || /^(?:Local )?research request failed \([A-Z_]+\)\.?$/iu.test(said)) return null;
  return /[.!?…]$/u.test(said) ? said : `${said}.`;
};
/** The operations that send an artifact's bytes or register them: an edge's refusal of one is of an upload. */
const uploadOperations: readonly ResearchOperation[] = [
  'registerArtifact',
  'registerArtifactBatch',
  'putChunk',
  'finalizeArtifact',
  'registerVerificationArtifact',
  'putVerificationChunk',
  'finalizeVerificationArtifact',
];
/**
 * 0.1.26: what answered in place of the service, for an error reply that was not its JSON (the status, which is all
 * that is known of it); null for any other error. A refusal (below 500) came before the service; a gateway's 5xx may
 * come after the request reached it, so it isn't known whether it did.
 */
export function edgeWords(error: LaunchServiceError): string | null {
  if (error.code !== 'INVALID_RESPONSE' || error.edgeStatus === null) return null;
  const what = error.operation && uploadOperations.includes(error.operation) ? 'upload' : 'request';
  return error.edgeStatus < 500
    ? `The site answered HTTP ${error.edgeStatus} before ColdHarvest did (a web page, not the service's reply), so this ${what} never reached it.`
    : `The site answered HTTP ${error.edgeStatus} in place of ColdHarvest's reply (a web page), so it isn't known whether this ${what} reached it.`;
}
/** A failed reply, as the registry's error envelope. Anything else is an invalid response. */
function serviceFailure(reply: HttpReply): LaunchServiceError {
  // go-v2.73 (#179): the service refuses only in its own envelope, so an error page is something in front of it (a
  // gateway's firewall, a company proxy). 0.1.26: its status is kept, and said (`edgeWords`); "INVALID_RESPONSE" alone
  // reads as a fault of the service.
  if (reply.mediaType !== 'application/json')
    return new LaunchServiceError(
      'INVALID_RESPONSE',
      null,
      undefined,
      null,
      undefined,
      null,
      null,
      null,
      reply.status >= 400 && reply.status <= 599 ? reply.status : null
    );
  const failure = parseTransportJson(researchErrorSchema, reply.body);
  if (researchErrorStatus[failure.error.code] !== reply.status) return new LaunchServiceError('INVALID_RESPONSE');
  const missing =
    failure.error.code === 'POLICY_UNAVAILABLE'
      ? /^The active policy does not offer (openai|anthropic) \/ (api_key|subscription)\.$/u.exec(failure.error.message)
      : null;
  const route =
    missing &&
    (missing[1] === 'anthropic' ? 'Anthropic' : 'OpenAI') +
      ' ' +
      (missing[2] === 'api_key' ? 'API key' : 'subscription');
  // A FORBIDDEN with a retry hint is a request budget (sent when the server cannot know this client's revision), not
  // a refusal of the request: it is read as RATE_LIMITED, so nothing settles or abandons work on it.
  const throttled = failure.error.code === 'FORBIDDEN' && failure.error.retryAfterSeconds != null;
  return new LaunchServiceError(
    throttled ? 'RATE_LIMITED' : failure.error.code,
    failure.requestId,
    undefined,
    failure.error.currentRevision,
    route ? route + ' is not offered by the active policy.' : undefined,
    failure.error.retryAfterSeconds,
    failure.error.message,
    failure.error.maintenance ?? null
  );
}
/** The same failure, named for the operation that met it. */
const forOperation = (error: LaunchServiceError, operation: ResearchOperation) =>
  new LaunchServiceError(
    error.code,
    error.requestId,
    operation,
    error.currentRevision,
    error.policyRoute,
    error.retryAfterSeconds,
    error.serverMessage,
    error.maintenance,
    error.edgeStatus
  );
/**
 * #150: a throttled request waits as long as the service asks, at most this long, and tries again at most this
 * many times; a longer wait, or a refusal after the last try, reaches the caller. Never a tight loop.
 */
/** go-v2.53 (#162): reads a command can do without; they are never retried or announced (`send`). */
// go-v2.62: `logout` ends its session once, best effort: a refused budget is an answer, not a wait.
const advisoryOperations: ReadonlySet<string> = new Set(['readStageEstimates', 'sessionRevoke']);
export const throttleLimits = Object.freeze({ waitSeconds: 60, retries: 3 });
/**
 * The seconds a refused request budget asks to wait, or null for any other reply: RATE_LIMITED (go-v2.25), or the
 * FORBIDDEN with a retry hint a server sends when it cannot know this client's revision.
 */
/** The minor revision of a go-v2 contract name, or null for anything else. */
const contractMinor = (revision: string) => {
  const match = /^go-v2\.(\d{1,4})$/.exec(revision);
  return match ? Number(match[1]) : null;
};
/**
 * E2 (go-v2.30): whether the X-ColdHarvest-Contract header a reply carried names a revision newer than this
 * client's. Since go-v2.37 (V1) the header is the client revision the service recommends (`recommendedClientContract`),
 * raised only for a change a participant would update for, not the service's own revision. A header that is absent,
 * malformed, the same or older says nothing.
 */
export function newerContract(header: string | null): boolean {
  const theirs = header === null ? null : contractMinor(header.trim());
  const ours = contractMinor(researchContractRevision);
  return theirs !== null && ours !== null && theirs > ours;
}
/**
 * 0.1.34: the newer client a reply names, or null. A release number (`x-coldharvest-release`) decides alone; only a
 * reply without one is judged by its contract revision.
 */
function newerClient(reply: HttpReply, version: string | undefined): { release: string | null } | null {
  const release = reply.releaseHeader?.trim();
  // A build from a checkout (`0.0.0-dev.0`) has no release number to compare.
  if (version !== undefined && !version.startsWith('0.0.0') && release && releasePattern.test(release))
    return newerRelease(release, version) ? { release } : null;
  return newerContract(reply.contractHeader ?? null) ? { release: null } : null;
}
function throttledFor(reply: HttpReply): number | null {
  if (reply.status !== researchErrorStatus.RATE_LIMITED && reply.status !== researchErrorStatus.FORBIDDEN) return null;
  if (reply.mediaType !== 'application/json') return null;
  try {
    const { error } = parseTransportJson(researchErrorSchema, reply.body);
    if (researchErrorStatus[error.code] !== reply.status || error.retryAfterSeconds === null) return null;
    return error.code === 'RATE_LIMITED' || error.code === 'FORBIDDEN' ? Math.max(1, error.retryAfterSeconds) : null;
  } catch {
    return null;
  }
}
/** A policy refusal and a scheduled shutdown also use 503. Keep their own recovery paths. */
function temporaryStartFailure(reply: HttpReply) {
  if (reply.status === 429) return true;
  if (reply.status !== 503) return false;
  try {
    const { code } = serviceFailure(reply);
    return code === 'MONGO_UNAVAILABLE' || code === 'STORAGE_UNAVAILABLE' || code === 'INVALID_RESPONSE';
  } catch {
    return true;
  }
}
export interface LaunchServiceOptions {
  readonly retryingStart?: (seconds: number) => void | Promise<void>;
  /** Told once per service, the first time it waits on a refused request budget, how many seconds it waits. */
  readonly throttled?: (seconds: number) => void | Promise<void>;
  /**
   * go-v2.54 (#164): told once per service, the first time a reply names a scheduled maintenance window (its
   * `X-ColdHarvest-Maintenance` header), so work already under way hears of it.
   */
  readonly maintenance?: (window: MaintenanceWindow) => boolean | Promise<boolean>;
  /** This client's own version number, for the comparison `outdated` rests on. */
  readonly version?: string;
  /**
   * E2 (go-v2.30): told once per service, the first time a reply names a newer client than this one: that release's
   * version number (go-v2.83), or null from an older service, whose reply names only a newer contract revision.
   */
  readonly outdated?: (release: string | null) => void | Promise<void>;
  /** Waits that many milliseconds unless the signal aborts first (tests replace the clock). */
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /**
   * C6: refused sign-in budgets kept across commands. A refusal whose wait outlasts this command's own retries is
   * recorded; a later request for the same budget inside the window is refused here without being sent.
   */
  readonly holds?: ServiceHolds;
  /** Epoch milliseconds (tests replace the clock). */
  readonly now?: () => number;
}
/**
 * C6: the operations whose refusals are kept across commands: the service's sign-in budgets, which it keys by client
 * address alone and whose windows run to an hour (new guests; account authorization, also when it carries a guest
 * receipt). Research budgets ask for waits this command takes itself, so they are not kept.
 */
const heldOperations: ReadonlySet<LaunchOperation> = new Set(['guestLogin', 'accountAuthorization']);
const same = (left: unknown, right: unknown) => canonicalTransportJson(left) === canonicalTransportJson(right);

/**
 * Validates the reply against the registry, then binds it to the request: the echoed idempotency key and
 * invocation, every identifier the request named, and the content the request registered. A reply that
 * parses but answers a different request is an invalid response, never a success.
 */
export function decodeLaunchMessage<K extends LaunchOperation>(
  message: EncodedLaunchMessage<K>,
  reply: HttpReply
): LaunchResponse<K> {
  const operation = researchOperations[message.operation];
  try {
    if (reply.body.byteLength > operation.maxResponseBytes) throw new LaunchServiceError('MESSAGE_TOO_LARGE');
    if (reply.status !== operation.successStatus) throw serviceFailure(reply);
    if (reply.mediaType !== 'application/json') throw new LaunchServiceError('INVALID_RESPONSE');
    const parsed = parseTransportJson<unknown>(operation.response, reply.body) as LaunchResponse<K>;
    const value = parsed as unknown as Record<string, any>;
    const sent = message.body === null ? null : (JSON.parse(message.body) as Record<string, any>);
    const invalid = () => new LaunchServiceError('INVALID_RESPONSE');
    // Artifact receipts carry no key; every other mutation echoes the one it answered.
    if (sent?.idempotencyKey !== undefined && 'idempotencyKey' in value && value.idempotencyKey !== sent.idempotencyKey)
      throw invalid();
    if (message.operation === 'guestClaim' && value.guestParticipantId !== sent?.guestParticipantId) throw invalid();
    // #110: a telemetry acknowledgment names the execution it was sent for.
    if (message.operation === 'recordTelemetry' && value.executionId !== message.params.executionId) throw invalid();
    if (message.operation === 'accountLogin' && value.login && value.login.idempotencyKey !== sent?.idempotencyKey)
      throw invalid();
    if (sent?.invocationId !== undefined && value.workflow?.invocationId !== sent.invocationId) throw invalid();
    for (const [key, actual] of [
      ['workflowId', value.workflow?.id ?? value.task?.workflowId],
      ['taskId', value.task?.id],
      ['artifactId', value.artifact?.id],
      ['snapshotId', value.snapshotId],
    ] as const) {
      const expected = message.params[key];
      // `latestWorkflow` and a wait may legitimately answer with no workflow; an answer that names one must match.
      if (expected !== undefined && actual !== undefined && actual !== null && actual !== expected) throw invalid();
    }
    if (message.operation === 'registerInput') {
      const receipt = parsed as LaunchResponse<'registerInput'>;
      if (receipt.task.input?.id !== receipt.inputId || !same(receipt.task.input.artifact, sent?.artifact))
        throw invalid();
    }
    if (message.operation === 'dispatch') {
      const receipt = parsed as LaunchResponse<'dispatch'>;
      if (
        receipt.execution.inputId !== sent?.inputId ||
        receipt.execution.clientExecutionId !== sent?.clientExecutionId ||
        !same(receipt.execution, receipt.task.execution)
      )
        throw invalid();
    }
    if (message.operation === 'registerArtifact' || message.operation === 'finalizeArtifact') {
      const receipt = parsed as LaunchResponse<'registerArtifact'>;
      if (receipt.artifact.sha256 !== sent?.sha256 || receipt.artifact.byteLength !== sent?.byteLength) throw invalid();
      if (message.operation === 'finalizeArtifact' && receipt.artifact.availability !== 'centrally_available')
        throw invalid();
    }
    if (message.operation === 'registerArtifactBatch') {
      const receipt = parsed as LaunchResponse<'registerArtifactBatch'>;
      const entries = sent?.entries as { entryId: string; sha256: string; byteLength: number }[];
      if (
        receipt.entries.length !== entries.length ||
        receipt.entries.some(
          (item, index) =>
            item.entryId !== entries[index]!.entryId ||
            item.artifact.sha256 !== entries[index]!.sha256 ||
            item.artifact.byteLength !== entries[index]!.byteLength
        )
      )
        throw invalid();
    }
    if (message.operation === 'finalizeSnapshot') {
      const receipt = parsed as LaunchResponse<'finalizeSnapshot'>;
      if (receipt.manifestSha256 !== sent?.manifest?.sha256) throw invalid();
    }
    if (message.operation === 'startCollection') {
      const receipt = parsed as LaunchResponse<'startCollection'>;
      if (receipt.workflow.cycles.allowed !== sent?.count) throw invalid();
    }
    return parsed;
  } catch (error) {
    if (error instanceof LaunchServiceError) throw forOperation(error, message.operation);
    // Malformed UTF-8 or JSON, a reply from another program on the port, or a mismatched operation shape.
    throw new LaunchServiceError('INVALID_RESPONSE', null, message.operation);
  }
}

export type ChunkRequest = {
  params: z.input<Registry['putChunk']['params']>;
  headers: z.input<Registry['putChunk']['headers']> extends infer H ? Omit<H & object, 'authority'> : never;
  authority: unknown;
  body: Uint8Array;
};
export type VerificationChunkRequest = {
  params: z.input<Registry['putVerificationChunk']['params']>;
  headers: z.input<Registry['putVerificationChunk']['headers']>;
  body: Uint8Array;
};
export type ContentRequest = {
  params: z.input<Registry['getContent']['params']>;
  query: z.input<Registry['getContent']['query']>;
};
const receiptPattern = /^[A-Za-z0-9_-]{43,512}$/;
/**
 * Only a build's own profile constructs this adapter: the fixed development origin, or a release's https origin. A
 * release build talks to its compiled origin and no other (c#160); the development build, which tests and
 * rehearsals run, may stand in for any valid one.
 */
export function requireLaunchProfile(profile: BuildProfile, built: BuildProfile = BUILD_PROFILE): void {
  if (!validProfile(profile)) throw new LaunchServiceError('AUTH_REQUIRED');
  if (
    built.kind === 'release' &&
    (profile.kind !== built.kind || profile.backendOrigin !== built.backendOrigin || profile.label !== built.label)
  )
    throw new LaunchServiceError('AUTH_REQUIRED');
}
/** Talks only to the build profile's origin. There is no origin option. */
export class LaunchService {
  private readonly client: HttpClient;
  private readonly waiting: HttpClient;
  private readonly origin: string;
  private readonly release: boolean;
  private readonly options: LaunchServiceOptions;
  private throttleTold = false;
  private maintenanceTold = false;
  private outdatedTold = false;
  /** go-v2.79: the contract revision the service last said it served each receipt's requests under. */
  private readonly served = new Map<string, string>();
  constructor(profile: BuildProfile, client?: HttpClient, options: LaunchServiceOptions = {}) {
    this.options = options;
    requireLaunchProfile(profile);
    this.origin = profile.backendOrigin;
    // A release build reaches /v2 through the website server, where only the guest and the website account
    // device flow sign in: it never sends the development login.
    this.release = profile.kind === 'release';
    this.client = client ?? createNodeHttpClient({ timeoutMs: 10000, maxBodyBytes: transportLimits.chunkBytes });
    // The server allows 65 seconds for waits and research starts. Let it answer before giving up.
    this.waiting = client ?? createNodeHttpClient({ timeoutMs: 70000, maxBodyBytes: transportLimits.jsonBytes });
  }
  /**
   * go-v2.79: the contract revision this receipt's requests are served under, which decides what this client may send
   * and expect: the last one a reply named, else (none yet, or an older service) the one it was signed in under.
   */
  revisionFor(account: { readonly receipt: string | null; readonly sessionRevision?: string | undefined }) {
    return (account.receipt === null ? undefined : this.served.get(account.receipt)) ?? account.sessionRevision;
  }
  /** The headers of a signed-in request: its receipt, and (go-v2.79) this client's own contract revision. */
  private signedIn(receipt: string): Record<string, string> {
    return { authorization: `Bearer ${receipt}`, [researchHeaders.clientContract]: researchContractRevision };
  }
  async call<K extends LaunchOperation>(
    operation: K,
    params: LaunchParams<K>,
    body: LaunchBody<K>,
    receipt: string | null,
    signal: AbortSignal,
    query: unknown = {},
    /** #179: a refused request budget is not waited on past this time (ms): its refusal is the answer. */
    resendUntil?: number
  ): Promise<LaunchResponse<K>> {
    if (operation === 'devLogin' && this.release) throw new LaunchServiceError('DEV_MODE_UNAVAILABLE', null, operation);
    const login = operation === 'devLogin' || operation === 'guestLogin' || operation === 'accountLogin';
    const optionalGuestProof = operation === 'accountAuthorization';
    if ((!login && !optionalGuestProof && receipt === null) || (receipt !== null && !receiptPattern.test(receipt)))
      throw new LaunchServiceError('AUTH_REQUIRED');
    // go-v2.83: a check's start names this client, which the service keeps privately. Only once a reply has said it
    // serves a revision that takes the field: an older service refuses a body it does not know.
    if (
      (operation === 'startNoveltyCheck' || operation === 'startVerificationCheck') &&
      this.options.version !== undefined &&
      receipt !== null &&
      supportsCheckClient(this.served.get(receipt))
    )
      body = {
        ...body,
        client: { name: 'coldharvest', version: this.options.version, contractRevision: researchContractRevision },
      };
    let message: EncodedLaunchMessage<K>;
    if (operation === 'finishVerificationCheck') {
      const parsed = await researchOperations.finishVerificationCheck.body.safeParseAsync(body);
      if (!parsed.success) throw new LaunchServiceError('INVALID_REQUEST', null, operation);
      message = encodeLaunchBody(operation, params, query, () => parsed.data);
    } else {
      message = encodeLaunchMessage(operation, params, body, query);
    }
    const holds = heldOperations.has(operation) ? this.options.holds : undefined;
    const now = this.options.now ?? Date.now;
    const key = operation;
    const held = await holds?.read(key, now()).catch(() => null);
    if (held)
      throw new LaunchServiceError(
        'RATE_LIMITED',
        null,
        operation,
        null,
        undefined,
        Math.max(1, Math.ceil((held.until - now()) / 1000)),
        held.message
      );
    const reply = await this.send(
      operation === 'wait' || operation === 'startGo' || operation === 'startRun' ? this.waiting : this.client,
      new URL(message.pathname, this.origin),
      {
        method: message.method,
        maxResponseBytes: message.maxResponseBytes,
        body: message.body === null ? null : Buffer.from(message.body),
        headers: {
          accept: 'application/json',
          ...(message.body === null ? {} : { 'content-type': 'application/json' }),
          ...(!login && receipt !== null ? this.signedIn(receipt) : {}),
        },
      },
      signal,
      advisoryOperations.has(operation),
      resendUntil,
      login ? null : receipt,
      operation
    );
    try {
      return decodeLaunchMessage(message, reply);
    } catch (error) {
      if (holds && error instanceof LaunchServiceError && error.code === 'RATE_LIMITED' && error.retryAfterSeconds)
        await holds
          .write(key, {
            until: now() + Math.min(error.retryAfterSeconds * 1000, MAX_HOLD_MS),
            message: error.serverMessage,
          })
          .catch(() => undefined);
      throw error;
    }
  }
  /**
   * #150: one request, sent again after the wait a refused request budget names (at most `throttleLimits`). The
   * service refuses a budget before doing any of the request's work, so sending the same bytes again is safe.
   */
  private async send(
    client: HttpClient,
    url: URL,
    message: Parameters<HttpClient['request']>[1],
    signal: AbortSignal,
    /** go-v2.53 (#162): an optional read is sent once; a refused budget is its answer, waited on and told of by no one. */
    advisory = false,
    resendUntil?: number,
    /** go-v2.79: the receipt this request is signed with, whose served revision its reply may name. */
    receipt: string | null = null,
    operation?: LaunchOperation
  ): Promise<HttpReply> {
    const start = operation === 'startGo' || operation === 'startRun';
    const starting =
      start || (this.options.retryingStart && ['session', 'latestWorkflow', 'previewRun'].includes(operation ?? ''));
    let uncertain: HttpReply | undefined;
    for (let retry = 0; ; retry++) {
      const reply = await client.request(url, message, signal);
      // A reply that names none (the site's own, an older service) leaves the last one in place.
      const served = storedContractRevisionSchema.safeParse(reply.servedContractHeader);
      if (receipt !== null && served.success) this.served.set(receipt, served.data);
      if (!this.maintenanceTold && this.options.maintenance) {
        // Told once it has been said: a window far ahead, or a reply before any work, is said on a later reply.
        const window = parseMaintenanceHeader(reply.maintenanceHeader ?? null);
        if (window && (await this.options.maintenance(window))) this.maintenanceTold = true;
      }
      const newer = this.outdatedTold ? null : newerClient(reply, this.options.version);
      if (newer) {
        this.outdatedTold = true;
        await this.options.outdated?.(newer.release);
      }
      const budget = throttledFor(reply);
      const temporary = starting && temporaryStartFailure(reply);
      if (start && temporary && reply.status === 503) uncertain ??= reply;
      const hint = reply.retryAfterHeader;
      const seconds =
        budget ?? (temporary ? (hint && /^\d+$/.test(hint) ? Math.max(1, Number(hint)) : 2 ** (retry + 1)) : null);
      if (
        seconds === null ||
        advisory ||
        seconds > throttleLimits.waitSeconds ||
        retry === throttleLimits.retries ||
        (resendUntil !== undefined && (this.options.now ?? Date.now)() + seconds * 1000 >= resendUntil)
      )
        // A gateway or storage failure may have followed a commit. A later refusal (even a budget
        // refusal) cannot settle that start or authorize a new one. Only a validated receipt can.
        return uncertain && reply.status !== 200 ? uncertain : reply;
      if (temporary && budget === null) {
        if (!retry) await this.options.retryingStart?.(seconds);
      } else if (!this.throttleTold) {
        this.throttleTold = true;
        await this.options.throttled?.(seconds);
      }
      await (this.options.sleep ?? ((milliseconds, abort) => delay(milliseconds, undefined, { signal: abort })))(
        seconds * 1000,
        signal
      );
    }
  }
  /**
   * #156 (H7): the client for one launch chunk, which sends again a request whose connection failed before any reply
   * headers arrived, at most `chunkResends.length` times for the whole chunk. Below `send`, so the throttle limits are
   * counted once across every resend.
   */
  private resending(): HttpClient {
    let resends = 0;
    // Every send of this chunk, including the throttle loop's in `send` (#156 H8).
    let sent = 0;
    return {
      request: async (url, message, signal) => {
        for (;;) {
          try {
            sent++;
            return await this.client.request(url, message, signal);
          } catch (error) {
            if (
              signal.aborted ||
              resends === chunkResends.length ||
              !(error instanceof TransportError) ||
              error.afterReply ||
              !['refused', 'disconnected'].includes(error.failure)
            )
              // #156 (H8): the failure that ends a chunk sent more than once (after a dropped connection or a throttle
              // wait) says so, so the command does not report that no automatic retry was made.
              throw error instanceof TransportError && sent > 1 && !signal.aborted
                ? new TransportError(error.failure, error.code, error.afterReply, sent - 1)
                : error;
            await (this.options.sleep ?? ((milliseconds, abort) => delay(milliseconds, undefined, { signal: abort })))(
              chunkResends[resends++]!,
              signal
            );
          }
        }
      },
    };
  }
  /** One chunk of at most 4 MiB at an aligned offset, under the lease or dispatch that owns the artifact. */
  async putChunk(request: ChunkRequest, receipt: string, signal: AbortSignal) {
    return this.uploadChunk('putChunk', request, receipt, signal);
  }
  async putVerificationChunk(request: VerificationChunkRequest, receipt: string, signal: AbortSignal) {
    return this.uploadChunk('putVerificationChunk', request, receipt, signal);
  }
  private async uploadChunk(
    name: 'putChunk' | 'putVerificationChunk',
    request: ChunkRequest | VerificationChunkRequest,
    receipt: string,
    signal: AbortSignal
  ) {
    const operation = researchOperations[name];
    let pathname: string, body: Uint8Array, authority: string | undefined, sha256: string;
    try {
      if (!receiptPattern.test(receipt)) throw new LaunchServiceError('AUTH_REQUIRED');
      const params = operation.params.parse(request.params) as unknown as Record<string, string | number>;
      pathname = fill(operation.path, Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])));
      body = operation.body.parse(request.body);
      authority = 'authority' in request ? encodeUploadAuthorityHeader(request.authority) : undefined;
      sha256 = operation.headers.parse({
        ...(authority === undefined ? {} : { authority }),
        sha256: request.headers.sha256,
      }).sha256;
      if ((await transportBytesDigest(body)) !== sha256) throw new Error();
    } catch (error) {
      throw error instanceof LaunchServiceError ? error : new LaunchServiceError('INVALID_REQUEST');
    }
    // #156 (H7): a launch chunk is exact bytes at an aligned offset, and the service answers a repeated identical chunk
    // with the artifact as stored, so a connection that failed before any reply is sent again, a bounded number of times.
    // `verify` sends its chunks through its own two-minute retry window, which this does not extend.
    const wire = await chunkOnTheWire(body);
    const reply = await this.send(
      name === 'putChunk' ? this.resending() : this.client,
      new URL(pathname, this.origin),
      {
        method: 'PUT',
        body: wire.body,
        maxResponseBytes: operation.maxResponseBytes,
        headers: {
          accept: 'application/json',
          'content-type': 'application/octet-stream',
          ...this.signedIn(receipt),
          ...(authority === undefined ? {} : { [researchHeaders.authority]: authority }),
          [researchHeaders.sha256]: sha256,
          ...wire.headers,
        },
      },
      signal,
      false,
      undefined,
      receipt
    );
    try {
      if (reply.body.byteLength > operation.maxResponseBytes) throw new LaunchServiceError('MESSAGE_TOO_LARGE');
      if (reply.status !== operation.successStatus) throw serviceFailure(reply);
      if (reply.mediaType !== 'application/json') throw new Error();
      const result = parseTransportJson(operation.response, reply.body);
      if (
        result.artifact.id !== request.params.artifactId ||
        result.artifact.receivedBytes < Number(request.params.offset) + body.byteLength
      )
        throw new Error();
      return result;
    } catch (error) {
      if (error instanceof LaunchServiceError) throw forOperation(error, name);
      throw new LaunchServiceError('INVALID_RESPONSE', null, name);
    }
  }
  /** At most 4 MiB of a public or owned artifact. The caller checks the assembled bytes against the reference. */
  async getContent(request: ContentRequest, receipt: string, signal: AbortSignal): Promise<Uint8Array> {
    const operation = researchOperations.getContent;
    let pathname: string, bytes: number;
    try {
      if (!receiptPattern.test(receipt)) throw new LaunchServiceError('AUTH_REQUIRED');
      const query = operation.query.parse(request.query) as unknown as { offset: number; bytes: number };
      bytes = Number(query.bytes);
      pathname = `${fill(operation.path, operation.params.parse(request.params) as Record<string, string>)}?${new URLSearchParams(
        { offset: String(query.offset), bytes: String(query.bytes) }
      )}`;
    } catch (error) {
      throw error instanceof LaunchServiceError ? error : new LaunchServiceError('INVALID_REQUEST');
    }
    const reply = await this.send(
      this.client,
      new URL(pathname, this.origin),
      {
        method: 'GET',
        body: null,
        maxResponseBytes: operation.maxResponseBytes,
        headers: { accept: 'application/octet-stream', ...this.signedIn(receipt) },
      },
      signal,
      false,
      undefined,
      receipt
    );
    try {
      if (reply.status !== operation.successStatus) throw serviceFailure(reply);
      if (reply.mediaType !== 'application/octet-stream' || reply.body.byteLength > bytes) throw new Error();
      return operation.response.parse(reply.body);
    } catch (error) {
      if (error instanceof LaunchServiceError) throw forOperation(error, 'getContent');
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
    }
  }
}
export const launchMutation = (idempotencyKey: string) => ({ protocol: researchProtocolVersion, idempotencyKey });
