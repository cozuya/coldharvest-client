import { spendBasis } from './spend-label.ts';
import {
  basisPays,
  goesOnUnasked,
  raiseStopQuestion,
  shownCause,
  stopsAtLine,
  stoppingPointQuestion,
} from './money-display.ts';
import { elapsedText, runStage, type StageUi } from '../ui/stage.ts';
import { providerName } from '../ui/names.ts';
import { displayPath } from '../text.ts';
import { VerificationProofSetupError } from './verification-scratch.ts';
import type { InformalProof } from './verification-archive.ts';
import type { StagedResultFiles } from './verification-result-files.ts';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  formalizeOutputSchema,
  canonicalTransportJson,
  jsonArtifactBytes,
  verificationPhaseHistory,
  transportLimits,
  verificationContextSchema,
  verificationBackTranslationApproves,
  verifyBackTranslationSchema,
  verifyFidelitySchema,
  verifyCompletedReviewSchema,
  verifyExecutionReceiptSchema,
  verifyLeanSourcePathSchema,
  verifyStatementEvidenceSchema,
  verifySuccessfulEstimateSchema,
  verifyToolchainSchema,
  type VerificationLane,
  type VerificationCheck,
} from '@coldharvest/contracts/go-v2';
import { EXIT } from '../exit-codes.ts';
import { isStagedFile } from '../persistence/atomic-file.ts';
import { readPrivate, loadLaunchPrepared, privateDirectory, executionMayHaveStarted } from '../providers/storage.ts';
import type { LocalUi } from '../ui/local.ts';
import { readComputationRecord, readRecordedFile, recordHasGap } from '../workflow/computation-evidence.ts';
import { readOriginalComputationFile } from '../workflow/computation-recovery.ts';
import type { ContentRef } from './artifacts.ts';
import { routeReserveMicrousd } from './route-check.ts';
import {
  checkVerificationProject,
  rejectedVerificationSourceInventory,
  freezeVerificationType,
  VerificationDraftError,
  VerificationWarningsError,
  VerificationRestatementUnchecked,
  refusedOnlyForModuleForm,
  refusedByEarlierTypeMatch,
  stoppedOnCheckerLimits,
  verificationAuditFormat,
  withNamedDrift,
  type VerificationLocalResult,
  instanceElisionSchema,
} from './verification-checker.ts';
import {
  archiveVerificationProof,
  readVerificationRound,
  nextCheckerDiagnostics,
  retainVerificationRound,
  sourceAuditStop,
  stageVerificationDelivery,
  verificationFinishedLocally,
  type VerificationFileIdentity,
  missingBackTranslationEvidence,
} from './verification-delivery.ts';
import { writeVerificationSource } from './verification-inputs.ts';
import { backTranslationReceipts } from './verification-backtranslation.ts';
import { verificationStatementStands } from './verification-fidelity.ts';
import {
  approvedMainFindings,
  moduleConversion,
  moduleSourcePosition,
  proofMainSource,
  statementWarningLines,
  type LeanWarning,
} from './verification-main-file.ts';
import { auxiliaryProofDifference, definitionDrift } from './verification-drift.ts';
import {
  readVerificationJson,
  retainVerificationJson,
  runVerificationPhase,
  type VerificationPhaseExecutor,
  refusedStep,
  savedVerificationProgress,
  restoredPhase,
  type VerificationSessionBudget,
  confirmAfterMinimum,
  savedVerificationInput,
  executionLeftEvidence,
} from './verification-phase.ts';
import {
  cappedStepLine,
  lowerEffortLane,
  refusedSpend,
  refusedStepLine,
  refusedStepSchema,
  stepContinues,
  type CappedStep,
  type DeclinedStep,
  type RefusedStep,
  withoutRefusals,
} from './verification-fallback.ts';
import { verificationPinFilesFor } from './verification-pins.ts';
import { buildLimitCause, verificationUnavailableReason } from './verification-runner.ts';
import {
  assertVerificationSourceInventory,
  auditVerificationSource,
  captureVerificationSources,
  diagnosticDeclaration,
  forbiddenSourceCause,
  isVerificationSourcePath,
  maxVerificationSourceBytes,
  maxVerificationSourceDepth,
  maxVerificationSources,
  VerificationSourceTreeError,
  sameVerificationSources,
  verificationModuleName,
  verificationSha256,
  type VerificationSource,
} from './verification-snapshot.ts';
import { writeVerificationPinFiles, type VerificationToolchain } from './verification-toolchain.ts';

const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const projectInventory = z.array(z.strictObject({ relativePath: verifyLeanSourcePathSchema, sha256: hash }));
const repairSeed = z.strictObject({ fromCheck: z.uuid(), cause: z.string().min(1), sources: projectInventory });
const repairProject = 'repair-project';

/**
 * Verify V2 (CH-119): a check that reuses an earlier approval, whose last proof the final checker refused at its
 * source audit, starts from that proof's Lean files and the recorded cause, so its first round is a repair, not a
 * fresh formalization. Retained once in the new check (before its approval), so a resumed check starts the same way.
 */
export async function retainSourceAuditRepair(
  directory: string,
  priorDirectory: string,
  priorId: string
): Promise<z.infer<typeof repairSeed> | 'unreadable' | null> {
  const saved = await readVerificationJson(directory, 'repair.json', repairSeed);
  if (saved) return saved;
  const stop = await sourceAuditStop(priorDirectory).catch(() => 'unreadable' as const);
  if (stop === 'unreadable' || !stop) return stop;
  const project = path.join(directory, repairProject);
  await privateDirectory(project, true);
  for (const { relativePath, bytes } of stop.sources) await writeVerificationSource(project, relativePath, bytes);
  const seed = { fromCheck: priorId, cause: stop.cause, sources: verificationInventory(stop.sources) };
  await retainVerificationJson(directory, 'repair.json', seed);
  return seed;
}

/** What the repair round is told about the files it starts from: the recorded cause and today's audit of them. */
function repairCheck(seed: z.infer<typeof repairSeed>, sources: readonly VerificationSource[]) {
  const findings = sources.flatMap(({ relativePath, bytes }) => {
    try {
      const audit = auditVerificationSource(bytes, false);
      return audit.forbidden ? [forbiddenSourceCause(relativePath, audit)] : [];
    } catch {
      return [relativePath + ': Lean source syntax could not be safely audited.'];
    }
  });
  const stopped =
    'Check ' + seed.fromCheck + ' stopped at the source audit before building these files: ' + seed.cause + ' ';
  return {
    status: 'failed' as const,
    clean: findings.length === 0,
    cause: findings.length
      ? stopped +
        'They still fail the audit:\n' +
        findings.join('\n') +
        '\nFix every listed file, then check and submit.'
      : stopped +
        'They pass the current audit, which now accepts that mechanism in proof files. The build and kernel replay have not run on them yet: check them with check-lean.sh, fix what fails, and submit.',
    diagnostics: null,
  };
}
export const verificationLeadSources = z.array(
  z.object({
    relativePath: z.string(),
    origin: z.string(),
    source: z.string().nullable(),
  })
);
export const verificationStatementCheckpoint = z.strictObject({
  // Local only. A generated draft with this marker was already frozen in the proof workspace's form.
  draftPreparation: z.strictObject({ converter: z.literal(moduleConversion), submittedSourceSha256: hash }).optional(),
  projectDirectory: z
    .string()
    .regex(/^statement-project-[a-zA-Z0-9]+$/u)
    .optional(),
  frozen: z
    .strictObject({
      declaration: verifyStatementEvidenceSchema.shape.declaration,
      relativePath: verifyLeanSourcePathSchema,
      elaboratedType: verifyStatementEvidenceSchema.shape.elaboratedType,
      typeSha256: hash,
      typeRepresentationSha256: hash,
      typeRepresentationFormat: z.literal('expr-table-v1').optional(),
      typeRenderingFormat: z.enum(['qualified-v1', 'qualified-canonical-v1']).optional(),
      instanceElision: instanceElisionSchema.optional(),
      libraryModule: z.string().optional(),
    })
    .refine(
      ({ typeRenderingFormat, instanceElision }) =>
        (typeRenderingFormat === 'qualified-canonical-v1') === (instanceElision !== undefined)
    ),
  statement: verifyStatementEvidenceSchema,
  statementExecution: verifyExecutionReceiptSchema.nullable(),
  estimate: verifySuccessfulEstimateSchema.nullable(),
  capMicrousd: z.number().int().positive(),
  toolchain: verifyToolchainSchema,
  sources: projectInventory,
});
export const verificationApproval = verificationStatementCheckpoint.extend({
  ...verificationPhaseHistory,
  review: verifyCompletedReviewSchema,
  /** go-v2.43 (VF2): the blind back-translation and its judge, which the approval also needs. */
  backTranslation: verifyBackTranslationSchema.optional(),
  /** go-v2.57: the statement's fidelity label; with it, Lean alone gates the proof. Older approvals carry none. */
  fidelity: verifyFidelitySchema.optional(),
  /** #193, HB33: the calls before the proof that a model declined or that were capped, and what followed. Local only. */
  refusedSteps: z.array(refusedStepSchema).optional(),
  sameProvider: z.boolean(),
});

type RetainedApproval = z.infer<typeof verificationApproval>;

export function verificationApprovalMatches(
  approval: RetainedApproval | null,
  check: Pick<VerificationCheck, 'statement' | 'review' | 'backTranslation' | 'fidelity'>
): approval is RetainedApproval {
  const { statement, review } = check;
  const backTranslation = check.backTranslation ?? undefined;
  return (
    !!approval &&
    !!statement &&
    !!review &&
    approval.frozen.typeSha256 === statement.typeSha256 &&
    approval.frozen.declaration === statement.declaration &&
    approval.frozen.relativePath === statement.relativePath &&
    approval.frozen.elaboratedType === statement.elaboratedType &&
    approval.statement.source.sha256 === statement.source.sha256 &&
    approval.statement.source.byteLength === statement.source.byteLength &&
    approval.review.executionId === review.executionId &&
    approval.review.typeSha256 === review.typeSha256 &&
    canonicalTransportJson(approval.backTranslation ?? null) ===
      canonicalTransportJson(withoutRefusals({ backTranslation }).backTranslation ?? null) &&
    canonicalTransportJson(approval.fidelity ?? null) === canonicalTransportJson(check.fidelity ?? null) &&
    // Each check under the rule it was approved by: a pass from before go-v2.42 or go-v2.43 is still published, and
    // from go-v2.57 a statement stands on its fidelity record, Lean being the gate.
    verificationStatementStands(approval.statement, approval.review, approval.backTranslation, approval.fidelity) &&
    verificationStatementStands(statement, review, backTranslation, check.fidelity) &&
    verificationStatementStands(approval.statement, review, backTranslation, check.fidelity)
  );
}

