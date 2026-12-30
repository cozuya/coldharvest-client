import {
  basisPays,
  goesOnUnasked,
  raiseStopQuestion,
  shownCause,
  stopsAtLine,
  stoppingPointQuestion,
} from './money-display.ts';
import { spendBasis } from './spend-label.ts';
import type { StageEstimateLine } from './stage-estimates.ts';
import { macVerificationSpaceAvailable } from './verification-macos.ts';
import {
  isVerificationPrefix,
  namesNoAttempt,
  noAttemptLine,
  othersResultsSignInLine,
  publicResultLines as listedResultLines,
  publicResultQuery,
  verificationHintSelector,
  verificationPrefixMatches,
} from './verification-selector.ts';
import {
  archivedCitationEditions,
  citationEditionMatches,
  citationSources,
  readCitationSources,
} from './verification-citations.ts';
import {
  catalogClaimText,
  checklistLabels,
  provesMoreThanAsked,
  scopedPassLabel,
  unconfirmedRereview,
  verificationScopeDetails,
} from './verify-output.ts';
import {
  verificationStatementReusable,
  declinedByAgreement,
  declinedForAnswer,
  onlyAnswerUnconfirmed,
  rereviewConfirms,
  rereviewFidelity,
  rereviewMayConfirm,
  disputedByUnavailable,
  fidelityLine,
  fidelityTitle,
  type BlindCheckCause,
  recordedBlindCause,
  refusedPremises,
  unreadCitations,
  statementFidelity,
  type Fidelity,
} from './verification-fidelity.ts';
import { judgedWithoutDirection, rereviewInputs, reviewedWithoutDirection } from './verification-rereview.ts';
import {
  backTranslationDefinitions,
  backTranslationFailure,
  stagedBackTranslationDefinitions,
  backTranslationLanes,
  backTranslationReceipts,
  withBlindStop,
  backTranslationRecord,
  parsedJudgement,
  parsedTranslation,
  withLibraryDefinitions,
} from './verification-backtranslation.ts';
import { runStage, type StageUi } from '../ui/stage.ts';
import type { CardRow } from '../ui/card.ts';
import { providerName } from '../ui/names.ts';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  canonicalTransportJson,
  jsonArtifactBytes,
  researchOperations,
  verifyToolchainSchema,
  verificationContextSchema,
  type VerifyTarget,
  verifyTargetQuerySchema,
  verifyTargetsParamsSchema,
  type verifyTargetResultsResponseSchema,
  verificationReviewApproves,
  verifyApprovedStatementSchema,
  verifyDefaultCapMicrousd,
  verifyEstimateOutputSchema,
  verifyManifestSchema,
  verifyReviewStoredOutputSchema,
  verificationFidelityApproves,
  verificationHasFidelity,
  verificationRereviewByLabel,
  verifyStatementEvidenceSchema,
  verifyStatementOutputSchema,
  type VerificationLane,
  type VerificationLanes,
  type VerifyBackTranslation,
} from '@coldharvest/contracts/go-v2';
import type { Hint, VerificationCheck } from '@coldharvest/contracts/go-v2';
import { runHintLabel } from './run-hint.ts';
import { EXIT } from '../exit-codes.ts';
import { ImmutableFileError, publishImmutable, settlePublishedFile } from '../persistence/atomic-file.ts';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import { privateDirectory, readPrivateBytes } from '../providers/storage.ts';
import { usdText } from '../providers/usage-report.ts';
import { readableVerificationStatement } from './verification-statement-text.ts';
import { sanitizeTerminalText, terminalShowsVerbatim } from '../text.ts';
import type { LocalUi } from '../ui/local.ts';
import { readArtifactBytes, readArtifactJson } from './artifacts.ts';
import { TransportError } from '../http.ts';
import {
  attemptsForTarget,
  NoveltyIndexError,
  targetSelectorLine,
  checkPublished,
  countedToday,
  judgeDisagreed,
  needsFidelityRereview,
  needsJudgeRereview,
  needsNativeVerificationInventory,
  noDirectionDisputes,
  reviewDisagreed,
  statementRereviewable,
  verificationCandidates,
  type NoveltyIndex,
  type NoveltyIndexEntry,
} from './novelty-index.ts';
import type { LookupReader } from './novelty-http.ts';
import { launchMutation, LaunchServiceError, type LaunchService } from './service.ts';
import { outcomeWords } from './go-output.ts';
import { archivedProof, archiveSchema, checkArchiveMembership, checkInformalProof } from './verification-archive.ts';
import { dispatchedResultFiles, retainedResultFiles } from './verification-result-files.ts';
import {
  checkVerificationProject,
  verificationAuditFormat,
  freezeVerificationType,
  withVerificationDraft,
  VerificationWarningsError,
  VerificationDisplayLimitError,
  VerificationDraftError,
} from './verification-checker.ts';
import {
  readSuppliedProof,
  retainSuppliedProof,
  sameSuppliedProof,
  savedSuppliedProof,
  shellWord,
  suppliedPreflight,
  SuppliedProofStop,
  type SuppliedProof,
  type SuppliedSources,
} from './verification-supplied.ts';
import { citationsFile } from './verification-supplied-citations.ts';
import {
  estimateVerificationSources,
  exactVerificationLead,
  existingStatementProposal,
  generatedStatementProposal,
  selectExistingVerificationOrigin,
  readExistingVerificationSource,
  stageVerificationStatement,
  type StatementProposal,
  type StatementOrigin,
  verificationObservations,
  typicalVerificationTime,
  earlierProblemChecks,
  writeVerificationSource,
} from './verification-inputs.ts';
import { moduleConversion, proofMainSource, statementWarningLines } from './verification-main-file.ts';
import {
  readVerificationJson,
  dispatchedProofs,
  markSpendMinimum,
  type VerificationPhaseExecutor,
  readVerificationPhaseReceipt,
  translationStarted,
  readVerificationPhaseResearch,
  historicalReviewAttempt,
  retainVerificationJson,
  runVerificationPhase,
  spendIsMinimum,
  savedVerificationProgress,
  restoredPhase,
  type VerificationSessionBudget,
} from './verification-phase.ts';
import { withoutDeclarationLabels } from './verification-metadata.ts';
import { routeReserveMicrousd } from './route-check.ts';
import { verificationRates } from '../providers/usage-estimate.ts';
import {
  captureVerificationSources,
  sameVerificationSources,
  verificationSha256,
  VerificationSourceTreeError,
  type VerificationSource,
} from './verification-snapshot.ts';
import {
  assertVerificationPlatform,
  checkVerificationPinFiles,
  ensureVerificationToolchain,
  VerificationToolchainError,
  type VerificationToolchain,
  writeVerificationPinFiles,
} from './verification-toolchain.ts';
import {
  verificationWorkspace,
  VerificationWorkspaceError,
  verificationWorkspaceMessage,
  ownVerificationWorkspace,
  checkedEvidenceUnusable,
} from './verification-workspace.ts';
import {
  clearVerificationCapPause,
  deliverVerificationResult,
  retainedVerificationCapPause,
  retainedVerificationDelivery,
  stageVerificationDelivery,
  verificationFinishedLocally,
  verificationJournalStartSchema,
  verificationLocalScopeSchema as scopeSchema,
  missingBackTranslationEvidence,
  retainVerificationRound,
  suppliedCheckRound,
  verifiedNextStep,
} from './verification-delivery.ts';
import {
  localVerificationApprovalIds,
  localVerificationApprovalDirectories,
  approvalNeedsRedraft,
  verificationApprovalMatches,
  retainSourceAuditRepair,
  runVerificationProof,
  resumedBudgetMessage,
  verificationApproval,
  verificationCapPauseMessage,
  verificationLeadSources,
  verificationInventory,
  verificationSpend,
  verificationStatementCheckpoint,
} from './verification-proof.ts';
import {
  borrowedRefusals,
  fallbackLane,
  laneReaches,
  refusedSpend,
  refusedSpends,
  type RefusedStep,
  withoutRefusals,
} from './verification-fallback.ts';
import { verificationPinFilesFor, type VerificationLeanPin } from './verification-pins.ts';
import {
  bothFoundDifferent,
  earlierDraft,
  earlierDraftFile,
  type Redraft,
  type SavedRedraft,
  savedRedraftSchema,
  stoppedAsDifferent,
} from './verification-redraft.ts';
import { publicationLineageAvailable } from './publish/evidence.ts';
import { publicationScanner, publicationTextCheck } from './publish/privacy.ts';
import {
  VerificationDraftExpired,
  VerificationLease,
  VerificationLeaseLost,
  VerificationLeaseUnconfirmed,
} from './verify-lease.ts';

const routeText = (model: { provider: string; mode: string }) =>
  providerName(model.provider) + ' (' + (model.mode === 'api_key' ? 'API key' : model.mode.replaceAll('_', ' ')) + ')';

export const verificationWarning =
  'Lean checks the formal proof. A model compares the statement with the solve’s claim about the original problem.';

export type VerificationFrozenCheckpoint = z.infer<typeof verificationStatementCheckpoint>;
export type OnFrozenVerificationStatement = (
  checkpoint: VerificationFrozenCheckpoint,
  context: Scope['context']
) => void;

type Selection = {
  selector: string | null;
  yes: boolean;
  formalizer?: 'openai' | 'anthropic';
  /** #192 W8b: the files of a supplied proof (`--proof`), resolved where the command was typed. */
  proof?: SuppliedProof;
  /** #192 W8b: that proof as read, before anything is started. */
  supplied?: SuppliedSources;
  /** go-v2.66: the hint a new check starts with (`--hint`, `--hint-file`), read and screened; public. */
  hint?: Hint;
  /**
   * #179: the one attempt named, taken without a terminal to ask in and without `--yes`. Nothing new starts; a saved
   * check of it says how to go on, as with `--yes`.
   */
  unattended?: boolean;
  /** #179: `--again`: a full new check of the one attempt named, though its latest check passed. */
  again?: boolean;
};
type Route = { provider: string; mode: string };
const retainedDeliveryGone =
  'The saved verification is no longer waiting to be published, and its results folder is on a Windows drive. Nothing was started.';
/** `again`: its latest check passed and `--again` redoes it, as a new check and never a re-review. */
type Candidate = ReturnType<typeof verificationCandidates>[number] & { again?: true };
type PublicResults = Pick<z.infer<typeof verifyTargetResultsResponseSchema>, 'results' | 'more'>;
type PublicResult = PublicResults['results'][number];
/** go-v2.66 (A2): a listed result offered for a check, or for delivering this verifier's saved finish of one. */
type OfferedResult = PublicResult & { savedDelivery?: true };
type VerificationOutcome = number | { code: number; unsettledProof: true } | { code: number; redraft: Redraft };
type Options = {
  automaticResult?: string;
  onAlreadyChecked?: () => void;
  onVerificationStored?: (status: string) => void;
  /** go-v2.28: the session can deliver a receipt labelled a spend minimum (the revision it is served under supports it). */
  spendMinimumLabels?: boolean;
  /** go-v2.77 (HB33): the session can record a step's call that ended at the output cap (`limitedBy`). */
  lowerEffortRetry?: boolean;
  /** #192 W8b (go-v2.61): the session can record a check of a supplied proof. */
  suppliedProofs?: boolean;
  /** go-v2.66: the session can start a check with a hint, and finish one. */
  proofHints?: boolean;
  /** go-v2.66: the session can record a blind check's stop cause (`stopped`). */
  blindStops?: boolean;
  /** go-v2.78: the session can record a re-review that its label confirms (`verificationRereviewApproves`). */
  rereviewLabels?: boolean;
  servedRevision?: string | null;
  /** go-v2.66 (A2): the session can list a problem's public results (`listVerificationTargets`). */
  targetResults?: boolean;
  /** go-v2.63: the session can start a check with only some of the account's providers. */
  providerSubsets?: boolean;
  ui: StageUi &
    Pick<LocalUi, 'choose' | 'confirm' | 'inputText' | 'line' | 'exact' | 'copyable' | 'path'> &
    Partial<Pick<LocalUi, 'card' | 'outro' | 'request' | 'interactive'>>;
  service: Pick<LaunchService, 'call' | 'getContent' | 'putVerificationChunk'>;
  /** The service's origin, which also serves a public run's files. */
  origin?: string;
  receipt: string;
  index: Pick<NoveltyIndex, 'file' | 'readForVerification' | 'refresh' | 'upsert'> &
    Partial<Pick<NoveltyIndex, 'addTargetAttempts'>> &
    Partial<Pick<NoveltyIndex, 'read'>>;
  localPaths: () => Promise<ReadonlyMap<string, string>>;
  resultsPathAllowed?: (location: string | null, attemptId: string) => Promise<boolean>;
  /** #112: deliver only the finished check from private state; the saved results folder is not written. */
  retainedOnly?: boolean;
  /** Whether a private journal directory, with everything below it, is on supported local storage. */
  privatePathAllowed?: (location: string) => Promise<boolean>;
  /** #106: where `sync --relocate` moved the attempt's results folder, if it did. */
  relocatedFolder?: (attemptId: string) => Promise<string | null>;
  executor: VerificationPhaseExecutor;
  root: string;
  toolchainRoot: string;
  signal: AbortSignal;
  commandName: string;
  /** #164: this command as typed again (`verify CH-40`), for the next step a stop ends with. */
  retryCommand?: string;
  /** #92 B5: rebuilds the attempt's results folder after a check, which then holds verify.md. */
  refreshResults?: (
    attemptId: string,
    signal: AbortSignal,
    report: 'novelty.md' | 'verify.md'
  ) => Promise<string | null>;
  defaultProvider: string | null;
  routes: readonly Route[];
  lookup?: LookupReader;
  privateTexts?: readonly string[];
  checkPublicEvidence?: (value: string) => void;
  attemptSelector?: () => Promise<string>;
  /** #179: this check is a redo `--again` started, so the command that continues it names the option too. */
  redo?: boolean;
  host?: Pick<NodeJS.Process, 'platform' | 'arch'>;
  toolchain?: typeof ensureVerificationToolchain;
  // Source runner callback for the separately authorized statement checkpoint gate.
  onStatementCheckpoint?: (approved: boolean) => Promise<void>;
  onFrozenStatement?: OnFrozenVerificationStatement;
  verificationStatementSpike?: true;
  sessionBudget?: VerificationSessionBudget;
  /** HW-C2 (go-v2.40): verifying another participant's public result, which has no local results folder or index. */
  foreign?: ForeignVerification;
  /**
   * The participant's own attempt has no results folder on this machine (made on another machine, or the folder is
   * gone): its check runs in a private workspace in this account's verification state and is recorded as the owner's
   * own. Nothing is written to a results folder, and the run index keeps the folder it named.
   */
  folderless?: true;
  /** go-v2.53 (#162): the owner's line for how long a part usually takes, or null when the service lists none. */
  stageEstimate?: StageEstimateLine;
  /**
   * go-v2.63: which of these providers have a harness installed here (only `--version` runs, no provider call), or null
   * when that cannot be told. A new check whose subscription routes include one without stops before it starts.
   */
  installedHarnesses?: (providers: readonly string[], signal: AbortSignal) => Promise<readonly string[] | null>;
  /** go-v2.63: the providers named with `--provider`, whenever any were (#192 W8c). */
  providersNamed?: readonly string[];
  /** #192 W8c: every route this machine is set up to use, whether or not this command uses it. */
  savedRoutes?: readonly Route[];
  /**
   * #179: the routes this command would use without `--provider` (one per provider, a subscription before an API key),
   * so a route set up but never chosen is told apart from one `--provider` left out. Defaults to `savedRoutes`.
   */
  availableRoutes?: readonly Route[];
};
type ForeignVerification = {
  runNumber: number;
  solver: string;
  /** The result's public research snapshot, which holds the solver's informal proof. */
  snapshotId: string | null;
  lease: VerificationLease;
  /**
   * The result refuses a new check (it is leased or already fully checked), so only this verifier's saved finish can be
   * delivered: nothing is set aside or started over.
   */
  deliveryOnly?: true;
};

/** `--again`, kept in a command to type again. */
const againOption = ({ again }: Pick<Selection, 'again'>) => (again ? ' --again' : '');

/** Whether a saved check stands on an earlier one's statement (a re-review, a reused approval): never a full new check. */
const inheritsEarlier = (start: z.infer<typeof verificationJournalStartSchema> | undefined) =>
  !!(start?.rereviewCandidate || start?.reuseCandidate);

/** The other options a command was typed with, to type again. `--yes` is the caller's: it starts and spends unasked. */
function typedOptions(selection: Selection, { providersNamed }: Pick<Options, 'providersNamed'>, yes = false) {
  return (
    (selection.proof
      ? suppliedArguments(selection.proof)
      : selection.formalizer
        ? ' --formalizer ' + selection.formalizer
        : '') +
    (providersNamed ?? []).map((provider) => ' --provider ' + provider).join('') +
    (yes ? ' --yes' : '') +
    (selection.hint ? ' with the same --hint/--hint-file options' : '')
  );
}

function candidateDetail({ attempt, lastCheck, judgeRereview, directionRereview, labelRereview, again }: Candidate) {
  const supported = attempt.solves.find(({ resultRevisionId }) => resultRevisionId === attempt.eligibleResultId)!;
  return (
    outcomeWords(supported.outcome, !!attempt.problem.refutation) +
    (lastCheck
      ? unconfirmedRereview(lastCheck)
        ? ' · Last re-review ' + (lastCheck.status === 'failed' ? 'did not confirm the statement' : 'did not finish')
        : ' · Last check ' + lastCheck.status
      : '') +
    (again
      ? ' · New check (--again)'
      : lastCheck?.status === 'passed' && needsNativeVerificationInventory(lastCheck.checker)
        ? ' · Recheck needed for publication'
        : lastCheck && needsFidelityRereview(lastCheck, attempt.published)
          ? ' · Fidelity review needed'
          : lastCheck && judgeRereview
            ? (disputedByUnavailable(lastCheck) === 'translation'
                ? ' · Back-translation unavailable'
                : ' · Judge unavailable') + ': re-review offered'
            : directionRereview
              ? (lastCheck && reviewDisagreed(lastCheck) ? ' · Reviewed' : ' · Judged') +
                ' without the claim’s direction: re-review offered'
              : labelRereview
                ? ' · Disputed under an earlier rule: re-review offered'
                : '')
  );
}

function candidateLabel({ attempt }: Candidate, maxLength = 120) {
  return [
    attempt.problem.target,
    sanitizeTerminalText(attempt.problem.title, { maxLength }),
    attempt.completedAt.slice(0, 10),
  ].join(' · ');
}

/**
 * The disproof-judge fix: `check` alone when its judge disagreed with the approving review, or its review alone disputed
 * it, before that phase was told the claim's direction (`needsDirectionRereview`), read from its published phase file;
 * otherwise none. It only decides an optional offer, so a file that cannot be read gives none.
 */
async function directionDisputes(
  check: NonNullable<NoveltyIndexEntry['verified']>[number] | undefined,
  { service, receipt, signal }: Pick<Options, 'service' | 'receipt' | 'signal'>
): Promise<ReadonlySet<string>> {
  if (!check) return noDirectionDisputes;
  const without = judgeDisagreed(check)
    ? await judgedWithoutDirection(service, receipt, check, signal)
    : reviewDisagreed(check) &&
      (await reviewedWithoutDirection(service, receipt, check, signal).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return false;
      }));
  return without ? new Set([check.id]) : noDirectionDisputes;
}

/** `directionDisputes` of each attempt's latest check of its eligible result. */
async function attemptsDirectionDisputes(entries: readonly NoveltyIndexEntry[], options: Options) {
  const found = await Promise.all(
    entries.map((entry) => {
      const check = entry.verified?.at(-1);
      return directionDisputes(check?.resultRevisionId === entry.eligibleResultId ? check : undefined, options);
    })
  );
  return new Set(found.flatMap((ids) => [...ids]));
}

/**
 * Whether a person is asked before a re-review starts, and so can be offered one that only they can decide on: of a pass
 * whose judge ran without the claim's direction (only they can tell a disproof from a proof), or of one never published
 * (a re-reviewed check cannot be). Never under `--yes` or with no terminal to ask in, nor for a hinted, supplied or
 * another participant's check, which is never a re-review. (Nor is a redo: `prepareStatement`.)
 */
function rereviewAsked(selection: Selection, options: Options) {
  return (
    !selection.yes &&
    !selection.unattended &&
    options.ui.interactive?.() !== false &&
    !selection.hint &&
    !selection.supplied &&
    !options.foreign &&
    !options.verificationStatementSpike
  );
}

async function candidatesForVerification(
  entries: Awaited<ReturnType<NoveltyIndex['readForVerification']>>,
  selector: string | null,
  options: Options,
  asks: boolean,
  /** `--again`: the named attempt's latest check is redone though it passed. */
  again = false
): Promise<Candidate[]> {
  const disputes = async (from: readonly NoveltyIndexEntry[]) =>
    asks ? await attemptsDirectionDisputes(from, options) : noDirectionDisputes;
  if (!selector) return verificationCandidates(entries, undefined, await disputes(entries), asks);
  const byId = entries.filter((entry) => entry.attemptId === selector);
  const selected = byId.length ? byId : attemptsForTarget(entries, selector).entries;
  // A redo is a new check, never a re-review: it inherits no proof, so it may also follow a pass that inherited its own.
  if (again)
    return selected.flatMap((entry) => {
      const last = entry.verified?.findLast((check) => check.resultRevisionId === entry.eligibleResultId);
      return last?.status === 'passed'
        ? verificationCandidates([entry], last.id).map((candidate) => ({ ...candidate, again: true as const }))
        : verificationCandidates([entry]);
    });
  const withoutDirection = await disputes(selected);
  const checks = selected.flatMap((entry) => {
    const check = entry.verified?.at(-1);
    return check?.status === 'passed' ? [check] : [];
  });
  let approvalIds: ReturnType<typeof localVerificationApprovalIds> | undefined;
  return (
    await Promise.all(
      selected.map(async (entry) => {
        const current = verificationCandidates([entry], undefined, withoutDirection, asks);
        const check = entry.verified?.at(-1);
        if (
          current.length ||
          check?.status !== 'passed' ||
          !check.manifest ||
          check.resultRevisionId !== entry.eligibleResultId ||
          // VF: a re-reviewed pass keeps its inherited proof; it has no local approval and is never offered a paid recheck.
          check.inheritedProof ||
          // #192 W8b: nor is a supplied proof's pass, from any machine: a model would write a new proof in its place. The
          // line that names it as checked says how to check its own files again.
          check.statement?.origin.kind === 'supplied'
        )
          return current;
        // An explicit recheck can replace a pass whose old manifest or local files lack publication evidence.
        const manifest = await readArtifactJson(
          options.service,
          options.receipt,
          check.manifest,
          verifyManifestSchema,
          options.signal
        );
        if (
          !manifest.files.some(({ relativePath }) => relativePath === 'evidence/provenance.json') ||
          (await checkedEvidenceUnusable(entry, check.id, check.manifest, manifest.files, options.root)) ||
          !(await (approvalIds ??= localVerificationApprovalIds(options.root, checks, options.signal))).has(check.id) ||
          // #142: missing scope, renewal, ancestor or prior approval receipts leave no
          // publishable lineage. Offer the same explicit recheck; nothing is deleted.
          !(await publicationLineageAvailable(options.root, check, manifest, options))
        )
          return verificationCandidates([entry], check.id, withoutDirection, asks);
        return current;
      })
    )
  ).flat();
}

type AgainOptions = Pick<Options, 'commandName' | 'service' | 'origin' | 'receipt' | 'signal' | 'providersNamed'>;

/**
 * How to check a supplied proof again, as one block to paste: its two files, by the links its public run serves them at,
 * and the command that names them. `--again` alone would have a model write a new proof. Null when the run or the files
 * cannot be read: it is only advice, so nothing else waits on it. An abort is thrown.
 */
