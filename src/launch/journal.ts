// The go-v2 account journal. It exists before a target, run or workspace and holds identities and delivery
// state only: provider credentials live elsewhere and research bytes live in the private evidence store.
// Every record is written before the request it describes, so an uncertain reply is replayed exactly and a
// provider process is never started twice for one dispatch.
import { runChecksSchema } from './after-solve.ts';
import { LOCAL_DEVELOPMENT, releaseStateFolder, type BuildProfile } from '../profile.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  artifactAuthoritySchema,
  canonicalTransportJson,
  clientSchema,
  collectionRequestSchema,
  contentRefSchema,
  executionReceiptSchema,
  goRequestSchema,
  idSchema,
  instantSchema,
  recritiqueRequestSchema,
  researchOperations,
  safeRelativePathSchema,
  sha256Schema,
  startRunRequestSchema,
  startTargetRequestSchema,
  storedContractRevisionSchema,
  researchContractRevision,
  transportLimits,
  workflowSchema,
} from '@coldharvest/contracts/go-v2';
import { forcedExitPending, interruptedSince, protectJournalWrite } from '../interrupt.ts';
import { acquirePathLock, PathLockBusy, processIdentity } from '../persistence/path-lock.ts';
import { resolveResultsPath } from '../paths.ts';
import { packageVersion } from '../context.ts';

const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;
/**
 * When a save moves settled attempts' bookkeeping into archive files (`compactAt`), when commands start saying the
 * account file is getting full (`noticeAt`), and the most it may hold (`max`).
 */
export const journalLimits = {
  compactAt: 16 * 1024 * 1024,
  noticeAt: 48 * 1024 * 1024,
  max: MAX_JOURNAL_BYTES,
} as const;
type JournalLimits = { readonly compactAt: number; readonly noticeAt: number; readonly max: number };
const absolutePath = z
  .string()
  .min(1)
  .max(32768)
  .refine((s) => !s.includes('\0') && path.isAbsolute(s));
const byteLength = z.number().int().nonnegative().max(transportLimits.artifactBytes);
const startOperations = [
  'devLogin',
  'guestLogin',
  'accountAuthorization',
  'accountLogin',
  'guestClaim',
  'startGo',
  'startRun',
  'startTarget',
  'startCollection',
  'startRecritique',
];
/** Every JSON mutation except account authorization and the four starts, which are journaled as the invocation's first request. */
export const launchMutationNames = Object.keys(researchOperations).filter(
  (name) =>
    researchOperations[name as keyof typeof researchOperations].method === 'POST' && !startOperations.includes(name)
) as [keyof typeof researchOperations, ...(keyof typeof researchOperations)[]];
/**
 * A receipt as journaled. Most receipts carry the whole workflow projection (up to 700 task headers), and
 * the account journal is reread, validated and rewritten on every update. A journaled receipt therefore
 * keeps a reference to the workflow, and the invocation keeps the one latest projection.
 */
const workflowReferenceSchema = z.strictObject({ id: idSchema, revision: z.number().int().min(1) });
export function compactReceipt<T>(response: T): T {
  const workflow = (response as { workflow?: { id: string; revision: number } | null })?.workflow;
  if (!workflow) return response;
  return { ...response, workflow: { id: workflow.id, revision: workflow.revision } };
}
/** The receipt with the invocation's latest projection in place of its reference. */
export function restoreReceipt<T>(response: T, workflow: z.infer<typeof workflowSchema> | null): T {
  const reference = workflowReferenceSchema.safeParse((response as { workflow?: unknown })?.workflow);
  if (!reference.success) return response;
  if (!workflow || workflow.id !== reference.data.id || workflow.revision < reference.data.revision)
    throw new LaunchJournalError('conflict');
  return { ...response, workflow };
}
/**
 * go-v2.2 (#67 H05): a request this journal recorded under go-v2.1 keeps its bytes and stays readable. It is checked
 * as the accepted contract reads it, with only its client revision taken as the current one; it is never rewritten.
 */
const asCurrentRevision = (body: unknown): unknown => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const client = (body as { client?: unknown }).client;
  if (!client || typeof client !== 'object' || Array.isArray(client)) return body;
  const revision = (client as { contractRevision?: unknown }).contractRevision;
  return storedContractRevisionSchema.safeParse(revision).success
    ? { ...body, client: { ...client, contractRevision: researchContractRevision } }
    : body;
};
const storedClientSchema = clientSchema.extend({ contractRevision: storedContractRevisionSchema });
export const pendingOperationSchema = z
  .strictObject({
    key: idSchema,
    label: z.string().min(1).max(500),
    operation: z.enum(launchMutationNames),
    params: z.record(z.string(), z.unknown()),
    body: z.unknown(),
    state: z.enum(['pending', 'acknowledged', 'rejected']),
    response: z.unknown().nullable(),
  })
  .superRefine((entry, ctx) => {
    const operation = researchOperations[entry.operation];
    const body = operation.body.safeParse(asCurrentRevision(entry.body));
    if (
      !operation.params.safeParse(entry.params).success ||
      !body.success ||
      (body.data as { idempotencyKey?: string })?.idempotencyKey !== entry.key ||
      // An acknowledged receipt is checked with the invocation, where its workflow reference resolves.
      (entry.state === 'acknowledged'
        ? entry.response === null || typeof entry.response !== 'object'
        : entry.response !== null)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Durable operations must use the accepted contract and original operation key.',
      });
  });
/**
 * One physical provider request of an execution. Its input is retained and journaled before the server
 * acknowledges it (`inputId`), and `started` is written before the provider sees it.
 */
export const requestRecordSchema = z
  .strictObject({
    index: z.number().int().min(1),
    kind: z.enum(['ordinary', 'final_answer', 'repair']),
    file: safeRelativePathSchema,
    sha256: sha256Schema,
    byteLength,
    inputId: idSchema.nullable(),
    started: z.boolean(),
    /**
     * #59: this journal registered the request and decided not to start it (too late, interrupted, or its scope
     * closed). Without it, a registered request that never started may have been started by another copy.
     */
    declined: z.literal(true).optional(),
  })
  .refine((r) => !r.started || r.inputId !== null, 'A provider start requires the acknowledged request input.')
  .refine(
    (r) => !r.declined || (r.inputId !== null && !r.started),
    'Only a registered, unstarted request is declined.'
  );
export const executionStates = [
  'intent',
  'authorized',
  'started',
  'returned',
  'rejected_before_execution',
  'unknown',
  'stopped',
  'interrupted',
] as const;
export const launchExecutionSchema = z
  .strictObject({
    taskId: idSchema,
    clientExecutionId: idSchema,
    /** Instructions used for an undispatched preparation. Absent in older journals. */
    instructionsSha256: sha256Schema.optional(),
    provider: z.string().min(1).max(100),
    mode: z.enum(['subscription', 'api_key']),
    dispatch: executionReceiptSchema.nullable(),
    state: z.enum(executionStates),
    providerSessionId: z.string().max(200).nullable(),
    /**
     * The receipt file holding the retained, validated role output, relative to the private directory of
     * the session that produced it: the execution's own, or, when a repair turn produced it (R1c), the
     * directory of the last started request (`repairExecutionId`).
     */
    outputFile: safeRelativePathSchema.nullable(),
    requests: z.array(requestRecordSchema),
    /** The delivery the server acknowledged for this dispatch, once it has one. */
    delivered: z.enum(['complete', 'failure']).nullable(),
    harness: z
      .strictObject({
        harness: z.enum(['codex', 'claude']),
        version: z.string().min(1).max(200),
      })
      .nullable(),
    /**
     * U1c (go-v2.32): this dispatch stopped at the provider's usage limit, and when the provider said the window
     * resets (null: it did not say). Private account telemetry; `ch resume` waits for it. Older journals omit it.
     */
    usageStop: z.strictObject({ resetsAt: instantSchema.nullable() }).optional(),
  })
  .superRefine((execution, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (execution.dispatch && execution.dispatch.clientExecutionId !== execution.clientExecutionId)
      fail('Dispatch and local execution identities disagree.');
    if (execution.state !== 'intent' && !execution.dispatch) fail('Execution state requires the dispatch receipt.');
    if (execution.state === 'returned' && execution.outputFile === null)
      fail('Returned work must identify its retained output.');
    if (execution.requests.some((request, index) => request.index !== index + 1))
      fail('Requests are consecutive within the original execution.');
    if (execution.delivered && !execution.dispatch) fail('Only a dispatched execution is delivered.');
  });
