// The account journal exists before a target/run/workspace. It holds identities and delivery state;
// provider credentials live elsewhere, and full research bytes belong in retained artifact files.
import { constants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  idSchema,
  instantSchema,
  contentRefSchema,
  sha256Schema,
  executionReceiptSchema,
  researchProviderSchema,
  safeRelativePathSchema,
  transportLimits,
  workflowSchema,
  canonicalTransportJson,
  goRequestSchema,
  collectionRequestSchema,
  startRunRequestSchema,
  startTargetRequestSchema,
  executionInputSchema,
  researchOperations,
  artifactAuthoritySchema,
} from '@coldharvest/contracts/go-v1';
import { runBindsProblem } from '../workflow/selected.ts';
import { resolveResultsPath } from '../paths.ts';
import { harnessVersionPattern } from '../providers/types.ts';

const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;
const absolutePath = z
  .string()
  .min(1)
  .max(32768)
  .refine((s) => !s.includes('\0') && path.isAbsolute(s));
export const submittedInputSchema = z
  .strictObject({
    sequence: z.number().int().nonnegative(),
    file: safeRelativePathSchema,
    sha256: sha256Schema,
    byteLength: z.number().int().nonnegative().max(transportLimits.artifactBytes),
    receipt: executionInputSchema.nullable(),
    started: z.boolean(),
  })
  .superRefine((input, ctx) => {
    if (
      (input.started && !input.receipt) ||
      (input.receipt &&
        (input.receipt.sequence !== input.sequence ||
          input.receipt.artifact.sha256 !== input.sha256 ||
          input.receipt.artifact.byteLength !== input.byteLength))
    )
      ctx.addIssue({ code: 'custom', message: 'Provider-start requires the exact retained input acknowledgment.' });
  });
export const mutationNames = Object.keys(researchOperations).filter(
  (name) =>
    researchOperations[name as keyof typeof researchOperations].method === 'POST' &&
    !['devLogin', 'startGo', 'startCollection'].includes(name)
) as [keyof typeof researchOperations, ...(keyof typeof researchOperations)[]];
export const pendingMutationSchema = z
  .strictObject({
    key: idSchema,
    label: z.string().min(1).max(500),
    operation: z.enum(mutationNames),
    params: z.record(z.string(), z.unknown()),
    body: z.unknown(),
    state: z.enum(['pending', 'acknowledged', 'rejected']),
    response: z.unknown().nullable(),
  })
  .superRefine((entry, ctx) => {
    const operation = researchOperations[entry.operation];
    const body = operation.body.safeParse(entry.body);
    if (
      operation.method !== 'POST' ||
      !operation.params.safeParse(entry.params).success ||
      !body.success ||
      (body.data as { idempotencyKey?: string })?.idempotencyKey !== entry.key ||
      (entry.state === 'acknowledged' ? !operation.response.safeParse(entry.response).success : entry.response !== null)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Durable operations must use the accepted contract and original operation key.',
      });
  });
export const executionSchema = z
  .strictObject({
    taskId: idSchema,
    clientExecutionId: idSchema,
    provider: researchProviderSchema,
    dispatch: executionReceiptSchema.nullable(),
    state: z.enum([
      'intent',
      'authorized',
      'started',
      'returned',
      'rejected_before_execution',
      'unknown',
      'stopped',
      'interrupted',
    ]),
    providerRequestId: z.string().max(200).nullable(),
    providerSessionId: z.string().max(200).nullable(),
    outputFile: safeRelativePathSchema.nullable(),
    inputs: z.array(submittedInputSchema).optional(),
    quarantinedCapture: z.boolean().optional(),
    missingCapture: z.boolean().optional(),
    missingComputation: z.boolean().optional(),
    computation: z.strictObject({ recordSha256: sha256Schema }).optional(),
    withheldOutput: z.boolean().optional(),
    abandonedPreparation: z.boolean().optional(),
    // Private provenance of the native harness launched for this task. Absent in older
    // journals and for API executions; it never gates resume or dispatch.
    harness: z
      .strictObject({
        harness: z.enum(['codex', 'claude']),
        command: z.string().min(1).max(4096),
        path: z.string().min(1).max(4096).nullable(),
        version: z.string().regex(harnessVersionPattern),
        preparedVersion: z.string().regex(harnessVersionPattern),
        initializedVersion: z.string().regex(harnessVersionPattern).nullable(),
      })
      .optional(),
  })
  .superRefine((execution, ctx) => {
    if (execution.abandonedPreparation && (execution.state !== 'intent' || execution.dispatch))
      ctx.addIssue({ code: 'custom', message: 'Only an undispatched preparation may be abandoned.' });
    if (execution.dispatch && execution.dispatch.clientExecutionId !== execution.clientExecutionId)
      ctx.addIssue({ code: 'custom', message: 'Dispatch and local execution identities disagree.' });
    if (execution.state !== 'intent' && !execution.dispatch)
      ctx.addIssue({ code: 'custom', message: 'Execution state requires the durable dispatch receipt.' });
    if (['returned', 'interrupted'].includes(execution.state) && execution.outputFile === null)
      ctx.addIssue({ code: 'custom', message: 'Settled work must identify its retained output.' });
    if (execution.inputs?.some((input, index) => input.sequence !== index))
      ctx.addIssue({ code: 'custom', message: 'Private inputs are consecutive within the original execution.' });
  });
