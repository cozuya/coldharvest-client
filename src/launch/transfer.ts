// Artifact transfer for go-v2. Bytes are retained privately and journaled before the server hears of them,
// so an interrupted upload resumes at the last acknowledged chunk and an uncertain registration is replayed.
// Nothing here reads research content: it moves bytes and checks digests.
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { z } from 'zod';
import {
  canonicalTransportJson,
  jsonArtifactBytes,
  jsonArtifactRefSchema,
  parseResearchArtifact,
  transportBytesDigest,
  transportLimits,
  type artifactAuthoritySchema,
} from '@coldharvest/contracts/go-v2';
import { artifactPieces, type ContentRef } from './artifacts.ts';
import { EvidenceStore } from '../persistence/evidence.ts';
import { JournalError } from '../persistence/journal.ts';
import { LaunchJournalError, type LaunchUpload } from './journal.ts';
import { launchMutation, LaunchServiceError } from './service.ts';
import { MutationClaimed, type LaunchSession } from './session.ts';
import type { LaunchInvocation } from './journal.ts';

export type { ContentRef } from './artifacts.ts';
export type DispatchProof = Extract<z.infer<typeof artifactAuthoritySchema>, { kind: 'dispatch' }>;
/** `lease`: this worker's current lease, read fresh for every request. Otherwise the dispatch that owns the bytes. */
export type UploadScope = 'lease' | DispatchProof;
export interface UploadRequest {
  /** Names this upload within the invocation. The same label always means the same bytes. */
  label: string;
  taskId: string | null;
  purpose: LaunchUpload['purpose'];
  scope: UploadScope;
  mediaType: string;
  relativePath?: string | null;
  /**
   * Bounded content held in memory (at most 32 MiB), or a file of any permitted size. A file is copied,
   * hashed and sent in 4 MiB pieces and is never read whole.
   */
  source: { bytes: Uint8Array } | { file: string };
}
/** One registration request names at most this many artifacts (the contract's batch size). */
const BATCH_ENTRIES = 256;
/**
 * The entries of one registration request, as encoded, stay under this many bytes: the request as a whole
 * (512 KiB at most) also carries its key and authority. A path may take 1,024 characters of several bytes
 * each, so 256 entries do not always fit.
 */
const BATCH_ENTRY_BYTES = 448 * 1024;
/** Finalized uploads are journaled in groups of at most this many, so a crash repeats little. */
const FINALIZE_GROUP = 64;
/** Local copies of a batch are written this many at a time. */
const RETAIN_CONCURRENCY = 8;
/** Chunks of different artifacts of one dispatch are sent this many at a time. */
const CHUNK_CONCURRENCY = 8;
export interface TransferProgress {
  upload?(label: string, sentBytes: number, totalBytes: number): void;
}
/** The private store for one go-v2 invocation: it holds artifacts up to the go-v2 limit, not the go-v1 one. */
export const launchEvidenceStore = (base: string, accountId: string, invocationId: string) =>
  new EvidenceStore(base, accountId, invocationId, transportLimits.artifactBytes);
export const jsonBytes = (value: unknown): Buffer => Buffer.from(canonicalTransportJson(value));

/** The label of the batch registration request on record that names this upload record, if any. */
const batchNaming = (entry: LaunchInvocation, uploadId: string): string | null =>
  entry.operations.find(
    (value) =>
      value.state !== 'rejected' &&
      value.operation === 'registerArtifactBatch' &&
      (value.body as { entries: { entryId: string }[] }).entries.some((item) => item.entryId === uploadId)
  )?.label ?? null;
/** Whether the single-file registration request of this label is on record. */
const singleNaming = (entry: LaunchInvocation, label: string): boolean =>
  entry.operations.some(
    (value) =>
      value.state !== 'rejected' && value.operation === 'registerArtifact' && value.label === `register:${label}`
  );