export async function localVerificationApprovalDirectories(
  root: string,
  checks: readonly Pick<VerificationCheck, 'id' | 'statement' | 'review' | 'backTranslation' | 'fidelity'>[],
  signal: AbortSignal
) {
  const ids = new Map<string, string>();
  if (!checks.length) return ids;
  const byId = new Map(checks.map((check) => [check.id, check]));
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const item of entries) {
    signal.throwIfAborted();
    if (!item.isDirectory() || !item.name.startsWith('verify-')) continue;
    const directory = path.join(root, item.name);
    const receipt = await verificationFinishedLocally(directory).catch(() => null);
    const check = receipt && byId.get(receipt.id);
    if (!check) continue;
    const approval = await readVerificationJson(directory, 'approval.json', verificationApproval).catch(() => null);
    if (verificationApprovalMatches(approval, check)) ids.set(check.id, directory);
  }
  return ids;
}
export async function localVerificationApprovalIds(...args: Parameters<typeof localVerificationApprovalDirectories>) {
  return new Set((await localVerificationApprovalDirectories(...args)).keys());
}
type Approval = z.infer<typeof verificationApproval>;
type LedgerReceipt = z.infer<typeof verifyExecutionReceiptSchema>;
type ProofOptions = {
  spendBasis?: string;
  /** go-v2.28: the session can deliver a receipt labelled a spend minimum. */
  spendMinimumLabels?: boolean;
  /** go-v2.77: the session can record a capped call, so a round that ended at the output cap may be done once more. */
  lowerEffortRetry?: boolean;
  sessionBudget?: VerificationSessionBudget;
  ui: StageUi & Pick<LocalUi, 'path' | 'confirm'> & Partial<Pick<LocalUi, 'card'>>;
  executor: VerificationPhaseExecutor;
  signal: AbortSignal;
  yes: boolean;
  resumed?: boolean;
  context: z.infer<typeof verificationContextSchema>;
  contextRef: ContentRef;
  checkId: string;
  directory: string;
  leanPath: string;
  startedAt: string;
  lane: VerificationLane;
  /** #193: the same lane with the model the proof goes on with when `lane`'s declines it. */
  fallback?: VerificationLane | undefined;
  installation: VerificationToolchain;
  informalProof?: InformalProof;
  /** #179 W8i: the result's own files, staged in each proof round's workspace and listed in its input. */
  resultFiles?: StagedResultFiles;
  commandName?: string;
  attemptSelector?: () => Promise<string>;
  /** #179: `--again` started this check, so the command that continues it names the option too. */
  redo?: boolean;
};
export const verificationInventory = (files: readonly VerificationSource[]) =>
  files.map(({ relativePath, sha256 }) => ({ relativePath, sha256 }));

export function verificationSpend(receipts: readonly (LedgerReceipt | null)[]) {
  const cost = receipts.flatMap((receipt) => (receipt ? [receipt.spendMicrousd] : []));
  if (cost.includes(null)) return null;
  const total = cost.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  return Number.isSafeInteger(total) ? total : null;
}

async function project(directory: string, sources: readonly VerificationSource[], pin?: VerificationToolchain['pin']) {
  const location = path.join(directory, 'project');
  await fs.mkdir(location, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  if ((await fs.realpath(location)) !== location || !(await fs.lstat(location)).isDirectory())
    throw new Error('The retained Lean project is unsafe.');
  await writeVerificationPinFiles(location, pin);
  for (const { relativePath, bytes } of sources) await writeVerificationSource(location, relativePath, bytes);
  const captured = await captureVerificationSources(location);
  if (!sameVerificationSources(captured, sources)) throw new Error('The retained Lean project changed.');
  return location;
}

async function capturedProof(
  directory: string,
  phase: Awaited<ReturnType<typeof runVerificationPhase>>,
  provider: string
) {
  const root = path.join(directory, 'executions');
  const prepared = await loadLaunchPrepared(root, phase.receipt.executionId);
  const execution = path.join(root, phase.receipt.executionId);
  const record = await readComputationRecord(execution, phase.computation ?? undefined);
  if (!record) return null;
  let incomplete = recordHasGap(record) || record.captureIncomplete;
  const researchFiles = record.files.filter((file) => provider !== 'anthropic' || file.path.startsWith('scratch/'));
  let sourceOmission = record.verificationSourceOmission;
  if (sourceOmission === undefined && Object.values(record.omittedFiles).some((count) => count > 0)) {
    // Earlier capture receipts only have aggregate counts. Their omitted paths cannot be classified.
    const capture = record.fileDiagnostics?.finalCapture;
    const researchCount = capture?.roots.find(({ root }) => root === 'research')?.files ?? 0;
    if (!capture?.complete) incomplete = true;
    else if (researchCount !== researchFiles.length)
      sourceOmission = record.omittedFiles.unsafePath > 0 ? 'unsafePath' : 'sizeLimit';
  }
  let rejection = sourceOmission
    ? sourceOmission === 'unsafePath'
      ? 'The captured Lean project contains unsafe or colliding paths.'
      : 'The captured Lean project exceeds the file or byte evidence bounds.'
    : null;
  const output = formalizeOutputSchema.safeParse(phase.output);
  const paths: { relativePath: string; module: string; file: (typeof researchFiles)[number] }[] = [];
  for (const file of researchFiles) {
    // Claude's capture can also contain runtime evidence. Only the native computation's project files
    // enter the local checker, and even those are read through the receipt's exact digests.
    const relativePath = provider === 'anthropic' ? file.path.slice('scratch/'.length) : file.path;
    if (!isVerificationSourcePath(relativePath)) continue;
    let module: string;
    try {
      module = verificationModuleName(relativePath);
    } catch (error) {
      // The harness can leave unrelated tool scratch files beside a complete proof project.
      if (!(error instanceof VerificationSourceTreeError)) continue;
      rejection ??= error.message;
      // Keep the bounded bytes for rejected evidence. This inventory is never built.
      module = '';
    }
    paths.push({ relativePath, module, file });
  }
  if (!rejection) {
    try {
      assertVerificationSourceInventory(
        paths.map(({ relativePath, file }) => ({ relativePath, byteLength: file.byteLength }))
      );
    } catch (error) {
      if (!(error instanceof VerificationSourceTreeError)) throw error;
      rejection = error.message;
    }
  }
  const captured: VerificationSource[] = [];
  let remaining = maxVerificationSourceBytes;
  for (const { file, module, relativePath } of paths) {
    if (rejection) {
      if (captured.length >= maxVerificationSources) break;
      if (file.byteLength > remaining || relativePath.split('/').length - 1 > maxVerificationSourceDepth) continue;
    }
    const bytes = await readRecordedFile(
      execution,
      file,
      prepared ? () => readOriginalComputationFile(prepared, file) : undefined
    );
    if (bytes) {
      captured.push({ relativePath, module, bytes, sha256: file.sha256 });
      remaining -= bytes.byteLength;
    } else incomplete = true;
  }
  if (output.success && output.data.files.some((name) => !captured.some(({ relativePath }) => relativePath === name)))
    incomplete = true;
  return {
    incomplete,
    rejection,
    sources: captured.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0)),
  };
}

/**
 * V3 (CH-119): the approved expression table, for naming what a refused proof changed. The approval keeps only its
 * digest; the table itself went to the statement review as input, and that review's retained request lives in the
 * check that ran it: this one, or for a reused approval a sibling check of the same attempt. Accepted only if it
 * hashes to the frozen digest; undefined when none is found.
 */
export async function approvedTypeRepresentation(
  directory: string,
  approval: Pick<Approval, 'frozen' | 'review' | 'reusedApprovalFrom'>
): Promise<string | undefined> {
  const prefix = 'phase-' + approval.review.executionId + '-';
  const parent = path.dirname(directory);
  const checks = [directory];
  if (approval.reusedApprovalFrom)
    for (const entry of await fs.readdir(parent, { withFileTypes: true }).catch(() => []))
      if (entry.isDirectory() && entry.name.startsWith('verify-') && path.join(parent, entry.name) !== directory)
        checks.push(path.join(parent, entry.name));
  for (const check of checks) {
    for (const name of await fs.readdir(check).catch(() => [] as string[])) {
      if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
      try {
        const saved = z
          .object({ user: z.string() })
          .parse(JSON.parse(await readPrivate(check, name, 64 * 1024 * 1024)));
        const table = savedVerificationInput(saved.user).typeRepresentation;
        if (table && verificationSha256(table) === approval.frozen.typeRepresentationSha256) return table;
      } catch {
        // Another file with this prefix, or an unreadable one: keep looking.
      }
    }
  }
  return undefined;
}

export const moduleFormRecheck = 'module-form-recheck';
export const typeMatchRecheck = 'type-match-recheck';
export const checkerLimitsRecheck = 'checker-limits-recheck';