export const uploadSchema = z
  .strictObject({
    id: idSchema,
    taskId: idSchema,
    label: z.string().min(1).max(500).optional(),
    purpose: z.enum(['private_input', 'research_output']).optional(),
    authority: artifactAuthoritySchema.optional(),
    file: safeRelativePathSchema,
    sha256: sha256Schema,
    byteLength: z.number().int().nonnegative().max(transportLimits.artifactBytes),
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
export const invocationSchema = z
  .strictObject({
    invocationId: idSchema,
    startKey: idSchema,
    workerId: idSchema,
    createdAt: instantSchema,
    command: z.enum(['go', 'seed', 'run', 'target']),
    count: z.number().int().min(1).max(transportLimits.adminCycles).nullable(),
    cwd: absolutePath.nullable(),
    destination: absolutePath.nullable(),
    // A target's first request holds the participant's exact private text; this journal is private local storage.
    startRequest: z
      .union([goRequestSchema, collectionRequestSchema, startRunRequestSchema, startTargetRequestSchema])
      .nullable()
      .default(null),
    startRejected: z.boolean().optional(),
    workflow: workflowSchema.nullable(),
    workspace: workspaceSchema.nullable(),
    retired: z.array(z.strictObject({ workflow: workflowSchema, workspace: workspaceSchema.nullable() })).optional(),
    executions: z.array(executionSchema),
    uploads: z.array(uploadSchema),
    operations: z.array(pendingMutationSchema).optional(),
  })
  .superRefine((entry, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (entry.startRejected && (!entry.startRequest || entry.workflow)) fail('A rejected start grants no workflow.');
    if (
      entry.startRequest &&
      (entry.startRequest.invocationId !== entry.invocationId ||
        entry.startRequest.idempotencyKey !== entry.startKey ||
        (entry.workflow === null && entry.startRequest.workerId !== entry.workerId) ||
        (entry.command === 'seed'
          ? !('count' in entry.startRequest) || entry.startRequest.count !== entry.count
          : 'count' in entry.startRequest) ||
        (entry.command === 'run') !== 'problem' in entry.startRequest ||
        (entry.command === 'target') !== 'text' in entry.startRequest)
    )
      fail('The saved first request must bind this invocation exactly.');
    if ((entry.command === 'seed') !== (entry.count !== null)) fail('Only seed has a cycle count.');
    if (entry.command !== 'seed' && entry.cwd === null && entry.destination === null)
      fail('An unavailable invocation directory requires an explicit absolute destination.');
    if (entry.command === 'seed' && entry.workflow && entry.workflow.cycles.allowed !== entry.count)
      fail('Collection retains the exact authorized cycle count.');
    if (entry.command === 'seed' && (entry.destination !== null || entry.workspace !== null))
      fail('Collection does not create a solve workspace.');
    if (
      entry.workflow &&
      (entry.workflow.invocationId !== entry.invocationId || entry.workflow.command !== entry.command)
    )
      fail('The workflow must belong to this invocation.');
    if (
      entry.workflow &&
      entry.startRequest &&
      'problem' in entry.startRequest &&
      !runBindsProblem(entry.startRequest.problem, entry.workflow)
    )
      fail('A run workflow is bound to exactly the problem its first request named.');
    if (entry.workspace && (!entry.workflow?.targetCard || !entry.workflow.runId))
      fail('Workspace planning follows a real novelty pass and run.');
    if (entry.workspace && entry.destination !== null && entry.workspace.path !== entry.destination) {
      const replacement =
        entry.workflow?.runId &&
        entry.workflow.targetCard &&
        entry.retired?.some((prior) => prior.workspace?.path === entry.destination) &&
        entry.workspace.path ===
          path.join(
            path.dirname(entry.destination),
            `coldharvest-${entry.workflow.targetCard.problemNo}-${entry.workflow.runId.slice(0, 8)}`
          );
      if (!replacement) fail('Only a retired supplied destination may select its deterministic replacement sibling.');
    }
    for (const keys of [entry.executions.map((v) => v.clientExecutionId), entry.uploads.map((v) => v.id)])
      if (new Set(keys).size !== keys.length) fail('Journal identities must be unique.');
    if (new Set(entry.operations?.map((value) => value.key)).size !== (entry.operations?.length ?? 0))
      fail('Operation keys must be unique.');
    // The durable failure intent and provider-start marker are written under the
    // same journal lock. Whichever wins prevents the other, even if a worker was
    // suspended after checking its lease or recovery read an older projection.
    for (const operation of entry.operations ?? []) {
      if (operation.operation !== 'failure' || operation.state === 'rejected') continue;
      const parsed = researchOperations.failure.body.safeParse(operation.body);
      if (!parsed.success || parsed.data.observation.adapter !== 'client-pre-dispatch') continue;
      const execution = entry.executions.find((value) => value.dispatch?.executionId === parsed.data.executionId);
      if (
        execution &&
        (!['authorized', 'rejected_before_execution'].includes(execution.state) ||
          execution.inputs?.some((input) => input.started))
      )
        fail('A provider-start marker and a client pre-dispatch failure are mutually exclusive.');
    }
  });
const accountSchema = z
  .strictObject({
    version: z.literal(1),
    accountId: idSchema,
    latest: idSchema.nullable(),
    invocations: z.array(invocationSchema),
  })
  .superRefine((account, ctx) => {
    const ids = account.invocations.map((entry) => entry.invocationId);
    if (
      new Set(ids).size !== ids.length ||
      (account.latest === null ? ids.length !== 0 : !ids.includes(account.latest))
    )
      ctx.addIssue({ code: 'custom', message: 'Latest must name an existing unique invocation.' });
  });
export type Invocation = z.infer<typeof invocationSchema>;
export type AccountJournal = z.infer<typeof accountSchema>;
export class JournalError extends Error {
  readonly reason: 'corrupt' | 'unsafe' | 'busy' | 'conflict' | 'storage';
  constructor(reason: JournalError['reason']) {
    super(`Local journal ${reason}. Existing records were preserved; reconcile this account before starting work.`);
    this.reason = reason;
  }
}

export function journalRoot(env: Readonly<NodeJS.ProcessEnv>): string {
  const state = env.XDG_STATE_HOME;
  const base = state && path.isAbsolute(state) ? state : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'coldharvest', 'local-development', 'journals');
}

export function newInvocation(
  command: { kind: 'go'; path: string | null } | { kind: 'seed'; count: number } | { kind: 'run' } | { kind: 'target' },
  cwd: string | null
): Invocation {
  return invocationSchema.parse({
    invocationId: randomUUID(),
    startKey: randomUUID(),
    workerId: randomUUID(),
    createdAt: new Date().toISOString(),
    command: command.kind,
    count: command.kind === 'seed' ? command.count : null,
    cwd,
    destination:
      command.kind === 'go' && command.path !== null
        ? path.isAbsolute(command.path)
          ? path.resolve(command.path)
          : cwd !== null
            ? resolveResultsPath(cwd, command.path)
            : null
        : null,
    startRequest: null,
    workflow: null,
    workspace: null,
    executions: [],
    uploads: [],
  });
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}
function privateFile(stat: Stats): boolean {
  return (
    stat.isFile() &&
    // An opened old inode has zero links after an atomic replacement. Its complete bytes remain
    // a valid snapshot; multiple links still indicate unsafe shared mutable storage.
    stat.nlink <= 1 &&
    (process.platform === 'win32' || ((stat.mode & 0o077) === 0 && stat.uid === process.getuid?.()))
  );
}
async function privateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  // Ancestors may be legitimate system/user aliases (for example /var on macOS).
  // The journal directory itself must be a private owned directory, never a symlink.
  const info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
  )
    throw new JournalError('unsafe');
}

