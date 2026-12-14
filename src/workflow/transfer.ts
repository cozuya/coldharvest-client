import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  contentRefSchema,
  artifactAuthoritySchema,
  artifactPurposeSchema,
  transportLimits,
  transportBytesDigest,
  researchProtocolVersion,
  snapshotManifestSchema,
  snapshotDigestPreimage,
  transportDigest,
  canonicalTransportJson,
  researchOperations,
} from '@coldharvest/contracts/go-v1';
import { EvidenceStore, type RetainedFile } from '../persistence/evidence.ts';
import { JournalError } from '../persistence/journal.ts';
import { ServiceError, type ServiceResponse } from '../service/messages.ts';
import { ResearchSession } from './session.ts';

export type ContentRef = z.infer<typeof contentRefSchema>;
export type Authority = z.infer<typeof artifactAuthoritySchema>;
export type Purpose = z.infer<typeof artifactPurposeSchema>;
export class SnapshotLimitError extends Error {
  constructor() {
    super('The retained research exceeds a snapshot size or entry limit.');
  }
}
export interface TransferProgress {
  artifactId: string;
  direction: 'upload' | 'download';
  bytes: number;
  total: number;
  complete: boolean;
}
export type ProgressSink = (event: TransferProgress) => Promise<void>;
export class EvidenceTransfer {
  readonly session: ResearchSession;
  readonly store: EvidenceStore;
  private readonly progress: ProgressSink | undefined;
  constructor(session: ResearchSession, store: EvidenceStore, progress?: ProgressSink) {
    if (store.accountId !== session.accountId || store.invocationId !== session.invocationId)
      throw new JournalError('conflict');
    this.session = session;
    this.store = store;
    this.progress = progress;
  }
  async upload(
    taskId: string,
    label: string,
    retained: RetainedFile,
    purpose: Purpose,
    authority: () => Promise<Authority>,
    signal: AbortSignal
  ): Promise<ContentRef> {
    const session = this.session,
      bytes = await this.store.read(retained);
    let saved = (await session.entry()).uploads.find((value) => value.label === label);
    if (!saved) {
      saved = {
        id: randomUUID(),
        label,
        taskId,
        purpose,
        authority: artifactAuthoritySchema.parse(await authority()),
        file: retained.file,
        sha256: retained.sha256,
        byteLength: retained.byteLength,
        artifact: null,
        acknowledgedBytes: 0,
        finalized: false,
      };
      const upload = saved;
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        const existing = value.uploads.find((item) => item.label === label);
        if (existing) saved = structuredClone(existing);
        else value.uploads.push(upload);
      });
    }
    if (
      saved.taskId !== taskId ||
      saved.file !== retained.file ||
      saved.sha256 !== retained.sha256 ||
      saved.byteLength !== retained.byteLength ||
      saved.purpose !== purpose
    )
      throw new JournalError('conflict');
    const uploadId = saved.id;
    const retainedAuthority = saved.authority;
    const requestAuthority = async () =>
      retainedAuthority && retainedAuthority.kind !== 'current_lease' ? retainedAuthority : authority();
    const entry = await session.entry();
    if (!entry.workflow) throw new JournalError('conflict');
    const workflowId = entry.workflow.id;
    const registered = await session.mutate(
      `upload:${uploadId}:register`,
      'registerArtifact',
      {},
      async (key) => ({
        ...session.mutation(key),
        workflowId,
        taskId,
        authority: await requestAuthority(),
        purpose,
        sha256: retained.sha256,
        byteLength: retained.byteLength,
        mediaType: 'application/octet-stream',
      }),
      signal
    );
    const check = (artifact: ServiceResponse<'getArtifact'>['artifact']) => {
      if (
        artifact.id !== registered.artifact.id ||
        artifact.workflowId !== workflowId ||
        artifact.taskId !== taskId ||
        artifact.sha256 !== retained.sha256 ||
        artifact.byteLength !== retained.byteLength ||
        artifact.purpose !== purpose
      )
        throw new ServiceError('INVALID_RESPONSE');
      return artifact;
    };
    const remember = async (artifact: ServiceResponse<'getArtifact'>['artifact']) => {
      check(artifact);
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        const pending = value.uploads.find((item) => item.id === uploadId)!;
        pending.artifact = contentRefSchema.parse({
          id: artifact.id,
          sha256: artifact.sha256,
          byteLength: artifact.byteLength,
        });
        pending.acknowledgedBytes = artifact.nextOffset;
        pending.finalized = artifact.state === 'finalized';
      });
      await this.progress?.({
        artifactId: artifact.id,
        direction: 'upload',
        bytes: artifact.nextOffset,
        total: artifact.byteLength,
        complete: artifact.state === 'finalized',
      });
    };
    let artifact = check(
      (
        await session.service.call(
          'getArtifact',
          { artifactId: registered.artifact.id },
          undefined,
          session.receipt,
          signal
        )
      ).artifact
    );
    await remember(artifact);
    while (artifact.nextOffset < retained.byteLength) {
      signal.throwIfAborted();
      const chunk = bytes.subarray(
        artifact.nextOffset,
        Math.min(bytes.length, artifact.nextOffset + transportLimits.chunkBytes)
      );
      artifact = check(
        (
          await session.exclusive(async () =>
            session.service.binary(
              'putChunk',
              {
                params: { artifactId: artifact.id, offset: String(artifact.nextOffset) },
                body: chunk,
                headers: {
                  protocol: researchProtocolVersion,
                  sha256: await transportBytesDigest(chunk),
                  authority: await requestAuthority(),
                },
              },
              session.receipt,
              signal
            )
          )
        ).artifact
      );
      await remember(artifact);
    }
    const finalizationPending = (await session.entry()).operations?.some(
      (value) => value.label === `upload:${uploadId}:finalize` && value.state === 'pending'
    );
    if (artifact.state !== 'finalized' || finalizationPending) {
      const receipt = await session.mutate(
        `upload:${uploadId}:finalize`,
        'finalizeArtifact',
        { artifactId: artifact.id },
        async (key) => ({
          ...session.mutation(key),
          authority: await requestAuthority(),
          artifactRevision: artifact.revision,
          sha256: retained.sha256,
        }),
        signal
      );
      artifact = check(receipt.artifact);
      await remember(artifact);
    }
    return { id: artifact.id, sha256: artifact.sha256, byteLength: artifact.byteLength };
  }
  async download(reference: ContentRef, signal: AbortSignal, instructionsTaskId?: string): Promise<RetainedFile> {
    const ref = contentRefSchema.parse(reference),
      session = this.session;
    const { artifact } = await session.service.call(
      'getArtifact',
      { artifactId: ref.id },
      undefined,
      session.receipt,
      signal
    );
    let assignedInstructions = false;
    if (instructionsTaskId) {
      const task = await session.currentTask(instructionsTaskId, signal);
      assignedInstructions =
        artifact.purpose === 'private_input' &&
        canonicalTransportJson(task.instructions) === canonicalTransportJson(ref);
      // go-v1.7 target: the participant's own submitted text is also indexed as resolver input. It is not the
      // task's instructions, so it is accepted only as this workflow's own private input (ownership checked below).
      if (!assignedInstructions && (task.kind !== 'target_resolution' || artifact.purpose !== 'private_input'))
        throw new ServiceError('INVALID_RESPONSE');
    }
    // Shared policy instructions deliberately use their earliest owned binding in metadata.
    // The current task's exact content reference, checked above, authorizes that same byte stream.
    if (
      artifact.state !== 'finalized' ||
      artifact.sha256 !== ref.sha256 ||
      artifact.byteLength !== ref.byteLength ||
      (!assignedInstructions && artifact.workflowId !== (await session.entry()).workflow?.id)
    )
      throw new ServiceError('INVALID_RESPONSE');
    const cached = await this.store.find(ref.sha256, ref.byteLength);
    if (cached) return cached;
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < ref.byteLength) {
      const length = Math.min(transportLimits.chunkBytes, ref.byteLength - offset);
      const bytes = await session.service.binary(
        'getContent',
        { params: { artifactId: ref.id }, query: { offset: String(offset), length: String(length) } },
        session.receipt,
        signal
      );
      if (bytes.length !== length) throw new ServiceError('INVALID_RESPONSE');
      chunks.push(Buffer.from(bytes));
      offset += bytes.length;
      await this.progress?.({
        artifactId: ref.id,
        direction: 'download',
        bytes: offset,
        total: ref.byteLength,
        complete: false,
      });
    }
    const bytes = Buffer.concat(chunks);
    if ((await transportBytesDigest(bytes)) !== ref.sha256) throw new ServiceError('INVALID_RESPONSE');
    const retained = await this.store.put(bytes);
    await this.progress?.({
      artifactId: ref.id,
      direction: 'download',
      bytes: ref.byteLength,
      total: ref.byteLength,
      complete: true,
    });
    return retained;
  }
  async pendingUploads(signal: AbortSignal) {
    const entry = await this.session.entry();
    const failures: { uploadId: string; error: unknown }[] = [];
    for (const upload of entry.uploads) {
      signal.throwIfAborted();
      if (
        upload.purpose === 'private_input' &&
        entry.executions.some(
          (execution) =>
            execution.abandonedPreparation &&
            execution.taskId === upload.taskId &&
            upload.label === `input:${execution.clientExecutionId}:0`
        )
      )
        continue;
      const pendingFinalization = entry.operations?.some(
        (operation) => operation.label === `upload:${upload.id}:finalize` && operation.state === 'pending'
      );
      if (upload.finalized && !pendingFinalization) continue;
      try {
        if (!upload.label || !upload.purpose) throw new JournalError('conflict');
        const registration = entry.operations?.findLast(
          (operation) => operation.label === `upload:${upload.id}:register`
        );
        const retainedAuthority =
          upload.authority ??
          (registration ? researchOperations.registerArtifact.body.parse(registration.body).authority : null);
        if (!retainedAuthority) throw new JournalError('conflict');
        await this.upload(
          upload.taskId,
          upload.label,
          upload,
          upload.purpose,
          async () =>
            retainedAuthority && retainedAuthority.kind !== 'current_lease'
              ? retainedAuthority
              : this.session.authority(signal),
          signal
        );
      } catch (error) {
        failures.push({ uploadId: upload.id, error });
      }
    }
    signal.throwIfAborted();
    return failures;
  }
  async snapshot(
    taskId: string,
    label: string,
    entries: z.infer<typeof snapshotManifestSchema>['entries'],
    authority: Authority,
    signal: AbortSignal
  ) {
    const session = this.session,
      workflow = (await session.entry()).workflow;
    if (!workflow) throw new JournalError('conflict');
    return session.mutate(
      label,
      'finalizeSnapshot',
      {},
      async (key) => {
        // Existing pending/acknowledged requests replay before constructing a newer manifest.
        // Classify a genuinely new local budget failure before journaling or sending it.
        const candidate = {
          manifestVersion: 1 as const,
          entries,
          manifestSha256: await transportDigest(snapshotDigestPreimage(entries)),
        };
        if (
          entries.length > transportLimits.snapshotEntries ||
          entries.reduce((bytes, entry) => bytes + entry.artifact.byteLength, 0) > transportLimits.snapshotBytes ||
          Buffer.byteLength(JSON.stringify(candidate)) > transportLimits.manifestBytes
        )
          throw new SnapshotLimitError();
        const manifest = snapshotManifestSchema.parse(candidate);
        return { ...session.mutation(key), workflowId: workflow.id, taskId, authority, manifest };
      },
      signal
    );
  }
  async inputs(taskId: string, executionId: string, signal: AbortSignal) {
    const inputs: ServiceResponse<'getExecutionInputs'>['inputs'] = [];
    let from = 0,
      through: number | undefined;
    do {
      const page = await this.session.service.call(
        'getExecutionInputs',
        { taskId, executionId },
        undefined,
        this.session.receipt,
        signal,
        { from: String(from), ...(through === undefined ? {} : { through: String(through) }) }
      );
      if (page.workflowId !== (await this.session.entry()).workflow?.id) throw new ServiceError('INVALID_RESPONSE');
      through = page.through;
      inputs.push(...page.inputs);
      if (page.nextFrom === null) break;
      from = page.nextFrom;
    } while (true);
    return inputs;
  }
  async recover(signal: AbortSignal) {
    const session = this.session,
      workflow = (await session.entry()).workflow;
    if (!workflow) throw new JournalError('conflict');
    const entries: ServiceResponse<'getEvidence'>['entries'] = [];
    let after = 0,
      through: number | undefined;
    do {
      const page = await session.service.call(
        'getEvidence',
        { workflowId: workflow.id },
        undefined,
        session.receipt,
        signal,
        { after: String(after), ...(through === undefined ? {} : { through: String(through) }) }
      );
      through = page.through;
      entries.push(...page.entries);
      if (page.nextAfter === null) break;
      after = page.nextAfter;
    } while (true);
    const files: Record<string, RetainedFile> = {};
    const snapshots: ServiceResponse<'getSnapshot'>[] = [];
    for (const entry of entries) {
      if (entry.kind === 'snapshot') {
        const snapshot = await session.service.call(
          'getSnapshot',
          { snapshotId: entry.snapshotId },
          undefined,
          session.receipt,
          signal
        );
        if (
          snapshot.workflowId !== workflow.id ||
          snapshot.taskId !== entry.taskId ||
          (await transportDigest(snapshotDigestPreimage(snapshot.manifest.entries))) !==
            snapshot.manifest.manifestSha256
        )
          throw new ServiceError('INVALID_RESPONSE');
        snapshots.push(snapshot);
        for (const file of snapshot.manifest.entries)
          files[file.artifact.id] ??= await this.download(file.artifact, signal);
      } else
        files[entry.artifact.id] ??= await this.download(
          entry.artifact,
          signal,
          entry.kind === 'instructions' ? entry.taskId : undefined
        );
    }
    const inventory = { workflowId: workflow.id, through: through!, entries, files, snapshots };
    // This index is private; it is never installed into a public snapshot or sent to a provider.
    await this.store.put(Buffer.from(canonicalTransportJson(inventory)));
    return inventory;
  }
}
