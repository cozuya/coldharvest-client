// A computation solve's private record becomes its go-v1.4 computation log at transfer (#15 C05).
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import {
  canonicalTransportJson,
  computationLogSchema,
  computationLimitBounds,
  computationLogV3Capacity,
  fileBudgetComputationLimitBounds,
  legacyComputationLimitBounds,
  fileAccountingSchema,
  fileDiagnosticsSchema,
  safeRelativePathSchema,
  sha256Schema,
  transportDigest,
  transportPathKey,
} from '@coldharvest/contracts/go-v1';
import {
  accountedRecord,
  salvageRecord,
  computationRecordBytes,
  protectHostBytes,
  protectHostText,
  hasEncodedHostPath,
  validHostPaths,
  withoutPartialHostPaths,
  type ComputationRecord,
} from '../providers/computation.ts';
import { containsEncodedText } from '../providers/private-text.ts';
import { digest, readPrivate } from '../providers/storage.ts';
import type { PreparedExecution } from '../providers/types.ts';
import { JournalError } from '../persistence/journal.ts';
import { settlePublishedFile } from '../persistence/atomic-file.ts';
import type { Authority, EvidenceTransfer } from './transfer.ts';

// Issue 28 B04: optional v2 diagnostics must each be schema-valid and bind the accounting they
// describe: the live peak's time/count/completeness, and the final capture's time/count/completeness.
// A record without them (every earlier v2 record) stays valid; a contradictory one is not evidence.
function validDiagnostics(record: ComputationRecord): boolean {
  const value: unknown = record.fileDiagnostics;
  if (value === undefined) return true;
  if (!accountedRecord(record) || !value || typeof value !== 'object') return false;
  const entries = Object.entries(value);
  if (entries.length !== 3 || !['livePeak', 'liveOverrun', 'finalCapture'].every((key) => key in value)) return false;
  const parsed: Record<string, ReturnType<typeof fileDiagnosticsSchema.parse> | null> = {};
  for (const [key, item] of entries) {
    if (item === null) {
      parsed[key] = null;
      continue;
    }
    const result = fileDiagnosticsSchema.safeParse(item);
    if (!result.success || result.data.phase !== (key === 'finalCapture' ? 'final_capture' : 'live')) return false;
    parsed[key] = result.data;
  }
  const accounting = record.fileAccounting!;
  const peak = parsed.livePeak,
    final = parsed.finalCapture;
  if (
    peak &&
    (!accounting.livePeak ||
      peak.observedAt !== accounting.livePeak.observedAt ||
      peak.files !== accounting.livePeak.files ||
      peak.complete !== accounting.livePeak.complete)
  )
    return false;
  return (
    !final ||
    (final.observedAt === accounting.capture.capturedAt &&
      final.files === accounting.capture.enumeratedFiles &&
      final.complete === accounting.capture.complete)
  );
}

export interface ComputationEvidence {
  readonly record: ComputationRecord;
  readonly files: readonly { path: string; bytes: Buffer }[];
  readonly missing: boolean;
}
// Modern accounting is authoritative even when a record lacks the legacy convenience flag.
// A publishable partial log must still trigger private survivor recovery.
export function hasCaptureGap(record: ComputationRecord): boolean {
  return !!record.captureIncomplete || record.fileAccounting?.capture.complete === false;
}
export class MissingComputationRecordError extends Error {
  constructor() {
    super('The private computation record is missing, changed or incomplete.');
  }
}
type EvidenceIdentity = { sha256: string; byteLength?: number; path?: string };

// A corrupt immutable cache entry must remain untouched. Keep the readable original and let the
// caller report a computation gap. A local storage failure (a full disk, an I/O or descriptor error)
// can clear, so it propagates like journal/transport failures and the whole delivery is retried.
export async function cacheComputation(transfer: Pick<EvidenceTransfer, 'store'>, bytes: Buffer) {
  try {
    return await transfer.store.put(bytes);
  } catch (error) {
    if (error instanceof JournalError && ['corrupt', 'unsafe'].includes(error.reason)) return null;
    throw error;
  }
}

// Descriptor exhaustion, I/O and resource errors can clear. They are not proof that local evidence is
// gone, so they propagate and the whole delivery is retried instead of reporting a permanent gap.
export const transientLocalError = (error: unknown) =>
  ['EMFILE', 'ENFILE', 'EIO', 'EAGAIN', 'EBUSY', 'ENOMEM', 'EINTR'].includes(
    (error as NodeJS.ErrnoException)?.code ?? ''
  );