// Injectable filesystem primitives permit actual disk/rename failure tests without touching user data.
export interface JournalIO {
  rename: typeof fs.rename;
  open: typeof fs.open;
  unlink: typeof fs.unlink;
}
export class Journal {
  readonly root: string;
  private readonly io: JournalIO;
  private readonly pending = new Map<string, Promise<void>>();
  constructor(root: string, io: Partial<JournalIO> = {}) {
    this.root = root;
    this.io = { rename: fs.rename, open: fs.open, unlink: fs.unlink, ...io };
  }

  private file(accountId: string): string {
    if (!idSchema.safeParse(accountId).success) throw new JournalError('unsafe');
    return path.join(this.root, `${accountId}.json`);
  }

  async load(accountId: string): Promise<AccountJournal> {
    const file = this.file(accountId);
    try {
      await privateDirectory(this.root);
      const handle = await this.io.open(
        file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      );
      try {
        const info = await handle.stat();
        if (!privateFile(info)) throw new JournalError('unsafe');
        if (info.size > MAX_JOURNAL_BYTES) throw new JournalError('corrupt');
        const bytes = await handle.readFile();
        if (bytes.length > MAX_JOURNAL_BYTES) throw new JournalError('corrupt');
        const parsed = accountSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        if (!parsed.success || parsed.data.accountId !== accountId) throw new JournalError('corrupt');
        return parsed.data;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (errno(error) === 'ENOENT') return { version: 1, accountId, latest: null, invocations: [] };
      if (error instanceof JournalError) throw error;
      throw new JournalError(error instanceof SyntaxError || error instanceof TypeError ? 'corrupt' : 'storage');
    }
  }

  async latest(accountId: string): Promise<Invocation | null> {
    const account = await this.load(accountId);
    return account.invocations.find((entry) => entry.invocationId === account.latest) ?? null;
  }

  private async transaction(accountId: string, change: (account: AccountJournal) => void): Promise<void> {
    // Independent provider callbacks share one Journal instance. Queue that instance's writes;
    // Other instances wait briefly for the exclusive lock, before any transaction starts.
    const prior = this.pending.get(accountId) ?? Promise.resolve();
    const work = prior.then(() => this.commit(accountId, change));
    const settled = work.catch(() => {});
    this.pending.set(accountId, settled);
    try {
      await work;
    } catch (error) {
      if (error instanceof JournalError) throw error;
      // Includes directory preparation and cleanup after rename. A storage error is deliberately
      // not evidence that no commit occurred: recovery must reread before any dispatch decision.
      throw new JournalError('storage');
    } finally {
      if (this.pending.get(accountId) === settled) this.pending.delete(accountId);
    }
  }

  private async commit(accountId: string, change: (account: AccountJournal) => void): Promise<void> {
    const file = this.file(accountId);
    await privateDirectory(this.root);
    const lock = `${file}.lock`;
    let held: fs.FileHandle;
    const until = performance.now() + 2000;
    for (;;) {
      try {
        held = await fs.open(lock, 'wx', 0o600);
        break;
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw new JournalError('storage');
        const remaining = until - performance.now();
        if (remaining <= 0) throw new JournalError('busy');
        // Only acquisition is retryable. Once acquired, the callback/rename/flush
        // run exactly once, and an uncertain commit is never retried here.
        await delay(Math.min(25, remaining));
      }
    }
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await held.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
      await held.sync();
      const pending = await fs.readdir(this.root);
      if (pending.some((name) => name.startsWith(`${accountId}.json.`) && name.endsWith('.tmp')))
        throw new JournalError('storage'); // Retain a failed commit for explicit reconciliation.
      const account = await this.load(accountId);
      change(account);
      const validated = accountSchema.safeParse(account);
      if (!validated.success) throw new JournalError('conflict');
      const bytes = Buffer.from(JSON.stringify(validated.data));
      if (bytes.length > MAX_JOURNAL_BYTES) throw new JournalError('storage');
      const staged = await fs.open(temporary, 'wx', 0o600);
      try {
        await staged.writeFile(bytes);
        await staged.sync();
      } finally {
        await staged.close();
      }
      // Replacing the whole account atomically publishes both the new record and its latest pointer.
      // On a directory-sync failure the rename may already have succeeded: callers must reread,
      // never infer that an exception permits repeating a provider dispatch or discarding evidence.
      await this.io.rename(temporary, file);
      if (process.platform !== 'win32') {
        const directory = await fs.open(this.root, constants.O_RDONLY);
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } catch (error) {
      if (error instanceof JournalError) throw error;
      throw new JournalError('storage');
    } finally {
      // A failed staged write can contain otherwise-unrecorded returned work. Preserve it;
      // subsequent mutations fail closed until recovery reconciles it with the committed account.
      await held.close();
      await this.io.unlink(lock);
    }
  }

  async create(accountId: string, entry: Invocation): Promise<void> {
    const parsed = invocationSchema.safeParse(entry);
    if (!parsed.success) throw new JournalError('conflict');
    await this.transaction(accountId, (account) => {
      const prior = account.invocations.find((item) => item.invocationId === entry.invocationId);
      if (prior) {
        if (JSON.stringify(prior) !== JSON.stringify(parsed.data)) throw new JournalError('conflict');
        return; // An idempotent old start never steals latest from a newer invocation.
      }
      account.invocations.push(parsed.data);
      account.latest = entry.invocationId;
    });
  }

  async selectLatest(accountId: string, invocationId: string, expected: string | null): Promise<boolean> {
    let selected = false;
    await this.transaction(accountId, (account) => {
      if (account.latest !== expected) return;
      if (!account.invocations.some((entry) => entry.invocationId === invocationId)) throw new JournalError('conflict');
      account.latest = invocationId;
      selected = true;
    });
    return selected;
  }

  async update(accountId: string, invocationId: string, change: (entry: Invocation) => void): Promise<void> {
    await this.transaction(accountId, (account) => {
      const entry = account.invocations.find((item) => item.invocationId === invocationId);
      if (!entry) throw new JournalError('conflict');
      const before = structuredClone(entry);
      change(entry);
      if (before.startRejected && !entry.startRejected) throw new JournalError('conflict');
      for (const key of ['invocationId', 'startKey', 'createdAt', 'command', 'count', 'cwd', 'destination'] as const)
        if (before[key] !== entry[key]) throw new JournalError('conflict');
      if (
        before.startRequest &&
        canonicalTransportJson(before.startRequest) !== canonicalTransportJson(entry.startRequest)
      )
        throw new JournalError('conflict');
      if (
        before.workflow &&
        (entry.workflow?.id !== before.workflow.id ||
          entry.workflow.revision < before.workflow.revision ||
          JSON.stringify(entry.workflow.plan) !== JSON.stringify(before.workflow.plan))
      )
        throw new JournalError('conflict');
      const retired = !!before.workflow?.runId && entry.workflow?.runId !== before.workflow.runId;
      if (retired) {
        const old = before.workflow!;
        if (
          !entry.workflow ||
          entry.workflow.revision <= old.revision ||
          old.results.length ||
          old.tasks.some((task) => task.kind === 'solve' && task.execution)
        )
          throw new JournalError('conflict');
        (entry.retired ??= []).push({ workflow: old, workspace: before.workspace });
        entry.workspace = null;
      }
      // Historical run/workspace records are append-only, including retired pre-solve work.
      if (
        canonicalTransportJson(entry.retired?.slice(0, before.retired?.length ?? 0) ?? []) !==
          canonicalTransportJson(before.retired ?? []) ||
        (entry.retired?.length ?? 0) !== (before.retired?.length ?? 0) + (retired ? 1 : 0)
      )
        throw new JournalError('conflict');
      if (before.workflow && entry.workflow) {
        const old = before.workflow;
        const next = entry.workflow;
        // The service computes recovery on reads. An expired waiting lease is projected
        // as null without a revision write; neither projection grants dispatch permission.
        // Current novelty standing is a read projection with an independent assessment head.
        // ResearchSession serializes its refreshes; it cannot advance workflow state or allowances.
        const { noveltyStanding: _standing, ...nextState } = next;
        const comparable = {
          ...nextState,
          ...(old.noveltyStanding === undefined ? {} : { noveltyStanding: old.noveltyStanding }),
          recovery: old.recovery,
          lease: old.status === 'awaiting_search_continue' && old.lease && next.lease === null ? old.lease : next.lease,
        };
        if (
          (next.revision === old.revision && canonicalTransportJson(comparable) !== canonicalTransportJson(old)) ||
          next.cycles.allowed < old.cycles.allowed ||
          next.cycles.consumed < old.cycles.consumed ||
          (!retired &&
            old.targetCard &&
            canonicalTransportJson(next.targetCard) !== canonicalTransportJson(old.targetCard)) ||
          old.results.some((result) => {
            const saved = next.results.find((value) => value.id === result.id);
            return (
              !saved ||
              saved.taskId !== result.taskId ||
              saved.kind !== result.kind ||
              saved.snapshotId !== result.snapshotId
            );
          })
        )
          throw new JournalError('conflict');
      }
      if (
        before.workspace &&
        !retired &&
        (!entry.workspace ||
          entry.workspace.path !== before.workspace.path ||
          (before.workspace.creationId !== undefined && entry.workspace.creationId !== before.workspace.creationId) ||
          (before.workspace.state === 'created' && entry.workspace.state !== 'created'))
      )
        throw new JournalError('conflict');
      for (const old of before.executions) {
        const next = entry.executions.find((v) => v.clientExecutionId === old.clientExecutionId);
        if (
          !next ||
          next.taskId !== old.taskId ||
          next.provider !== old.provider ||
          (old.abandonedPreparation && !next.abandonedPreparation) ||
          (old.dispatch && JSON.stringify(next.dispatch) !== JSON.stringify(old.dispatch)) ||
          (old.providerRequestId !== null && next.providerRequestId !== old.providerRequestId) ||
          (old.providerSessionId !== null && next.providerSessionId !== old.providerSessionId) ||
          !allowedExecutionTransition(old.state, next.state) ||
          (old.outputFile && next.outputFile !== old.outputFile) ||
          (old.computation &&
            (!next.computation ||
              canonicalTransportJson(next.computation) !== canonicalTransportJson(old.computation))) ||
          (old.withheldOutput && !next.withheldOutput)
        )
          throw new JournalError('conflict');
        for (const input of old.inputs ?? []) {
          const saved = next.inputs?.[input.sequence];
          if (
            !saved ||
            saved.file !== input.file ||
            saved.sha256 !== input.sha256 ||
            saved.byteLength !== input.byteLength ||
            (input.receipt && canonicalTransportJson(input.receipt) !== canonicalTransportJson(saved.receipt)) ||
            (input.started && !saved.started)
          )
            throw new JournalError('conflict');
        }
      }
      for (const old of before.operations ?? []) {
        const saved = entry.operations?.find((value) => value.key === old.key);
        if (
          !saved ||
          saved.label !== old.label ||
          saved.operation !== old.operation ||
          canonicalTransportJson(saved.params) !== canonicalTransportJson(old.params) ||
          canonicalTransportJson(saved.body) !== canonicalTransportJson(old.body) ||
          (old.state !== 'pending' && canonicalTransportJson(saved) !== canonicalTransportJson(old))
        )
          throw new JournalError('conflict');
      }
      for (const old of before.uploads) {
        const next = entry.uploads.find((v) => v.id === old.id);
        if (
          !next ||
          next.taskId !== old.taskId ||
          next.file !== old.file ||
          next.label !== old.label ||
          next.purpose !== old.purpose ||
          (old.authority !== undefined &&
            canonicalTransportJson(next.authority) !== canonicalTransportJson(old.authority)) ||
          next.sha256 !== old.sha256 ||
          next.byteLength !== old.byteLength ||
          (old.artifact && JSON.stringify(next.artifact) !== JSON.stringify(old.artifact)) ||
          next.acknowledgedBytes < old.acknowledgedBytes ||
          (old.finalized && !next.finalized)
        )
          throw new JournalError('conflict');
      }
    });
  }
}

function allowedExecutionTransition(from: z.infer<typeof executionSchema>['state'], to: typeof from): boolean {
  if (from === to) return true;
  // A genuinely safe retry gets a new clientExecutionId inside the original server task/slot.
  const transitions: Record<typeof from, readonly (typeof from)[]> = {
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
