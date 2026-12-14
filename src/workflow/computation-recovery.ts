// Unknown native work is evidence-only recovery: never construct an executor or claim completion.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import {
  canonicalTransportJson,
  legacyComputationLimitBounds,
  compareEvidencePaths,
  transportDigest,
} from '@coldharvest/contracts/go-v1';
import { computationRecordBytes, traversalEntries, type RetainedFile } from '../providers/computation.ts';
import { profileComputation } from '../providers/profile-budget.ts';
import { sandboxRuntimeRoot } from '../providers/codex-sandbox.ts';
import { digest, privateDirectory, readPrivate } from '../providers/storage.ts';
import { ProviderError, type AnyRequest, type PreparedExecution } from '../providers/types.ts';
import { directoryHandlePath, resourceForkBytes, supportsDirectoryHandles } from '../persistence/directory-handle.ts';
import { ImmutableFileError, isStagedFile, settlePublishedFile } from '../persistence/atomic-file.ts';
import {
  MissingComputationRecordError,
  readUnboundComputationEvidence,
  recoverComputationBytes,
  uploadPrivateComputation,
  cacheComputation,
  hasCaptureGap,
  transientLocalError,
} from './computation-evidence.ts';
import type { Authority, EvidenceTransfer } from './transfer.ts';

const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const filesystemError = (error: unknown) =>
  [
    'ENOENT',
    'EACCES',
    'EPERM',
    'EIO',
    'ELOOP',
    'ENOTDIR',
    'EISDIR',
    'EMFILE',
    'ENFILE',
    'ENOSPC',
    'EBADF',
    'EINVAL',
    'ENAMETOOLONG',
    'ENOTEMPTY',
    'EROFS',
  ].includes((error as NodeJS.ErrnoException)?.code ?? '');

async function boundedFile(location: string, limit: number): Promise<Buffer> {
  const handle = await fs.open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || (await resourceForkBytes(handle)))
      throw new Error('unavailable recovery file');
    const buffer = Buffer.alloc(Math.min(info.size, limit) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('changed recovery file');
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

// The sandbox locations recorded before dispatch, checked against the paths this client derives.
async function sandboxBinding(
  prepared: PreparedExecution<AnyRequest>
): Promise<{ scratch: string; runtime: string | null }> {
  const id = prepared.request.executionId;
  const scratch = path.join(path.dirname(path.dirname(prepared.directory)), 'scratch', id);
  const saved = JSON.parse(await readPrivate(prepared.directory, 'sandbox.json', 16384));
  if (
    saved.executionId !== id ||
    saved.scratch !== scratch ||
    (saved.runtime !== null &&
      (typeof saved.runtime !== 'string' ||
        path.dirname(saved.runtime) !== sandboxRuntimeRoot() ||
        !path.basename(saved.runtime).startsWith(`r-${id.slice(0, 8)}-`)))
  )
    throw new Error('invalid sandbox recovery binding');
  return { scratch, runtime: saved.runtime };
}

// Descriptor-relative, no-follow traversal, so a live command swapping a directory for a
// link cannot redirect the read.
async function noFollowFile(root: string, parts: readonly string[], limit: number): Promise<Buffer> {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let directory = await fs.open(root, flags);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = await fs.open(path.join(await directoryHandlePath(directory), part), flags);
      await directory.close();
      directory = next;
    }
    return await boundedFile(path.join(await directoryHandlePath(directory), parts.at(-1)!), limit);
  } finally {
    await directory.close();
  }
}