export const launchUploadSchema = z
  .strictObject({
    id: idSchema,
    taskId: idSchema.nullable(),
    label: z.string().min(1).max(500),
    purpose: z.enum(['input', 'research_output', 'computation_log', 'provider_evidence']),
    authority: artifactAuthoritySchema,
    mediaType: z.string().min(1).max(200),
    relativePath: safeRelativePathSchema.nullable(),
    /** The retained bytes, relative to the invocation's private evidence directory. */
    file: safeRelativePathSchema,
    sha256: sha256Schema,
    byteLength,
    artifact: contentRefSchema.nullable(),
    acknowledgedBytes: z.number().int().nonnegative(),
    finalized: z.boolean(),
  })
  .superRefine((upload, ctx) => {
    if (
      upload.acknowledgedBytes > upload.byteLength ||
      (upload.finalized && (!upload.artifact || upload.acknowledgedBytes !== upload.byteLength)) ||
      (!upload.artifact && upload.acknowledgedBytes !== 0) ||
      (upload.artifact &&
        (upload.artifact.sha256 !== upload.sha256 || upload.artifact.byteLength !== upload.byteLength))
    )
      ctx.addIssue({ code: 'custom', message: 'Only acknowledged complete content is finalized.' });
  });
const workspaceSchema = z.strictObject({
  path: absolutePath,
  state: z.enum(['planned', 'created']),
  creationId: idSchema.optional(),
});
const startRequestSchema = z.union([
  // go-v2.58 refines the go request, which cannot then be extended. Its fields are kept, the scouting override with
  // its own refinement among them; the request-level rule (no subfields with an internet search) held when it was sent.
  z.strictObject({ ...goRequestSchema.shape, client: storedClientSchema }),
  collectionRequestSchema.extend({ client: storedClientSchema }),
  startRunRequestSchema.extend({ client: storedClientSchema }),
  startTargetRequestSchema.extend({ client: storedClientSchema }),
  recritiqueRequestSchema.extend({ client: storedClientSchema }),
]);
/** Commands that make no results folder: an admin collection and an admin re-critique (R2) have no run of their own. */
const folderless = (command: string) => command === 'seed' || command === 'recritique';
/**
 * A compacted (settled) attempt's operations and uploads live in its archive file, not the account file: their counts,
 * and the archive's sha256 and length, which must match when it is read back.
 */
const archivedSchema = z.strictObject({
  sha256: sha256Schema,
  byteLength: z.number().int().positive().max(MAX_JOURNAL_BYTES),
  operations: z.number().int().nonnegative(),
  uploads: z.number().int().nonnegative(),
});
const invocationShape = {
  invocationId: idSchema,
  startKey: idSchema,
  workerId: idSchema,
  createdAt: instantSchema,
  command: z.enum(['go', 'seed', 'run', 'target', 'recritique']),
  count: z.number().int().min(1).max(transportLimits.adminCycles).nullable(),
  cwd: absolutePath.nullable(),
  destination: absolutePath.nullable(),
  // A target's first request holds the participant's exact private text; this journal is private local storage.
  startRequest: startRequestSchema.nullable(),
  startRejected: z.boolean(),
  workflow: workflowSchema.nullable(),
  workspace: workspaceSchema.nullable(),
  // #106: the Linux results folder `sync --path <dir> --relocate` made the attempt's own. The created workspace stays
  // recorded as where the folder was first written; this location takes its place from then on.
  relocated: absolutePath.optional(),
  // #156 (B4): the ranked candidate a GO is closed for, saved before the close is sent: a lost close reply still
  // leaves `resume` the `run CH-k` that starts it.
  switchTo: z.number().int().positive().optional(),
  // #156 (B4): this GO asks before it starts its next candidate (`go --choose`), so a `resume` asks too.
  asksNext: z.literal(true).optional(),
  afterSolve: runChecksSchema.optional(),
  checksHandled: z.boolean().optional(),
  executions: z.array(launchExecutionSchema),
  uploads: z.array(launchUploadSchema),
  operations: z.array(pendingOperationSchema),
  // An attempt this machine solved under the local-development profile, copied into this profile so it can be
  // verified and published here (#156). It is never this profile's latest invocation, so nothing resumes it.
  adoptedFrom: z.literal('local-development').optional(),
};
const { operations: _operations, uploads: _uploads, ...settledShape } = invocationShape;
const invocationCoreSchema = z.strictObject(settledShape);
/** The rules of an attempt that do not read its operations or uploads, which a compacted attempt keeps archived. */
function checkInvocation(
  entry: z.infer<typeof invocationCoreSchema>,
  ctx: { addIssue: (issue: { code: 'custom'; message: string }) => void }
) {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (entry.startRejected && (!entry.startRequest || entry.workflow)) fail('A rejected start grants no workflow.');
  const start = entry.startRequest;
  if (
    start &&
    (start.invocationId !== entry.invocationId ||
      start.idempotencyKey !== entry.startKey ||
      (entry.workflow === null && start.workerId !== entry.workerId) ||
      (entry.command === 'seed' ? !('count' in start) || start.count !== entry.count : 'count' in start) ||
      (entry.command === 'run') !== 'target' in start ||
      (entry.command === 'target') !== 'text' in start ||
      (entry.command === 'recritique') !== 'resultRevisionId' in start)
  )
    fail('The saved first request must bind this invocation exactly.');
  // #156 N3R2-3: a re-critique's workflow is of the result revision it was started for.
  const reviewed = entry.workflow?.results[0]?.id;
  if (start && 'resultRevisionId' in start && reviewed !== undefined && reviewed !== start.resultRevisionId)
    fail('A re-critique workflow must be of the result revision it was started for.');
  if ((entry.command === 'seed') !== (entry.count !== null)) fail('Only seed has a cycle count.');
  if ((entry.switchTo !== undefined || entry.asksNext !== undefined) && entry.command !== 'go')
    fail('Only a GO chooses its next candidate.');
  if (!folderless(entry.command) && entry.cwd === null && entry.destination === null)
    fail('An unavailable invocation directory requires an explicit absolute destination.');
  if (folderless(entry.command) && (entry.destination !== null || entry.workspace !== null))
    fail('A collection or re-critique does not create a solve workspace.');
  if (entry.relocated !== undefined && (folderless(entry.command) || !entry.workflow?.runId))
    fail('Only an attempt with a run has a results folder to relocate.');
  if (
    entry.workflow &&
    (entry.workflow.invocationId !== entry.invocationId || entry.workflow.command !== entry.command)
  )
    fail('The workflow must belong to this invocation.');
  if (entry.workspace && !entry.workflow?.runId) fail('Workspace planning follows an admitted run.');
  if (entry.adoptedFrom && entry.workflow?.phase !== 'finished') fail('Only a finished attempt is adopted.');
  const executions = entry.executions.map((v) => v.clientExecutionId);
  if (new Set(executions).size !== executions.length) fail('Journal identities must be unique.');
}
export const launchInvocationSchema = z.strictObject(invocationShape).superRefine((entry, ctx) => {
  checkInvocation(entry, ctx);
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  for (const operation of entry.operations) {
    if (operation.state !== 'acknowledged') continue;
    let restored: unknown;
    try {
      restored = restoreReceipt(operation.response, entry.workflow);
    } catch {
      restored = null;
    }
    if (!researchOperations[operation.operation].response.safeParse(restored).success)
      fail('An acknowledged operation holds the accepted contract receipt.');
  }
  for (const keys of [entry.uploads.map((v) => v.id), entry.operations.map((v) => v.key)])
    if (new Set(keys).size !== keys.length) fail('Journal identities must be unique.');
});
/** A settled attempt as the account file keeps it once compacted: everything but its operations and uploads. */
export const archivedInvocationSchema = z
  .strictObject({ ...settledShape, archived: archivedSchema })
  .superRefine((entry, ctx) => checkInvocation(entry, ctx));
