import { sanitizeTerminalText } from '../text.ts';
import { provesMoreThanAsked, verificationOutcome, verificationSpendBasis } from './verify-output.ts';
import { elapsedText } from '../ui/stage.ts';
import { displayPath } from '../text.ts';
import { publicationNextCommand, solvedElsewhere } from './publish/evidence.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  canonicalTransportJson,
  jsonArtifactBytes,
  researchOperations,
  safeRelativePathSchema,
  transportLimits,
  verificationBackTranslationApproves,
  verifyCompletedReviewSchema,
  verificationCheckSchema,
  verificationContextSchema,
  verificationResultSchema,
  verifyManifestSchema,
  verifyCheckerEvidenceSchema,
  verificationLanesSchema,
  jsonArtifactRefSchema,
} from '@coldharvest/contracts/go-v2';
import { backTranslationReceipts } from './verification-backtranslation.ts';
import { passedFidelity, verificationStatementStands } from './verification-fidelity.ts';
import { publishImmutable, settlePublishedFile, syncDirectory } from '../persistence/atomic-file.ts';
import { EXIT } from '../exit-codes.ts';
import { usdText } from '../providers/usage-report.ts';
import { readPrivate, readPrivateBytes } from '../providers/storage.ts';
import type { LocalUi } from '../ui/local.ts';
import { readArtifactJson, type ContentRef } from './artifacts.ts';
import type { NoveltyIndex, NoveltyIndexEntry } from './novelty-index.ts';
import { launchMutation, LaunchServiceError, type LaunchResponse, type LaunchService } from './service.ts';
import type { VerificationCheckedFile, VerificationLocalResult } from './verification-checker.ts';
import { archiveSchema, checkProofPrivacy } from './verification-archive.ts';
import {
  readVerificationJson,
  readVerificationPhaseResearch,
  retainVerificationJson,
  savedVerificationInput,
  spendIsMinimum,
  spendMinimumLabel,
} from './verification-phase.ts';
import {
  isVerificationSourcePath,
  verificationModuleName,
  VerificationSourceTreeError,
  verificationSha256,
  type VerificationSource,
} from './verification-snapshot.ts';
import { verificationWorkspace, VerificationWorkspaceError } from './verification-workspace.ts';

type Result = z.infer<typeof verificationResultSchema>;
export type VerificationFileIdentity = Omit<VerificationCheckedFile, 'bytes'> & { byteLength: number };
type FileIdentity = VerificationFileIdentity;
type Pending = Omit<Result, 'manifest' | 'checker'> & {
  unapprovedReview?: true | undefined;
  checker: VerificationLocalResult['checker'] | null;
  /** go-v2.42 (VF): the recorded checker of the earlier passing check an inherited proof carries. */
  inheritedChecker?: Result['checker'] | undefined;
  files: FileIdentity[];
};
type DeliveryOptions = {
  attemptSelector?: () => Promise<string>;
  service: Pick<LaunchService, 'call' | 'getContent' | 'putVerificationChunk'>;
  receipt: string;
  signal: AbortSignal;
  ui: Pick<LocalUi, 'line' | 'exact' | 'path'> & Partial<Pick<LocalUi, 'card' | 'outro'>>;
  index: Pick<NoveltyIndex, 'file' | 'upsert'>;
  localPaths: () => Promise<ReadonlyMap<string, string>>;
  checkPublicEvidence?: (value: string) => void;
  /** #92 B5: rebuilds the attempt's results folder (which then holds verify.md); its path, or null. */
  refreshResults?: (
    attemptId: string,
    signal: AbortSignal,
    report: 'novelty.md' | 'verify.md'
  ) => Promise<string | null>;
  commandName?: string;
  /**
   * #112: the saved results folder is on a Windows mount. The finished check is delivered from private Linux state,
   * its receipt stays there, and nothing is written to the saved Lean workspace or results folder.
   */
  retainedOnly?: boolean;
  /**
   * HW-C2 (go-v2.40): a check of another participant's result. It is not in this account's run index and has no
   * results folder; its end card names the solver and credits this verifier.
   */
  foreign?: {
    solver: string;
    runNumber: number;
    lease: { hold(checkId: string, mode: 'fresh' | 'saved' | 'delivery'): Promise<void> };
  };
  /** The owner's own attempt checked in a private workspace: no results folder here, and the index keeps its folder. */
  folderless?: true;
  /** Whether this machine ran the attempt's solve (publication needs its record of the solve's private inputs). */
  solvedHere?: (attemptId: string) => Promise<boolean>;
};

// All journal readers use the same local shape. An unmarked start keeps its historical
// forecast on resume. The marker is written before dispatch and stays off the wire.
export const verificationJournalStartSchema = researchOperations.startVerificationCheck.body.extend({
  reuseCandidate: z.string().uuid().optional(),
  /** go-v2.42 (VF): the earlier passing check whose frozen statement this check re-reviews. */
  rereviewCandidate: z.string().uuid().optional(),
  planning: z.literal('observations-v1').optional(),
  /** #192 W8b: the check is of a supplied proof (saved beside it), never one a model drafts. */
  supplied: z.literal(true).optional(),
});

export const verificationLocalScopeSchema = z.strictObject({
  draft: researchOperations.startVerificationCheck.response,
  context: verificationContextSchema,
  leanPath: z.string(),
  startedAt: z.iso.datetime(),
  informalProof: archiveSchema.optional(),
});