const moduleStatementFile = 'module-statement.json';
const auxiliaryProofsSchema = z.strictObject({
  proofRows: z.array(z.string()),
  citingDefinitions: z.array(z.string()),
});
const moduleKey = {
  converter: z.string(),
  approvedSourceSha256: z.string(),
  convertedSourceSha256: z.string(),
  toolchain: z.record(z.string(), z.string()),
  // An exact recheck also binds the complete frozen display and the rest of the approved project.
  approvalSha256: hash.optional(),
  // A preflight over the same generated project, including its cited binder groups.
  restatementCheckSha256: hash.optional(),
  // CH-125753: the build's warnings were checked too. An outcome saved without it is rechecked once before a round.
  warnings: z.literal('statement-warnings-v1').optional(),
};
const statementWarningCheck = 'statement-warnings-v1' as const;
const moduleStatementSchema = z.discriminatedUnion('outcome', [
  // The converted statement elaborates to the frozen table itself: the frozen digest is the only reference.
  z.strictObject({ ...moduleKey, outcome: z.literal('equal'), typeRepresentationSha256: z.string() }),
  // Its own table, which differs from the approved one only in auxiliary proof rows and their citations (2(a)).
  z.strictObject({
    ...moduleKey,
    outcome: z.literal('derived'),
    approvedTypeRepresentationSha256: z.string(),
    auxiliaryProofs: auxiliaryProofsSchema,
    typeSha256: z.string(),
    typeRepresentationSha256: z.string(),
    typeRepresentation: z.string(),
  }),
  // A derivation that cannot hold for this approval and toolchain: no proof round is sent.
  z.strictObject({ ...moduleKey, outcome: z.literal('failed'), cause: z.string() }),
]);
type SavedModuleStatement = z.infer<typeof moduleStatementSchema>;
export type ModuleStatement = Extract<SavedModuleStatement, { outcome: 'derived' }>;

/**
 * V3 (CH-119): a module-form derivation that did not hold. Permanent when Lean decided it (saved; the check ends with
 * it), otherwise tried again on the next run.
 */
export class ModuleStatementFailure extends VerificationProofSetupError {
  readonly permanent: boolean;
  /** CH-55532: the private fixed-text record of why its Lean commands stopped, when one was kept. */
  readonly diagnostics: string | null;
  /** CH-125753: the approved statement's warnings no proof round may fix, shown in the terminal only. */
  readonly warnings: readonly LeanWarning[];
  constructor(
    cause: string,
    permanent: boolean,
    diagnostics: string | null = null,
    retry = !permanent,
    warnings: readonly LeanWarning[] = []
  ) {
    super(moduleStatementStop(cause, retry));
    this.permanent = permanent;
    this.diagnostics = diagnostics;
    this.warnings = warnings;
  }
}

/**
 * CH-125753: an approved statement that warns where no proof round may change it ends its check before another round:
 * the warnings, and how to start a new check (the ended one's approval is never reused).
 */
async function reportApprovalWarnings(options: ProofOptions, failure: ModuleStatementFailure) {
  if (!failure.warnings.length) return;
  await options.ui.line('Lean warnings in the approved statement that every final proof build refuses:');
  for (const line of statementWarningLines(failure.warnings)) await options.ui.line(line);
  await options.ui.line(
    'No further proof round is sent. Run ' +
      (options.commandName ?? 'coldharvest') +
      ' verify ' +
      ((await options.attemptSelector?.()) ?? options.context.attempt.attemptId) +
      (options.redo ? ' --again' : '') +
      ' to start a new check; it does not reuse this approval.'
  );
}

/**
 * V3: the tables a retained round's verdict is judged against. A derivation failure that may pass next time is
 * returned instead, so the verdict stays pending rather than being judged against the frozen table alone; after Lean's
 * own verdict on the derivation, the frozen table is the only reference.
 */
export function referenceTablesFor(
  statement: ModuleStatement | null | ModuleStatementFailure,
  approved: string | undefined
): ModuleStatementFailure | { approved: string | undefined; moduleForm: string | undefined } {
  if (statement instanceof ModuleStatementFailure && !statement.permanent) return statement;
  return {
    approved,
    moduleForm: statement instanceof ModuleStatementFailure ? undefined : statement?.typeRepresentation,
  };
}

/**
 * V3: what a check does before sending its next round, given its module-form derivation: send it (a table or none
 * needed); end with what it has, staged for delivery and publishable (Lean decided the derivation fails); or pause
 * without staging anything, to try the derivation again next run.
 */
export function afterModuleStatement(
  statement: ModuleStatement | null | ModuleStatementFailure
): 'send' | 'end' | 'pause' {
  if (!(statement instanceof ModuleStatementFailure)) return 'send';
  return statement.permanent ? 'end' : 'pause';
}

/** V3 (CH-119): why a check stops before its next proof round when its module-form statement cannot be derived. */
export const moduleStatementStop = (cause: string, retry = false) =>
  'The approved statement could not be checked in the module form every proof starts from: ' +
  cause.replace(/\.?$/u, '.') +
  ' No further proof round was sent.' +
  (retry ? ' Run verify again to retry this step; the approved statement and the work already paid for are kept.' : '');

export const approvalNeedsRedraft = 'Start a new statement instead of reusing this approval.';

/** CH-55532: a check stopped by its module-form statement shows where the reason its commands stopped was kept. */
async function reportModuleStatementStop(options: ProofOptions, failure: ModuleStatementFailure) {
  if (failure.diagnostics) await options.ui.path(failure.diagnostics, 'Lean diagnostics:');
  return reportSaved(options, failure.message);
}

/**
 * CH-55532: a derivation that may pass next time keeps why its Lean commands stopped, as a private record in the
 * check's folder: each command's outcome, exit code and fixed-text reason, never its arguments or output.
 */
export async function retainModuleStatementDiagnostics(
  directory: string,
  error: VerificationDraftError
): Promise<string | null> {
  if (!error.commands.length) return null;
  const name = 'module-statement-diagnostics-' + randomUUID() + '.json';
  await retainVerificationJson(directory, name, {
    cause: error.message,
    commands: error.commands.map((run) => ({
      outcome: run.outcome,
      // The receipt keeps an exit code only for an exited command; the observed one is kept here.
      exitCode: run.auditObservation?.exitCode ?? run.exitCode,
      signal: run.auditObservation?.signal ?? null,
      outputLimited: run.outputLimited,
      diskLimit: run.diskLimit ?? null,
      reason: verificationUnavailableReason(run),
    })),
  });
  return path.join(directory, name);
}

type ModuleApproval = Pick<Approval, 'frozen' | 'statement' | 'toolchain' | 'draftPreparation' | 'sources'>;

function recheckHash(approval: ModuleApproval) {
  const { frozen, statement, sources, draftPreparation } = approval;
  return draftPreparation
    ? verificationSha256(canonicalTransportJson({ frozen, statement, sources, draftPreparation }))
    : undefined;
}

function restatementCheckHash({ frozen, statement, sources }: ModuleApproval) {
  return verificationSha256(canonicalTransportJson({ check: 'project-inductive-v1', frozen, statement, sources }));
}

async function readModuleOutcome(directory: string, approval: ModuleApproval): Promise<SavedModuleStatement | null> {
  const saved = await readVerificationJson(directory, moduleStatementFile, moduleStatementSchema).catch(() => null);
  if (!saved) return null;
  const source = Buffer.from(
    await readPrivate(directory, 'statement.lean', approval.statement.source.byteLength).catch(() => '')
  );
  const converted = Buffer.from(proofMainSource(source.toString('utf8')));
  const keyed =
    saved.converter === moduleConversion &&
    verificationSha256(source) === approval.statement.source.sha256 &&
    saved.approvedSourceSha256 === approval.statement.source.sha256 &&
    saved.convertedSourceSha256 === verificationSha256(converted) &&
    saved.approvalSha256 === recheckHash(approval) &&
    canonicalTransportJson(saved.toolchain) === canonicalTransportJson(approval.toolchain);
  if (!keyed) return null;
  if (saved.outcome === 'equal')
    return saved.typeRepresentationSha256 === approval.frozen.typeRepresentationSha256 ? saved : null;
  if (saved.outcome === 'failed')
    return !saved.restatementCheckSha256 || saved.restatementCheckSha256 === restatementCheckHash(approval)
      ? saved
      : null;
  // A derived table is only for a historical conversion, never a second elaboration of unchanged bytes.
  if (approval.draftPreparation || converted.equals(source)) return null;
  if (
    saved.approvedTypeRepresentationSha256 !== approval.frozen.typeRepresentationSha256 ||
    saved.typeSha256 !== approval.frozen.typeSha256 ||
    saved.typeRepresentationSha256 !== verificationSha256(saved.typeRepresentation) ||
    saved.typeRepresentationSha256 === approval.frozen.typeRepresentationSha256
  )
    return null;
  return saved;
}

/**
 * V3 (CH-119): the saved module-form table of a check's approved statement, if it is still the one for this approval:
 * the same approved bytes, the same conversion of them, converter and toolchain, the frozen printed type, a table that
 * hashes as recorded and differs from the frozen one, and (when the approved table is readable) differs from it only
 * as recorded. Null otherwise, and when the converted statement elaborates to the frozen table itself.
 */
export async function readModuleStatement(
  directory: string,
  approval: ModuleApproval & Pick<Approval, 'review' | 'reusedApprovalFrom'>
): Promise<ModuleStatement | null> {
  const saved = await readModuleOutcome(directory, approval);
  if (saved?.outcome !== 'derived') return null;
  const approved = await approvedTypeRepresentation(directory, approval);
  if (approved === undefined) return null;
  const difference = auxiliaryProofDifference(approved, saved.typeRepresentation);
  return difference && canonicalTransportJson(difference) === canonicalTransportJson(saved.auxiliaryProofs)
    ? saved
    : null;
}

/**
 * V3: whether a failed statement build is Lean's own verdict on the converted statement: every command it ran exited
 * (no timeout, memory stop, sandbox failure or interruption), the failure is not marked retryable, and Lean reported
 * an error at a source position.
 */
const leanDiagnostic = /\.lean:\d+:\d+: error\b/u;
export function leanDecided(error: Error): boolean {
  // #179 (B2): a restatement check Lean stopped is decided too: it would stop the same way again.
  if (error instanceof VerificationRestatementUnchecked) return true;
  return (
    error instanceof VerificationDraftError &&
    !error.retryable &&
    error.commands.length > 0 &&
    error.commands.every((command) => command.outcome === 'exited') &&
    // An error Lean reported at a position in a source file, not a build tool or host failure (a full disk).
    error.commands.some((command) => leanDiagnostic.test(command.stdout + '\n' + command.stderr))
  );
}