const accountSchema = z
  .strictObject({
    version: z.literal(2),
    accountId: idSchema,
    latest: idSchema.nullable(),
    invocations: z.array(z.union([launchInvocationSchema, archivedInvocationSchema])),
  })
  .superRefine((account, ctx) => {
    const ids = account.invocations.map((entry) => entry.invocationId);
    // An adopted attempt is never the latest: only this profile's own invocations are.
    const own = ownInvocations(account).map((entry) => entry.invocationId);
    if (
      new Set(ids).size !== ids.length ||
      (account.latest === null ? own.length !== 0 : !own.includes(account.latest))
    )
      ctx.addIssue({ code: 'custom', message: 'Latest must name an existing unique invocation.' });
  });
/** This profile's own invocations, without the attempts adopted from the local-development profile. */
export function ownInvocations<T extends Pick<LaunchInvocation, 'adoptedFrom'>>(account: { invocations: T[] }): T[] {
  return account.invocations.filter((entry) => !entry.adoptedFrom);
}
export type LaunchInvocation = z.infer<typeof launchInvocationSchema>;
export type ArchivedInvocation = z.infer<typeof archivedInvocationSchema>;
/** An attempt as `load()` gives it: whole, or compacted, when `restore()` reads its operations and uploads back. */
export type StoredInvocation = LaunchInvocation | ArchivedInvocation;
export const isArchived = (entry: StoredInvocation): entry is ArchivedInvocation => 'archived' in entry;
/** The slot an attempt was started in (undefined: the default slot). */
const slotOf = ({ startRequest }: Pick<LaunchInvocation, 'startRequest'>) =>
  startRequest && 'slot' in startRequest ? startRequest.slot : undefined;
/**
 * An attempt whose operations and uploads nothing will add to or replay: finished (or refused at its start), nothing
 * pending, every dispatched execution delivered and every upload finalized.
 */
const settledAttempt = (entry: LaunchInvocation) =>
  (entry.operations.length > 0 || entry.uploads.length > 0) &&
  (entry.startRejected ||
    entry.workflow?.phase === 'finished' ||
    entry.workflow?.status === 'completed' ||
    entry.workflow?.status === 'closed') &&
  entry.operations.every((operation) => operation.state !== 'pending') &&
  entry.executions.every((execution) => execution.dispatch === null || execution.delivered !== null) &&
  entry.uploads.every((upload) => upload.finalized);
export type LaunchExecution = z.infer<typeof launchExecutionSchema>;
/** A refreshed solve needs a new private directory and upload identities.
 * Accepted inputs and actual dispatch receipts retain their original identity. */
export function preparationIntent(
  executions: LaunchExecution[],
  taskId: string,
  awaitingInput: boolean,
  digest: string,
  acceptedLabel?: string
) {
  if (acceptedLabel) {
    const accepted = executions.find(
      (value) =>
        value.taskId === taskId && value.state === 'intent' && 'input:' + value.clientExecutionId === acceptedLabel
    );
    if (accepted) return accepted;
  }
  const intent = executions.findLast((value) => value.taskId === taskId && value.state === 'intent');
  if (awaitingInput && intent?.instructionsSha256 !== undefined && intent.instructionsSha256 !== digest)
    return undefined;
  return intent;
}

export type LaunchUpload = z.infer<typeof launchUploadSchema>;
export type LaunchAccountJournal = z.infer<typeof accountSchema>;
/**
 * 0.1.25: what each stop says. Records a newer ColdHarvest wrote are `newer`, never damaged; an interrupted save a
 * dead writer left is finished or set aside on the next read (`onJournalRecovery`), so only what is left is refused.
 */
const journalStops = {
  corrupt:
    "This account's ColdHarvest records on this machine can't be read: the file is damaged. Nothing was changed.",
  unsafe:
    "This account's ColdHarvest records on this machine aren't a private file of yours, so they weren't used. Nothing was changed.",
  busy: 'Local journal busy. Existing records were preserved; reconcile this account before starting work.',
  conflict:
    "This account's ColdHarvest records on this machine don't match what this command expected, so it stopped. Existing records were preserved.",
  storage:
    "This account's ColdHarvest records on this machine could not be read or saved: a storage error, such as a full disk, a permission problem or an interrupted save. Existing records were preserved.",
  newer: "This machine's ColdHarvest records were written by a newer version of ColdHarvest. Nothing was changed.",
  full: "This account's ColdHarvest records on this machine are full, so nothing more was saved. Existing records were preserved.",
  archive:
    'The archived records of one attempt on this machine are missing or damaged, so that attempt was not used. Other attempts are not affected, and nothing was changed.',
} as const;
export class LaunchJournalError extends Error {
  readonly reason: keyof typeof journalStops;
  /** The journal that failed, when it is not the active account's own (a claimed guest's retained journal). */
  accountId?: string;
  /** `archive`: the attempt whose archive was refused, and that file. */
  readonly archive?: { readonly invocationId: string; readonly file: string };
  constructor(reason: LaunchJournalError['reason'], archive?: { invocationId: string; file: string }) {
    // The file is shown on its own line where a command ends (`archive.file`).
    super(archive ? `${journalStops[reason]} Attempt: ${archive.invocationId}.` : journalStops[reason]);
    this.reason = reason;
    if (archive) this.archive = archive;
  }
}
/**
 * 0.1.25: who last wrote an account's journal, kept beside it as `<account>.writer.json`. The journal's own format
 * stays version 2 so that older clients keep reading what they can; they never open this file (it matches neither the
 * journal, its lock nor a staged write). A client that cannot parse a journal reads it, and each entry's recorded
 * start client, to tell records a newer ColdHarvest wrote from damaged ones.
 */
const writerStampSchema = z.object({ client: z.string().max(100), contractRevision: z.string().max(100) });
export type JournalWriter = z.infer<typeof writerStampSchema>;
let ownVersion: string | undefined;
export const journalWriter = (): JournalWriter => ({
  client: (ownVersion ??= packageVersion()),
  contractRevision: researchContractRevision,
});
const releaseParts = (version: string) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]*)?$/.exec(version);
  return parts ? { core: parts.slice(1, 4).map(Number), pre: parts[4]?.split('.') ?? null } : null;
};
/** SemVer precedence of two prereleases of the same version: whether `theirs` comes after `ours`. */
function laterPrerelease(theirs: readonly string[], ours: readonly string[]): boolean {
  for (let at = 0; at < Math.max(theirs.length, ours.length); at++) {
    const a = theirs[at],
      b = ours[at];
    if (a === undefined) return false;
    if (b === undefined) return true;
    if (a === b) continue;
    const numeric = /^\d+$/.test(a),
      oursNumeric = /^\d+$/.test(b);
    if (numeric && oursNumeric) return Number(a) > Number(b);
    // A numeric identifier comes before an alphanumeric one.
    if (numeric !== oursNumeric) return oursNumeric;
    return a > b;
  }
  return false;
}
const revisionNumber = (revision: unknown) =>
  typeof revision === 'string' ? Number(/^go-v2\.(\d+)$/.exec(revision)?.[1] ?? Number.NaN) : Number.NaN;