// Retained evidence can change after a crash. Never wait on a FIFO or allocate the replacement's
// size: the private record's bounded byte length is the only admitted read size.
async function readProducedFile(directory: string, file: ComputationRecord['files'][number]): Promise<Buffer> {
  const location = path.join(directory, 'computation', 'files', ...file.path.split('/'));
  await settlePublishedFile(path.dirname(location), path.basename(location));
  const handle = await fs.open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== file.byteLength)
      throw new Error('changed computation file');
    const bytes = Buffer.alloc(file.byteLength + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const result = bytes.subarray(0, offset);
    if (result.length !== file.byteLength || digest(result) !== file.sha256)
      throw new Error('changed computation file');
    return result;
  } finally {
    await handle.close();
  }
}

// The private record and the retained files beside the receipt. Any change since the receipt is an
// evidence gap (the caller reports it), never a silently different log.
export async function readComputationEvidence(
  directory: string,
  binding: { readonly recordSha256: string } | undefined,
  recover?: (identity: EvidenceIdentity) => Promise<Buffer | null>
): Promise<ComputationEvidence | null> {
  const record = await readComputationRecord(directory, binding, recover);
  if (!record) return null;
  const files = [];
  let missing = recordHasGap(record);
  for (const file of record.files) {
    const bytes = await readRecordedFile(directory, file, recover);
    if (bytes) files.push({ path: file.path, bytes });
    else missing = true;
  }
  return { record, files, missing };
}
/** What of a record says its capture is incomplete before any file is read. */
export const recordHasGap = (record: ComputationRecord): boolean =>
  !!record.unaccountedCommands || (!!record.captureIncomplete && !record.fileAccounting);
/**
 * One file of the record: its exact bytes from the capture or, failing that, from `recover`, or null when
 * neither holds them. Read one at a time by a caller that must not hold the whole capture (#49).
 */
export async function readRecordedFile(
  directory: string,
  file: ComputationRecord['files'][number],
  recover?: (identity: EvidenceIdentity) => Promise<Buffer | null>
): Promise<Buffer | null> {
  let bytes: Buffer | null = null;
  try {
    bytes = await readProducedFile(directory, file);
  } catch (error) {
    if (transientLocalError(error)) throw error;
    bytes = null;
  }
  bytes ??= (await recover?.(file)) ?? null;
  return bytes && bytes.length === file.byteLength && digest(bytes) === file.sha256 ? bytes : null;
}
/** The private record alone, checked as `readComputationEvidence` checks it; its files are not read. */
export async function readComputationRecord(
  directory: string,
  binding: { readonly recordSha256: string } | undefined,
  recover?: (identity: EvidenceIdentity) => Promise<Buffer | null>
): Promise<ComputationRecord | null> {
  if (!binding) return null;
  let text: string | null = null;
  try {
    await settlePublishedFile(directory, 'computation.json');
    text = await readPrivate(directory, 'computation.json', computationRecordBytes);
    if (digest(text) !== binding.recordSha256) text = null;
  } catch (error) {
    if (transientLocalError(error)) throw error;
  }
  if (text === null) text = (await recover?.({ sha256: binding.recordSha256 }))?.toString('utf8') ?? null;
  if (text === null || digest(text) !== binding.recordSha256) throw new MissingComputationRecordError();
  let record: ComputationRecord;
  try {
    record = JSON.parse(text);
  } catch {
    throw new MissingComputationRecordError();
  }
  const sourceOmission = record?.verificationSourceOmission;
  if (
    !record ||
    (sourceOmission != null &&
      (!['unsafePath', 'fileLimit', 'sizeLimit'].includes(sourceOmission) ||
        !(record.omittedFiles?.[sourceOmission] > 0))) ||
    ![
      'coldharvest-computation-record-v1',
      'coldharvest-computation-record-v2',
      'coldharvest-computation-record-v3',
      'coldharvest-computation-record-v4',
    ].includes(record.format) ||
    (accountedRecord(record)
      ? !fileAccountingSchema.safeParse(record.fileAccounting).success
      : record.fileAccounting !== undefined) ||
    !validDiagnostics(record) ||
    !Array.isArray(record.files) ||
    record.files.length >
      (salvageRecord(record)
        ? computationLogV3Capacity.files
        : record.format === 'coldharvest-computation-record-v2'
          ? computationLimitBounds.maxFiles
          : legacyComputationLimitBounds.maxFiles) ||
    record.files.some(
      (file) =>
        !file ||
        (accountedRecord(record) && !['research', 'runtime'].includes(file.root ?? '')) ||
        !safeRelativePathSchema.safeParse(file.path).success ||
        !sha256Schema.safeParse(file.sha256).success ||
        !Number.isSafeInteger(file.byteLength) ||
        file.byteLength < 0 ||
        file.byteLength > computationLimitBounds.maxFileBytes
    ) ||
    // A v3/v4 salvage capture retains at most 2 GiB in aggregate (the contract ceiling; the profile may pin less).
    (salvageRecord(record) &&
      record.files.reduce((total, file) => total + file.byteLength, 0) >
        fileBudgetComputationLimitBounds.retainedBytes) ||
    (accountedRecord(record) &&
      (!record.omittedFiles ||
        ![record.omittedFiles.unsafePath, record.omittedFiles.fileLimit, record.omittedFiles.sizeLimit].every(
          (value) => Number.isSafeInteger(value) && value >= 0
        ) ||
        record.fileAccounting!.capture.enumeratedFiles !==
          record.files.length +
            record.omittedFiles.unsafePath +
            record.omittedFiles.fileLimit +
            record.omittedFiles.sizeLimit))
  )
    throw new MissingComputationRecordError();
  return record;
}