const filename = 'evidence/verification.json';
const provenancePath = 'evidence/provenance.json';
export const verificationProvenanceRecordSchema = z.strictObject({
  format: z.literal('coldharvest-verification-provenance-v1'),
  context: jsonArtifactRefSchema,
  lanes: verificationLanesSchema,
});
const capPauseName = 'cap-pause.json';
const artifactFile = (sha256: string) => 'artifact-' + sha256;
const key = (...parts: string[]) => {
  const hash = verificationSha256(JSON.stringify(parts));
  return (
    hash.slice(0, 8) +
    '-' +
    hash.slice(8, 12) +
    '-4' +
    hash.slice(13, 16) +
    '-8' +
    hash.slice(17, 20) +
    '-' +
    hash.slice(20, 32)
  );
};
const fileIdentity = z.strictObject({
  relativePath: safeRelativePathSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  byteLength: z.number().int().nonnegative().max(transportLimits.artifactBytes),
});
const commandRun = z.strictObject({
  args: z.array(z.string()),
  exitCode: z.number().int().nullable(),
  outcome: z.enum(['exited', 'interrupted', 'oom', 'timeout', 'unavailable']),
  stdout: z.string(),
  stderr: z.string(),
  outputLimited: z.boolean(),
  diskLimit: z.enum(['free_space', 'growth']).optional(),
});
const localCheckerSchema = z.strictObject({
  ...verifyCheckerEvidenceSchema.shape,
  build: commandRun.nullable(),
  kernelReplay: commandRun.nullable(),
  nativeDecideAxioms: verifyCheckerEvidenceSchema.shape.nativeDecideAxioms.unwrap(),
});
const roundSchema = z.strictObject({
  executionId: z.string().uuid(),
  projectSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  status: verificationResultSchema.shape.status,
  cause: verificationResultSchema.shape.cause,
  proofExportSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  compiledSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  retryable: z.literal(true).optional(),
  checker: localCheckerSchema,
  toolchain: verificationResultSchema.shape.toolchain.unwrap(),
  files: z.array(fileIdentity).max(transportLimits.snapshotEntries),
});
const pendingSchema = z.strictObject({
  reusedApprovalFrom: verificationResultSchema.shape.reusedApprovalFrom,
  // go-v2.42 (VF): a re-review of an earlier check's frozen statement; with `inheritedProof`, that check's passing proof
  // stands unchanged and `inheritedChecker` is its recorded checker, whose logs are carried as the same bytes.
  rereviewedFrom: verificationResultSchema.shape.rereviewedFrom,
  inheritedProof: verificationResultSchema.shape.inheritedProof,
  inheritedChecker: verificationResultSchema.shape.checker.optional(),
  retriedExecutions: verificationResultSchema.shape.retriedExecutions,
  /** go-v2.43 (VF2): the blind back-translation and its judge. */
  backTranslation: verificationResultSchema.shape.backTranslation,
  /** go-v2.57: the statement's fidelity label, from the recorded review and judge verdicts. */
  fidelity: verificationResultSchema.shape.fidelity,
  unapprovedReview: z.literal(true).optional(),
  status: verificationResultSchema.shape.status,
  cause: verificationResultSchema.shape.cause,
  formalizer: verificationResultSchema.shape.formalizer,
  estimate: verificationResultSchema.shape.estimate,
  statement: verificationResultSchema.shape.statement,
  review: verificationResultSchema.shape.review,
  toolchain: verificationResultSchema.shape.toolchain,
  statementExecution: verificationResultSchema.shape.statementExecution,
  proofExecutions: verificationResultSchema.shape.proofExecutions,
  capMicrousd: verificationResultSchema.shape.capMicrousd,
  spendMicrousd: verificationResultSchema.shape.spendMicrousd,
  elapsedMs: verificationResultSchema.shape.elapsedMs,
  checker: localCheckerSchema.nullable(),
  files: z.array(fileIdentity).max(transportLimits.snapshotEntries),
});

export const retainedVerificationDelivery = (directory: string) =>
  readVerificationJson(directory, 'delivery.json', pendingSchema);

/** A cause the final checker's source audit gave (any receipt format), as opposed to a tree-shape refusal. */
const sourceAuditCause = (cause: string | null | undefined): cause is string =>
  !!cause &&
  (cause.includes('Forbidden Lean source mechanism: ') ||
    cause.endsWith('Lean source syntax could not be safely audited.'));
const capStops = new Set([
  'The cap cannot admit another proof round.',
  'The measured spend exceeds the cap.',
  'The evidence limit cannot admit another proof round.',
]);
const roundVerdict = z.object({ cause: z.string().nullable(), checker: z.object({ sourceAudit: z.string() }) });

/**
 * #156 (V 1, 9): the one rule for whether a check's final record can seed a proof repair. It must be unpassed and
 * refused by the final checker (`forbidden`) with the source audit's own cause (`audit`), or stopped at its cap or
 * evidence limit after such a round (`cap`: the last checked round's verdict decides, where it is retained). A
 * refusal by tree shape (a collision, a link, a size limit) also records `forbidden` but never seeds a repair.
 */
export function repairSeedStop(check: {
  status: string;
  cause: string | null | undefined;
  checker?: { sourceAudit: string } | null;
}): 'audit' | 'cap' | null {
  if (check.status === 'passed' || check.checker?.sourceAudit !== 'forbidden') return null;
  if (sourceAuditCause(check.cause)) return 'audit';
  return check.status === 'incomplete' && check.cause && capStops.has(check.cause) ? 'cap' : null;
}

/**
 * The step a passed check suggests: publish when publish can take this attempt here; otherwise the novelty check, only
 * when the service holds none for the attempt (the entry lists its checks). One that found no earlier record, or one
 * that did, is not suggested again (the owner's CH-220193, 2026-12-13).
 */
export function verifiedNextStep(entry: NoveltyIndexEntry, publishesElsewhere: boolean): 'publish' | 'novelty' | null {
  // #192 W8b: a supplied formalization is not published from here, so no step leads there.
  if (entry.verified?.at(-1)?.formalizer === null) return null;
  const publish = publishesElsewhere ? null : publicationNextCommand(entry);
  if (publish) return publish;
  return entry.noveltyCheck.length ? null : 'novelty';
}

/**
 * Verify V2 (CH-119): the Lean sources of a delivered check whose last proof the final checker refused at its source
 * audit, before any build, with the audit's cause; null for any other check. A refusal by tree shape (a collision,
 * a link, a size limit) also records `forbidden` but is not an audit stop. A check published incomplete at its cap
 * after the refusal recorded the cap as its cause: the audit cause is then its last checked round's. The files are
 * read back through their recorded digests, in path order, so a retry repairs exactly the files that were refused;
 * a qualifying check whose files cannot be read back throws.
 */