/**
 * V3 (CH-119): the table every proof round's main file is held to when the client converted the approved statement to
 * module form (`proofMainSource`). Lean's module system elaborates the same definitions with other auxiliary proof
 * lemmas, so the converted statement can have its own exact table. It is derived here by freezing the converted
 * statement as the statement check froze the approved one (a draft build: `sorry` and warnings allowed), from the
 * approved project with only its main file converted. It is used only when its printed type, instance elision and
 * formats equal the frozen ones and its table differs from the approved one only in auxiliary proof rows and their
 * citations (`auxiliaryProofDifference`). The outcome is saved: the table, the frozen table itself (`equal`), or a
 * failure that cannot pass on this toolchain. Null when nothing is converted or the tables are equal. Throws a
 * `VerificationProofSetupError` when the derivation fails, so no proof round is sent with a main file nothing can
 * accept; a failure that may pass on retry (the sandbox, a timeout, memory) is not saved.
 *
 * New generated drafts were prepared before review. Re-elaborate those exact bytes once before dispatch, requiring
 * the frozen table itself. The historical exception for auxiliary proofs never applies to this recheck.
 */
export async function deriveModuleStatement(
  directory: string,
  approval: Approval,
  installation: VerificationToolchain,
  signal: AbortSignal,
  beforeDispatch = true
): Promise<ModuleStatement | null> {
  const source = Buffer.from(await readPrivate(directory, 'statement.lean', approval.statement.source.byteLength));
  const converted = proofMainSource(source.toString('utf8'));
  const unchanged = converted === source.toString('utf8');
  const checkRestatement = beforeDispatch && approval.statement.origin?.kind === 'written';
  if (unchanged && !approval.draftPreparation && !checkRestatement) return null;
  if (!unchanged && approval.draftPreparation)
    throw new ModuleStatementFailure('the prepared statement is no longer in its approved form', false, null, false);
  if (verificationSha256(source) !== approval.statement.source.sha256)
    throw new ModuleStatementFailure('the retained approved statement differs', false, null, false);
  const saved = await readModuleOutcome(directory, approval);
  if (saved?.outcome === 'failed') throw new ModuleStatementFailure(saved.cause, true);
  const priorTable = saved?.outcome === 'derived' ? await readModuleStatement(directory, approval) : null;
  const confirmed = saved?.outcome === 'equal' || !!priorTable;
  const restatementCheckSha256 = checkRestatement ? restatementCheckHash(approval) : undefined;
  // CH-125753: nor about warnings a final build refuses, for an outcome saved before they were checked. Only new work
  // needs that check; work already returned is judged against the table it was sent with.
  const warningsChecked = !beforeDispatch || saved?.warnings === statementWarningCheck;
  // A historical equality receipt is valid evidence for its paid rounds. It says nothing
  // about a project inductive. Inspect that exact project before sending any new work.
  if (confirmed && warningsChecked && (!checkRestatement || saved?.restatementCheckSha256 === restatementCheckSha256))
    return priorTable;
  // A saved outcome that no longer holds (another key, an unconfirmed table) is a cache entry: derived again.
  if (!confirmed) await fs.rm(path.join(directory, moduleStatementFile), { force: true });
  const bytes = Buffer.from(converted);
  const key = {
    converter: moduleConversion,
    ...(beforeDispatch && { warnings: statementWarningCheck }),
    ...(restatementCheckSha256 && { restatementCheckSha256 }),
    ...(approval.draftPreparation && { approvalSha256: recheckHash(approval) }),
    approvedSourceSha256: approval.statement.source.sha256,
    convertedSourceSha256: verificationSha256(bytes),
    toolchain: approval.toolchain,
  };
  // Only an outcome Lean decided is saved: the converted statement did not elaborate, its printed type or formats
  // differ, or its table differs beyond auxiliary proofs. Anything else (the sandbox, a timeout, memory, an unreadable
  // file) is tried again next time.
  const fail = async (
    cause: string,
    permanent: boolean,
    diagnostics: string | null = null,
    retry = !permanent,
    warnings: readonly LeanWarning[] = []
  ): Promise<never> => {
    if (permanent && !confirmed)
      await retainVerificationJson(directory, moduleStatementFile, { ...key, outcome: 'failed', cause });
    throw new ModuleStatementFailure(cause, permanent, diagnostics, retry, warnings);
  };
  const approved = await captureVerificationSources(
    path.join(directory, approval.projectDirectory ?? 'statement-project')
  ).catch(() => null);
  if (!approved || canonicalTransportJson(verificationInventory(approved)) !== canonicalTransportJson(approval.sources))
    return fail('the retained approved project differs from the approval', false, null, false);
  const sources = approved.map((file) =>
    file.relativePath === approval.statement.relativePath ? { ...file, bytes, sha256: verificationSha256(bytes) } : file
  );
  // A stable recovery directory: on macOS an earlier derivation's job is reconciled there before its scratch goes.
  const recovery = path.join(directory, 'module-statement');
  await privateDirectory(recovery, true);
  const root = await fs.realpath(await fs.mkdtemp(path.join(recovery, 'attempt-')));
  const macBinding = { unconfirmed: false };
  const observed = await (async () => {
    const leanPath = await project(root, sources, installation.pin);
    return freezeVerificationType(
      {
        leanPath,
        scratchRoot: root,
        macRecoveryRoot: recovery,
        macBinding,
        toolchain: installation,
        signal,
        citedBinders: approval.statement.scope?.hypotheses.map((item) => item.binders),
        checkDraftRestatement: checkRestatement,
        // CH-125753: a warning no proof round may change fails every final `--wfail` build.
        ...(beforeDispatch && { statementWarnings: 'approved' as const }),
      },
      approval.frozen.declaration,
      approval.statement.relativePath,
      approval.frozen.libraryModule,
      verificationAuditFormat(approval.frozen)
    );
  })().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  if (!macBinding.unconfirmed) await fs.rm(root, { recursive: true, force: true });
  signal.throwIfAborted();
  // CH-125753: Lean's own verdict on these bytes: no round can pass, so the check ends and a new statement is needed.
  if (observed instanceof VerificationWarningsError && !macBinding.unconfirmed) {
    const approvedText = source.toString('utf8');
    const shown = new VerificationWarningsError(
      observed.warnings.map((warning) => {
        if (unchanged || warning.file !== approval.statement.relativePath) return warning;
        const { line, column } = moduleSourcePosition(approvedText, warning.line, warning.column);
        return { ...warning, line, column: column ?? 0 };
      }),
      observed.commands
    );
    return fail(shown.message + ' ' + approvalNeedsRedraft, true, null, false, shown.warnings);
  }
  if (observed instanceof Error) {
    const permanent = leanDecided(observed) && !macBinding.unconfirmed;
    return fail(
      observed.message || 'the Lean statement build failed',
      permanent,
      !permanent && observed instanceof VerificationDraftError
        ? await retainModuleStatementDiagnostics(directory, observed).catch(() => null)
        : null
    );
  }
  const { frozen } = observed;
  if (!observed.source.equals(bytes)) return fail('the statement source changed during elaboration', false);
  const differs = (
    [
      'declaration',
      'relativePath',
      'libraryModule',
      'elaboratedType',
      'typeSha256',
      'instanceElision',
      'typeRepresentationFormat',
      'typeRenderingFormat',
    ] as const
  ).filter(
    (key) => canonicalTransportJson(frozen[key] ?? null) !== canonicalTransportJson(approval.frozen[key] ?? null)
  );
  if (differs.length) {
    const name = diagnosticDeclaration(approval.frozen.declaration) ? approval.frozen.declaration : 'the main theorem';
    return fail('Lean reported a change in ' + name + ' (' + differs.join(', ') + ')', true);
  }
  const obstruction = observed.restatementIssue && observed.restatementIssue + ' ' + approvalNeedsRedraft;
  if (frozen.typeRepresentationSha256 === (priorTable ?? approval.frozen).typeRepresentationSha256) {
    if (obstruction) return fail(obstruction, true);
    if (confirmed) {
      // CH-125753: the saved outcome records the passed warning check (and any restatement check it was built with),
      // so the next round builds nothing. Its key and table are unchanged.
      if (!warningsChecked) {
        await fs.rm(path.join(directory, moduleStatementFile), { force: true });
        await retainVerificationJson(directory, moduleStatementFile, { ...saved!, ...key });
      }
      return priorTable;
    }
    await retainVerificationJson(directory, moduleStatementFile, {
      ...key,
      outcome: 'equal',
      typeRepresentationSha256: frozen.typeRepresentationSha256,
    });
    return null;
  }
  if (confirmed) return fail('the saved module-form expression table could not be reproduced', false);
  // The approved table is needed only now, to compare; a lookup that misses is not saved.
  const approvedTable = await approvedTypeRepresentation(directory, approval);
  if (approvedTable === undefined) return fail('the approved expression table is unavailable', false);
  const auxiliaryProofs = unchanged ? null : auxiliaryProofDifference(approvedTable, observed.typeRepresentation);
  if (!auxiliaryProofs) {
    const first = definitionDrift(approvedTable, observed.typeRepresentation, frozen.declaration)?.[0];
    // No Lean terms, raw nodes, escaped names or compiler messages in the public stop reason.
    const detail =
      first && diagnosticDeclaration(first.declaration)
        ? ' The first difference is ' + first.declaration + ' (' + first.change + ').'
        : '';
    return fail(
      (unchanged
        ? 'its expression table differs on re-elaboration.'
        : 'its expression table differs from the approved one beyond the auxiliary proofs Lean makes inside definitions.') +
        detail,
      true
    );
  }
  if (obstruction) return fail(obstruction, true);
  const record: ModuleStatement = {
    ...key,
    outcome: 'derived',
    approvedTypeRepresentationSha256: approval.frozen.typeRepresentationSha256,
    auxiliaryProofs,
    typeSha256: frozen.typeSha256,
    typeRepresentationSha256: frozen.typeRepresentationSha256,
    typeRepresentation: observed.typeRepresentation,
  };
  await retainVerificationJson(directory, moduleStatementFile, record);
  return record;
}

/**
 * V3: the approved inventory with its main file converted as every proof round now starts from it
 * (`proofMainSource`), for publication's lineage check; null when the retained statement is unreadable or differs.
 */