async function suppliedAgain(
  { statement, manifest, resultRevisionId }: NonNullable<NoveltyIndexEntry['verified']>[number],
  { service, origin, receipt, signal, commandName, providersNamed }: AgainOptions,
  /** The attempt as `--proof` takes it: a CH number or an attempt ID, never a run number. */
  name: string
) {
  if (statement?.origin.kind !== 'supplied' || !manifest || !origin) return null;
  try {
    const { target } = await service.call('findVerificationTarget', {}, undefined, receipt, signal, {
      result: resultRevisionId,
    });
    if (!target.own || target.resultRevisionId !== resultRevisionId) return null;
    const { files } = await readArtifactJson(service, receipt, manifest, verifyManifestSchema, signal);
    const names = [statement.relativePath, 'Verification.lean'];
    const ids = names.map((name) => files.find(({ relativePath }) => relativePath === name)?.artifact.id);
    if (ids.some((id) => id === undefined)) return null;
    const api = new URL('/api/research/v1/runs/' + target.runNumber + '/files/', origin).href;
    // The citations are in the published statement, not in a file of their own.
    const cited = statement.scope?.hypotheses.length ? 'citations.json' : null;
    return [
      ...names.map((file, i) => 'curl -fsSo ' + shellWord(file) + ' ' + api + ids[i] + ' &&'),
      ...(cited ? ["printf '%s\\n' " + shellWord(citationsFile(statement.scope!)) + ' > ' + cited + ' &&'] : []),
      commandName +
        ' verify ' +
        name +
        ' --again' +
        names.map((file) => ' --proof ' + shellWord(file)).join('') +
        ' --declaration ' +
        shellWord(statement.origin.declaration) +
        (cited ? ' --citations ' + cited : '') +
        // Of what was typed, only the providers go with a supplied proof: it has no formalizer.
        (providersNamed ?? []).map((provider) => ' --provider ' + provider).join(''),
    ].join('\n');
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

/**
 * A named result whose current check passed is not offered again: say so, with its label and the next command, instead
 * of "Nothing to verify" (CH-55532). Null when the selector names no single such result. The attempt is named as the
 * delivery card names it, and publish is suggested only where the card would suggest it. `again`: how to check a supplied
 * proof again, shown apart so that it can be copied.
 */
async function alreadyChecked(
  selection: Selection,
  entries: readonly NoveltyIndexEntry[],
  named: ReadonlySet<string> | undefined,
  options: AgainOptions & Pick<Options, 'root'>
) {
  const { selector } = selection;
  if (!selector) return null;
  const passed = entries.flatMap((entry) => {
    const check = entry.verified?.at(-1);
    return (entry.attemptId === selector || named?.has(entry.attemptId)) &&
      check?.status === 'passed' &&
      check.resultRevisionId === entry.eligibleResultId
      ? [{ entry, check }]
      : [];
  });
  if (passed.length !== 1) return null;
  const { entry, check } = passed[0]!;
  const scope = check.statement?.scope;
  const label = check.fidelity
    ? fidelityTitle(check.fidelity.label, disputedByUnavailable(check), check.statement).replace(
        /^Lean-checked · /u,
        ''
      )
    : scope
      ? scopedPassLabel(scope).replace(/^Lean-checked /u, '')
      : provesMoreThanAsked(check)
        ? 'proves more than asked'
        : null;
  const next = verifiedNextStep(entry);
  const name = verificationHintSelector(entry, entries);
  const subject = name === entry.problem.target ? name : entry.problem.target + ' (' + name + ')';
  const redo = options.commandName + ' verify ' + name + ' --again';
  // What was typed is kept (a supplied proof above all, or a model would draft one), except --yes: a redo nobody asked
  // for yet is started by a person who sees what it costs.
  const typed = typedOptions(selection, options);
  // A redo that has not finished is continued only by the same option: say it is waiting (never a saved re-review, nor
  // a retry that reuses an earlier approval, which a redo does not continue).
  const saved = (await pendingVerification(options.root)).get(entry.attemptId)?.start;
  const waiting = saved?.resultRevisionId === entry.eligibleResultId && !inheritsEarlier(saved);
  const again = waiting || selection.proof ? null : await suppliedAgain(check, options, name);
  const line =
    subject +
    ' is already Lean-checked (' +
    ['passed' + (check.checkedAt ? ' ' + check.checkedAt.slice(0, 10) : ''), ...(label ? [label] : [])].join(', ') +
    ').' +
    (next === 'novelty'
      ? ' Run ' + options.commandName + ' novelty ' + name + ' to search for earlier work on it.'
      : '') +
    (waiting
      ? ' A new check of it was started and has not finished. To continue it, run ' +
        redo +
        (typed ? '. To set it aside for one with the options given, run ' + redo + typed : '')
      : again
        ? ' Its proof was supplied, not written by a model. To check the same proof again, make a new empty folder and run this in it. It downloads the two files, builds Lean on this computer and has the statement reviewed afresh; no model writes a new proof.'
        : ' To run a full new check anyway, run ' + redo + typed);
  return { line, again };
}

/** #179: `--again` on a CH number two or more own attempts are on: the command for each one whose check passed. */
function againAmbiguousLines(
  selection: Selection,
  attempts: readonly NoveltyIndexEntry[],
  options: Pick<Options, 'commandName' | 'providersNamed'>
) {
  const { selector } = selection;
  const { commandName } = options;
  const rest = ' --again' + typedOptions(selection, options, selection.yes);
  const passed = attempts.flatMap((entry) => {
    const check = entry.verified?.findLast(({ resultRevisionId }) => resultRevisionId === entry.eligibleResultId);
    return check?.status === 'passed' ? [{ entry, check }] : [];
  });
  return [
    selector +
      ' names ' +
      attempts.length +
      ' of your attempts, and --again redoes one. Nothing was started. ' +
      (passed.length
        ? 'Name it by its attempt ID:'
        : 'None of them has a passed Lean check, so leave --again out: run ' +
          commandName +
          ' verify ' +
          selector +
          typedOptions(selection, options, selection.yes)),
    ...passed.map(
      ({ entry, check }) =>
        '  ' +
        commandName +
        ' verify ' +
        entry.attemptId +
        rest +
        (check.checkedAt ? ' · passed ' + check.checkedAt.slice(0, 10) : '')
    ),
  ];
}

/**
 * #179 W8g: why the attempts a selector names offer nothing to verify. A result is checked only where review supported
 * it against the problem as stated (or one that implies it); an attempt with such a result is already Lean-checked.
 */
function nothingToVerifyLine(
  selection: Selection,
  entries: readonly NoveltyIndexEntry[],
  named: ReadonlySet<string> | undefined,
  options: Pick<Options, 'commandName' | 'providersNamed'>
) {
  const { selector } = selection;
  const mine = selector ? entries.filter((entry) => entry.attemptId === selector || named?.has(entry.attemptId)) : [];
  if (!mine.length) return 'Nothing to verify';
  const subject = named?.size ? selector! : 'This attempt';
  return verificationCandidates(mine.map((entry) => ({ ...entry, verified: [] }))).length
    ? 'Nothing to verify. Every supported solve of ' +
        (named?.size ? 'yours on ' + selector : 'this attempt') +
        ' is already Lean-checked. To run a full new check of one anyway, run ' +
        options.commandName +
        ' verify <attempt ID> --again' +
        typedOptions(selection, options)
    : 'Nothing to verify. ' +
        subject +
        ' has no result that review supported against the problem as stated, so there is no proof to check.';
}

async function chooseCandidate(
  selection: Selection,
  candidates: Candidate[],
  options: Options,
  /** #156: the attempts the selector names, resolved once against the whole index. */
  named?: ReadonlySet<string>,
  entries: readonly NoveltyIndexEntry[] = [],
  /** go-v2.66 (A2): other participants' public results on the `CH-N` named that can be checked (or delivered) now. */
  offered: readonly OfferedResult[] = []
) {
  const { ui, signal, commandName } = options;
  const { selector, yes } = selection;
  // #192 W8b: the supplied files are named again, or the same words would start a check a model drafts.
  const kept = selection.proof ? suppliedArguments(selection.proof) : '';
  const matches = candidates.filter(
    ({ attempt }) => !selector || selector === attempt.attemptId || !!named?.has(attempt.attemptId)
  );
  if (matches.length === 0 && !offered.length) {
    const checked = await alreadyChecked(selection, entries, named, options);
    await ui.line(checked?.line ?? nothingToVerifyLine(selection, entries, named, options));
    if (checked?.again) await ui.copyable(checked.again);
    return { code: EXIT.ok };
  }
  // With --yes the account's one attempt named is checked, as before; another participant's is named by its run.
  if (yes && selector && matches.length === 1) return { chosen: matches[0]! };
  if (yes && !matches.length) {
    await ui.line('Select a result by its run number: ' + runCommandLine(selection, options, '<run number>'));
    return { code: EXIT.usage };
  }
  if (yes) {
    await ui.line('Select one exact attempt with ' + commandName + ' verify <attempt ID>' + kept + ' --yes');
    for (const candidate of matches)
      await ui.line(
        candidateLabel(candidate) + ' · ' + candidateDetail(candidate) + ' · ' + candidate.attempt.attemptId
      );
    return { code: EXIT.usage };
  }
  const labels = matches.map((candidate) => candidateLabel(candidate, 32));
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const choices = [
    ...matches.map((candidate, index) => ({
      label: labels[index]! + (counts.get(labels[index]!)! > 1 ? ' · ' + candidate.attempt.attemptId : ''),
      value: candidate.attempt.attemptId,
      hint: candidateDetail(candidate),
    })),
    // An attempt ID never starts with "run:".
    ...offered.map((row) => ({
      label: 'Run ' + row.runNumber + ' · solved by ' + sanitizeTerminalText(row.solver.label, { maxLength: 32 }),
      value: 'run:' + row.runNumber,
      hint: publicResultDetail(row) + (row.savedDelivery ? ' · your finished check waits to be published' : ''),
    })),
  ];
  const id = await ui.choose(
    offered.length ? 'Verify which result?' : 'Verify which attempt?',
    choices,
    choices[0]!.value,
    signal
  );
  const run = offered.find((row) => id === 'run:' + row.runNumber);
  if (run) return { run };
  if (id !== null) return { chosen: matches.find(({ attempt }) => attempt.attemptId === id)! };
  // #179: with no terminal to ask in, the one attempt named needs no choosing; what its saved check needs is said.
  if (selector && matches.length === 1) return { chosen: matches[0]!, unattended: true };
  await ui.line(
    matches.length
      ? 'Use an interactive terminal or ' + commandName + ' verify <target or attempt ID>' + kept + ' --yes'
      : 'Use an interactive terminal, or select a result by its run number: ' +
          runCommandLine(selection, options, '<run number>')
  );
  return { code: EXIT.usage };
}

/** go-v2.66 (A2): another participant's result named by its run, with the options this command was given. */
function runCommandLine(selection: Selection, options: Options, run: string, yes = true) {
  return (
    options.commandName +
    ' verify ' +
    run +
    (selection.formalizer ? ' --formalizer ' + selection.formalizer : '') +
    (options.providersNamed ?? []).map((provider) => ' --provider ' + provider).join('') +
    (yes ? ' --yes' : '') +
    (selection.hint ? ' with the same --hint/--hint-file options' : '')
  );
}

/**
 * go-v2.66 (A2): a `CH-N` selector's public results, newest run first, as `findVerificationTarget` describes each. Null
 * where the session cannot list them, the problem is not public, or the read failed (said in one line): the account's
 * own attempts are then all there is, as before the listing.
 */
async function publicResults(selector: string, options: Options): Promise<PublicResults | null> {
  if (!options.targetResults || !verifyTargetsParamsSchema.safeParse({ targetRef: selector }).success) return null;
  const targetNo = Number(selector.slice(3));
  try {
    const { results, more, ...listed } = await options.service.call(
      'listVerificationTargets',
      { targetRef: selector },
      undefined,
      options.receipt,
      options.signal
    );
    if (
      listed.targetNo !== targetNo ||
      results.some((row) => row.targetNo !== targetNo) ||
      new Set(results.map(({ runNumber }) => runNumber)).size !== results.length
    )
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'listVerificationTargets');
    return { results, more };
  } catch (error) {
    // The listing is optional: a failed read (the network included, though not a cancellation) leaves the account's
    // own attempts, as for novelty.
    if (!(error instanceof LaunchServiceError || error instanceof TransportError) || options.signal.aborted)
      throw error;
    if (!(error instanceof LaunchServiceError) || error.code !== 'NOT_FOUND')
      await options.ui.line("Couldn't read the public results on " + selector + '.');
    return null;
  }
}

/** go-v2.66 (A2): a public result's outcome, the best Lean check on record for it, and why it cannot be checked now. */
function publicResultDetail(row: PublicResult) {
  return [
    outcomeWords(row.outcome, null),
    row.lean ? 'Lean on record: ' + row.lean : 'no passed Lean check',
    ...(row.lease?.holder === 'other'
      ? ['being verified by someone else until ' + row.lease.expiresAt.slice(11, 16) + ' UTC']
      : []),
  ].join(' · ');
}

/** go-v2.66 (A2): the listing `verify CH-N` shows before anything is chosen. */
function publicResultLines(selection: Selection, listed: PublicResults, options: Options) {
  return listedResultLines(
    selection.selector!,
    listed,
    publicResultDetail,
    runCommandLine(selection, options, '<run number>', false),
    listed.results.some((row) => !row.own && row.refusal === 'not_allowed')
      ? othersResultsSignInLine('verify', options.commandName)
      : null
  );
}

/** #179: the command to type again in an interactive terminal, or with `--yes`. */
function unattendedLine(selection: Selection, options: Options, chosen: Candidate) {
  return (
    'Use an interactive terminal or ' +
    options.commandName +
    ' verify ' +
    (selection.selector ?? chosen.attempt.attemptId) +
    againOption(selection) +
    typedOptions(selection, options, true)
  );
}

/** #192 W8b: the supplied proof a saved check started with; a check started as one never continues without it. */
async function savedSupplied(directory: string) {
  const supplied = await savedSuppliedProof(directory);
  if (!supplied && (await readVerificationJson(directory, 'start.json', verificationJournalStartSchema))?.supplied)
    throw new VerificationDraftError('The saved supplied proof is missing.');
  return supplied;
}

/** #192 W8b (go-v2.61): a check of a supplied proof is recorded only for a session signed in since then. */
const suppliedSession = (command: string) =>
  `This sign-in was made by an earlier version of ${command}, which cannot record a check of a supplied proof. Run ${command} login, then ${command} verify again. Nothing was started.`;

const hintSession = (command: string) =>
  `This sign-in was made by an earlier version of ${command}, which cannot record a check with a hint. Run ${command} login, then ${command} verify again. Nothing was started.`;

/** go-v2.78: an older session's re-review is approved only by the earlier rule, so its review could be paid for in vain. */
const rereviewSession = (command: string) =>
  `This sign-in was made by an earlier version of ${command}, which cannot record a re-review by its label. Run ${command} login, then ${command} verify again. Nothing was started or sent.`;

/** go-v2.66: whether a saved check started with the hint given now (none matches none). */
const sameHint = (saved: Hint | undefined, given: Hint | undefined) =>
  (saved?.text ?? '') === (given?.text ?? '') &&
  (saved?.file?.name ?? null) === (given?.file?.name ?? null) &&
  (saved?.file?.content ?? null) === (given?.file?.content ?? null);

const includesRoute = (routes: readonly Route[], route: Route) =>
  routes.some(({ provider, mode }) => provider === route.provider && mode === route.mode);

const providersText = (routes: readonly Route[]) =>
  [...new Set(routes.map(({ provider }) => provider))].map(providerName).join(' and ');

/**
 * #192 W8c: why a saved check cannot continue with the routes this command uses, and what continuing it takes. A
 * provider this machine is set up to use is never sent to setup: `--provider` left it out, or it cannot be used here.
 */
function savedRoutesStop(saved: readonly Route[], missing: readonly Route[], options: Options, selector?: string) {
  const command = options.commandName;
  const verify = command + ' verify ' + (selector ? selector + ' ' : '');
  const named = options.providersNamed;
  // #179: each missing route by its own cause: left out by `--provider`; set up, but another route of its provider is
  // the one this command uses; set up but not usable here; or not set up.
  const configured = options.savedRoutes ?? [];
  const available = options.availableRoutes ?? configured;
  const leftOut = missing.filter(
    (route) => includesRoute(available, route) && named && !named.includes(route.provider)
  );
  const rest = missing.filter((route) => !leftOut.includes(route) && includesRoute(configured, route));
  const instead = (route: Route) =>
    available.find(({ provider, mode }) => provider === route.provider && mode !== route.mode);
  const shadowed = rest.filter((route) => instead(route));
  const unusable = rest.filter((route) => !instead(route));
  const absent = missing.filter((route) => !leftOut.includes(route) && !rest.includes(route));
  const are = (routes: readonly Route[]) => routes.map(routeText).join(' and ') + (routes.length > 1 ? ' are' : ' is');
  const causes = [
    ...(leftOut.length && named ? ['you named only ' + named.map(providerName).join(' and ')] : []),
    ...shadowed.map(
      (route) => routeText(route) + ' is set up, but verify uses ' + routeText(instead(route)!) + ' here'
    ),
    ...(unusable.length
      ? [are(unusable) + ' set up, but this machine cannot use ' + (unusable.length > 1 ? 'them' : 'it') + ' yet']
      : []),
    ...(absent.length ? [are(absent) + ' not set up on this machine'] : []),
  ];
  const kinds = [absent, unusable].filter((routes) => routes.length).length + (shadowed.length ? 1 : 0);
  const them = (routes: readonly Route[]) =>
    kinds > 1 ? routes.map(routeText).join(' and ') : routes.length > 1 ? 'them' : 'it';
  const fixes = [
    ...(absent.length ? ['enable ' + them(absent)] : []),
    ...(unusable.length ? ['finish ' + them(unusable)] : []),
    ...(shadowed.length ? ['turn off ' + shadowed.map((route) => routeText(instead(route)!)).join(' and ')] : []),
  ].join(' and ');
  const unnamed = !!named && missing.some(({ provider }) => !named.includes(provider));
  return {
    why: 'This saved check uses ' + providersText(saved) + '; ' + causes.join('; ') + '.',
    resume: fixes
      ? fixes[0]!.toUpperCase() +
        fixes.slice(1) +
        ' in ' +
        command +
        ' setup, then run ' +
        verify +
        'again' +
        (unnamed ? ' without --provider' : '') +
        ' to continue it'
      : 'Run ' + verify + 'again without --provider to continue it',
  };
}

class SavedVerificationRouteUnavailable extends Error {
  constructor(route: Route, saved: readonly Route[], options: Options) {
    const { why, resume } = savedRoutesStop(saved, [route], options);
    super(why + ' ' + resume + '.');
  }
}

/**
 * #192 W8c: the routes continuing a saved check runs on: none once it is ready to send or a supplied proof's review is
 * approved, the formalizer's once the review is approved, and otherwise the lanes still to run (while its lanes are not
 * saved: every saved route of a drafted check, which uses them all; for a supplied one, which reviews on one of them,
 * none while one is used here).
 */
async function savedRoutesNeeded(
  directory: string,
  start: z.infer<typeof verificationJournalStartSchema>,
  ready: boolean,
  routes: readonly Route[]
): Promise<readonly Route[]> {
  if (ready) return [];
  const approved = await readVerificationJson(directory, 'approval.json', verificationApproval).catch(() => null);
  if (approved && start.supplied) return [];
  const scope = await readVerificationJson(directory, 'scope.json', scopeSchema).catch(() => null);
  // A supplied check runs only its review, on one of these routes; which is known once its lanes are saved. #179: with
  // none of them used here, it is known to be missing whichever it is.
  if (!scope) return start.supplied && start.routes.some((route) => includesRoute(routes, route)) ? [] : start.routes;
  const { proof, review } = scope.draft.lanes;
  return approved
    ? [proof.profile.model]
    : start.supplied
      ? [review.profile.model]
      : [proof.profile.model, review.profile.model];
}

function checkLanes(
  lanes: VerificationLanes,
  options: Options,
  retained?: readonly Route[],
  reviewComplete = false,
  /** #192 W8b: a supplied proof runs only its review lane, so only that route need be usable here. */
  supplied = false
) {
  const formalizer = lanes.proof.profile.model;
  const review = lanes.review.profile.model;
  const includes = (routes: readonly Route[], model: Route) =>
    routes.some(({ provider, mode }) => provider === model.provider && mode === model.mode);
  if (
    retained
      ? !includes(retained, formalizer) || !includes(retained, review)
      : formalizer.provider !== options.defaultProvider ||
        (review.provider === formalizer.provider &&
          options.routes.some(({ provider }) => provider !== formalizer.provider))
  )
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'startVerificationCheck');
  for (const route of reviewComplete ? [formalizer] : supplied ? [review] : [formalizer, review]) {
    if (includes(options.routes, route)) continue;
    if (retained) throw new SavedVerificationRouteUnavailable(route, retained, options);
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'startVerificationCheck');
  }
}

function verificationBudget(value: string): number | null {
  const amount = value.trim();
  if (!amount) return verifyDefaultCapMicrousd;
  if (!/^[0-9]+(?:\.[0-9]{1,2})?$/u.test(amount)) return null;
  const [dollars, cents = ''] = amount.split('.');
  const microusd = Number(dollars) * 1_000_000 + Number(cents.padEnd(2, '0')) * 10_000;
  return Number.isSafeInteger(microusd) && microusd > 0 ? microusd : null;
}

async function consent(
  _output: ReturnType<typeof verifyEstimateOutputSchema.parse> | null,
  yes: boolean,
  options: Options,
  settled: number,
  basis: string
) {
  const { ui, signal } = options;
  const defaultAmount = Math.min(
    verifyDefaultCapMicrousd,
    options.sessionBudget?.remainingMicrousd ?? verifyDefaultCapMicrousd
  );
  const minimum = settled + Math.max(routeReserveMicrousd, settled);
  // #92 B5: the estimate (#179 W8l: a time) was said just above, on the card or as a line.
  // #179 W8l: on a subscription the cap is the run's own bound and is not shown: starting admits the next phase, and
  // later stopping points ask plainly. A session's own budget (the live gate's) still bounds it.
  if (!basisPays(basis)) {
    if (yes) return defaultAmount;
    const start = await ui.choose(
      'Start Lean verification?',
      [
        { value: 'start', label: 'Start' },
        { value: 'skip', label: 'Decline this verification' },
      ],
      'start',
      signal
    );
    if (start !== 'start') return null;
    return options.sessionBudget ? defaultAmount : Math.max(defaultAmount, Math.ceil(minimum / 10_000) * 10_000);
  }
  // An API key's spend is real money: the run says once where it stops.
  if (yes) {
    await ui.line(stopsAtLine(defaultAmount, basis));
    return defaultAmount;
  }
  let typed = false;
  for (;;) {
    // #92 B5: one question starts, re-caps or declines the run; Enter starts at the default stop. Declining records
    // the decision, so the next run does not offer this one as unfinished work.
    if (!typed) {
      await ui.line(stopsAtLine(defaultAmount, basis));
      const start = await ui.choose(
        'Start Lean verification?',
        [
          { value: 'start', label: 'Start' },
          { value: 'custom', label: 'Stop at a different amount' },
          { value: 'skip', label: 'Decline this verification' },
        ],
        'start',
        signal
      );
      if (start === null || start === 'skip') return null;
      typed = start === 'custom';
    }
    const amount = !typed
      ? ''
      : await ui.inputText(
          'Stop at how many dollars of your API key? (Enter keeps ' + usdText(defaultAmount) + ')',
          '',
          (value) => {
            const cap = verificationBudget(value);
            if (cap === null) return 'Enter a positive dollar amount, such as 150 or 150.50.';
            return undefined;
          },
          signal
        );
    const cap = amount === null ? null : verificationBudget(amount);
    if (cap === null) return null;
    if (cap < minimum) {
      const choice = await ui.choose(
        'The next phase needs a stop of at least ' + usdText(Math.ceil(minimum / 10_000) * 10_000) + '.',
        [
          { value: 'pause', label: 'Keep ' + usdText(cap) + ' and pause' },
          { value: 'edit', label: 'Stop at a different amount' },
          { value: 'decline', label: 'Decline this verification' },
        ],
        'pause',
        signal
      );
      if (choice === 'edit') {
        typed = true;
        continue;
      }
      return choice === 'pause' ? cap : null;
    }
    return cap;
  }
}

/**
 * #179 W8l: a pause where no question goes on from it. A subscription's stopping point is said plainly; an API key's
 * names the stop it paused at.
 */
const pausedLine = (cap: number, basis: string) =>
  basisPays(basis)
    ? 'Verification paused at its ' + usdText(cap) + ' stop on your API key.'
    : 'Verification paused before the next phase.';

/** The room left under the cap for the next phase, or null; `quiet` leaves a pause for the question that follows. */
async function remainingVerificationSpend(
  spent: readonly (number | null)[],
  cap: number,
  ui: Options['ui'],
  basis: string,
  quiet = false
) {
  if (spent.some((value) => value === null)) {
    await ui.line('Verification stopped because provider spend is unavailable.');
    return null;
  }
  const total = spent.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  // Native harnesses control their own turns. As in route checks, reserve
  // the largest amount observed so far, with a floor for the first dispatch.
  const reserve = Math.max(routeReserveMicrousd, ...spent.map((value) => value ?? 0));
  if (total < cap && reserve <= cap - total) return cap - total;
  if (!quiet) await ui.line(pausedLine(cap, basis));
  return null;
}

/** #179 W8l: what going on from a phase's stopping point does, as its question says it. */
const phaseSteps = {
  statement: 'draft the Lean statement',
  review: 'start the statement review',
  backtranslate: 'start the back-translation',
  backjudge: 'start the back-translation judge',
} as const;

async function phaseRoom(
  directory: string,
  phase: 'statement' | 'review' | 'backtranslate' | 'backjudge',
  spent: readonly (number | null)[],
  cap: number,
  /** What the participant agreed to at the start; `cap` may have been raised since to admit a step. */
  agreed: number,
  selection: Selection,
  options: Options,
  resumed: boolean,
  basis: string,
  /** What going on does when the next step depends on an existing declaration. */
  step: string = phaseSteps[phase]
) {
  const name = 'cap-before-' + phase + '.json';
  const saved = await readVerificationJson(directory, name, consentSchema);
  cap = saved?.capMicrousd ?? cap;
  const total = spent.reduce<number>((sum, amount) => sum + (amount ?? 0), 0);
  const required = total + Math.max(routeReserveMicrousd, ...spent.map((amount) => amount ?? 0));
  const known = !spent.includes(null) && Number.isSafeInteger(required);
  // A live check's session budget is never passed unasked.
  const unasked = known && !options.sessionBudget && goesOnUnasked(basis, total, agreed);
  // #179 W8l: where the next run asks to go on, its question is the stopping point's only words.
  const asking = known && resumed && !selection.yes;
  const remaining = await remainingVerificationSpend(spent, cap, options.ui, basis, unasked || asking);
  if (spent.includes(null)) await options.ui.path(directory, 'Saved verification:');
  if (remaining !== null || !(unasked || asking)) return { cap, remaining };
  if (
    !unasked &&
    !(await options.ui.confirm(
      basisPays(basis) ? raiseStopQuestion(cap, required, step) : stoppingPointQuestion(step),
      options.signal,
      !basisPays(basis)
    ))
  ) {
    await options.ui.line(pausedLine(cap, basis));
    return { cap, remaining: null };
  }
  // An earlier run's raise stands as saved; what this run admits unasked follows from the spend again.
  if (!(unasked && saved)) await retainVerificationJson(directory, name, { capMicrousd: required });
  return { cap: required, remaining: required - total };
}

/** What a step that starts now, unasked, has left of the amount agreed to; none where a person's yes or a budget admits it. */
function unaskedLeft(options: Options, basis: string, agreed: number, spent: readonly (number | null)[]) {
  const total = spent.reduce<number>((sum, amount) => sum + (amount ?? 0), 0);
  return !options.sessionBudget && goesOnUnasked(basis, total, agreed) ? { unaskedMicrousd: agreed - total } : {};
}

type ReviewedStatement = NonNullable<VerificationCheck['statement']>;
type RecordedReview = NonNullable<VerificationCheck['review']>;

/**
 * go-v2.43 (VF2): the blind back-translation of an approved review's type, then its judge, on the review lane's route.
 * The judge runs only on a usable translation with known spend and room for its reserve. Spend is null when either
 * call's is unknown. Each call gets the review's single retry after a measured operational failure (`earlier`).
 * `paused` says why the paid work so far is kept for a later run rather than settled: a call interrupted before it was
 * sent, or a judge the cap cannot admit.
 */
async function backTranslate(
  ui: Options['ui'],
  statement: ReviewedStatement,
  context: z.infer<typeof verificationContextSchema>,
  reviewLane: VerificationLane,
  /** The project definitions the frozen type uses, resolved before the review was paid for. */
  resolved: ReturnType<typeof backTranslationDefinitions>,
  phase: Omit<Parameters<typeof runVerificationPhase>[3], 'remainingMicrousd' | 'beforeDispatch'>,
  remainingMicrousd: number,
  /** Before each dispatch: what this back-translation has spent so far, and the reserve the call must be admitted with. */
  admit: (directory: string, spent: number, reserve: number) => Promise<void>,
  /** The largest phase cost observed so far in the check, which the judge's reserve also covers. */
  reserveFloor = 0,
  /**
   * When the room left cannot hold the judge's reserve: the room under a cap this run may raise, given the
   * translation's spend (both calls when it was retried); null when it is not raised. Without it the judge is refused.
   */
  judgeRoom?: (translationSpend: readonly number[]) => Promise<number | null>,
  /** go-v2.66: the session can record why the blind check gave nothing (`stopped`). */
  recordStop = false,
  /** #193: the review lane with its fallback model, on which either call goes on when the lane's own declines it. */
  reviewFallback?: VerificationLane
) {
  const lanes = backTranslationLanes(reviewLane);
  const fallback = reviewFallback && backTranslationLanes(reviewFallback);
  const provider = providerName(reviewLane.profile.model.provider);
  const options = { ...phase, targetVersionId: context.attempt.problem.targetVersionId };
  const { definitions, complete } = resolved;
  // A translation of a type whose definitions cannot all be sent could agree by accident; nothing is dispatched.
  if (!complete)
    return {
      backTranslation: undefined,
      spendMicrousd: 0,
      stopped: backTranslationFailure(resolved),
      earlier: [],
      refused: [],
      paused: null,
      cause: null,
    };
  const translated = await runStage(
    ui,
    'Translating the Lean type back to mathematics without the problem…',
    () =>
      runVerificationPhase(
        {
          phase: 'backtranslate',
          elaboratedType: statement.elaboratedType,
          typeSha256: statement.typeSha256,
          definitions,
        },
        lanes.translate,
        {},
        {
          ...options,
          fallback: fallback?.translate,
          remainingMicrousd,
          reserveFloorMicrousd: reserveFloor,
          // A retry is admitted with the failed call's cost as its reserve.
          beforeDispatch: (directory, previousSpend) =>
            admit(directory, previousSpend ?? 0, Math.max(previousSpend ?? 0, reserveFloor)),
        }
      ),
    (value) =>
      restoredPhase(value)
        ? { hidden: true }
        : value.interrupted || value.unsent
          ? { text: 'The back-translation was interrupted', end: 'cancel' }
          : parsedTranslation(value.output) !== null
            ? 'Back-translated from the Lean type alone · ' + provider
            : value.failure === 'refusal'
              ? { text: 'Back-translation unavailable (provider refusal) · ' + provider, end: 'error' }
              : { text: 'The back-translation was not usable', end: 'error' }
  );
  phase.signal.throwIfAborted();
  const earlier = translated.earlier ? [translated.earlier] : [];
  const translation = parsedTranslation(translated.output);
  const paid = translated.receipt.spendMicrousd;
  // A translation that was retried paid for both calls; both leave the judge's room and set its reserve.
  const failedFirst = translated.earlier?.receipt.spendMicrousd ?? 0;
  // #193: so did one its first model declined.
  const refused = [...translated.refused];
  const declined = refusedSpend(refused);
  let judged: Awaited<ReturnType<typeof runVerificationPhase>> | null = null;
  let stopped: string | null = null;
  // As an interrupted review: only a call that was never sent (and cost nothing) is repeated by a later run; one with
  // measured spend is settled with the rest.
  const resumable = (value: typeof translated) =>
    value.interrupted && value.unsent && value.receipt.spendMicrousd === 0;
  let paused: string | null = resumable(translated) ? 'The back-translation was interrupted.' : null;
  // go-v2.57: a call rejected before it ran leaves no phase evidence, and the service finishes a labelled check only
  // with evidence for each back-translation receipt; so the check stops before a paid proof it could not deliver.
  if (paused === null && translated.unsent) stopped = 'The back-translation was not sent.';
  if (
    paused === null &&
    stopped === null &&
    translation !== null &&
    paid !== null &&
    (!phase.recoverOnly ||
      (await translationStarted(phase.directory, 'backjudge', phase.evidenceDirectory ?? phase.directory)))
  ) {
    let left = remainingMicrousd - paid - failedFirst - declined;
    const judgeUnasked = (phase.unaskedMicrousd ?? 0) - paid - failedFirst - declined;
    // The same reserve as any later phase: the largest observed cost on this route, with the floor.
    const judgeFloor = Math.max(
      paid,
      failedFirst,
      ...refused.map(({ receipt }) => receipt.spendMicrousd ?? 0),
      reserveFloor
    );
    const reserve = Math.max(routeReserveMicrousd, judgeFloor);
    if (left < reserve && judgeRoom) {
      const raised = await judgeRoom([...(translated.earlier ? [failedFirst] : []), ...refusedSpends(refused), paid]);
      if (raised !== null) left = raised;
    }
    if (left < reserve) {
      stopped = 'The cap cannot admit the back-translation judge.';
      paused = stopped;
    } else {
      judged = await runStage(
        ui,
        'Judging the back-translation against the catalog problem…',
        () =>
          runVerificationPhase(
            { phase: 'backjudge', context, statement, translation },
            lanes.judge,
            {},
            {
              ...options,
              fallback: fallback?.judge,
              remainingMicrousd: left,
              // Once the translation has spent it, only a person's yes admits the judge.
              unaskedMicrousd: judgeUnasked > 0 ? judgeUnasked : undefined,
              reserveFloorMicrousd: judgeFloor,
              beforeDispatch: (directory, previousSpend) =>
                admit(directory, paid + failedFirst + (previousSpend ?? 0), Math.max(judgeFloor, previousSpend ?? 0)),
            }
          ),
        (value) => {
          if (restoredPhase(value)) return { hidden: true };
          if (value.interrupted || value.unsent)
            return { text: 'The back-translation judge was interrupted', end: 'cancel' };
          const judgement = parsedJudgement(value.output);
          // #179 (CH-5741): a provider stop is never a verdict. One that came after the judge's submission was accepted is
          // no failure: the submission is its verdict.
          return judgement
            ? 'Back-translation judged · ' + provider + ': ' + judgement.verdict
            : value.failure === 'refusal'
              ? { text: 'Judge unavailable (provider refusal) · ' + provider, end: 'error' }
              : { text: 'The back-translation judge was not usable', end: 'error' };
        }
      );
      phase.signal.throwIfAborted();
      if (judged.earlier) earlier.push(judged.earlier);
      refused.push(...judged.refused);
      if (resumable(judged)) paused = 'The back-translation judge was interrupted.';
      else if (judged.unsent) stopped = 'The back-translation judge was not sent.';
    }
  }
  const recorded = backTranslationRecord(statement.typeSha256, translated, judged);
  // #179: why the blind check gave no verdict, as this run saw it. go-v2.66: the record says so too, where the session
  // can record it, so the run page shows "judge unavailable" for it rather than a dispute (CH-5741).
  const cause: BlindCheckCause =
    (translation === null
      ? translated.failure
      : judged && parsedJudgement(judged.output) === null
        ? judged.failure
        : null) === 'refusal'
      ? 'refusal'
      : null;
  const backTranslation = cause === 'refusal' && recordStop ? withBlindStop(recorded) : recorded;
  return {
    backTranslation,
    spendMicrousd: verificationSpend([
      ...earlier.map(({ receipt }) => receipt),
      ...backTranslationReceipts(backTranslation),
    ]),
    stopped,
    earlier,
    refused,
    paused,
    cause,
  };
}

