import { exportComputation, ExportInventoryError, readableCaptures } from './export-computation.ts';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  canonicalTransportJson,
  idSchema,
  safeRelativePathSchema,
  transportPathKey,
  transportBytesDigest,
} from '@coldharvest/contracts/go-v1';
import { ResearchSession } from '../workflow/session.ts';
import { JournalError } from './journal.ts';
import { ServiceError } from '../service/messages.ts';
import { TransportError } from '../http.ts';
import { EvidenceTransfer } from '../workflow/transfer.ts';
import { syncDirectory } from './evidence.ts';
import { publishImmutable, settlePublishedFile, ImmutableFileError, isStagedFile } from './atomic-file.ts';

export class WorkspaceError extends Error {
  readonly reason:
    | 'conflict'
    | 'unsafe'
    | 'missing'
    | 'moved'
    | 'account'
    | 'not_ready'
    | 'ambiguous'
    | 'storage'
    | 'publication_locked'
    | 'parent_missing';
  constructor(reason: WorkspaceError['reason'], lockPid?: number) {
    super(
      {
        conflict:
          'The results path contains different files. Preserve them and resolve the path conflict without overwriting these files.',
        unsafe:
          'The results path contains a link or unsafe file. Restore ordinary owned directories before continuing research.',
        parent_missing:
          'The results parent directory is missing. Create it or choose an existing parent before starting research.',
        missing:
          'The saved workspace is missing. Restore it to its recorded path or explicitly reconstruct it from retained evidence.',
        moved: 'The workspace was moved. Restore its recorded path before resuming.',
        account: 'This workspace belongs to another account or invocation.',
        not_ready: 'A workspace requires a completed prior-resolution screen and a run.',
        ambiguous:
          'Several invocations record this missing workspace path. Restore the intended .ch/manifest.json to select its history.',
        storage:
          'Workspace storage failed. Existing files and incomplete staging files were preserved; restore storage access and retry sync.',
        publication_locked: `Novelty export is blocked by .ch/novelty/publication.lock${lockPid === undefined ? '' : ` (recorded process ${lockPid})`}. Confirm that its writer has stopped before removing only this lock, then retry sync. Research files are preserved.`,
      }[reason]
    );
    this.reason = reason;
  }
}
const manifestSchema = z.strictObject({
  version: z.literal(1),
  accountId: idSchema,
  invocationId: idSchema,
  workflowId: idSchema,
  runId: idSchema,
  path: z.string().refine(path.isAbsolute),
});
type Manifest = z.infer<typeof manifestSchema>;
async function directory(directory: string) {
  const info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.platform !== 'win32' && info.uid !== process.getuid?.() && info.uid !== 0)
  )
    throw new WorkspaceError('unsafe');
}
async function ancestors(destination: string) {
  try {
    const root = path.parse(destination).root;
    let current = root;
    await directory(current);
    for (const part of path.relative(root, destination).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      await directory(current);
    }
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'storage');
  }
}
async function readFile(file: string, max: number) {
  await settlePublishedFile(path.dirname(file), path.basename(file));
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > max ||
      (process.platform !== 'win32' && info.uid !== process.getuid?.())
    )
      throw new WorkspaceError('unsafe');
    const bytes = await handle.readFile();
    if (bytes.length > max) throw new WorkspaceError('unsafe');
    return bytes;
  } finally {
    await handle.close();
  }
}
async function exclusive(file: string, bytes: Buffer) {
  try {
    await publishImmutable(path.dirname(file), path.basename(file), bytes);
  } catch (error) {
    throw new WorkspaceError(error instanceof ImmutableFileError ? error.reason : 'storage');
  }
}
export class Workspace {
  readonly root: string;
  private readonly manifest: Manifest;
  private constructor(manifest: Manifest) {
    this.manifest = manifest;
    this.root = manifest.path;
  }
  get invocationId() {
    return this.manifest.invocationId;
  }
  get workflowId() {
    return this.manifest.workflowId;
  }
  get runId() {
    return this.manifest.runId;
  }
  static async checkParent(parent: string): Promise<void> {
    try {
      await ancestors(parent);
      await fs.access(parent, constants.W_OK | constants.X_OK);
    } catch (error) {
      if (error instanceof WorkspaceError) {
        if (error.reason === 'missing') throw new WorkspaceError('parent_missing');
        throw error;
      }
      throw new WorkspaceError('storage');
    }
  }
  static async checkDestination(destination: string): Promise<void> {
    // Advisory read-only check before paid research. Creation still checks again
    // after novelty because another process can change the path in the meantime.
    try {
      await Workspace.checkParent(path.dirname(destination));
    } catch (error) {
      if (error instanceof WorkspaceError && error.reason === 'missing') throw new WorkspaceError('parent_missing');
      throw error;
    }
    try {
      await directory(destination);
      await fs.access(destination, constants.W_OK | constants.X_OK);
      if ((await fs.readdir(destination)).length) throw new WorkspaceError('conflict');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError('storage');
    }
  }
  static async open(root: string, accountId: string, invocationId?: string) {
    root = path.resolve(root);
    try {
      await ancestors(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WorkspaceError('missing');
      throw error;
    }
    let manifest: Manifest;
    try {
      await directory(path.join(root, '.ch'));
      manifest = manifestSchema.parse(
        JSON.parse((await readFile(path.join(root, '.ch', 'manifest.json'), 16384)).toString())
      );
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WorkspaceError('missing');
      throw new WorkspaceError('unsafe');
    }
    if (manifest.accountId !== accountId || (invocationId !== undefined && manifest.invocationId !== invocationId))
      throw new WorkspaceError('account');
    if (manifest.path !== root) throw new WorkspaceError('moved');
    return new Workspace(manifest);
  }
  static async create(session: ResearchSession, reconstruct = false, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const entry = await session.entry(),
      workflow = entry.workflow;
    // go and go-v1.7 selected attempts (run/target) get one workspace per run after a screen pass.
    if (entry.command === 'seed' || !workflow?.runId || !workflow.targetCard) throw new WorkspaceError('not_ready');
    if (!entry.workspace && !entry.destination && entry.cwd === null) throw new WorkspaceError('not_ready');
    const destination =
      entry.workspace?.path ??
      (entry.destination && !entry.retired?.some((prior) => prior.workspace?.path === entry.destination)
        ? entry.destination
        : null) ??
      (entry.destination
        ? path.join(
            path.dirname(entry.destination),
            `coldharvest-${workflow.targetCard.problemNo}-${workflow.runId.slice(0, 8)}`
          )
        : null) ??
      path.join(entry.cwd!, `coldharvest-${workflow.targetCard.problemNo}-${workflow.runId.slice(0, 8)}`);
    if (entry.workspace?.state === 'created' && !reconstruct) {
      const existing = await Workspace.open(destination, session.accountId, session.invocationId);
      if (existing.manifest.workflowId !== workflow.id || existing.manifest.runId !== workflow.runId)
        throw new WorkspaceError('account');
      return existing;
    }
    if (!entry.workspace)
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        value.workspace = { path: destination, state: 'planned' };
      });
    // Never create missing ancestor directories or follow a selected path through links.
    await ancestors(path.dirname(destination));
    signal?.throwIfAborted();
    try {
      await fs.mkdir(destination, { mode: 0o700 });
      await syncDirectory(path.dirname(destination));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WorkspaceError('storage');
    }
    await directory(destination);
    const names = await fs.readdir(destination);
    let workspace: Workspace | undefined;
    if (names.length) {
      // Prefer the manifest; an interrupted creation may have only its durable journal claim.
      try {
        workspace = await Workspace.open(destination, session.accountId, session.invocationId);
      } catch (error) {
        if (!(error instanceof WorkspaceError) || error.reason !== 'missing') throw error;
        // Only a prior durable claim, recorded after observing an empty destination, permits
        // finishing creation. Unknown files or another application's .ch remain untouched.
        const claim = (await session.entry()).workspace?.creationId;
        if (!claim || names.some((name) => name !== '.ch')) throw new WorkspaceError('conflict');
        await directory(path.join(destination, '.ch'));
        if ((await fs.readdir(path.join(destination, '.ch'))).some((name) => !isStagedFile(name, 'manifest.json')))
          throw new WorkspaceError('conflict');
      }
    }
    if (!workspace) {
      signal?.throwIfAborted();
      if (!(await session.entry()).workspace?.creationId)
        await session.journal.update(session.accountId, session.invocationId, (value) => {
          value.workspace!.creationId = randomUUID();
        });
      const manifest: Manifest = {
        version: 1,
        accountId: session.accountId,
        invocationId: session.invocationId,
        workflowId: workflow.id,
        runId: workflow.runId,
        path: destination,
      };
      try {
        await fs.mkdir(path.join(destination, '.ch'), { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WorkspaceError('storage');
      }
      await directory(path.join(destination, '.ch'));
      signal?.throwIfAborted();
      await exclusive(path.join(destination, '.ch', 'manifest.json'), Buffer.from(canonicalTransportJson(manifest)));
      await syncDirectory(destination);
      workspace = new Workspace(manifest);
    }
    if (workspace.manifest.workflowId !== workflow.id || workspace.manifest.runId !== workflow.runId)
      throw new WorkspaceError('account');
    await session.journal.update(session.accountId, session.invocationId, (value) => {
      value.workspace!.state = 'created';
    });
    signal?.throwIfAborted();
    return workspace;
  }
  async publish(
    transfer: EvidenceTransfer,
    inventory: Awaited<ReturnType<EvidenceTransfer['recover']>>,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    await Workspace.open(this.root, transfer.session.accountId, transfer.session.invocationId);
    if (inventory.workflowId !== this.manifest.workflowId) throw new WorkspaceError('account');
    const entry = await transfer.session.entry();
    const scope = [entry.workflow, ...(entry.retired ?? []).map((prior) => prior.workflow)].find(
      (workflow) => workflow?.runId === this.manifest.runId
    );
    if (!scope) throw new WorkspaceError('account');
    let taskIds: Set<string> | undefined;
    if (entry.retired?.length) {
      taskIds = new Set();
      const ids = new Set([
        ...inventory.snapshots.map((snapshot) => snapshot.taskId),
        ...inventory.entries
          .filter((item) => item.kind !== 'snapshot' && item.purpose === 'research_output')
          .map((item) => item.taskId),
      ]);
      for (const id of ids) {
        const task = await transfer.session.currentTask(id, signal ?? new AbortController().signal);
        if (
          task.runId === this.manifest.runId ||
          (task.runId === null &&
            task.problemVersionId !== null &&
            task.problemVersionId === scope.targetCard?.versionId)
        )
          taskIds.add(id);
      }
    }
    // The private inventory remains complete across the invocation. A public
    // workspace for a retired run must never acquire a later run's evidence.
    const snapshots = inventory.snapshots.filter((snapshot) => !taskIds || taskIds.has(snapshot.taskId));
    const entries = inventory.entries.filter((item) => !taskIds || taskIds.has(item.taskId));
    let computation;
    try {
      computation = await exportComputation(transfer, { ...inventory, entries, snapshots });
    } catch (error) {
      throw new WorkspaceError(error instanceof ExportInventoryError ? 'conflict' : 'storage');
    }
    const publications: {
      relativePath: string;
      logicalPath: string;
      taskId: string;
      classification: string;
      artifact: { id: string; sha256: string; byteLength: number };
      logical: Record<string, unknown>;
      snapshot: boolean;
      // A readable named copy (issue 28 B06): always written at its own path, never coalesced away.
      named?: boolean;
    }[] = [];
    const withheldArtifacts = new Set<string>();
    const controlled = (relativePath: string) =>
      relativePath
        .split('/')
        .some((part) => part.startsWith('.') || /^(AGENTS(?:\.override)?|CLAUDE(?:\.local)?)\.md$/i.test(part));
    for (const snapshot of snapshots)
      for (const entry of snapshot.manifest.entries) {
        safeRelativePathSchema.parse(entry.relativePath);
        if (controlled(entry.relativePath)) withheldArtifacts.add(entry.artifact.id);
      }
    for (const snapshot of snapshots) {
      for (const entry of snapshot.manifest.entries) {
        if (withheldArtifacts.has(entry.artifact.id)) continue;
        publications.push({
          relativePath: `research/${snapshot.taskId}/snapshots/${snapshot.snapshotId}/${entry.relativePath}`,
          logicalPath: `research/${snapshot.taskId}/snapshots/${snapshot.snapshotId}/${entry.relativePath}`,
          taskId: snapshot.taskId,
          classification: 'research',
          snapshot: true,
          logical: { kind: 'snapshot', snapshotId: snapshot.snapshotId, provenance: entry.provenance ?? null },
          artifact: entry.artifact,
        });
      }
    }
    const snapshotArtifacts = new Set(
      snapshots.flatMap((snapshot) => snapshot.manifest.entries.map((entry) => entry.artifact.id))
    );
    for (const entry of entries) {
      if (entry.kind === 'snapshot' || entry.purpose !== 'research_output' || withheldArtifacts.has(entry.artifact.id))
        continue;
      const captures = (computation.captures.get(entry.artifact.id) ?? []).filter(
        (capture) => capture.taskId === entry.taskId
      );
      const classification =
        captures.length && captures.every((capture) => capture.root === 'runtime')
          ? 'runtime'
          : snapshotArtifacts.has(entry.artifact.id) ||
              (captures.length && captures.every((capture) => capture.root === 'research'))
            ? 'research'
            : 'unclassified';
      const logicalPath = `research/${entry.taskId}/artifacts/${entry.artifact.id}`;
      let relativePath =
        classification === 'runtime' ? `runtime/${entry.taskId}/artifacts/${entry.artifact.id}` : logicalPath;
      // A previous export's ordinary path remains immutable, even after classification improves.
      if (relativePath !== logicalPath) {
        const existing = await fs.lstat(path.join(this.root, logicalPath)).catch((error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw new WorkspaceError('storage');
        });
        if (existing) relativePath = logicalPath;
      }
      publications.push({
        relativePath,
        logicalPath,
        taskId: entry.taskId,
        classification,
        artifact: entry.artifact,
        snapshot: false,
        logical: { kind: entry.kind, sequence: entry.sequence, executionId: entry.executionId, captures },
      });
    }
    // Issue 28 B06: readable copies of public computation captures under their original paths, separated
    // from accepted results. When the service accepted the execution's returned result, captures outside
    // its snapshot are `captured/` (retained, not part of the result); otherwise they are `recovered/`,
    // unaccepted file evidence. Neither label manufactures a result from a filename. Private originals
    // remain in the account archive. A content-addressed status file beside each folder states what it is,
    // so a later inventory can add a new status file but never conflicts with an earlier one.
    const statuses: { relativePath: string; bytes: Buffer }[] = [];
    for (const execution of computation.executions) {
      const snapshotIds = new Set(
        entries
          .filter(
            (item) =>
              item.kind === 'snapshot' && item.executionId === execution.executionId && item.taskId === execution.taskId
          )
          .map((item) => (item as { snapshotId: string }).snapshotId)
      );
      const selected = new Set(
        snapshots
          .filter((snapshot) => snapshotIds.has(snapshot.snapshotId))
          .flatMap((snapshot) =>
            snapshot.manifest.entries.map((item) => {
              const bound = item.provenance as { computationLog?: { id: string }; path?: string } | undefined;
              return bound?.computationLog && bound.path
                ? `bind:${bound.computationLog.id}:${bound.path}`
                : `bytes:${item.artifact.sha256}:${item.artifact.byteLength}`;
            })
          )
      );
      const view = readableCaptures(execution, execution.accepted ? selected : new Set(), controlled);
      const folder = execution.accepted ? 'captured' : 'recovered';
      const listed: string[] = [];
      let withheld = view.withheld;
      for (const file of view.named) {
        if (withheldArtifacts.has(file.artifact.id)) {
          withheld++;
          continue;
        }
        const relativePath = `${file.top}/${execution.taskId}/${folder}/${execution.executionId}/${file.path}`;
        publications.push({
          relativePath,
          logicalPath: relativePath,
          taskId: execution.taskId,
          classification: file.top,
          snapshot: false,
          named: true,
          artifact: file.artifact,
          logical: {
            kind: execution.accepted ? 'retained_capture' : 'recovered_capture',
            executionId: execution.executionId,
            capturePath: file.path,
            provenance: file.provenance,
          },
        });
        listed.push(
          `  ${relativePath}: ${file.artifact.byteLength} bytes; SHA-256 ${file.artifact.sha256}; ${file.top} root` +
            (file.provenance.transformation !== 'none'
              ? `; public derivative of private original SHA-256 ${file.provenance.original.sha256}`
              : '')
        );
      }
      const accounting = execution.fileAccounting;
      const omitted = execution.omittedFiles;
      const bytes = Buffer.from(
        [
          execution.accepted
            ? 'ColdHarvest retained capture outside the accepted result.'
            : 'ColdHarvest recovered research evidence. NOT an accepted result.',
          `Task ${execution.taskId}; execution ${execution.executionId}.`,
          `Public computation log: artifact ${execution.log.id}; SHA-256 ${execution.log.sha256}.`,
          execution.accepted
            ? "The service accepted this execution's returned result; any files it selected are under the snapshots directory. The files listed here were captured but not selected, so they are not part of that result."
            : 'The service holds no accepted returned result for this execution. These are final-capture copies of files it left in its writable directories. They are not a provider result, a proof or a verified claim, and they do not mean the provider finished. A later export may list the same execution under captured/ if a result is accepted afterwards.',
          'Final capture does not certify which file bytes executed.',
          accounting
            ? `Final capture: ${accounting.capture.enumeratedFiles} entries enumerated (${accounting.capture.complete ? 'complete' : `incomplete; ${accounting.capture.gaps} gaps`}); live peak ${accounting.livePeak ? `at least ${accounting.livePeak.files} (${accounting.livePeak.complete ? 'complete inventory' : 'lower bound'})` : 'unavailable'}.`
            : 'File accounting is unavailable for this legacy log; completeness is unknown.',
          `Omitted from the public log: ${omitted.unsafePath} unsafe or unreadable, ${omitted.fileLimit} over the file limit, ${omitted.sizeLimit} oversized. Computational coverage may be incomplete; check the files themselves for incomplete records.`,
          `Here: ${listed.length} readable files; ${view.inResult} in the accepted result; ${withheld} withheld controlled names; ${view.unnamed} without a readable path because another capture uses that name as a directory; ${view.legacy} legacy captures without provenance. Every capture also keeps its artifact-ID file; see the export index for all logical paths and output records.`,
          "Private originals and raw provider captures remain in this account's archive.",
          'Files:',
          ...(listed.length ? listed : ['  (none)']),
          '',
        ].join('\n')
      );
      const name = `${execution.executionId}-${(await transportBytesDigest(bytes)).slice(0, 16)}.status.txt`;
      for (const top of new Set(['research', ...view.named.map((file) => file.top)]))
        statuses.push({ relativePath: `${top}/${execution.taskId}/${folder}/${name}`, bytes });
    }
    const unique = new Map<string, (typeof publications)[number]>();
    for (const entry of publications) {
      // The server's 1024-character bound applies to the original snapshot path; the
      // controlled workspace/task/snapshot prefix must not shorten that supported path.
      for (const segment of entry.relativePath.split('/')) safeRelativePathSchema.parse(segment);
      if (controlled(entry.relativePath)) throw new WorkspaceError('unsafe');
      const key = transportPathKey(entry.relativePath),
        old = unique.get(key);
      if (old && canonicalTransportJson(old.artifact) !== canonicalTransportJson(entry.artifact))
        throw new WorkspaceError('conflict');
      if (!old) unique.set(key, entry);
    }
    const canonical = new Map<string, string>();
    const physicalPaths = new Map<string, string>();
    const written = new Set<string>();
    for (const entry of unique.values()) {
      signal?.throwIfAborted();
      const file = inventory.files[entry.artifact.id];
      if (!file || file.sha256 !== entry.artifact.sha256 || file.byteLength !== entry.artifact.byteLength)
        throw new WorkspaceError('conflict');
      const bytes = await transfer.store.read(file);
      signal?.throwIfAborted();
      if ((await transportBytesDigest(bytes)) !== entry.artifact.sha256) throw new WorkspaceError('conflict');
      const identity = `${entry.taskId}:${entry.classification}:${entry.artifact.sha256}:${entry.artifact.byteLength}`;
      const previous = canonical.get(identity);
      const existing = await fs.lstat(path.join(this.root, entry.relativePath)).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new WorkspaceError('storage');
      });
      const destination = !entry.snapshot && !entry.named && !existing && previous ? previous : entry.relativePath;
      if (destination === entry.relativePath) await this.writeExportFile(destination, bytes);
      physicalPaths.set(transportPathKey(entry.relativePath), destination);
      canonical.set(identity, previous ?? destination);
      written.add(destination);
      signal?.throwIfAborted();
    }
    const aliases = publications.map((entry) => ({
      logicalPath: entry.logicalPath,
      physicalPath: physicalPaths.get(transportPathKey(entry.relativePath))!,
      taskId: entry.taskId,
      classification: entry.classification,
      purpose: 'research_output',
      access: 'public_workspace',
      artifact: entry.artifact,
      ...entry.logical,
    }));
    if (aliases.length) {
      const metadata = Buffer.from(
        canonicalTransportJson({
          format: 'workspace-export-index-v1',
          workflowId: this.workflowId,
          runId: this.runId,
          through: inventory.through,
          aliases,
        })
      );
      await this.writeExportFile(`.ch/exports/${await transportBytesDigest(metadata)}.json`, metadata);
      await this.writeExportFile(
        '.ch/exports/README.txt',
        Buffer.from(
          'Each immutable index preserves every public logical reference and its physical byte path. Verify the recorded SHA-256 and byte length when reading an alias. Snapshot filenames and existing export files remain ordinary immutable files. Only redundant artifact copies within one task and classification are coalesced; private evidence remains in the account archive. Runtime classification comes from retained computation provenance, never a cache-name budget exemption.\n'
        )
      );
    }
    for (const summary of [...computation.summaries, ...statuses]) {
      signal?.throwIfAborted();
      await this.writeExportFile(summary.relativePath, summary.bytes);
    }
    await this.publishAttempt(transfer.session);
    await this.publishNovelty(transfer.session, signal ?? new AbortController().signal);
    return { files: written.size, withheld: withheldArtifacts.size };
  }

  /**
   * #41: this workspace's attempt identity, so several attempts on one problem stay distinguishable. Only fields
   * fixed for the attempt's lifetime are written, so every later publication writes identical bytes; results and
   * their evidence remain in the content-addressed export indexes beside it.
   */
  private async publishAttempt(session: ResearchSession) {
    const entry = await session.entry();
    const workflow = [entry.workflow, ...(entry.retired ?? []).map((prior) => prior.workflow)].find(
      (value) => value?.runId === this.runId
    );
    const card = workflow?.targetCard;
    if (!workflow || !card) return;
    const attempt = {
      format: 'workspace-attempt-v1',
      attemptId: workflow.id,
      invocationId: this.invocationId,
      runId: this.runId,
      command: workflow.command,
      // How the problem was chosen: a go search, a named catalog problem (`run`) or the participant's own target.
      source: workflow.selected?.source ?? 'go_search',
      problem: {
        problemId: card.problemId,
        problemNo: card.problemNo,
        versionId: card.versionId,
        title: card.candidate.title,
      },
      contractRevision: workflow.plan.contractRevision ?? null,
      models: workflow.plan.models.map((model) => ({
        provider: model.provider,
        mode: model.mode,
        modelId: model.modelId,
        effort: model.effort,
      })),
      solverSeed: workflow.plan.solveInput?.seed.preference ?? null,
      results: '.ch/exports/',
    };
    await this.writeExportFile('.ch/attempt.json', Buffer.from(canonicalTransportJson(attempt)));
  }

  private async writeExportFile(relativePath: string, bytes: Buffer) {
    let parent = this.root;
    for (const part of relativePath.split('/').slice(0, -1)) {
      parent = path.join(parent, part);
      try {
        await fs.mkdir(parent, { mode: 0o700 });
        await syncDirectory(path.dirname(parent));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WorkspaceError('storage');
      }
      await directory(parent);
    }
    await exclusive(path.join(this.root, relativePath), bytes);
  }

  private async publishNovelty(session: ResearchSession, signal: AbortSignal) {
    const initial = await session.entry();
    const scope = [initial.workflow, ...(initial.retired ?? []).map((prior) => prior.workflow)].find(
      (workflow) => workflow?.runId === this.runId
    );
    // Cached absence is not current absence: a legacy pass may receive its first reassessment
    // while archive bytes download. Current targets always get the publication-time read.
    if (!scope?.targetCard || (initial.workflow?.runId !== this.runId && !scope.noveltyStanding)) return;
    const folder = path.join(this.root, '.ch', 'novelty');
    try {
      await fs.mkdir(folder, { mode: 0o700 });
      await syncDirectory(path.dirname(folder));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WorkspaceError('storage');
    }
    await ancestors(folder);
    const lock = path.join(folder, 'publication.lock');
    let held: fs.FileHandle;
    const until = performance.now() + 30_000;
    for (;;) {
      signal.throwIfAborted();
      try {
        held = await fs.open(lock, 'wx', 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WorkspaceError('storage');
        let pid: number | undefined;
        try {
          const owner = JSON.parse((await readFile(lock, 1024)).toString('utf8'));
          if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && owner.pid <= 2147483647) pid = owner.pid;
        } catch (error) {
          if (error instanceof WorkspaceError && error.reason === 'unsafe') throw error;
          // A writer may not yet have written its identity, or may just have released the lock.
        }
        let absent = false;
        if (pid !== undefined) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            absent = (error as NodeJS.ErrnoException).code === 'ESRCH';
          }
        }
        // The owner may have unlinked and exited between our read and PID probe. Acquire once
        // more before diagnosing an orphan; PID absence never authorizes deleting a lock.
        if (absent) {
          try {
            held = await fs.open(lock, 'wx', 0o600);
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WorkspaceError('storage');
            throw new WorkspaceError('publication_locked', pid);
          }
        }
        if (performance.now() >= until) throw new WorkspaceError('publication_locked', pid);
        await delay(25, undefined, { signal });
      }
    }
    let failed = false;
    let ownedLock: { dev: number; ino: number } | undefined;
    try {
      ownedLock = await held.stat();
      await held.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
      await held.sync();
      // Read under the publication lock: a slower concurrent publisher cannot append an older head.
      // Retired targets have no fresh version-specific endpoint and are explicitly historical.
      let refreshed;
      try {
        refreshed = await session.refresh(signal);
      } catch (error) {
        signal.throwIfAborted();
        // This optional observation must not invalidate already published research. No new
        // observation means no fresh standing claim; normal scheduling still requires its own read.
        if (
          (error instanceof TransportError &&
            ['refused', 'timeout', 'disconnected', 'broken_body', 'network'].includes(error.failure)) ||
          (error instanceof ServiceError &&
            ['STORAGE_UNAVAILABLE', 'MONGO_UNAVAILABLE', 'INTERNAL_ERROR', 'REVISION_CONFLICT'].includes(error.code))
        )
          return;
        throw error;
      }
      const latest = await session.entry();
      const latestScope = [latest.workflow, ...(latest.retired ?? []).map((prior) => prior.workflow)].find(
        (workflow) => workflow?.runId === this.runId
      );
      if (!latestScope) throw new WorkspaceError('conflict');
      const current = refreshed.runId === this.runId && latest.workflow?.runId === this.runId;
      const standing = latestScope.noveltyStanding;
      if (!standing) return;
      if (standing.problemVersionId !== latestScope.targetCard?.versionId) throw new WorkspaceError('conflict');
      const names = await fs.readdir(folder);
      const observations = names.filter((name) => /^\d{12}\.json$/.test(name));
      const sequence = observations.reduce((max, name) => Math.max(max, Number(name.slice(0, 12))), 0) + 1;
      if (sequence > 999_999_999_999) throw new WorkspaceError('storage');
      // Generated metadata only. No private reason, source/lead inventory, artifact or operator identity.
      const observation = {
        format: 'novelty-export-observation-v1',
        sequence,
        workflowId: this.workflowId,
        runId: this.runId,
        problemVersionId: standing.problemVersionId,
        freshness: current ? 'service_read' : 'historical_retired_target',
        observedAt: new Date().toISOString(),
        assessmentId: standing.assessmentId,
        priorAssessmentId: standing.priorAssessmentId,
        verdict: standing.verdict,
        serviceRecordedAt: standing.timing.recordedAt,
        note: 'Novelty standing is separate from correctness, catalog status and run completion. No source-access inventory is exported.',
      };
      if (sequence > 1) {
        let previous;
        try {
          previous = JSON.parse(
            (await readFile(path.join(folder, String(sequence - 1).padStart(12, '0') + '.json'), 16384)).toString(
              'utf8'
            )
          );
        } catch (error) {
          if (error instanceof SyntaxError) throw new WorkspaceError('conflict');
          throw error;
        }
        if (!previous || previous.sequence !== sequence - 1 || typeof previous.observedAt !== 'string')
          throw new WorkspaceError('conflict');
        if (
          canonicalTransportJson(previous) ===
          canonicalTransportJson({ ...observation, observedAt: previous.observedAt, sequence: previous.sequence })
        )
          return; // A repeated export does not manufacture a new standing observation time.
      }
      await exclusive(
        path.join(folder, 'README.txt'),
        Buffer.from(
          'Novelty observations are append-only. The largest numbered JSON file is the most recent export observation.\n' +
            'service_read records a service response during that export, not a promise that standing cannot change later.\n' +
            'historical_retired_target is cached history, not a fresh standing lookup. Original research files and verdicts remain unchanged.\n' +
            'Unchanged standing does not append another observation. A temporary service-read failure defers the observation; retry sync. Existing observations retain their original as-of time.\n' +
            'Observation times are client export times; serviceRecordedAt is the assessment record time. Neither proves source retrieval.\n'
        )
      );
      await exclusive(
        path.join(folder, String(sequence).padStart(12, '0') + '.json'),
        Buffer.from(canonicalTransportJson(observation))
      );
    } catch (error) {
      failed = true;
      if (
        error instanceof WorkspaceError ||
        error instanceof JournalError ||
        error instanceof ServiceError ||
        error instanceof TransportError ||
        signal.aborted ||
        (error as Error)?.name === 'AbortError'
      )
        throw error;
      throw new WorkspaceError('storage');
    } finally {
      let cleanupFailed = false;
      try {
        await held.close();
      } catch {
        cleanupFailed = true;
      }
      try {
        const current = await fs.lstat(lock);
        if (!ownedLock || current.dev !== ownedLock.dev || current.ino !== ownedLock.ino) cleanupFailed = true;
        else await fs.unlink(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupFailed = true;
      }
      if (cleanupFailed && !failed) throw new WorkspaceError('storage');
    }
  }
}