function newerClient(version: unknown, own: JournalWriter): boolean {
  const theirs = typeof version === 'string' ? releaseParts(version) : null;
  const ours = releaseParts(own.client);
  if (!theirs || !ours) return false;
  const index = theirs.core.findIndex((part, at) => part !== ours.core[at]);
  if (index >= 0) return theirs.core[index]! > ours.core[index]!;
  // The same version: its release comes after each of its prereleases.
  if (!theirs.pre) return !!ours.pre;
  return !!ours.pre && laterPrerelease(theirs.pre, ours.pre);
}
function newerRevision(revision: unknown, own: JournalWriter): boolean {
  const theirs = revisionNumber(revision);
  const ours = revisionNumber(own.contractRevision);
  return Number.isInteger(theirs) && Number.isInteger(ours) && theirs > ours;
}
/** Whether journal bytes this client cannot parse came from a newer client: its writer stamp, or an entry it started. */
export function writtenByNewer(value: unknown, stamp: JournalWriter | null, own: JournalWriter = journalWriter()) {
  const newer = (client: { version?: unknown; client?: unknown; contractRevision?: unknown } | null | undefined) =>
    !!client && (newerClient(client.version ?? client.client, own) || newerRevision(client.contractRevision, own));
  if (newer(stamp)) return true;
  const invocations = value && typeof value === 'object' ? (value as { invocations?: unknown }).invocations : null;
  return (
    Array.isArray(invocations) &&
    invocations.some((entry) =>
      newer(
        (entry as { startRequest?: { client?: { version?: unknown; contractRevision?: unknown } } } | null)
          ?.startRequest?.client
      )
    )
  );
}
/** 0.1.25: an interrupted save a dead writer left, finished (`finished`) or set aside for the last complete one. */
export type JournalRecovery = 'finished' | 'set_aside';
const recoveryListeners = new Set<(recovery: JournalRecovery) => void>();
/** Hear each interrupted save this process finishes or sets aside; the returned function stops listening. */
export function onJournalRecovery(listener: (recovery: JournalRecovery) => void): () => void {
  recoveryListeners.add(listener);
  return () => void recoveryListeners.delete(listener);
}
/**
 * 0.1.29: how long a save waits for another live command's save of the same account journal, from when it is queued,
 * when it says so, and how much longer it waits once its command is interrupted. Each save reads, checks and rewrites
 * the whole journal (megabytes for a busy account), so parallel slots can queue for seconds; a paid lane's save is
 * never refused for that. A dead writer is still recovered at once, and a writer that holds the lock past the wait
 * still ends in `busy`. A second interrupt gives up any save still waiting.
 */
export const journalWait = { ms: 60_000, noticeMs: 3_000, afterInterruptMs: 5_000 } as const;
type JournalWait = { readonly ms: number; readonly noticeMs: number; readonly afterInterruptMs: number };
const waitListeners = new Set<() => void>();
/** Hear each save that has waited `journalWait.noticeMs` for another command's; the returned function stops listening. */
export function onJournalWait(listener: () => void): () => void {
  waitListeners.add(listener);
  return () => void waitListeners.delete(listener);
}
const sizeListeners = new Set<(bytes: number) => void>();
/** Hear each save that leaves an account file past `journalLimits.noticeAt`; the returned function stops listening. */
export function onJournalSize(listener: (bytes: number) => void): () => void {
  sizeListeners.add(listener);
  return () => void sizeListeners.delete(listener);
}
/** A short, jittered pause between tries for the lock, so waiting commands never retry in step. */
const lockPause = (remaining: number) => delay(Math.max(1, Math.min(remaining, 10 + Math.random() * 40)));
/**
 * go-v2 journals are a separate directory: go-v1 journals stay readable and are never rewritten. A release build keeps
 * its own state beside the development build's, one folder per origin, never mixed: its receipts and attempts belong
 * to another service.
 */