export async function sourceAuditStop(
  directory: string
): Promise<{ cause: string; sources: VerificationSource[] } | null> {
  const delivered = await retainedVerificationDelivery(directory).catch(() => null);
  const stop = delivered ? repairSeedStop(delivered) : null;
  if (!delivered || !stop) return null;
  let cause = stop === 'audit' ? delivered.cause! : null;
  // Only a cap or evidence-limit stop hides the audit verdict of the round before it.
  if (stop === 'cap') {
    const rounds = (await fs.readdir(directory).catch(() => []))
      .map((name) => /^proof-(\d+)$/u.exec(name)?.[1])
      .filter((number): number is string => number !== undefined)
      .map(Number)
      .sort((a, b) => b - a);
    for (const number of rounds) {
      const round = path.join(directory, 'proof-' + number);
      // A round the cap stopped before admission was never dispatched; the last dispatched round decides.
      const names = await fs.readdir(round).catch(() => [] as string[]);
      if (!names.includes('checked.json') && !names.includes('proof-receipt.json')) continue;
      const verdict = await readVerificationJson(round, 'checked.json', roundVerdict).catch(() => null);
      if (verdict?.checker.sourceAudit === 'forbidden' && sourceAuditCause(verdict.cause)) cause = verdict.cause;
      break;
    }
  }
  if (!cause) return null;
  const sources: VerificationSource[] = [];
  for (const file of delivered.files) {
    if (!isVerificationSourcePath(file.relativePath)) continue;
    let module: string;
    try {
      module = verificationModuleName(file.relativePath);
    } catch {
      continue;
    }
    sources.push({
      relativePath: file.relativePath,
      module,
      bytes: await exactEvidence(directory, file),
      sha256: file.sha256,
    });
  }
  sources.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  return sources.length ? { cause, sources } : null;
}

/** Verify V2: the Lean project sources a published check delivered, as a proof input inventory records them. */
export function publishedLeanInventory(files: readonly { relativePath: string; artifact: { sha256: string } }[]) {
  return files
    .filter(({ relativePath }) => {
      if (!isVerificationSourcePath(relativePath)) return false;
      try {
        verificationModuleName(relativePath);
        return true;
      } catch {
        return false;
      }
    })
    .map(({ relativePath, artifact }) => ({ relativePath, sha256: artifact.sha256 }))
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}

export const retainedVerificationCapPause = (directory: string) =>
  readVerificationJson(directory, capPauseName, pendingSchema);

export async function clearVerificationCapPause(directory: string) {
  if (!(await retainedVerificationCapPause(directory))) return;
  await fs.unlink(path.join(directory, capPauseName));
  await syncDirectory(directory);
}

async function retainEvidenceFile(directory: string, { relativePath, sha256, bytes }: VerificationCheckedFile) {
  if (sha256 !== verificationSha256(bytes)) throw new Error('Verification evidence digest changed.');
  await publishImmutable(directory, artifactFile(sha256), bytes);
  return { relativePath, sha256, byteLength: bytes.byteLength };
}

async function retainEvidenceFiles(directory: string, files: readonly VerificationCheckedFile[]) {
  const identities = [];
  for (const file of files) identities.push(await retainEvidenceFile(directory, file));
  return identities;
}

/**
 * The back-translation receipts whose exact phase evidence the service requires at finish: those of a judged
 * back-translation (go-v2.43), and every one of a labelled check (go-v2.57), unless its approval was reused, whose
 * earlier check published them.
 */
function requiredBackTranslationEvidence(
  result: Pick<Pending, 'backTranslation' | 'fidelity' | 'reusedApprovalFrom'>
): Set<string> {
  return new Set(
    (result.backTranslation?.judge?.verdict || result.fidelity) && !result.reusedApprovalFrom
      ? backTranslationReceipts(result.backTranslation).map(({ executionId }) => executionId)
      : []
  );
}

/** The first required back-translation phase file missing from a check's directory, or null. */
export async function missingBackTranslationEvidence(
  directory: string,
  result: Pick<Pending, 'backTranslation' | 'fidelity' | 'reusedApprovalFrom'>
): Promise<string | null> {
  const required = requiredBackTranslationEvidence(result);
  for (const receipt of backTranslationReceipts(result.backTranslation))
    if (required.has(receipt.executionId) && !(await readVerificationPhaseResearch(directory, receipt)))
      return proofPhasePath(receipt.executionId);
  return null;
}

export async function stageVerificationDelivery(
  directory: string,
  result: Omit<Pending, 'files'>,
  files: readonly VerificationCheckedFile[],
  pauseForCap = false,
  proofEvidence: readonly FileIdentity[] = []
) {
  const retained = await retainEvidenceFiles(directory, files);
  retained.push(...proofEvidence);
  const proofPaths = new Set(proofEvidence.map(({ relativePath }) => relativePath));
  // go-v2.43 (VF2): the service requires the exact inputs of a judged back-translation this check ran (a reused approval
  // published them with its own check). One that is missing here is named now rather than refused at finish. A judge
  // that returned no verdict (never sent, or unusable) may have no evidence and is delivered as it stands.
  const required = requiredBackTranslationEvidence(result);
  for (const receipt of [
    result.estimate,
    result.statementExecution,
    result.review,
    ...backTranslationReceipts(result.backTranslation),
    ...(result.retriedExecutions ?? []).map(({ receipt }) => receipt),
    ...result.proofExecutions,
  ]) {
    if (!receipt) continue;
    if (proofPaths.has(proofPhasePath(receipt.executionId))) continue;
    const research = await readVerificationPhaseResearch(directory, receipt);
    if (research) retained.push(await retainEvidenceFile(directory, research));
    else if (required.has(receipt.executionId))
      throw new VerificationSourceTreeError(
        'The saved back-translation evidence (' +
          proofPhasePath(receipt.executionId) +
          ') is missing from this check, so it cannot be delivered.'
      );
  }
  const pending: Pending = { ...result, files: retained };
  await retainVerificationJson(directory, pauseForCap ? capPauseName : 'delivery.json', pending);
  return pending;
}

const proofPhasePath = (executionId: string) => 'evidence/phase-' + executionId + '.json';

