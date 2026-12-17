import {
  contentRefSchema,
  idSchema,
  safeRelativePathSchema,
  snapshotManifestSchema,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { readArtifactBytes, readArtifactJson } from './artifacts.ts';
import { LaunchServiceError, type LaunchService } from './service.ts';
import type { VerificationContext } from './verification-inputs.ts';
import { VerificationSourceTreeError, verificationSha256 } from './verification-snapshot.ts';

const proofBytes = 64 * 1024;
const proofFileLimit = 8;
/** The filename rule before CH-220218; an inventory saved under it stays valid. */
const proofName = /(?:^|\/)(?:proof|solution)\.(?:md|txt)$/iu;
/** A file named as the proof, in any of the written formats: read first. */
const namedProof = /(?:^|\/)(?:proof|solution)\.(?:md|markdown|txt|tex)$/iu;
/** Then the written formats ahead of plain text, which is more often a program's output. */
const proofRank = (relativePath: string) =>
  namedProof.test(relativePath) ? 0 : /\.(?:md|markdown|tex)$/iu.test(relativePath) ? 1 : 2;
/**
 * CH-220218: the solve's written solution may have any name (`non-tight-cover.md`): every Markdown, text or TeX file of
 * the snapshot is the informal proof, outside hidden folders (the harness's own `.coldharvest/` records).
 */
const proofText = /\.(?:md|markdown|txt|tex)$/iu;
export const informalProofPath = (relativePath: string) =>
  proofText.test(relativePath) && !relativePath.split('/').some((part) => part.startsWith('.'));
export const archiveSchema = z.strictObject({
  resultRevisionId: idSchema,
  files: z
    .array(
      z.strictObject({
        relativePath: safeRelativePathSchema,
        artifact: contentRefSchema,
        source: z.string().min(1).max(proofBytes),
      })
    )
    .max(proofFileLimit),
  omitted: z.number().int().nonnegative(),
});

type Archive = z.infer<typeof archiveSchema>;
export type InformalProof = Archive['files'];
export type ArchiveOptions = {
  service: Pick<LaunchService, 'call' | 'getContent'>;
  receipt: string;
  signal: AbortSignal;
  checkPublicEvidence?: (value: string) => void;
  /**
   * HW-C2 (go-v2.40): another participant's result. Its workflow and tasks are the solver's own, so the informal proof
   * comes from the result's public research snapshot that `findVerificationTarget` names (null: none recorded).
   */
  foreign?: { snapshotId: string | null };
};

function missingArchive(error: unknown): null {
  if (error instanceof LaunchServiceError && error.code === 'NOT_FOUND') return null;
  throw error;
}

function missingContent(error: unknown): null {
  if (error instanceof LaunchServiceError && error.code === 'UPLOAD_INCOMPLETE') return null;
  return missingArchive(error);
}

/** The selected result's public research snapshot (the solve's files), or null where none is recorded. */
export async function proofManifest(
  context: VerificationContext,
  { service, receipt, signal, foreign }: ArchiveOptions
) {
  if (foreign) {
    if (!foreign.snapshotId) return null;
    const record = await service.call('getSnapshot', { snapshotId: foreign.snapshotId }, undefined, receipt, signal);
    return readArtifactJson(service, receipt, record.manifest, snapshotManifestSchema, signal);
  }
  const { attemptId, problem } = context.attempt;
  const { resultRevisionId } = context.claim;

  const response = await service
    .call('getWorkflow', { workflowId: attemptId }, undefined, receipt, signal)
    .catch(missingArchive);
  if (!response) return null;
  const { workflow } = response;
  if (workflow.id !== attemptId) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getWorkflow');
  const adopted = workflow.results.find(({ id }) => id === resultRevisionId);
  if (!workflow.runId || !adopted) return null;

  // The server binds a critique's result ID to the exact accepted solve snapshot.
  const critiques = workflow.tasks.filter(
    ({ role, runId, targetVersionId }) =>
      role === 'critique' && runId === workflow.runId && targetVersionId === problem.targetVersionId
  );
  let snapshotId: string | undefined;
  let missingTask: LaunchServiceError | undefined;
  for (const { id } of critiques) {
    const detail = await service.call('getTask', { taskId: id }, undefined, receipt, signal).catch((error: unknown) => {
      if (!(error instanceof LaunchServiceError) || error.code !== 'NOT_FOUND') throw error;
      missingTask = error;
      return null;
    });
    if (!detail) continue;
    const { task } = detail;
    if (
      task.id !== id ||
      task.workflowId !== attemptId ||
      task.runId !== workflow.runId ||
      task.targetVersionId !== problem.targetVersionId ||
      task.profile.role !== 'critique'
    )
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'getTask');
    if (task.critiqueTarget?.resultId === adopted.id) {
      snapshotId = task.critiqueTarget.snapshotId;
      break;
    }
  }
  if (!snapshotId) {
    if (missingTask) throw missingTask;
    return null;
  }
  // After the selected critique names a snapshot, even a 404 for its inventory
  // leaves the selection unknown. Retry before freezing any provider input.
  const record = await service.call('getSnapshot', { snapshotId }, undefined, receipt, signal);
  return readArtifactJson(service, receipt, record.manifest, snapshotManifestSchema, signal);
}