/** go-v2.43 (VF2): the blind translation and the judge's verdict, and whether it agrees with the reviewer. */
async function showBackTranslation(
  ui: Options['ui'],
  review: RecordedReview,
  backTranslation: VerifyBackTranslation,
  /** Whether a re-review confirms the statement of an earlier pass, whose proof stands only then. */
  confirmed = true
) {
  const { translation, judge } = backTranslation;
  if (translation.statement !== null) await ui.line('Back-translation: ' + translation.statement, 640);
  if (judge?.verdict) {
    await ui.line('Judged against the catalog problem: ' + judge.verdict + ' · ' + judge.reason, 320);
    if (!confirmed)
      await ui.line(
        'The judge found the statement ' +
          judge.verdict +
          ' and the reviewer found it ' +
          review.targetVerdict +
          ', so this re-review does not confirm it.'
      );
  }
}

/** Each reason a review falls short, on its own line: the claim, the catalog problem and each checklist issue. */
async function showReviewIssues(ui: Options['ui'], statement: ReviewedStatement, review: RecordedReview) {
  if (review.verdict === 'matches' && statement.scope)
    await ui.line('The reviewer did not match the omissions and cited hypotheses in the proposed scope.');
  else if (review.verdict === 'matches_scoped' && !verificationReviewApproves(statement, review))
    await ui.line(
      'The reviewer’s scoped match does not cover this exact scope with a faithful assessment of every citation.'
    );
  else if (review.verdict !== 'matches' && review.verdict !== 'matches_scoped')
    await ui.line('Statement review: ' + review.verdict + ' · ' + review.note, 320);
  if (!review.targetVerdict) {
    await ui.line('The statement review has no fidelity review against the catalog problem, so it cannot approve.');
    return;
  }
  if (review.targetVerdict !== 'faithful')
    await ui.line('Against the catalog problem: ' + review.targetVerdict + ' · ' + review.targetNote, 320);
  if (review.catalogClaim) await ui.line(catalogClaimText(review.catalogClaim) + ' · ' + review.catalogClaim.note, 320);
  for (const item of Object.keys(checklistLabels) as (keyof typeof checklistLabels)[]) {
    const { verdict, reason } = review.checklist![item];
    if (verdict === 'issue') await ui.line(checklistLabels[item] + ': ' + reason, 320);
  }
}

/**
 * Why a reviewed statement was not approved, in the delivered cause, and whether that is a finding (`failed`) or work
 * left unfinished (`incomplete`).
 */
function unapprovedOutcome(
  statement: ReviewedStatement,
  review: RecordedReview,
  backTranslation: VerifyBackTranslation | undefined,
  /** A declining review ends a re-review of a passed check as `failed`; a first review leaves it `incomplete`. */
  declined: 'failed' | 'incomplete' = 'incomplete',
  against = '',
  /** #179: why the blind check gave no verdict, as this run saw it. */
  blindCause: BlindCheckCause = null
): { status: 'failed' | 'incomplete'; cause: string } {
  // A review that also calls the statement stronger than the solve's claim could still be confirmed (go-v2.72), so where
  // only the answer to the problem is unconfirmed, the cause names that.
  if (!verificationReviewApproves(statement, review) && !onlyAnswerUnconfirmed(statement, review))
    return {
      status: declined,
      cause: 'The statement review did not approve this exact claim and scope' + against + ' (' + review.verdict + ').',
    };
  if (!review.targetVerdict)
    return { status: declined, cause: 'The statement review has no fidelity review against the catalog problem.' };
  if (!verificationFidelityApproves(statement, review)) {
    // go-v2.52: a stronger statement passes only when the answer to the catalog problem follows from it.
    const follows =
      review.targetVerdict !== 'stronger'
        ? ''
        : !review.catalogClaim
          ? ', with no assessment of whether the full answer to the problem follows from it'
          : !review.catalogClaim.follows
            ? ', and did not confirm that the full answer to the problem follows from it'
            : review.verdict === 'matches_scoped'
              ? ', which a scoped match cannot be'
              : '';
    return {
      status: declined,
      cause:
        'The statement review found the Lean statement ' +
        review.targetVerdict +
        ' against the catalog problem' +
        follows +
        issuesText(review) +
        '.',
    };
  }
  return blindOutcome(review, backTranslation, blindCause);
}

/** The same where the review allowed the statement: what the blind back-translation and its judge left open. */
function blindOutcome(
  review: RecordedReview,
  backTranslation: VerifyBackTranslation | undefined,
  blindCause: BlindCheckCause
): { status: 'failed' | 'incomplete'; cause: string } {
  if (!backTranslation) return { status: 'incomplete', cause: 'The statement was not back-translated.' };
  // #179 (CH-5741): a provider stop before the answer is said as one; it is never a verdict. go-v2.66: the record may
  // state it.
  blindCause ??= recordedBlindCause(backTranslation);
  if (backTranslation.translation.statement === null)
    return {
      status: 'incomplete',
      cause:
        blindCause === 'refusal'
          ? 'The back-translation was unavailable (provider refusal).'
          : 'The back-translation returned no usable statement.',
    };
  if (!backTranslation.judge?.verdict)
    return {
      status: 'incomplete',
      cause:
        blindCause === 'refusal'
          ? 'The back-translation judge was unavailable (provider refusal), so it gave no verdict.'
          : 'The back-translation judge returned no usable verdict.',
    };
  return {
    status: 'failed',
    cause:
      'The back-translation judge found the statement ' +
      backTranslation.judge.verdict +
      ' against the catalog problem; the statement review found it ' +
      review.targetVerdict +
      issuesText(review) +
      '.',
  };
}

/** The checklist items a review found issues in, as the end of a sentence; empty for a clean one. */
function issuesText(review: RecordedReview) {
  const issues = (Object.keys(checklistLabels) as (keyof typeof checklistLabels)[]).filter(
    (item) => review.checklist?.[item].verdict === 'issue'
  );
  return issues.length
    ? ', with issues in ' +
        issues.map((item) => checklistLabels[item].replace(/^(?!Lean)./, (first) => first.toLowerCase())).join(', ')
    : '';
}

async function localSources(leanPath: string) {
  const exists = await fs.lstat(leanPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return exists ? captureVerificationSources(leanPath) : [];
}

const startSchema = researchOperations.startVerificationCheck.body;
const consentSchema = z.strictObject({ capMicrousd: z.number().int().positive().nullable() });
type Scope = z.infer<typeof scopeSchema>;

async function retainedInformalProof(directory: string, scope: Scope, options: Options, newlySelected = false) {
  // The CH-40 preview retained this inventory separately from the immutable scope.
  let archive = scope.informalProof ?? (await readVerificationJson(directory, 'informal-proof.json', archiveSchema));
  if (archive) checkInformalProof(archive, scope.context, options);
  const frozen = canonicalTransportJson(archive?.files ?? null);
  let hasDispatch = false;
  let hasDispatchedProof = false;
  async function checkPhase(root: string, phase: 'estimate' | 'statement' | 'proof') {
    for await (const input of dispatchedProofs(root, phase)) {
      hasDispatch = true;
      // Released clients could dispatch without this field before a preview first included the proof.
      if (input.informalProof === undefined && !scope.informalProof && !hasDispatchedProof) continue;
      if (canonicalTransportJson(input.informalProof ?? null) !== frozen)
        throw new VerificationSourceTreeError('The saved informal proof inventory differs from the original dispatch.');
      hasDispatchedProof = true;
    }
  }
  await checkPhase(directory, 'estimate');
  await checkPhase(directory, 'statement');
  const rounds = (await fs.readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && /^proof-[1-9][0-9]*$/u.test(entry.name))
    .map((entry) => Number(entry.name.slice(6)))
    .sort((a, b) => a - b);
  for (const round of rounds) await checkPhase(path.join(directory, 'proof-' + round), 'proof');
  if (archive && !newlySelected && !hasDispatchedProof) await checkArchiveMembership(archive, scope.context, options);
  if (!archive && !hasDispatch) {
    archive = await archivedProof(scope.context, options);
    checkInformalProof(archive, scope.context, options);
    await retainVerificationJson(directory, 'informal-proof.json', archive);
  }
  return archive;
}

/** The pinned Lean toolchain, installed after asking; with `ask` false only one already installed (null otherwise). */
async function install(
  selection: Selection,
  options: Options,
  { ask = true, basis = spendBasis(options.routes.map(({ mode }) => mode)) } = {}
) {
  const { ui, signal, toolchainRoot } = options;
  const installation = await (options.toolchain ?? ensureVerificationToolchain)({
    root: toolchainRoot,
    signal,
    confirm: async ({ lean, mathlib, directory: destination, installedGiB }) => {
      if (!ask) return false;
      await ui.line('Install pinned Lean ' + lean + ' and the Mathlib cache at ' + mathlib + '.');
      await ui.line('The download is about 5 GB and uses about ' + installedGiB + ' GiB installed.');
      await ui.path(destination, 'Toolchain path:');
      // The check needs it, so on subscriptions Enter goes on.
      return (
        selection.yes || (await ui.confirm('Install the pinned Lean toolchain?', signal, !basisPays(basis))) === true
      );
    },
  });
  if (
    installation &&
    process.platform === 'darwin' &&
    !options.toolchain &&
    !(await macVerificationSpaceAvailable(options.root))
  )
    throw new VerificationToolchainError('space');
  return installation;
}

async function continueApproved(
  directory: string,
  start: z.infer<typeof startSchema>,
  scope: Scope,
  selection: Selection,
  options: Options,
  proofState: 'new' | 'resumed',
  installation?: Awaited<ReturnType<typeof install>>
): Promise<VerificationOutcome> {
  const retained = await retainedVerificationDelivery(directory);
  if (retained) {
    // go-v2.78: one only its label confirms is refused from an older sign-in. It stays saved until a newer one sends it.
    if (!options.rereviewLabels && verificationRereviewByLabel(retained)) {
      await options.ui.line(rereviewSession(options.commandName));
      return EXIT.setup;
    }
    return deliverVerificationResult(directory, scope.draft, start, retained, scope.leanPath, options);
  }
  const approval = await readVerificationJson(directory, 'approval.json', verificationApproval);
  if (!approval) throw new Error('The verification approval is missing.');
  // #192 W8b: a supplied proof has no proof lane to run.
  const supplied = await savedSupplied(directory);
  if (supplied && !options.suppliedProofs) throw new VerificationDraftError(suppliedSession(options.commandName));
  if (!supplied) checkLanes(scope.draft.lanes, options, start.routes, true);
  const { lanes } = scope.draft;
  // Independence belongs to the original statement draft and review. Only the proof author changes on reuse.
  if (
    !approval.reusedApprovalFrom &&
    !laneReaches(lanes.review, 'review', approval.refusedSteps ?? [], approval.review.route)
  )
    throw new VerificationDraftError('The saved review differs from the pinned route.');
  if (options.onStatementCheckpoint) {
    await options.onStatementCheckpoint(true);
    return EXIT.ok;
  }
  if (supplied)
    return checkSuppliedProof(directory, start, scope, approval, supplied, selection, options, installation);
  const archive = await retainedInformalProof(directory, scope, options);
  installation ??= await install(selection, options, { basis: spendBasis(start.routes.map(({ mode }) => mode)) });
  if (!installation) return EXIT.ok;
  // #179 W8i (CH-55352): the proof workspace holds the result's own files, not only the Lean project. They are read
  // before a saved cap pause is cleared, so a check that cannot stage them keeps its saved partial work.
  const resultFiles = await retainedResultFiles(
    directory,
    scope.context,
    options,
    await dispatchedResultFiles(directory)
  );
  await clearVerificationCapPause(directory);
  const proof = await runVerificationProof(approval, {
    ...options,
    context: scope.context,
    leanPath: scope.leanPath,
    startedAt: scope.startedAt,
    installation,
    directory,
    yes: selection.yes,
    resumed: proofState === 'resumed',
    contextRef: scope.draft.context,
    checkId: scope.draft.id,
    lane: lanes.proof,
    fallback: fallbackLane(lanes.proof),
    ...(archive ? { informalProof: archive.files } : {}),
    ...(resultFiles ? { resultFiles } : {}),
  });
  if ('unsettledProof' in proof && proof.unsettledProof) return { code: proof.code, unsettledProof: true };
  if ('code' in proof) return proof.code!;
  return deliverVerificationResult(directory, scope.draft, start, proof.pending, scope.leanPath, options);
}

/**
 * #192 W8b (go-v2.61): the final Lean check of a supplied proof whose statement review and back-translation are done:
 * its main file and Verification.lean, exactly as supplied, in a project of their own. No model runs; the check is
 * delivered with no formalizer, whatever Lean finds.
 */
async function checkSuppliedProof(
  directory: string,
  start: z.infer<typeof startSchema>,
  scope: Scope,
  approval: z.infer<typeof verificationApproval>,
  supplied: SuppliedSources,
  selection: Selection,
  options: Options,
  installation?: Awaited<ReturnType<typeof install>>
): Promise<VerificationOutcome> {
  const { ui, signal } = options;
  if (
    approval.frozen.relativePath !== supplied.main.relativePath ||
    approval.frozen.declaration !== supplied.declaration
  )
    throw new VerificationDraftError('The saved approval is not of the supplied proof.');
  installation ??= await install(selection, options, { basis: spendBasis(start.routes.map(({ mode }) => mode)) });
  if (!installation) return EXIT.ok;
  await clearVerificationCapPause(directory);
  // A paused check starts its project again from the saved sources, in a stable recovery directory: on macOS an earlier
  // check's job is reconciled there, and a scratch whose job has no confirmed stop is kept for it.
  const recovery = path.join(directory, 'supplied-check');
  await privateDirectory(recovery, true);
  const round = await fs.realpath(await fs.mkdtemp(path.join(recovery, 'attempt-')));
  const macBinding = { unconfirmed: false };
  const project = path.join(round, 'project');
  await privateDirectory(project, true);
  await writeVerificationPinFiles(project, installation.pin);
  const inputs = [supplied.main, supplied.verification];
  for (const { relativePath, bytes } of inputs) await writeVerificationSource(project, relativePath, bytes);
  const checkStarted = performance.now();
  const toolchain = installation;
  const checked = await runStage(
    ui,
    'Checking the supplied proof with Lean…',
    () =>
      checkVerificationProject(
        {
          recordProofExport: true,
          leanPath: project,
          scratchRoot: round,
          macRecoveryRoot: recovery,
          macBinding,
          toolchain,
          signal,
          citedBinders: approval.statement.scope?.hypotheses.map((item) => item.binders),
        },
        approval.frozen
      ).finally(async () => {
        if (macBinding.unconfirmed) return;
        await fs.rm(round, { recursive: true, force: true });
        // Kept only while it holds an earlier job's recovery state.
        await fs.rmdir(recovery).catch(() => {});
      }),
    (value) =>
      value.status === 'passed'
        ? 'Supplied proof · accepted by Lean'
        : value.retryable || signal.aborted
          ? {
              text: 'Supplied proof · Lean check not completed' + (value.cause ? ': ' + value.cause : ''),
              end: 'cancel',
            }
          : { text: 'Supplied proof · rejected by Lean' + (value.cause ? ': ' + value.cause : ''), end: 'error' }
  );
  checked.checker.elapsedMs = Math.round(performance.now() - checkStarted);
  signal.throwIfAborted();
  if (checked.retryable) {
    await ui.line((checked.cause ?? 'Lean checking paused.') + ' Run verify again to check the supplied proof.');
    await ui.path(directory, 'Saved verification:');
    return EXIT.setup;
  }
  // #192 W8f: a pass keeps its Lean round, as a proof round does, so publish can reuse its compiled tree or proof export
  // instead of a full replay (which macOS cannot run). The latest pass is the one delivered; publish uses a round only
  // when its logs are the delivered check's.
  if (checked.status === 'passed') {
    const kept = path.join(directory, suppliedCheckRound);
    await fs.rm(kept, { recursive: true, force: true });
    await privateDirectory(kept, true);
    const inventory = inputs
      .map(({ relativePath, bytes }) => ({ relativePath, sha256: verificationSha256(bytes) }))
      .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
    await retainVerificationRound(kept, scope.draft.id, verificationSha256(canonicalTransportJson(inventory)), checked);
  }
  const spend = verificationSpend([
    approval.review,
    ...backTranslationReceipts(approval.backTranslation),
    ...(approval.retriedExecutions ?? []).map(({ receipt }) => receipt),
  ]);
  const declined = refusedSpend(approval.refusedSteps ?? []);
  // A pass needs known spend within the cap. The review is already paid for, so (as for a proof that passed over its
  // cap) the person may raise the cap to what it spent; otherwise the check stays incomplete.
  let cap = approval.capMicrousd;
  let capCause: string | null = null;
  if (checked.status === 'passed' && spend === null) capCause = 'Statement spend is unavailable.';
  else if (checked.status === 'passed' && spend !== null && spend + declined > cap) {
    // #179 W8l: on a subscription the cap takes what the passed proof used, unasked; an API key's stop is raised only
    // when asked.
    // A supplied proof spends only its review (#192 W8b).
    if (
      basisPays(spendBasis([approval.review.route.mode])) &&
      (selection.yes || !(await ui.confirm(raiseStopQuestion(cap, spend + declined, 'keep the passed proof'), signal)))
    )
      capCause = 'The measured spend exceeds the cap.';
    else cap = spend + declined;
  }
  const source = supplied.main.bytes;
  const files = checked.files.length
    ? checked.files
    : [
        ...inputs.map(({ relativePath, bytes }) => ({ relativePath, bytes, sha256: verificationSha256(bytes) })),
        ...Object.entries(verificationPinFilesFor(installation.pin)).map(([relativePath, bytes]) => {
          const body = Buffer.from(bytes);
          return { relativePath, bytes: body, sha256: verificationSha256(body) };
        }),
      ];
  const pending = await stageVerificationDelivery(
    directory,
    {
      status: capCause ? 'incomplete' : checked.status,
      cause:
        capCause ??
        (checked.status === 'passed' ? null : (checked.cause ?? 'The supplied proof did not pass the Lean check.')),
      formalizer: null,
      ...(approval.retriedExecutions && { retriedExecutions: approval.retriedExecutions }),
      ...(approval.refusedSteps && { refusedSteps: approval.refusedSteps }),
      ...(approval.backTranslation && { backTranslation: approval.backTranslation }),
      ...(approval.fidelity && { fidelity: approval.fidelity }),
      estimate: null,
      statement: approval.statement,
      review: approval.review,
      toolchain: checked.files.length ? checked.toolchain : installation.evidence,
      statementExecution: null,
      proofExecutions: [],
      checker: checked.checker,
      capMicrousd: cap,
      spendMicrousd: spend,
      elapsedMs: Math.max(0, Date.now() - Date.parse(scope.startedAt)),
    },
    [...files, { relativePath: 'evidence/statement.lean', bytes: source, sha256: verificationSha256(source) }]
  );
  return deliverVerificationResult(directory, scope.draft, start, pending, scope.leanPath, options);
}

/** #192 W8b: the `--proof` options of a command to type again. */
function suppliedArguments(proof: SuppliedProof) {
  return (
    ' --proof ' +
    shellWord(proof.main) +
    ' --proof ' +
    shellWord(proof.verification) +
    (proof.declaration ? ' --declaration ' + shellWord(proof.declaration) : '') +
    (proof.citations ? ' --citations ' + shellWord(proof.citations) : '')
  );
}

async function* verificationJournals(root: string) {
  const items = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const item of items) {
    if (!item.isDirectory() || !item.name.startsWith('verify-')) continue;
    const directory = path.join(root, item.name);
    const start = await readVerificationJson(directory, 'start.json', verificationJournalStartSchema);
    yield { directory, start };
  }
}

async function spikeCanStart(root: string, attemptId: string, resultRevisionId: string) {
  // A lost start acknowledgement or local setup failure can be retried. Check every
  // journal for this result under the attempt lock, including closed and published ones.
  const preflight = new Set([
    'start.json',
    'scope.json',
    'informal-proof.json',
    'lean-inputs.json',
    'consent.json',
    'lead.json',
    'lead.lean',
    leadFallbackFile,
    'cap-before-statement.json',
    'closed.json',
  ]);
  for await (const { directory, start } of verificationJournals(root)) {
    if (!start) {
      // A newly created directory may still be empty. A partial restore with any
      // other files is uncertain unless its immutable scope identifies another result.
      if (!(await fs.readdir(directory)).length) continue;
      const scope = await readVerificationJson(directory, 'scope.json', scopeSchema);
      if (
        scope &&
        (scope.context.attempt.attemptId !== attemptId || scope.context.claim.resultRevisionId !== resultRevisionId)
      )
        continue;
      return false;
    }
    if (start.attemptId !== attemptId || start.resultRevisionId !== resultRevisionId) continue;
    if (!start.planning) return false;
    // An interrupted link/unlink publication can leave two names for one complete
    // preflight file. Reconcile only proven links to the known final inode.
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && preflight.has(entry.name)) await settlePublishedFile(directory, entry.name);
    }
    const files = await fs.readdir(directory, { withFileTypes: true });
    if (!files.every((entry) => entry.isFile() && preflight.has(entry.name))) return false;
    // Only declining the cap explicitly closes a marked run before any phase.
    // Setting aside work or closing a failed phase can follow native execution.
    const closed = await readVerificationJson(directory, 'closed.json', z.object({ reason: z.string() }));
    if (closed) {
      const consent = await readVerificationJson(directory, 'consent.json', consentSchema);
      if (closed.reason !== 'declined' || consent?.capMicrousd !== null) return false;
    }
  }
  return true;
}

/**
 * go-v2.52: whether a saved review let its statement's source be published, for settling an interrupted publication of
 * that statement only. go-v2.57 (Lean is the gate): every completed review with the fidelity review does, whatever it
 * found, since the label never stops a check; a historical review without one only when it approved. The proof and the
 * finished check still require the back-translation and the label (for a re-review, one that counts).
 */
export function savedReviewApproves(
  statement: Parameters<typeof verificationFidelityApproves>[0],
  review: NonNullable<Parameters<typeof verificationFidelityApproves>[1]>
): boolean {
  return review.checklist !== undefined
    ? review.verdict !== null && verificationHasFidelity(review)
    : verificationReviewApproves(statement, review);
}

/** #106: the attempts with any saved verification on this machine, finished or not; each is bound to its folder. */

export async function savedVerificationAttempts(root: string): Promise<ReadonlySet<string>> {
  const attempts = new Set<string>();
  for await (const { start } of verificationJournals(root)) if (start) attempts.add(start.attemptId);
  return attempts;
}

/** #106: the per-attempt verification lock, also held while an attempt's results folder is relocated. */
export async function lockVerificationAttempt(root: string, attemptId: string) {
  await privateDirectory(root, true);
  const real = await fs.realpath(root);
  return acquirePathLock(real, path.join(real, attemptId)).catch((error) => {
    if (!(error instanceof PathLockBusy)) throw error;
    return null;
  });
}

async function pendingVerification(root: string) {
  const byAttempt = new Map<
    string,
    { directory: string; start: z.infer<typeof verificationJournalStartSchema>; time: number }
  >();
  for await (const { directory, start } of verificationJournals(root)) {
    if (
      !start ||
      (await verificationFinishedLocally(directory)) ||
      (await readVerificationJson(directory, 'closed.json', z.object({ reason: z.string() })))
    )
      continue;
    const time = (await fs.stat(path.join(directory, 'start.json'))).mtimeMs;
    const previous = byAttempt.get(start.attemptId);
    if (!previous || time > previous.time) byAttempt.set(start.attemptId, { directory, start, time });
  }
  return byAttempt;
}

/**
 * A phase that returned nothing usable: why (`reason`), what was saved, then (#164) the next step as the last line.
 * An interrupted command says nothing more here: verify's cancellation line names the next step.
 */
export async function closeUnusablePhase(
  directory: string,
  phase: 'estimate' | 'statement' | 'review',
  result: Awaited<ReturnType<typeof runVerificationPhase>>,
  options: Options,
  reason?: string
) {
  const again = `${options.commandName} ${options.retryCommand ?? 'verify'}`;
  if (reason && !options.signal.aborted) await options.ui.line(reason);
  if (result.interrupted || options.signal.aborted) {
    const older = !options.signal.aborted && result.unsent === undefined && result.receipt.spendMicrousd === 0;
    await options.ui.line(
      older ? 'This older interrupted phase has no confirmed retry.' : 'Interrupted phase evidence is saved.'
    );
    await options.ui.path(directory, 'Saved verification:');
    // `--yes` continues a saved phase without offering to set it aside, so the interactive step is given without it.
    if (older)
      await options.ui.line(
        `Run ${again.replace(/ --yes\b/, '')} in a terminal, without --yes, to set it aside and start a new check.`
      );
    else if (!options.signal.aborted) await options.ui.line(`Run ${again} again to continue it.`);
  } else if (result.receipt.spendMicrousd === null) {
    await options.ui.line('Provider spend is unavailable. The pending verification is saved.');
    await options.ui.path(directory, 'Saved verification:');
    await options.ui.line(`Run ${again} again to reconcile it.`);
  } else {
    await retainVerificationJson(directory, 'closed.json', { reason: phase + ' returned no usable output' });
    await options.ui.line(`The phase receipt is saved. Run ${again} again to start a new check.`);
  }
  options.signal.throwIfAborted();
}

async function apiReviewRoom(directory: string, cap: number, spent: number, selection: Selection, options: Options) {
  let current = directory;
  for (let number = 1; ; number++) {
    const previous = await readVerificationPhaseReceipt(current, 'review');
    if (previous?.failure !== 'insufficient cap' || !previous.recommendedMicrousd)
      return { directory: current, cap, paused: false };
    const refusedAt = current;
    current = path.join(directory, 'review-retry-' + number);
    const retained = await readVerificationJson(current, 'cap.json', consentSchema);
    if (retained?.capMicrousd) {
      cap = retained.capMicrousd;
      continue;
    }
    const required = Math.max(cap + 1, spent + previous.recommendedMicrousd);
    if (
      selection.yes ||
      !Number.isSafeInteger(required) ||
      !(await options.ui.confirm(raiseStopQuestion(cap, required, 'continue the saved review'), options.signal))
    ) {
      await options.ui.line('The saved review needs a higher stop on your API key to continue.');
      return { directory: refusedAt, cap, paused: true };
    }
    options.signal.throwIfAborted();
    await fs.mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    await retainVerificationJson(current, 'cap.json', { capMicrousd: required });
    return { directory: current, cap: required, paused: false };
  }
}

const leadFallbackFile = 'draft-from-lead.json';
const leadIdentity = z.strictObject({
  originSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  relativePath: z.string(),
  libraryModule: z.string().nullable(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  byteLength: z.number().int().nonnegative(),
});
async function retainedLead(
  directory: string,
  context: Scope['context'],
  origin: Extract<StatementOrigin, { kind: 'existing' }>,
  options: Options
) {
  const originSha256 = verificationSha256(canonicalTransportJson(origin));
  const saved = await readVerificationJson(directory, 'lead.json', leadIdentity);
  if (saved) {
    await settlePublishedFile(directory, 'lead.lean');
    const bytes = await readPrivateBytes(directory, 'lead.lean', saved.byteLength);
    if (
      saved.originSha256 !== originSha256 ||
      saved.relativePath !== origin.lead.file ||
      bytes.byteLength !== saved.byteLength ||
      verificationSha256(bytes) !== saved.sha256
    )
      throw new VerificationDraftError('The saved Lean lead changed.');
    return { relativePath: saved.relativePath, libraryModule: saved.libraryModule, bytes };
  }
  const found = await readExistingVerificationSource(
    context,
    origin,
    options.service,
    options.receipt,
    options.signal,
    options.lookup
  ).catch(() => {
    options.signal.throwIfAborted();
    return null;
  });
  if (!found) return null;
  const { relativePath, libraryModule, bytes } = found;
  await publishImmutable(directory, 'lead.lean', bytes);
  await retainVerificationJson(directory, 'lead.json', {
    originSha256,
    relativePath,
    libraryModule,
    sha256: verificationSha256(bytes),
    byteLength: bytes.byteLength,
  });
  return found;
}

async function prepareExistingStatement(
  directory: string,
  previous: readonly VerificationSource[],
  proposal: StatementProposal,
  toolchain: VerificationToolchain,
  signal: AbortSignal
) {
  const staged = await stageVerificationStatement(directory, previous, proposal).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENAMETOOLONG') throw new VerificationSourceTreeError('The existing source path is too long.');
      throw error;
    }
  );
  const text = proposal.bytes.toString('utf8');
  const observation = await freezeVerificationType(
    {
      leanPath: staged.staging,
      scratchRoot: directory,
      toolchain,
      signal,
      ...(proofMainSource(text) === text && { statementWarnings: 'approved' as const }),
    },
    proposal.declaration,
    staged.relativePath,
    proposal.libraryModule
  );
  if (
    !verifyStatementEvidenceSchema.shape.elaboratedType.safeParse(observation.frozen.elaboratedType).success ||
    !terminalShowsVerbatim(observation.frozen.elaboratedType)
  )
    throw new VerificationDraftError('The existing statement cannot be displayed.');
  const definitions = withLibraryDefinitions(
    stagedBackTranslationDefinitions(staged.sources, observation.typeRepresentation, observation.frozen),
    observation.libraryDefinitions
  );
  if (observation.restatementIssue || !definitions.complete)
    throw new VerificationDraftError(observation.restatementIssue ?? backTranslationFailure(definitions));
  return { staged, observation, definitions };
}