/**
 * go-v2.28: a check's known spend is a minimum exactly when a billed receipt's is (all receipts, or only the proof
 * rounds when the approval is reused), as `verificationResultSchema` requires of the finish body.
 */
export function withSpendMinimum<
  T extends Pick<
    Pending,
    | 'estimate'
    | 'statementExecution'
    | 'review'
    | 'backTranslation'
    | 'retriedExecutions'
    | 'proofExecutions'
    | 'reusedApprovalFrom'
    | 'rereviewedFrom'
    | 'inheritedProof'
    | 'spendMicrousd'
  >,
>(result: T): T & { spendMinimum?: true } {
  const billed = result.reusedApprovalFrom
    ? result.proofExecutions
    : result.rereviewedFrom
      ? [
          result.review,
          ...backTranslationReceipts(result.backTranslation),
          ...(result.retriedExecutions ?? []).map(({ receipt }) => receipt),
          ...(result.inheritedProof ? [] : result.proofExecutions),
        ]
      : [
          result.estimate,
          result.statementExecution,
          result.review,
          ...backTranslationReceipts(result.backTranslation),
          ...(result.retriedExecutions ?? []).map(({ receipt }) => receipt),
          ...result.proofExecutions,
        ];
  const { spendMinimum: _earlier, ...rest } = result as T & { spendMinimum?: true };
  return result.spendMicrousd !== null && billed.some((receipt) => receipt?.spendMinimum === true)
    ? { ...(rest as T), spendMinimum: true as const }
    : (rest as T);
}

const archivedProofFiles = z.object({ files: z.array(z.object({ base64: z.base64().optional() })) });
const archivedProofPhase = z.object({
  user: z.string().optional(),
  checked: archivedProofFiles.optional(),
  rejectedInventory: archivedProofFiles.optional(),
});

export function checkVerificationEvidencePrivacy(relativePath: string, bytes: Buffer, check?: (value: string) => void) {
  if (!check) return;
  const text = bytes.toString('utf8');
  check(relativePath);
  check(text);
  if (!relativePath.startsWith('evidence/phase-')) return;
  const { user, checked, rejectedInventory } = archivedProofPhase.parse(JSON.parse(text));
  if (user !== undefined) {
    const proof = archiveSchema.shape.files.safeParse(savedVerificationInput(user).informalProof ?? []);
    if (!proof.success) throw new VerificationSourceTreeError('The staged informal proof could not be checked.');
    for (const file of proof.data) checkProofPrivacy(file.relativePath, file.source, check);
  }
  for (const { base64 } of [...(checked?.files ?? []), ...(rejectedInventory?.files ?? [])]) {
    if (base64) check(Buffer.from(base64, 'base64').toString('utf8'));
  }
}

// Called under the verification attempt lock. Older checkouts used random suffixes.
const diagnosticPrefix = 'checker-diagnostics-';
const numberedDiagnostics = /^checker-diagnostics-attempt-([1-9][0-9]*)$/;

async function checkerDiagnostics(round: string) {
  const names = (await fs.readdir(round, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && entry.name.startsWith(diagnosticPrefix)
  );
  const entries = await Promise.all(
    names.map(async ({ name }) => {
      const match = numberedDiagnostics.exec(name);
      return {
        name,
        ordinal: match ? Number(match[1]) : 0,
        created: match ? 0 : (await fs.stat(path.join(round, name))).birthtimeMs,
      };
    })
  );
  return entries.sort((a, b) => a.ordinal - b.ordinal || a.created - b.created || a.name.localeCompare(b.name));
}

export async function nextCheckerDiagnostics(round: string) {
  const prior = await checkerDiagnostics(round);
  const directory = path.join(round, diagnosticPrefix + 'attempt-' + ((prior.at(-1)?.ordinal ?? 0) + 1));
  await fs.mkdir(directory, { mode: 0o700 });
  return directory;
}

export async function archiveVerificationProof(
  directory: string,
  round: string,
  receipt: Result['proofExecutions'][number],
  projectSha256: string,
  sources: readonly VerificationCheckedFile[],
  result: VerificationLocalResult,
  archive: Map<string, FileIdentity>,
  rejectedInventory = false
) {
  const files = [];
  const projectFiles = new Map(sources.map((file) => [file.relativePath, file]));
  for (const file of result.files) projectFiles.set(file.relativePath, file);
  for (const { relativePath, bytes, sha256 } of projectFiles.values()) {
    const identity = { relativePath, sha256, byteLength: bytes.byteLength };
    if (relativePath.endsWith('.lean')) {
      const archivedPath = 'evidence/rounds/Source_' + sha256 + '.lean';
      if (!archive.has(archivedPath)) {
        archive.set(
          archivedPath,
          await retainEvidenceFile(directory, { ...identity, relativePath: archivedPath, bytes })
        );
      }
      files.push({ ...identity, artifactPath: archivedPath });
    } else {
      files.push({ ...identity, base64: bytes.toString('base64') });
    }
  }
  const checkerAttempts = [];
  // Only a completed checked.json records an observation. Retain the summary, without
  // publishing private scratch paths or treating an interrupted check as the verdict.
  for (const { name } of await checkerDiagnostics(round)) {
    const saved = await readBoundRound(path.join(round, name), receipt.executionId, projectSha256);
    if (saved)
      checkerAttempts.push({
        status: saved.status,
        cause: saved.cause,
        ...(saved.checker.elapsedMs !== undefined && { elapsedMs: saved.checker.elapsedMs }),
      });
  }
  const research = await readVerificationPhaseResearch(directory, receipt);
  const relativePath = proofPhasePath(receipt.executionId);
  const bytes = Buffer.from(
    canonicalTransportJson({
      ...(research
        ? JSON.parse(research.bytes.toString('utf8'))
        : {
            format: 'coldharvest-verification-phase-v1',
            phase: 'proof',
            executionId: receipt.executionId,
          }),
      [rejectedInventory ? 'rejectedInventory' : 'checked']: {
        projectSha256,
        sourcePaths: sources.map(({ relativePath }) => relativePath),
        ...(checkerAttempts.length ? { priorCheckerAttempts: checkerAttempts } : {}),
        status: result.status,
        ...(result.checker.elapsedMs !== undefined && { elapsedMs: result.checker.elapsedMs }),
        cause: result.cause,
        toolchain: result.toolchain,
        files,
      },
    }) + '\n'
  );
  if (bytes.byteLength > jsonArtifactBytes) throw new Error('Verification phase evidence exceeds its byte limit.');
  archive.set(
    relativePath,
    await retainEvidenceFile(directory, { relativePath, bytes, sha256: verificationSha256(bytes) })
  );
}

export async function retainVerificationRound(
  directory: string,
  executionId: string,
  projectSha256: string,
  result: VerificationLocalResult
) {
  await retainVerificationJson(directory, 'checked.json', {
    ...result,
    executionId,
    projectSha256,
    files: await retainEvidenceFiles(directory, result.files),
  });
}

export async function readBoundRound(directory: string, executionId: string, projectSha256: string) {
  const saved = await readVerificationJson(directory, 'checked.json', roundSchema);
  if (saved && (executionId !== saved.executionId || projectSha256 !== saved.projectSha256))
    throw new Error('The retained Lean check is for a different proof snapshot.');
  return saved;
}

export async function readVerificationRound(
  directory: string,
  executionId: string,
  projectSha256: string
): Promise<VerificationLocalResult | null> {
  const saved = await readBoundRound(directory, executionId, projectSha256);
  if (!saved) return null;
  return {
    status: saved.status,
    cause: saved.cause,
    ...(saved.proofExportSha256 ? { proofExportSha256: saved.proofExportSha256 } : {}),
    ...(saved.compiledSha256 ? { compiledSha256: saved.compiledSha256 } : {}),
    ...(saved.retryable ? { retryable: saved.retryable } : {}),
    checker: saved.checker,
    toolchain: saved.toolchain,
    files: await Promise.all(
      saved.files.map(async (file) => ({ ...file, bytes: await exactEvidence(directory, file) }))
    ),
  };
}

function contentRef(
  artifact: Awaited<ReturnType<LaunchService['putVerificationChunk']>>['artifact'],
  file: FileIdentity
): ContentRef {
  if (artifact.sha256 !== file.sha256 || artifact.byteLength !== file.byteLength)
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'registerVerificationArtifact');
  return { id: artifact.id, sha256: file.sha256, byteLength: file.byteLength };
}