// A crash after record persistence but before outcome.json leaves useful private evidence, without
// any authority to claim a terminal outcome. Version its archival labels because a later receipt
// or a still-settling writer may describe a different record; never install a guessed binding.
export async function readUnboundComputationEvidence(
  directory: string,
  recover: (identity: EvidenceIdentity) => Promise<Buffer | null>
) {
  let text: string;
  try {
    await settlePublishedFile(directory, 'computation.json');
    text = await readPrivate(directory, 'computation.json', computationRecordBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const version = digest(text);
  return { version, evidence: (await readComputationEvidence(directory, { recordSha256: version }, recover))! };
}

// Recovery uses only hash-bound local blobs or finalized artifacts from this invocation.
export async function recoverComputationBytes(
  transfer: EvidenceTransfer,
  identity: EvidenceIdentity,
  signal: AbortSignal
): Promise<Buffer | null> {
  try {
    const retained =
      identity.byteLength === undefined
        ? await transfer.store.findDigest(identity.sha256, computationRecordBytes)
        : await transfer.store.find(identity.sha256, identity.byteLength);
    if (retained) return await transfer.store.read(retained);
  } catch (error) {
    // A damaged local cache is not proof that the server lacks the evidence. Leave the damaged
    // bytes untouched and try the verified download path before reporting a computation gap.
    // A transient read error proves neither: the whole delivery is retried.
    if (transientLocalError(error)) throw error;
  }
  const uploads = (await transfer.session.entry()).uploads.filter(
    (value) =>
      value.artifact?.sha256 === identity.sha256 &&
      (identity.byteLength === undefined || value.artifact.byteLength === identity.byteLength)
  );
  for (const upload of uploads) {
    // The server can have finalized before its acknowledgment reached the local journal.
    if (!upload.finalized) {
      const { artifact } = await transfer.session.service.call(
        'getArtifact',
        { artifactId: upload.artifact!.id },
        undefined,
        transfer.session.receipt,
        signal
      );
      if (artifact.state !== 'finalized') continue;
    }
    try {
      return await transfer.store.read(await transfer.download(upload.artifact!, signal));
    } catch (error) {
      // Download deliberately refuses to overwrite a corrupt immutable cache entry. That remains
      // an explicit evidence gap, not an exception that prevents the terminal failure receipt.
      // Storage that can clear (a full disk, I/O or descriptor errors) is retried instead.
      if (
        transientLocalError(error) ||
        (error instanceof JournalError
          ? !['corrupt', 'unsafe'].includes(error.reason)
          : !['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      )
        throw error;
    }
  }
  return null;
}

// Withheld or incomplete evidence still belongs in the private archive. The record retains command
// outputs inline; each accessible produced file is uploaded separately, never exposed to a critique.
export async function uploadPrivateComputation(
  transfer: Pick<EvidenceTransfer, 'upload' | 'store'>,
  prepared: PreparedExecution,
  evidence: ComputationEvidence,
  authority: Extract<Authority, { kind: 'issued_dispatch' | 'continuation_input' }>,
  signal: AbortSignal,
  unboundVersion?: string
): Promise<boolean> {
  const id = prepared.request.executionId;
  let missing = false;
  const upload = async (label: string, bytes: Buffer) => {
    const retained = await cacheComputation(transfer, bytes);
    if (!retained) {
      missing = true;
      return;
    }
    await transfer.upload(
      prepared.request.task.id,
      `computation-private:${id}:${unboundVersion ? `partial:${unboundVersion}:` : ''}${label}`,
      retained,
      'private_input',
      async () => ({ ...authority, kind: 'continuation_input' }),
      signal
    );
  };
  await upload('record', Buffer.from(canonicalTransportJson(evidence.record)));
  // go-v1.8 v3 records (#46): the private record names every file, its root and its hash, so identical bytes from the
  // same root are archived once.
  const reuse = salvageRecord(evidence.record);
  const roots = new Map(evidence.record.files.map((file) => [file.path, file.root ?? '']));
  const archived = new Set<string>();
  for (const file of evidence.files) {
    const content = `${roots.get(file.path) ?? ''}:${digest(file.bytes)}:${file.bytes.length}`;
    if (reuse && archived.has(content)) continue;
    archived.add(content);
    await upload(`file:${await transportDigest(file.path)}`, file.bytes);
  }
  return missing;
}

// The public form of command text, outputs and produced files: exact host-path spellings become tokens,
// and a truncated output drops partial paths at its cuts. A cwd or produced-file path naming a host
// spelling becomes unavailable or an opaque alias (as do Claude runtime names, which encode the uid and
// cwd). Any other encoding of a host path that survives withholds the whole log, like a private-input
// echo. The private record is unchanged; upload labels keep the original paths.
export function publicComputation(evidence: ComputationEvidence, provider?: string) {
  const plan = planPublicComputation(
    evidence.record,
    evidence.files.map((file) => file.path),
    provider
  );
  if (!plan) return null;
  const files = [];
  for (const [index, file] of evidence.files.entries()) {
    const shown = plan.file(index, file.bytes);
    if (!shown) return null;
    files.push(shown);
  }
  return { commands: plan.commands, files };
}
/**
 * Whether a file's bytes withhold the whole log: they name the host in an encoding that cannot be tokenized,
 * before or after the exact spellings are replaced. It depends on the record's host paths alone, so a caller
 * can ask it of each file as it first reads it.
 */
export function withholdsPublicComputation(record: ComputationRecord, original: Buffer): boolean {
  const paths = record.hostPaths;
  if (!validHostPaths(paths)) return true;
  if (hasEncodedHostPath(original.toString('utf8'), paths)) return true;
  return containsEncodedText(
    protectHostBytes(original, paths).toString('utf8'),
    paths.map((entry) => entry.value)
  );
}
/**
 * The public form in two steps, for a caller that reads the files one at a time (#49): everything the record
 * alone decides (the commands, and the path each present file is shown under), then each file's bytes. Null
 * from either step withholds the whole log, exactly as `publicComputation` does: a caller must have asked
 * for every present file before it publishes any of them. `present` is the paths of the files whose bytes
 * exist, in the record's order; `file` takes an index into it.
 */
export function planPublicComputation(record: ComputationRecord, present: readonly string[], provider?: string) {
  const paths = record.hostPaths;
  if (!validHostPaths(paths) || record.encodedHostPath) return null;
  if (
    record.commands.some(
      (command) => hasEncodedHostPath(command.command, paths) || hasEncodedHostPath(command.output, paths)
    )
  )
    return null;
  const values = paths.map((entry) => entry.value);
  const exposed = (text: string) => containsEncodedText(text, values);
  const commands = record.commands.map(({ output, shown, ...command }) => ({
    ...command,
    ...shown,
    cwd: command.cwd !== null && exposed(command.cwd) ? null : command.cwd,
    output: Buffer.from(
      protectHostText(command.truncated ? withoutPartialHostPaths(output, paths, true) : output, paths)
    ),
  }));
  const aliased = (file: string) => exposed(file) || (provider === 'anthropic' && file.startsWith('runtime/'));
  // A file's alias is decided by the record alone (its place among the recorded files, and their names),
  // never by which files are present: a file that leaves the capture between two deliveries of one
  // execution must not rename the others, whose uploads are already on record under their names. For a
  // complete capture these are the names the survivors' own numbering gave.
  // (A path the record does not name, which no capture read from disk has, is numbered after the recorded ones.)
  const recorded = new Set(record.files.map((file) => file.path));
  const named = [...record.files.map((file) => file.path), ...present.filter((file) => !recorded.has(file))];
  const used = new Set(named.filter((file) => !aliased(file)).map((file) => transportPathKey(file)));
  const aliases = new Map<string, string>();
  named.forEach((file, index) => {
    if (aliases.has(file)) return;
    let shownPath = file;
    if (aliased(file)) {
      const prefix = provider === 'anthropic' ? `${file.split('/')[0]}/` : '';
      const base = `${prefix}file-${String(index + 1).padStart(3, '0')}`;
      shownPath = base;
      for (let suffix = 2; used.has(transportPathKey(shownPath)); suffix++) shownPath = `${base}-${suffix}`;
      used.add(transportPathKey(shownPath));
    }
    aliases.set(file, shownPath);
  });
  const shownPaths = present.map((file) => aliases.get(file)!);
  if (
    commands.some((command) => exposed(command.command) || exposed(command.output.toString('utf8'))) ||
    shownPaths.some((shownPath) => exposed(shownPath))
  )
    return null;
  // The first record of a path, as a scan would find it.
  const originals = new Map<string, ComputationRecord['files'][number]>();
  for (const entry of record.files) if (!originals.has(entry.path)) originals.set(entry.path, entry);
  return {
    commands,
    shownPaths,
    /**
     * The public form of the present file at `index`, or null when its bytes still name the host. `asked`
     * says the caller already put `withholdsPublicComputation` to these exact bytes (the record's digest
     * names them), so the answer is not computed a second time.
     */
    file(index: number, original: Buffer, asked = false) {
      if (!asked && withholdsPublicComputation(record, original)) return null;
      const bytes = protectHostBytes(original, paths);
      const filePath = present[index]!;
      return {
        path: filePath,
        shownPath: shownPaths[index]!,
        bytes,
        ...(accountedRecord(record)
          ? {
              provenance: {
                root: originals.get(filePath)!.root!,
                original: { sha256: digest(original), byteLength: original.length },
                transformation: bytes.equals(original) ? ('none' as const) : ('host_path_redaction' as const),
                execution: 'unverified' as const,
              },
            }
          : {}),
      };
    },
  };
}

// Every retained command output and produced file is a separate research output of this execution, then
// the canonical log bytes. Upload labels are idempotent, so a retried transfer never uploads twice.
export async function uploadComputationLog(
  transfer: Pick<EvidenceTransfer, 'upload' | 'store'>,
  prepared: PreparedExecution,
  evidence: ComputationEvidence,
  authority: Authority,
  signal: AbortSignal
) {
  const shown = publicComputation(evidence, prepared.request.task.model.provider);
  if (evidence.missing || evidence.record.privateEcho || evidence.record.unrepresentableCommands || !shown)
    throw new Error('computation evidence requires private retention');
  const id = prepared.request.executionId,
    taskId = prepared.request.task.id;
  const upload = async (label: string, bytes: Buffer) => {
    const retained = await cacheComputation(transfer, bytes);
    return retained ? transfer.upload(taskId, label, retained, 'research_output', async () => authority, signal) : null;
  };
  const commands = [];
  let missing = false;
  for (const { output, ...command } of shown.commands) {
    const combined = await upload(`computation:${id}:command:${command.sequence}`, output);
    if (!combined) {
      missing = true;
      continue;
    }
    commands.push({
      ...command,
      output: { combined },
    });
  }
  const files = [];
  // go-v1.8 v3 logs (#46): identical captured bytes from the same capture root reuse one uploaded artifact within a
  // log, so a runaway salvage of thousands of identical tiny files (locks, empty caches) is one upload. Research and
  // runtime copies never share an artifact (export classifies artifacts by root). Each entry keeps its own path and
  // provenance. Earlier formats keep one upload per file, exactly as before.
  const reuse = salvageRecord(evidence.record);
  const reused = new Map<string, Awaited<ReturnType<typeof upload>>>();
  for (const file of shown.files) {
    const content = `${file.provenance?.root ?? ''}:${digest(file.bytes)}:${file.bytes.length}`;
    const artifact =
      (reuse ? reused.get(content) : undefined) ??
      (await upload(`computation:${id}:file:${await transportDigest(file.path)}`, file.bytes));
    if (artifact) reused.set(content, artifact);
    if (!artifact) {
      missing = true;
      continue;
    }
    // Exact names stay in the private record; aliases are stable within this immutable log.
    files.push({ path: file.shownPath, artifact, ...(file.provenance ? { provenance: file.provenance } : {}) });
  }
  if (missing) return null;
  const log = computationLogSchema.parse({
    format:
      evidence.record.format === 'coldharvest-computation-record-v4'
        ? 'computation-log-v4'
        : evidence.record.format === 'coldharvest-computation-record-v3'
          ? 'computation-log-v3'
          : evidence.record.format === 'coldharvest-computation-record-v2'
            ? 'computation-log-v2'
            : 'computation-log-v1',
    ...(evidence.record.fileAccounting ? { fileAccounting: evidence.record.fileAccounting } : {}),
    mode: 'native_sandbox',
    commands,
    omittedCommands: evidence.record.omittedCommands,
    files,
    omittedFiles: evidence.record.omittedFiles,
  });
  const uploaded = await upload(`computation:${id}:log`, Buffer.from(canonicalTransportJson(log)));
  return uploaded ? { log: uploaded, files } : null;
}