/** #59: a dispatch's first physical request input. */
export const firstRequestLabel = (label: string) => /^request:[^:]+:1$/u.test(label);
/** #59: another copy of this journal finalized this first request input, and may have started the request. */
export class ForeignRequestInput extends Error {
  constructor() {
    super('Another copy of this journal reserved and finalized this request input.');
  }
}
export class LaunchTransfer {
  readonly session: LaunchSession;
  readonly store: EvidenceStore;
  private readonly progress: TransferProgress;
  constructor(session: LaunchSession, store: EvidenceStore, progress: TransferProgress = {}) {
    this.session = session;
    this.store = store;
    this.progress = progress;
  }
  private async authority(scope: UploadScope, signal: AbortSignal) {
    if (scope !== 'lease') return scope;
    const held = await this.session.authority(signal);
    return { kind: 'lease' as const, ...held };
  }
  private update(change: (uploads: LaunchUpload[]) => void) {
    return this.session.journal.update(this.session.accountId, this.session.invocationId, (entry) =>
      change(entry.uploads)
    );
  }
  /**
   * Retains, registers, sends and finalizes one artifact. Safe to call again with the same label after any
   * interruption: each step is skipped once the journal holds its acknowledgment.
   */
  async upload(request: UploadRequest, signal: AbortSignal): Promise<ContentRef> {
    if ('bytes' in request.source && request.source.bytes.byteLength > jsonArtifactBytes)
      throw new LaunchServiceError('INVALID_REQUEST', null, 'registerArtifact');
    // A journaled file upload continues from the retained copy: its label already names those bytes, so the
    // original file may have changed or gone, and nothing is copied or hashed again.
    const recorded = (await this.session.entry()).uploads.find((item) => item.label === request.label);
    const retained =
      'bytes' in request.source
        ? await this.store.put(request.source.bytes)
        : recorded
          ? { file: recorded.file, sha256: recorded.sha256, byteLength: recorded.byteLength }
          : await this.store.putFile(request.source.file);
    const differs = (existing: LaunchUpload) =>
      existing.sha256 !== retained.sha256 ||
      existing.byteLength !== retained.byteLength ||
      existing.purpose !== request.purpose ||
      existing.mediaType !== request.mediaType ||
      existing.taskId !== request.taskId ||
      existing.relativePath !== (request.relativePath ?? null) ||
      // A lease upload belongs to the workflow; a dispatch upload to exactly one dispatch.
      (request.scope === 'lease'
        ? existing.authority.kind !== 'lease'
        : canonicalTransportJson(existing.authority) !== canonicalTransportJson(request.scope));
    let upload = (await this.session.entry()).uploads.find((item) => item.label === request.label);
    if (upload && differs(upload)) throw new LaunchJournalError('conflict');
    if (upload?.finalized) return upload.artifact!;
    if (!upload) {
      const record: LaunchUpload = {
        id: randomUUID(),
        taskId: request.taskId,
        label: request.label,
        purpose: request.purpose,
        authority: await this.authority(request.scope, signal),
        mediaType: request.mediaType,
        relativePath: request.relativePath ?? null,
        file: retained.file,
        sha256: retained.sha256,
        byteLength: retained.byteLength,
        artifact: null,
        acknowledgedBytes: 0,
        finalized: false,
      };
      upload = record;
      await this.update((uploads) => {
        // Another process may have recorded this label meanwhile; the durable record wins.
        const existing = uploads.find((item) => item.label === request.label);
        if (!existing) uploads.push(record);
        else if (differs(existing)) throw new LaunchJournalError('conflict');
        else upload = structuredClone(existing);
      });
    }
    const held: LaunchUpload = upload;
    const id = held.id;
    // A batch may have asked for this file's registration already (its reply lost, or its batch stopped
    // before this file's turn): that request is the one replayed, so the file is registered once.
    // The choice between the two requests is made under the journal's lock: a batch that records its
    // request while this one is being built is found there, and this call starts over with it.
    for (let attempt = 0; !held.artifact; attempt++) {
      const earlier = batchNaming(await this.session.entry(), id);
      if (earlier) {
        await this.registered(earlier, [held], null, signal);
        break;
      }
      let response;
      try {
        response = await this.session.mutate(
          `register:${request.label}`,
          'registerArtifact',
          {},
          async (key) => ({
            ...launchMutation(key),
            authority: await this.authority(request.scope, signal),
            sha256: held.sha256,
            byteLength: held.byteLength,
            mediaType: held.mediaType,
            purpose: held.purpose,
            relativePath: held.relativePath,
          }),
          signal,
          (entry) => batchNaming(entry, id) === null
        );
      } catch (error) {
        if (!(error instanceof MutationClaimed) || attempt >= 3) throw error;
        continue;
      }
      const { artifact } = response;
      held.artifact = { id: artifact.id, sha256: held.sha256, byteLength: held.byteLength };
      held.acknowledgedBytes = Math.min(artifact.receivedBytes, held.byteLength);
      const saved = held;
      await this.update((uploads) => {
        const item = uploads.find((value) => value.id === id)!;
        item.artifact ??= saved.artifact;
        item.acknowledgedBytes = Math.max(item.acknowledgedBytes, saved.acknowledgedBytes);
      });
    }
    const artifact = held.artifact!;
    if (held.finalized) return artifact;
    // #59: the service registers a request input only once its artifact is finalized. A first request input this
    // journal never asked to finalize that is finalized already was finalized by another copy of this journal,
    // which may have registered and started the request: this copy must not start it again.
    if (
      firstRequestLabel(request.label) &&
      !(await this.session.entry()).operations.some((value) => value.label === `finalize:${request.label}`)
    ) {
      const remote = await this.session.service.call(
        'getArtifact',
        { artifactId: artifact.id },
        undefined,
        this.session.receipt,
        signal
      );
      if (remote.artifact.availability === 'centrally_available') {
        // Its transfer is complete and public as it is; only the start is another journal's.
        await this.update((uploads) => {
          const item = uploads.find((value) => value.id === id)!;
          item.acknowledgedBytes = item.byteLength;
          item.finalized = true;
        });
        throw new ForeignRequestInput();
      }
    }
    const chunk = transportLimits.chunkBytes;
    // A chunk the server already holds answers identically, so an unacknowledged chunk is simply sent again.
    // Acknowledged bytes stop at a chunk boundary unless the whole artifact is acknowledged.
    const acknowledged = held.acknowledgedBytes;
    for (
      let offset = acknowledged === held.byteLength ? acknowledged : acknowledged - (acknowledged % chunk);
      offset < held.byteLength;
    ) {
      const body = await this.store.readRange(retained, offset, Math.min(chunk, held.byteLength - offset));
      const sha256 = await transportBytesDigest(body);
      await this.session.exclusive(async () =>
        this.session.service.putChunk(
          {
            params: { artifactId: artifact.id, offset: String(offset) },
            headers: { sha256 },
            authority: await this.authority(request.scope, signal),
            body,
          },
          this.session.receipt,
          signal
        )
      );
      offset += body.byteLength;
      const sent = offset;
      await this.update((uploads) => {
        const item = uploads.find((value) => value.id === id)!;
        item.acknowledgedBytes = Math.max(item.acknowledgedBytes, sent);
      });
      this.progress.upload?.(request.label, offset, held.byteLength);
    }
    await this.session.mutate(
      `finalize:${request.label}`,
      'finalizeArtifact',
      { artifactId: artifact.id },
      async (key) => ({
        ...launchMutation(key),
        authority: await this.authority(request.scope, signal),
        sha256: held.sha256,
        byteLength: held.byteLength,
      }),
      signal
    );
    await this.update((uploads) => {
      const item = uploads.find((value) => value.id === id)!;
      item.acknowledgedBytes = item.byteLength;
      item.finalized = true;
    });
    return artifact;
  }
  /** Finishes uploads retained by an earlier command, even if their task no longer needs the input. */
  async resumePending(signal: AbortSignal, reservedLabels?: ReadonlySet<string>) {
    const failed: { taskId: string | null; label: string; reason: string }[] = [];
    const groups = new Map<string, UploadRequest[]>();
    const entry = await this.session.entry();
    const remoteProgress = new Map<string, { acknowledgedBytes: number; finalized: boolean }>();
    const lease = entry.workflow?.lease;
    const holdsLease = lease?.workerId === this.session.workerId && Date.parse(lease.expiresAt) > Date.now();
    const evidenceFailure = (error: unknown) =>
      error instanceof JournalError ||
      ['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'EIO', 'ENOTDIR'].includes(
        (error as NodeJS.ErrnoException | null)?.code ?? ''
      );
    const blocked = (request: Pick<UploadRequest, 'taskId' | 'label'>, error: unknown) =>
      failed.push({
        taskId: request.taskId,
        label: request.label,
        reason: error instanceof JournalError ? error.reason : 'storage',
      });
    for (const upload of entry.uploads) {
      if (reservedLabels && (!reservedLabels.has(upload.label) || !upload.artifact)) continue;
      if (upload.finalized) continue;
      // A batch can lose its finalize reply before journaling any chunk acknowledgments. Read metadata
      // before requiring a local copy: centrally retained bytes do not need to be restored or sent again.
      if (upload.artifact) {
        const remote = await this.session.service
          .call('getArtifact', { artifactId: upload.artifact.id }, undefined, this.session.receipt, signal)
          .then((response) => response.artifact)
          .catch((error) => {
            // Hidden inputs have no public metadata endpoint. Their existing authority still governs
            // transfer; a public read never becomes a bypass around that privacy boundary.
            if (error instanceof LaunchServiceError && error.code === 'NOT_FOUND') return null;
            throw error;
          });
        if (remote) {
          if (
            remote.id !== upload.artifact.id ||
            remote.sha256 !== upload.sha256 ||
            remote.byteLength !== upload.byteLength
          )
            throw new LaunchServiceError('INVALID_RESPONSE', null, 'getArtifact');
          upload.finalized = remote.availability === 'centrally_available';
          upload.acknowledgedBytes = Math.max(
            upload.acknowledgedBytes,
            Math.min(remote.receivedBytes, upload.byteLength)
          );
          remoteProgress.set(upload.id, { acknowledgedBytes: upload.acknowledgedBytes, finalized: upload.finalized });
          if (upload.finalized) continue;
        }
      }
      // Explicit closure supersedes pre-dispatch inputs. Keep their local copies without demanding a
      // lease the terminal workflow no longer grants; dispatch-owned evidence remains deliverable.
      if (upload.authority.kind === 'lease' && !holdsLease) continue;
      try {
        // Validate bytes still owed before a group starts. This catches same-length corruption as well
        // as missing/truncated blobs without letting one file block the group's healthy uploads.
        if (upload.acknowledgedBytes < upload.byteLength) {
          const hash = createHash('sha256');
          for (let offset = 0; offset < upload.byteLength; offset += transportLimits.chunkBytes) {
            signal.throwIfAborted();
            hash.update(
              await this.store.readRange(
                upload,
                offset,
                Math.min(transportLimits.chunkBytes, upload.byteLength - offset)
              )
            );
          }
          if (hash.digest('hex') !== upload.sha256) throw new JournalError('corrupt');
        }
      } catch (error) {
        if (signal.aborted || !evidenceFailure(error)) throw error;
        blocked(upload, error);
        continue;
      }
      const scope = upload.authority.kind === 'lease' ? 'lease' : upload.authority;
      // #59: a first request input is sent on its own, through the path that notices another copy's finalization.
      const key = canonicalTransportJson(scope) + (firstRequestLabel(upload.label) ? `\0${upload.label}` : '');
      const requests = groups.get(key) ?? [];
      requests.push({
        label: upload.label,
        taskId: upload.taskId,
        purpose: upload.purpose,
        scope,
        mediaType: upload.mediaType,
        relativePath: upload.relativePath,
        source: { file: upload.file },
      });
      groups.set(key, requests);
    }
    if (remoteProgress.size)
      await this.update((uploads) => {
        for (const upload of uploads) {
          const remote = remoteProgress.get(upload.id);
          if (remote) {
            upload.acknowledgedBytes = Math.max(upload.acknowledgedBytes, remote.acknowledgedBytes);
            upload.finalized ||= remote.finalized;
          }
        }
      });
    // Keep salvage recovery batched per dispatch; no captured file is read into memory whole.
    for (const requests of groups.values()) {
      try {
        await this.uploadMany(requests, signal);
      } catch (error) {
        // #59: an input another copy finalized is delivered already; its start is its task's question.
        if (error instanceof ForeignRequestInput) continue;
        if (signal.aborted || !evidenceFailure(error)) throw error;
        if (requests.length === 1) {
          blocked(requests[0]!, error);
          continue;
        }
        // uploadBatch drains its chunk workers before rejecting. Only a damaged batch falls back to
        // individual uploads, so one unreadable blob cannot strand healthy bytes in this or later groups.
        for (const request of requests) {
          try {
            await this.upload(request, signal);
          } catch (error) {
            if (signal.aborted || !evidenceFailure(error)) throw error;
            blocked(request, error);
          }
        }
      }
    }
    return failed;
  }
  /**
   * Many artifacts of one dispatch, with the journal written per batch and not per file (#49: a capture of
   * thousands of distinct files). The result is the same as `upload` for each request in turn, and so is the
   * recovery: every label is journaled before the server hears of it, a registration whose reply was lost is
   * replayed with its own bytes, and a file is registered once whichever of the two paths began it.
   *
   * Per batch of at most 256: the local copies, one journal write for the new records, one registration
   * request (journaled like any mutation), then one chunk and one finalization per file. A finalization is
   * not journaled as a pending request: the server finalizes an artifact once whatever key asks, so a lost
   * reply is simply asked again, and the journal records the finalized files a group at a time. Files of
   * more than one chunk, and requests under the lease, take the single-file path.
   */
  async uploadMany(requests: readonly UploadRequest[], signal: AbortSignal): Promise<ContentRef[]> {
    const scope = requests[0]?.scope;
    const single =
      requests.length < 2 ||
      scope === 'lease' ||
      new Set(requests.map((request) => request.label)).size !== requests.length ||
      requests.some(
        (request) =>
          request.scope === 'lease' || canonicalTransportJson(request.scope) !== canonicalTransportJson(scope)
      );
    const results: ContentRef[] = [];
    if (single) {
      for (const request of requests) results.push(await this.upload(request, signal));
      return results;
    }
    for (let start = 0; start < requests.length; start += BATCH_ENTRIES)
      results.push(
        ...(await this.uploadBatch(requests.slice(start, start + BATCH_ENTRIES), scope as DispatchProof, signal))
      );
    return results;
  }
  /**
   * One batch registration request, sent or replayed under its journaled label, and its artifacts written
   * to the journal for the given records (those of them that the request names). With no authority this is
   * only ever a replay: the request on record is the one sent.
   */
  private async registered(
    label: string,
    uploads: readonly LaunchUpload[],
    proof: DispatchProof | null,
    signal: AbortSignal
  ): Promise<LaunchUpload[]> {
    const reply = await this.session.mutate(
      label,
      'registerArtifactBatch',
      {},
      (key) => {
        if (!proof) throw new LaunchJournalError('conflict');
        return {
          ...launchMutation(key),
          authority: proof,
          entries: uploads.map((upload) => ({
            entryId: upload.id,
            sha256: upload.sha256,
            byteLength: upload.byteLength,
            mediaType: upload.mediaType,
            purpose: upload.purpose,
            relativePath: upload.relativePath,
          })),
        };
      },
      signal,
      // A new batch request takes only files that no other registration request names.
      (entry) => uploads.every((upload) => batchNaming(entry, upload.id) === null && !singleNaming(entry, upload.label))
    );
    const artifacts = new Map(reply.entries.map((entry) => [entry.entryId, entry.artifact]));
    for (const upload of uploads) {
      const artifact = artifacts.get(upload.id);
      if (!artifact || artifact.sha256 !== upload.sha256 || artifact.byteLength !== upload.byteLength)
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'registerArtifactBatch');
      upload.artifact = { id: artifact.id, sha256: upload.sha256, byteLength: upload.byteLength };
      upload.acknowledgedBytes = Math.min(artifact.receivedBytes, upload.byteLength);
    }
    await this.update((stored) => {
      const durable = new Map(stored.map((item) => [item.id, item]));
      for (const upload of uploads) {
        const item = durable.get(upload.id)!;
        item.artifact ??= upload.artifact;
        item.acknowledgedBytes = Math.max(item.acknowledgedBytes, upload.acknowledgedBytes);
      }
    });
    return [...uploads];
  }
  private async uploadBatch(
    requests: readonly UploadRequest[],
    proof: DispatchProof,
    signal: AbortSignal
  ): Promise<ContentRef[]> {
    for (const request of requests)
      if ('bytes' in request.source && request.source.bytes.byteLength > jsonArtifactBytes)
        throw new LaunchServiceError('INVALID_REQUEST', null, 'registerArtifact');
    const before = await this.session.entry();
    const recorded = new Map(before.uploads.map((item) => [item.label, item]));
    // The local copies first, several at a time: a journaled label already names its retained bytes.
    const retained: { file: string; sha256: string; byteLength: number }[] = new Array(requests.length);
    let next = 0;
    const writes = await Promise.allSettled(
      Array.from({ length: Math.min(RETAIN_CONCURRENCY, requests.length) }, async () => {
        while (next < requests.length) {
          const index = next++;
          const request = requests[index]!,
            known = recorded.get(request.label);
          retained[index] =
            'bytes' in request.source
              ? await this.store.put(request.source.bytes)
              : known
                ? { file: known.file, sha256: known.sha256, byteLength: known.byteLength }
                : await this.store.putFile(request.source.file);
        }
      })
    );
    // Keep the caller's volume reservation until every already-started writer has settled.
    for (const result of writes) if (result.status === 'rejected') throw result.reason;
    signal.throwIfAborted();
    const differs = (existing: LaunchUpload, index: number) =>
      existing.sha256 !== retained[index]!.sha256 ||
      existing.byteLength !== retained[index]!.byteLength ||
      existing.purpose !== requests[index]!.purpose ||
      existing.mediaType !== requests[index]!.mediaType ||
      existing.taskId !== requests[index]!.taskId ||
      existing.relativePath !== (requests[index]!.relativePath ?? null) ||
      canonicalTransportJson(existing.authority) !== canonicalTransportJson(proof);
    const held: LaunchUpload[] = requests.map((request, index) => {
      const existing = recorded.get(request.label);
      if (existing && differs(existing, index)) throw new LaunchJournalError('conflict');
      return (
        existing ?? {
          id: randomUUID(),
          taskId: request.taskId,
          label: request.label,
          purpose: request.purpose,
          authority: proof,
          mediaType: request.mediaType,
          relativePath: request.relativePath ?? null,
          file: retained[index]!.file,
          sha256: retained[index]!.sha256,
          byteLength: retained[index]!.byteLength,
          artifact: null,
          acknowledgedBytes: 0,
          finalized: false,
        }
      );
    });
    if (requests.some((request) => !recorded.has(request.label)))
      await this.update((uploads) => {
        // Another process may have recorded a label meanwhile; the durable record wins.
        const durable = new Map(uploads.map((item) => [item.label, item]));
        held.forEach((upload, index) => {
          const existing = durable.get(upload.label);
          if (!existing) uploads.push(upload);
          else if (differs(existing, index)) throw new LaunchJournalError('conflict');
          else held[index] = structuredClone(existing);
        });
      });
    const plan = async () => {
      // Registration. A file whose own registration request is on record belongs to the single-file path,
      // and one named by an earlier batch request is registered by replaying that request: never twice.
      const operations = (await this.session.entry()).operations.filter((value) => value.state !== 'rejected');
      const own = new Set(operations.filter((value) => value.operation === 'registerArtifact').map((v) => v.label));
      const earlier = new Map<string, string>();
      for (const operation of operations)
        if (operation.operation === 'registerArtifactBatch')
          for (const entry of (operation.body as { entries: { entryId: string }[] }).entries)
            earlier.set(entry.entryId, operation.label);
      const alone = new Set<number>();
      const groups = new Map<string, number[]>();
      const fresh: number[] = [];
      held.forEach((upload, index) => {
        if (upload.artifact) {
          // More than one chunk: the single-file path acknowledges each chunk in the journal.
          if (!upload.finalized && upload.byteLength > transportLimits.chunkBytes) alone.add(index);
        } else if (own.has(`register:${upload.label}`) || upload.byteLength > transportLimits.chunkBytes)
          alone.add(index);
        else if (earlier.has(upload.id))
          groups.set(earlier.get(upload.id)!, [...(groups.get(earlier.get(upload.id)!) ?? []), index]);
        else fresh.push(index);
      });
      // New registrations are split so that each request fits the contract's size as well as its count.
      let size = 0,
        open: number[] = [];
      for (const index of fresh) {
        const upload = held[index]!;
        const bytes =
          Buffer.byteLength(
            JSON.stringify({
              entryId: upload.id,
              sha256: upload.sha256,
              byteLength: upload.byteLength,
              mediaType: upload.mediaType,
              purpose: upload.purpose,
              relativePath: upload.relativePath,
            })
          ) + 1;
        if (open.length && size + bytes > BATCH_ENTRY_BYTES) {
          groups.set(`register-batch:${held[open[0]!]!.id}`, open);
          (open = []), (size = 0);
        }
        open.push(index);
        size += bytes;
      }
      if (open.length) groups.set(`register-batch:${held[open[0]!]!.id}`, open);
      return { alone, groups };
    };
    // The plan is made from the journal as read; each new request is then recorded under the journal's
    // lock only if no other registration names its files meanwhile. If one does, the plan is made again.
    let alone = new Set<number>();
    for (let attempt = 0; ; attempt++) {
      const planned = await plan();
      alone = planned.alone;
      try {
        for (const [label, members] of planned.groups)
          await this.registered(
            label,
            members.map((index) => held[index]!),
            proof,
            signal
          );
        break;
      } catch (error) {
        if (!(error instanceof MutationClaimed) || attempt >= 3) throw error;
      }
    }
    // One chunk per file, several files at a time. A dispatch's authority names no workflow revision, so
    // these requests need no place in the queue that orders lease-bound requests; each writes only its own
    // artifact, and a chunk the server already holds answers identically.
    const unsent = held
      .map((upload, index) => ({ upload, index }))
      .filter(
        ({ upload, index }) =>
          !upload.finalized &&
          !alone.has(index) &&
          upload.byteLength > 0 &&
          upload.acknowledgedBytes < upload.byteLength
      );
    let turn = 0,
      stopped = false;
    const sending = await Promise.allSettled(
      Array.from({ length: Math.min(CHUNK_CONCURRENCY, unsent.length) }, async () => {
        while (turn < unsent.length && !stopped) {
          signal.throwIfAborted();
          const { upload, index } = unsent[turn++]!;
          try {
            // Bytes handed over in memory are the retained bytes (their digest named the copy).
            const source = requests[index]!.source;
            const body =
              'bytes' in source && source.bytes.byteLength === upload.byteLength
                ? source.bytes
                : await this.store.readRange(retained[index]!, 0, upload.byteLength);
            await this.session.service.putChunk(
              {
                params: { artifactId: upload.artifact!.id, offset: '0' },
                headers: { sha256: await transportBytesDigest(body) },
                authority: proof,
                body,
              },
              this.session.receipt,
              signal
            );
            upload.acknowledgedBytes = upload.byteLength;
          } catch (error) {
            // The others finish the request they are in and take no new one.
            stopped = true;
            throw error;
          }
        }
      })
    );
    const unsendable = sending.find((result) => result.status === 'rejected');
    // One finalization per file, in order; the finalized files reach the journal a group at a time, and
    // whatever was finalized before a failure is journaled before the failure is reported.
    let done: number[] = [];
    const flush = async () => {
      const ids = new Set(done.map((index) => held[index]!.id));
      done = [];
      if (ids.size)
        await this.update((uploads) => {
          for (const item of uploads)
            if (ids.has(item.id)) {
              item.acknowledgedBytes = item.byteLength;
              item.finalized = true;
            }
        });
    };
    let failure: { error: unknown } | null = null;
    try {
      for (let index = 0; index < held.length; index++) {
        const upload = held[index]!;
        if (upload.finalized || alone.has(index)) continue;
        const artifact = upload.artifact!;
        // A file whose chunk was not sent is not finalized; the failure that stopped the sending follows.
        if (upload.acknowledgedBytes < upload.byteLength) continue;
        await this.session.exclusive(() =>
          this.session.service.call(
            'finalizeArtifact',
            { artifactId: artifact.id },
            {
              ...launchMutation(randomUUID()),
              authority: proof,
              sha256: upload.sha256,
              byteLength: upload.byteLength,
            },
            this.session.receipt,
            signal
          )
        );
        upload.acknowledgedBytes = upload.byteLength;
        upload.finalized = true;
        done.push(index);
        this.progress.upload?.(upload.label, upload.byteLength, upload.byteLength);
        if (done.length >= FINALIZE_GROUP) await flush();
      }
    } catch (error) {
      failure = { error };
    }
    // The failure that stopped the batch is the one reported, whatever the journal then answers.
    if (failure) {
      await flush().catch(() => {});
      throw failure.error;
    }
    await flush();
    if (unsendable) throw (unsendable as PromiseRejectedResult).reason;
    for (const index of alone) held[index]!.artifact = await this.upload(requests[index]!, signal);
    return held.map((upload) => upload.artifact!);
  }
  uploadJson(request: Omit<UploadRequest, 'source' | 'mediaType'> & { value: unknown }, signal: AbortSignal) {
    const { value, ...rest } = request;
    return this.upload({ ...rest, mediaType: 'application/json', source: { bytes: jsonBytes(value) } }, signal);
  }
  /**
   * Bounded content (at most 32 MiB), from the private store when held, otherwise fetched and checked
   * against the reference. Larger artifacts go to a file with `downloadFile`.
   */
  async download(ref: ContentRef, signal: AbortSignal): Promise<Buffer> {
    if (ref.byteLength > jsonArtifactBytes) throw new LaunchServiceError('INVALID_REQUEST', null, 'getContent');
    const held = await this.store.find(ref.sha256, ref.byteLength);
    if (held) return this.store.read(held);
    const parts: Uint8Array[] = [];
    for await (const part of artifactPieces(this.session.service, this.session.receipt, ref, signal)) parts.push(part);
    const content = Buffer.concat(parts);
    if ((await transportBytesDigest(content)) !== ref.sha256)
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
    return this.store.read(await this.store.put(content));
  }
  /**
   * An artifact of any permitted size, written to `destination` from verified bounded local bytes or
   * in 4 MiB pieces from the service. The file appears only after its length and digest match.
   */
  async downloadFile(ref: ContentRef, destination: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    // Results classification may already have fetched and verified these bytes.
    let cached: Buffer | null = null;
    if (ref.byteLength <= jsonArtifactBytes) {
      try {
        const held = await this.store.find(ref.sha256, ref.byteLength);
        if (held) cached = await this.store.read(held);
      } catch (error) {
        // Local damage does not affect the verified public copy.
        if (
          !(error instanceof JournalError && ['corrupt', 'unsafe'].includes(error.reason)) &&
          !['ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
        )
          throw error;
      }
    }
    const parts = cached ? [cached] : artifactPieces(this.session.service, this.session.receipt, ref, signal);
    const staged = `${destination}.${randomUUID()}.tmp`,
      hash = createHash('sha256');
    const output = await fs.open(staged, 'wx', 0o600);
    try {
      try {
        for await (const part of parts) {
          signal.throwIfAborted();
          hash.update(part);
          await output.writeFile(part);
        }
        await output.sync();
      } finally {
        await output.close();
      }
      if (hash.digest('hex') !== ref.sha256) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
      await fs.rename(staged, destination);
    } catch (error) {
      await fs.unlink(staged).catch(() => {});
      throw error;
    }
  }
  /**
   * A JSON artifact of at most 32 MiB, parsed against its schema. Only content that does not match its
   * reference or schema is an invalid response; cancellation, transport and storage failures pass through.
   */
  /** #179: a JSON artifact only when the private store already holds it: nothing is fetched. Null otherwise. */
  async heldJson<T>(ref: ContentRef, schema: z.ZodType<T>): Promise<T | null> {
    if (!jsonArtifactRefSchema.safeParse(ref).success) return null;
    const held = await this.store.find(ref.sha256, ref.byteLength).catch(() => null);
    if (!held) return null;
    try {
      return await parseResearchArtifact(ref, schema, await this.store.read(held));
    } catch {
      return null;
    }
  }
  async json<T>(ref: ContentRef, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    // A reference too large to be JSON is refused before anything is fetched or stored.
    if (!jsonArtifactRefSchema.safeParse(ref).success)
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
    const bytes = await this.download(ref, signal);
    try {
      return await parseResearchArtifact(ref, schema, bytes);
    } catch {
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
    }
  }
  /** Finalizes the files one execution produced as an immutable snapshot. The capture id makes it idempotent. */
  async snapshot(
    request: { proof: DispatchProof; runId: string; captureId: string; manifest: ContentRef },
    signal: AbortSignal
  ) {
    return this.session.mutate(
      `snapshot:${request.captureId}`,
      'finalizeSnapshot',
      {},
      (key) => ({
        ...launchMutation(key),
        authority: request.proof,
        runId: request.runId,
        executionId: request.proof.executionId,
        captureId: request.captureId,
        manifest: request.manifest,
      }),
      signal
    );
  }
}