function reviewedStatementFiles(
  source: Buffer,
  sources: readonly VerificationSource[],
  pin?: VerificationLeanPin,
  /** #192 W8b: a supplied proof's two files, public with every result of its check. */
  supplied: readonly { relativePath: string; bytes: Buffer; sha256: string }[] = []
) {
  const metadata: [string, Buffer][] = [
    ...Object.entries(verificationPinFilesFor(pin)),
    ['evidence/statement.lean', source],
  ];
  return [
    ...sources,
    // A supplied file the staged sources already hold is delivered once.
    ...supplied.filter(({ relativePath }) => !sources.some((file) => file.relativePath === relativePath)),
    ...metadata.map(([relativePath, bytes]) => ({ relativePath, bytes, sha256: verificationSha256(bytes) })),
  ];
}

/** A recorded statement's Lean source, or null when it cannot be read back: its objections still stand without it. */
async function recordedSource(
  source: ReviewedStatement['source'],
  { service, receipt, signal }: Pick<Options, 'service' | 'receipt' | 'signal'>
) {
  try {
    return (await readArtifactBytes(service, receipt, source, jsonArtifactBytes, signal)).toString('utf8');
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/**
 * The last check of a result this machine finished. Another participant's result has no run index entry here, so this
 * stands in for its latest check, for the objections a redraft answers and nothing else.
 */
async function finishedHere(root: string, attemptId: string, resultRevisionId: string) {
  let latest: { directory: string; time: number } | null = null;
  for await (const { directory, start } of verificationJournals(root)) {
    if (start?.attemptId !== attemptId || start.resultRevisionId !== resultRevisionId) continue;
    if (!(await verificationFinishedLocally(directory))) continue;
    const time = (await fs.stat(path.join(directory, 'start.json'))).mtimeMs;
    if (!latest || time > latest.time) latest = { directory, time };
  }
  return latest && (await retainedVerificationDelivery(latest.directory));
}

async function prepareStatement(
  chosen: Candidate,
  entries: Awaited<ReturnType<NoveltyIndex['readForVerification']>>,
  selection: Selection,
  options: Options,
  root: string,
  {
    retained,
    setAside,
    redraft,
    typed = selection,
  }: {
    retained?: { directory: string; start: z.infer<typeof verificationJournalStartSchema> };
    setAside?: string;
    /** This check redrafts the statement the check just recorded stopped at. */
    redraft?: Redraft;
    /** What was typed, where `selection` has since taken the first check's choices. */
    typed?: Selection;
  } = {}
): Promise<VerificationOutcome> {
  const { ui, signal, service, receipt, commandName } = options;
  let formalizer = selection.formalizer;
  // #192 W8b: a supplied proof, given now or saved with the check it started. No model drafts or proves it.
  const supplied = retained ? await savedSupplied(retained.directory) : (selection.supplied ?? null);
  if (supplied && !options.suppliedProofs) {
    await ui.line(suppliedSession(commandName));
    return EXIT.setup;
  }
  // go-v2.66: a hint, given now or saved with the check it started, needs a session that can record it.
  if ((retained ? retained.start.hint : selection.hint) && !options.proofHints) {
    await ui.line(hintSession(commandName));
    return EXIT.setup;
  }
  if (!retained) {
    const routes = options.routes;
    if (!formalizer && !selection.yes && routes.length > 1 && !supplied) {
      const { lanes } = await service.call('listVerificationLanes', {}, undefined, receipt, signal);
      const models = lanes
        .map((lane) => lane.proof.profile.model)
        .filter((model) => routes.some(({ provider, mode }) => provider === model.provider && mode === model.mode));
      const initial = models.find((model) => model.provider === options.defaultProvider) ?? models[0];
      if (initial) {
        const chosen = await ui.choose(
          'Choose the Lean formalizer',
          models.map(({ provider, modelId }) => ({ value: provider, label: providerName(provider) + ' · ' + modelId })),
          initial.provider,
          signal
        );
        if (chosen !== 'openai' && chosen !== 'anthropic') {
          await ui.line(
            'Select a formalizer interactively, or use --yes with --formalizer openai or --formalizer anthropic'
          );
          return EXIT.usage;
        }
        formalizer = chosen;
      }
    }
    if (!routes.some(({ provider }) => provider === (formalizer ?? options.defaultProvider))) {
      await ui.line(
        'Enable access for ' +
          (formalizer ? providerName(formalizer) : 'your default provider') +
          ' in ' +
          commandName +
          ' setup to verify.'
      );
      return EXIT.setup;
    }
  }
  // Refresh the selected attempt only, including checks written since the picker projection was saved.
  const { attemptId, resultsPath } = chosen.attempt;
  // HW-C2: another participant's result is not in this account's run index; the service's context stands in for it.
  const latest = options.foreign
    ? chosen.attempt
    : options.folderless
      ? { ...(await options.index.upsert(attemptId, null, signal, options.localPaths)), resultsPath }
      : await options.index.upsert(attemptId, resultsPath, signal, options.localPaths);
  if (
    latest.resultsPath !== resultsPath &&
    (await options.resultsPathAllowed?.(latest.resultsPath, attemptId)) === false
  )
    return EXIT.setup;
  if (options.automaticResult) {
    if (latest.eligibleResultId !== options.automaticResult) return EXIT.setup;
    if (latest.verified?.some((c) => c.resultRevisionId === options.automaticResult)) {
      options.onAlreadyChecked?.();
      await ui.line('Skipping the Lean check. This result already has one.');
      return EXIT.ok;
    }
  }
  const last = latest.verified?.at(-1);
  let reuseCandidate =
    !retained &&
    !supplied &&
    !options.verificationStatementSpike &&
    last &&
    last.status !== 'passed' &&
    last.proofExecutions.length &&
    !last.cause?.includes(approvalNeedsRedraft) &&
    !last.cause?.includes('stopped the proof under its safety policy') &&
    !last.cause?.startsWith('Formalizer stopped: refusal') &&
    last.resultRevisionId === chosen.resultRevisionId &&
    // go-v2.43 (VF2): only an approval with its fidelity review and an agreeing back-translation is reused; from
    // go-v2.57, a labelled statement only when its label counts (matches or stronger).
    verificationStatementReusable(last.statement, last.review, last.backTranslation, last.fidelity)
      ? last.id
      : undefined;
  // go-v2.42 (VF): a pass approved before the fidelity review is re-reviewed, never reused; its proof stands if approved.
  // A re-review that stopped without a verdict (an operational stop, not a finding) leaves the pass it re-reviewed
  // available for another re-review. So does one declined only because the two model checks had to agree (before
  // go-v2.78), where their verdicts give a label that counts; and one declined only because its review did not find the
  // answer to the problem in the statement, when that review ran before it was told the claim's direction: of a disproof
  // it was asked whether the refuted assertion follows. A review told the direction gave a finding, so this is once.
  const undirected =
    !retained &&
    !supplied &&
    last?.resultRevisionId === chosen.resultRevisionId &&
    declinedForAnswer(last) &&
    (await reviewedWithoutDirection(options.service, options.receipt, last, signal));
  const rereviewBase =
    last?.rereviewedFrom && (last.status === 'incomplete' || declinedByAgreement(last) || undirected)
      ? latest.verified?.find((check) => check.id === last.rereviewedFrom)
      : last;
  // #179: `--again` redoes a pass, which is then never re-reviewed; after any other check verify goes on as without it.
  const redo = !!selection.again && last?.status === 'passed' && last.resultRevisionId === chosen.resultRevisionId;
  // The disproof-judge fix: a pass whose judge or review disagreed before it was told the claim's direction.
  // One that stopped without a verdict was agreed to when it started, so it is taken up again without asking, and without
  // reading again why it was offered: a failed read must never start a full new check in its place.
  const agreed = rereviewBase !== last;
  const asked = rereviewAsked(selection, options) || agreed;
  const withoutDirection =
    !retained && !supplied && !redo && asked && rereviewBase?.resultRevisionId === chosen.resultRevisionId
      ? agreed && (judgeDisagreed(rereviewBase) || reviewDisagreed(rereviewBase))
        ? new Set([rereviewBase.id])
        : await directionDisputes(rereviewBase, options)
      : noDirectionDisputes;
  // go-v2.66: nor a hinted one: a re-review's proof stands unchanged, so the hint would be published unread.
  let rereviewCandidate =
    !retained &&
    !supplied &&
    !redo &&
    !selection.hint &&
    !options.foreign &&
    !options.verificationStatementSpike &&
    rereviewBase &&
    rereviewBase.resultRevisionId === chosen.resultRevisionId &&
    statementRereviewable(rereviewBase, latest.published, withoutDirection, asked)
      ? rereviewBase.id
      : undefined;
  if (rereviewCandidate && rereviewBase && !selection.yes) {
    // #179 (CH-5741): a pass whose judge gave no verdict is labelled disputed for that alone; a fresh review keeps it.
    const unavailable = needsJudgeRereview(rereviewBase) ? disputedByUnavailable(rereviewBase) : null;
    const direction = withoutDirection.has(rereviewBase.id);
    const counted = countedToday(rereviewBase);
    const choice = await ui.choose(
      (undirected
        ? 'The last re-review was declined before reviews were told the claim’s direction: of a disproof, it was asked whether the assertion it refutes follows. '
        : '') +
        'Check ' +
        rereviewCandidate +
        (unavailable
          ? ' passed Lean, but its independent ' +
            (unavailable === 'judge' ? 'judge' : 'back-translation') +
            ' gave no verdict, so its statement match is unconfirmed. Review the same statement afresh?'
          : direction && reviewDisagreed(rereviewBase)
            ? ' passed Lean, but its statement review disputed it before reviews were told the claim’s direction. If the claim disproves the problem or gives a counterexample, that review was asked whether the assertion it refutes follows. Review the same statement afresh?'
            : direction
              ? ' passed Lean, but its independent judge disputed it before judges were told the claim’s direction. If the claim disproves the problem or gives a counterexample, that judge compared it with the assertion it refutes. Review the same statement afresh?'
              : counted
                ? ' passed Lean and was labelled disputed under an earlier rule. By its own reviews, the statement answers the problem; the rule now also counts one that proves more than the solve claimed. Review the same statement afresh?'
                : ' passed before statement reviews compared the Lean statement with the catalog problem and back-translated it. Re-review it?') +
        (checkPublished(rereviewBase, latest.published)
          ? ''
          : ' This pass was never published, and publishing needs a full check first after a re-review.'),
      [
        {
          value: 'rereview',
          label:
            unavailable || direction || counted
              ? 'Review the same statement afresh; its proof stands if they confirm it, and check ' +
                rereviewCandidate +
                ' keeps its record and label'
              : 'Re-review the same statement; its proof stands if the review approves',
        },
        { value: 'fresh', label: 'Draft, review and prove a new statement' },
        { value: 'cancel', label: 'Cancel' },
      ],
      'rereview',
      signal
    );
    if (choice === null || choice === 'cancel') return EXIT.ok;
    if (choice === 'fresh') rereviewCandidate = undefined;
  }
  if (rereviewCandidate && !options.rereviewLabels) {
    await ui.line(rereviewSession(commandName));
    return EXIT.setup;
  }
  if (reuseCandidate && !selection.yes) {
    const choice = await ui.choose(
      'Use the statement approved in check ' + reuseCandidate + '?',
      [
        { value: 'reuse', label: 'Reuse the approved statement if its source and toolchain match' },
        { value: 'fresh', label: 'Draft and review a new statement' },
        { value: 'cancel', label: 'Cancel' },
      ],
      'reuse',
      signal
    );
    if (choice === null || choice === 'cancel') return EXIT.ok;
    if (choice === 'fresh') reuseCandidate = undefined;
  }
  // go-v2.63: a new statement is reviewed by another provider than its formalizer's whenever another is set up, and
  // every route (subscription or API key) runs through that provider's harness, so one without its harness here would
  // stop the check part way, after the statement's spend. It stops first, naming what is installed: a new check before
  // it starts (a check reusing or re-reviewing an approved statement runs no new review, and is checked only if it
  // falls back to a new statement, before any provider work).
  const neededProviders = () => [...new Set(options.routes.map(({ provider }) => provider))];
  const probeHarnesses = async () => {
    const needed = neededProviders();
    return needed.length ? ((await options.installedHarnesses?.(needed, signal)) ?? null) : null;
  };
  const harnessStop = async (stopped: string, probed?: readonly string[] | null): Promise<boolean> => {
    const needed = neededProviders();
    const installed = probed === undefined ? await probeHarnesses() : probed;
    const missing = installed ? needed.filter((provider) => !installed.includes(provider)) : [];
    if (!installed || !missing.length) return false;
    const names = (providers: readonly string[]) => providers.map(providerName).join(' and ');
    const formalizerKept = formalizer && installed.includes(formalizer) ? ' --formalizer ' + formalizer : '';
    await ui.line(
      'Verification here uses ' +
        names(needed) +
        ', but ' +
        names(missing) +
        (missing.length > 1 ? ' have' : ' has') +
        ' no harness installed on this machine (installed here: ' +
        (installed.length ? names(installed) : 'neither') +
        '). ' +
        stopped +
        ' Install ' +
        (missing.length > 1 ? 'them' : 'it') +
        ', or name the providers to use: ' +
        commandName +
        ' verify ' +
        (selection.selector ?? chosen.attempt.attemptId) +
        againOption(selection) +
        (installed.length
          ? installed.map((provider) => ' --provider ' + provider).join('')
          : ' --provider <provider>') +
        (selection.proof ? suppliedArguments(selection.proof) : formalizerKept) +
        (selection.yes ? ' --yes' : '') +
        (selection.hint ? ' with the same --hint/--hint-file options' : '')
    );
    return true;
  };
  // #192 W8c: a new check's provider harnesses (and a supplied proof's installed Lean toolchain) are checked under one
  // live line, so nothing runs silently between the introduction and the first step. Nothing in it asks.
  const fresh = !retained && !reuseCandidate && !rereviewCandidate;
  let probed: readonly string[] | null | undefined;
  let suppliedToolchain: Awaited<ReturnType<typeof install>> = null;
  if (fresh && (supplied || options.installedHarnesses)) {
    const prepared = await runStage(
      ui,
      'Preparing the check…',
      async () => {
        const harnesses = await probeHarnesses();
        // #179: the installed toolchain is audited only for a check its harnesses let go on: every one needed is
        // installed (or that cannot be told), or a supplied proof keeps one that is (below).
        const proceeds =
          !harnesses ||
          neededProviders().every((provider) => harnesses.includes(provider)) ||
          (!!supplied &&
            !!options.providerSubsets &&
            options.routes.length > 1 &&
            options.routes.some(({ provider }) => harnesses.includes(provider)));
        return {
          harnesses,
          proceeds,
          toolchain: supplied && proceeds ? await install(selection, options, { ask: false }) : null,
        };
      },
      ({ toolchain, proceeds }) =>
        supplied && proceeds && !toolchain
          ? 'Check prepared · the Lean toolchain is not installed yet'
          : 'Check prepared'
    );
    probed = prepared.harnesses;
    suppliedToolchain = prepared.toolchain;
  }
  // #192 W8c: a supplied proof runs only its statement review, so a provider without its harness here is left out of
  // this check (as `--provider` would leave it out, go-v2.63) rather than stopping it, while another one is installed.
  if (supplied && !retained && options.providerSubsets && options.routes.length > 1) {
    const needed = neededProviders();
    const installed = probed;
    const routes = installed ? options.routes.filter(({ provider }) => installed.includes(provider)) : [];
    if (installed && routes.length && routes.length < options.routes.length) {
      const names = (providers: readonly string[]) => providers.map(providerName).join(' and ');
      const left = needed.filter((provider) => !installed.includes(provider));
      await ui.line(
        names(left) +
          (left.length > 1 ? ' have' : ' has') +
          ' no harness installed on this machine, so the supplied proof is reviewed with ' +
          names([...new Set(routes.map(({ provider }) => provider))]) +
          ' alone. No settings were changed.'
      );
      // As with `--provider` (go-v2.63), a check whose default provider is left out names its formalizer among the
      // providers kept, so the service never pins the default's lane and the lanes it returns are checked against it.
      const keeps = (provider: string | null | undefined) => routes.some((route) => route.provider === provider);
      if (formalizer && !keeps(formalizer)) formalizer = undefined;
      if (keeps(options.defaultProvider)) options = { ...options, routes };
      else {
        const kept = routes[0]!.provider as NonNullable<typeof formalizer>;
        options = { ...options, routes, defaultProvider: kept };
        formalizer ??= kept;
      }
    }
  }
  if (fresh && (await harnessStop('Nothing was started.', probed))) return EXIT.setup;
  // #192 W8b: a supplied proof is checked with Lean here, before the check starts, so nothing is recorded or spent for
  // one Lean refuses: the stop says what to add or fix.
  let preflight: Awaited<ReturnType<typeof suppliedPreflight>> | null = null;
  if (supplied && !retained) {
    // One not installed yet is installed here, after asking.
    suppliedToolchain ??= await install(selection, options);
    if (!suppliedToolchain) {
      await ui.line('Lean toolchain installation skipped.');
      return EXIT.ok;
    }
    const toolchain = suppliedToolchain;
    try {
      preflight = await runStage(
        ui,
        'Checking the supplied proof with Lean…',
        () => suppliedPreflight(supplied, { root, toolchain, signal }),
        () => 'Supplied proof accepted by Lean · ' + sanitizeTerminalText(supplied.declaration, { maxLength: 200 })
      );
    } catch (error) {
      if (!(error instanceof SuppliedProofStop)) throw error;
      for (const line of error.lines) await ui.line(line);
      return EXIT.setup;
    }
  }
  const localStart = retained?.start ?? {
    planning: 'observations-v1' as const,
    ...(reuseCandidate && { reuseCandidate }),
    ...(rereviewCandidate && { rereviewCandidate }),
    ...launchMutation(randomUUID()),
    attemptId,
    resultRevisionId: chosen.resultRevisionId,
    routes: [...options.routes],
    ...(formalizer && { formalizer }),
    ...(supplied && { supplied: true as const }),
    ...(redo && { again: true as const }),
    ...(selection.hint && { hint: selection.hint }),
  };
  options = { ...options, redo: redo || !!localStart.again };
  const {
    planning,
    reuseCandidate: priorId,
    rereviewCandidate: rereviewId,
    supplied: _supplied,
    again: _again,
    ...request
  } = localStart;
  const savedScope = retained && (await readVerificationJson(retained.directory, 'scope.json', scopeSchema));
  // HW-C2: a saved check of another participant's result renews its lease from the start, including a resumed proof.
  // #112: delivery-only uses the saved scope's binding and never opens the old workspace.
  if (options.retainedOnly) {
    if (!retained || !savedScope || !(await retainedVerificationDelivery(retained.directory))) {
      await ui.line(retainedDeliveryGone);
      return EXIT.setup;
    }
    return continueApproved(retained.directory, request, savedScope, selection, options, 'resumed');
  }
  const { leanPath } = await verificationWorkspace(latest, false, ownsFolder(options));
  if (savedScope && savedScope.leanPath !== leanPath) throw new VerificationWorkspaceError('unsafe');
  if (retained && savedScope && (await retainedVerificationDelivery(retained.directory))) {
    // HW-C2: a saved finish only needs delivering; its draft may already be recorded (and gone).
    if (options.foreign) await options.foreign.lease.hold(savedScope.draft.id, 'delivery');
    return continueApproved(retained.directory, request, savedScope, selection, options, 'resumed');
  }
  // HW-C2: a saved check of another participant's result resumes only once its lease is confirmed.
  if (savedScope && options.foreign) {
    await options.foreign.lease.hold(savedScope.draft.id, 'saved');
    signal.throwIfAborted();
  }
  const [current] = options.foreign
    ? [chosen]
    : await candidatesForVerification(
        [latest],
        // `--again` redoes the attempt chosen, whatever its number is now.
        selection.again ? attemptId : selection.selector,
        options,
        rereviewAsked(selection, options),
        selection.again
      );
  if (!current || current.resultRevisionId !== request.resultRevisionId) {
    await ui.line(
      'The selected result changed or has a passing check. Run ' + commandName + ' verify to select again.'
    );
    return EXIT.setup;
  }
  const { platform, arch } = options.host ?? process;
  const hostPin = assertVerificationPlatform(platform, arch);
  // #192 W8b: a supplied proof is checked in its own project, never in the results' Lean workspace.
  if (!supplied) await checkVerificationPinFiles(leanPath, signal, hostPin);
  if (retained && savedScope && (await readVerificationJson(retained.directory, 'approval.json', verificationApproval)))
    return continueApproved(retained.directory, request, savedScope, selection, options, 'resumed');
  const historicalCheckpoint =
    retained &&
    savedScope &&
    (await readVerificationJson(retained.directory, 'statement.json', verificationStatementCheckpoint));
  const upgradedCheckpoint =
    historicalCheckpoint &&
    (await readVerificationJson(retained!.directory, 'statement-qualified.json', verificationStatementCheckpoint));
  const oldCheckpoint = upgradedCheckpoint ?? historicalCheckpoint;
  const savedReview =
    retained &&
    oldCheckpoint &&
    (await readVerificationJson(
      retained.directory,
      'review.json',
      z.object({ review: verificationApproval.shape.review })
    ));
  if (
    oldCheckpoint &&
    savedReview &&
    savedReviewApproves(oldCheckpoint.statement, savedReview.review) &&
    savedReview.review.typeSha256 === oldCheckpoint.frozen.typeSha256
  ) {
    // Publication may have linked the exact approved path before it removed its private staging link.
    const target = path.join(leanPath, oldCheckpoint.frozen.relativePath);
    const parent = path.dirname(target);
    try {
      if ((await fs.realpath(parent)) !== parent) throw new VerificationWorkspaceError('unsafe');
      if ((await fs.lstat(target)).nlink > 1) await settlePublishedFile(parent, path.basename(target));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const previousSources = supplied ? [] : await localSources(leanPath);
  const suppliedFiles = supplied
    ? [supplied.main, supplied.verification].map((file) => ({ ...file, sha256: verificationSha256(file.bytes) }))
    : [];
  for (const { relativePath, bytes } of previousSources) {
    options.checkPublicEvidence?.(relativePath);
    options.checkPublicEvidence?.(bytes.toString('utf8'));
  }
  if (setAside) {
    signal.throwIfAborted();
    await retainVerificationJson(setAside, 'closed.json', { reason: 'participant started a separate run' });
  }
  // The draft this check redrafts: the one just stopped in this command, or the result's latest check when it stopped so.
  const recordedDraft = async () => {
    if (!fresh || supplied || options.verificationStatementSpike) return null;
    const check = options.foreign
      ? await finishedHere(root, attemptId, chosen.resultRevisionId)
      : last?.resultRevisionId === chosen.resultRevisionId
        ? last
        : null;
    if (!check || !stoppedAsDifferent(check)) return null;
    return {
      earlierDraft: earlierDraft(check, await recordedSource(check.statement!.source, options)),
      capMicrousd: null,
    };
  };
  const savedRedraft: SavedRedraft | null = retained
    ? await readVerificationJson(retained.directory, earlierDraftFile, savedRedraftSchema)
    : redraft
      ? {
          earlierDraft: redraft.earlierDraft,
          capMicrousd: redraft.capMicrousd,
          ...(redraft.spendMinimum && { spendMinimum: true as const }),
        }
      : await recordedDraft();
  const redrafts = savedRedraft?.earlierDraft ?? null;
  // Kept with the draft from before the check starts: an interrupted redraft continues under it, never a new cap.
  const redraftCap = savedRedraft?.capMicrousd ?? null;
  if (redrafts) options.checkPublicEvidence?.(JSON.stringify(redrafts));
  const directory = retained?.directory ?? (await fs.mkdtemp(path.join(root, 'verify-')));
  // `--citations`, bound to the statement by the local check, or saved with the check they started.
  const citedScope = supplied?.scope ?? preflight?.scope;
  if (supplied && !retained)
    await retainSuppliedProof(directory, { ...supplied, ...(citedScope && { scope: citedScope }) });
  if (savedRedraft && !retained) await retainVerificationJson(directory, earlierDraftFile, savedRedraft);
  // V1: what the first check left of its cap is not exact after a minimum, so this check's proof waits for the
  // participant's word as the first one's would have.
  if (savedRedraft?.spendMinimum) await markSpendMinimum(directory);
  await retainVerificationJson(directory, 'start.json', localStart);
  const draft = savedScope?.draft ?? (await service.call('startVerificationCheck', {}, request, receipt, signal));
  // HW-C2: the result's lease is renewed for as long as this check of another participant's result runs.
  // A replayed start retakes no lease (its stored reply is returned): it is confirmed like a saved draft first.
  if (!savedScope && options.foreign) {
    if (draft.replayed) {
      await options.foreign.lease.hold(draft.id, 'saved');
      signal.throwIfAborted();
    } else void options.foreign.lease.hold(draft.id, 'fresh');
  }
  checkLanes(
    draft.lanes,
    { ...options, defaultProvider: request.formalizer ?? options.defaultProvider },
    retained ? request.routes : undefined,
    false,
    !!supplied
  );
  const reviewerModel = draft.lanes.review.profile.model;
  // go-v2.53 (#162): a new check's usual duration, by its formalizer's model as the service records checks.
  if (!savedScope && !retained && !supplied) {
    const { provider, modelId } = draft.lanes.proof.profile.model;
    const estimate = await options.stageEstimate?.('verify', { provider, model: modelId });
    if (estimate) await ui.line('Lean verification: ' + estimate);
  }
  // #192 W8b: a supplied proof spends only its review.
  const basis = spendBasis(
    supplied ? [reviewerModel.mode] : [draft.lanes.proof.profile.model.mode, reviewerModel.mode]
  );
  // C8: every lane's spend is held to the cap, so a model this client cannot price stops the check here, before any
  // Lean or provider work, rather than after the statement phases. Only the lanes the check will run count: a proof
  // retry that reuses an approved statement runs only its proof (checked again below if reuse falls back).
  const freshLanes = supplied
    ? [draft.lanes.review]
    : [draft.lanes.estimate, draft.lanes.statement, draft.lanes.review, draft.lanes.proof];
  const priceStop = async (lanes: readonly (typeof draft.lanes)[keyof typeof draft.lanes][]) => {
    const unpriced = lanes
      .flatMap((lane) => [lane, fallbackLane(lane) ?? lane])
      .map((lane) => lane.profile.model)
      .find((model) => !verificationRates(model));
    if (!unpriced) return false;
    await ui.line(
      'Verification cannot ' +
        (savedScope ? 'continue' : 'start') +
        ': this CLI has no price for ' +
        providerName(unpriced.provider) +
        ' ' +
        sanitizeTerminalText(unpriced.modelId, { maxLength: 120 }) +
        ', so its use cannot be bounded.' +
        (savedScope ? ' The saved verification is kept.' : ' Nothing was run.')
    );
    // A fresh check that never dispatched is closed, so the next verify asks the service for current lanes instead
    // of replaying these.
    if (!savedScope) await retainVerificationJson(directory, 'closed.json', { reason: 'unpriced verification lane' });
    return true;
  };
  // A saved fallback to a fresh check prices every lane again on resume.
  const declined = async (name: string) =>
    (await readVerificationJson(directory, name, z.object({ use: z.boolean() })))?.use === false;
  if (
    await priceStop(
      priorId && !(await declined('reuse-approval.json'))
        ? [draft.lanes.proof]
        : rereviewId && !(await declined('rereview.json'))
          ? [draft.lanes.review]
          : freshLanes
    )
  )
    return EXIT.setup;
  const context =
    savedScope?.context ?? (await readArtifactJson(service, receipt, draft.context, verificationContextSchema, signal));
  if (
    context.attempt.attemptId !== attemptId ||
    context.claim.resultRevisionId !== current.resultRevisionId ||
    canonicalTransportJson(context.attempt.problem) !== canonicalTransportJson(latest.problem) ||
    // go-v2.66: the service freezes the start's hint into the check's context unchanged.
    !sameHint(context.proofHint, request.hint)
  )
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'startVerificationCheck');
  // go-v2.42/go-v2.43: a check started before statements were compared with the catalog problem has no frozen target
  // (whether its scope was saved here or its start is replayed by the service), and the service checkpoints no new
  // approval without one. It is closed before any further paid work, its saved work kept on this machine.
  if (!context.target) {
    await retainVerificationJson(directory, 'closed.json', { reason: 'scope without the catalog target' });
    await ui.line(
      'This saved check was started before statements were compared with the catalog problem, so it cannot be approved now. Its saved work is kept on this machine. Run verify again for a new check.'
    );
    await ui.path(directory, 'Saved verification:');
    return EXIT.setup;
  }
  // An older scope keeps the inputs used for its already-dispatched phases.
  const scope: Scope = savedScope ?? {
    draft,
    context,
    leanPath,
    startedAt: new Date().toISOString(),
    informalProof: await archivedProof(context, options),
  };
  const archive = await retainedInformalProof(directory, scope, options, !savedScope);
  await retainVerificationJson(directory, 'scope.json', scope);

  async function retainLeanInputs(
    upstream: { relativePath: string; bytes: Buffer; dropped?: readonly string[] } | null,
    previousDirectory?: string
  ) {
    const inputs =
      (await readVerificationJson(directory, 'lean-inputs.json', verificationLeadSources)) ??
      (previousDirectory
        ? await readVerificationJson(previousDirectory, 'lean-inputs.json', verificationLeadSources)
        : null) ??
      (await estimateVerificationSources(context, previousSources, upstream, service, receipt, signal));
    for (const { relativePath, source } of inputs) {
      options.checkPublicEvidence?.(relativePath);
      if (source !== null) options.checkPublicEvidence?.(source);
    }
    await retainVerificationJson(directory, 'lean-inputs.json', inputs);
    return inputs;
  }

  let preparedToolchain: Awaited<ReturnType<typeof install>> = suppliedToolchain;
  if (priorId) {
    const prior = latest.verified?.find((check) => check.id === priorId);
    if (!prior)
      throw new VerificationDraftError(
        'The previously approved verification is unavailable. Sync the attempt before continuing.'
      );
    const decided = await readVerificationJson(directory, 'reuse-approval.json', z.object({ use: z.boolean() }));
    if (decided?.use !== false) {
      const location = (await localVerificationApprovalDirectories(root, [prior], signal)).get(prior.id);
      const approval = location && (await readVerificationJson(location, 'approval.json', verificationApproval));
      const recorded = withoutRefusals(prior);
      if (
        location &&
        approval &&
        verificationApprovalMatches(approval, prior) &&
        verificationStatementReusable(
          approval.statement,
          approval.review,
          approval.backTranslation,
          approval.fidelity
        ) &&
        prior.review &&
        prior.statement &&
        canonicalTransportJson(approval.review) === canonicalTransportJson(recorded.review) &&
        canonicalTransportJson(approval.statementExecution) === canonicalTransportJson(recorded.statementExecution) &&
        canonicalTransportJson({ ...approval.statement, source: prior.statement.source }) ===
          canonicalTransportJson(prior.statement)
      ) {
        const pinned = await captureVerificationSources(
          path.join(location, approval.projectDirectory ?? 'statement-project')
        ).catch(() => {
          signal.throwIfAborted();
          return [];
        });
        const source = pinned.find((file) => file.relativePath === approval.statement.relativePath);
        if (
          source &&
          source.sha256 === prior.statement.source.sha256 &&
          canonicalTransportJson(verificationInventory(pinned)) === canonicalTransportJson(approval.sources)
        ) {
          preparedToolchain = await install(selection, options, { basis });
          if (!preparedToolchain) {
            await ui.line('Lean toolchain installation skipped.');
            return EXIT.ok;
          }
        }
        if (
          source &&
          preparedToolchain &&
          canonicalTransportJson(preparedToolchain.evidence) === canonicalTransportJson(approval.toolchain)
        ) {
          await retainVerificationJson(directory, 'reuse-approval.json', { use: true });
          await ui.line(
            'This check pays only for new proof work: it reuses the statement approved in check ' + prior.id
          );
          // go-v2.66: the hint is said before the check is agreed to, as on a new statement's card.
          if (context.proofHint)
            await ui.line(
              'Hint: ' + runHintLabel(context.proofHint) + ' · published with the check; only the proof rounds read it'
            );
          const existingConsent = await readVerificationJson(directory, 'consent.json', consentSchema);
          // #179 W8l: this check pays only for its proof; the reused review was the earlier check's.
          const cap = existingConsent
            ? existingConsent.capMicrousd
            : await consent(null, selection.yes, options, 0, spendBasis([draft.lanes.proof.profile.model.mode]));
          await retainVerificationJson(directory, 'consent.json', { capMicrousd: cap });
          if (cap === null) {
            await retainVerificationJson(directory, 'closed.json', { reason: 'declined' });
            return EXIT.ok;
          }
          await retainLeanInputs(prior.statement.origin.kind === 'existing' ? source : null, location);
          const projectDirectory = 'statement-project-reused';
          const project = path.join(directory, projectDirectory);
          await privateDirectory(project, true);
          await writeVerificationPinFiles(project, preparedToolchain.pin);
          for (const file of pinned) await writeVerificationSource(project, file.relativePath, file.bytes);
          await publishImmutable(directory, 'statement.lean', source.bytes);
          // Verify V2 (CH-119): a proof refused at the source audit is repaired from its own files.
          const repair = await retainSourceAuditRepair(directory, location, prior.id);
          if (repair === 'unreadable')
            await ui.line(
              'The Lean files check ' +
                prior.id +
                ' left at the source audit could not be read back intact. This check starts a new proof from the approved statement.'
            );
          else if (repair)
            await ui.line(
              'Starting from the ' +
                repair.sources.length +
                ' Lean files of check ' +
                prior.id +
                ', which stopped at the source audit before building: ' +
                repair.cause
            );
          const {
            retriedExecutions: _previousRetries,
            refusedSteps: previousRefusals,
            fidelity: previousFidelity,
            ...previousApproval
          } = approval;
          await retainVerificationJson(directory, 'approval.json', {
            ...previousApproval,
            ...(previousRefusals && { refusedSteps: borrowedRefusals(previousRefusals) }),
            // A reused statement carries its label and unread citations, never the first check's superseded draft.
            ...(previousFidelity && { fidelity: { ...previousFidelity, redraft: null } }),
            projectDirectory,
            estimate: null,
            capMicrousd: cap,
            reusedApprovalFrom: prior.id,
          });
          return continueApproved(directory, request, scope, selection, options, 'new', preparedToolchain);
        }
      }
      if (decided?.use)
        throw new VerificationDraftError(
          'Restore the saved approval and its original project to continue this proof retry.'
        );
      await retainVerificationJson(directory, 'reuse-approval.json', { use: false });
      await ui.line(
        'The prior approved sources or toolchain could not be matched. This check needs a fresh draft and review.'
      );
      if (await harnessStop('It stops before any provider work.')) return EXIT.setup;
      if (await priceStop(freshLanes)) return EXIT.setup;
    }
  }
  if (rereviewId) {
    const decided = await readVerificationJson(directory, 'rereview.json', z.object({ use: z.boolean() }));
    const prior = latest.verified?.find((check) => check.id === rereviewId);
    if (decided?.use !== false) {
      if (
        !prior ||
        // Agreed to when it was started.
        !statementRereviewable(prior, latest.published, await directionDisputes(prior, options), true)
      )
        throw new VerificationDraftError(
          'The earlier passing check is unavailable. Sync the attempt before continuing.'
        );
      const inputs = await rereviewInputs(service, receipt, prior, signal);
      // A statement whose definitions cannot all be back-translated can never be approved again: no review is paid for.
      const resolved =
        inputs &&
        backTranslationDefinitions(
          inputs.leanSources,
          inputs.extra.typeRepresentation as string,
          prior.statement!.declaration,
          inputs.leanStatementPath
        );
      if (inputs && resolved?.complete) {
        await retainVerificationJson(directory, 'rereview.json', { use: true });
        return rereviewStatement(prior, inputs, resolved);
      }
      if (decided?.use)
        throw new VerificationDraftError(
          'The statement review of check ' + prior.id + ' can no longer be read back to continue this re-review.'
        );
      await retainVerificationJson(directory, 'rereview.json', { use: false });
      await ui.line(
        (inputs
          ? 'The definitions the Lean statement of check ' +
            prior.id +
            ' uses cannot all be sent to a blind back-translation, so it cannot be re-reviewed. ' +
            backTranslationFailure(resolved!)
          : 'The statement review of check ' + prior.id + ' cannot be read back.') +
          ' This check drafts, reviews and proves a new statement.'
      );
      if (await harnessStop('It stops before any provider work.')) return EXIT.setup;
      if (await priceStop(freshLanes)) return EXIT.setup;
    }
  }

  /**
   * go-v2.42 (VF): re-review the earlier passing check's exact frozen statement against the catalog problem. An approval
   * finishes as a pass that inherits that check's proof unchanged; anything else is recorded and the proof is not used.
   */
  async function rereviewStatement(
    prior: VerificationCheck,
    inputs: NonNullable<Awaited<ReturnType<typeof rereviewInputs>>>,
    resolvedDefinitions: ReturnType<typeof backTranslationDefinitions>
  ): Promise<number> {
    // One saved under a newer session waits for one again.
    if (!options.rereviewLabels) {
      await ui.line(rereviewSession(commandName));
      return EXIT.setup;
    }
    const statement = prior.statement!;
    const reviewLane = draft.lanes.review;
    const reviewer = reviewLane.profile.model;
    // Only the review lane is billed: the review, the back-translation and its judge.
    const rereviewBasis = spendBasis([reviewer.mode]);
    await ui.line(
      'Re-reviewing the statement of check ' +
        prior.id +
        ' against the catalog problem, with a blind back-translation. Its proof stands if they confirm the statement; this check pays only for the review on ' +
        routeText(reviewer) +
        '.'
    );
    if (reviewer.mode === 'api_key')
      await ui.line('Review usage can incur charges on that ' + providerName(reviewer.provider) + ' API key.');
    // The participant's own words reach a provider only after the privacy check every fresh review has.
    options.checkPublicEvidence?.(JSON.stringify(inputs.extra));
    const existingConsent = await readVerificationJson(directory, 'consent.json', consentSchema);
    let cap = existingConsent
      ? existingConsent.capMicrousd
      : await consent(null, selection.yes, options, 0, rereviewBasis);
    await retainVerificationJson(directory, 'consent.json', { capMicrousd: cap });
    if (cap === null) {
      await retainVerificationJson(directory, 'closed.json', { reason: 'declined' });
      return EXIT.ok;
    }
    const agreedMicrousd = cap;
    // A cap below the review's reserve pauses before any dispatch (a resumed run may raise it); a review already
    // dispatched is reconciled whatever the cap.
    const dispatched = await fs.lstat(path.join(directory, 'review-dispatch.json')).then(
      () => true,
      () => false
    );
    // A cap raised before the review was dispatched stands after it.
    cap = (await readVerificationJson(directory, 'cap-before-review.json', consentSchema))?.capMicrousd ?? cap;
    if (!dispatched) {
      const room = await phaseRoom(
        directory,
        'review',
        [],
        cap,
        agreedMicrousd,
        selection,
        options,
        !!existingConsent,
        rereviewBasis
      );
      cap = room.cap;
      if (room.remaining === null) {
        await ui.line('Verification paused before the re-review. Run verify again to continue.');
        await ui.path(directory, 'Saved verification:');
        return EXIT.setup;
      }
    }
    const phaseOptions = {
      ...options,
      report: (message: string) => ui.line(message),
      quietRestore: !!ui.card,
      checkId: draft.id,
      contextRef: draft.context,
      directory,
      evidenceDirectory: directory,
    };
    // go-v2.61: a supplied formalization (no formalizer) shares a provider with no reviewer.
    const sameProvider = reviewer.provider === prior.formalizer?.provider;
    const reviewed = await runStage(
      ui,
      sameProvider
        ? 'Re-reviewing the statement in a fresh session with the same provider…'
        : 'Re-reviewing the statement with an independent provider…',
      () =>
        runVerificationPhase(
          { phase: 'review', rereviewedFrom: prior.id, context, statement },
          reviewLane,
          inputs.extra,
          {
            ...phaseOptions,
            fallback: fallbackLane(reviewLane),
            remainingMicrousd: cap!,
            ...unaskedLeft(options, rereviewBasis, agreedMicrousd, []),
            beforeDispatch: async (dispatchDirectory, previousSpend = 0) => {
              await options.sessionBudget?.admit(Math.max(routeReserveMicrousd, previousSpend), dispatchDirectory);
            },
          }
        ),
      (value) => {
        if (restoredPhase(value)) return { hidden: true };
        if (value.interrupted || value.unsent)
          return { text: 'The statement re-review was interrupted', end: 'cancel' };
        const parsed = verifyReviewStoredOutputSchema.safeParse(value.output);
        return parsed.success
          ? 'Statement re-reviewed · ' +
              providerName(reviewer.provider) +
              ': ' +
              (parsed.data.targetVerdict ?? 'no fidelity review')
          : { text: 'The statement re-review was not usable', end: 'error' };
      }
    );
    const retried = reviewed.earlier ? [reviewed.earlier] : [];
    const refusedSteps = [...reviewed.refused];
    const { provider, mode, modelId, effort } = draft.lanes.proof.profile.model;
    const verdict = verifyReviewStoredOutputSchema.safeParse(reviewed.output);
    let review: NonNullable<VerificationCheck['review']>;
    if (!verdict.success)
      review = {
        ...reviewed.receipt,
        typeSha256: statement.typeSha256,
        verdict: null,
        note: null,
        targetVerdict: null,
        targetNote: null,
        checklist: null,
      };
    else {
      const {
        verdict: reviewVerdict,
        note,
        scopeReview,
        targetVerdict,
        targetNote,
        checklist,
        catalogClaim,
      } = verdict.data;
      review = {
        ...reviewed.receipt,
        typeSha256: statement.typeSha256,
        verdict: reviewVerdict,
        note,
        ...(scopeReview !== undefined && { scopeReview }),
        ...(targetVerdict !== undefined && { targetVerdict, targetNote: targetNote!, checklist: checklist! }),
        // go-v2.52: stored only with a stronger verdict; the reviewer's null for any other verdict is left out.
        ...(catalogClaim && { catalogClaim }),
      };
    }
    const reviewSpend = verificationSpend([...retried.map(({ receipt }) => receipt), review]);
    if (!verdict.success && (reviewSpend === null || (reviewed.interrupted && reviewed.unsent && reviewSpend === 0))) {
      await closeUnusablePhase(directory, 'review', reviewed, options);
      return EXIT.connectivity;
    }
    const reviewApproved = verdict.success && inputs.sourcesAvailable && rereviewMayConfirm(statement, review);
    if (reviewApproved && reviewSpend === null) {
      await ui.line('Verification stopped because provider spend is unavailable.');
      await ui.path(directory, 'Saved verification:');
      return EXIT.setup;
    }
    // The hypotheses a stronger statement drops are the one objection it goes on with: shown too.
    if (verdict.success && (!reviewApproved || !verificationFidelityApproves(statement, review)))
      await showReviewIssues(ui, statement, review);
    let backTranslation: VerifyBackTranslation | undefined;
    let stop: string | null = null;
    let blindCause: BlindCheckCause = null;
    if (reviewApproved) {
      const paid = [
        ...retried.map(({ receipt }) => receipt.spendMicrousd),
        ...refusedSpends(refusedSteps),
        review.spendMicrousd,
      ];
      const room = await phaseRoom(
        directory,
        'backtranslate',
        paid,
        cap,
        agreedMicrousd,
        selection,
        options,
        true,
        rereviewBasis
      );
      cap = room.cap;
      if (room.remaining === null) stop = 'The cap cannot admit the back-translation.';
      else {
        const translated = await backTranslate(
          ui,
          statement,
          context,
          reviewLane,
          resolvedDefinitions,
          { ...phaseOptions, ...unaskedLeft(options, rereviewBasis, agreedMicrousd, paid) },
          room.remaining,
          async (dispatchDirectory, _spent, reserve) => {
            await options.sessionBudget?.admit(
              Math.max(routeReserveMicrousd, reserve, ...paid.map((amount) => amount ?? 0)),
              dispatchDirectory
            );
          },
          Math.max(0, ...paid.map((amount) => amount ?? 0)),
          // #179 W8l: a re-review is offered again from its start rather than resumed, so the judge's stopping point
          // is asked here (on a subscription plainly, on an API key as a raise); --yes stops as before.
          async (translationSpend) => {
            const judge = await phaseRoom(
              directory,
              'backjudge',
              [...paid, ...translationSpend],
              room.cap,
              agreedMicrousd,
              selection,
              options,
              true,
              rereviewBasis
            );
            cap = judge.cap;
            return judge.remaining;
          },
          !!options.blindStops,
          fallbackLane(reviewLane)
        );
        ({ backTranslation } = translated);
        blindCause = translated.cause;
        stop = translated.stopped;
        // A re-review is offered again rather than paused: its retried calls are recorded with it.
        retried.push(...translated.earlier);
        refusedSteps.push(...translated.refused);
        if (backTranslation)
          await showBackTranslation(
            ui,
            review,
            backTranslation,
            rereviewConfirms(statement, review, backTranslation, options.servedRevision)
          );
        if (translated.spendMicrousd === null) {
          await ui.line('Verification stopped because provider spend is unavailable.');
          await ui.path(directory, 'Saved verification:');
          return EXIT.setup;
        }
      }
    }
    const spendMicrousd = verificationSpend([
      ...retried.map(({ receipt }) => receipt),
      review,
      ...backTranslationReceipts(backTranslation),
    ]);
    const confirmed = reviewApproved && rereviewConfirms(statement, review, backTranslation, options.servedRevision);
    // A pass is staged only within its cap: the finish refuses one above it. A rejection keeps its verdict.
    if (stop === null && spendMicrousd !== null && spendMicrousd + refusedSpend(refusedSteps) > cap && confirmed) {
      // As for a passed proof: on a subscription the cap takes what it used.
      if (basisPays(rereviewBasis)) stop = 'The re-review exceeded its ' + usdText(cap) + ' cap.';
      else cap = spendMicrousd + refusedSpend(refusedSteps);
    }
    const approved = confirmed && stop === null;
    if (approved)
      await ui.line('The re-review confirmed the statement of check ' + prior.id + '. Its proof stands unchanged.');
    signal.throwIfAborted();
    const recorded = {
      rereviewedFrom: prior.id,
      estimate: null,
      statement,
      statementExecution: prior.statementExecution,
      capMicrousd: cap,
      elapsedMs: Math.max(0, Date.now() - Date.parse(scope.startedAt)),
      ...(retried.length ? { retriedExecutions: retried } : {}),
      ...(refusedSteps.length ? { refusedSteps } : {}),
      ...(backTranslation && { backTranslation }),
      review,
      checker: null,
      spendMicrousd,
    };
    const outcome = approved
      ? null
      : !verdict.success
        ? {
            status: 'incomplete' as const,
            cause: reviewed.interrupted
              ? 'Interrupted during the review phase.'
              : 'The review phase returned no usable output.',
          }
        : !inputs.sourcesAvailable
          ? {
              status: 'incomplete' as const,
              cause: 'A cited published statement was unavailable for independent review.',
            }
          : stop
            ? { status: 'incomplete' as const, cause: stop }
            : reviewApproved
              ? blindOutcome(review, backTranslation, blindCause)
              : unapprovedOutcome(statement, review, backTranslation, 'failed', ' against the catalog problem');
    const pending = await stageVerificationDelivery(
      directory,
      outcome
        ? {
            ...recorded,
            // An unapproved re-review is never checkpointed.
            unapprovedReview: true,
            status: outcome.status,
            cause: outcome.cause,
            formalizer: { provider, mode, modelId, effort },
            toolchain: null,
            proofExecutions: [],
          }
        : {
            ...recorded,
            status: 'passed',
            cause: null,
            fidelity: rereviewFidelity(statement, review, backTranslation, options.servedRevision),
            inheritedProof: true,
            inheritedChecker: prior.checker,
            formalizer: prior.formalizer,
            toolchain: prior.toolchain,
            proofExecutions: prior.proofExecutions,
          },
      outcome ? inputs.statementFiles : inputs.files
    );
    return deliverVerificationResult(directory, draft, request, pending, leanPath, options);
  }

  // Resume the exact elaborated statement and any paid review before applying new selection rules.
  const fallback = await readVerificationJson(directory, leadFallbackFile, z.object({ reference: z.boolean() }));
  let origin: StatementOrigin = oldCheckpoint?.statement.origin ?? { kind: 'written' };
  if (!oldCheckpoint) {
    if (supplied) origin = { kind: 'supplied', sourceSha256: supplied.sourceSha256, declaration: supplied.declaration };
    else if (!fallback) origin = selectExistingVerificationOrigin(context) ?? origin;
  }
  const reference =
    !oldCheckpoint && !supplied && !context.attempt.problem.standingRecord && fallback?.reference !== false;
  const lead = origin.kind === 'existing' ? origin : reference ? exactVerificationLead(context) : null;
  const existing = lead && (await retainedLead(directory, context, lead, options));
  if (lead && !existing) {
    if (oldCheckpoint || fallback) throw new VerificationDraftError('The saved Lean lead is unavailable.');
    await retainVerificationJson(directory, leadFallbackFile, { reference: false });
    await ui.line('Could not read the existing declaration. Drafting a new statement.');
    origin = { kind: 'written' };
  }
  // Archived model files and pinned library imports stay byte-exact, as do previously frozen originals.
  const cleaned =
    existing &&
    origin.kind === 'existing' &&
    !existing.libraryModule &&
    origin.lead.url.startsWith('https://') &&
    oldCheckpoint?.statement.source.sha256 !== verificationSha256(existing.bytes)
      ? withoutDeclarationLabels(existing.bytes)
      : null;
  if (origin.kind === 'existing') {
    await ui.line('Existing declaration ' + origin.lead.declaration + ' · ' + origin.lead.url, 5000);
    await ui.line('The fidelity of this existing statement is its authors’ claim.');
    if (cleaned?.dropped.length)
      await ui.line('Dropped ' + cleaned.dropped.join(', ') + ' metadata from the staged copy.');
  } else if (existing && !fallback) {
    await ui.line('Using the existing declaration as a reference to draft the claimed result.');
  }
  const execute = {
    ...options,
    report: (message: string) => ui.line(message),
    quietRestore: !!ui.card,
    checkId: draft.id,
    contextRef: draft.context,
    directory,
    evidenceDirectory: directory,
  };
  const { estimate, statement: statementLane, review: reviewLane, proof } = draft.lanes;
  const { provider, mode, modelId, effort } = proof.profile.model;
  // go-v2.61: a supplied proof names no formalizer.
  const formalizerRoute = supplied ? null : { provider, mode, modelId, effort };
  const retriedExecutions: NonNullable<Parameters<typeof stageVerificationDelivery>[1]['retriedExecutions']> = [];
  const retryReceipts = () => retriedExecutions.map(({ receipt }) => receipt);
  // #193: the calls a model declined (HB33: or that ended at the output cap) and another call of their step followed.
  // The cap counts them; the check's receipts and total take them in when it is sent.
  const refusedSteps: RefusedStep[] = [];
  const history = () => ({
    ...(retriedExecutions.length ? { retriedExecutions } : {}),
    ...(refusedSteps.length ? { refusedSteps } : {}),
  });
  const settleEarly = async (
    status: 'failed' | 'incomplete',
    cause: string,
    partial: Partial<
      Pick<
        Parameters<typeof stageVerificationDelivery>[1],
        'estimate' | 'statement' | 'statementExecution' | 'review' | 'toolchain' | 'capMicrousd'
      >
    >,
    files: Parameters<typeof stageVerificationDelivery>[2] = [],
    pauseForCap = false
  ) => {
    const spendMicrousd = verificationSpend([
      ...retryReceipts(),
      partial.estimate ?? null,
      partial.statementExecution ?? null,
      partial.review ?? null,
    ]);
    if (
      pauseForCap &&
      !files.length &&
      !partial.estimate &&
      !partial.statement &&
      !partial.statementExecution &&
      !partial.review
    ) {
      // Consent alone can be resumed, but contains no research to offer for publication.
      await ui.line('Verification paused before any phase ran. Run verify again to continue.');
      return EXIT.setup;
    }
    if (spendMicrousd === null) return null;
    // #193: a declined call was made, so there is something to record even when its fallback was never sent.
    if (!pauseForCap && !files.length && spendMicrousd === 0 && !refusedSteps.length) {
      const receipts = [partial.estimate, partial.statementExecution, partial.review];
      const research = await Promise.all(
        receipts.map((receipt) => receipt && readVerificationPhaseResearch(directory, receipt))
      );
      if (!research.some(Boolean)) return null;
    }
    const pending = await stageVerificationDelivery(
      directory,
      {
        status,
        cause,
        formalizer: formalizerRoute,
        estimate: null,
        statement: null,
        statementExecution: null,
        review: null,
        toolchain: null,
        proofExecutions: [],
        checker: null,
        capMicrousd: verifyDefaultCapMicrousd,
        elapsedMs: Math.max(0, Date.now() - Date.parse(scope.startedAt)),
        ...partial,
        ...history(),
        spendMicrousd,
      },
      files,
      pauseForCap
    );
    if (pauseForCap) {
      await ui.line(verificationCapPauseMessage);
      await ui.path(directory, 'Saved verification:');
      signal.throwIfAborted();
      return EXIT.setup;
    }
    if (signal.aborted) await ui.line('Measured interrupted verification saved as incomplete.');
    signal.throwIfAborted();
    return deliverVerificationResult(directory, draft, request, pending, leanPath, options);
  };
  const settleUnusable = async (
    phase: 'estimate' | 'statement' | 'review',
    result: Awaited<ReturnType<typeof runVerificationPhase>>,
    partial: Parameters<typeof settleEarly>[2],
    files?: Parameters<typeof settleEarly>[3]
  ) => {
    if (result.failure === 'refusal') {
      const stop =
        providerName(result.receipt.route.provider) +
        ' stopped the ' +
        phase +
        ' under its safety policy. Your check and the provider receipt are saved.';
      await ui.line(stop);
      if (result.receipt.spendMicrousd === null) {
        await ui.path(directory, 'Saved verification:');
        return EXIT.connectivity;
      }
      return await settleEarly('incomplete', stop, partial, files);
    }
    if (result.interrupted && result.unsent && result.receipt.spendMicrousd === 0) return null;
    return settleEarly(
      'incomplete',
      result.interrupted
        ? 'Interrupted during the ' + phase + ' phase.'
        : 'The ' + phase + ' phase returned no usable output.',
      partial,
      files
    );
  };
  const existingLean = supplied
    ? []
    : await retainLeanInputs(existing && cleaned ? { ...existing, dropped: cleaned.dropped } : existing);
  const { files: informalProof, omitted } = archive ?? { files: [], omitted: 0 };
  // #92 B5: the notes before the cap prompt are gathered into one card; an early end prints them as lines.
  const pre: CardRow[] = [];
  const preNote = async (row: CardRow) => {
    if (ui.card) pre.push(row);
    else await ui.line(typeof row === 'string' ? row : row.label + ': ' + row.value, 320);
  };
  const flushPre = async (estimateText: string | null) => {
    if (!ui.card) {
      if (estimateText) await ui.line('Estimate: ' + estimateText + '.');
      return;
    }
    const rows: CardRow[] = [
      ...(options.foreign
        ? [
            {
              label: 'Solved by',
              value:
                sanitizeTerminalText(options.foreign.solver, { maxLength: 64 }) + ' · run ' + options.foreign.runNumber,
            },
          ]
        : []),
      supplied
        ? {
            label: 'Formalization',
            value:
              'supplied · ' +
              sanitizeTerminalText(supplied.main.relativePath + ' · ' + supplied.declaration, { maxLength: 200 }),
          }
        : { label: 'Formalizer', value: routeText(proof.profile.model) },
      { label: 'Reviewer', value: routeText(reviewerModel) },
      ...pre,
      ...(estimateText ? [{ label: 'Estimate', value: estimateText, highlight: true }] : []),
    ];
    pre.length = 0;
    await ui.card({
      compact: true,
      tone: 'info',
      subject: 'Lean verification · ' + chosen.attempt.problem.target,
      title: sanitizeTerminalText(chosen.attempt.problem.title, { maxLength: 120 }),
      rows,
    });
  };
  const flushAsLines = async () => {
    for (const row of pre.splice(0)) await ui.line(typeof row === 'string' ? row : row.label + ': ' + row.value, 320);
  };
  // #92 B5: one row says what the informal proof is and whether any archived file was left out.
  const proofFacts = [
    ...(informalProof.length ? ['Saved proof for this result'] : []),
    ...(archive && !informalProof.length && !omitted ? ['none archived for this result'] : []),
    ...(omitted ? ['some archived files were unavailable, unreadable, or too large'] : []),
  ];
  if (proofFacts.length) await preNote({ label: 'Informal proof', value: proofFacts.join('; ') });
  let forecast: NonNullable<z.infer<typeof verificationStatementCheckpoint>['estimate']> | null = null;
  let historyEstimate: string | null = null;
  const retainedConsent = await readVerificationJson(directory, 'consent.json', consentSchema);
  let showRetainedBudget = retainedConsent?.capMicrousd != null;
  const reportResumedBudget = async (cap: number) => {
    if (showRetainedBudget) {
      await ui.line(resumedBudgetMessage(cap, basis));
      showRetainedBudget = false;
    }
  };
  const known = [...entries.filter((entry) => entry.attemptId !== attemptId), latest];
  if (!planning) {
    const history = await verificationObservations(entries, context, proof.profile.model);
    const planned = await runStage(
      ui,
      'Estimating the verification budget…',
      () =>
        runVerificationPhase(
          { phase: 'estimate', context },
          estimate,
          { calibration: history.samples, existingLean, ...(archive ? { informalProof } : {}) },
          {
            ...execute,
            fallback: fallbackLane(estimate),
            remainingMicrousd: verifyDefaultCapMicrousd,
            beforeDispatch: async (directory) => {
              await options.sessionBudget?.admit(routeReserveMicrousd, directory);
            },
          }
        ),
      (value) =>
        restoredPhase(value)
          ? { hidden: true }
          : value.interrupted || value.unsent
            ? { text: 'The estimate was interrupted', end: 'cancel' }
            : verifyEstimateOutputSchema.safeParse(value.output).success
              ? 'Estimate ready · ' + providerName(estimate.profile.model.provider)
              : { text: 'The estimate was not usable', end: 'error' }
    );
    refusedSteps.push(...planned.refused);
    const range = verifyEstimateOutputSchema.safeParse(planned.output);
    if (!range.success) {
      // #92 B5: the setup notes belong before whatever ends the run.
      await flushAsLines();
      const settled = await settleUnusable('estimate', planned, {
        estimate: { ...planned.receipt, output: null },
      });
      if (settled !== null) return settled;
      await closeUnusablePhase(
        directory,
        'estimate',
        planned,
        options,
        'The provider did not return a usable verification estimate.'
      );
      return EXIT.connectivity;
    }
    signal.throwIfAborted();
    if (planned.receipt.spendMicrousd === null) {
      await flushAsLines();
      await ui.line(
        'Verification is paused because provider spend is unavailable. Run verify again to read the saved estimate’s spend.'
      );
      await ui.path(directory, 'Saved verification:');
      return EXIT.setup;
    }
    forecast = { ...planned.receipt, output: range.data };
    if (range.data.blockers.length) {
      const blockers = range.data.blockers;
      const name = 'estimate-details-' + planned.receipt.executionId + '.json';
      try {
        await retainVerificationJson(directory, name, range.data);
        await ui.path(
          path.join(directory, name),
          'Estimate details (' +
            blockers.length +
            (blockers.length === 1 ? ' possible blocker):' : ' possible blockers):')
        );
      } catch {
        for (const blocker of blockers) await ui.line('Possible blocker: ' + blocker, 320);
      }
    }
  } else if (!retainedConsent && !supplied) {
    const { samples } = await verificationObservations(known, context, proof.profile.model, {
      reviewer: reviewerModel,
      origin: origin.kind,
      pin: hostPin,
      readManifest: async (ref) => {
        try {
          return await readArtifactJson(service, receipt, ref, verifyManifestSchema, signal);
        } catch {
          signal.throwIfAborted();
          return null;
        }
      },
    });
    // Owner, 2026-12-20: the time is drawn from comparable checks of any problem, and says so. They are what this
    // machine's run index knows: the account's checks it has read (other machines' included once synced), not
    // necessarily all of them.
    const knownChecks = (count: number) =>
      count + ' comparable check' + (count === 1 ? '' : 's') + ' known on this machine';
    if (samples.length < 3) {
      historyEstimate = 'none yet: ' + knownChecks(samples.length) + ', 3 needed';
    } else {
      const { count, estimate } = typicalVerificationTime(samples);
      historyEstimate = estimate;
      await preNote(
        estimate
          ? `Median provider time in ${knownChecks(count)}, excluding preparation, separate Lean checks and pauses.`
          : `Too few comparable checks known on this machine with complete provider timing (${count} of 3 needed).`
      );
    }
    // Owner, 2026-12-20: a candidate whose published pins cannot be read is left out of the sample, unsaid: like the
    // spend and toolchain counts, it describes the sample, not the check about to start.
  }
  // Owner, 2026-12-20: before a new check is agreed to, this problem's own earlier checks (any model, or a supplied
  // proof), never the account's or the model's. A supplied proof has no estimate, but this line is not one.
  if (!retainedConsent) {
    const earlier = earlierProblemChecks(known, context.attempt.problem.targetId);
    if (earlier.length)
      await preNote({ label: 'Earlier checks of ' + context.attempt.problem.target, value: earlier.join(' · ') });
    // go-v2.66: the hint the service froze into this check, which only its proof rounds read.
    if (context.proofHint)
      await preNote({
        label: 'Hint',
        value: runHintLabel(context.proofHint) + ' · published with the check; only the proof rounds read it',
      });
  }
  if (reviewerModel.mode === 'api_key' && !options.onFrozenStatement)
    await preNote(
      'Independent statement review uses ' +
        providerName(reviewerModel.provider) +
        ' with an API key. Review usage can incur charges on that key.'
    );
  // #179 W8l: the estimate is a time; its spend range stays in the saved estimate.
  const estimateText = forecast?.output
    ? forecast.output.minutes.low + '–' + forecast.output.minutes.high + ' min'
    : historyEstimate;
  await flushPre(estimateText);
  // A redraft goes on under what the first check, already agreed to, left of its cap.
  if (redraftCap !== null && !retainedConsent && basisPays(basis)) await ui.line(stopsAtLine(redraftCap, basis));
  let capMicrousd = retainedConsent
    ? retainedConsent.capMicrousd
    : redraftCap !== null
      ? redraftCap
      : await consent(forecast?.output ?? null, selection.yes, options, forecast?.spendMicrousd ?? 0, basis);
  signal.throwIfAborted();
  await retainVerificationJson(directory, 'consent.json', { capMicrousd });
  if (capMicrousd === null) {
    await retainVerificationJson(directory, 'closed.json', { reason: 'declined' });
    await ui.line('Verification skipped.');
    return EXIT.ok;
  }
  if (retained) await clearVerificationCapPause(directory);
  const agreedMicrousd = capMicrousd;
  const spent: (number | null)[] = forecast ? [...refusedSpends(refusedSteps), forecast.spendMicrousd] : [];
  // #192 W8b: a supplied proof has no statement phase; its review is admitted below.
  const statementRoom = supplied
    ? { cap: capMicrousd, remaining: capMicrousd }
    : await phaseRoom(
        directory,
        'statement',
        spent,
        capMicrousd,
        agreedMicrousd,
        selection,
        options,
        retainedConsent !== null,
        basis,
        origin.kind === 'existing'
          ? oldCheckpoint
            ? phaseSteps.review
            : 'check the existing statement or draft a new one'
          : phaseSteps.statement
      );
  capMicrousd = statementRoom.cap;
  if (statementRoom.remaining === null)
    return (
      (await settleEarly(
        'incomplete',
        'The cap cannot admit the next verification phase.',
        { estimate: forecast, capMicrousd },
        [],
        true
      )) ?? EXIT.setup
    );
  const installation = preparedToolchain ?? (await install(selection, options, { basis }));
  if (!installation) {
    await ui.line('Lean toolchain installation skipped.');
    return EXIT.ok;
  }

  // Check a fresh upstream file before committing to it. Reuse its frozen type on success. A saved
  // checkpoint may already have paid for review and must always reproduce its original statement.
  let upstream: StatementProposal | undefined;
  let preparedLead: Awaited<ReturnType<typeof prepareExistingStatement>> | undefined;
  if (origin.kind === 'existing' && existing) {
    try {
      const candidate = await existingStatementProposal(
        cleaned ? { ...existing, bytes: cleaned.bytes } : existing,
        origin.lead.declaration,
        installation
      );
      if (!oldCheckpoint) {
        preparedLead = await runStage(ui, 'Checking the existing statement with Lean…', () =>
          prepareExistingStatement(directory, previousSources, candidate, installation, signal)
        );
      }
      upstream = candidate;
    } catch (error) {
      signal.throwIfAborted();
      if (
        oldCheckpoint ||
        !(error instanceof VerificationSourceTreeError || error instanceof VerificationDraftError) ||
        (error instanceof VerificationDraftError && error.retryable)
      )
        throw error;
      if (error instanceof VerificationDraftError && error.commands.length)
        await retainVerificationJson(directory, 'statement-diagnostics-' + randomUUID() + '.json', error.commands);
      // A resumed statement call must take the same path even if the source becomes usable later.
      await retainVerificationJson(directory, leadFallbackFile, { reference: true });
      await ui.line('Could not use the existing declaration. Drafting a new statement with it as a reference.');
      origin = { kind: 'written' };
    }
  }
  let proposal: StatementProposal;
  let draftPreparation: VerificationFrozenCheckpoint['draftPreparation'];
  let displayRepair:
    | { cause: string; replacement: boolean; response?: 'submitted' | 'unchanged' | 'none' | 'unconfirmed' | undefined }
    | undefined;
  let statementExecution = null;
  if (supplied) {
    proposal = {
      declaration: supplied.declaration,
      relativePath: supplied.main.relativePath,
      bytes: supplied.main.bytes,
      ...(citedScope && { scope: citedScope }),
    };
  } else if (origin.kind === 'existing' && upstream) {
    proposal = upstream;
  } else {
    // The estimate can omit a large source. The draft still needs the original, bounded lead.
    const references = existingLean.slice();
    if (existing && references[0]?.source === null && references[0].relativePath === existing.relativePath) {
      const source = existing.bytes.toString('utf8');
      options.checkPublicEvidence?.(source);
      references[0] = { ...references[0], source };
    }
    const remainingMicrousd = statementRoom.remaining;
    const drafted = await runStage(
      ui,
      redrafts
        ? 'Redrafting the main Lean statement from the reviewers’ objections…'
        : 'Drafting the main Lean statement…',
      () =>
        runVerificationPhase(
          { phase: 'statement', context },
          statementLane,
          {
            existingLean: references,
            ...(archive ? { informalProof } : {}),
            ...(redrafts && { earlierDraft: redrafts }),
          },
          {
            ...execute,
            fallback: fallbackLane(statementLane),
            statementCheck: { toolchain: installation, sources: previousSources },
            remainingMicrousd,
            ...unaskedLeft(options, basis, agreedMicrousd, spent),
            admittedFloorMicrousd: Math.max(0, ...spent.map((amount) => amount ?? 0)),
            ...(informalProof.length && {
              archivedCitationEditions: () => archivedCitationEditions(informalProof, signal, options.lookup),
            }),
            beforeDispatch: async (directory, previousSpend = 0) => {
              await options.sessionBudget?.admit(
                Math.max(routeReserveMicrousd, previousSpend, forecast?.spendMicrousd ?? 0),
                directory
              );
              await reportResumedBudget(statementRoom.cap);
            },
          }
        ),
      (value) =>
        restoredPhase(value)
          ? { hidden: true }
          : value.interrupted || value.unsent
            ? { text: 'The Lean statement draft was interrupted', end: 'cancel' }
            : verifyStatementOutputSchema.safeParse(value.output).success
              ? 'Lean statement drafted · ' + providerName(statementLane.profile.model.provider)
              : { text: 'The Lean statement draft was not usable', end: 'error' }
    );
    if (drafted.earlier) {
      retriedExecutions.push(drafted.earlier);
      spent.push(drafted.earlier.receipt.spendMicrousd);
    }
    refusedSteps.push(...drafted.refused);
    spent.push(...refusedSpends(drafted.refused));
    statementExecution = drafted.receipt;
    displayRepair = drafted.statementDisplayRepair;
    spent.push(drafted.receipt.spendMicrousd);
    if (drafted.partialStatementDraft) {
      const { draft, cause, replaced } = drafted.partialStatementDraft;
      const lead = replaced
        ? 'A replacement draft is saved without a usable provider result. The first draft was refused. '
        : displayRepair?.response === 'unchanged'
          ? 'The formalizer resubmitted the same undisplayable draft. '
          : displayRepair?.response === 'submitted'
            ? 'The formalizer submitted a replacement, but it could not be used. '
            : displayRepair?.response === 'none'
              ? 'The formalizer submitted no replacement after the display refusal. '
              : displayRepair
                ? 'No replacement submission could be confirmed after the display refusal. '
                : '';
      const failure = drafted.failure ? ' Provider execution: ' + drafted.failure.replaceAll('_', ' ') + '.' : '';
      await ui.line(lead + cause + failure);
      const staged = options.onFrozenStatement
        ? null
        : await settleEarly(
            'incomplete',
            lead + cause + failure,
            { estimate: forecast, statementExecution, capMicrousd, toolchain: installation.evidence },
            reviewedStatementFiles(Buffer.from(draft.source), previousSources, installation.pin),
            true
          );
      if (staged !== null) return staged;
      if (drafted.receipt.spendMicrousd === null)
        await ui.line(
          'Provider spend is unavailable. Run verify again to reconcile it before publishing the saved draft.'
        );
      await ui.path(directory, 'Saved verification:');
      signal.throwIfAborted();
      return EXIT.setup;
    }
    const output = verifyStatementOutputSchema.safeParse(drafted.output);
    if (!output.success) {
      const settled = await settleUnusable('statement', drafted, {
        estimate: forecast,
        statementExecution,
        capMicrousd,
      });
      if (settled !== null) return settled;
      await closeUnusablePhase(
        directory,
        'statement',
        drafted,
        options,
        'The provider did not return a usable Lean draft.'
      );
      return EXIT.connectivity;
    }
    signal.throwIfAborted();
    proposal = generatedStatementProposal(output.data);
    const submitted = Buffer.from(output.data.source);
    // A checkpoint predating module preparation was frozen from the submitted bytes. A crash can also leave
    // statement.lean published just before statement.json. Never change either historical choice on resume.
    let legacy = !!oldCheckpoint && !oldCheckpoint.draftPreparation;
    if (retained && !oldCheckpoint && !submitted.equals(proposal.bytes)) {
      const limit = Math.max(submitted.length, proposal.bytes.length);
      const kept = await settlePublishedFile(directory, 'statement.lean')
        .then(() => readPrivateBytes(directory, 'statement.lean', limit))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
      legacy = kept?.equals(submitted) ?? false;
      if (kept && !legacy && !kept.equals(proposal.bytes))
        throw new VerificationDraftError('The retained Lean statement differs from the submitted draft.');
    }
    if (legacy) proposal.bytes = submitted;
    else draftPreparation = { converter: moduleConversion, submittedSourceSha256: verificationSha256(submitted) };
  }

  // A statement-only run stops after local freezing. It needs settled spend within
  // the approved cap, including equality, and never admits a reviewer dispatch.
  const draftSpend = verificationSpend([...retryReceipts(), forecast, statementExecution]);
  const draftTotal = (draftSpend ?? 0) + refusedSpend(refusedSteps);
  if (options.onFrozenStatement && (draftSpend === null || draftTotal > capMicrousd)) {
    await ui.line(
      draftSpend === null
        ? 'Statement spend is unavailable.'
        : shownCause('The statement exceeded its verification cap.', basisPays(basis))
    );
    await ui.path(directory, 'Saved verification:');
    return EXIT.setup;
  }
  const reviewRoom = options.onFrozenStatement
    ? { cap: capMicrousd, remaining: capMicrousd - draftTotal }
    : await phaseRoom(
        directory,
        'review',
        spent,
        capMicrousd,
        agreedMicrousd,
        selection,
        options,
        retained !== undefined,
        basis
      );
  capMicrousd = reviewRoom.cap;
  if (reviewRoom.remaining === null)
    return (
      (await settleEarly(
        'incomplete',
        'The cap cannot admit statement review.',
        {
          estimate: forecast,
          statementExecution,
          capMicrousd,
          toolchain: installation.evidence,
        },
        reviewedStatementFiles(proposal.bytes, previousSources, installation.pin, suppliedFiles),
        true
      )) ?? EXIT.setup
    );
  signal.throwIfAborted();
  const failDraft = async (
    cause: string,
    captured: readonly VerificationSource[],
    diagnostics?: Buffer,
    status: 'failed' | 'incomplete' = 'failed',
    pause = false
  ) => {
    const files = reviewedStatementFiles(proposal.bytes, captured, installation.pin, suppliedFiles);
    if (diagnostics)
      files.push({ relativePath: 'evidence/build.log', bytes: diagnostics, sha256: verificationSha256(diagnostics) });
    return settleEarly(
      status,
      cause,
      {
        estimate: forecast,
        statementExecution,
        capMicrousd: reviewRoom.cap,
        toolchain: installation.evidence,
      },
      files,
      pause
    );
  };
  const savedProject = path.join(directory, oldCheckpoint?.projectDirectory ?? 'statement-project');
  let staged: Awaited<ReturnType<typeof stageVerificationStatement>>;
  try {
    staged = oldCheckpoint
      ? {
          staging: savedProject,
          relativePath: oldCheckpoint.frozen.relativePath,
          sources: await captureVerificationSources(savedProject),
        }
      : (preparedLead?.staged ?? (await stageVerificationStatement(directory, previousSources, proposal)));
  } catch (error) {
    if (!signal.aborted && !oldCheckpoint && error instanceof VerificationSourceTreeError) {
      const settled = await failDraft(error.message, []);
      if (settled !== null) return settled;
      await retainVerificationJson(directory, 'closed.json', { reason: 'invalid draft project' });
    }
    throw error;
  }
  const { staging, relativePath, sources } = staged;
  if (supplied && relativePath !== supplied.main.relativePath)
    throw new VerificationDraftError('The supplied main file could not be staged under its own name.');
  if (
    oldCheckpoint &&
    canonicalTransportJson(verificationInventory(sources)) !== canonicalTransportJson(oldCheckpoint.sources)
  )
    throw new VerificationDraftError('The retained Lean draft project changed.');
  // A draft with no review that can never be presented for approval stops the same way on every run. Its saved
  // work is staged like a cap pause, so an interactive verify can continue, publish it as incomplete or set
  // it aside. Nothing is approved and no provider is called. The statement-only check stages nothing.
  const pauseUndisplayable = async (
    lead: string,
    diagnostics?: Buffer,
    cause = 'The complete Lean type cannot be displayed within the statement limit.'
  ) => {
    const report = displayRepair?.replacement
      ? 'The formalizer submitted a replacement, but it cannot be displayed either.'
      : lead;
    await ui.line(report + ' ' + cause);
    const staged = options.onFrozenStatement ? null : await failDraft(cause, sources, diagnostics, 'incomplete', true);
    if (staged !== null) return staged;
    await ui.line('Its source and receipts are saved. Run verify interactively to start a separate statement.');
    await ui.path(directory, 'Saved verification:');
    return EXIT.setup;
  };
  let observation: Awaited<ReturnType<typeof freezeVerificationType>>;
  const format = verificationAuditFormat(oldCheckpoint?.frozen);
  const historicalFormat = historicalCheckpoint && verificationAuditFormat(historicalCheckpoint.frozen);
  const historicalAttempt =
    historicalCheckpoint && (historicalFormat === 'legacy' || historicalFormat === 'compact')
      ? await historicalReviewAttempt(directory)
      : null;
  const previousReview = historicalAttempt?.started ? historicalAttempt.directory : null;
  let upgraded = !!upgradedCheckpoint;
  let retireReview = false;
  let retireCause = 'The historical review used a different statement display. Its usage and source are retained.';
  const unshownCharacters = 'The complete Lean type contains characters a terminal cannot show verbatim.';
  let stopCause: string | undefined;
  let stopCommands: VerificationDraftError['commands'] = [];
  // Existing files were checked above. Saved statements reproduce the exact original warning policy.
  const checkDraftWarnings = !oldCheckpoint && origin.kind === 'written';
  try {
    // #192 W8b: a new supplied check keeps the statement its local check froze from these exact bytes; a resumed one
    // freezes it again, under the final check's source audit.
    const frozenBefore = oldCheckpoint ? null : (preflight ?? preparedLead?.observation);
    const observed =
      frozenBefore ??
      (await runStage(
        ui,
        supplied ? 'Checking the supplied statement with Lean…' : 'Checking the drafted statement with Lean…',
        () =>
          withVerificationDraft(
            {
              leanPath: staging,
              scratchRoot: directory,
              toolchain: installation,
              signal,
              citedBinders: (oldCheckpoint ? oldCheckpoint.statement.scope : proposal.scope)?.hypotheses.map(
                (item) => item.binders
              ),
              suppliedSource: !!supplied,
              checkDraftRestatement: origin.kind === 'written',
              ...(checkDraftWarnings && { statementWarnings: 'draft' as const }),
            },
            proposal.declaration,
            relativePath,
            proposal.libraryModule,
            async (freeze, display) => {
              let result = await freeze(format);
              if (oldCheckpoint && (format === 'legacy' || format === 'compact')) {
                if (canonicalTransportJson(oldCheckpoint.frozen) !== canonicalTransportJson(result.frozen))
                  throw new VerificationDraftError(
                    'The retained Lean statement no longer matches its source and printer.'
                  );
                if (savedReview && !previousReview)
                  throw new VerificationSourceTreeError('The historical review dispatch could not be reconciled.');
                const complete = <T>(reading: Promise<T>) =>
                  reading.catch((error: unknown) => {
                    if (!(error instanceof VerificationDisplayLimitError) || signal.aborted) throw error;
                    stopCause = error.message;
                    stopCommands = error.commands;
                    return null;
                  });
                const shown = oldCheckpoint.frozen.elaboratedType;
                if (previousReview) {
                  // Compare both complete printer layouts before retiring a review bound to the historical bytes.
                  // Only the display is read: the review keeps its own representation and hashes.
                  if ((await complete(display())) !== shown && (await complete(display(true))) !== shown)
                    retireReview = true;
                } else {
                  // An unchanged complete display keeps the saved draft and its own representation. Only a
                  // display that needs upgrading needs a new expression table.
                  const text = await complete(display());
                  if (text === shown) return result;
                  const full = await complete(freeze(text === null ? 'preferred' : 'qualified'));
                  if (!full) return null;
                  result = full;
                  upgraded = true;
                }
              }
              return result;
            }
          )
      ));
    if (!observed) {
      let diagnostics: Buffer | undefined;
      if (stopCommands.length) {
        const name = 'statement-diagnostics-' + randomUUID() + '.json';
        await retainVerificationJson(directory, name, stopCommands);
        await ui.path(path.join(directory, name), 'Lean diagnostics:');
        diagnostics = Buffer.from(canonicalTransportJson(stopCommands) + '\n');
      }
      return pauseUndisplayable('The saved draft cannot be presented for a first approval.', diagnostics, stopCause);
    }
    // The saved statement is the inspectable approval record. Its qualified rendering
    // must still be readable verbatim, including when opened in a terminal. An existing
    // qualified checkpoint passed this check when it was frozen.
    if (
      (!oldCheckpoint || format === 'legacy' || format === 'compact') &&
      !terminalShowsVerbatim(observed.frozen.elaboratedType)
    ) {
      if (!previousReview)
        return pauseUndisplayable(
          'The statement elaborated, but it cannot be presented for approval.',
          undefined,
          unshownCharacters
        );
      // A review that already ran is reconciled for its spend and never approves this display.
      retireReview = true;
      retireCause = unshownCharacters + ' The historical review’s usage and source are retained.';
    }
    observation = observed;
  } catch (error) {
    if (error instanceof VerificationDraftError) {
      if (error instanceof VerificationWarningsError && !signal.aborted) {
        await ui.line('Lean warnings in the statement that the final proof build refuses:');
        for (const line of statementWarningLines(error.warnings)) await ui.line(line);
        await ui.line('The statement was not sent for review or proof.');
        if (origin.kind === 'written')
          await ui.line(
            'Run ' +
              commandName +
              ' verify ' +
              ((await options.attemptSelector?.()) ?? chosen.attempt.attemptId) +
              (options.redo ? ' --again' : '') +
              ' to draft a new statement.'
          );
      }
      if (error.commands.length) {
        const name = 'statement-diagnostics-' + randomUUID() + '.json';
        await retainVerificationJson(directory, name, error.commands);
        await ui.path(path.join(directory, name), 'Lean diagnostics:');
      }
      // A saved checkpoint may already have a paid review. A failed local reproduction cannot settle its cost.
      if (oldCheckpoint && !signal.aborted) {
        await ui.line(
          'The saved statement could not be reproduced: ' + error.message + ' Its review and usage remain pending.'
        );
        await ui.path(directory, 'Saved verification:');
        return EXIT.setup;
      }
      const diagnostics = error.commands.length
        ? Buffer.from(canonicalTransportJson(error.commands) + '\n')
        : undefined;
      // The statement elaborated and only its approval display is unavailable. That is not a failed draft.
      if (error instanceof VerificationDisplayLimitError && !signal.aborted)
        return pauseUndisplayable(
          'The statement elaborated, but it cannot be presented for approval.',
          diagnostics,
          error.message
        );
      if (!signal.aborted && !error.retryable) {
        const outcome = error.commands.at(-1)?.outcome;
        const settled = await failDraft(
          error.message,
          sources,
          diagnostics,
          outcome === 'timeout' || outcome === 'oom' ? 'incomplete' : 'failed'
        );
        if (settled !== null) return settled;
        await retainVerificationJson(directory, 'closed.json', { reason: 'draft failed to elaborate' });
      }
    }
    throw error;
  }
  const { frozen, source, typeRepresentation, restatementIssue, libraryDefinitions } = observation;
  if (!source.equals(proposal.bytes) || !sameVerificationSources(sources, await captureVerificationSources(staging))) {
    await ui.line('The Lean snapshot changed during statement preparation.');
    return EXIT.setup;
  }

  await publishImmutable(directory, 'statement.lean', source);
  // The review input uses a local content ID. Publication will bind these same bytes to its scoped server artifact.
  const claimScope = oldCheckpoint ? oldCheckpoint.statement.scope : proposal.scope;
  const parsedStatement = verifyStatementEvidenceSchema.safeParse({
    ...(claimScope !== undefined && { scope: claimScope }),
    declaration: frozen.declaration,
    relativePath: frozen.relativePath,
    elaboratedType: frozen.elaboratedType,
    typeSha256: frozen.typeSha256,
    source: {
      id: oldCheckpoint?.statement.source.id ?? draft.id,
      sha256: verificationSha256(source),
      byteLength: source.byteLength,
    },
    origin,
  });
  if (!parsedStatement.success) {
    const settled = await failDraft(
      'The exact Lean type or source cannot be represented as a verification statement.',
      sources
    );
    if (settled !== null) return settled;
    await retainVerificationJson(directory, 'closed.json', { reason: 'unrepresentable draft statement' });
    throw new VerificationDraftError(
      'The exact Lean type or source cannot be represented as a verification statement.'
    );
  }
  const statement = parsedStatement.data;
  // go-v2.43 (VF2): an approval needs the blind back-translation, which is sent every project definition the type uses.
  // A statement whose definitions cannot all be sent can never be approved, so no review is paid for.
  // #179 (CH-55329): and the pinned library's predicates it uses, after them, so the translation reads what they mean.
  const resolvedDefinitions =
    preparedLead?.definitions ??
    withLibraryDefinitions(stagedBackTranslationDefinitions(sources, typeRepresentation, frozen), libraryDefinitions);
  const reviewRoot = upgraded ? path.join(directory, 'qualified-review') : directory;
  // A statement-only run pays for no review. If resumed for review, it must pass extraction first as well.
  // A review already started must still be reconciled, including its spend, without paying for a new one.
  if (restatementIssue && options.onFrozenStatement) {
    await ui.line(restatementIssue);
    return EXIT.setup;
  }
  const unsendable = (!!restatementIssue || !resolvedDefinitions.complete) && !options.onFrozenStatement;
  if (
    unsendable &&
    !previousReview &&
    !savedReview &&
    (!oldCheckpoint || !(await historicalReviewAttempt(reviewRoot)).started)
  ) {
    const cause = restatementIssue ?? backTranslationFailure(resolvedDefinitions);
    const settled = await failDraft(cause, sources);
    if (settled !== null) return settled;
    await retainVerificationJson(directory, 'closed.json', {
      reason: restatementIssue ? 'project inductive' : 'unsendable definitions',
    });
    throw new VerificationDraftError(cause);
  }
  const checkpoint = {
    ...(draftPreparation && { draftPreparation }),
    ...(oldCheckpoint
      ? oldCheckpoint.projectDirectory
        ? { projectDirectory: oldCheckpoint.projectDirectory }
        : {}
      : { projectDirectory: path.basename(staging) }),
    frozen,
    statement,
    statementExecution,
    estimate: forecast,
    capMicrousd: oldCheckpoint?.capMicrousd ?? capMicrousd,
    toolchain: installation.evidence,
    sources: verificationInventory(sources),
  };
  if (upgraded && historicalCheckpoint) {
    const original = {
      ...checkpoint,
      frozen: historicalCheckpoint.frozen,
      statement: {
        ...checkpoint.statement,
        elaboratedType: historicalCheckpoint.frozen.elaboratedType,
        typeSha256: historicalCheckpoint.frozen.typeSha256,
      },
    };
    if (canonicalTransportJson(original) !== canonicalTransportJson(historicalCheckpoint))
      throw new VerificationDraftError('The upgraded statement does not match the original draft records.');
  }
  await retainVerificationJson(directory, upgraded ? 'statement-qualified.json' : 'statement.json', checkpoint);
  if (options.onFrozenStatement) {
    if (retireReview) {
      await ui.line(
        'This saved historical review requires normal verify to reconcile it. The statement-only check stopped.'
      );
      return EXIT.setup;
    }
    options.onFrozenStatement(checkpoint, context);
    return EXIT.ok;
  }
  const receiptsBeforeReview = verificationSpend([...retryReceipts(), checkpoint.estimate, statementExecution]);
  if (receiptsBeforeReview === null) return EXIT.setup;
  const spentBeforeReview = receiptsBeforeReview + refusedSpend(refusedSteps);
  if (upgraded) await fs.mkdir(reviewRoot, { recursive: true, mode: 0o700 });
  const historicalCap =
    historicalAttempt && historicalAttempt.directory !== directory
      ? await readVerificationJson(historicalAttempt.directory, 'cap.json', consentSchema)
      : null;
  const reviewAttempt = previousReview
    ? { directory: previousReview, cap: historicalCap?.capMicrousd ?? capMicrousd }
    : reviewerModel.mode === 'api_key'
      ? await apiReviewRoom(
          reviewRoot,
          historicalCap?.capMicrousd ?? capMicrousd,
          spentBeforeReview,
          selection,
          options
        )
      : { directory: reviewRoot, cap: capMicrousd };
  const pauseApiReview = (cap: number) =>
    settleEarly(
      'incomplete',
      'The cap cannot admit the API-key statement review.',
      {
        estimate: checkpoint.estimate,
        statement,
        statementExecution,
        toolchain: installation.evidence,
        capMicrousd: cap,
      },
      reviewedStatementFiles(source, sources, installation.pin, suppliedFiles),
      true
    );
  if ('paused' in reviewAttempt && reviewAttempt.paused) return (await pauseApiReview(reviewAttempt.cap)) ?? EXIT.setup;
  capMicrousd = reviewAttempt.cap;
  const reviewer = reviewLane.profile.model;
  // go-v2.61: a supplied formalization shares a provider with no reviewer.
  const sameProvider = !supplied && reviewer.provider === proof.profile.model.provider;
  const reviewLabel = previousReview
    ? 'Reconciling the saved statement review…'
    : sameProvider
      ? 'Reviewing the statement in a fresh session with the same provider…'
      : 'Reviewing the statement with an independent provider…';
  const hypotheses = statement.scope?.hypotheses ?? [];
  const retainedCitations = hypotheses.length
    ? await readVerificationJson(reviewRoot, 'cited-sources.json', citationSources)
    : null;
  const { citations, unavailable, retryMessage, transient } = retainedCitations
    ? { citations: retainedCitations, unavailable: null, retryMessage: null, transient: false }
    : await readCitationSources(hypotheses, signal, options.lookup);
  if (hypotheses.length) {
    if (
      citations.length !== hypotheses.length ||
      !citations.every((item, i) => item.citationUrl === hypotheses[i]!.url)
    )
      throw new VerificationSourceTreeError('The retained source list differs from the proposed citations.');
    if (
      retainedCitations &&
      citations.some((item, i) => item.source && !citationEditionMatches(hypotheses[i]!, item.source.url))
    ) {
      throw new VerificationSourceTreeError(
        'The saved citation evidence does not identify the edition in this draft. Set the verification aside to start a new check.'
      );
    }
    // A transient lookup failure can be retried from the frozen draft. No review request or immutable citation record
    // exists yet. A cited edition that cannot be read at all (refused, missing, no such statement) is final: the
    // review goes ahead without it, and the check is labelled as resting on it (go-v2.57).
    if (
      !previousReview &&
      !retainedCitations &&
      (transient || (!unavailable && citations.some((item) => !item.source)))
    ) {
      await ui.line(
        retryMessage ??
          'Verification paused before review because a cited published statement could not be read. Run verify again to retry.'
      );
      await ui.path(directory, 'Saved verification:');
      return EXIT.setup;
    }
    if (unavailable) await ui.line(unavailable + ' The review goes ahead without it.');
    options.checkPublicEvidence?.(JSON.stringify(citations));
    await retainVerificationJson(reviewRoot, 'cited-sources.json', citations);
  }
  let reviewCap = reviewAttempt.cap;
  const reviewed = await runStage(
    ui,
    reviewLabel,
    () =>
      runVerificationPhase(
        { phase: 'review', context, statement },
        reviewLane,
        {
          typeRepresentation,
          ...(citations.length && { citationSources: citations }),
          ...(statement.scope && archive ? { informalProof } : {}),
          ...(frozen.typeRepresentationFormat ? { typeRepresentationFormat: frozen.typeRepresentationFormat } : {}),
        },
        {
          ...execute,
          fallback: fallbackLane(reviewLane),
          directory: reviewAttempt.directory,
          recoverOnly: !!previousReview || unsendable,
          ...(reviewer.mode === 'api_key' && {
            apiRetryRoom: async (root: string, paid: number) => {
              const spent = spentBeforeReview + paid;
              const choice = await apiReviewRoom(
                root,
                reviewCap,
                spent,
                previousReview ? { ...selection, yes: true } : selection,
                options
              );
              reviewCap = choice.cap;
              return { directory: choice.directory, remainingMicrousd: Math.max(0, choice.cap - spent) };
            },
          }),
          remainingMicrousd: reviewCap - spentBeforeReview,
          ...unaskedLeft(options, basis, agreedMicrousd, [spentBeforeReview]),
          admittedFloorMicrousd: Math.max(
            0,
            ...retryReceipts().map(({ spendMicrousd }) => spendMicrousd),
            ...refusedSpends(refusedSteps),
            checkpoint.estimate?.spendMicrousd ?? 0,
            statementExecution?.spendMicrousd ?? 0
          ),
          beforeDispatch: async (directory, previousSpend = 0) => {
            await options.sessionBudget?.admit(
              Math.max(
                routeReserveMicrousd,
                previousSpend,
                ...retryReceipts().map((receipt) => receipt.spendMicrousd),
                checkpoint.estimate?.spendMicrousd ?? 0,
                statementExecution?.spendMicrousd ?? 0
              ),
              directory
            );
            await reportResumedBudget(reviewCap);
          },
        }
      ),
    (value) => {
      const parsed = verifyReviewStoredOutputSchema.safeParse(value.output);
      if (restoredPhase(value)) return { hidden: true };
      if (value.interrupted || value.unsent) return { text: 'The statement review was interrupted', end: 'cancel' };
      return parsed.success
        ? 'Statement reviewed · ' +
            providerName(reviewer.provider) +
            ': ' +
            (parsed.data.verdict === 'matches'
              ? statement.scope
                ? 'did not review the proposed scope'
                : 'matches the claim'
              : parsed.data.verdict.replaceAll('_', ' '))
        : { text: 'The statement review was not usable', end: 'error' };
    }
  );
  capMicrousd = reviewCap;
  if (reviewed.earlier) retriedExecutions.push(reviewed.earlier);
  refusedSteps.push(...reviewed.refused);
  const verdict = verifyReviewStoredOutputSchema.safeParse(reviewed.output);
  // #92 B5: the reviewed Lean statement on screen, up to 15 lines; the checkpoint file holds all of it.
  // go-v2.57: every completed review goes on to the proof, so its statement is shown whatever the review found.
  if (
    verdict.success &&
    verificationHasFidelity({
      ...reviewed.receipt,
      ...verdict.data,
      catalogClaim: verdict.data.catalogClaim ?? undefined,
      typeSha256: frozen.typeSha256,
    })
  ) {
    if (statement.scope)
      for (const row of verificationScopeDetails(statement.scope, false)) await ui.line(row.label + ': ' + row.value);
    const readable = readableVerificationStatement(source, frozen.declaration, frozen.elaboratedType);
    const typeLines = (
      terminalShowsVerbatim(readable)
        ? readable
        : sanitizeTerminalText(readable, { multiline: true, maxLength: readable.length })
    ).split('\n');
    await ui.line('Lean statement ' + frozen.declaration + ':');
    await ui.exact(typeLines.slice(0, 15).join('\n'));
    if (typeLines.length > 15 && readable !== frozen.elaboratedType) {
      await ui.line('(' + (typeLines.length - 15) + ' more lines in the approved source)');
      await ui.path(path.join(directory, 'statement.lean'), 'Approved source:');
    }
    if (typeLines.length > 15 && readable === frozen.elaboratedType)
      await ui.line(
        '(' +
          (typeLines.length - 15) +
          (frozen.instanceElision
            ? ' more lines in the Lean type with placeholders)'
            : ' more lines in the expanded Lean type)')
      );
    const expanded = 'checked-type-' + verificationSha256(frozen.elaboratedType) + '.txt';
    await publishImmutable(directory, expanded, Buffer.from(frozen.elaboratedType));
    if (frozen.instanceElision)
      await ui.line(frozen.instanceElision.elided + ' canonical instance arguments are shown as placeholders.');
    await ui.path(
      path.join(directory, expanded),
      frozen.instanceElision ? 'Lean type with instance placeholders:' : 'Full expanded Lean type:'
    );
  }
  // The reviewed statement stays findable whatever the review said.
  await ui.path(path.join(directory, upgraded ? 'statement-qualified.json' : 'statement.json'), 'Full statement:');
  if (!verdict.success) {
    if (reviewed.failure === 'insufficient cap' && reviewed.recommendedMicrousd) {
      await ui.line('Paused at the stop on your API key before the API-key statement review.');
      return (await pauseApiReview(capMicrousd)) ?? EXIT.setup;
    }
    const settled = await settleUnusable(
      'review',
      reviewed,
      {
        estimate: checkpoint.estimate,
        statement,
        statementExecution,
        toolchain: installation.evidence,
        capMicrousd,
        // go-v2.42: a review with no verdict carries no fidelity review either.
        review: {
          ...reviewed.receipt,
          typeSha256: frozen.typeSha256,
          verdict: null,
          note: null,
          targetVerdict: null,
          targetNote: null,
          checklist: null,
        },
      },
      reviewedStatementFiles(source, sources, installation.pin, suppliedFiles)
    );
    if (settled !== null) return settled;
    await closeUnusablePhase(
      directory,
      'review',
      reviewed,
      options,
      'Statement review did not return a usable verdict. Verification stopped before proof.'
    );
    return EXIT.connectivity;
  }
  signal.throwIfAborted();
  const {
    verdict: reviewVerdict,
    note,
    scopeReview,
    targetVerdict,
    targetNote,
    checklist,
    catalogClaim,
  } = verdict.data;
  const review = {
    ...reviewed.receipt,
    typeSha256: frozen.typeSha256,
    verdict: reviewVerdict,
    note,
    ...(scopeReview !== undefined && { scopeReview }),
    // go-v2.42 (VF): the fidelity review against the catalog problem, stored with the review.
    ...(targetVerdict !== undefined && { targetVerdict, targetNote: targetNote!, checklist: checklist! }),
    // go-v2.52: stored only with a stronger verdict; the reviewer's null for any other verdict is left out.
    ...(catalogClaim && { catalogClaim }),
  };
  const unread = unreadCitations(statement, citations);
  // go-v2.57 (Lean is the gate): a completed review with its fidelity review goes on to the back-translation and the
  // proof whatever it found. Its verdicts, and the judge's, become the check's fidelity label; only Lean can fail it.
  const reviewApproved = verificationHasFidelity(review);
  if (!verificationFidelityApproves(statement, review) || unread.length) await showReviewIssues(ui, statement, review);
  if (reviewApproved && review.spendMicrousd === null) {
    await ui.line('Verification stopped because provider spend is unavailable.');
    await ui.path(directory, 'Saved verification:');
    return EXIT.setup;
  }
  await retainVerificationJson(directory, 'review.json', { review, sameProvider });
  let backTranslation: VerifyBackTranslation | undefined;
  // An older client may already have paid for review or translation. Recover that evidence,
  // but never admit another provider call on a statement Lean cannot restate.
  const premiseStop = reviewApproved ? refusedPremises(statement, review) : null;
  let backTranslationStop: string | null = restatementIssue ?? premiseStop;
  // #179: why the blind check gave no verdict in this run, where it was seen.
  let blindCause: BlindCheckCause = null;
  if (
    reviewApproved &&
    !retireReview &&
    !premiseStop &&
    (!restatementIssue || (await translationStarted(reviewAttempt.directory, 'backtranslate', directory)))
  ) {
    const paid = [
      ...refusedSpends(refusedSteps),
      ...[...retryReceipts(), checkpoint.estimate, statementExecution, review].flatMap((receipt) =>
        receipt ? [receipt.spendMicrousd] : []
      ),
    ];
    const room = await phaseRoom(
      reviewAttempt.directory,
      'backtranslate',
      paid,
      capMicrousd,
      agreedMicrousd,
      selection,
      options,
      retained !== undefined,
      basis
    );
    capMicrousd = room.cap;
    // go-v2.43 (VF2): a fresh run keeps the paid draft and its approving review for a later run that raises the cap.
    // A resumed run has had its chance to raise it (under --yes it cannot), so it settles incomplete as before.
    if (room.remaining === null && retained === undefined) {
      await ui.line(
        shownCause(
          'The cap cannot admit the back-translation. The approved review is saved: run verify again to raise the cap and continue.',
          basisPays(basis)
        )
      );
      await ui.path(directory, 'Saved verification:');
      return EXIT.setup;
    }
    if (room.remaining === null) backTranslationStop = 'The cap cannot admit the back-translation.';
    else {
      const translated = await backTranslate(
        ui,
        statement,
        context,
        reviewLane,
        resolvedDefinitions,
        {
          ...execute,
          directory: reviewAttempt.directory,
          recoverOnly: !!restatementIssue,
          ...unaskedLeft(options, basis, agreedMicrousd, paid),
        },
        room.remaining,
        async (dispatchDirectory, _spent, reserve) => {
          await options.sessionBudget?.admit(
            Math.max(routeReserveMicrousd, reserve, ...paid.map((amount) => amount ?? 0)),
            dispatchDirectory
          );
          await reportResumedBudget(capMicrousd ?? room.cap);
        },
        Math.max(0, ...paid.map((amount) => amount ?? 0)),
        // A resumed run may raise the cap for the judge, under its own consent record; a fresh one pauses instead.
        async (translationSpend) => {
          const judge = await phaseRoom(
            reviewAttempt.directory,
            'backjudge',
            [...paid, ...translationSpend],
            room.cap,
            agreedMicrousd,
            selection,
            options,
            retained !== undefined,
            basis
          );
          capMicrousd = judge.cap;
          return judge.remaining;
        },
        !!options.blindStops,
        fallbackLane(reviewLane)
      );
      ({ backTranslation } = translated);
      blindCause = restatementIssue ? null : translated.cause;
      backTranslationStop = restatementIssue ?? translated.stopped;
      retriedExecutions.push(...translated.earlier);
      refusedSteps.push(...translated.refused);
      if (backTranslation && !translated.paused) await showBackTranslation(ui, review, backTranslation);
      if (translated.spendMicrousd === null) {
        await ui.line('Verification stopped because provider spend is unavailable.');
        await ui.path(directory, 'Saved verification:');
        return EXIT.setup;
      }
      // go-v2.43 (VF2): an unsent call keeps the paid draft and its approving review for the next run, as an
      // interrupted review does. So does a judge the cap cannot admit, on a fresh run; a resumed one settles.
      if (translated.paused && (!translated.stopped || retained === undefined)) {
        await ui.line(
          shownCause(
            translated.paused +
              (translated.stopped
                ? ' The approved review and the back-translation are saved: run verify again to raise the cap and continue.'
                : ' Its evidence and the approved review are saved: run verify again to continue.'),
            basisPays(basis)
          )
        );
        await ui.path(directory, 'Saved verification:');
        return EXIT.setup;
      }
    }
  }
  const fidelity: Fidelity | null =
    reviewApproved && backTranslation
      ? statementFidelity(statement, review, backTranslation, unread, options.servedRevision)
      : null;
  // go-v2.57: the service finishes a labelled check only with the phase evidence of each back-translation receipt; a
  // missing file (a lost saved phase) stops the check here, before a proof it could not deliver is paid for.
  if (fidelity && backTranslationStop === null) {
    const missing = await missingBackTranslationEvidence(directory, { backTranslation, fidelity });
    if (missing) backTranslationStop = 'The saved back-translation evidence (' + missing + ') is missing.';
  }
  const approved = !!fidelity && backTranslationStop === null;
  if (approved)
    await ui.line(
      fidelityLine(fidelity.label, review, backTranslation, unread, statement, 'Statement fidelity', blindCause),
      320
    );
  // Owner, 2026-12-21: a statement both checks call different is not proved unasked. Its first draft is redrafted once
  // from their objections; a redraft (or an existing statement, which is not drafted) that is still different needs the
  // participant's word, and stops under --yes. A supplied proof is already written, so its check goes on to Lean.
  const different =
    approved &&
    !supplied &&
    !options.onStatementCheckpoint &&
    !options.verificationStatementSpike &&
    bothFoundDifferent({ review, backTranslation: backTranslation! });
  let next: Redraft | null = null;
  let declinedDifferent = false;
  if (different) {
    const billed = [
      ...refusedSpends(refusedSteps),
      ...[
        ...retryReceipts(),
        checkpoint.estimate,
        statementExecution,
        review,
        ...backTranslationReceipts(backTranslation),
      ].flatMap((item) => (item ? [item.spendMicrousd] : [])),
    ];
    // A redraft is a whole second check: with less than a call's room left it would stop halfway, so it is not started.
    const left =
      !redrafts && statement.origin.kind === 'written'
        ? await remainingVerificationSpend(billed, capMicrousd, ui, basis, true)
        : null;
    if (left !== null) {
      next = {
        earlierDraft: earlierDraft({ statement, review, backTranslation }, source.toString('utf8')),
        capMicrousd: left,
        spendMinimum: await spendIsMinimum(directory),
        routes: request.routes,
        formalizer: provider as Redraft['formalizer'],
        hint: request.hint,
      };
      await ui.line(
        'Both model checks found this statement different from the catalog problem, so it is not proved. This check is saved without a proof, and a second one redrafts the statement once from their objections.'
      );
    } else {
      await ui.line(
        'Both model checks found ' +
          (redrafts ? 'the redrafted' : 'this') +
          ' statement different from the catalog problem.'
      );
      const prove = selection.yes
        ? false
        : await ui.confirm(
            'Prove it anyway? A passing check would be labelled a different statement, not a proof of the problem.',
            signal
          );
      if (prove == null) {
        await ui.line('Verification paused before the proof. Run verify again to continue.');
        await ui.path(directory, 'Saved verification:');
        return EXIT.setup;
      }
      declinedDifferent = !prove;
    }
  }
  const unproved = next !== null || declinedDifferent;
  if (retireReview || !approved || unproved) {
    await ui.line('Verification stopped before proof.');
    if (!retireReview && options.onStatementCheckpoint) {
      await options.onStatementCheckpoint(false);
      await retainVerificationJson(directory, 'closed.json', { reason: 'review declined the statement' });
      return EXIT.ok;
    }
    const outcome = retireReview
      ? { status: 'incomplete' as const, cause: retireCause }
      : backTranslationStop
        ? { status: 'incomplete' as const, cause: backTranslationStop }
        : unproved
          ? {
              status: 'incomplete' as const,
              cause:
                'The statement review and the back-translation judge both found the ' +
                (redrafts ? 'redrafted ' : '') +
                'Lean statement different from the catalog problem, so no proof was started.',
            }
          : unapprovedOutcome(statement, review, backTranslation, undefined, undefined, blindCause);
    const pending = await stageVerificationDelivery(
      directory,
      {
        ...history(),
        // An unapproved statement is never checkpointed, whichever rule its review was written under.
        unapprovedReview: true,
        ...(backTranslation && { backTranslation }),
        // The label both checks gave is recorded with a statement that was not proved for it.
        ...(unproved && fidelity && { fidelity }),
        status: outcome.status,
        cause: outcome.cause,
        formalizer: formalizerRoute,
        estimate: checkpoint.estimate,
        statement,
        review,
        toolchain: verifyToolchainSchema.parse(installation.evidence),
        statementExecution,
        proofExecutions: [],
        checker: null,
        capMicrousd,
        spendMicrousd: verificationSpend([
          ...retryReceipts(),
          checkpoint.estimate,
          statementExecution,
          review,
          ...backTranslationReceipts(backTranslation),
        ]),
        elapsedMs: Math.max(0, Date.now() - Date.parse(scope.startedAt)),
      },
      reviewedStatementFiles(source, sources, installation.pin, suppliedFiles)
    );
    const code = await deliverVerificationResult(directory, draft, request, pending, leanPath, options);
    if (premiseStop && !retireReview && code === EXIT.ok)
      await ui.line(
        'To go on, state that premise as its source does, or prove it, and run ' +
          options.commandName +
          ' verify again with the changed files.'
      );
    if (declinedDifferent && selection.yes && code === EXIT.ok)
      await ui.line(
        'Nothing was proved: --yes never proves a statement both model checks call different from the problem. To go on, run ' +
          options.commandName +
          ' verify ' +
          (selection.selector ?? attemptId) +
          typedOptions(typed, options) +
          '. It starts a new check, and asks you before it proves a statement that is still different.'
      );
    return next && code === EXIT.ok ? { code, redraft: next } : code;
  }
  // go-v2.52: a review with a catalog-claim assessment approves only with its back-translation, so both are bound.
  if (!(await verifyApprovedStatementSchema.safeParseAsync({ statement, review, backTranslation, fidelity })).success)
    throw new VerificationDraftError('The statement review could not be bound to the exact Lean type.');
  signal.throwIfAborted();
  // #192 W8b: a supplied proof is checked in its own project; the results' Lean workspace is left as it is.
  if (!supplied) {
    if ((await verificationWorkspace(latest, false, ownsFolder(options))).leanPath !== leanPath)
      throw new VerificationWorkspaceError('unsafe');
    const currentSources = await localSources(leanPath);
    const stagedWithoutMain = sources.filter((entry) => entry.relativePath !== relativePath);
    if (
      !sameVerificationSources(previousSources, currentSources) ||
      (oldCheckpoint &&
        !sameVerificationSources(sources, currentSources) &&
        !sameVerificationSources(stagedWithoutMain, currentSources))
    ) {
      await ui.line('The Lean workspace changed during statement review.');
      return EXIT.setup;
    }
    await checkVerificationPinFiles(leanPath, signal, installation.pin);
    if ((await verificationWorkspace(latest, true, ownsFolder(options))).leanPath !== leanPath)
      throw new VerificationWorkspaceError('unsafe');
    await writeVerificationPinFiles(leanPath, installation.pin);
    await writeVerificationSource(leanPath, relativePath, source);
    if (!sameVerificationSources(sources, await captureVerificationSources(leanPath))) {
      await ui.line('The Lean workspace changed during statement publication.');
      return EXIT.setup;
    }
  }
  await retainVerificationJson(directory, 'approval.json', {
    ...checkpoint,
    ...history(),
    capMicrousd,
    review,
    backTranslation,
    fidelity,
    sameProvider,
  });
  if (options.onStatementCheckpoint) await ui.line('Statement reviewed. The verification checkpoint is saved.');
  return continueApproved(
    directory,
    request,
    scope,
    selection,
    options,
    showRetainedBudget ? 'resumed' : 'new',
    installation
  );
}

/**
 * HW-C2 (go-v2.40): a run number, or a result ID that is none of this account's local attempts, names a public result
 * the service looks up. Null: the selector is the participant's own (as before). A number: the command's exit code.
 */
async function findOthersResult(
  selection: Selection,
  entries: readonly NoveltyIndexEntry[],
  options: Options,
  /** go-v2.66 (A2): the selector is a run chosen from a `CH-N` listing, never an attempt prefix. */
  byRun = false
): Promise<VerifyTarget | number | null> {
  const { selector } = selection;
  if (!selector) return null;
  const query = publicResultQuery(selector, entries, byRun);
  if (!query) return null;
  const run = 'run' in query;
  const { ui, service, receipt, signal, commandName } = options;
  try {
    const { target } = await service.call('findVerificationTarget', {}, undefined, receipt, signal, query);
    if (run ? String(target.runNumber) !== selector : target.resultRevisionId !== selector)
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'findVerificationTarget');
    if (target.own) return target;
    // #179: refused whether or not the result could be checked now, so nobody waits for a lease to end.
    if (selection.again) {
      await ui.line(
        '--again redoes a check of one of your own results: name it by its CH number or attempt ID. Nothing was started.'
      );
      return EXIT.usage;
    }
    const named = 'Run ' + target.runNumber + ' (CH-' + target.targetNo + ')';
    if (target.available) return target;
    // A finish this verifier saved (its reply lost) is delivered even when the result now refuses a new check.
    const saved = (await pendingVerification(options.root)).get(target.attemptId);
    if (
      saved?.start.resultRevisionId === target.resultRevisionId &&
      (await retainedVerificationDelivery(saved.directory).catch(() => null))
    )
      return target;
    if (target.refusal === 'leased' && target.lease)
      await ui.line(
        named +
          ' is being verified by someone else until ' +
          target.lease.expiresAt.slice(11, 16) +
          ' UTC. Try again after that.'
      );
    else if (target.refusal === 'lean_full') await ui.line(named + ' already has a full Lean check on record.');
    else if (target.refusal === 'not_allowed') await ui.line(othersResultsSignInLine('verify', commandName));
    else await ui.line(named + ' has no candidate proof to verify.');
    return target.refusal === 'lean_full' ? EXIT.ok : target.refusal === 'not_supported' ? EXIT.usage : EXIT.setup;
  } catch (error) {
    if (!(error instanceof LaunchServiceError)) throw error;
    if (error.code === 'NOT_FOUND') {
      await ui.line(
        run
          ? 'No public run ' + selector + ' was found.'
          : 'No public result, and none of your attempts on this machine or on the service, has this ID.'
      );
      // #156: a bare number is a run number; the participant's own attempt on that catalog number is `CH-N`.
      const targeted = run ? attemptsForTarget(entries, 'CH-' + selector).entries : [];
      const asks = rereviewAsked(selection, options);
      const withoutDirection = asks ? await attemptsDirectionDisputes(targeted, options) : noDirectionDisputes;
      if (run && verificationCandidates(targeted, undefined, withoutDirection, asks).length)
        await ui.line('To verify your attempt on CH-' + selector + ', run ' + commandName + ' verify CH-' + selector);
      return EXIT.usage;
    }
    if (error.code === 'FORBIDDEN') {
      await ui.line(othersResultsSignInLine('verify', commandName));
      return EXIT.setup;
    }
    throw error;
  }
}

/**
 * HW-C2: verify another participant's public candidate proof. The service's verification context stands in for the
 * local run index entry (with no earlier checks, so no statement is reused across participants), the informal proof
 * comes from the result's public snapshot, and the Lean workspace is private. The result's lease is renewed while the
 * check runs; when another verifier or the solver takes it over, the check stops.
 */
async function verifyOthersResult(
  target: VerifyTarget,
  entries: Awaited<ReturnType<NoveltyIndex['readForVerification']>>,
  selection: Selection,
  options: Options
): Promise<number> {
  const { ui, service, receipt, signal } = options;
  // A saved run of this result continues with the context it froze (its finish may already be recorded, the result
  // now full); otherwise the service's current context is read.
  const saved = (await pendingVerification(options.root)).get(target.attemptId);
  const savedScope =
    saved?.start.resultRevisionId === target.resultRevisionId
      ? await readVerificationJson(saved.directory, 'scope.json', scopeSchema)
      : null;
  let context = savedScope?.context;
  if (!context) {
    // Between the lookup and this read the result may have gained a full check or left the public list.
    const read = await service
      .call('readVerificationContext', { attemptId: target.attemptId }, undefined, receipt, signal)
      .catch(async (error: unknown) => {
        if (!(error instanceof LaunchServiceError) || !['NOT_FOUND', 'REVISION_CONFLICT'].includes(error.code))
          throw error;
        await ui.line('Run ' + target.runNumber + ' can no longer be verified. Nothing was started.');
        return null;
      });
    if (!read) return EXIT.setup;
    context = await readArtifactJson(service, receipt, read.context, verificationContextSchema, signal);
  }
  if (context.attempt.attemptId !== target.attemptId || context.claim.resultRevisionId !== target.resultRevisionId)
    throw new LaunchServiceError('INVALID_RESPONSE', null, 'readVerificationContext');
  await ui.line(
    'Run ' +
      target.runNumber +
      ' · ' +
      context.attempt.problem.target +
      ' · solved by ' +
      sanitizeTerminalText(target.solver.label, { maxLength: 64 }) +
      (target.lean ? ' · Lean on record: ' + target.lean : '')
  );
  await privateDirectory(options.root, true);
  const others = path.join(await fs.realpath(options.root), 'others');
  const workspace = path.join(others, target.attemptId);
  // Each level is a private directory of this user, not a link.
  await privateDirectory(others, true);
  await privateDirectory(workspace, true);
  const attempt: NoveltyIndexEntry = {
    ...context.attempt,
    version: 1,
    participantId: target.attemptId,
    resultsPath: workspace,
    noveltyCheck: [],
    verified: [],
    published: [],
  };
  const lease = new VerificationLease(service, receipt, signal);
  const foreign: ForeignVerification = {
    runNumber: target.runNumber,
    solver: target.solver.label,
    snapshotId: target.snapshotId,
    lease,
    ...(!target.available && { deliveryOnly: true as const }),
  };
  try {
    const code = await runChosen(
      { attempt, resultRevisionId: target.resultRevisionId, lastCheck: null },
      entries,
      selection,
      // No results folder: nothing local to allow, relocate or rebuild.
      { ...ownFolderless(options), signal: lease.signal, foreign },
      undefined
    );
    // A lease lost while the check ended early: its draft can never be finished either.
    if (lease.lost || lease.expired) return await leaseGone(null);
    if (lease.unconfirmed) return await leaseUnconfirmed();
    // A check that leaves nothing to continue (finished, declined or closed) gives the result back to other
    // verifiers at once. A saved run (a pause, an interrupt) keeps its lease until it lapses, so it can continue.
    const saved = await pendingVerification(options.root).catch(() => null);
    if (saved && !saved.has(target.attemptId)) await lease.release();
    return code;
  } catch (error) {
    const code = error instanceof LaunchServiceError ? error.code : null;
    if (lease.unconfirmed && !lease.lost) {
      signal.throwIfAborted();
      return await leaseUnconfirmed();
    }
    if (!lease.lost && !lease.expired && code !== 'LEASE_LOST' && code !== 'WORKFLOW_ACTIVE') throw error;
    signal.throwIfAborted();
    return await leaseGone(code);
  } finally {
    lease.stop();
  }

  async function leaseUnconfirmed() {
    await ui.line(
      new VerificationLeaseUnconfirmed().message +
        ' The saved run is kept: run ' +
        options.commandName +
        ' verify ' +
        target.runNumber +
        ' to continue it.'
    );
    return EXIT.connectivity;
  }

  async function leaseGone(code: string | null) {
    // The draft can never be finished: its saved run is closed so the next verify starts over.
    const saved = (await pendingVerification(options.root).catch(() => null))?.get(target.attemptId);
    if (saved)
      await retainVerificationJson(saved.directory, 'closed.json', {
        reason: lease.expired ? 'the saved draft expired' : 'another verifier holds the result',
      });
    await ui.line(
      code === 'WORKFLOW_ACTIVE'
        ? 'Someone else started verifying this result first. Nothing was recorded.'
        : lease.expired
          ? new VerificationDraftExpired().message +
            ' Run ' +
            options.commandName +
            ' verify ' +
            target.runNumber +
            ' to start a new check.'
          : new VerificationLeaseLost().message +
            ' Its work was not recorded. Run ' +
            options.commandName +
            ' verify ' +
            target.runNumber +
            ' later to see whether it still needs Lean.'
    );
    return EXIT.setup;
  }
}

function ownFolderless({
  resultsPathAllowed: _allowed,
  relocatedFolder: _relocated,
  refreshResults: _refresh,
  ...options
}: Options): Options {
  return options;
}

export async function runVerificationCommand(selection: Selection, options: Options): Promise<number> {
  const check = publicationTextCheck(
    publicationScanner({ privateTexts: options.privateTexts ?? [options.receipt], privateFileSha256: [] })
  );
  options = {
    ...options,
    checkPublicEvidence(value) {
      try {
        check(value);
      } catch {
        throw new VerificationSourceTreeError('Verification evidence contains credentials or private material.');
      }
    },
  };
  const { signal, ui } = options;
  // #179: a read of the service's records says what the command waits on while it waits; a large account's attempt
  // list was a silent half-minute before "Nothing to verify".
  const reading = <T>(work: () => Promise<T>) =>
    ui.request
      ? ui.request('Reading your attempts from the service…', 'Attempts read.', work, { transient: true })
      : work();
  let entries = await options.index.readForVerification(await options.localPaths(), signal, reading);
  // #179 W8g: an attempt made on another machine is missing from this one's index until the service's attempt list is
  // read again. A selector that names none of the indexed attempts reads it once, as `sync` does, before anything is
  // said about it. A run number is looked up on the service anyway: the attempt it turns out to be is read then.
  let refreshed = false;
  // A CH number's public results, read once: the listing `verify CH-N` shows, and the lookup below.
  // What it says when it cannot be read waits for where the listing is shown (`said`), and is said once.
  let listing: { selector: string; listed: PublicResults | null; said: string[] } | undefined;
  const listedFor = async (selector: string) => {
    if (listing?.selector !== selector) {
      const said: string[] = [];
      const quiet = { ...options, ui: { ...ui, line: async (line: string) => void said.push(line) } };
      listing = { selector, listed: await publicResults(selector, quiet), said };
    }
    return listing.listed;
  };
  // A CH number's own results the service lists, missing from this machine's index (made on another machine), are read
  // by their IDs rather than the whole account again. True when that stands in for the full read: the listing is
  // complete, and the number then names an attempt (an own attempt with no result to check is not listed, so a number
  // that still names none is read in full). Everything verify can offer on it is then indexed: an own result to check,
  // and an unfinished check saved here, which is offered only for the result the attempt has to check. A listed attempt
  // this index holds otherwise (another number, no longer listed, or another result to check) was read before it
  // changed, and only the full read brings it up to date. A lookup that fails goes on as before it was tried.
  const lookUp = async (selector: string) => {
    if (!options.index.addTargetAttempts || !/^CH-/u.test(selector)) return false;
    // A number that moved, or cannot be trusted yet, says so before any listing is read.
    const numbered = attemptsForTarget(entries, selector);
    if (numbered.renumbered || numbered.uncertain) return false;
    const listed = await listedFor(selector);
    if (!listed || listed.more) return false;
    const own = listed.results.filter((row) => row.own);
    for (const row of own) {
      const held = entries.find(({ attemptId }) => attemptId === row.attemptId);
      if (
        held &&
        (held.unlistedAt || held.problem.target !== selector || held.eligibleResultId !== row.resultRevisionId)
      )
        return false;
    }
    if (own.some((row) => !entries.some(({ attemptId }) => attemptId === row.attemptId))) {
      const paths = await options.localPaths();
      const ids = own.map(({ attemptId }) => attemptId);
      // A lookup that fails is not a failed read: the step ends, and the full read follows as before.
      const added = await reading(() =>
        options.index.addTargetAttempts!(selector, ids, paths, signal).catch((error: unknown) => {
          if (
            signal.aborted ||
            !(
              error instanceof LaunchServiceError ||
              error instanceof TransportError ||
              error instanceof NoveltyIndexError
            )
          )
            throw error;
          return null;
        })
      );
      if (!added) return false;
      entries = added;
    }
    return !namesNoAttempt(entries, selector);
  };
  const refreshFor = async (selector: string | null, always = false) => {
    if (refreshed || !selector) return;
    if (!always && !selection.proof && (await lookUp(selector))) {
      refreshed = true;
      return;
    }
    if (!always && !namesNoAttempt(entries, selector)) return;
    refreshed = true;
    const paths = await options.localPaths();
    entries = await options.index.refresh(paths, signal, reading);
  };
  // #114: the account's verification journals, including each saved run, are checked before any is read or written,
  // for another participant's result too.
  if ((await options.privatePathAllowed?.(options.root)) === false) return EXIT.setup;
  // #192 W8b: a supplied proof is read (a legacy header converted into a copy to review) before anything else, and
  // its files are public research, so the privacy check applies to them as to every other verification input.
  if (selection.proof) {
    try {
      // Checked before anything is written, a converted copy included.
      const supplied = await readSuppliedProof(selection.proof, (text) => options.checkPublicEvidence?.(text));
      selection = { ...selection, supplied };
    } catch (error) {
      if (error instanceof SuppliedProofStop) {
        for (const line of error.lines) await ui.line(line);
        return EXIT.setup;
      }
      if (!(error instanceof VerificationSourceTreeError)) throw error;
      await ui.line(error.message + ' Nothing was started.');
      return EXIT.setup;
    }
  }
  // An all-digit prefix of 8 or more digits is also a run number: an attempt it names comes first, as without a read.
  if (
    selection.selector &&
    (!verifyTargetQuerySchema.safeParse({ run: selection.selector }).success ||
      isVerificationPrefix(selection.selector))
  )
    // #179: a redo is of the one attempt named, so one made on another machine counts before a number or a prefix
    // names just one here.
    await refreshFor(
      selection.selector,
      selection.again && !entries.some(({ attemptId }) => attemptId === selection.selector)
    );
  const others = await findOthersResult(selection, entries, options);
  if (typeof others === 'number') return others;
  if (others?.own) {
    selection = { ...selection, selector: others.attemptId };
    await refreshFor(selection.selector);
  } else if (others && selection.proof) {
    // #192 W8b: a supplied proof is checked for one of this account's own results, named as the usage says.
    await ui.line(
      'A supplied proof is checked for one of your own results: name it by its CH number or attempt ID. Nothing was started.'
    );
    return EXIT.usage;
  } else if (others) return verifyOthersResult(others, entries, selection, options);
  if (selection.selector && isVerificationPrefix(selection.selector)) {
    const matches = verificationPrefixMatches(entries, selection.selector);
    if (matches.length > 1) {
      await ui.line('This prefix matches more than one local attempt. Use a longer prefix or a full attempt ID.');
      return EXIT.usage;
    }
    if (!matches[0]) {
      await ui.line(noAttemptLine(selection.selector));
      return EXIT.usage;
    }
    selection = { ...selection, selector: matches[0].attemptId };
  }
  // #156: a number a target had before the 2026-12-09 renumbering, or one that cannot be trusted yet, names nothing;
  // the last line says which number to use.
  const numbered =
    selection.selector && !entries.some(({ attemptId }) => attemptId === selection.selector)
      ? attemptsForTarget(entries, selection.selector)
      : null;
  const moved =
    numbered &&
    targetSelectorLine(
      selection.selector!,
      numbered,
      options.commandName + ' verify',
      selection.again ? againOption(selection) + typedOptions(selection, options, selection.yes) : ''
    );
  if (moved) {
    await ui.line(moved);
    return EXIT.usage;
  }
  // #179: a redo is of exactly one attempt, so a number two of them are on names neither.
  if (selection.again && numbered && numbered.entries.length > 1) {
    for (const line of againAmbiguousLines(selection, numbered.entries, options)) await ui.line(line);
    return EXIT.usage;
  }
  // go-v2.66 (A2): `verify CH-N` lists the problem's public results with the Lean on record for each, and offers
  // another participant's that can be checked now. A supplied proof, and a redo, are only of the account's own results.
  const lists = !!numbered && /^CH-/u.test(selection.selector!) && !selection.proof && !selection.again;
  const listed = lists ? await listedFor(selection.selector!) : null;
  // A listing that could not be read says so here, where it would have been shown.
  if (lists) for (const line of listing?.said.splice(0) ?? []) await ui.line(line);
  if (listed?.results.length) for (const line of publicResultLines(selection, listed, options)) await ui.line(line);
  // A result that now refuses a new check is still offered where this verifier's saved finish of it waits to be
  // delivered, as naming its run does.
  const offered: OfferedResult[] = [];
  const saved = listed?.results.length ? await pendingVerification(options.root) : null;
  for (const row of listed?.results ?? []) {
    if (row.own) continue;
    const pending = saved?.get(row.attemptId);
    if (row.available) offered.push(row);
    else if (
      pending?.start.resultRevisionId === row.resultRevisionId &&
      (await retainedVerificationDelivery(pending.directory).catch(() => null))
    )
      offered.push({ ...row, savedDelivery: true });
  }
  // #179 W8g: a CH number none of the account's attempts is on, here or on the service, says so.
  if (numbered && !numbered.entries.length && /^CH-/u.test(selection.selector!) && !offered.length) {
    await ui.line(
      'Nothing to verify. ' +
        noAttemptLine(selection.selector!) +
        (!listed
          ? ' To verify another participant’s result, name it by its run number: ' +
            options.commandName +
            ' verify <run number>'
          : listed.results.length
            ? ' No other participant’s result listed on it can be checked now.'
            : ' It has no public result to verify.')
    );
    return EXIT.ok;
  }
  const pending = await pendingVerification(options.root);
  const candidates = await candidatesForVerification(
    entries,
    selection.selector,
    options,
    rereviewAsked(selection, options),
    selection.again
  );
  let deliveryKey: string | undefined;
  for (const attempt of entries) {
    const saved = pending.get(attempt.attemptId);
    if (
      !saved ||
      candidates.some((candidate) => candidate.attempt.attemptId === attempt.attemptId) ||
      saved.start.resultRevisionId !== attempt.eligibleResultId ||
      !(await retainedVerificationDelivery(saved.directory))
    )
      continue;
    const recovery = verificationCandidates([{ ...attempt, verified: [] }])[0];
    if (recovery) candidates.push(recovery);
  }
  // #156: the attempts a CH-N selector names, resolved once against the whole index, bound recovery as well.
  const named = numbered ? new Set(numbered.entries.map(({ attemptId }) => attemptId)) : undefined;
  const choice = await chooseCandidate(selection, candidates, options, named, entries, offered);
  if (choice.run) {
    const chosen = { ...selection, selector: String(choice.run.runNumber) };
    const target = await findOthersResult(chosen, entries, options, true);
    if (typeof target === 'number') return target;
    if (!target || target.own || target.attemptId !== choice.run.attemptId)
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'findVerificationTarget');
    if (target.resultRevisionId !== choice.run.resultRevisionId) {
      await ui.line(
        'Run ' +
          target.runNumber +
          ' has a newer result than the one listed. Nothing was started. Run ' +
          options.commandName +
          ' verify ' +
          selection.selector +
          ' again to see it.'
      );
      return EXIT.setup;
    }
    return verifyOthersResult(target, entries, chosen, options);
  }
  if (!choice.chosen) return choice.code;
  if (choice.unattended) selection = { ...selection, unattended: true };
  if (
    (await options.resultsPathAllowed?.(choice.chosen.attempt.resultsPath, choice.chosen.attempt.attemptId)) === false
  ) {
    // #112: a finished check waiting to be published needs no workspace: deliver it from Linux, write nothing to the
    // saved folder, and run no provider or Lean work. Anything else still needs a supported results folder.
    const saved = pending.get(choice.chosen.attempt.attemptId);
    if (
      !saved ||
      saved.start.resultRevisionId !== choice.chosen.resultRevisionId ||
      !(await retainedVerificationDelivery(saved.directory).catch(() => null)) ||
      (await verificationFinishedLocally(saved.directory).catch(() => null))
    )
      return EXIT.setup;
    await ui.line(
      'Continuing publishes the finished verification from Linux. Its saved results folder is not changed; the receipt stays in private Linux state.'
    );
    options = { ...options, retainedOnly: true };
    deliveryKey = saved.start.idempotencyKey;
  }
  // An own attempt with no results folder on this machine is checked from the published result in a private workspace,
  // unless a saved check of it is bound to another workspace (that one is continued, or set aside, where it is).
  // A saved check made in that workspace continues there even once a results folder is back (`ch sync`). A folder
  // relocated meanwhile (#106) is not missing: the attempt's own path says so under its lock.
  let chosen = choice.chosen;
  if (!options.retainedOnly) {
    await privateDirectory(options.root, true);
    const workspace = await ownVerificationWorkspace(options.root, chosen.attempt.attemptId);
    const own = path.dirname(workspace);
    const saved = pending.get(chosen.attempt.attemptId);
    const bound = saved && (await readVerificationJson(saved.directory, 'scope.json', scopeSchema).catch(() => null));
    const savedHere = bound?.leanPath === path.join(workspace, 'lean');
    const savedElsewhere = !!bound && !savedHere;
    const missing = !bound && (await resultsFolderMissing(chosen.attempt.resultsPath));
    const route = ownWorkspaceRoute({
      savedHere,
      savedElsewhere,
      missing,
      // Asked only when it decides anything: a folder that exists is checked again under the lock, as before.
      relocated: missing && !!(await options.relocatedFolder?.(chosen.attempt.attemptId)),
    });
    if (route) {
      // Each level is a private directory of this user, not a link.
      await privateDirectory(own, true);
      await privateDirectory(workspace, true);
      await ui.line(
        route === 'fresh'
          ? 'No results folder on this machine; checking from the published result.'
          : 'This check was started without a results folder; it continues from the published result.'
      );
      chosen = { ...chosen, attempt: { ...chosen.attempt, resultsPath: workspace } };
      options = { ...ownFolderless(options), folderless: true };
    }
  }
  return runChosen(chosen, entries, selection, options, deliveryKey);
}

/**
 * Whether an own attempt's check runs in the private workspace: a saved check made there continues there (even once a
 * results folder is back), and a new one starts there when no results folder exists here and none was relocated. A
 * saved check bound to another workspace is continued, or set aside, where it is. Null: the results folder is used.
 */
export function ownWorkspaceRoute(found: {
  savedHere: boolean;
  savedElsewhere: boolean;
  missing: boolean;
  relocated: boolean;
}): 'fresh' | 'saved' | null {
  if (found.savedHere) return 'saved';
  if (found.savedElsewhere || !found.missing || found.relocated) return null;
  return 'fresh';
}

/** Whether a results folder is missing here: none is named, or the one named does not exist on this machine. */
async function resultsFolderMissing(resultsPath: string | null): Promise<boolean> {
  if (!resultsPath) return true;
  return fs.lstat(resultsPath).then(
    () => false,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
  );
}

/** Whether the check's workspace is the attempt's own results folder, which carries its ownership record. */
const ownsFolder = (options: Pick<Options, 'foreign' | 'folderless'>) => !options.foreign && !options.folderless;

// A relocated or bound workspace must be rebuilt at its own path, even after its slot has been reused.
function restoreResultsCommand(name: string, attemptId: string, folder: string) {
  const verbatim = sanitizeTerminalText(folder, { maxLength: Number.MAX_SAFE_INTEGER }) === folder;
  return `${name} sync --path ${verbatim ? shellWord(folder) : '<recorded-directory>'} --attempt ${attemptId}`;
}

async function runChosen(
  chosen: Candidate,
  entries: Awaited<ReturnType<NoveltyIndex['readForVerification']>>,
  selection: Selection,
  options: Options,
  deliveryKey: string | undefined
): Promise<number> {
  const { signal, ui } = options;
  const { attempt } = chosen;
  const { index, foreign } = options;
  options = {
    ...options,
    // HW-C2: another participant's result is named by its run number, the selector that finds it again.
    attemptSelector: foreign
      ? async () => String(foreign.runNumber)
      : async () => verificationHintSelector(attempt, (await index.read?.().catch(() => null)) ?? []),
  };
  if (selection.yes || selection.unattended) await ui.line(candidateLabel(chosen) + ' · ' + candidateDetail(chosen));
  // #92 B5: what verification does is said on every path, including a resumed run that skips the pre-run card; the
  // routes, estimate and history are that card, shown before the start question.
  await ui.line(verificationWarning);
  await privateDirectory(options.root, true);
  const root = await fs.realpath(options.root);
  const release = await acquirePathLock(root, path.join(root, chosen.attempt.attemptId)).catch((error) => {
    if (!(error instanceof PathLockBusy)) throw error;
    return null;
  });
  if (!release) {
    await ui.line('Another verification is running for this attempt.');
    return EXIT.setup;
  }
  // A redraft's own check never asks for another: the statement is drafted at most twice in one command.
  const redrafted = async ({ redraft }: { redraft: Redraft }) => {
    signal.throwIfAborted();
    const { formalizer, hint, routes } = redraft;
    // The first check's providers, as agreed: one set up since is not added, and one no longer used here is not replaced.
    const missing = routes.filter((route) => !includesRoute(options.routes, route));
    if (missing.length) {
      await ui.line(
        'The statement was not redrafted: that check used ' +
          providersText(routes) +
          ', which this command does not. Run ' +
          options.commandName +
          ' verify again to redraft it with your current providers.'
      );
      return EXIT.setup;
    }
    const again = { ...selection, formalizer, ...(hint && { hint }) };
    const outcome = await prepareStatement(chosen, entries, again, { ...options, routes }, root, {
      redraft,
      typed: selection,
    });
    return typeof outcome === 'number' ? outcome : outcome.code;
  };
  try {
    if (
      options.verificationStatementSpike &&
      !(await spikeCanStart(root, chosen.attempt.attemptId, chosen.resultRevisionId))
    ) {
      await ui.line('The statement spike requires a fresh verification or a forecast-free preflight with no dispatch.');
      return EXIT.setup;
    }
    // #106: a relocation that finished before this lock leaves the selection naming the earlier folder.
    const relocated = await options.relocatedFolder?.(chosen.attempt.attemptId);
    const real = (location: string) => fs.realpath(location).catch(() => location);
    const selectedFolder = chosen.attempt.resultsPath;
    if (relocated && (!selectedFolder || (await real(relocated)) !== (await real(selectedFolder)))) {
      await ui.line(
        `This attempt's results folder was relocated. Run ${restoreResultsCommand(options.commandName, attempt.attemptId, relocated)}, then retry verification.`
      );
      return EXIT.setup;
    }
    const retained = (await pendingVerification(root)).get(chosen.attempt.attemptId);
    if (options.automaticResult && (retained || chosen.resultRevisionId !== options.automaticResult)) return EXIT.setup;
    // #112: another command may have published or set aside the saved check before this one took the lock.
    if (
      options.retainedOnly &&
      (retained?.start.idempotencyKey !== deliveryKey ||
        retained?.start.resultRevisionId !== chosen.resultRevisionId ||
        !(await retainedVerificationDelivery(retained.directory).catch(() => null)) ||
        (await verificationFinishedLocally(retained.directory).catch(() => null)))
    ) {
      await ui.line(retainedDeliveryGone);
      return EXIT.setup;
    }
    // #179: a pass that can be re-reviewed is chosen without `--again` too. An unfinished redo of it is then continued
    // only when a person says so: `--yes` would pay for the new check nobody asked this command for.
    const redone =
      !!retained?.start.again &&
      chosen.lastCheck?.status === 'passed' &&
      retained.start.resultRevisionId === chosen.resultRevisionId;
    if (
      redone &&
      !selection.again &&
      (selection.yes || selection.unattended) &&
      !(await verificationFinishedLocally(retained.directory)) &&
      !(await retainedVerificationDelivery(retained.directory).catch(() => null))
    ) {
      const command = options.commandName + ' verify ' + (selection.selector ?? attempt.attemptId);
      await ui.line(
        'A new check of ' +
          attempt.problem.target +
          ' that --again started has not finished. Nothing was started. To continue it, run ' +
          command +
          ' --again. To set it aside, run ' +
          command +
          typedOptions(selection, options) +
          ' in an interactive terminal, without --yes.'
      );
      return EXIT.setup;
    }
    let setAside: string | undefined;
    // #192 W8b: continuing a saved check would leave the supplied files unused, so a saved check of anything else is
    // continued or set aside first. go-v2.66: so would a saved check started with another hint (or none) leave the
    // hint given now unused; the service never resumes another hint's draft.
    // #179: and a saved re-review, or a retry that reuses an earlier approval, would answer `--again`, which asked for a
    // new check, with the earlier proof or statement.
    const replacing = selection.supplied
      ? 'proof'
      : selection.hint
        ? 'hint'
        : chosen.again && inheritsEarlier(retained?.start)
          ? 'again'
          : null;
    if (
      replacing &&
      retained?.start.resultRevisionId === chosen.resultRevisionId &&
      !(await verificationFinishedLocally(retained.directory)) &&
      (replacing === 'again' ||
        !(selection.supplied
          ? await sameSuppliedProof(retained.directory, selection.supplied)
          : sameHint(retained.start.hint, selection.hint)))
    ) {
      const instead =
        replacing === 'proof'
          ? 'check the supplied proof'
          : replacing === 'hint'
            ? 'start a new check with this hint'
            : 'start a new check';
      const option =
        replacing === 'again'
          ? '--again'
          : replacing === 'proof'
            ? '--proof'
            : selection.hint?.text
              ? selection.hint.file
                ? '--hint and --hint-file'
                : '--hint'
              : '--hint-file';
      // #192 W8c: asked, the saved check is set aside and the supplied proof checked in its place; never with --yes, and
      // never one that is ready to send, or one this folder can only send.
      const command = options.commandName + ' verify ' + (selection.selector ?? chosen.attempt.attemptId);
      // A saved redo is continued with `--again` too; a saved re-review or retry only without it, and only while the
      // attempt's latest check still leaves something to verify.
      const saved = command + (inheritsEarlier(retained.start) ? '' : againOption(selection));
      const continues =
        replacing !== 'again' ||
        verificationCandidates([attempt], undefined, noDirectionDisputes, rereviewAsked(selection, options)).length > 0;
      const named = (options.providersNamed ?? []).map((provider) => ' --provider ' + provider).join('');
      if (
        options.retainedOnly ||
        options.foreign?.deliveryOnly ||
        (await retainedVerificationDelivery(retained.directory).catch(() => null))
      ) {
        await ui.line(
          'A saved check of ' +
            chosen.attempt.problem.target +
            ' is ready to send. Nothing was started. Run ' +
            saved +
            ' without ' +
            option +
            ' to send it' +
            (options.retainedOnly || options.foreign?.deliveryOnly ? '.' : ', then run this again to ' + instead + '.')
        );
        return EXIT.setup;
      }
      const unfinished = 'A saved verification of ' + chosen.attempt.problem.target + ' has not finished.';
      // Work paused at its cap can still be sent as it stands.
      const partial = selection.yes ? null : await retainedVerificationCapPause(retained.directory);
      const choice = selection.yes
        ? null
        : await ui.choose(
            unfinished + ' Set it aside and ' + instead + '?',
            [
              { value: 'aside', label: 'Set it aside and ' + instead },
              ...(partial ? [{ value: 'publish', label: 'Send the saved work as an incomplete check' }] : []),
              { value: 'cancel', label: 'Cancel' },
            ],
            'aside',
            signal
          );
      if (choice === 'cancel') return EXIT.ok;
      if (choice === 'publish' && partial) {
        signal.throwIfAborted();
        await retainVerificationJson(retained.directory, 'delivery.json', partial);
        const outcome = await prepareStatement(chosen, entries, selection, options, root, { retained });
        return typeof outcome === 'number' ? outcome : outcome.code;
      }
      if (choice !== 'aside') {
        await ui.line(
          unfinished +
            ' Nothing was started. ' +
            (continues ? 'To continue it, run ' + saved + ' without ' + option + '. ' : '') +
            'To set it aside and ' +
            instead +
            ', run ' +
            command +
            againOption(selection) +
            (replacing === 'again'
              ? ''
              : replacing === 'hint'
                ? ' with the same hint'
                : selection.proof
                  ? suppliedArguments(selection.proof)
                  : ' with the same --proof files') +
            named +
            ' in an interactive terminal, without --yes.'
        );
        return choice === null && !selection.yes ? EXIT.usage : EXIT.setup;
      }
      signal.throwIfAborted();
      setAside = retained.directory;
    }
    if (
      !setAside &&
      retained?.start.resultRevisionId === chosen.resultRevisionId &&
      !(await verificationFinishedLocally(retained.directory))
    ) {
      // #92 B5: one choice that says what continuing keeps (the routes the saved run started with).
      const saved = retained.start.routes.map((route) => routeText(route)).join(' and ');
      // #92 B5: the question says where the saved run stopped and what it spent.
      const progress = await savedVerificationProgress(retained.directory);
      const last = progress.finished.at(-1);
      // A finished check whose publication did not complete only needs publishing (carried B5-F31).
      // Only the question's wording depends on it: a damaged record must not block setting the run aside.
      const delivery = await retainedVerificationDelivery(retained.directory).catch(() => null);
      // #92 B5: a run paused at its cap can also be published as it stands, as its pause message says.
      const partial = selection.yes ? null : await retainedVerificationCapPause(retained.directory);
      // A saved finish of another participant's result that refuses a new check can only be delivered (HW-C2).
      const deliveryOnly = options.retainedOnly || !!options.foreign?.deliveryOnly;
      // #192 W8c: a saved check that needs a route this command does not use (one `--provider` left out, or one not
      // set up here) cannot continue. That is said before anything is asked, and setting it aside is what is offered.
      const missing = (await savedRoutesNeeded(retained.directory, retained.start, !!delivery, options.routes)).filter(
        (route) => !includesRoute(options.routes, route)
      );
      if (missing.length) {
        const selector = (selection.selector ?? chosen.attempt.attemptId) + againOption(selection);
        const { why, resume } = savedRoutesStop(retained.start.routes, missing, options, selector);
        const used = options.routes.length ? ' with ' + providersText(options.routes) : '';
        const stop =
          why +
          ' Nothing was started. ' +
          resume +
          (deliveryOnly
            ? '.'
            : ', or run ' +
              options.commandName +
              ' verify ' +
              selector +
              (selection.proof ? suppliedArguments(selection.proof) : '') +
              (options.providersNamed ?? []).map((provider) => ' --provider ' + provider).join('') +
              ' in an interactive terminal, without --yes, to set it aside and start a new check' +
              used +
              '.');
        if (selection.yes || deliveryOnly) {
          await ui.line(stop);
          return EXIT.setup;
        }
        const title = last
          ? 'Verification saved after the ' + last
          : 'Verification saved before the first phase finished';
        const rows = [why];
        if (ui.card)
          await ui.card({
            compact: true,
            tone: 'info',
            subject: 'Verify · ' + chosen.attempt.problem.target,
            title,
            rows,
          });
        else for (const line of [title, ...rows]) await ui.line(line);
        const choice = await ui.choose(
          'Set aside the saved verification of ' +
            chosen.attempt.problem.target +
            ' and start a new check' +
            used +
            '?',
          [
            { value: 'aside', label: 'Set it aside and start a new check' + used },
            ...(partial ? [{ value: 'publish', label: 'Send the saved work as an incomplete check' }] : []),
            { value: 'cancel', label: 'Cancel' },
          ],
          'aside',
          signal
        );
        if (choice === null) {
          await ui.line(stop);
          return EXIT.usage;
        }
        if (choice === 'cancel') return EXIT.ok;
        signal.throwIfAborted();
        if (choice === 'publish' && partial) {
          await retainVerificationJson(retained.directory, 'delivery.json', partial);
          const outcome = await prepareStatement(chosen, entries, selection, options, root, { retained });
          return typeof outcome === 'number' ? outcome : outcome.code;
        }
        setAside = retained.directory;
      } else {
        if (!selection.yes) {
          const title = delivery
            ? 'Saved check ready to send'
            : last
              ? 'Verification saved after the ' + last
              : 'Verification saved before the first phase finished';
          const rows: string[] = [];
          rows.push(
            delivery
              ? 'Continuing sends the saved check to ColdHarvest without more provider work.'
              : 'Continuing keeps the original providers' + (saved ? ' · ' + saved : '.')
          );
          if (redone && !delivery)
            rows.push('It is a full new check that --again started; the check that passed stays as it is.');
          if (ui.card)
            await ui.card({
              compact: true,
              tone: 'info',
              subject: 'Verify · ' + chosen.attempt.problem.target,
              title,
              rows,
            });
          else {
            await ui.line(title);
            for (const row of rows) await ui.line(row);
          }
        }
        const resume = selection.yes
          ? 'continue'
          : await ui.choose(
              'Continue the saved verification of ' + chosen.attempt.problem.target + '?',
              [
                { value: 'continue', label: delivery ? 'Send the saved check' : 'Continue where you left off' },
                // #112: from a Windows-backed folder only the saved check can be published; nothing new starts.
                ...(partial && !deliveryOnly
                  ? [{ value: 'publish', label: 'Send the saved work as an incomplete check' }]
                  : []),
                ...(deliveryOnly ? [] : [{ value: 'aside', label: 'Set this check aside and start a new one' }]),
                { value: 'cancel', label: 'Cancel' },
              ],
              'continue',
              signal
            );
        if (resume === null) {
          await ui.line(unattendedLine({ ...selection, again: selection.again || redone }, options, chosen));
          return EXIT.usage;
        }
        if (resume === 'cancel') return EXIT.ok;
        if (resume === 'continue') {
          signal.throwIfAborted();
          // The saved phases collapse to one line; each is used without being repeated.
          if (ui.card && progress.restored)
            await runStage(
              ui,
              'Restoring the saved verification…',
              async () => progress,
              () => 'Restored ' + progress.restored + ' saved phase' + (progress.restored === 1 ? '' : 's')
            );
          const outcome = await prepareStatement(chosen, entries, selection, options, root, { retained });
          if (typeof outcome === 'number') return outcome;
          if (deliveryOnly) return outcome.code;
          if ('redraft' in outcome) return await redrafted(outcome);
          if (selection.yes) {
            await ui.line('Run verify interactively to start a separate verification.');
            return outcome.code;
          }
          if (
            (await ui.confirm(
              'Set aside this saved run and start a separate verification with your current provider settings?',
              signal
            )) !== true
          ) {
            return outcome.code;
          }
        } else if (resume === 'publish' && partial) {
          signal.throwIfAborted();
          await retainVerificationJson(retained.directory, 'delivery.json', partial);
          const outcome = await prepareStatement(chosen, entries, selection, options, root, { retained });
          return typeof outcome === 'number' ? outcome : outcome.code;
        } else signal.throwIfAborted();
        setAside = retained.directory;
      }
    }
    // #179: without a terminal or `--yes`, nothing new starts.
    if (selection.unattended && !setAside) {
      await ui.line(unattendedLine(selection, options, chosen));
      return EXIT.usage;
    }
    const outcome = await prepareStatement(
      chosen,
      entries,
      selection,
      options,
      root,
      setAside ? { setAside } : undefined
    );
    if (typeof outcome !== 'number' && 'redraft' in outcome) return await redrafted(outcome);
    return typeof outcome === 'number' ? outcome : outcome.code;
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof SavedVerificationRouteUnavailable ||
      error instanceof VerificationDraftError ||
      error instanceof VerificationSourceTreeError ||
      error instanceof VerificationToolchainError ||
      error instanceof VerificationWorkspaceError ||
      error instanceof ImmutableFileError
    ) {
      await ui.line(
        error instanceof VerificationWorkspaceError
          ? verificationWorkspaceMessage(
              error.reason,
              ownsFolder(options) && attempt.resultsPath
                ? restoreResultsCommand(options.commandName, attempt.attemptId, attempt.resultsPath)
                : undefined
            )
          : error.message
      );
      return EXIT.setup;
    }
    if (error instanceof LaunchServiceError && error.code === 'POLICY_UNAVAILABLE') {
      await ui.line('The ColdHarvest service has no active verification policy for your default provider.');
      return EXIT.setup;
    }
    throw error;
  } finally {
    await release();
  }
}