// A retained copy can be lost while the produced original survives in scratch or the runtime (or its
// retired copy). The bound record's digest authorizes those bytes; a changed original is not found.
export async function readOriginalComputationFile(
  prepared: PreparedExecution<AnyRequest>,
  file: RetainedFile
): Promise<Buffer | null> {
  if (!supportsDirectoryHandles) return null;
  let sandbox: Awaited<ReturnType<typeof sandboxBinding>>;
  try {
    sandbox = await sandboxBinding(prepared);
  } catch (error) {
    if (transientLocalError(error)) throw error;
    return null;
  }
  const [first, ...rest] = file.path.split('/');
  // Claude Code records disjoint scratch/ and runtime/ prefixes; Codex paths are scratch-relative.
  const candidates: [string, string[]][] = !sandbox.runtime
    ? [[sandbox.scratch, [first!, ...rest]]]
    : first === 'scratch'
      ? [[sandbox.scratch, rest]]
      : first === 'runtime'
        ? [
            sandbox.runtime,
            path.join(prepared.directory, 'runtime'),
            path.join(prepared.directory, 'runtime.partial'),
          ].map((root): [string, string[]] => [root, rest])
        : [];
  for (const [root, parts] of candidates) {
    if (!parts.length) continue;
    try {
      const bytes = await noFollowFile(root, parts, file.byteLength);
      if (bytes.length === file.byteLength && digest(bytes) === file.sha256) return bytes;
    } catch (error) {
      // An absent, swapped or unsafe original is simply not found; a transient error is retried.
      if (transientLocalError(error)) throw error;
    }
  }
  return null;
}