export async function archivedProof(context: VerificationContext, options: ArchiveOptions): Promise<Archive> {
  const manifest = await proofManifest(context, options);
  const paths = context.claim.standingRecordResult?.evidencePaths;
  const result = await readInformalProofFiles(
    manifest?.entries ?? [],
    options.service,
    options.receipt,
    options.signal,
    options.checkPublicEvidence,
    paths
  );
  if (paths?.length && result.omitted)
    throw new VerificationSourceTreeError(
      'The declared record witness could not be loaded completely. Verification needs every declared witness file as UTF-8 text within ' +
        proofFileLimit +
        ' files and ' +
        proofBytes / 1024 +
        ' KiB in total.'
    );
  return { resultRevisionId: context.claim.resultRevisionId, ...result };
}

// A preview could freeze its selection before any dispatch used it. Selection limits have since changed.
export async function checkArchiveMembership(
  archive: Archive,
  context: VerificationContext,
  options: ArchiveOptions,
  allowUnavailable = false
) {
  if (!archive.files.length) return true;
  const manifest = await proofManifest(context, options).catch((error: unknown) => {
    options.signal.throwIfAborted();
    if (
      allowUnavailable &&
      error instanceof LaunchServiceError &&
      (error.code === 'NOT_FOUND' || error.code === 'UPLOAD_INCOMPLETE')
    )
      return null;
    throw error;
  });
  if (!manifest && allowUnavailable) return false;
  for (const file of archive.files) {
    const entry = manifest?.entries.find(({ relativePath }) => relativePath === file.relativePath);
    if (
      !entry ||
      entry.artifact.id !== file.artifact.id ||
      entry.artifact.sha256 !== file.artifact.sha256 ||
      entry.artifact.byteLength !== file.artifact.byteLength
    )
      throw new VerificationSourceTreeError(
        'The saved informal proof could not be confirmed against the selected solve.'
      );
  }
  return true;
}

export async function readInformalProofFiles(
  entries: z.infer<typeof snapshotManifestSchema>['entries'],
  service: Pick<LaunchService, 'getContent'>,
  receipt: string,
  signal: AbortSignal,
  checkPublicEvidence?: (value: string) => void,
  witnessPaths?: readonly string[]
) {
  const selected = witnessPaths?.length ? new Set(witnessPaths) : null;
  const result: Pick<Archive, 'files' | 'omitted'> = { files: [], omitted: 0 };
  let remaining = proofBytes;
  // Permit a second set of candidates when archived entries are unavailable or not text.
  let readsLeft = 2 * proofFileLimit;
  let downloadLeft = 2 * proofBytes;
  // Files named as the proof come first, so the limits below leave out other notes before them.
  const ordered = selected
    ? entries
    : [...entries].sort((a, b) => proofRank(a.relativePath) - proofRank(b.relativePath));
  for (const { relativePath, artifact } of ordered) {
    if (selected ? !selected.delete(relativePath) : !informalProofPath(relativePath)) continue;
    if (
      artifact.byteLength === 0 ||
      result.files.length === proofFileLimit ||
      artifact.byteLength > remaining ||
      !readsLeft ||
      artifact.byteLength > downloadLeft
    ) {
      result.omitted++;
      continue;
    }
    readsLeft--;
    const bytes = await readArtifactBytes(service, receipt, artifact, remaining, signal).catch(missingContent);
    if (!bytes) {
      result.omitted++;
      continue;
    }
    downloadLeft -= bytes.byteLength;
    let source: string;
    try {
      source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      result.omitted++;
      continue;
    }
    if (!source.trim() || source.includes('\0')) {
      result.omitted++;
      continue;
    }
    try {
      checkProofPrivacy(relativePath, source, checkPublicEvidence);
    } catch (error) {
      if (!(error instanceof VerificationSourceTreeError)) throw error;
      result.omitted++;
      continue;
    }
    remaining -= bytes.byteLength;
    result.files.push({ relativePath, artifact, source });
  }
  result.omitted += selected?.size ?? 0;
  return result;
}

export function checkProofPrivacy(relativePath: string, source: string, check?: (value: string) => void) {
  check?.(relativePath);
  check?.(source);
  // Older previews accepted NUL-containing UTF-8, including UTF-16 ASCII text.
  if (source.includes('\0')) check?.(source.replaceAll('\0', ''));
}

export function checkInformalProof(proof: Archive, context: VerificationContext, options: ArchiveOptions) {
  let remaining = proofBytes;
  const witnessPaths = context.claim.standingRecordResult?.evidencePaths ?? [];
  if (proof.resultRevisionId !== context.claim.resultRevisionId)
    throw new VerificationSourceTreeError('The saved informal proof belongs to another result.');
  for (const { relativePath, artifact, source } of proof.files) {
    const bytes = Buffer.from(source);
    if (
      // A retained dispatch may have frozen an informal proof under the earlier filename rule (which also read hidden
      // folders).
      (!informalProofPath(relativePath) && !proofName.test(relativePath) && !witnessPaths.includes(relativePath)) ||
      !source.trim() ||
      bytes.byteLength > remaining ||
      bytes.byteLength !== artifact.byteLength ||
      verificationSha256(bytes) !== artifact.sha256
    )
      throw new VerificationSourceTreeError('The saved informal proof changed.');
    remaining -= bytes.byteLength;
    checkProofPrivacy(relativePath, source, options.checkPublicEvidence);
  }
}