export async function convertedApprovalInventory(
  directory: string,
  approval: Pick<Approval, 'sources' | 'statement'>
): Promise<{ relativePath: string; sha256: string }[] | null> {
  const bytes = Buffer.from(await readPrivate(directory, 'statement.lean', approval.statement.source.byteLength));
  if (verificationSha256(bytes) !== approval.statement.source.sha256) return null;
  const converted = verificationSha256(Buffer.from(proofMainSource(bytes.toString('utf8'))));
  return approval.sources.map((entry) =>
    entry.relativePath === approval.statement.relativePath ? { ...entry, sha256: converted } : entry
  );
}

/**
 * Whether the round after this one may have dispatched: its provider-start marker, an execution
 * `executionMayHaveStarted` judges started, or any other record. Its admission, its saved request (written before
 * preparation) and unsent preparations are not. Unreadable counts as begun.
 */
/** CH-55532: the next round has a saved provider request, sent or not. */
export async function nextRoundPrepared(directory: string, number: number) {
  try {
    await fs.access(path.join(directory, 'proof-' + (number + 1), 'proof-dispatch.json'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

export async function laterRoundBegun(directory: string, number: number) {
  const next = path.join(directory, 'proof-' + (number + 1));
  try {
    for (const name of await fs.readdir(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    })) {
      if (
        ['admission.json', 'proof-dispatch.json'].some((file) => isStagedFile(name, file)) ||
        name === 'admission.json' ||
        // #156 V3-13: a local compiler diagnostic is written only when preparation stopped before provider dispatch.
        /^local-compiler-[0-9a-f-]{36}\.log$/u.test(name)
      )
        continue;
      if (name === 'proof-dispatch.json') {
        // A published dispatch began if anything it left says so, here or in the check's phase envelopes.
        const dispatch = await readVerificationJson(next, name, z.object({ executionId: z.string() }));
        if (!dispatch || (await executionLeftEvidence(next, directory, 'proof', dispatch.executionId))) return true;
        continue;
      }
      if (name !== 'executions') return true;
      for (const execution of await fs.readdir(path.join(next, name)))
        if (await executionMayHaveStarted(path.join(next, name, execution))) return true;
    }
    return false;
  } catch {
    return true;
  }
}

type ApprovedMain = {
  relativePath: string;
  declaration: string;
  source: string;
  /** The approved statement's own bytes: a main file still holding them is converted, whatever its layout. */
  statement?: Buffer;
};

/**
 * V3: the project a round starts from. A round with a retained dispatch is prepared from the files that dispatch
 * carried: restored only if it carried the restored main file, so a round sent before V3 is reconciled exactly as it
 * was sent. Any other round starts from the approved main file whenever the last one drifted.
 */
export async function roundSeed(
  round: string,
  sources: readonly VerificationSource[],
  main: ApprovedMain
): Promise<{ sources: VerificationSource[]; restored: string[] | null }> {
  const restored = withApprovedMain(sources, main);
  const dispatched = await dispatchedProjectFiles(round);
  return dispatched === undefined ||
    (dispatched !== null &&
      canonicalTransportJson(dispatched) === canonicalTransportJson(verificationInventory(restored.sources)))
    ? restored
    : { sources: [...sources], restored: null };
}

/** V3: whether a round has no published dispatch, so sending it is still ahead: it waits for the module form. */
export async function roundUnsent(round: string): Promise<boolean> {
  return (await dispatchedProjectFiles(round)) === undefined;
}

/**
 * V3: the project inventory a round's retained proof dispatch carried; undefined when the round has no retained
 * dispatch, null when one is retained but its inventory cannot be read.
 */
async function dispatchedProjectFiles(round: string): Promise<unknown[] | null | undefined> {
  const names = await fs.readdir(round).catch(() => [] as string[]);
  // A staging name alone was never published: the round was not sent.
  if (!names.includes('proof-dispatch.json')) return undefined;
  const saved = await readVerificationJson(
    round,
    'proof-dispatch.json',
    z.object({ request: z.object({ user: z.string() }) })
  ).catch(() => null);
  try {
    return (saved && savedVerificationInput(saved.request.user).projectFiles) ?? null;
  } catch {
    return null;
  }
}

/**
 * V3 (CH-119): the project a proof round starts from, with its main file restored to the approved text whenever the
 * last round's main file departs from it, and why. The same inputs always give the same project, so a resumed round
 * is prepared as it was. Unchanged when the approved file's layout is not recognized.
 */
export function withApprovedMain(
  sources: readonly VerificationSource[],
  main: ApprovedMain
): { sources: VerificationSource[]; restored: string[] | null } {
  const current = sources.find(({ relativePath }) => relativePath === main.relativePath);
  let text: string | null = null;
  try {
    text = current ? new TextDecoder('utf-8', { fatal: true }).decode(current.bytes) : null;
  } catch {
    // Not UTF-8: restored below.
  }
  const fromStatement = !!current && !!main.statement && current.bytes.equals(main.statement);
  const findings = fromStatement
    ? []
    : text === null
      ? [main.relativePath + (current ? ': the file is not UTF-8 text.' : ': the approved main file is missing.')]
      : approvedMainFindings(main.source, text, main.declaration, main.relativePath);
  if (!fromStatement && !findings?.length) return { sources: [...sources], restored: null };
  const bytes = Buffer.from(main.source);
  const restored: VerificationSource = {
    relativePath: main.relativePath,
    module: verificationModuleName(main.relativePath),
    bytes,
    sha256: verificationSha256(bytes),
  };
  return {
    sources: [...sources.filter(({ relativePath }) => relativePath !== main.relativePath), restored].sort((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0
    ),
    // Converting the statement itself is the start, not a restoration: nothing drifted.
    restored: fromStatement ? null : findings!,
  };
}

const proofCap = z.strictObject({ capMicrousd: z.number().int().positive() });
export const verificationCapPauseMessage =
  'Run verify interactively to continue or publish the saved incomplete check.';
/** #179 W8l: a resumed run says so; one that can spend an API key also says where it stops. */
export const resumedBudgetMessage = (cap: number, basis = 'API-equivalent') =>
  basisPays(basis) ? 'Resuming verification · ' + stopsAtLine(cap, basis) : 'Resuming verification.';

/** How a check that stopped with its work saved ends: on a card, or in lines where there is none. */
export async function reportSaved(
  options: Pick<
    ProofOptions,
    'ui' | 'signal' | 'directory' | 'startedAt' | 'commandName' | 'attemptSelector' | 'redo' | 'context'
  >,
  cause: string
) {
  const time = elapsedText(Date.now() - Date.parse(options.startedAt));
  // #92 B5: an incomplete verification ends on a card that says where it stopped, what finished, how long it took
  // and how to continue.
  if (options.ui.card) {
    const progress = await savedVerificationProgress(options.directory);
    const finished = progress.finished.length ? progress.finished.join(', ') : 'no phase yet';
    await options.ui.card({
      tone: 'stop',
      title: options.signal.aborted ? 'Lean verification interrupted' : 'Lean verification incomplete',
      rows: [
        { label: 'Stopped', value: cause },
        { label: 'Finished', value: finished },
        { label: 'Time', value: time },
        { label: 'Saved', value: displayPath(options.directory), exact: true },
        {
          label: 'Next',
          value:
            (options.commandName ?? 'coldharvest') +
            ' verify ' +
            ((await options.attemptSelector?.()) ?? options.context.attempt.attemptId) +
            (options.redo ? ' --again' : ''),
          exact: true,
        },
      ],
    });
    return { code: options.signal.aborted ? EXIT.interrupted : EXIT.setup };
  }
  await options.ui.line('Lean verification incomplete · ' + cause + ' · ' + time);
  await options.ui.path(options.directory, 'Saved verification:');
  return { code: options.signal.aborted ? EXIT.interrupted : EXIT.setup };
}

export async function runVerificationProof(approval: Approval, options: ProofOptions) {
  const { directory, signal, ui, lane, installation } = options;
  // #179 W8l: what this check pays decides where it shows money; a reused approval's review was an earlier check's.
  const basis = spendBasis(
    approval.reusedApprovalFrom ? [lane.profile.model.mode] : [lane.profile.model.mode, approval.review.route.mode]
  );
  options = { ...options, spendBasis: basis };
  const toolchainMatches = Object.entries(approval.toolchain).every(
    ([key, value]) => installation.evidence[key as keyof Approval['toolchain']] === value
  );
  if (
    !toolchainMatches ||
    !verificationStatementStands(approval.statement, approval.review, approval.backTranslation, approval.fidelity)
  )
    throw new Error('The approved verification changed.');
  // go-v2.57: nor is a proof paid for that the service could not finish for want of its back-translation evidence.
  if (approval.fidelity) {
    const missing = await missingBackTranslationEvidence(directory, approval);
    if (missing) {
      await ui.line(
        'The saved back-translation evidence (' +
          missing +
          ') is missing, so this check cannot be delivered. Nothing more is sent. Run verify again for a new statement check.'
      );
      await retainVerificationJson(directory, 'closed.json', { reason: 'back-translation evidence missing' });
      await ui.path(directory, 'Saved verification:');
      return { code: EXIT.setup };
    }
  }
  // go-v2.43 (VF2): the statement is checkpointed when the check is delivered, and the service now checkpoints only a
  // back-translated approval and accepts no proof without that checkpoint. An approval saved here before the upgrade
  // can therefore be neither proved nor delivered: it is closed with its paid work kept on this machine, and nothing
  // more is sent (not even an admitted round, which may not have reached its provider).
  if (
    !approval.fidelity &&
    !verificationBackTranslationApproves(approval.statement, approval.review, approval.backTranslation)
  ) {
    await retainVerificationJson(directory, 'closed.json', { reason: 'approved before back-translation' });
    await ui.line(
      'This statement was approved before statements were back-translated, and the service now accepts only back-translated approvals. Its saved work is kept on this machine and nothing more is sent. Run verify again for a new statement check.'
    );
    await ui.path(directory, 'Saved verification:');
    return { code: EXIT.setup };
  }
  const source = Buffer.from(await readPrivate(directory, 'statement.lean', approval.statement.source.byteLength));
  if (
    source.byteLength !== approval.statement.source.byteLength ||
    verificationSha256(source) !== approval.statement.source.sha256
  )
    throw new Error('The approved statement source changed.');
  let sources = await captureVerificationSources(
    path.join(directory, approval.projectDirectory ?? 'statement-project')
  );
  /** #156 V3-15: the files the formalizer last returned, before any restoration of the approved main file. */
  let lastReturned: VerificationSource[] | null = null;
  if (JSON.stringify(verificationInventory(sources)) !== JSON.stringify(approval.sources))
    throw new Error('The approved Lean project changed.');
  const accepted = sources.find(({ relativePath }) => relativePath === approval.statement.relativePath);
  if (
    !accepted?.bytes.equals(source) ||
    approval.frozen.declaration !== approval.statement.declaration ||
    approval.frozen.relativePath !== approval.statement.relativePath ||
    approval.frozen.typeSha256 !== approval.statement.typeSha256 ||
    approval.frozen.elaboratedType !== approval.statement.elaboratedType
  ) {
    throw new Error('The approved Lean declaration changed.');
  }
  const existingLean = await readVerificationJson(directory, 'lean-inputs.json', verificationLeadSources);
  const repair = await readVerificationJson(directory, 'repair.json', repairSeed);
  let carried: ReturnType<typeof repairCheck> | null = null;
  if (repair) {
    const seeded = await captureVerificationSources(path.join(directory, repairProject));
    if (canonicalTransportJson(verificationInventory(seeded)) !== canonicalTransportJson(repair.sources))
      throw new Error('The retained Lean files to repair changed.');
    sources = seeded;
    carried = repairCheck(repair, seeded);
  }
  // V3: the main file every round starts from, and the approved table a refusal is named against.
  const approvedMain: ApprovedMain = {
    relativePath: approval.statement.relativePath,
    declaration: approval.statement.declaration,
    source: proofMainSource(source.toString('utf8')),
    statement: source,
  };
  const approvedTable = await approvedTypeRepresentation(directory, approval);
  // V3: the exact table of the module-form statement every round starts from (one statement build, then saved). It
  // is derived when a retained round needs it, or before a new round is sent. Retained rounds are reconciled whatever
  // its outcome; a failed derivation stops only the next round, since nothing could accept its converted main file.
  const needsModuleCheck = !!approval.draftPreparation || approvedMain.source !== source.toString('utf8');
  const checkBeforeSending = needsModuleCheck || approval.statement.origin.kind === 'written';
  const derive = (beforeDispatch: boolean) =>
    (beforeDispatch ? checkBeforeSending : needsModuleCheck)
      ? runStage(ui, 'Elaborating the approved statement in module form…', () =>
          deriveModuleStatement(directory, approval, installation, signal, beforeDispatch)
        ).catch((error: unknown) => {
          if (error instanceof ModuleStatementFailure) return error;
          if (signal.aborted) return new ModuleStatementFailure('interrupted', false);
          throw error;
        })
      : Promise.resolve(null);
  let dispatchCheck: ReturnType<typeof derive> | undefined;
  let retainedCheck: ReturnType<typeof derive> | undefined;
  const derived = () => (dispatchCheck ??= derive(true));
  // A failure that may pass next time leaves a retained round's verdict pending (the run stops), rather than judging
  // it against the frozen table alone.
  const referenceTables = async () =>
    referenceTablesFor(await (dispatchCheck ?? (retainedCheck ??= derive(false))), approvedTable);
  let cap = approval.capMicrousd;
  /** What the participant agreed to at the start; the cap may have been raised since to admit a step. */
  const agreed = (await readVerificationJson(directory, 'consent.json', proofCap))?.capMicrousd ?? cap;
  const rounds: LedgerReceipt[] = [];
  const checkedRounds = new Map<string, VerificationFileIdentity>();
  let archivedRoundCount = 0;
  let checked: VerificationLocalResult | null = null;
  let finalCause: string | null = null;
  let capPause: string | null = null;
  const { provider, mode, modelId, effort } = lane.profile.model;
  // #193: the rounds go on with `fallback` from the first one `lane`'s model declines. That is read from the saved
  // rounds, so a continued check goes on with the same model. A declined round is not a failure: the next round carries
  // it, and it is a round of its own only when none ran. HB33: so does a round that ended at the output cap with files
  // that do not pass: the next one does it again, one effort lower, and the round after that is at the lane's effort.
  const { fallback } = options;
  let active = lane;
  let lowered = false;
  /** The rounds the next one does again, in order. */
  const again: (DeclinedStep | Omit<CappedStep, 'continuedBy'>)[] = [];
  const refused: RefusedStep[] = [];
  const refusedBefore = approval.refusedSteps ?? [];
  let showRetainedBudget = options.resumed === true;
  const receipts = () =>
    approval.reusedApprovalFrom
      ? rounds
      : [
          approval.estimate,
          approval.statementExecution,
          approval.review,
          ...backTranslationReceipts(approval.backTranslation),
          ...(approval.retriedExecutions ?? []).map(({ receipt }) => receipt),
          ...rounds,
        ];
  // #193: the cap also counts what this check's declined calls spent (a reused approval's were the earlier check's).
  const declinedCalls = () => (approval.reusedApprovalFrom ? refused : [...refusedBefore, ...refused]);
  const spentSoFar = () => {
    const spend = verificationSpend(receipts());
    return spend === null
      ? null
      : again.reduce((sum, { receipt }) => sum + (receipt.spendMicrousd ?? 0), spend + refusedSpend(declinedCalls()));
  };
  for (let number = 1; number <= 128; number++) {
    const round = path.join(directory, 'proof-' + number);
    await fs.mkdir(round, { recursive: true, mode: 0o700 });
    const before = { sources, checked, lastReturned };
    /** HB33: the lane this round is done once more on if it ends at the output cap. */
    const lowerLane = options.lowerEffortRetry && !lowered ? lowerEffortLane(active) : undefined;
    // V3: no round is sent with a converted main file that nothing could accept.
    if (checkBeforeSending && (await roundUnsent(round))) {
      const statement = await derived();
      const next = afterModuleStatement(statement);
      if (next === 'end') {
        await reportApprovalWarnings(options, statement as ModuleStatementFailure);
        finalCause = (statement as ModuleStatementFailure).message;
        break;
      }
      if (next === 'pause') return reportModuleStatementStop(options, statement as ModuleStatementFailure);
    }
    const admission = await readVerificationJson(round, 'admission.json', proofCap);
    const total = spentSoFar();
    if (total === null) return reportSaved(options, 'Provider spend is unavailable.');
    const reserve = Math.max(
      routeReserveMicrousd,
      ...[...receipts(), ...[...declinedCalls(), ...again].map(({ receipt }) => receipt)].map(
        (receipt) => receipt?.spendMicrousd ?? 0
      )
    );
    if (admission) {
      cap = admission.capMicrousd;
    } else {
      if (signal.aborted) return reportSaved(options, 'Interrupted. Run verify again to continue.');
      // Reserve the next checked snapshot, the final project, all phase envelopes and provenance.
      // A checked snapshot has up to 256 project sources plus the fixed checker source.
      const retainedBytes = [...checkedRounds.values()].reduce((sum, file) => sum + file.byteLength, 0);
      // go-v2.74: a declined call's envelope is one more.
      const declined = refusedBefore.length + refused.length + again.length;
      const envelopes = rounds.length - archivedRoundCount + declined;
      if (
        checkedRounds.size + 2 * maxVerificationSources + envelopes + 16 > transportLimits.snapshotEntries ||
        retainedBytes + (envelopes + 6) * jsonArtifactBytes > transportLimits.snapshotBytes
      ) {
        finalCause = 'The evidence limit cannot admit another proof round.';
        break;
      }
      if (
        basisPays(basis) &&
        !(await confirmAfterMinimum(directory, 'proof attempt ' + number, options.yes, ui, signal))
      ) {
        capPause = 'Spend so far is only a minimum.';
        break;
      }
      if (reserve > cap - total) {
        const raised = total + reserve;
        // A live check's session budget is never passed unasked.
        const unasked = !options.sessionBudget && goesOnUnasked(basis, total, agreed);
        if (
          !Number.isSafeInteger(raised) ||
          (!unasked &&
            (options.yes ||
              // #92 B5: the question says what the last check found (a resumed run read it from disk without showing
              // it). #179 W8l: on a subscription it is the stopping point's plain question, and Enter goes on. An API
              // key's says its stop.
              !(await ui.confirm(
                (checked ? 'Last proof check: ' + (checked.cause ?? checked.status) + ' ' : '') +
                  (basisPays(basis)
                    ? raiseStopQuestion(cap, raised, 'start proof attempt ' + number)
                    : stoppingPointQuestion('start proof attempt ' + number)),
                signal,
                !basisPays(basis)
              ))))
        ) {
          capPause = 'The cap cannot admit another proof round.';
          break;
        }
        cap = raised;
      }
      await retainVerificationJson(round, 'admission.json', { capMicrousd: cap });
    }
    const seeded = await roundSeed(round, sources, approvedMain);
    sources = seeded.sources;
    const restoredBecause = seeded.restored;
    const attemptLabel =
      'Proof attempt ' +
      number +
      (number === 1 && carried && !admission
        ? ' · repairing the files of check ' + repair!.fromCheck + '…'
        : number > 1 && !admission
          ? (checked?.checker.warnings ?? 0) > 0
            ? ' · build found warnings. Retrying with the saved files…'
            : ' · retrying with the saved files…'
          : '…');
    const phase = await runStage(
      ui,
      attemptLabel,
      () =>
        runVerificationPhase(
          {
            phase: 'proof',
            ...(approval.reusedApprovalFrom && { reusedApprovalFrom: approval.reusedApprovalFrom }),
            context: options.context,
            approved: {
              statement: approval.statement,
              review: approval.review,
              ...(approval.backTranslation && { backTranslation: approval.backTranslation }),
              ...(approval.fidelity && { fidelity: approval.fidelity }),
            },
            capMicrousd: cap,
          },
          (lowered && lowerEffortLane(active)) || active,
          {
            projectFiles: verificationInventory(sources),
            previousCheck: checked
              ? {
                  status: checked.status,
                  cause: checked.cause,
                  diagnostics: checked.checker.build && {
                    stdout: checked.checker.build.stdout.slice(-6000),
                    stderr: checked.checker.build.stderr.slice(-6000),
                  },
                }
              : carried && { status: carried.status, cause: carried.cause, diagnostics: carried.diagnostics },
            existingLean,
            ...(options.informalProof ? { informalProof: options.informalProof } : {}),
            ...(options.resultFiles ? { resultFiles: options.resultFiles.inventory } : {}),
            // V3: the approved main file in full, and why the client restored it, if it did.
            approvedMain: {
              relativePath: approvedMain.relativePath,
              source: approvedMain.source,
              ...(restoredBecause && { restoredBecause }),
            },
          },
          {
            ...options,
            // A declined or capped round goes on as the next round rather than inside this one.
            fallback: undefined,
            lowerEffortRetry: undefined,
            ...(fallback && { refusal: active === lane ? ('continues' as const) : ('record' as const) }),
            ...(lowerLane && { outputCap: 'continues' as const }),
            directory: round,
            evidenceDirectory: directory,
            sources,
            approvedMain: {
              relativePath: approvedMain.relativePath,
              declaration: approvedMain.declaration,
              source: approvedMain.source,
            },
            proofToolchain: installation,
            ...(options.resultFiles ? { stagedResultFiles: options.resultFiles.staged } : {}),
            beforeDispatch: async (preparedDirectory) => {
              // A saved request may predate its provider start. Reconcile paid work first, but require
              // the same exact check if this is actually going to dispatch a prepared draft's proof.
              if (checkBeforeSending) {
                const recheck = await derived();
                if (recheck instanceof ModuleStatementFailure) throw recheck;
              }
              await options.sessionBudget?.admit(reserve, preparedDirectory);
              if (!showRetainedBudget) return;
              await ui.line(resumedBudgetMessage(cap, basis));
              showRetainedBudget = false;
            },
            confirmProofReplacement: async () => {
              // Nothing was sent, so on a subscription replacing it loses nothing and asks nothing.
              if (!basisPays(basis)) {
                await ui.line(
                  'The saved proof request was never sent and its instructions or settings have changed, so it is prepared again.'
                );
                return true;
              }
              return (
                !options.yes &&
                (await ui.confirm(
                  'This saved preparation never started and its proof instructions, compiler access or native settings have changed. Keep the approved statement and replace it with a new proof round under the same cap?',
                  signal
                )) === true
              );
            },
            remainingMicrousd: Math.max(0, cap - total),
            report: (message) => ui.line(message),
            quietRestore: !!ui.card,
          }
        ),
      // #92 B5: the attempt's line names who worked on it and how the dispatch ended, with its time. Whether a proof
      // came back is the next step's to say.
      (value) => {
        if (restoredPhase(value)) return { hidden: true };
        const by = ' · ' + providerName(lane.profile.model.provider);
        if (value.unsent) return { text: 'Proof attempt ' + number + ' not sent' + by, end: 'cancel' };
        if (value.interrupted) return { text: 'Proof attempt ' + number + ' interrupted' + by, end: 'cancel' };
        if (value.failure === 'refusal' && fallback && active === lane && stepContinues(value.receipt))
          return { text: 'Proof attempt ' + number + ' declined' + by, end: 'cancel' };
        if (value.outputCapped && lowerLane)
          return { text: 'Proof attempt ' + number + ' hit its output limit' + by, end: 'cancel' };
        if (value.failure) return { text: 'Proof attempt ' + number + ' stopped: ' + value.failure + by, end: 'error' };
        return 'Proof attempt ' + number + ' returned' + by;
      }
    ).catch((error) => {
      if (error instanceof VerificationProofSetupError) return error;
      if (signal.aborted) return null;
      throw error;
    });
    if (phase instanceof ModuleStatementFailure) {
      if (!phase.permanent) return reportModuleStatementStop(options, phase);
      await reportApprovalWarnings(options, phase);
      finalCause = phase.message;
      break;
    }
    if (phase instanceof VerificationProofSetupError) return reportSaved(options, phase.message);
    if (!phase) return reportSaved(options, 'Interrupted. Run verify again to continue.');
    const declined = phase.failure === 'refusal' && fallback ? refusedStep('proof', phase) : null;
    if (declined && fallback && active === lane && stepContinues(phase.receipt)) {
      again.push(declined);
      active = fallback;
      // The next round does this one again, from the same Lean files: publication ties a check's first recorded
      // round to the approved project, so what a declined round wrote stays in its own folder.
      if (!(await laterRoundBegun(directory, number))) await ui.line(refusedStepLine(declined, fallback));
      if (signal.aborted) return reportSaved(options, 'Interrupted. Run verify again to continue.');
      continue;
    }
    // HB33: a round that was to do a capped one again and was never sent is no call of the check. The next one does it
    // instead; when the provider refused to start it, the capped round is the check's last.
    if (lowered && phase.unsent) {
      if (signal.aborted) return reportSaved(options, 'Interrupted. Run verify again to continue.');
      if (phase.interrupted) continue;
      finalCause = 'Formalizer stopped: ' + phase.failure + (phase.detail ? ' · ' + phase.detail : '.');
      break;
    }
    const named = refused.length;
    const followed = again.splice(0);
    const { receipt: own } = phase;
    refused.push(...followed.map((step) => ({ ...step, continuedBy: own.executionId })));
    if (declined) refused.push(declined);
    rounds.push(own);
    const spend = spentSoFar();
    // HB33: the lane a capped round is done once more on, unless the files it left pass after all.
    const lower = phase.outputCapped && stepContinues(own) ? lowerLane : undefined;
    lowered = false;
    /**
     * The next round starts where this one did, as after a declined one, and is admitted as any other. What this one
     * wrote stays in its own folder: publication ties a check's first recorded round to the approved project.
     */
    const doAgain = async (effort: string) => {
      rounds.pop();
      refused.length = named;
      again.push(...followed, { phase: 'proof', outputCapped: true, receipt: own });
      lowered = true;
      ({ sources, checked, lastReturned } = before);
      if (!(await laterRoundBegun(directory, number))) await ui.line(cappedStepLine('proof', own, effort));
    };
    if (phase.failure === 'refusal') {
      finalCause =
        providerName(provider) +
        ' stopped the proof under its safety policy. Your check and the provider receipt are saved.';
      await ui.line(finalCause);
      if (spend === null) return reportSaved(options, finalCause);
    }
    const reconciled = 'reconciledDispatch' in phase && phase.reconciledDispatch && !signal.aborted;
    const savedStorageProof = phase.failure === 'storage' && !!phase.computation;
    const next =
      spend !== null || lower || (savedStorageProof && reconciled) ? await capturedProof(round, phase, provider) : null;
    if (phase.failure === 'refusal' && !next?.rejection) {
      // Retain produced bytes as incomplete evidence; this round can never pass or start another proof.
      if (next?.sources.length) sources = next.sources;
      checked = null;
      break;
    }
    if (lower && !signal.aborted && (!next || next.rejection || next.incomplete)) {
      await doAgain(lower.profile.model.effort);
      continue;
    }
    if (spend === null && (!next || !next.sources.length || next.incomplete || next.rejection)) {
      const saved = await reportSaved(
        options,
        savedStorageProof && !reconciled
          ? 'The proof capture was saved. Run verify again to check it. Provider spend is unavailable.'
          : reconciled
            ? 'The saved proof dispatch still has no final usage receipt. Its files and measured usage are saved.'
            : 'Provider spend is unavailable. Run verify again to read this attempt’s spend; its files and measured usage are saved.'
      );
      return reconciled ? { ...saved, unsettledProof: true as const } : saved;
    }
    if (signal.aborted) return reportSaved(options, 'Interrupted. Run verify again to continue.');
    if (!next && phase.interrupted) continue;
    if (!next) {
      if (phase.failure)
        finalCause = 'Formalizer stopped: ' + phase.failure + (phase.detail ? ' · ' + phase.detail : '.');
      break;
    }
    if (next.rejection) {
      checked = rejectedVerificationSourceInventory(approval.frozen.declaration, next.rejection, installation.evidence);
      const capturedSha256 = verificationSha256(canonicalTransportJson(verificationInventory(next.sources)));
      await archiveVerificationProof(
        directory,
        round,
        phase.receipt,
        capturedSha256,
        next.sources,
        checked,
        checkedRounds,
        true
      );
      // Keep the exact evidence without materializing the rejected paths as a project.
      sources = [];
      break;
    }
    // Seeded files that pass today's audit have never been built: a first round that returns them unchanged still
    // earns the build's diagnostics and a round to act on them. Files that still fail the audit get no build, so
    // returning them unchanged is no progress.
    // #156 V3-15: files returned again exactly as the round before returned them are no progress either, even when the
    // client restored the approved main file in between (the comparison above is with the restored copy). An earlier
    // client may still have sent a later round after such a repeat: that paid work stays in the check.
    const repeated =
      lastReturned !== null &&
      sameVerificationSources(lastReturned, next.sources) &&
      !(await laterRoundBegun(directory, number));
    const changed =
      (!sameVerificationSources(sources, next.sources) && !repeated) ||
      (carried !== null && carried.clean && checked === null);
    lastReturned = next.sources;
    sources = next.sources;
    if (next.incomplete) {
      checked = null;
      finalCause = 'The formalizer did not capture every Lean source. The available proof files are retained.';
      break;
    }
    const leanProject = await project(round, sources, installation.pin);
    const projectSha256 = verificationSha256(canonicalTransportJson(verificationInventory(sources)));
    checked = await readVerificationRound(round, phase.receipt.executionId, projectSha256);
    // V3: a round refused before V3 kept the unnamed cause; its retained audit log names the declarations.
    // Only a refusal needs the reference tables, and so the module-form derivation.
    const tables =
      checked && checked.status !== 'passed'
        ? await referenceTables()
        : { approved: approvedTable, moduleForm: undefined as string | undefined };
    if (tables instanceof ModuleStatementFailure) return reportModuleStatementStop(options, tables);
    if (checked) checked = withNamedDrift(checked, tables, approval.frozen);
    // V3: a round refused before V3 whose table is exactly the module-form table is checked again, in full, against
    // that table. Its verdict is kept beside the first, which stays as it was.
    let verdictRoot = round;
    const recheckRoot = path.join(round, moduleFormRecheck);
    // A recheck verdict already saved is this round's verdict, whatever came after it.
    const executionId: string = phase.receipt.executionId;
    let savedRecheck: VerificationLocalResult | null = null;
    if (checked) savedRecheck = await readVerificationRound(recheckRoot, executionId, projectSha256);
    if (savedRecheck && !savedRecheck.retryable) {
      verdictRoot = recheckRoot;
      checked = savedRecheck;
    } else if (
      checked &&
      refusedOnlyForModuleForm(checked, tables.moduleForm, approval.frozen) &&
      // A later round that may have dispatched was paid for after this refusal: the refusal stays final, so that
      // work stays in the check (#156 V3).
      !(await laterRoundBegun(directory, number))
    ) {
      verdictRoot = recheckRoot;
      await privateDirectory(verdictRoot, true);
      const rechecked = savedRecheck;
      if (!rechecked || rechecked.retryable)
        await ui.line(
          'Proof attempt ' +
            number +
            ' matches the approved statement in the module form every proof now starts from. Checking its saved files again.'
        );
      checked = rechecked;
    }
    // CH-55532: a refusal by the 0.1.0–0.1.4 audit, whose restatement and witness comparison could not unfold a
    // project's structural recursion, is checked again by the current audit from the saved files: no provider round
    // and no new spend. Its verdict is kept beside the first, which stays as it was. As above, only while no later
    // round may have been paid for, and a saved verdict is final.
    if (checked && !checked.retryable) {
      const typeMatchRoot = path.join(round, typeMatchRecheck);
      const savedTypeMatch = await readVerificationRound(typeMatchRoot, executionId, projectSha256);
      if (savedTypeMatch && !savedTypeMatch.retryable) {
        verdictRoot = typeMatchRoot;
        checked = savedTypeMatch;
      } else if (
        refusedByEarlierTypeMatch(checked, approval.frozen) &&
        !(await laterRoundBegun(directory, number)) &&
        // A next round already prepared carries a request written for this refusal; it is not rewritten here.
        !(await nextRoundPrepared(directory, number))
      ) {
        verdictRoot = typeMatchRoot;
        await privateDirectory(verdictRoot, true);
        await ui.line(
          'Proof attempt ' +
            number +
            ' was refused by an earlier version’s restatement and witness comparison. Checking its saved files again' +
            ' under the corrected comparison.'
        );
        checked = savedTypeMatch;
      }
    }
    // #179 W8o: a round whose check stopped on this machine's checker limits, not on its proof (CH-55352's attempt 4:
    // Lean could not start a thread, and the build ran out of its earlier 5 minutes), is checked again from its saved
    // files: no provider round and no new spend. As above, its verdict is kept beside the first, a saved verdict is
    // final, and only while no later round has begun or been prepared.
    let limitsRoot: string | null = null;
    if (checked && !checked.retryable && checked.status !== 'passed') {
      const root = path.join(round, checkerLimitsRecheck);
      const savedLimits = await readVerificationRound(root, executionId, projectSha256);
      if (savedLimits && !savedLimits.retryable) {
        verdictRoot = limitsRoot = root;
        checked = savedLimits;
      } else if (
        stoppedOnCheckerLimits(checked) &&
        !(await laterRoundBegun(directory, number)) &&
        !(await nextRoundPrepared(directory, number))
      ) {
        verdictRoot = limitsRoot = root;
        await privateDirectory(verdictRoot, true);
        await ui.line(
          'Proof attempt ' +
            number +
            ' stopped on this machine’s Lean checker limits, not on the proof. Checking its saved files again.'
        );
        checked = savedLimits;
      }
    }
    if (!checked || checked.retryable) {
      const checkStarted = performance.now();
      const reference = await referenceTables();
      if (reference instanceof ModuleStatementFailure) return reportModuleStatementStop(options, reference);
      const { moduleForm } = reference;
      checked = await runStage(
        ui,
        'Checking proof attempt ' + number + ' with Lean…',
        () =>
          checkVerificationProject(
            {
              citedBinders: approval.statement.scope?.hypotheses.map((item) => item.binders),
              recordProofExport: true,
              approvedTypeRepresentation: approvedTable,
              moduleTypeRepresentation: moduleForm,
              leanPath: leanProject,
              scratchRoot: round,
              toolchain: installation,
              signal,
            },
            approval.frozen
          ),
        // #92 B5: the attempt's line says how Lean judged it.
        (value) =>
          value.status === 'passed'
            ? 'Proof attempt ' + number + ' · accepted by Lean'
            : value.retryable || signal.aborted
              ? {
                  text:
                    'Proof attempt ' + number + ' · Lean check not completed' + (value.cause ? ': ' + value.cause : ''),
                  end: 'cancel',
                }
              : {
                  text: 'Proof attempt ' + number + ' · rejected by Lean' + (value.cause ? ': ' + value.cause : ''),
                  end: 'error',
                }
      );
      checked.checker.elapsedMs = Math.round(performance.now() - checkStarted);
      if (checked.retryable || signal.aborted) {
        // Preserve each observation without making it the result for this paid proof round.
        const diagnostics = await nextCheckerDiagnostics(round);
        await retainVerificationRound(diagnostics, phase.receipt.executionId, projectSha256, checked);
      } else {
        await retainVerificationRound(verdictRoot, phase.receipt.executionId, projectSha256, checked);
      }
    }
    if (signal.aborted) return reportSaved(options, 'Interrupted. Run verify again to continue.');
    if (checked.retryable)
      return reportSaved(
        options,
        (checked.cause ?? 'Lean checking paused.') + ' Run verify again to check the saved proof.'
      );
    const limitCause = buildLimitCause(checked.checker.build);
    // A build this machine's checker stopped has not judged the files: that is settled first (below).
    if (lower && checked.status !== 'passed' && (limitCause === null || verdictRoot === limitsRoot)) {
      await doAgain(lower.profile.model.effort);
      continue;
    }
    if (spend === null) {
      const saved = await reportSaved(
        options,
        'The saved proof was checked locally (' +
          checked.status +
          '). Its result is saved. Provider spend is unavailable; run verify again to reconcile this execution.'
      );
      return { ...saved, unsettledProof: true as const };
    }
    await archiveVerificationProof(directory, round, phase.receipt, projectSha256, sources, checked, checkedRounds);
    archivedRoundCount++;
    if (checked.status === 'passed' && spend > cap) {
      // The native run is reconciled and the proof is already saved. Further dispatch is unnecessary. #179 W8l: on a
      // subscription the cap takes what the passed proof used, unasked; an API key's stop is raised only when asked.
      if (
        basisPays(basis) &&
        (options.yes || !(await ui.confirm(raiseStopQuestion(cap, spend, 'keep the passed proof'), signal)))
      ) {
        capPause = 'The measured spend exceeds the cap.';
        break;
      }
      cap = spend;
    }
    // #179 W8o: a build this machine's checker stopped is not sent back to the model, nor delivered as the check's
    // result: the round pauses with its files saved, and verify again checks them once more (above). A recheck that
    // stops the same way leaves the next round to the model, and a later round begun or prepared goes on as it was.
    if (
      limitCause !== null &&
      verdictRoot !== limitsRoot &&
      !(await laterRoundBegun(directory, number)) &&
      !(await nextRoundPrepared(directory, number))
    )
      return reportSaved(options, limitCause + ' Run verify again to check the saved proof again.');
    if (phase.interrupted && checked.status !== 'passed') continue;
    if (
      checked.status === 'passed' ||
      !changed ||
      (checked.checker.mainTypeSha256 !== null && checked.checker.mainTypeSha256 !== approval.frozen.typeSha256) ||
      checked.checker.kernelReplay !== null ||
      phase.failure !== null
    )
      break;
  }
  const status = capPause || finalCause ? 'incomplete' : (checked?.status ?? 'incomplete');
  const cause = capPause ?? finalCause ?? checked?.cause ?? 'The formalizer did not return a usable Lean proof.';
  const files = checked?.files.length
    ? checked.files
    : [
        ...sources,
        ...Object.entries(verificationPinFilesFor(installation.pin)).map(([relativePath, bytes]) => {
          const body = Buffer.from(bytes);
          return { relativePath, bytes: body, sha256: verificationSha256(body) };
        }),
      ];
  // #193: the check stopped before the round that does the last one again, so that one is recorded as its own.
  const last = again.pop();
  if (last) {
    rounds.push(last.receipt);
    refused.push(...again.map((step) => ({ ...step, continuedBy: last.receipt.executionId })));
    if ('refusal' in last) refused.push(last);
  }
  const refusedSteps = [...refusedBefore, ...refused];
  const pending = await stageVerificationDelivery(
    directory,
    {
      status,
      cause: status === 'passed' ? null : cause,
      formalizer: { provider, mode, modelId, effort },
      ...(refusedSteps.length && { refusedSteps }),
      ...(approval.retriedExecutions && { retriedExecutions: approval.retriedExecutions }),
      ...(approval.reusedApprovalFrom && { reusedApprovalFrom: approval.reusedApprovalFrom }),
      ...(approval.backTranslation && { backTranslation: approval.backTranslation }),
      ...(approval.fidelity && { fidelity: approval.fidelity }),
      estimate: approval.estimate,
      statement: approval.statement,
      review: approval.review,
      toolchain: checked?.files.length ? checked.toolchain : installation.evidence,
      statementExecution: approval.statementExecution,
      proofExecutions: rounds,
      checker: checked?.checker ?? null,
      capMicrousd: cap,
      spendMicrousd: verificationSpend(receipts()),
      elapsedMs: Math.max(0, Date.now() - Date.parse(options.startedAt)),
    },
    [...files, { relativePath: 'evidence/statement.lean', bytes: source, sha256: verificationSha256(source) }],
    capPause !== null,
    [...checkedRounds.values()]
  );
  return capPause
    ? reportSaved(
        options,
        (checked?.status === 'passed'
          ? 'The saved proof passed the Lean check. '
          : checked?.cause
            ? checked.cause + ' '
            : '') +
          // #179 W8l: the recorded cause stays; the terminal says it as a pause (an API key's names its stop).
          shownCause(capPause, basisPays(basis)) +
          ' ' +
          verificationCapPauseMessage
      )
    : { pending };
}