// A record may not exist yet, or may be torn on an older client. Keep bounded surviving files private
// and describe omissions explicitly. Hash-versioned labels allow a still-settling writer to change
// bytes without replacing an earlier archive. No record binding or terminal receipt is invented.
export async function archiveUnknownComputation(
  transfer: EvidenceTransfer,
  prepared: PreparedExecution,
  authority: Extract<Authority, { kind: 'continuation_input' }>,
  signal: AbortSignal,
  recoverSurvivors = false,
  // The receipt's readable bound record, already archived under its own labels: only survivors remain.
  boundRecordSha256?: string
): Promise<boolean> {
  let incomplete = false;
  if (boundRecordSha256 === undefined)
    try {
      const unbound = await readUnboundComputationEvidence(prepared.directory, (identity) =>
        recoverComputationBytes(transfer, identity, signal)
      );
      if (unbound) {
        const cacheMissing = await uploadPrivateComputation(
          transfer,
          prepared,
          unbound.evidence,
          authority,
          signal,
          unbound.version
        );
        // When the receipt's bound record is lost, a different readable record cannot certify that
        // all surviving files were listed. Always inventory the known execution in that recovery path.
        if (!unbound.evidence.missing && !hasCaptureGap(unbound.evidence.record) && !cacheMissing && !recoverSurvivors)
          return false;
        incomplete = true;
      }
    } catch (error) {
      if (
        !(error instanceof MissingComputationRecordError) &&
        !(error instanceof ImmutableFileError) &&
        !(error instanceof ProviderError && error.kind === 'storage') &&
        !(error instanceof TypeError) &&
        !filesystemError(error)
      )
        throw error;
      incomplete = true;
    }
  const id = prepared.request.executionId;
  const upload = async (label: string, bytes: Buffer) => {
    const retained = await cacheComputation(transfer, bytes);
    if (!retained) {
      incomplete = true;
      return null;
    }
    return transfer.upload(
      prepared.request.task.id,
      `computation-private:${id}:recovery:${label}`,
      retained,
      'private_input',
      async () => authority,
      signal
    );
  };
  // Even a syntactically incomplete record is useful private evidence.
  let fragment: Buffer | null = null;
  try {
    fragment = await boundedFile(path.join(prepared.directory, 'computation.json'), computationRecordBytes);
  } catch (error) {
    if (!absent(error)) incomplete = true;
  }
  if (fragment && digest(fragment) === boundRecordSha256) fragment = null;
  if (fragment) await upload(`record:${digest(fragment)}`, fragment);
  // A crash before publication linked the record leaves only its staging name beside the receipt.
  // Archive those bytes as they are; a staged record is never a published record or an outcome.
  let stagedRecords = 0;
  try {
    let listed = 0;
    for await (const entry of await fs.opendir(prepared.directory)) {
      signal.throwIfAborted();
      if (++listed > 4096) {
        incomplete = true;
        break;
      }
      if (!isStagedFile(entry.name, 'computation.json')) continue;
      let bytes: Buffer;
      try {
        if (stagedRecords >= 16) throw new Error('too many staged records');
        bytes = await boundedFile(path.join(prepared.directory, entry.name), computationRecordBytes);
      } catch (error) {
        if (!absent(error)) incomplete = true; // a vanished name settled beside its published record
        continue;
      }
      stagedRecords++;
      incomplete = true;
      await upload(`record:${digest(bytes)}`, bytes);
    }
  } catch (error) {
    if (!filesystemError(error)) throw error;
    incomplete = true;
  }

  const scratch = path.join(path.dirname(path.dirname(prepared.directory)), 'scratch', id);
  const roots = [
    { directory: path.join(prepared.directory, 'computation', 'files'), prefix: 'retained' },
    { directory: path.join(prepared.directory, 'runtime'), prefix: 'runtime-retained' },
    { directory: path.join(prepared.directory, 'runtime.partial'), prefix: 'runtime-partial' },
  ];
  let recordedSandbox = false;
  try {
    const saved = await sandboxBinding(prepared);
    recordedSandbox = true;
    if (saved.runtime) roots.push({ directory: saved.runtime, prefix: 'runtime' });
  } catch (error) {
    if (!absent(error)) incomplete = true;
  }
  const computation = prepared.request.task.profile ? profileComputation(prepared.request.task.profile) : null;
  if (recordedSandbox || computation) roots.push({ directory: scratch, prefix: 'scratch' });
  if (!recoverSurvivors && !recordedSandbox && !computation && !fragment && !stagedRecords && !incomplete) return false;
  // Live/orphaned commands may still mutate scratch. The directory handle pins each
  // directory and uses O_NOFOLLOW for children, so a swapped directory cannot redirect the reader.
  // Report a recovery gap on systems without a pinned directory path.
  if (!supportsDirectoryHandles) return true;
  const limits = computation?.limits ?? legacyComputationLimitBounds;
  // go-v1.8 (#46): a file-budget profile keeps up to its salvage count within its retained bytes, and its walk covers
  // retained copies beside their originals (twice the capture traversal). Earlier profiles keep their exact bounds.
  const budget = limits as typeof limits & { salvageFiles?: number; retainedBytes?: number };
  const keepFiles = budget.salvageFiles ?? limits.maxFiles;
  const keepBytes = budget.retainedBytes ?? limits.scratchBytes;
  const visitLimit = budget.salvageFiles === undefined ? 4096 : 2 * traversalEntries(budget);
  let visited = 0,
    bytesKept = 0,
    charged = 0,
    omitted = 0,
    found = false;
  type Artifact = NonNullable<Awaited<ReturnType<typeof upload>>>;
  const files: { path: string; artifact: Artifact }[] = [];
  // A retained copy and its surviving original are one produced file. Quotas charge each distinct
  // version of a logical path once; every copy stays listed with its own path (provenance).
  const claude = prepared.request.task.model.provider === 'anthropic';
  const logical = (name: string) => {
    const [root, ...rest] = name.split('/');
    const tail = rest.join('/');
    if (root === 'retained') return claude ? tail : `scratch/${tail}`;
    return root === 'runtime-retained' || root === 'runtime-partial' ? `runtime/${tail}` : name;
  };
  const versions = new Map<string, { sha256: string; artifact: Artifact }[]>();
  const visit = async (directory: string, relative: string, depth = 0, retained = false): Promise<void> => {
    signal.throwIfAborted();
    if (depth >= 32 || Buffer.byteLength(relative) > 4096) {
      omitted++;
      incomplete = true;
      return;
    }
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
    } catch (error) {
      if (!absent(error)) incomplete = true;
      return;
    }
    try {
      let fdPath: string;
      try {
        fdPath = await directoryHandlePath(handle);
      } catch (error) {
        if (!filesystemError(error) && !transientLocalError(error)) throw error;
        incomplete = true;
        return;
      }
      const staged: string[] = [];
      const archiveFile = async (entryName: string, staging = false) => {
        const name = `${relative}/${entryName}`;
        const location = path.join(fdPath, entryName);
        if (staging) {
          try {
            await fs.lstat(location);
          } catch (error) {
            if (!absent(error)) {
              omitted++;
              incomplete = true;
            }
            return;
          }
        }
        const key = logical(name);
        const known = versions.get(key);
        const full = () => charged >= keepFiles || bytesKept >= keepBytes;
        // Only a path with an archived version can be a free duplicate; otherwise skip unread.
        if (!known && full()) {
          omitted++;
          incomplete = true;
          return;
        }
        let bytes: Buffer;
        try {
          // Only client-owned retained files use immutable publication. Never unlink model-created
          // scratch/runtime links. Process final names before staging names so redundant links settle.
          if (retained && !staging) await settlePublishedFile(fdPath, entryName);
          bytes = await boundedFile(
            location,
            known ? limits.maxFileBytes : Math.min(limits.maxFileBytes, keepBytes - bytesKept)
          );
        } catch (error) {
          if (staging && absent(error)) return; // already settled beside its final name
          omitted++;
          incomplete = true;
          return;
        }
        const sha256 = digest(bytes);
        const copy = known?.find((version) => version.sha256 === sha256);
        if (copy) {
          files.push({ path: name, artifact: copy.artifact });
          return;
        }
        if (full() || bytesKept + bytes.length > keepBytes) {
          omitted++;
          incomplete = true;
          return;
        }
        charged++;
        bytesKept += bytes.length;
        const artifact = await upload(`file:${await transportDigest({ path: name, sha256 })}`, bytes);
        if (artifact) {
          files.push({ path: name, artifact });
          versions.set(key, [...(known ?? []), { sha256, artifact }]);
        } else omitted++;
      };
      // Node supports byte names here; the pinned opendir typings omit the 'buffer' encoding.
      for await (const entry of await fs.opendir(fdPath, { encoding: 'buffer' as BufferEncoding })) {
        signal.throwIfAborted();
        if (++visited > visitLimit) {
          incomplete = true;
          omitted++;
          break;
        }
        const rawName: unknown = entry.name;
        if (!Buffer.isBuffer(rawName)) {
          omitted++;
          incomplete = true;
          continue;
        }
        const entryName = rawName.toString('utf8');
        // Keep the original byte-named subtree on disk and report the recovery gap. A lossy
        // replacement name would otherwise look absent and falsely certify a complete archive.
        if (!Buffer.from(entryName).equals(rawName)) {
          omitted++;
          incomplete = true;
          continue;
        }
        const name = `${relative}/${entryName}`;
        if (Buffer.byteLength(name) > 4096) {
          omitted++;
          incomplete = true;
          continue;
        }
        const location = path.join(fdPath, entryName);
        if (entry.isDirectory()) await visit(location, name, depth + 1, retained);
        else if (!entry.isFile()) {
          omitted++;
          incomplete = true;
        } else if (retained && /^\.ch-stage-[a-f0-9]{32}-[a-f0-9-]{36}\.tmp$/.test(entryName)) staged.push(entryName);
        else await archiveFile(entryName);
        if (visited > visitLimit) break;
      }
      if (visited <= visitLimit)
        for (const name of staged) {
          signal.throwIfAborted();
          await archiveFile(name, true);
        }
    } catch (error) {
      if (!filesystemError(error)) throw error;
      incomplete = true;
    } finally {
      await handle.close();
    }
  };
  for (const root of roots) {
    if (visited > visitLimit) break;
    try {
      await privateDirectory(root.directory);
    } catch (error) {
      if (!absent(error)) incomplete = true;
      continue;
    }
    found = true;
    await visit(root.directory, root.prefix, 0, root.prefix === 'retained');
  }
  if (found || fragment || incomplete) {
    files.sort((a, b) => compareEvidencePaths(a.path, b.path));
    const bytes = Buffer.from(
      canonicalTransportJson({ format: 'computation-recovery-v1', executionId: id, files, omitted, incomplete })
    );
    await upload(`inventory:${digest(bytes)}`, bytes);
  }
  return incomplete;
}