export function launchJournalRoot(
  env: Readonly<NodeJS.ProcessEnv>,
  profile: Pick<BuildProfile, 'kind' | 'backendOrigin'> = LOCAL_DEVELOPMENT
): string {
  const state = env.XDG_STATE_HOME;
  const base = state && path.isAbsolute(state) ? state : path.join(os.homedir(), '.local', 'state');
  return profile.kind === 'release'
    ? path.join(base, 'coldharvest', releaseStateFolder(profile), 'launch-journals')
    : path.join(base, 'coldharvest', 'local-development', 'launch-journals');
}
export function newLaunchInvocation(
  command:
    | { kind: 'go'; path: string | null }
    | { kind: 'seed'; count: number }
    | { kind: 'run' }
    | { kind: 'target' }
    | { kind: 'recritique' },
  cwd: string | null,
  /** #157: a results folder already settled for this command (a GO closed for another candidate hands its own on). */
  settled: string | null = null
): LaunchInvocation {
  return launchInvocationSchema.parse({
    invocationId: randomUUID(),
    startKey: randomUUID(),
    workerId: randomUUID(),
    createdAt: new Date().toISOString(),
    command: command.kind,
    count: command.kind === 'seed' ? command.count : null,
    cwd,
    destination:
      settled ??
      (command.kind === 'go' && command.path !== null
        ? path.isAbsolute(command.path)
          ? path.resolve(command.path)
          : cwd !== null
            ? resolveResultsPath(cwd, command.path)
            : null
        : null),
    startRequest: null,
    startRejected: false,
    workflow: null,
    workspace: null,
    executions: [],
    uploads: [],
    operations: [],
  });
}
const same = (left: unknown, right: unknown) => canonicalTransportJson(left) === canonicalTransportJson(right);
/** A genuinely safe retry gets a new clientExecutionId; one execution only moves forward. */
function allowedExecutionTransition(from: LaunchExecution['state'], to: LaunchExecution['state']): boolean {
  if (from === to) return true;
  const transitions: Record<LaunchExecution['state'], readonly LaunchExecution['state'][]> = {
    intent: ['authorized'],
    authorized: ['started', 'stopped', 'rejected_before_execution'],
    started: ['returned', 'rejected_before_execution', 'unknown', 'stopped', 'interrupted'],
    unknown: ['returned', 'stopped', 'interrupted'],
    interrupted: ['returned'],
    returned: [],
    rejected_before_execution: [],
    stopped: ['returned'],
  };
  return transitions[from].includes(to);
}
/** What one update may never do: rewrite identities, lose a record, or move any record backwards. */
function checkTransition(before: LaunchInvocation, entry: LaunchInvocation): boolean {
  if (before.startRejected && !entry.startRejected) return false;
  if (before.adoptedFrom !== entry.adoptedFrom) return false;
  for (const key of ['invocationId', 'startKey', 'createdAt', 'command', 'count', 'cwd', 'destination'] as const)
    if (before[key] !== entry[key]) return false;
  if (before.checksHandled === true && !entry.checksHandled) return false;
  if (before.afterSolve && !same(before.afterSolve, entry.afterSolve)) return false;
  if (before.startRequest && !same(before.startRequest, entry.startRequest)) return false;
  if (
    before.workflow &&
    (entry.workflow?.id !== before.workflow.id ||
      entry.workflow.revision < before.workflow.revision ||
      !same(entry.workflow.plan, before.workflow.plan) ||
      entry.workflow.cycles.consumed < before.workflow.cycles.consumed ||
      (before.workflow.runId !== null && entry.workflow.runId !== before.workflow.runId))
  )
    return false;
  if (
    before.workspace &&
    (!entry.workspace ||
      entry.workspace.path !== before.workspace.path ||
      (before.workspace.creationId !== undefined && entry.workspace.creationId !== before.workspace.creationId) ||
      (before.workspace.state === 'created' && entry.workspace.state !== 'created'))
  )
    return false;
  // #106: a relocation may move again, but is never forgotten.
  if (before.relocated !== undefined && entry.relocated === undefined) return false;
  for (const old of before.executions) {
    const next = entry.executions.find((v) => v.clientExecutionId === old.clientExecutionId);
    if (
      !next ||
      next.taskId !== old.taskId ||
      next.instructionsSha256 !== old.instructionsSha256 ||
      next.provider !== old.provider ||
      next.mode !== old.mode ||
      (old.dispatch && !same(next.dispatch, old.dispatch)) ||
      (old.providerSessionId !== null && next.providerSessionId !== old.providerSessionId) ||
      !allowedExecutionTransition(old.state, next.state) ||
      (old.outputFile && next.outputFile !== old.outputFile) ||
      // An acknowledged failure with an unknown outcome may be followed by the recovered completion; a
      // completion is final.
      (old.delivered &&
        next.delivered !== old.delivered &&
        !(old.delivered === 'failure' && next.delivered === 'complete')) ||
      (old.harness && !same(next.harness, old.harness))
    )
      return false;
    for (const request of old.requests) {
      const saved = next.requests[request.index - 1];
      if (
        !saved ||
        saved.kind !== request.kind ||
        saved.file !== request.file ||
        saved.sha256 !== request.sha256 ||
        saved.byteLength !== request.byteLength ||
        (request.inputId !== null && saved.inputId !== request.inputId) ||
        (request.started && !saved.started) ||
        // #59: a decision not to start a registered request is never taken back.
        (request.declined && !saved.declined)
      )
        return false;
    }
  }
  // Looked up by key and id (the first record of each, as a scan would find it): a capture of thousands of
  // files is thousands of records, and every journal write checks all of them.
  const first = <T, K>(values: readonly T[], key: (value: T) => K) => {
    const found = new Map<K, T>();
    for (const value of values) if (!found.has(key(value))) found.set(key(value), value);
    return found;
  };
  const operations = first(entry.operations, (value) => value.key);
  for (const old of before.operations) {
    const saved = operations.get(old.key);
    if (
      !saved ||
      saved.label !== old.label ||
      saved.operation !== old.operation ||
      !same(saved.params, old.params) ||
      !same(saved.body, old.body) ||
      (old.state !== 'pending' && !same(saved, old))
    )
      return false;
  }
  const uploads = first(entry.uploads, (value) => value.id);
  for (const old of before.uploads) {
    const next = uploads.get(old.id);
    if (
      !next ||
      !same(
        { ...next, artifact: null, acknowledgedBytes: 0, finalized: false },
        { ...old, artifact: null, acknowledgedBytes: 0, finalized: false }
      ) ||
      (old.artifact && !same(next.artifact, old.artifact)) ||
      next.acknowledgedBytes < old.acknowledgedBytes ||
      (old.finalized && !next.finalized)
    )
      return false;
  }
  return true;
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}
function privateFile(stat: Stats): boolean {
  return (
    stat.isFile() &&
    // An opened old inode has zero links after an atomic replacement. Its complete bytes remain a valid
    // snapshot; several links still indicate unsafe shared mutable storage.
    stat.nlink <= 1 &&
    (process.platform === 'win32' || ((stat.mode & 0o077) === 0 && stat.uid === process.getuid?.()))
  );
}
async function syncPath(directory: string) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
/** An attempt's archive: its record exactly as the account file held it, and that file's digest. */
function archiveBytes(entry: LaunchInvocation) {
  const bytes = Buffer.from(JSON.stringify(entry));
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
/** How many compacted attempts one process keeps read back (each is checked against its file on every use). */
const ARCHIVE_CACHE_ENTRIES = 8;
async function privateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  // Ancestors may be legitimate aliases (for example /var on macOS). The journal directory itself must be
  // a private owned directory, never a symlink.
  const info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
  )
    throw new LaunchJournalError('unsafe');
}
/** Injectable filesystem primitives permit real disk and rename failure tests without touching user data. */
export interface LaunchJournalIO {
  rename: typeof fs.rename;
  open: typeof fs.open;
  unlink: typeof fs.unlink;
}
const lockOwner = z.object({
  pid: z.number().int().positive().max(2147483647),
  acquiredAt: z.iso.datetime(),
  identity: z.string().nullable().optional(),
  scope: z.string().nullable(),
  stage: z.uuid(),
});
// A PID (even one with a different start time) proves nothing on a shared home mounted by
// another host or container. Reclaim only writers in this boot's process namespace.
async function localProcessScope() {
  try {
    if (process.platform === 'linux') {
      const [boot, namespace] = await Promise.all([
        fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
        fs.readlink('/proc/self/ns/pid'),
      ]);
      if (z.uuid().safeParse(boot.trim()).success && /^pid:\[\d+\]$/.test(namespace))
        return boot.trim() + ':' + namespace;
    }
    if (process.platform === 'darwin') {
      const { stdout } = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        timeout: 1500,
      });
      if (z.uuid().safeParse(stdout.trim()).success) return stdout.trim();
    }
  } catch {
    // Other hosts and unverifiable historical owners retain the manual recovery path.
  }
  return null;
}
let localScope: Promise<string | null> | undefined;
const writerScope = () => (localScope ??= localProcessScope());
let ownIdentity: Promise<string | null> | undefined;
const writerIdentity = (pid: number) =>
  pid === process.pid ? (ownIdentity ??= processIdentity(pid)) : processIdentity(pid);

export class LaunchJournal {
  readonly root: string;
  private readonly io: LaunchJournalIO;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly wait: JournalWait;
  private readonly limits: JournalLimits;
  /**
   * The last few compacted attempts read back in this process, by account and archive file, with the file's identity
   * when it was checked: a later read uses one only while that file is still the same private file of its recorded
   * length. Recovery never uses it.
   */
  private readonly archives = new Map<
    string,
    { readonly whole: LaunchInvocation; readonly ino: number; readonly mtimeMs: number; readonly ctimeMs: number }
  >();
  constructor(
    root: string,
    io: Partial<LaunchJournalIO> = {},
    wait: JournalWait = journalWait,
    limits: JournalLimits = journalLimits
  ) {
    this.root = root;
    this.io = { rename: fs.rename, open: fs.open, unlink: fs.unlink, ...io };
    this.wait = wait;
    this.limits = limits;
  }
  private file(accountId: string): string {
    if (!idSchema.safeParse(accountId).success) throw new LaunchJournalError('unsafe');
    return path.join(this.root, `${accountId}.json`);
  }
  async load(accountId: string): Promise<LaunchAccountJournal> {
    const file = this.file(accountId);
    try {
      await privateDirectory(this.root);
      await this.recoverDeadWriter(accountId);
      return await this.readAccount(file, accountId);
    } catch (error) {
      if (error instanceof LaunchJournalError) throw error;
      throw new LaunchJournalError('storage');
    }
  }