async function upload(checkId: string, file: FileIdentity, bytes: Buffer, options: DeliveryOptions) {
  const { service, receipt, signal } = options;
  const { relativePath, sha256, byteLength } = file;
  const response = await service.call(
    'registerVerificationArtifact',
    { checkId },
    {
      ...launchMutation(key(checkId, 'register', relativePath, sha256)),
      sha256,
      byteLength,
      relativePath,
      mediaType: relativePath.endsWith('.json') ? 'application/json' : 'text/plain',
    },
    receipt,
    signal
  );
  const ref = contentRef(response.artifact, file);
  const params = { checkId, artifactId: ref.id };
  // Re-send exact aligned chunks. The registration's original receipt can predate later chunks.
  for (let offset = 0; offset < bytes.byteLength; offset += transportLimits.chunkBytes) {
    const body = bytes.subarray(offset, offset + transportLimits.chunkBytes);
    await service.putVerificationChunk(
      {
        params: { ...params, offset: String(offset) },
        body,
        headers: { sha256: verificationSha256(body) },
      },
      receipt,
      signal
    );
  }
  const sealed = await service.call(
    'finalizeVerificationArtifact',
    params,
    {
      ...launchMutation(key(checkId, 'seal', relativePath, sha256)),
      sha256,
      byteLength,
    },
    receipt,
    signal
  );
  return contentRef(sealed.artifact, file);
}

async function exactEvidence(directory: string, file: FileIdentity): Promise<Buffer> {
  // Preserve the bytes of rejected Lean sources as well as successful projects.
  const name = artifactFile(file.sha256);
  await settlePublishedFile(directory, name);
  const bytes = await readPrivateBytes(directory, name, file.byteLength);
  if (bytes.byteLength !== file.byteLength || verificationSha256(bytes) !== file.sha256)
    throw new Error('Retained verification evidence no longer matches its recorded identity.');
  return bytes;
}

export const verificationFinishedLocally = (directory: string) =>
  readVerificationJson(directory, 'published.json', z.object({ id: z.string().uuid() }));

type Scope = LaunchResponse<'startVerificationCheck'>;
const renewalName = (id: string) => 'renewal-' + id + '.json';
const assertSuccessor = (initial: Scope, predecessor: Scope, successor: Scope, startKey: string) => {
  if (
    successor.id === predecessor.id ||
    successor.idempotencyKey !== key(startKey, 'renew-expired-scope', predecessor.id) ||
    successor.context.sha256 !== initial.context.sha256 ||
    successor.context.byteLength !== initial.context.byteLength ||
    canonicalTransportJson(successor.lanes) !== canonicalTransportJson(initial.lanes)
  )
    throw new LaunchServiceError('REVISION_CONFLICT', null, 'startVerificationCheck');
};

/** A delivery receipt may name a successor, never an unrelated check. Walk
 * the immutable, predecessor-keyed renewal records without rewriting them. */
export async function readVerificationRenewal(
  directory: string,
  initial: Scope,
  startKey: string,
  signal: AbortSignal
) {
  if (initial.idempotencyKey !== startKey)
    throw new Error('The retained verification scope differs from its start receipt.');
  let current = initial;
  const seen = new Set([initial.id]);
  for (;;) {
    signal.throwIfAborted();
    const next = await readVerificationJson(
      directory,
      renewalName(current.id),
      researchOperations.startVerificationCheck.response
    );
    if (!next) return current;
    if (seen.has(next.id)) throw new Error('The verification scope renewal history loops.');
    assertSuccessor(initial, current, next, startKey);
    seen.add(next.id);
    current = next;
  }
}

export async function deliverVerificationResult(
  directory: string,
  initial: Scope,
  start: z.input<typeof researchOperations.startVerificationCheck.body>,
  pending: Pending,
  leanPath: string,
  options: DeliveryOptions
): Promise<number> {
  try {
    return await publishVerificationResult(directory, initial, start, pending, leanPath, options);
  } catch (error) {
    // A check whose lease another verifier took can never be finished; the caller says so.
    if (options.foreign && error instanceof LaunchServiceError && error.code === 'LEASE_LOST') throw error;
    const usage =
      pending.spendMicrousd === null
        ? 'spend unavailable'
        : usdText(pending.spendMicrousd) +
          ' ' +
          verificationSpendBasis(pending) +
          ((await spendIsMinimum(directory)) ? spendMinimumLabel : '');
    await options.ui.line(
      'Saved local verification result: ' +
        pending.status +
        ' · ' +
        usage +
        '. Run verify again to finish publishing it.'
    );
    await options.ui.path(directory, 'Saved verification:');
    throw error;
  }
}

async function publishVerificationResult(
  directory: string,
  initial: Scope,
  start: z.input<typeof researchOperations.startVerificationCheck.body>,
  pending: Pending,
  leanPath: string,
  options: DeliveryOptions
): Promise<number> {
  const { service, receipt, signal, ui } = options;
  const { files, checker: localChecker, inheritedChecker, unapprovedReview, ...unlabelled } = pending;
  const result = withSpendMinimum(unlabelled);
  // Keep a readable, immutable copy of the exact published project beside the active Lean sources.
  // A new check has its own directory, so it cannot overwrite an earlier result's logs.
  let current = await readVerificationRenewal(directory, initial, start.idempotencyKey, signal);
  if (current.id !== initial.id) await options.foreign?.lease.hold(current.id, 'delivery');
  for (let scope = 0; scope < 2; scope++) {
    const checkId = current.id;
    const params = { checkId };
    const provenanceBytes = Buffer.from(
      canonicalTransportJson(
        verificationProvenanceRecordSchema.parse({
          format: 'coldharvest-verification-provenance-v1',
          context: current.context,
          lanes: current.lanes,
        })
      ) + '\n'
    );
    const provenanceFile = {
      relativePath: provenancePath,
      bytes: provenanceBytes,
      sha256: verificationSha256(provenanceBytes),
    };
    const finishName = 'finish-' + checkId + '.json';
    const finish = async (request: z.input<typeof researchOperations.finishVerificationCheck.body>) =>
      service.call('finishVerificationCheck', params, request, receipt, signal);
    let delivered: Awaited<ReturnType<typeof finish>>;
    let expected: z.input<typeof researchOperations.finishVerificationCheck.body>;
    let manifestBytes: Buffer | null = null;
    try {
      const retained = await readVerificationJson(
        directory,
        finishName,
        researchOperations.finishVerificationCheck.body
      );
      if (retained) {
        if (options.checkPublicEvidence) {
          for (const file of files)
            checkVerificationEvidencePrivacy(
              file.relativePath,
              await exactEvidence(directory, file),
              options.checkPublicEvidence
            );
        }
        expected = retained;
        delivered = await finish(expected);
      } else {
        const entries = [];
        for (const file of files) {
          const bytes = await exactEvidence(directory, file);
          checkVerificationEvidencePrivacy(file.relativePath, bytes, options.checkPublicEvidence);
          entries.push({
            relativePath: file.relativePath,
            artifact: await upload(checkId, file, bytes, options),
          });
        }
        entries.push({
          relativePath: provenancePath,
          artifact: await upload(
            checkId,
            { ...provenanceFile, byteLength: provenanceBytes.byteLength },
            provenanceBytes,
            options
          ),
        });
        const refs = new Map(entries.map(({ relativePath, artifact }) => [relativePath, artifact]));
        const ref = (name: string) => {
          const value = refs.get(name);
          if (!value) throw new Error('Verification evidence file is missing.');
          return value;
        };
        const bindCommand = (run: unknown, log: string) => {
          if (run === null) return null;
          const { args, exitCode, outcome } = commandRun.parse(run);
          return { args, exitCode, outcome, log: ref(log) };
        };
        // go-v2.42 (VF): an inherited proof keeps its checker; only its logs' artifact IDs are new.
        const relog = (run: { log: unknown } | null, log: string) => run && { ...run, log: ref(log) };
        const checker = inheritedChecker
          ? {
              ...inheritedChecker,
              build: relog(inheritedChecker.build, 'evidence/build.log'),
              kernelReplay: relog(inheritedChecker.kernelReplay, 'evidence/kernel-check.log'),
            }
          : localChecker === null
            ? null
            : {
                ...localChecker,
                build: bindCommand(localChecker.build, 'evidence/build.log'),
                kernelReplay: bindCommand(localChecker.kernelReplay, 'evidence/kernel-check.log'),
              };
        // A carried statement from an older check may be recorded under its project path only.
        const statement =
          result.statement === null
            ? null
            : {
                ...result.statement,
                source:
                  result.rereviewedFrom && !refs.has('evidence/statement.lean')
                    ? ref(result.statement.relativePath)
                    : ref('evidence/statement.lean'),
              };
        let manifest = null;
        if (entries.length) {
          manifestBytes = Buffer.from(canonicalTransportJson(verifyManifestSchema.parse({ files: entries })) + '\n');
          manifest = await upload(
            checkId,
            {
              relativePath: filename,
              sha256: verificationSha256(manifestBytes),
              byteLength: manifestBytes.length,
            },
            manifestBytes,
            options
          );
          await publishImmutable(directory, 'manifest-' + checkId + '.json', manifestBytes);
        }
        if (
          !unapprovedReview &&
          statement &&
          (!result.estimate || result.estimate.output) &&
          verificationStatementStands(statement, result.review, result.backTranslation, result.fidelity)
        ) {
          // go-v2.43 (VF2): a delivery staged before the upgrade replays a checkpoint the service already accepted, but
          // the service refuses a new one without a back-translation. That result cannot be delivered: it is closed
          // with its files kept on this machine, and the next verify starts a new check.
          const legacy =
            !result.fidelity && !verificationBackTranslationApproves(statement, result.review, result.backTranslation);
          const checkpointed = await service
            .call(
              'checkpointVerificationStatement',
              params,
              {
                ...launchMutation(key(checkId, 'statement')),
                ...(result.reusedApprovalFrom && { reusedApprovalFrom: result.reusedApprovalFrom }),
                ...(result.rereviewedFrom && { rereviewedFrom: result.rereviewedFrom }),
                ...(result.retriedExecutions && { retriedExecutions: result.retriedExecutions }),
                estimate: result.estimate?.output ? { ...result.estimate, output: result.estimate.output } : null,
                statement,
                statementExecution: result.statementExecution,
                review: verifyCompletedReviewSchema.parse(result.review),
                ...(result.backTranslation && { backTranslation: result.backTranslation }),
                ...(result.fidelity && { fidelity: result.fidelity }),
                capMicrousd: result.capMicrousd,
              },
              receipt,
              signal
            )
            .then(
              () => true,
              (error: unknown) => {
                if (legacy && error instanceof LaunchServiceError && error.code === 'CONTENT_CONFLICT') return false;
                throw error;
              }
            );
          if (!checkpointed) {
            await retainVerificationJson(directory, 'closed.json', { reason: 'approved before back-translation' });
            await ui.line(
              'This saved result was approved before statements were back-translated, and the service now accepts only back-translated approvals. Its files are kept on this machine. Run verify again for a new statement check.'
            );
            await ui.path(directory, 'Saved verification:');
            return EXIT.setup;
          }
        }
        const request = await researchOperations.finishVerificationCheck.body.parseAsync({
          ...result,
          statement,
          manifest,
          checker,
          ...launchMutation(key(checkId, 'finish')),
        });
        await retainVerificationJson(directory, finishName, request);
        expected = request;
        delivered = await finish(expected);
      }
    } catch (error) {
      if (scope !== 0 || !(error instanceof LaunchServiceError) || error.code !== 'NOT_FOUND') throw error;
      const next = await service.call(
        'startVerificationCheck',
        {},
        {
          ...start,
          ...launchMutation(key(start.idempotencyKey, 'renew-expired-scope', current.id)),
        },
        receipt,
        signal
      );
      assertSuccessor(initial, current, next, start.idempotencyKey);
      await retainVerificationJson(directory, renewalName(current.id), next);
      current = next;
      // HW-C2: the successor draft took the result's lease.
      void options.foreign?.lease.hold(next.id, 'fresh');
      continue;
    }
    const body = await readArtifactJson(service, receipt, delivered.check, z.unknown(), signal);
    const parsed = await verificationCheckSchema.safeParseAsync(body);
    if (!parsed.success) throw new LaunchServiceError('INVALID_RESPONSE', null, 'finishVerificationCheck');
    const check = parsed.data;
    const { idempotencyKey: _key, protocol: _protocol, ...proposal } = expected;
    const recorded = Object.fromEntries(Object.keys(proposal).map((field) => [field, check[field as keyof Result]]));
    if (
      check.id !== checkId ||
      check.attemptId !== start.attemptId ||
      check.resultRevisionId !== start.resultRevisionId ||
      canonicalTransportJson(recorded) !== canonicalTransportJson(proposal)
    )
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'finishVerificationCheck');
    const localDestination = { attemptId: start.attemptId, resultsPath: path.dirname(leanPath) };
    const checkDestination = async () => {
      // #112: delivery-only never opens the old workspace; the saved scope binds it.
      if (options.retainedOnly) return;
      if (
        (await verificationWorkspace(localDestination, false, !options.foreign && !options.folderless)).leanPath !==
        leanPath
      )
        throw new VerificationWorkspaceError('unsafe');
    };
    await checkDestination();
    const entry = options.foreign
      ? null
      : await options.index.upsert(
          start.attemptId,
          options.folderless ? null : localDestination.resultsPath,
          signal,
          options.localPaths
        );
    if (entry && !entry.verified?.some(({ id }) => id === check.id))
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptVerificationChecks');
    if (check.manifest && !manifestBytes) {
      const name = 'manifest-' + checkId + '.json';
      await settlePublishedFile(directory, name);
      manifestBytes = Buffer.from(await readPrivate(directory, name, check.manifest.byteLength));
    }
    if (
      check.manifest &&
      (!manifestBytes ||
        manifestBytes.byteLength !== check.manifest.byteLength ||
        verificationSha256(manifestBytes) !== check.manifest.sha256)
    )
      throw new Error('The retained Lean manifest changed.');
    const provenance = manifestBytes
      ? verifyManifestSchema
          .parse(JSON.parse(manifestBytes.toString('utf8')))
          .files.find(({ relativePath }) => relativePath === provenancePath)?.artifact
      : undefined;
    if (
      provenance &&
      (provenance.sha256 !== provenanceFile.sha256 || provenance.byteLength !== provenanceBytes.byteLength)
    )
      throw new Error('The retained verification scope evidence changed.');
    const localFiles = provenance ? [...files, ...(await retainEvidenceFiles(directory, [provenanceFile]))] : files;
    await checkDestination();
    const evidence = options.retainedOnly
      ? null
      : await saveLocalEvidence(leanPath, checkId, directory, localFiles, manifestBytes);
    // A crash before the completion marker replays this optional immutable copy.
    // The server check and run index are already verified, even if the copy conflicts.
    try {
      await writeEvidence(
        evidence ?? directory,
        'verification-result.json',
        Buffer.from(JSON.stringify(check, null, 2) + '\n')
      );
    } catch {
      await ui.line('The standalone verification receipt could not be saved.');
      if (entry) await ui.path(options.index.file, 'Full verification receipt in run index:');
    }
    await retainVerificationJson(directory, 'published.json', { id: check.id });
    const usage =
      check.spendMicrousd === null
        ? 'spend unavailable'
        : usdText(check.spendMicrousd) +
          ' ' +
          verificationSpendBasis(check) +
          (check.spendMinimum || (await spendIsMinimum(directory)) ? spendMinimumLabel : '');
    // #92 B5: the check ends on a card, and the results folder is rebuilt so its verify.md names this check.
    if (ui.card) {
      const folder =
        signal.aborted || options.retainedOnly
          ? null
          : await options.refreshResults?.(check.attemptId, signal, 'verify.md').catch(() => null);
      // A rebuild that could not read the checks keeps the earlier verify.md: name it only when it lists this check.
      const summary = folder ? path.join(folder, 'verify.md') : null;
      const listed = summary
        ? await fs
            .readFile(summary, 'utf8')
            .then((text) => text.includes('Check ' + check.id + '.'))
            .catch(() => false)
        : false;
      const { tone, title, rows } = verificationOutcome(check);
      if (options.foreign)
        rows.push(
          { label: 'Solved by', value: sanitizeTerminalText(options.foreign.solver, { maxLength: 64 }) },
          { label: 'Lean by', value: 'you' }
        );
      if (check.cause) rows.push({ label: 'Cause', value: check.cause });
      // go-v2.52: the Lean statement is stronger than the catalog problem, whose claim follows from it (the reviewer's
      // note says how, beside any label).
      if (provesMoreThanAsked(check))
        rows.push({
          label: 'Proves more than asked',
          value: check.review?.catalogClaim?.note ?? 'the catalog problem’s claim follows from the Lean statement',
        });
      rows.push({ label: 'Cost', value: usage });
      rows.push({ label: 'Time', value: elapsedText(check.elapsedMs) });
      rows.push({
        label: 'Attestation',
        value: 'Local check reported by this client. No independent certification.',
      });
      if (check.statement?.origin.kind === 'existing')
        rows.push('The correspondence of the existing statement to the original problem is its authors’ claim.');
      if (check.checker?.usesNativeDecide) rows.push('The checked project uses native_decide.');
      rows.push({
        label: evidence ? 'Evidence' : 'Saved',
        value: displayPath(evidence ?? directory),
        exact: true,
      });
      if (summary && listed) rows.push({ label: 'Summary', value: displayPath(summary), exact: true });
      const subject = options.foreign ? 'Public run ' + options.foreign.runNumber : entry?.problem.target;
      await ui.card({ compact: true, subject: subject ? 'Verify · ' + subject : 'Verify', tone, title, rows });
      // The hint names publish only when publish can take this attempt; otherwise the novelty check it still needs.
      const name = options.commandName ?? 'coldharvest';
      if (options.foreign && check.status === 'passed')
        await ui.outro?.(
          'Your Lean check is credited to you on the run ' +
            options.foreign.runNumber +
            ' page. Only the solver can publish.'
        );
      else if (entry && check.status === 'passed' && !signal.aborted && !options.retainedOnly) {
        // A re-reviewed pass has no local approval to publish from (its publication follows the earlier check's).
        // A check run without a results folder keeps its Lean evidence in its private workspace, where publish reads it.
        const elsewhere =
          options.folderless && options.solvedHere ? !(await options.solvedHere(check.attemptId)) : false;
        if (elsewhere && publicationNextCommand(entry)) await ui.line(solvedElsewhere);
        // #192 W8b: a supplied formalization is not published from here yet.
        const next = verifiedNextStep(entry, !!check.inheritedProof || check.formalizer === null || elsewhere);
        if (next === 'novelty')
          await ui.outro?.({
            label: 'Search for earlier work on this result',
            command: name + ' novelty ' + ((await options.attemptSelector?.()) ?? check.attemptId),
          });
        else if (next)
          await ui.outro?.({
            label:
              tone === 'warning'
                ? 'Review the statement before preparing a private GitHub repository'
                : 'Prepare a private GitHub repository',
            command: name + ' publish ' + ((await options.attemptSelector?.()) ?? check.attemptId),
          });
        else if (tone === 'warning') await ui.outro?.('Review the statement and its assumptions before sharing.');
      }
      // The check is stored either way; an interrupt during the folder refresh still ends the command as one.
      return signal.aborted ? EXIT.interrupted : check.status === 'failed' ? EXIT.setup : EXIT.ok;
    }
    if (options.foreign)
      await ui.line('Solved by ' + sanitizeTerminalText(options.foreign.solver, { maxLength: 64 }) + ' · Lean by you');
    const fidelity = passedFidelity(check);
    await ui.line(
      (fidelity
        ? fidelity.line
        : 'Lean verification ' + check.status + (provesMoreThanAsked(check) ? ' · proves more than asked' : '')) +
        (check.cause ? ' · ' + check.cause : '') +
        ' · ' +
        elapsedText(check.elapsedMs) +
        ' · ' +
        usage +
        ' · client-attested'
    );
    if (check.statement?.origin.kind === 'existing')
      await ui.line('The correspondence of the existing statement to the original problem is its authors’ claim.');
    if (check.checker?.usesNativeDecide) await ui.line('The checked project uses native_decide.');
    await ui.path(evidence ?? directory, evidence ? 'Checked project and evidence:' : 'Saved verification:');
    return check.status === 'failed' ? EXIT.setup : EXIT.ok;
  }
  throw new LaunchServiceError('NOT_FOUND', null, 'finishVerificationCheck');
}

async function saveLocalEvidence(
  leanPath: string,
  checkId: string,
  directory: string,
  files: readonly FileIdentity[],
  manifest: Buffer | null
) {
  if (!files.length) return;
  const directories = [leanPath, path.join(leanPath, 'evidence'), path.join(leanPath, 'evidence', checkId)];
  for (const location of directories) {
    await fs.mkdir(location, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if ((await fs.realpath(location)) !== location || !(await fs.lstat(location)).isDirectory())
      throw new Error('The Lean evidence directory is unsafe.');
  }
  const root = directories.at(-1)!;
  for (const file of files) await writeEvidence(root, file.relativePath, await exactEvidence(directory, file));
  if (manifest) await writeEvidence(root, filename, manifest);
  return root;
}

async function writeEvidence(root: string, relativePath: string, bytes: Buffer) {
  const parts = safeRelativePathSchema.parse(relativePath).split('/');
  const name = parts.pop()!;
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    await fs.mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if ((await fs.realpath(dir)) !== dir || !(await fs.lstat(dir)).isDirectory())
      throw new Error('The Lean evidence directory is unsafe.');
  }
  await publishImmutable(dir, name, bytes);
}