  private async readAccount(file: string, accountId: string): Promise<LaunchAccountJournal> {
    try {
      const handle = await this.io.open(
        file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      );
      try {
        const info = await handle.stat();
        if (!privateFile(info)) throw new LaunchJournalError('unsafe');
        if (info.size > this.limits.max) throw new LaunchJournalError('full');
        const bytes = await handle.readFile();
        if (bytes.length > this.limits.max) throw new LaunchJournalError('full');
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const parsed = accountSchema.safeParse(value);
        if (!parsed.success && writtenByNewer(value, await this.writer(accountId)))
          throw new LaunchJournalError('newer');
        if (!parsed.success || parsed.data.accountId !== accountId) throw new LaunchJournalError('corrupt');
        return parsed.data;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (errno(error) === 'ENOENT') return { version: 2, accountId, latest: null, invocations: [] };
      if (error instanceof LaunchJournalError) throw error;
      throw new LaunchJournalError(error instanceof SyntaxError || error instanceof TypeError ? 'corrupt' : 'storage');
    }
  }
  async latest(accountId: string): Promise<LaunchInvocation | null> {
    const account = await this.load(accountId);
    const latest = account.invocations.find((entry) => entry.invocationId === account.latest);
    return latest ? this.restore(accountId, latest) : null;
  }
  /** One attempt, whole: a compacted one is read back from its archive. Null when the account has no such attempt. */
  async entry(accountId: string, invocationId: string): Promise<LaunchInvocation | null> {
    const found = (await this.load(accountId)).invocations.find((entry) => entry.invocationId === invocationId);
    return found ? this.restore(accountId, found) : null;
  }
  private archiveDirectory(accountId: string) {
    return path.join(this.root, `${accountId}.archive`);
  }
  /**
   * The whole attempt. A compacted one is read back from its archive, which must be a private file of exactly the
   * recorded length and sha256, a valid attempt with this identity, and agree with every field the account file kept.
   * Anything else refuses that attempt alone (`archive`, naming it and the file); no partial attempt is ever returned.
   */
  async restore(
    accountId: string,
    entry: StoredInvocation,
    options: { readonly fresh?: boolean } = {}
  ): Promise<LaunchInvocation> {
    if (!isArchived(entry)) return entry;
    const file = path.join(
      this.archiveDirectory(this.file(accountId) && accountId),
      `${entry.invocationId}.${entry.archived.sha256}.json`
    );
    const refused = () => new LaunchJournalError('archive', { invocationId: entry.invocationId, file });
    const key = `${accountId}/${path.basename(file)}`;
    const cached = options.fresh ? undefined : this.archives.get(key);
    let whole: LaunchInvocation | undefined;
    let identity: Stats | undefined;
    if (cached) {
      const info = await fs.lstat(file).catch(() => null);
      if (
        info &&
        privateFile(info) &&
        info.size === entry.archived.byteLength &&
        info.ino === cached.ino &&
        info.mtimeMs === cached.mtimeMs &&
        info.ctimeMs === cached.ctimeMs
      ) {
        whole = cached.whole;
        identity = info;
      }
    }
    if (!whole) {
      let bytes: Buffer;
      try {
        const handle = await fs.open(
          file,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
        );
        try {
          const info = await handle.stat();
          if (!privateFile(info) || info.size !== entry.archived.byteLength) throw refused();
          identity = info;
          bytes = await handle.readFile();
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (error instanceof LaunchJournalError) throw error;
        throw refused();
      }
      if (createHash('sha256').update(bytes).digest('hex') !== entry.archived.sha256) throw refused();
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        throw refused();
      }
      const parsed = launchInvocationSchema.safeParse(value);
      if (!parsed.success) throw refused();
      whole = parsed.data;
    }
    const { archived, ...kept } = entry;
    const { operations, uploads, ...rest } = whole;
    let agrees: boolean;
    try {
      agrees =
        whole.invocationId === entry.invocationId &&
        operations.length === archived.operations &&
        uploads.length === archived.uploads &&
        same(kept, rest);
    } catch {
      agrees = false; // A value the comparison cannot encode never matches.
    }
    if (!agrees) throw refused();
    if (!options.fresh && identity) {
      this.archives.delete(key);
      this.archives.set(key, { whole, ino: identity.ino, mtimeMs: identity.mtimeMs, ctimeMs: identity.ctimeMs });
      for (const oldest of this.archives.keys()) {
        if (this.archives.size <= ARCHIVE_CACHE_ENTRIES) break;
        this.archives.delete(oldest);
      }
    }
    return structuredClone(whole);
  }
  /**
   * Writes an attempt's archive: its exact bytes, flushed and renamed into place. Callers sync the archive folder and
   * the folder that holds it before an account naming it is installed. Returns the stub that names it.
   */
  private async writeArchive(accountId: string, entry: LaunchInvocation): Promise<ArchivedInvocation> {
    const directory = this.archiveDirectory(accountId);
    await privateDirectory(directory);
    const { bytes, sha256 } = archiveBytes(entry);
    const file = path.join(directory, `${entry.invocationId}.${sha256}.json`);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // An identical archive written before (an attempt compacted again unchanged) is replaced by the same bytes.
      await fs.rename(temporary, file);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    const { operations, uploads, ...kept } = entry;
    return {
      ...kept,
      archived: { sha256, byteLength: bytes.length, operations: operations.length, uploads: uploads.length },
    };
  }
  /** The attempts a save may compact: settled, and not the latest, a slot's newest, nor `keep`. */
  private static compactable(account: LaunchAccountJournal, keep: string | undefined) {
    const newest = new Map<number | undefined, string>();
    for (const entry of ownInvocations(account)) newest.set(slotOf(entry), entry.invocationId);
    const current = new Set([account.latest, keep, ...newest.values()]);
    return (entry: StoredInvocation): entry is LaunchInvocation =>
      !isArchived(entry) && !current.has(entry.invocationId) && settledAttempt(entry);
  }
  /**
   * After 0.1.29: moves settled attempts' operations and uploads into one archive file each. Each archive is written
   * and flushed (and its directory synced) before the account file stops holding them, so a crash between leaves the
   * whole account and at worst an unused archive. The latest attempt, each slot's newest and `keep` stay whole.
   */
  private async compact(
    accountId: string,
    account: LaunchAccountJournal,
    keep: string | undefined
  ): Promise<LaunchAccountJournal> {
    const settled = account.invocations.filter(LaunchJournal.compactable(account, keep));
    if (!settled.length) return account;
    const stubs = new Map<string, ArchivedInvocation>();
    for (const entry of settled) stubs.set(entry.invocationId, await this.writeArchive(accountId, entry));
    // The archives, and the archive folder's own entry, are on disk before the account stops holding their data.
    await syncPath(this.archiveDirectory(accountId));
    await syncPath(this.root);
    return { ...account, invocations: account.invocations.map((entry) => stubs.get(entry.invocationId) ?? entry) };
  }
  /**
   * A dead writer's staged account may append one attempt or advance one (a compacted one is read back first, as its
   * save did), and may compact any number of others, each only into an archive that holds exactly what it had.
   */
  private async validateRecovered(
    accountId: string,
    current: LaunchAccountJournal,
    value: unknown,
    stamp: JournalWriter | null
  ) {
    const parsed = accountSchema.safeParse(value);
    if (!parsed.success && writtenByNewer(value, stamp)) throw new LaunchJournalError('newer');
    if (!parsed.success || parsed.data.accountId !== current.accountId) throw new LaunchJournalError('corrupt');
    const next = parsed.data;
    const added = next.invocations.length === current.invocations.length + 1;
    if (added) {
      // An adopted attempt is appended without becoming the latest.
      const appended = next.invocations.at(-1)!;
      if (isArchived(appended) || next.latest !== (appended.adoptedFrom ? current.latest : appended.invocationId))
        throw new LaunchJournalError('conflict');
    } else if (next.invocations.length !== current.invocations.length || next.latest !== current.latest) {
      throw new LaunchJournalError('conflict');
    }
    // Each journal transaction appends one invocation or advances at most one existing record.
    // In particular a staged snapshot must never roll back a dispatch or forget retained work.
    const whole = (entry: StoredInvocation) => this.restore(accountId, entry, { fresh: true }).catch(() => null);
    // What the save may have compacted: what a save of `next` could compact (its changed attempt, if any, stays whole).
    const compactable = LaunchJournal.compactable(next, undefined);
    // A missing or damaged archive is written again from a record that hashes to exactly the digest its stub names.
    const rewrite = async (stub: ArchivedInvocation, record: LaunchInvocation) => {
      const { bytes, sha256 } = archiveBytes(record);
      if (sha256 !== stub.archived.sha256 || bytes.length !== stub.archived.byteLength) return null;
      await this.writeArchive(accountId, record);
      return whole(stub);
    };
    let changed = false;
    let compacted = false;
    for (const [index, previous] of current.invocations.entries()) {
      const entry = next.invocations[index]!;
      if (same(previous, entry)) continue;
      if (!isArchived(previous) && isArchived(entry)) {
        if (!compactable(previous)) throw new LaunchJournalError('conflict');
        // The archive may be gone or damaged; this account still holds the attempt whole.
        const archived = (await whole(entry)) ?? (await rewrite(entry, previous));
        if (!archived || !same(archived, previous)) throw new LaunchJournalError('conflict');
        compacted = true;
        continue;
      }
      let before = await whole(previous);
      if (!before && isArchived(previous) && !isArchived(entry)) {
        // A change to a compacted attempt whose archive is now gone or damaged: the record it changed is its stub with
        // the operations and uploads the change kept (a change of location or folder touches neither).
        const { archived: _archived, ...kept } = previous;
        const record = launchInvocationSchema.safeParse({
          ...kept,
          operations: entry.operations,
          uploads: entry.uploads,
        });
        if (record.success) before = await rewrite(previous, record.data);
        compacted = true;
      }
      if (added || changed || !before || isArchived(entry) || !checkTransition(before, entry))
        throw new LaunchJournalError('conflict');
      changed = true;
    }
    // Every archive this save introduced is on disk, with its folder's entry, before it is installed: also when a
    // recovery that rewrote one was itself interrupted before syncing (its archive then reads back, and is synced here).
    // Stubs the account already held were synced when they were installed.
    if (compacted) {
      await syncPath(this.archiveDirectory(accountId));
      await syncPath(this.root);
    }
  }
  /** A missing or malformed owner record never supplies authority to break a live lock. */
  private async deadWriter(lock: string) {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(lock, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch (error) {
      if (errno(error) === 'ENOENT') return null;
      throw new LaunchJournalError('unsafe');
    }
    try {
      const stat = await handle.stat();
      if (!privateFile(stat) || stat.size > 4096) throw new LaunchJournalError('unsafe');
      const text = await handle.readFile('utf8');
      let owner;
      try {
        owner = lockOwner.safeParse(JSON.parse(text));
      } catch {
        return null;
      }
      if (!owner.success || !owner.data.scope || owner.data.scope !== (await writerScope())) return null;
      try {
        process.kill(owner.data.pid, 0);
        if (!owner.data.identity) return null;
        const current = await writerIdentity(owner.data.pid);
        if (!current || owner.data.identity === current) return null;
      } catch (error) {
        if (errno(error) !== 'ESRCH') return null;
      }
      return owner.data;
    } finally {
      await handle.close();
    }
  }

  /**
   * Whether a save must stop waiting for the lock now: its deadline passed, or its command is being stopped. After the
   * first interrupt each save still has `afterInterruptMs` from when it was queued (`until - ms`), so a lane's work
   * saved late in the shutdown keeps its own grace.
   */
  private stopWaiting(until: number) {
    const now = performance.now();
    const since = interruptedSince();
    return (
      now >= until ||
      forcedExitPending() ||
      (since !== null && now - Math.max(since, until - this.wait.ms) >= this.wait.afterInterruptMs)
    );
  }
  /** True when a dead writer held the lock: it is recovered (or another process recovered it), so try again now. */
  private async recoverDeadWriter(accountId: string, until = performance.now() + this.wait.ms): Promise<boolean> {
    const file = this.file(accountId);
    const lock = file + '.lock';
    if (!(await this.deadWriter(lock))) return false;
    let recovered: JournalRecovery | null = null;
    await protectJournalWrite(async () => {
      // Serialize reclaimers across processes, until the caller's own deadline. The dead writer's original sentinel
      // stays in place throughout recovery, so even an older client cannot start a new transaction here.
      let release;
      for (;;) {
        try {
          // The filename identifies this account within this lock root, even across different
          // mount paths for the same state directory.
          release = await acquirePathLock(this.root, path.resolve(path.parse(process.execPath).root, accountId));
          break;
        } catch (error) {
          if (!(error instanceof PathLockBusy)) throw error;
          if (this.stopWaiting(until)) throw new LaunchJournalError('busy');
          await lockPause(until - performance.now());
        }
      }
      try {
        const owner = await this.deadWriter(lock);
        if (!owner) return;
        const staged = (await fs.readdir(this.root)).filter(
          (name) => name.startsWith(accountId + '.json.') && name.endsWith('.tmp')
        );
        if (staged.length > 1) throw new LaunchJournalError('conflict');
        const name = staged[0];
        if (name) {
          const id = name.slice((accountId + '.json.').length, -4);
          if (owner.stage !== id) throw new LaunchJournalError('conflict');
          const temporary = path.join(this.root, name);
          const current = await this.readAccount(file, accountId);
          const handle = await fs.open(
            temporary,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
          );
          let complete = false;
          try {
            const stat = await handle.stat();
            if (!privateFile(stat) || stat.size > MAX_JOURNAL_BYTES) throw new LaunchJournalError('unsafe');
            const bytes = await handle.readFile();
            let value: unknown;
            try {
              value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
              complete = true;
            } catch (error) {
              if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
            }
            if (complete) {
              await this.validateRecovered(accountId, current, value, await this.writer(accountId));
              await handle.sync();
              await this.stampWriter(accountId);
            }
          } finally {
            await handle.close();
          }
          // Keep interrupted bytes privately for diagnosis. Only a complete account can be installed.
          await this.io.rename(temporary, complete ? file : temporary + '.' + randomUUID() + '.partial');
          recovered = complete ? 'finished' : 'set_aside';
        }
        await this.syncDirectory();
        await this.io.unlink(lock);
      } finally {
        await release();
      }
    });
    if (recovered) for (const listener of recoveryListeners) listener(recovered);
    return true;
  }

  private writerFile(accountId: string) {
    return path.join(this.root, `${accountId}.writer.json`);
  }
  /** The last writer's stamp, or null when there is none or it cannot be read: it only ever explains a refusal. */
  private async writer(accountId: string): Promise<JournalWriter | null> {
    try {
      const handle = await fs.open(
        this.writerFile(accountId),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      );
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 4096) return null;
        const parsed = writerStampSchema.safeParse(JSON.parse(await handle.readFile('utf8')));
        return parsed.success ? parsed.data : null;
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }
  /**
   * Stamp this client as the account journal's writer, under the journal lock, before it stages a write. Whether the
   * stamp is in place: only then may the write compact, so an older client refuses a compacted journal as newer.
   */
  private async stampWriter(accountId: string): Promise<boolean> {
    const own = journalWriter();
    const current = await this.writer(accountId);
    if (current?.client === own.client && current.contractRevision === own.contractRevision) return true;
    const target = this.writerFile(accountId);
    const temporary = `${target}.${randomUUID()}.part`;
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(own));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, target);
      await syncPath(this.root);
      return true;
    } catch {
      // Best effort: the stamp only words a later refusal, and each entry also names the client that started it.
      await fs.unlink(temporary).catch(() => {});
      return false;
    }
  }

  private async syncDirectory() {
    await syncPath(this.root);
  }

  /**
   * `restore`: an attempt read back whole before `change` sees it, if compacted (it stays whole when saved). `keep`: an
   * attempt this save leaves whole without reading it back (one it appends).
   */
  private async transaction(
    accountId: string,
    change: (account: LaunchAccountJournal) => void,
    restore?: string,
    keep: string | undefined = restore
  ): Promise<void> {
    // Independent provider callbacks share one journal instance. Its writes are queued; other instances
    // wait for the exclusive lock (`journalWait`) before any transaction starts.
    // The wait is counted from here, so saves queued behind one another share it rather than each waiting anew.
    const until = performance.now() + this.wait.ms;
    const prior = this.pending.get(accountId) ?? Promise.resolve();
    const work = protectJournalWrite(() => prior.then(() => this.commit(accountId, change, until, restore, keep)));
    const settled = work.catch(() => {});
    this.pending.set(accountId, settled);
    try {
      await work;
    } catch (error) {
      if (error instanceof LaunchJournalError) throw error;
      // A storage error is deliberately not evidence that no commit occurred: recovery rereads before any
      // dispatch decision.
      throw new LaunchJournalError('storage');
    } finally {
      if (this.pending.get(accountId) === settled) this.pending.delete(accountId);
    }
  }
  private async commit(
    accountId: string,
    change: (account: LaunchAccountJournal) => void,
    until: number,
    restore: string | undefined,
    keep: string | undefined
  ): Promise<void> {
    const file = this.file(accountId);
    await privateDirectory(this.root);
    const lock = `${file}.lock`;
    let held: fs.FileHandle;
    const queued = until - this.wait.ms;
    let told = false;
    let asked = Number.NEGATIVE_INFINITY;
    let retryNow = false;
    // Only acquisition is retried. Once acquired, the callback, rename and flush run exactly once.
    for (let attempt = 0; ; attempt++) {
      // Checked before every retry, so nothing is acquired past the deadline or once the command is being stopped:
      // nothing of this save is written yet. A dead writer's lock just recovered is tried at once all the same.
      if (attempt > 0 && (retryNow ? performance.now() >= until : this.stopWaiting(until)))
        throw new LaunchJournalError('busy');
      retryNow = false;
      try {
        held = await fs.open(lock, 'wx', 0o600);
        break;
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw new LaunchJournalError('storage');
      }
      // Whether the holder is alive is asked at most twice a second (on macOS each question runs `ps`).
      if (performance.now() - asked >= 500) {
        asked = performance.now();
        if (await this.recoverDeadWriter(accountId, until)) {
          retryNow = true;
          continue;
        }
      }
      if (!told && performance.now() - queued >= this.wait.noticeMs) {
        told = true;
        for (const listener of waitListeners) listener();
      }
      await lockPause(until - performance.now());
    }
    const stage = randomUUID();
    const temporary = `${file}.${stage}.tmp`;
    try {
      await held.writeFile(
        JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
          identity: await writerIdentity(process.pid),
          scope: await writerScope(),
          stage,
        })
      );
      await held.sync();
      const pending = await fs.readdir(this.root);
      if (pending.some((name) => name.startsWith(`${accountId}.json.`) && name.endsWith('.tmp')))
        throw new LaunchJournalError('storage'); // A failed commit is retained for explicit reconciliation.
      const account = await this.readAccount(file, accountId);
      const index = account.invocations.findIndex((entry) => entry.invocationId === restore);
      if (index >= 0) account.invocations[index] = await this.restore(accountId, account.invocations[index]!);
      change(account);
      const stamped = await this.stampWriter(accountId);
      const validated = accountSchema.safeParse(account);
      if (!validated.success) throw new LaunchJournalError('conflict');
      let saved = validated.data;
      let bytes = Buffer.from(JSON.stringify(saved));
      if (stamped && bytes.length > this.limits.compactAt) {
        // Best effort: an archive folder or file that cannot be written leaves this save whole (within the limit);
        // a later save compacts. Archives it did write stay unused.
        try {
          saved = await this.compact(accountId, saved, keep);
          bytes = Buffer.from(JSON.stringify(saved));
        } catch {}
      }
      if (bytes.length > this.limits.max) throw new LaunchJournalError('full');
      if (bytes.length >= this.limits.noticeAt) for (const listener of sizeListeners) listener(bytes.length);
      const staged = await fs.open(temporary, 'wx', 0o600);
      try {
        await staged.writeFile(bytes);
        await staged.sync();
      } finally {
        await staged.close();
      }
      // The whole account is replaced atomically. On a directory-sync failure the rename may already have
      // succeeded: callers reread, and never infer that an exception permits repeating a dispatch.
      await this.io.rename(temporary, file);
      await this.syncDirectory();
    } catch (error) {
      if (error instanceof LaunchJournalError) throw error;
      throw new LaunchJournalError('storage');
    } finally {
      // A failed staged write can hold otherwise unrecorded returned work. It is preserved; later
      // mutations fail closed until recovery reconciles it.
      await held.close();
      await this.io.unlink(lock);
    }
  }
  /**
   * The account's journal as stored, read without taking its lock or recovering a dead writer: another profile's
   * journal is only read, never changed. An unfinished write there is refused.
   */
  async readOnly(accountId: string): Promise<LaunchAccountJournal> {
    const file = this.file(accountId);
    try {
      // A held lock or a staged write may still be finished; a recovered write's kept `.partial` bytes are history.
      const pending = await fs.readdir(this.root);
      if (
        pending.some(
          (name) =>
            name === `${accountId}.json.lock` || (name.startsWith(`${accountId}.json.`) && name.endsWith('.tmp'))
        )
      )
        throw new LaunchJournalError('busy');
      return await this.readAccount(file, accountId);
    } catch (error) {
      if (error instanceof LaunchJournalError) throw error;
      if (errno(error) === 'ENOENT') return { version: 2, accountId, latest: null, invocations: [] };
      throw new LaunchJournalError('storage');
    }
  }
  /**
   * #156: appends a finished attempt solved under the local-development profile. It never becomes the latest, and
   * one this journal already holds (adopted or its own) is left as it is: a second adoption changes nothing.
   */
  async adopt(accountId: string, entry: LaunchInvocation): Promise<boolean> {
    const parsed = launchInvocationSchema.safeParse(entry);
    if (!parsed.success || !parsed.data.adoptedFrom) throw new LaunchJournalError('conflict');
    let added = false;
    // The appended attempt is the one being changed: it stays whole in this save (recovery refuses a compacted append).
    await this.transaction(
      accountId,
      (account) => {
        if (account.invocations.some((item) => item.invocationId === entry.invocationId)) return;
        account.invocations.push(parsed.data);
        added = true;
      },
      undefined,
      entry.invocationId
    );
    return added;
  }
  async create(accountId: string, entry: LaunchInvocation): Promise<void> {
    const parsed = launchInvocationSchema.safeParse(entry);
    if (!parsed.success || parsed.data.adoptedFrom) throw new LaunchJournalError('conflict');
    await this.transaction(
      accountId,
      (account) => {
        const prior = account.invocations.find((item) => item.invocationId === entry.invocationId);
        if (prior) {
          if (!same(prior, parsed.data)) throw new LaunchJournalError('conflict');
          return; // An idempotent old start never steals `latest` from a newer invocation.
        }
        account.invocations.push(parsed.data);
        account.latest = entry.invocationId;
      },
      entry.invocationId
    );
  }
  async update(accountId: string, invocationId: string, change: (entry: LaunchInvocation) => void): Promise<void> {
    await this.transaction(
      accountId,
      (account) => {
        const entry = account.invocations.find((item) => item.invocationId === invocationId);
        if (!entry || isArchived(entry)) throw new LaunchJournalError('conflict');
        const before = structuredClone(entry);
        change(entry);
        if (!checkTransition(before, entry)) throw new LaunchJournalError('conflict');
      },
      invocationId
    );
  }
}

/** Guest journals remain in their original private namespace after a server-confirmed claim.
 * Only entries with a server workflow are associated as historical research; never replay
 * an unacknowledged request from a retired guest.
 */
export type LocalLaunchInvocation = StoredInvocation & { localAccountId: string };
export async function localLaunchHistory(
  journal: LaunchJournal,
  accountId: string,
  claimedGuests: readonly string[] = []
) {
  const entries: LocalLaunchInvocation[] = [];
  for (const localAccountId of [accountId, ...claimedGuests]) {
    const { invocations } = await journal.load(localAccountId).catch((error: unknown) => {
      if (error instanceof LaunchJournalError) error.accountId ??= localAccountId;
      throw error;
    });
    entries.push(
      ...invocations
        .filter((entry) => localAccountId === accountId || entry.workflow !== null)
        .map((entry) => ({ ...entry, localAccountId }))
    );
  }
  // Claimed guests' and adopted attempts are ordered with this machine's own by when they were started.
  return claimedGuests.length || entries.some((entry) => entry.adoptedFrom)
    ? entries.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    : entries;
}
