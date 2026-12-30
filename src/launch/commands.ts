import {
  RunHintError,
  runHintFromAnswer,
  runHintFromOptions,
  runHintLabel,
  runHintPrompt,
  screenRunHint,
  type RunHint,
} from './run-hint.ts';
import {
  knownAvailable,
  neverProbed,
  modelAccessBody,
  accessLine,
  probedModelNames,
  probedModelOf,
  probedModels,
  probeRoute,
  type ProbedModel,
} from './model-access.ts';
import { modelDisplayName } from './model-names.ts';
import {
  anyDeclined,
  claudeModelName,
  declinedEarlier,
  declinedLine,
  declinedRunLine,
  fallbackCheckLine,
  fallbackFailedLine,
  fallbackHelp,
  fallbackLine,
  fallbackQuestion,
  laneDeclinedLine,
  namesSolveOnly,
  ordinaryModelName,
  ordinaryRoutes,
  solveOnlyLane,
  solveOnlyModel,
  solveOnlyOffered,
  solveOnlyRoutes,
  solveOnlyUnofferedLine,
} from './solve-only.ts';

/** How long the end card waits, in all, to name the solvers of its results: the names are only a label. */
const solverNameBoundMs = 10_000;
import { maintenanceRefusal, maintenanceUnderWay } from './maintenance.ts';
import {
  checkHarnesses,
  harnesses,
  installArgv,
  olderThan,
  shown,
  terminalRunner,
  type HarnessRunner,
} from './harness-setup.ts';
import { spendBasis } from './spend-label.ts';
// The go-v2 commands of the LOCAL DEVELOPMENT build. This controller connects the terminal, the local
// account and journal, and the workflow driver; it decides nothing about research itself.
import * as fs from 'node:fs/promises';
import { providerNames as sharedProviderNames } from '../ui/names.ts';
import path from 'node:path';
import os from 'node:os';
import { memoryScopeNotice } from '../providers/memory-scope.ts';
import { checkMacSolveJob } from '../providers/codex-sandbox.ts';
import {
  isWsl1Kernel,
  nativeComputationPlatforms,
  supportsNativeComputation,
  wsl1Conversion,
} from '../providers/computation-platform.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  closeAttemptConfirmation,
  completionRecordSchema,
  failureRecordSchema,
  proposalSchema,
  researchContractRevision,
  guestLoginRequestSchema,
  invocationPlanSchema,
  type UsageConversion,
  supportsSubfieldHelpers,
  supportsRunFallback,
  supportsInterruptResume,
  refuteClaimWorkType,
  targetCardSchema,
  targetTextSchema,
  type researchOperations,
  leadSourceMatches,
  supportsResultHeadline,
  supportsVerificationBackTranslation,
  supportsFidelityLabel,
  supportsSuppliedProof,
  supportsProofHint,
  supportsRereviewLabel,
  supportsVerifyOutputLimit,
  supportsVerifyTargetResults,
  supportsNoveltyByOthers,
  supportsNoveltyPapers,
  supportsSuppliedPapers,
  supportsBlindStopCause,
  supportsDroppedHypotheses,
  helperRefreshInterval,
  supportsProviderSubset,
  supportsSessionRevoke,
  supportsSpendMinimum,
  runPreviewText,
  type ExecutionProfile,
  type NoveltyCheck,
  type NoveltyLane,
  subfieldDiscipline,
  maxRunSlot,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import type { CliContext, OutputStream } from '../context.ts';
import { EXIT } from '../exit-codes.ts';
import { LOCAL_DEVELOPMENT, termsVersion, type BuildProfile } from '../profile.ts';
import { FileServiceHolds, type ServiceHolds } from './service-holds.ts';
import type { HttpClient } from '../http.ts';
import { resolveResultsPath } from '../paths.ts';
import { runIndexLockDirFor, runIndexRoot } from '../persistence/run-index-file.ts';
import {
  afterSolve,
  leanLock,
  solvedRun,
  supportedEndCard,
  type SolvedRun,
  type AutomaticCheck,
  checkChoices,
  checkFlags,
  resumedCheckFlags,
  type CheckDefaults,
  type RunChecks,
} from './after-solve.ts';
import { type OpenRun, runSlots, resumeRuns, runLabel, slotQuery as queryForSlot } from './run-slots.ts';
import { readArtifactJson } from './artifacts.ts';
import { isWsl, isWslWindowsPath, wslWindowsDriveMessage } from '../windows.ts';
import { automaticRetryWords, TransportError } from '../http.ts';
import { noteNewerRelease, RELEASES } from './update.ts';
import { withInterrupt } from '../interrupt.ts';
import { PrivateStoreError } from '../persistence/private-store.ts';
import { crossingLines, previewLines, readTargetRecord } from './history.ts';
import { sharesRunHistory } from './shared-history.ts';
import { overallEstimate, overallEstimateWords, runParts, stageEstimateReader } from './stage-estimates.ts';
import { GoProgress } from './go-progress.ts';
import {
  findingRows,
  runAction,
  continuationStep,
  headlinePartial,
  resultHeadline,
  resultRows,
  answerRow,
  resultMet,
  selectedTargetCard,
  targetSubject,
  summaryRows,
  verdictRows,
} from './go-output.ts';
import type { CardRow, CardTone, NextAction } from '../ui/card.ts';
import { elapsedText } from '../ui/stage.ts';
import {
  changedSince,
  checkContractRevision,
  verificationRoutePass,
  checkLimit,
  checkAccess,
  checkRoute,
  probeWithinLimit,
  checkRoutes,
  noveltyCheckRoutes,
  publicationCheckRoutes,
  type CheckRoute,
  promptPolicies,
  routeCheckFile,
  checkSpendBound,
  unboundedCheckRoute,
  RouteCheckStore,
  uncheckedApiKeyRoutes,
  uncheckedRoutes,
  verificationCheckRoutes,
} from './route-check.ts';
import type { PaidCredits } from '../providers/paid-credits.ts';
import { SubscriptionExecutor } from '../providers/subscription.ts';
import { emptyCommandStop } from '../providers/solver-notices.ts';
import { ProviderError } from '../providers/types.ts';
import type { LiveProgress } from '../providers/live-progress.ts';
import { ImmutableFileError } from '../persistence/atomic-file.ts';
import { PublicationHandoffError } from './publish/record.ts';
import { displayPath, sanitizeTerminalText } from '../text.ts';
import { anonymousNotice, LAUNCH_CONTRIBUTION_NOTICE } from './anonymous.ts';
import {
  finalSummary,
  restartedParts,
  continuedParts,
  startedParts,
  workflowOutcome,
  type GoSkipped,
  type RunLane,
  type RunSummaryPart,
  type LaneRefusal,
} from './run-summary.ts';
import { LocalUi, PromptCancelled } from '../ui/local.ts';
import { exactLine, submittedLines } from '../ui/target.ts';
import { providerKeySchema } from '../persistence/accounts.ts';
import { BYOK_VERSION } from '../workflow/readiness.ts';
import { BYOK_NOTICE, type SetupPrompts } from '../workflow/setup.ts';
import { LaunchAccounts, launchAccountFile, type LaunchAccount } from './accounts.ts';
import {
  decisions,
  driveWorkflow,
  nextUp,
  giveBackLease,
  holdsReceipt,
  replaceUnknownWait,
  type DriverEvent,
  type DriverStop,
} from './driver.ts';
import {
  LaunchJournal,
  LaunchJournalError,
  launchJournalRoot,
  localLaunchHistory,
  type LocalLaunchInvocation,
  newLaunchInvocation,
  isArchived,
  onJournalRecovery,
  onJournalSize,
  onJournalWait,
  type StoredInvocation,
  ownInvocations,
  type JournalRecovery,
  type LaunchInvocation,
} from './journal.ts';
import { adoptBeforeCommand, developmentStateRoot } from './adoption.ts';
import {
  endLine,
  endedWithoutResearch,
  goAgainText,
  goRestartLine,
  maxGoRestarts,
  nothingLeftToRank,
  openLeadAdvice,
  openLeadRows,
  openLeads,
  preparationKnownResult,
  publicPageRows,
  settledLine,
  solveRefusedLine,
  type KnownResultCitation,
  type OpenLead,
} from './ends.ts';
import {
  attemptsForTarget,
  NoveltyIndex,
  type NoveltyIndexEntry,
  targetSelectorLine,
  NoveltyIndexError,
  noveltyIndexFile,
} from './novelty-index.ts';
import { awaitService, outage, type ReconnectOptions } from './reconnect.ts';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import { runNoveltyCommand, syncPendingNovelty } from './novelty-command.ts';
import { ownNames } from './own-name.ts';
import { wslPath } from './supplied-file.ts';
import type { PaperFile } from './supplied-paper.ts';
import {
  runVerificationCommand,
  lockVerificationAttempt,
  savedVerificationAttempts,
  type OnFrozenVerificationStatement,
} from './verification-command.ts';
import { shellWord } from './verification-supplied.ts';
import { publicationSyncCursor, syncPublications } from './publish/sync.ts';
import {
  journalPublicationHandoffs,
  publicationDraftPrefixMatches,
  syncPublicationRecovery,
} from './publish/recovery.ts';
import { openPublicationHandoff } from './publish/handoff.ts';
import { runPublicationCommand } from './publish/command.ts';
import { publishUnavailable, publishUnavailableLine } from './publish/evidence.ts';
import type { LookupReader } from './novelty-http.ts';
import type { VerificationPhaseExecutor, VerificationSessionBudget } from './verification-phase.ts';
import { verificationHttpClient } from './verification-http.ts';
import { verificationToolchainRoot, type ensureVerificationToolchain } from './verification-toolchain.ts';
import {
  type ResultsFolder,
  ResultsFolderError,
  resultsDirectoryEntries,
  resultsFolderName,
  relocationDestination,
  resultsFolderWorkflow,
  sameResultsFolder,
  writeResultsFolder,
} from './results.ts';
import { catalogTargetsSchema, issueText } from './output.ts';
import {
  refreshHelper,
  HelperPublishError,
  HelperRouteError,
  mayWriteAfterResearch,
  saveHelperFailure,
  type DroppedLessons,
} from './helpers.ts';
import { taskInstructionsSchema } from './engine.ts';
import { launchProposalLines, targetCardLines } from './proposal.ts';
import {
  accessChoices,
  accessValue,
  ALL_FIELDS,
  fieldChoices,
  readRegistries,
  workTypeChoices,
  type ClientMode,
  type ClientProvider,
  scoutingOverride,
  selectionRefusal,
} from './registries.ts';
import { edgeWords, launchMutation, LaunchService, LaunchServiceError, serviceWords } from './service.ts';
import { LaunchSession, settlingRefusals, switchReasons, type LaunchTask, type LaunchWorkflow } from './session.ts';
import { repairExecutionId } from './repair.ts';
import {
  findInCaptureFromEnd,
  loadLaunchPrepared,
  privateDirectory,
  unreplaceableAncestors,
} from '../providers/storage.ts';
import {
  weeklyReading,
  weeklyUsageSharesAcross,
  yourWeekText,
  type WeeklyReading,
  type WeeklyUsageExecution,
} from './weekly-usage.ts';
import {
  creditsHeldLine,
  knownUsageReset,
  sharedUsageReset,
  remaining,
  resetTime,
  usageStopLine,
  usageWaitLine,
} from './usage-pause.ts';
import { launchEvidenceStore, LaunchTransfer } from './transfer.ts';
import {
  isVerificationPrefix,
  publicationDraftHintSelector,
  verificationHintSelector,
} from './verification-selector.ts';

export type LaunchCommand =
  | { kind: 'helpers'; subfield?: string }
  | { kind: 'logout' | 'target' }
  | { kind: 'close'; slot?: number }
  /** #179: see `Command` in src/args.ts. */
  | { kind: 'setup'; recheck?: true }
  /** #192 W8: see `Command` in src/args.ts. */
  | { kind: 'login'; noWait?: true; json?: true }
  | { kind: 'resume'; now?: true; slot?: number }
  | { kind: 'publish'; all?: boolean; draftAttemptId?: string; selector?: string; formalizer?: ClientProvider }
  | { kind: 'check'; novelty?: true; verify?: true; publish?: true }
  | {
      kind: 'novelty' | 'verify';
      selector: string | null;
      yes: boolean;
      formalizer?: ClientProvider;
      doi?: string;
      /** `novelty --update`: the person's own copies of papers earlier checks could not read; empty when asked for. */
      update?: readonly PaperFile[];
      /** `novelty --hide`: texts masked in the person's copies before a provider is given them. */
      hide?: readonly string[];
      /** go-v2.63: `verify --provider`, the saved providers this check may use. */
      providers?: readonly ClientProvider[];
      /** #192 W8b: `verify --proof`: a supplied formalization, its main Lean file and its Verification.lean. */
      proof?: readonly string[];
      /** #192 W8b: the supplied main declaration, when not the main file's last top-level theorem. */
      declaration?: string;
      /** `verify --citations`: a JSON file naming the published theorem each cited premise of a supplied proof is from. */
      citations?: string;
      /** go-v2.66: `verify --hint` / `--hint-file`, for the check's proof rounds; public. */
      hint?: { text: string | null; file: string | null };
      /** #179: `verify --again`: a full new check of the one attempt named, though its last one passed. */
      again?: true;
    }
  | {
      kind: 'go';
      afterSolve?: CheckDefaults;
      path: string | null;
      workTypes?: readonly string[];
      fields?: readonly string[];
      subfields?: readonly string[];
      choose?: true;
      /** #192 (W5): see `Command` in src/args.ts. */
      yes?: true;
      acceptTerms?: true;
      json?: true;
      providers?: readonly ClientProvider[];
      /** go-v2.78: see `Command` in src/args.ts. */
      slot?: number;
    }
  | {
      kind: 'run';
      afterSolve?: CheckDefaults;
      target: string | number;
      fresh: boolean;
      slot?: number;
      /** `--yes`: "Run anyway?" after the preview's warnings is answered Yes, in a terminal or outside one. */
      yes?: true;
      /** go-v2.46: `--hint` and `--hint-file`, read before anything is asked or started. */
      hint?: { text: string | null; file: string | null };
      /** go-v2.63: `run --provider`, the saved providers this attempt may use. */
      providers?: readonly ClientProvider[];
    }
  | { kind: 'seed'; count: number }
  // R2 (go-v2.36): hidden admin command; one more critique of a stored result whose review is unavailable.
  | { kind: 'recritique'; resultRevisionId: string }
  | { kind: 'sync'; path: string | null; attemptId?: string; relocate?: true };
/** What the participant is asked. Each answer of `null` means "not now": nothing is sent. */
export interface LaunchPrompts {
  targetText(initial: string | undefined, signal: AbortSignal): Promise<string | null>;
  confirmTarget(resolved: boolean, signal: AbortSignal): Promise<'confirm' | 'revise' | 'withdraw' | null>;
  /** True continues the search; false ends it, which closes the attempt. */
  continueSearch(signal: AbortSignal): Promise<boolean | null>;
  restartOrWithdraw(signal: AbortSignal): Promise<'restart' | 'withdraw' | null>;
  /** Closing ends the attempt; a late receipt for it is then evidence only. Never preselected. */
  closeAttempt(signal: AbortSignal): Promise<boolean | null>;
  /**
   * U1b (go-v2.33): for provider calls with an unknown outcome, continue in a new session from the accepted input, or
   * close the attempt. Never preselected. Without it, only closing is offered.
   */
  unknownOutcome?(signal: AbortSignal): Promise<'continue' | 'close' | null>;
  /** #57 R7c: whether to run the route check now. It calls the providers, so it is never preselected. */
  routeCheck(signal: AbortSignal): Promise<boolean | null>;
  /**
   * go-v2.46: `run`'s hint question after the preview, re-asked with the last answer after a refused file. Null outside
   * an interactive terminal; an empty answer skips it.
   */
  runHint?(initial: string, signal: AbortSignal): Promise<string | null>;
  /** HW1: `run`'s "Run anyway?" after a warning; without it, the terminal asks (or, outside one, the defaults apply). */
  runAnyway?(signal: AbortSignal): Promise<boolean | null>;
}
interface ResumeBatch {
  waiting?: Array<(exitCode: number) => Promise<void>>;
  accountId: string;
  runs: OpenRun[];
}
/** What a command knows about paid Codex credits: whether they were allowed, and what was held for want of a yes. */
export interface CommandCredits extends PaidCredits {
  /** The command (or the step it started itself) that is running now, and the slot of its run (1: the default). */
  running: {
    command: LaunchCommand;
    slot: () => number;
    account: () => string | undefined;
    invocation: () => string | undefined;
  } | null;
  /** The one that was held at the plan's limit last; null when none was. */
  held: HeldCredits | null;
}
/** What a yes is about: this command, as this account, and for a run this very invocation. */
export interface HeldCredits {
  command: LaunchCommand;
  slot: number;
  accountId: string | undefined;
  invocationId: string | undefined;
  /** Codex could not say what is left of the plan. */
  unread: boolean;
}
export const commandCredits = (): CommandCredits => {
  const credits: CommandCredits = {
    allowed: false,
    running: null,
    held: null,
    hold(_resetsAt, unread = false) {
      const { running } = credits;
      if (running)
        credits.held = {
          command: running.command,
          slot: running.slot(),
          accountId: running.account(),
          invocationId: running.invocation(),
          unread,
        };
    },
  };
  return credits;
};
const isCheck = ({ kind }: LaunchCommand) => kind === 'novelty' || kind === 'verify';
/**
 * The command that goes on with what was held. A paused run is resumed before its plan's reset, which `--now` asks for;
 * a check ended without its result, so it is run again (the question says so).
 */
export function creditsCommand({ command, slot }: Pick<HeldCredits, 'command' | 'slot'>): LaunchCommand {
  if (isCheck(command) || command.kind === 'publish') return command;
  return { kind: 'resume', now: true, ...(slot > 1 && { slot }) };
}
export interface LaunchOptions {
  /** A slot chosen from this command's account snapshot, rechecked before reconciliation. */
  readonly selectedRun?: { batch: ResumeBatch; run: OpenRun };
  /** #192 (W5): receives the parts of `go --json`'s summary as the command reaches them. */
  readonly summary?: (part: RunSummaryPart) => void;
  /** #192 W8: receives the browser sign-in `login --no-wait` handed to a person (no device code: that stays here). */
  readonly handOff?: (grant: SignInHandOff) => void;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  /** #58: the kernel release (`os.release()`), which tells WSL1 from WSL2 and native Linux. */
  readonly release?: string;
  /** The source gate enforces this role allowlist before preparing or dispatching any provider. */
  readonly gateRoles?: ReadonlySet<string>;
  readonly httpClient?: HttpClient;
  /** C6: where refused request budgets are remembered across commands; otherwise this profile's state. */
  readonly serviceHolds?: ServiceHolds;
  readonly accounts?: LaunchAccounts;
  readonly signal?: AbortSignal;
  /** #164: how long and how often a command whose lease lapsed asks the service again (tests). */
  readonly reconnect?: ReconnectOptions;
  /** Source-only seam: the adapter for a task. The installed client always uses the official CLIs. */
  readonly executor?: VerificationPhaseExecutor;
  readonly prompts?: LaunchPrompts;
  /** Scripted `setup` answers (tests); otherwise the terminal's own prompts. */
  readonly setupPrompts?: SetupPrompts;
  /**
   * #157: a scripted answer to the next-candidate question `go --choose` asks, in place of the terminal's: `start`,
   * or the catalog number of another ranked candidate. Given the ranked candidates and the next one's rank.
   */
  readonly nextCandidate?: (
    candidates: readonly { rank: number; targetNo: number | null; title: string | null; triedBefore?: boolean }[],
    nextRank: number
  ) => Promise<'start' | number>;
  /** Source-only seam (#134): runs a harness install or sign-in; otherwise on the participant's terminal. */
  readonly harnessRunner?: HarnessRunner;
  /** Source-only seam: the native adapter the route check runs on and reads harness versions from. */
  readonly native?: (root: string) => SubscriptionExecutor;
  /** 0.1.34: this command's answer about paid Codex credits, shared by everything it runs; set by `launchCommand`. */
  readonly paidCredits?: CommandCredits;
  /** With `paidCredits`: what the yes was about. The command it starts goes on with nothing else. */
  readonly continuing?: HeldCredits;
  /** Source live gates keep an isolated index while native authentication uses the caller's home. */
  readonly runIndexHome?: string;
  /** Source-only live gate receipt, emitted after the exact stored check is verified. */
  readonly onNoveltyCheck?: (check: NoveltyCheck) => void;
  /** Source-only live gate stops at the retained, compiler-frozen statement. */
  readonly onVerificationStatementFrozen?: OnFrozenVerificationStatement;
  readonly verificationStatementSpike?: true;
  /** The disposable live check can spend only what remains in its shared ledger. */
  readonly verificationSessionBudget?: VerificationSessionBudget;
  readonly publicationPaperLookup?: LookupReader;
  readonly screenLookup?: LookupReader;
  /** Tests: how long a novelty check waits before it asks a silent service again; null: it does not. */
  readonly lookupRetryMs?: number | null;
  readonly verificationToolchain?: typeof ensureVerificationToolchain;
}
/**
 * The go-v2 contribution notice. Under go-v2 all research content is public by default, the generated
 * prompts and the participant's own target descriptions included, so the go-v1 notice ("exact prompts and
 * context stay private") is not shown and its acceptance does not count here.
 */
// A changed notice is a new version: an account that accepted an older one is asked again before it researches.
export const LAUNCH_CONTRIBUTION_VERSION = '2026-12-13-launch-v3';
/** #150: a wait in plain words: seconds under two minutes, else whole minutes (rounded up). */
export const waitWords = (seconds: number) =>
  seconds < 120 ? `${seconds} second${seconds === 1 ? '' : 's'}` : `about ${Math.ceil(seconds / 60)} minutes`;
/** #150: what a command says, once, when the service first asks it to slow down. */
/** #167: where the standalone archives are; one installed from there is updated from there, not by npm. */
export const STANDALONE_RELEASES = `${RELEASES}/latest`;
/** 0.1.25: what to do about this machine's ColdHarvest records when a command cannot use them. */
export const LOCAL_RECORDS_HELP = 'https://github.com/cozuya/coldharvest-client/blob/main/docs/local-records.md';
/**
 * 0.1.25: records a newer ColdHarvest wrote are not damaged; this one is out of date for them. The release build's
 * wording is the owner's.
 */
export const newerRecordsLine = (
  profile: Pick<BuildProfile, 'kind'>,
  name: string,
  standalone = false,
  /**
   * The command to run instead of this one: `resume` when this command's start may already have reached the service,
   * or the run a `go --choose` handed off to, so that no new search is spent.
   */
  next?: { readonly command: string; readonly resume: boolean }
) => {
  const then = next
    ? `then run \`${next.command}\` ${next.resume ? 'to continue this attempt' : 'to start the problem you chose'}.`
    : 'then run this again.';
  return profile.kind !== 'release'
    ? `This machine's ColdHarvest records were written by a newer ColdHarvest build. Rebuild this checkout from the latest main, ${then}`
    : standalone
      ? `This machine's ColdHarvest records were written by a newer version of ${name}. Install the latest standalone archive from ${STANDALONE_RELEASES}, ${then}`
      : `This machine's ColdHarvest records were written by a newer version of ${name}. Update with \`npm i -g coldharvest@latest\`, ${then}`;
};
/** 0.1.25: the one line a command prints when it finished or set aside a save an interrupted command left. */
export const journalRecoveryLine = (recovery: JournalRecovery) =>
  recovery === 'finished'
    ? 'An earlier ColdHarvest command was interrupted while saving its records; that save has now been finished.'
    : 'An earlier ColdHarvest command was interrupted while saving its records; its unfinished save was set aside and the last complete records are used.';
/** 0.1.29: the one line a command prints the first time a save waits for another command's (parallel slots). */
export const journalWaitLine = 'Waiting for another ColdHarvest command to finish saving this account’s records…';
/**
 * The one line a command prints when a save leaves this account's records file past 48 MB (after compaction): saves
 * stop at 64 MB.
 */
export const journalSizeLine = (bytes: number) =>
  `This account's ColdHarvest records on this machine are getting full (${Math.floor(bytes / (1024 * 1024))} MB of 64 MB; saving stops at 64 MB). What to do: ${LOCAL_RECORDS_HELP}`;
/** How to update this ColdHarvest, for a client too old for the service (PROTOCOL_UNSUPPORTED). */
export const updateAdvice = (profile: Pick<BuildProfile, 'kind'>, name: string) =>
  profile.kind !== 'release' ? 'rebuild this checkout from the latest main' : `run ${updateCommand(name)}`;
/** 0.1.34: npx installs nothing to update: it runs the version it is asked for. */
const updateCommand = (name: string) => (name.startsWith('npx ') ? 'npx coldharvest@latest' : `${name} update`);
/**
 * E2 (go-v2.30): the one line a command prints when the service speaks a newer contract than this build. A source
 * install (the local development build) is updated from its checkout; a release build by `update` (0.1.34).
 */
export const outdatedLine = (profile: Pick<BuildProfile, 'kind'>, name: string) =>
  `This ${name} is out of date: run ${profile.kind === 'release' ? updateCommand(name) : 'pnpm install:local in your checkout'}`;
/** A one-run filter never changes the saved selection. Explicit subfields narrow their parent only. */
function selectionLabel(key: string) {
  return sanitizeTerminalText(key)
    .split('.')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).replaceAll('_', ' '))
    .join(' › ');
}
export function scoutingLine(
  {
    workTypes = [],
    fields = [],
    subfields = [],
  }: {
    workTypes?: readonly string[];
    fields?: readonly string[];
    subfields?: readonly string[];
  },
  allFields = false
) {
  const narrowed = new Set(subfields.map(subfieldDiscipline));
  const whole = fields.filter((key) => !narrowed.has(key));
  const types = workTypes.map(selectionLabel).join(', ');
  const where = [
    ...subfields.map(selectionLabel),
    ...whole.map((key) => (subfields.length ? 'All of ' : '') + selectionLabel(key)),
  ];
  return [types, allFields ? 'All fields' : where.join(', ')].filter(Boolean).join(' · ');
}

/** A valid list of subfields can be longer than the normal card excerpt. Keep every named filter. */
export function scoutingRow(
  label: 'This run' | 'Default',
  selection: Parameters<typeof scoutingLine>[0],
  allFields: boolean
) {
  return { label, value: scoutingLine(selection, allFields), exact: true } as const;
}

/** U1b (go-v2.33): why an attempt paused, in plain words; null for a reason this client does not know. */
export function pauseWords(reason: string | null): string | null {
  switch (reason) {
    case 'usage_exhausted':
      return 'a provider usage limit was reached.';
    case 'participant_interrupted':
      return 'it was stopped with Ctrl-C.';
    case 'time_limit':
      return 'a solve reached its time limit.';
    case 'dispatch_unknown':
      return 'a provider call was cut off (a crash or a lost connection), so its outcome is unknown.';
    case 'lease_expired':
      return 'this machine stopped reporting to the service before the attempt finished.';
    default:
      return null;
  }
}
const providerOptions = (providers?: readonly ClientProvider[]) =>
  (providers ?? []).map((provider) => ' --provider ' + provider).join('');

/** Keep the participant's slot and explicit options. Never echo the contents or path of a public hint. */
export function attemptRetry(command: Extract<LaunchCommand, { kind: 'run' | 'resume' | 'close' }>, confirm = false) {
  const slot = command.slot === undefined ? '' : ` --slot ${command.slot}`;
  if (command.kind === 'close') return `close${slot}`;
  if (command.kind === 'resume') return `resume${slot}${command.now ? ' --now' : ''}`;
  const hint = command.hint ? ' with the same --hint/--hint-file options' : '';
  return `run ${command.target}${slot}${command.fresh ? ' --fresh' : ''}${confirm || command.yes ? ' --yes' : ''}${providerOptions(command.providers)}${checkFlags(command.afterSolve)}${hint}`;
}

/** A known folder identifies a specific attempt even if the command itself has no slot flag. */
export function syncRetry(command: Extract<LaunchCommand, { kind: 'sync' }>) {
  if (command.path === null) return 'sync';
  const attempt = command.attemptId ? ` --attempt ${command.attemptId}` : '';
  const verbatim = sanitizeTerminalText(command.path, { maxLength: Number.MAX_SAFE_INTEGER }) === command.path;
  const path = verbatim && command.path.startsWith('--') ? '--path=' : '--path ';
  const folder = verbatim ? shellWord(command.path) : '<recorded-directory>';
  return `sync ${path}${folder}${attempt}${command.relocate ? ' --relocate' : ''}`;
}

// A slot can be reused before the first successful export. Only the full attempt ID stays unambiguous.
const exportAttempt = (name: string, id: string) => `${name} sync --path <directory> --attempt ${id}`;

export function retainedOnlyRecovery(
  name: string,
  slotOption: string,
  ended: boolean,
  exportToLinux: boolean,
  attemptId: string
) {
  if (slotOption) {
    if (ended)
      return { line: `The attempt has ended. Run ${exportAttempt(name, attemptId)} to write its results.`, next: null };
    return {
      line: `The attempt is still open. Use ${name} close${slotOption} to discard it, or ${name} resume${slotOption} where its recorded results folder can be used.`,
      next: null,
    };
  }
  const sync = name + (exportToLinux ? ' sync --path <directory>' : ' sync');
  const next = exportToLinux ? null : sync;
  if (ended) return { line: 'The attempt has ended. Run ' + sync + ' to write its results.', next };
  const action = exportToLinux ? 'export available results to Linux' : 'write available results';
  return { line: `Use ${sync} to ${action}, or ${name} close to discard the open attempt.`, next };
}

/**
 * go-v2.78 (owner, 2026-12-23): a `go` or `run` refused because an attempt is already open in its slot. That attempt is
 * as often as not running on another machine, so the lines say so first; then, to an account that may use numbered
 * slots (signed in, not a guest: whether the service offers them is its own to say), the next slot; then `resume`;
 * and `close` last, which would discard work running elsewhere.
 */
export function openAttemptLines(
  name: string,
  slot: number | undefined,
  paused: string | null,
  mayUseSlots: boolean,
  /** Whether this machine started that attempt (only there can `resume` continue it); null when unknown. */
  here: boolean | null
): string[] {
  const where = slot === undefined ? '' : ` in slot ${slot}`;
  const option = slot === undefined ? '' : ` --slot ${slot}`;
  const next = (slot ?? 1) + 1;
  return [
    paused
      ? `An attempt is already open${where}. It is paused: ${paused}`
      : `An attempt is already open${where}, and it may be running on another machine.`,
    ...(mayUseSlots && next <= maxRunSlot
      ? [
          `If your account can use numbered slots, ${slot === undefined ? 'add' : 'use'} --slot ${next}${slot === undefined ? '' : ' instead'} to start another beside it.`,
        ]
      : []),
    `${here ? `Run ${name} resume${option} to continue that attempt here.` : `Run ${name} resume${option} on the machine that started it to continue it there.`} ${name} close${option} discards it, including any work running elsewhere.`,
  ];
}
/** go-v2.78: a numbered slot the service does not offer this account (slots off, not its owner or an admin, past its limit). */
export const slotRefusedLine = (slot: number) =>
  `Slot ${slot} isn't available to this account on this service. Nothing was started. Run it again without --slot${slot > 2 ? ' or with a lower slot' : ''}.`;
/** U1b (go-v2.33): a solve stopped at its time limit, with one more session held for `resume`. */
export const timeLimitLine = (limit: { elapsedMs: number; deadlineMs: number }, name: string, slotOption = '') =>
  `Time limit reached after ${remaining(limit.elapsedMs)}. Your work is saved: run ${name} resume${slotOption} for one more ` +
  `session (up to ${remaining(limit.deadlineMs)}), or ${name} close${slotOption} to finish here.`;
export const throttleLine = (seconds: number) =>
  `The ColdHarvest service asked this client to slow down; waiting ${waitWords(seconds)} before trying again.`;
export { LAUNCH_CONTRIBUTION_NOTICE };
type StartOperation = 'startGo' | 'startRun' | 'startTarget' | 'startCollection' | 'startRecritique';
/** Admin commands that make no results folder and never solve: `seed` and `recritique` (R2) have no run of their own. */
const runless = (command: string) => command === 'seed' || command === 'recritique';
const invocationSlot = ({ startRequest }: Pick<LaunchInvocation, 'startRequest'>) =>
  startRequest && 'slot' in startRequest ? startRequest.slot : undefined;
// An explicit, known folder still selects its own attempt. A plain sync or a new path follows the default slot.
const defaultSyncAttempt = (value: StoredInvocation) =>
  !!value.workflow && !runless(value.command) && invocationSlot(value) === undefined;
/**
 * go-v2.64 (run 50): every profile a plan can dispatch: its role profiles and, where it pins one, the known-result
 * confirmation (a screen on the preparation model), which a route check must cover too.
 */
export const planProfiles = (plan: {
  roleProfiles: readonly ExecutionProfile[];
  knownResultConfirmation?: ExecutionProfile | undefined;
}) => [...plan.roleProfiles, ...(plan.knownResultConfirmation ? [plan.knownResultConfirmation] : [])];
/**
 * The completion records of this invocation the service acknowledged, newest first: an execution's record is uploaded
 * before its completion is sent, and a completion the service refused delivered nothing.
 */
const acknowledgedRecords = <Artifact>(entry: {
  uploads: readonly { label: string; artifact?: Artifact | null | undefined }[];
  executions: readonly { clientExecutionId: string; delivered: 'complete' | 'failure' | null }[];
}): { label: string; artifact: Artifact }[] => {
  const delivered = new Set(
    entry.executions
      .filter((execution) => execution.delivered === 'complete')
      .map((execution) => execution.clientExecutionId)
  );
  return [...entry.uploads].reverse().flatMap((upload) => {
    const match = /^record:(.+):complete$/u.exec(upload.label);
    return match && upload.artifact && delivered.has(match[1]!)
      ? [{ label: upload.label, artifact: upload.artifact }]
      : [];
  });
};
/**
 * go-v2.64 (run 50): a screen's known result, cited where its source proves it: the copy the screen read (the lead's own
 * address when it is among the readings, else another copy of the same work), with the lead's title and the
 * reformulation's locator.
 */
const knownCitation = (
  lead: {
    source: { url: string; title: string | null; locator: string | null; role: string; sourceId: string | null };
    reformulation?: { locator: string } | null | undefined;
  },
  sources: readonly {
    url: string;
    title: string | null;
    locator: string | null;
    role: string;
    sourceId: string | null;
  }[]
) => {
  const read =
    sources.find((s) => s.role === lead.source.role && s.url === lead.source.url) ??
    sources.find((s) => s.role === lead.source.role && leadSourceMatches(s, lead.source));
  return {
    url: read?.url ?? lead.source.url,
    title: lead.source.title ?? read?.title ?? null,
    locator: lead.reformulation?.locator ?? lead.source.locator,
    known: true as const,
  };
};
/** How a journaled command is named to the participant. */
const commandWords = (command: string) => (command === 'recritique' ? 'admin recritique' : command);
function missingStart(name: string, command: string, slot: number | undefined, unknown: boolean) {
  const option = slot === undefined ? '' : ' --slot ' + slot;
  const label = slot === undefined ? 'the default slot' : 'slot ' + slot;
  const prefix = 'The last ' + name + ' ' + commandWords(command) + option + ' from this machine ';
  return (
    prefix +
    (unknown
      ? `was never acknowledged, and another attempt is the latest in ${label}. This command sent nothing for it; whether it ran cannot be told from this machine.`
      : 'never reached the service. Nothing was started; run it again to start it.')
  );
}

type StartRequest = z.input<(typeof researchOperations)[StartOperation]['body']>;
/** Why a solve's pre-attempt rating was omitted, in the participant's words. */
const preAttemptText = {
  missing: 'it was not stated before the work began',
  late: 'it was stated after the work had begun',
  contradictory: 'the answer repeated it differently',
} as const;
const roleNames: Record<string, string> = {
  scout: 'scout',
  quick_screen: 'quick screen',
  novelty: 'prior-resolution screen',
  novelty_check: 'post-solve novelty check',
  formalize: 'Lean formalization',
  publish: 'publication',
  target_resolution: 'target resolver',
  solve_preparation: 'solve preparation',
  solve: 'solve',
  critique: 'critique',
};
const providerNames: Record<string, string> = sharedProviderNames;
const workRoot = (context: Pick<CliContext, 'env' | 'profile'>, account: string, invocation: string) =>
  path.join(path.dirname(launchJournalRoot(context.env, context.profile)), 'launch-work', account, invocation);

/** The attempt's results folder as recorded: its relocation (#106), its created workspace, or the path `go` was given. */
const savedFolder = (invocation: StoredInvocation) =>
  invocation.relocated ?? invocation.workspace?.path ?? invocation.destination;
function recordedResultsPath(invocation: StoredInvocation) {
  return savedFolder(invocation) ?? invocation.cwd;
}
/** #114: whether the recorded path is the results folder itself, not the directory its command ran in. */
const recordedFolder = (invocation: StoredInvocation) => !!savedFolder(invocation);

const reservesFolder = (workflow: LaunchWorkflow) =>
  !!workflow.runId || (workflow.status !== 'closed' && workflow.status !== 'completed');

// Without a manifest, find the newest run or live reservation. A GO that ended without a run may
// have handed its path to another attempt. Another machine may also have closed it since our last read.
async function resultsFolderOwner(
  invocations: readonly LocalLaunchInvocation[],
  given: string,
  service: LaunchService,
  receipt: string,
  signal: AbortSignal,
  attemptLocks: string
) {
  for (const entry of invocations.toReversed()) {
    if (entry.startRejected || (entry.workflow && !reservesFolder(entry.workflow))) continue;
    for (const folder of new Set([entry.relocated, entry.workspace?.path, entry.destination])) {
      if (!folder) continue;
      const same = await sameResultsFolder(given, folder).catch(() => null);
      if (same === null) return 'uncertain';
      if (!same) continue;
      if (entry.workflow?.runId) return entry;
      if (entry.workflow) {
        const { workflow } = await service.call(
          'getWorkflow',
          { workflowId: entry.workflow.id },
          undefined,
          receipt,
          signal
        );
        if (reservesFolder(workflow)) return entry;
      } else {
        // The start might still be in flight. Never replay a POST or adopt an attempt during sync.
        const release = await acquirePathLock(attemptLocks, path.join(attemptLocks, entry.invocationId)).catch(
          (error) => {
            if (error instanceof PathLockBusy) return null;
            throw error;
          }
        );
        if (!release) return 'busy';
        try {
          const lane = invocationSlot(entry);
          const { workflow } = await service.call(
            'latestWorkflow',
            {},
            undefined,
            receipt,
            signal,
            lane === undefined ? {} : { slot: String(lane) }
          );
          if (workflow?.invocationId === entry.invocationId && reservesFolder(workflow)) return entry;
        } finally {
          await release();
        }
      }
      break;
    }
  }
  return undefined;
}

function localResultPaths(invocations: readonly StoredInvocation[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const invocation of invocations) {
    if (invocation.workflow && invocation.relocated) paths.set(invocation.workflow.id, invocation.relocated);
    else if (invocation.workflow && invocation.workspace?.state === 'created')
      paths.set(invocation.workflow.id, invocation.workspace.path);
  }
  return paths;
}
// The raw corruption message includes an unqualified sync instruction. Recovery depends on the selected attempt.
const indexProblem = (error: unknown) =>
  error instanceof NoveltyIndexError && error.reason === 'corrupt'
    ? 'The run index cannot be read.'
    : sanitizeTerminalText(error instanceof Error ? error.message : String(error), { maxLength: 200 });

export async function launchCommand(
  command: LaunchCommand,
  context: CliContext,
  options: LaunchOptions
): Promise<number> {
  // #156 (B4): one interrupt scope spans a GO and the run that replaces it, so Ctrl+C between them stops both.
  if (!options.signal) return withInterrupt((signal) => launchCommand(command, context, { ...options, signal }));
  // #192 W8: `go --yes` and `go --json` never ask a question, in a terminal or not: whoever answers a prompt there may
  // not be the person (an agent working in a terminal). What only the person decides stops the command instead
  // (`needs_terms`, `needs_provider`), and only `--accept-terms` accepts the terms. Without stdin every prompt is
  // unavailable, as outside a terminal; the progress still renders for one, and Ctrl+C still interrupts.
  // A `login` that hands a sign-in to a person (`--no-wait`, `--json`) asks nothing either; nor does one that finishes a
  // handed-off sign-in (below). The contribution consent and setup are left for `go`, which stops for the person.
  if (
    context.stdin &&
    ((command.kind === 'go' && (command.yes || command.json)) ||
      (command.kind === 'login' && (command.noWait || command.json)))
  ) {
    const { stdin: _unasked, ...unasked } = context;
    context = unasked;
  }
  // 0.1.34: once the ChatGPT plan's limit is reached, Codex would go on with the account's paid credits. A step held
  // there ended as at any usage limit; the person is asked once, and a yes goes on at once, for this command only.
  if (!options.paidCredits) {
    const paidCredits = commandCredits();
    const code = await launchCommand(command, context, { ...options, paidCredits });
    const { held } = paidCredits;
    const asks = ['go', 'run', 'resume', 'novelty', 'verify', 'publish'].includes(command.kind);
    if (!held || !asks || options.signal.aborted) return code;
    // A paused run's card has said it; a check that ended there has not.
    const untold = isCheck(held.command) || held.command.kind === 'publish';
    // `go --json` has written its one line on standard output, which stays the only one.
    if (command.kind === 'go' && command.json) {
      if (untold) context.stderr.write(creditsHeldLine(held.unread) + '\n');
      return code;
    }
    const ui = new LocalUi(context).continued();
    if (untold) await ui.line(creditsHeldLine(held.unread));
    if ('yes' in command && command.yes) return code;
    let answer: boolean | null;
    try {
      answer = await ui.confirm(
        (isCheck(held.command) ? 'Run the check again now' : 'Go on now') +
          (held.unread ? '? Codex may spend your paid credits.' : ' with your paid Codex credits?'),
        options.signal
      );
    } catch (error) {
      if (error instanceof PromptCancelled) return EXIT.interrupted;
      throw error;
    }
    if (!answer) return code;
    paidCredits.allowed = true;
    // From here a stop at a limit is another provider's.
    paidCredits.held = null;
    // Only the run that was held goes on: a bare `resume` would take up every other open one as well.
    return launchCommand(creditsCommand(held), context, { ...options, paidCredits, continuing: held });
  }
  // #192 W8: `login --no-wait --json` writes its human lines to stderr and one line on stdout: the sign-in a person must
  // approve (`ask_human`), or how the command ended when it handed nothing off.
  if (command.kind === 'login' && command.json && !options.handOff) {
    let handed: SignInHandOff | null = null;
    let code: number = EXIT.internal;
    try {
      code = await launchCommand(
        command,
        { ...context, stdout: context.stderr },
        { ...options, handOff: (grant) => void (handed = grant) }
      );
    } finally {
      context.stdout.write(
        `${JSON.stringify(handed ? { action: 'ask_human', ...(handed as SignInHandOff) } : { outcome: code === EXIT.ok ? 'signed_in' : 'failed', exitCode: code })}\n`
      );
    }
    return code;
  }
  // #192 (W5): `go --json` writes its human progress to stderr and ends with one summary line on stdout, whatever the
  // outcome. A failure that escapes the command is summarized as failed before it is reported as usual.
  if (command.kind === 'go' && command.json && !options.summary) {
    let parts: RunSummaryPart = {};
    const write = (code: number) =>
      context.stdout.write(`${JSON.stringify(finalSummary(parts, code, `${context.commandName} login`))}\n`);
    // The progress renders for a terminal only when stdout is one too: with it redirected (`| jq`, `> summary.json`)
    // it is plain lines. Nothing prompts either way (above).
    const progress: OutputStream = context.stdout.isTTY
      ? context.stderr
      : {
          write: (text) => context.stderr.write(text),
          isTTY: false,
          ...(context.stderr.columns === undefined ? {} : { columns: context.stderr.columns }),
          ...(context.stderr.rows === undefined ? {} : { rows: context.stderr.rows }),
        };
    let code: number;
    try {
      code = await launchCommand(
        command,
        { ...context, stdout: progress },
        {
          ...options,
          // 0.1.25: a restarted `go` names the GOs it moved on from, and the next GO reports the rest anew. #193: so does
          // a run that continues one Opus 5.6 declined, which keeps the declined run's report beside it.
          summary: (part) => {
            parts = part.skipped
              ? restartedParts(parts, part.skipped)
              : part.continuing
                ? continuedParts(parts)
                : Object.assign(parts, part);
          },
        }
      );
    } catch (error) {
      write(EXIT.internal);
      throw error;
    }
    write(code);
    return code;
  }
  // 0.1.25: a GO that ended on a known result is followed, in the same command, by a new GO with the same options
  // (a new scout; the settled target is no longer offered), at most twice. An interrupt starts none.
  // #193: a `run` too, whose declined run the command may continue: its card's Usage and Time cover both.
  const span: GoSpan | undefined =
    command.kind === 'go' || command.kind === 'run'
      ? { startedAt: performance.now(), left: maxGoRestarts, skipped: [], spent: new Map() }
      : undefined;
  let next: Handoff = span ? { span } : {};
  // #193 (go-v2.69): a run Opus 5.6 declined (a start whose only route was a Claude subscription) continues the same
  // target at once on the ordinary route, in the same command: a run with no scout and no screen, continuing from the
  // declined one, with the same providers. An interrupt, another account or a sign-out starts none.
  const continueDeclined = async (code: number): Promise<number> => {
    const declined = next.declined;
    if (!declined || code !== EXIT.ok) return code;
    delete next.declined;
    const ui = new LocalUi(context).continued();
    if (options.signal?.aborted) {
      options.summary?.({ next: declined.run });
      await ui.line(
        `Interrupted: CH-${declined.targetNo} did not continue on ${declined.model}. Run ${declined.run} to start it.`
      );
      return EXIT.interrupted;
    }
    const active = await (
      options.accounts ??
      new LaunchAccounts(launchAccountFile(context.env, context.profile), { openAlexKey: context.openAlexKey })
    )
      .active()
      .catch(() => null);
    if (active?.accountId !== declined.accountId) {
      const line = active
        ? `Another account is now signed in on this machine, so CH-${declined.targetNo} did not continue on ${declined.model}. Run ${declined.run} to start it as that account.`
        : `This machine was signed out while the command ran, so CH-${declined.targetNo} did not continue on ${declined.model}. Run ${context.commandName} login, then ${declined.run} to start it.`;
      options.summary?.({ message: line, next: declined.run });
      await ui.line(line);
      return EXIT.setup;
    }
    options.summary?.({ continuing: true });
    const named =
      (command.kind === 'go' || command.kind === 'run') && command.providers?.length ? command.providers : null;
    return launchOnce(
      {
        kind: 'run',
        target: declined.targetNo,
        ...((command.kind === 'go' || command.kind === 'run') &&
          command.afterSolve && { afterSolve: command.afterSolve }),
        fresh: false,
        ...(declined.slot !== undefined && { slot: declined.slot }),
        ...(named && { providers: named }),
      },
      context,
      options,
      {},
      {
        run: declined.targetNo,
        accountId: declined.accountId,
        ...(next.checks && { checks: next.checks }),
        fallback: declined,
        ...(span && { span }),
        ...(next.interaction && { interaction: next.interaction }),
        ...(next.outdatedTold && { outdatedTold: true }),
        ...(next.maintenanceTold && { maintenanceTold: true }),
        ...(next.journalWaitTold && { journalWaitTold: true }),
        ...(next.journalSizeTold && { journalSizeTold: true }),
      }
    );
  };
  let code = await launchOnce(command, context, options, next);
  if (command.kind === 'resume' && next.resumeBatch) {
    // One terminal owns provider progress, questions and interrupts. Finish releasing each
    // attempt's locks before starting the next, even when one cannot continue here.
    const batch = next.resumeBatch;
    batch.waiting = [];
    for (const run of batch.runs) {
      if (options.signal.aborted) {
        code = EXIT.interrupted;
        break;
      }
      const result = await launchCommand({ ...command, ...(run.slot > 1 && { slot: run.slot }) }, context, {
        ...options,
        selectedRun: { batch, run },
      });
      if (result === EXIT.interrupted) {
        code = result;
        break;
      }
      if (result !== EXIT.ok) code = result;
      if (options.signal.aborted) break;
    }
    for (const verify of batch.waiting) await verify(code);
    return code;
  }
  while (span?.settled && code === EXIT.ok) {
    const { settled } = span;
    delete span.settled;
    if (options.signal.aborted) {
      if (settled.command) options.summary?.({ next: settled.command });
      await new LocalUi(context)
        .continued()
        .line(`Interrupted: no other problem was looked for. Run ${settled.again} again for another pick.`);
      return EXIT.interrupted;
    }
    // A GO this command starts on its own runs as the account the settled one ran as, or not at all: nothing is
    // counted or said of a restart that does not start, and `--json` keeps the settled GO's report.
    const changed = accountChangedLine(
      await (
        options.accounts ??
        new LaunchAccounts(launchAccountFile(context.env, context.profile), { openAlexKey: context.openAlexKey })
      )
        .active()
        .catch(() => null),
      settled.accountId,
      settled.again,
      context.commandName
    );
    if (changed) {
      options.summary?.({ message: changed, ...(settled.command && { next: settled.command }) });
      await new LocalUi(context).continued().line(changed);
      return EXIT.setup;
    }
    span.left--;
    span.skipped.push({ number: settled.number, reason: 'known_result' });
    // The next GO checks the account again where it reads it, and says the line first, under the same title.
    span.accountId = settled.accountId;
    span.again = settled.again;
    span.announce = goRestartLine(settled.number);
    options.summary?.({ skipped: span.skipped });
    // What this terminal command has said is said once across its GOs, as across a handoff.
    next = {
      span,
      ...(next.checks && { checks: next.checks }),
      ...(next.outdatedTold && { outdatedTold: true }),
      ...(next.maintenanceTold && { maintenanceTold: true }),
      ...(next.journalWaitTold && { journalWaitTold: true }),
      ...(next.journalSizeTold && { journalSizeTold: true }),
      ...(next.ordinaryOnly && { ordinaryOnly: next.ordinaryOnly }),
    };
    code = await launchOnce(command, context, options, next);
  }
  // #157: a GO whose participant chose another ranked candidate is closed, and an attempt starts on that one, for
  // the same account and into the results folder the GO was given.
  if (next.run === undefined || code !== EXIT.ok) return continueDeclined(code);
  // #192 (W5): the GO is closed; until the run reports its own end, the next step is that run.
  // go-v2.63: the providers named for the GO are named for its run too.
  const named = command.kind === 'go' && command.providers?.length ? command.providers : null;
  // go-v2.78: and a GO in a numbered slot starts its run in that slot.
  const goSlot = command.kind === 'go' ? (span?.selectedSlot ?? command.slot) : undefined;
  const numbered = goSlot && goSlot > 1 ? goSlot : undefined;
  const runCommand = `${context.commandName} run CH-${next.run}${numbered === undefined ? '' : ` --slot ${numbered}`}${providerOptions(named ?? undefined)}${checkFlags(command.kind === 'go' ? command.afterSolve : undefined)}`;
  options.summary?.({ next: runCommand });
  if (options.signal.aborted) {
    await new LocalUi(context).line(`Interrupted: CH-${next.run} was not started. Run ${runCommand} to start it.`);
    return EXIT.interrupted;
  }
  return continueDeclined(
    await launchOnce(
      {
        kind: 'run',
        target: next.run,
        ...(command.kind === 'go' && command.afterSolve && { afterSolve: command.afterSolve }),
        fresh: false,
        ...(numbered !== undefined && { slot: numbered }),
        ...(named && { providers: named }),
      },
      context,
      options,
      {},
      next
    )
  );
}

/** #192 W8: a browser sign-in handed to a person to approve: its link, its code and when it expires. */
export interface SignInHandOff {
  readonly url: string;
  /**
   * The page where the code can be typed, when the service names one other than the link (`verificationUri`). A research
   * sign-in keeps its sign-up intent in the link, so the service names no other page and this is absent.
   */
  readonly codeUrl?: string;
  readonly userCode: string;
  readonly expiresAt: string;
}

/**
 * #164: the last line of a busy-journal stop. A lock no live command explains is recovered; otherwise the other
 * command finishes first. A start that may already have reached the service is reconciled with `resume`, never
 * started again; one that sent nothing is the same command again with its original options, or,
 * after `go` handed off a picked candidate, that run, so no new search is spent.
 */
export function busyJournalStep(name: string, attempted: boolean, handoffRun?: number, slotOption = ''): string {
  return `If no other ${name} command is running, see ${LOCAL_RECORDS_HELP} about the lock it left; never remove a running command’s lock. Otherwise let it finish, then ${
    attempted
      ? `run ${name} resume${slotOption} to reconcile retained work`
      : handoffRun !== undefined
        ? `run ${name} run CH-${handoffRun}${slotOption} in the directory where its results folder should be made`
        : 'run the same command again'
  }.`;
}

/** #164: a run-index stop ends with what to do: wait for the other command, or repair the index. */
export function indexStopLine(error: NoveltyIndexError, name: string, again: string, slotOption = ''): string {
  if (error.reason === 'busy') return `${error.message} Let it finish, then run ${name} ${again} again.`;
  if (error.reason === 'corrupt' && slotOption)
    return 'The run index cannot be read. Restore a readable local index before retrying this slot.';
  if (error.reason === 'corrupt')
    return `The run index cannot be read. Run ${name} ${/^sync --path[ =]/.test(again) ? again : 'sync'} to rebuild it from the service.`;
  return `${error.message} Check that the run index files and their lock directory belong to this user and are private to it (${LOCAL_RECORDS_HELP}), then run ${name} ${again} again.`;
}

/** #157 D: the information line naming the candidate a GO starts on: `Next: CH-N title`. */
export function nextLine(candidate: { rank: number; targetNo: number | null; title: string | null }): string {
  if (candidate.targetNo === null) return `Next: candidate ${candidate.rank}`;
  return `Next: CH-${candidate.targetNo}${candidate.title ? ` ${sanitizeTerminalText(candidate.title, { maxLength: 80 })}` : ''}`;
}

/** Why `folder` cannot be a new attempt's results folder (its parent is missing, or it holds files), or null. */
async function unusableResultsFolder(folder: string): Promise<string | null> {
  const there = await fs.lstat(folder).catch(() => null);
  const parent = await fs.stat(path.dirname(folder)).catch(() => null);
  if (!parent?.isDirectory())
    return 'The results path’s parent directory does not exist, so its results folder cannot be made:';
  if (there && (!there.isDirectory() || (await resultsDirectoryEntries(folder)).length > 0))
    return 'The results path already holds files, and a new attempt’s results folder must be new or empty:';
  return null;
}

/**
 * E2 (go-v2.30/31): the warnings the service attached to the target a `run` selected or a `target` proposal chose:
 * earlier attempts on its exact statement, then a difficulty rating above 4 stars. Its own words, never a question.
 */
export function warningTexts(workflow: Pick<LaunchWorkflow, 'priorAttempts' | 'difficultyWarning'>): string[] {
  return [workflow.priorAttempts?.text, workflow.difficultyWarning?.text].filter((text): text is string => !!text);
}

/** #157: what a GO closed for another candidate hands to the run that replaces it. */
interface Handoff {
  solved?: SolvedRun;
  automaticCheck?: AutomaticCheck;
  checks?: RunChecks;
  resumeBatch?: ResumeBatch;
  run?: number;
  /** E2: the out-of-date notice was printed: one terminal command says it once, across a handoff too. */
  outdatedTold?: true;
  /** go-v2.54 (#164): a scheduled maintenance window was announced: once per terminal command, across a handoff. */
  maintenanceTold?: true;
  /** 0.1.29: a save waited for another command's: said once per terminal command, across a handoff too. */
  journalWaitTold?: true;
  /** The records file passed 48 MB: said once per terminal command, across a handoff too. */
  journalSizeTold?: true;
  /** go-v2.54: an attempt this command drives is under way, so a window ahead is said to it. */
  working?: true;
  accountId?: string;
  destination?: string | null;
  /** go-v2.61 (#192): how the GO was started; the run it hands off to was started the same way. */
  interaction?: 'terminal' | 'non_interactive';
  /** 0.1.25: the `go` command this GO, or the run it hands off to, is part of. */
  span?: GoSpan;
  /**
   * #193 (go-v2.69): the service refused a start naming the solve-only model (it offers none now; nothing was recorded),
   * so the command starts once more without it (`retryOrdinary`), and every later start of the command goes without it
   * (`ordinaryOnly`). Each names the account the refused start ran as: no start runs as another.
   */
  retryOrdinary?: string;
  ordinaryOnly?: string;
  /** #193: a run Opus 5.6 declined, which the command continues at once on the ordinary route (set by its end card). */
  declined?: DeclinedRun;
  /** #193: this run continues a declined one on the ordinary route (go-v2.69 `continueFrom`, fallback). */
  fallback?: DeclinedRun;
  /** #193: a GO handed its candidate to this run because Opus 5.6 declined it here earlier: it runs on the ordinary route. */
  declinedSkip?: true;
}

/** #193: a run Opus 5.6 declined: its workflow, its target, and the model its ordinary route runs. */
interface DeclinedRun {
  readonly workflowId: string;
  readonly targetNo: number;
  readonly model: string;
  /** The `run` to type for the same target on the ordinary route (with the attempt's `--provider` options and slot). */
  readonly run: string;
  readonly accountId: string;
  /** The declined run's numbered slot, which its continuation runs in. */
  readonly slot?: number;
}

/**
 * 0.1.25: why a GO the command would start on its own after a known result is not started: the account it ran as is
 * no longer the one signed in on this machine. Null when it still is. `again` is the `go` to type, quoted.
 */
export function accountChangedLine(
  active: { readonly accountId: string } | null,
  accountId: string,
  again: string,
  name: string
): string | null {
  if (active?.accountId === accountId) return null;
  return active
    ? `Another account is now signed in on this machine, so no other problem was looked for. Run ${again} to look for one as that account.`
    : `This machine was signed out while the command ran, so no other problem was looked for. Run ${name} login, then ${again} to look for one.`;
}

/**
 * 0.1.25: one `go` command across the GOs it starts and the run it may hand off to (#193: or a `run` and the run
 * continuing it). Its end card's Time and Usage rows cover all of it.
 */
interface GoSpan {
  selectedSlot?: number;
  retrySlot?: boolean;
  lostSlots?: Set<number>;
  runHint?: RunHint | null;

  readonly startedAt: number;
  /** How many more GOs the command may start on its own after a known result. */
  left: number;
  /** Each GO it moved on from, in order. */
  readonly skipped: GoSkipped[];
  /**
   * What each attempt of the command used, by invocation, as its card read it, with the usage conversion pinned in
   * its own plan.
   */
  readonly spent: Map<
    string,
    {
      readonly usage: WeeklyUsageExecution[];
      readonly readings: WeeklyReading[];
      readonly conversion: UsageConversion | null;
      /** Its usage could not be read. */
      readonly unread?: true;
    }
  >;
  /**
   * Set by a GO that ended on a known result and is followed by a new one: its target, the `go` to type again (quoted
   * for a line, and as a command when it can be spelled out) and its account.
   */
  settled?: {
    readonly number: number | null;
    readonly again: string;
    readonly command: string | null;
    readonly accountId: string;
  };
  /** The account the command's first GO ran as: a GO it starts on its own is never started as another. */
  accountId?: string;
  /** The `go` to type again, quoted, for a GO it then does not start. */
  again?: string;
  /** The line the next GO says first, under the same title. */
  announce?: string;
}

async function launchOnce(
  command: LaunchCommand,
  context: CliContext,
  options: LaunchOptions,
  next: Handoff,
  handoff?: Handoff
): Promise<number> {
  const notices = handoff ?? next;
  for (;;) {
    const code = await launchAttempt(command, context, options, next, handoff);
    // launchAttempt has printed the end card and released the run lock.
    if (code === EXIT.ok && next.solved) {
      const ui = new LocalUi(context).continued();
      const { stdin: _stdin, ...quiet } = context;
      const { summary: _summary, selectedRun, ...child } = options;
      const remaining = await afterSolve(next.solved, {
        name: context.commandName,
        signal: options.signal!,
        line: (message) => ui.line(message).catch(() => {}),
        ...(selectedRun?.batch.waiting && { waiting: selectedRun.batch.waiting }),
        execute: (check, automaticCheck) => launchAttempt(check, quiet, child, { automaticCheck }),
      });
      options.summary?.({ next: remaining });
    }
    if (options.signal?.aborted) return code;
    if (notices.span?.retrySlot) {
      delete notices.span.retrySlot;
      continue;
    }
    // #193: the service refused the solve-only model before allocation.
    if (!notices.retryOrdinary) return code;
    notices.ordinaryOnly = notices.retryOrdinary;
    delete notices.retryOrdinary;
  }
}
async function launchAttempt(
  command: LaunchCommand,
  context: CliContext,
  options: LaunchOptions,
  next: Handoff,
  handoff?: Handoff
): Promise<number> {
  const ui = new LocalUi(context);
  const auto = next.automaticCheck;
  if (auto) ui.continued();
  // Undefined means the end card did not qualify. Null means the qualifying attempt could not be read.
  let reportedAttempt: NoveltyIndexEntry | null | undefined;
  let reportedTarget: string | undefined;
  let slot = 'slot' in command ? command.slot : undefined;
  let runningInvocation: string | undefined;
  if (options.paidCredits)
    options.paidCredits.running = {
      command,
      slot: () => slot ?? 1,
      account: () => activeAccountId,
      invocation: () => runningInvocation,
    };
  const slotQuery = slot === undefined ? {} : { slot: String(slot) };
  let slotOption = slot === undefined ? '' : ` --slot ${slot}`;
  let slotLabel = slot === undefined ? 'the default slot' : `slot ${slot}`;
  // What this terminal command has said, shared with the attempt it hands off to.
  const notices = handoff ?? next;
  const span = notices.span;
  let secondRun = false;
  let automatic = false;
  let limit = 1;
  // 0.1.25: a GO this command starts after one a known result settled goes on under the same title, with one line.
  if (span?.announce) {
    ui.continued();
    await ui.line(span.announce);
    delete span.announce;
  }
  // A release build names its service and origin where a development build names the local backend.
  const releaseBuild = context.profile.kind === 'release';
  const backend = releaseBuild ? 'ColdHarvest' : 'the local backend';
  const accounts =
    options.accounts ??
    new LaunchAccounts(launchAccountFile(context.env, context.profile), {
      openAlexKey: context.openAlexKey,
      // Default commands share the same file with numbered runs.
      waitForWriter: true,
    });
  const indexFor = (
    participantId: string,
    service: LaunchService,
    receipt: string,
    claimedGuests: readonly string[] = [],
    pending = false
  ) =>
    new NoveltyIndex(context.env, participantId, service, receipt, options.runIndexHome, claimedGuests, pending, () =>
      accounts.claimedIndexReady(participantId, claimedGuests)
    );
  const name = context.commandName;
  // #192 (W5): the parts of `go --json`'s summary; nothing is collected without it.
  const summary = options.summary ?? (() => {});
  // go-v2.61 (#192): how this command was started, sent with a new guest and with every new attempt's start. Without
  // a terminal to ask in, or with go's options for a run without one, it is non-interactive: an operator can close those.
  const interaction: 'terminal' | 'non_interactive' =
    handoff?.interaction === 'non_interactive' ||
    (command.kind === 'go' && (command.yes || command.acceptTerms || command.json)) ||
    !ui.interactive()
      ? 'non_interactive'
      : 'terminal';
  next.interaction = interaction;
  /** go-v2.61: the service declined a start because runs without a terminal are closed. Nothing was started. */
  const nonInteractiveClosed = (error: unknown): boolean =>
    error instanceof LaunchServiceError && error.code === 'NONINTERACTIVE_CLOSED';
  const closedToNonInteractive = async (error: LaunchServiceError) => {
    const said = serviceWords(error);
    await ui.line(
      `${said ?? 'Runs started without a terminal are not being accepted right now.'} Nothing was started.`
    );
    summary({ outcome: 'refused', refusal: { code: error.code, message: said } });
    return EXIT.setup;
  };
  let stageEstimates: ReturnType<typeof stageEstimateReader> | null = null;
  // go-v2.46: a hint given as options is read before anything else (session, setup or service); a bad one starts
  // nothing. It is screened for credentials once the account's keys and receipt are known.
  // Retry the hint the person approved, even if the file at that path has changed.
  let optionHint = span?.runHint ?? null;
  if (command.kind === 'run' && command.hint && span?.runHint === undefined) {
    if (context.invocationCwd === null) {
      await ui.line('The invocation directory no longer exists. Change directory and run it again.');
      return EXIT.usage;
    }
    try {
      // Its form only: credentials are screened once the account store has passed the command's own storage checks.
      optionHint = await runHintFromOptions(command.hint, context.invocationCwd);
    } catch (error) {
      if (!(error instanceof RunHintError)) throw error;
      await ui.line(error.message + ' Nothing was started.');
      return EXIT.usage;
    }
  }
  let guestResearch = false;
  // #114: a separately mounted subdirectory (files/, lean/) of a results folder is refused like the folder itself.
  // A command's working directory, used before its folder is known, is checked only for its own backing mount.
  const resultsPathAllowed = async (location: string | null, folder = true) => {
    if (!(await isWslWindowsPath(location, context.env, { within: folder }))) return true;
    await ui.line(wslWindowsDriveMessage);
    return false;
  };
  let activeAccountId: string | undefined;
  // Set while `ch login`'s sign-in runs, also when a first research command offered it.
  let signingIn = false;
  /** This command as the participant would type it again, with its problem or count. */
  // The command to type again. A one-off selection is part of it: without its options the same words would
  // start research in the stored selection instead. A key that is not plain text for a shell is not spelled
  // out (it could not be shown exactly); the advice then says to repeat the options.
  let checkOptions = command.kind === 'go' || command.kind === 'run' ? checkFlags(command.afterSolve) : '';
  const selected = () => {
    if (command.kind !== 'go') return '';
    // go-v2.78: a GO in a numbered slot is typed again in that slot.
    const choose =
      (command.slot === undefined ? '' : ` --slot ${command.slot}`) +
      (command.choose ? ' --choose' : '') +
      checkOptions;
    const options = [
      ...(command.workTypes ?? []).map((key) => ['--work-type', key] as const),
      ...(command.fields ?? []).map((key) => ['--field', key] as const),
      ...(command.subfields ?? []).map((key) => ['--subfield', key] as const),
    ];
    if (!options.length) return choose;
    return options.every(([, key]) => /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(key))
      ? `${choose} ${options.map(([option, key]) => `${option} ${key}`).join(' ')}`
      : `${choose} with the same --work-type${command.subfields?.length ? ', --field and --subfield' : ' and --field'} options`;
  };
  /** go-v2.63: the command's own `--provider` options, kept in any command it prints to be typed again. */
  const ownProviders = () =>
    command.kind === 'go' || command.kind === 'run' || command.kind === 'verify'
      ? providerOptions(command.providers)
      : '';
  const retry = () => {
    switch (command.kind) {
      case 'sync':
        return syncRetry(command);
      case 'helpers':
        return 'helpers refresh ' + (command.subfield ? '--subfield ' + command.subfield : '--due');
      case 'run':
      case 'resume':
      case 'close':
        return attemptRetry(command);
      case 'seed':
        return `seed ${command.count}`;
      case 'recritique':
        return `admin recritique ${command.resultRevisionId}`;
      case 'check':
        return command.verify
          ? 'check --verify'
          : command.novelty
            ? 'check --novelty'
            : command.publish
              ? 'check --publish'
              : 'check';
      case 'publish':
        return [
          'publish',
          command.all && '--all',
          command.selector,
          command.formalizer && '--formalizer ' + command.formalizer,
        ]
          .filter(Boolean)
          .join(' ');
      case 'novelty':
      case 'verify':
        return [
          command.kind,
          command.selector,
          command.again && '--again',
          command.doi && '--doi ' + command.doi,
          command.update && '--update',
          command.formalizer && '--formalizer ' + command.formalizer,
          // #192 W8b: a supplied proof is named again by its files (as typed), or the same words would start a check
          // whose statement a model drafts.
          ...(command.kind === 'verify' && command.proof?.length
            ? [
                ...command.proof.map((file) => '--proof ' + shellWord(file)),
                command.declaration && '--declaration ' + shellWord(command.declaration),
                command.citations && '--citations ' + shellWord(command.citations),
              ]
            : []),
          command.yes ? '--yes' : null,
          ownProviders().trim() || null,
          // go-v2.66: a hint is asked for again, never echoed.
          command.kind === 'verify' && command.hint ? 'with the same --hint/--hint-file options' : null,
          // A person's file, or a name they hide, is never named back to them in a line that may be copied elsewhere.
          command.update?.length || command.hide?.length
            ? 'with the same ' +
              [...(command.update?.length ? ['--paper', '--file'] : []), ...(command.hide?.length ? ['--hide'] : [])]
                .join(', ')
                .replace(/, (?=[^,]*$)/u, ' and ') +
              ' options'
            : null,
        ]
          .filter(Boolean)
          .join(' ');
      default:
        return `${command.kind}${selected()}${ownProviders()}`;
    }
  };
  /**
   * #192 (W5): this `go` typed again with `extra` options added, keeping its own `--yes`, `--json` and one-off
   * selection. It never carries `--accept-terms`: only a person accepts the terms.
   */
  const goAgain = (...extra: string[]) => {
    if (command.kind !== 'go') return `${name} ${retry()}`;
    const flags = new Set([...(command.yes ? ['--yes'] : []), ...(command.json ? ['--json'] : []), ...extra]);
    return `${name} go${[...flags].map((flag) => ' ' + flag).join('')}${selected()}`;
  };
  /**
   * #192: terms not yet accepted stop the command for a person to read and accept them. The summary says what they
   * accept and what becomes public, never a command that accepts for them.
   */
  /** #192 W8: what a retry of `go` without `--yes` also needs, since setup outside a terminal is `--yes`'s. */
  const setupNeedsYes =
    'Setup without a terminal also needs --yes, which fills the rest of setup with stated defaults.';
  const needsTerms = () =>
    summary({
      outcome: 'needs_terms',
      action: 'ask_human',
      message:
        'A person must read and accept the ColdHarvest Terms of Use and contribution policy before anything runs. Ask them; do not accept on their behalf.' +
        (command.kind === 'go' && !command.yes ? ' ' + setupNeedsYes : ''),
      terms: {
        url: 'https://coldharvest.io/terms',
        version: termsVersion(context.profile),
        contributionPolicy: LAUNCH_CONTRIBUTION_VERSION,
        public:
          'Everything a run uses and produces is archived and public: its exact prompts and model inputs, any hint or target description, findings, ratings, and partial or failed results with their files. Provider credentials stay on this machine.',
      },
      next: null,
    });
  /**
   * #192: the providers a person named for this `go` (`--provider`); `--yes` never chooses one itself. go-v2.63: `run`
   * and `verify` take them too.
   */
  const namedProviders =
    (command.kind === 'go' || command.kind === 'run' || command.kind === 'verify') && command.providers?.length
      ? command.providers
      : null;
  /**
   * go-v2.63: the named providers, when they are a subset of the saved ones: this command uses only those. The saved
   * choice is never changed by naming providers. Null when every saved provider is used.
   */
  let narrowed: ReadonlySet<string> | null = null;
  /** go-v2.63: the default provider, or the first one named when the saved default is not among those used. */
  const runDefault = (account: LaunchAccount) => {
    const saved = account.settings.preferences.defaultProvider;
    return !narrowed || (saved !== null && narrowed.has(saved)) ? saved : (namedProviders?.[0] ?? saved);
  };
  /**
   * go-v2.63: what a printed next command adds to keep a narrowing: `--provider` for `run` and `verify`, and the one
   * provider used as `--formalizer` for `novelty` and `publish`. Empty when nothing was narrowed.
   */
  const keepProviders = (
    kind: 'run' | 'verify' | 'novelty' | 'publish',
    used: readonly string[] | null = narrowed && namedProviders
  ) =>
    !used?.length
      ? ''
      : kind === 'run' || kind === 'verify'
        ? used.map((provider) => ' --provider ' + provider).join('')
        : used.length === 1
          ? ' --formalizer ' + used[0]
          : '';
  /**
   * go-v2.63: the providers an attempt ran on when its plan routed only some of the saved ones (the rest are excluded
   * as not routed), whichever command started or resumed it; else this command's own narrowing, or null.
   */
  const attemptNarrowedTo = async (
    workflow: { plan: Parameters<LaunchTransfer['json']>[0] },
    at?: { transfer: LaunchTransfer; signal: AbortSignal }
  ): Promise<readonly string[] | null> => {
    const own = narrowed && namedProviders;
    if (!at) return own;
    try {
      const plan = await at.transfer.json(workflow.plan, invocationPlanSchema, at.signal);
      if (!plan.excludedSelections.some((entry) => entry.kind === 'provider_mode' && entry.reason === notRouted))
        return own;
      return [...new Set(plan.models.map((model) => model.provider))];
    } catch {
      if (at.signal.aborted) throw at.signal.reason;
      return own;
    }
  };
  /** The routes this command starts with: the saved ones, or (go-v2.63) only the named subset of them. */
  const runRoutes = (account: LaunchAccount) =>
    startRoutes(account).filter((route) => !narrowed || narrowed.has(route.provider));
  /** Set when `--yes` setup found no saved provider choice and none named: setup stops before saving anything. */
  let providerChoiceNeeded = false;
  /** Set when `--yes` setup took this command's `--accept-terms` as the contribution consent (saved only with setup). */
  let consentAccepted = false;
  const providerList = (providers: readonly ClientProvider[]) =>
    providers.map((provider) => providerNames[provider] ?? provider).join(' and ') || 'none';
  /**
   * #192: a provider choice only a person makes. `available` are the providers to choose from: those whose harness is
   * installed here, or (`saved`) the ones this machine is set up to use, which the named ones do not match. `missing`
   * are chosen ones (named or saved) whose harness is not installed: they are never dropped silently.
   */
  const providerChoice = async (
    available: readonly ClientProvider[],
    reason: 'none' | 'saved' | 'stale' | 'missing' = 'none',
    missing: readonly ClientProvider[] = [],
    signal?: AbortSignal
  ) => {
    const names = providerList(available);
    // go-v2.63: beside the saved providers, which of them have a harness installed here (a local version check, no
    // provider call), so a person can name the ones this machine can run.
    const installed =
      signal && (reason === 'saved' || reason === 'stale') ? await installedHarnesses(available, signal) : null;
    const here = installed ? ` Installed here: ${installed.length ? providerList(installed) : 'neither'}.` : '';
    await ui.line(
      reason === 'saved'
        ? `This machine is set up to use ${names}.${here} Name only providers it is set up to use (naming some of them uses only those, for this command), or run ${name} setup to change which providers ColdHarvest uses. Nothing was started.`
        : reason === 'stale'
          ? `This sign-in was made by an earlier version of ${name}, so it cannot use only some of the providers this machine is set up to use (${names}).${here} Run ${name} login, then run this again. Nothing was started.`
          : reason === 'missing'
            ? `${providerList(missing)} ${missing.length > 1 ? 'are chosen, but their harnesses are' : 'is chosen, but its harness is'} not installed on this machine (installed here: ${available.length ? names : 'neither'}). ${narrowed ? 'Install it, or name only providers installed here; nothing was saved' : `Install it, or run ${name} setup to choose again`}. Nothing was started.`
            : `No provider is chosen for ColdHarvest on this machine (installed here: ${names}). Run ${name} setup to choose. Nothing was started.`
    );
    const asked =
      reason === 'saved'
        ? 'A provider named is not one this machine is set up to use. Ask the person which of these to use (naming some of them uses only those, for this run); changing which are set up is theirs to do in setup.'
        : reason === 'stale'
          ? 'This sign-in predates using only some of the providers this machine is set up to use. Ask the person to approve a new sign-in (login), then run this again.'
          : reason === 'missing'
            ? 'A provider the person chose is not installed on this machine. Ask them to install it or to choose again; do not choose for them.'
            : 'A person must choose which provider subscriptions ColdHarvest may use on this machine. Ask them which of these to use; do not choose for them.';
    summary({
      outcome: 'needs_provider',
      action: 'ask_human',
      // Nothing from this setup was saved, the contribution consent included: the person gives it again with their
      // choice (this summary never offers a command that gives it for them).
      message: consentAccepted
        ? `${asked} Their acceptance of the terms was not saved either: they accept again when they choose.`
        : asked,
      providers: available.map((provider) => ({
        provider,
        label: providerNames[provider] ?? provider,
        ...(installed && { installedHere: installed.includes(provider) }),
      })),
      // A template for the person's answer: one `--provider` for each provider they choose.
      choose: goAgain(
        ...(available.length > 1 ? ['--provider <provider>', '[--provider <provider>]'] : ['--provider <provider>'])
      ),
      // Nothing this setup answered was saved.
      setupDefaults: [],
      next: null,
    });
    return EXIT.setup;
  };
  /**
   * #192 (W5): `go --yes` outside a terminal answers the setup it finds missing, each answer said on its own line:
   * provider access is the saved choice or the providers named with `--provider` (never one `--yes` picks; with
   * neither, or a chosen one not installed, setup stops for a person); the launch default work type and every field
   * are stated defaults. Nothing is installed or signed in. The contribution consent is the terms' (`--accept-terms`),
   * never `--yes`'s. It asks nothing, in a terminal too (#192 W8).
   */
  const setupDefaults: string[] = [];
  const stateDefault = async (text: string) => {
    setupDefaults.push(text);
    summary({ setupDefaults: [...setupDefaults] });
    await ui.line(text);
  };
  const yesSetup: SetupPrompts | null =
    command.kind === 'go' && command.yes
      ? {
          notice: async (text) => void (await ui.line(text, Number.MAX_SAFE_INTEGER, true)),
          consent: async () => {
            if (command.acceptTerms) return (consentAccepted = true);
            needsTerms();
            return false;
          },
          mode: async () => 'disabled',
          defaultProvider: async (enabled, initial) => {
            const chosen = initial && enabled.includes(initial) ? initial : enabled[0]!;
            await stateDefault(`Default provider (setup default): ${providerNames[chosen] ?? chosen}.`);
            return chosen;
          },
          key: async () => null,
          acknowledgeByok: async () => false,
          solverSeed: async () => true,
          select: async (question, choices, initial) => {
            let chosen = [...initial];
            let how = 'setup default';
            if (question === 'access') {
              // Provider access is a person's choice: the saved one, or the providers they named, each through its
              // subscription. With neither, every subscription offered is checked for an installed harness (a local
              // version check, no provider call), then setup stops for a person to choose; nothing is saved.
              const offered = choices.filter((choice) => choice.value.endsWith(':subscription'));
              const named = (namedProviders ?? []).map((provider) => accessValue(provider, 'subscription'));
              if (initial.length) how = 'saved choice';
              else if (named.length && named.every((value) => offered.some((choice) => choice.value === value))) {
                chosen = named;
                how = 'your choice';
              } else {
                providerChoiceNeeded = true;
                return offered.map((choice) => choice.value);
              }
            }
            const labels = chosen.map((value) => choices.find((choice) => choice.value === value)?.label ?? value);
            const what = question === 'access' ? 'Provider access' : question === 'workTypes' ? 'Work type' : 'Fields';
            await stateDefault(`${what} (${how}): ${labels.join(', ') || 'none'}.`);
            return chosen;
          },
          harness: {
            install: async () => false,
            afterFailure: async () => 'skip',
            signIn: async () => false,
          },
        }
      : null;
  // 0.1.25: a `go`'s time is the whole command's, across the GOs it started and the run it handed off to.
  const commandStarted = span?.startedAt ?? performance.now();
  const platform = options.platform ?? os.platform();
  const release = options.release ?? os.release();
  // #57/#58: a host that cannot run the solve starts no new provider work; saved receipts are still delivered.
  const solveHost =
    (options.gateRoles && !options.gateRoles.has('solve')) ||
    supportsNativeComputation(platform, options.arch ?? process.arch, release);
  // A receipt-only resume because the attempt's results folder is on a Windows drive: only `sync --path` exports it.
  let folderBlockedResume = false;
  const hostNeeds = async () => {
    await ui.line('Solves need ' + nativeComputationPlatforms + '.');
    if (platform === 'linux' && isWsl1Kernel(release)) await ui.line(wsl1Conversion);
  };
  const state = path.dirname(launchJournalRoot(context.env, context.profile));
  const resultsLocks = path.join(state, 'results-locks');
  const work = async (signal: AbortSignal): Promise<number> => {
    const freshSolve =
      (command.kind === 'go' || command.kind === 'run' || command.kind === 'target') &&
      (!options.gateRoles || options.gateRoles.has('solve'));
    if (freshSolve && !solveHost) {
      await hostNeeds();
      return EXIT.setup;
    }
    const wsl = isWsl(context.env);
    const attemptLocks = path.join(state, 'attempt-locks');
    const opensResearch = command.kind !== 'login' && command.kind !== 'logout' && command.kind !== 'setup';
    const journalOnly = command.kind === 'close';
    const savedDraft = command.kind === 'publish' && command.draftAttemptId;
    const standalone = command.kind === 'verify' || command.kind === 'novelty' || command.kind === 'publish';
    const runsWorkflow =
      opensResearch && !journalOnly && !standalone && command.kind !== 'sync' && command.kind !== 'check';
    const results = runsWorkflow || command.kind === 'sync' || (standalone && !savedDraft);
    const planCheck = command.kind === 'check' && !command.verify && !command.publish && !command.novelty;
    const privateRoots = [
      ...(opensResearch ? ['launch-journals'] : []),
      ...(command.kind === 'sync' ? ['attempt-locks'] : []),
      ...(results || planCheck ? ['launch-work'] : []),
      ...(results ? ['novelty-checks', 'results-locks'] : []),
      // #114: resume never opens route checks (only go, run and target offer one), so it does not require them.
      // go-v2.55: setup and login run the model-access probe there.
      ...((runsWorkflow && command.kind !== 'resume') ||
      command.kind === 'check' ||
      command.kind === 'setup' ||
      command.kind === 'login'
        ? ['route-checks']
        : []),
      ...(command.kind === 'verify' || (command.kind === 'publish' && !savedDraft) ? ['verification'] : []),
      ...(command.kind === 'publish' || command.kind === 'sync' ? ['publication'] : []),
    ];
    // Shared roots are checked for their own backing mount; an invocation's own evidence directories also for a
    // Windows drive mounted below them (#114), so another account's or attempt's mount never blocks this one.
    const privateStorageAllowed = async (locations: readonly string[], within = false) => {
      for (const location of locations) {
        if (!(await isWslWindowsPath(location, context.env, { within }))) continue;
        await ui.line(
          'ColdHarvest private files must live on the WSL Linux filesystem. Move your configured storage before retrying.'
        );
        return false;
      }
      return true;
    };
    const invocationEvidence = (account: string, invocation: string) =>
      launchEvidenceStore(path.join(workRoot(context, account, invocation), 'evidence'), account, invocation);
    const evidenceAllowed = (store: ReturnType<typeof launchEvidenceStore>) =>
      !wsl || privateStorageAllowed([store.root, store.blobRoot], true);
    if (
      wsl &&
      !(await privateStorageAllowed([
        launchAccountFile(context.env, context.profile),
        ...privateRoots.map((root) => path.join(state, root)),
        ...(opensResearch && !journalOnly
          ? ((index) => [index, runIndexRoot(index)])(
              noveltyIndexFile(options.runIndexHome === undefined ? context.env : { HOME: options.runIndexHome })
            )
          : []),
        ...(command.kind === 'verify' || (command.kind === 'publish' && !savedDraft)
          ? [verificationToolchainRoot(context.env)]
          : []),
      ]))
    )
      return EXIT.setup;
    const client = {
      name: 'coldharvest' as const,
      version: context.version,
      contractRevision: researchContractRevision,
    };
    // `logout` discards this machine's receipt whatever the service's state. go-v2.62: it first asks the service to end
    // that session, once and best effort, so a receipt left behind stops working at once; any failure to do so still
    // signs out here, and says so.
    if (command.kind === 'logout') {
      const active = await accounts.active();
      const guest = await accounts.guestState();
      let confirmedGuestReceipt: string | null = null;
      if (active?.receipt && guest?.participantId === active.accountId) {
        if (
          (await ui.confirm(
            'Signing out this guest permanently removes its only credential. Its anonymous research cannot later be attached to an account or resumed. Discard the guest receipt?',
            signal
          )) !== true
        ) {
          await ui.line('Guest receipt preserved; logout cancelled.');
          return EXIT.ok;
        }
        confirmedGuestReceipt = active.receipt;
      }
      const receipt = active?.receipt ?? null;
      let ended: 'ended' | 'already' | 'unknown' | null = null;
      if (receipt && supportsSessionRevoke(client.contractRevision)) {
        try {
          const reply = await new LaunchService(context.profile, options.httpClient).call(
            'sessionRevoke',
            {},
            { protocol: 'go-v2', client },
            receipt,
            signal
          );
          ended = reply.alreadyEnded ? 'already' : 'ended';
        } catch (error) {
          signal.throwIfAborted();
          // A receipt the service no longer accepts cannot be used again; anything else (an older service, a
          // maintenance window, no connection) leaves the session to expire on its own.
          ended =
            error instanceof LaunchServiceError &&
            ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'AUTH_REVOKED'].includes(error.code)
              ? 'already'
              : 'unknown';
        }
      }
      await accounts.logout(confirmedGuestReceipt, receipt);
      await ui.line(
        `${releaseBuild ? 'Signed out' : 'Local development receipt removed'}. Provider credentials and retained research remain on this machine.`
      );
      if (ended === 'ended') await ui.line('The server ended this session.');
      else if (ended === 'already') await ui.line('The server session had already ended.');
      else if (ended === 'unknown')
        await ui.line(
          'The server session could not be ended now' +
            (active?.validUntil
              ? `; unless used again, it expires at ${active.validUntil}.`
              : '; it expires on its own.')
        );
      if (receipt) await ui.line('Pending uploads require the original account.');
      return EXIT.ok;
    }
    const service = new LaunchService(
      context.profile,
      command.kind === 'verify' ? verificationHttpClient(options.httpClient) : options.httpClient,
      // #150: one plain line the first time the service asks this command to slow down; it then waits and retries.
      // C6: a longer wait is kept with this profile's state, so a rerun inside it is answered without a request.
      {
        throttled: (seconds) => ui.line(throttleLine(seconds)),
        ...((command.kind === 'go' || command.kind === 'run' || command.kind === 'resume') && {
          retryingStart: (seconds: number) => ui.line(`ColdHarvest is busy. Trying again in ${waitWords(seconds)}.`),
        }),
        // go-v2.54 (#164): work under way hears of a scheduled window from any reply, once per command.
        // Only to work already under way: a start or a command with nothing running hears the refusal alone.
        maintenance: async (window) => {
          const told = handoff ?? next;
          const line = told.maintenanceTold || !told.working ? null : maintenanceUnderWay(window);
          if (!line) return false;
          told.maintenanceTold = true;
          await ui.line(line);
          return true;
        },
        version: context.version,
        outdated: async (release) => {
          // The handoff's record is the first attempt's `next`, so both attempts of one command share it.
          const told = handoff ?? next;
          if (told.outdatedTold) return;
          told.outdatedTold = true;
          if (await noteNewerRelease(state, release)) await ui.line(outdatedLine(context.profile, name));
        },
        holds:
          options.serviceHolds ??
          new FileServiceHolds(
            path.join(path.dirname(launchJournalRoot(context.env, context.profile)), 'service-holds')
          ),
      }
    );
    const dead = (error: unknown) =>
      error instanceof LaunchServiceError &&
      ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'AUTH_REVOKED', 'IDEMPOTENCY_CONFLICT'].includes(error.code);
    // Client-go E (go-v2.25): a new guest refused over its Terms version is refused for good; the attempt is retired
    // so the Terms the participant accepts with an updated CLI can be sent. It is never sent again automatically.
    const termsRefused = (error: unknown) =>
      error instanceof LaunchServiceError && error.code === 'PROTOCOL_UNSUPPORTED';
    /** `acceptedTermsVersion`: the Terms the participant just accepted on the notice, for a new guest. */
    const signInGuest = async (recoverOnly = false, acceptedTermsVersion?: string) => {
      const existing = await accounts.activateGuest();
      if (existing) return existing;
      for (let start = 0; start < 2; start++) {
        const attempt = await accounts.guestAttempt(client, acceptedTermsVersion, interaction);
        const request = guestLoginRequestSchema.safeParse({ protocol: 'go-v2', ...attempt });
        try {
          if (!request.success) throw new LaunchServiceError('IDEMPOTENCY_CONFLICT');
          return await accounts.loggedGuestIn(await service.call('guestLogin', {}, request.data, null, signal));
        } catch (error) {
          // go-v2.61: a guest refused because non-interactive runs are closed is not kept either, so a later command in a
          // terminal asks for its own.
          if (termsRefused(error) || nonInteractiveClosed(error)) {
            await accounts.forgetGuestAttempt(attempt.idempotencyKey);
            // Recovering a pending guest before an account login is best effort: the login itself goes on.
            if (recoverOnly) return null;
            throw error;
          }
          if (!dead(error)) throw error;
          await accounts.forgetGuestAttempt(attempt.idempotencyKey);
          if (recoverOnly) return null;
          if (start === 1) throw error;
        }
      }
      throw new LaunchServiceError('AUTH_REQUIRED');
    };
    /**
     * `ch login` (and the sign-in it starts): saves the account, reports it and returns it.
     */
    // #192 W8: why a sign-in returned no account: handed to a person to approve, or its handed-off code expired.
    let signInStop: 'handed_off' | 'expired' | null = null;
    const noWait = command.kind === 'login' && command.noWait === true;
    const signIn = async (): Promise<LaunchAccount | null> => {
      signingIn = true;
      // A pending request is replayed exactly as it was first sent, with the identity of the build that
      // sent it. If the service refuses that replay for good (the session it created has expired or was
      // revoked meanwhile), the pending login is dropped and a new one is sent, once.
      const send = async (original?: Awaited<ReturnType<LaunchAccounts['loginAttempt']>>) => {
        const attempt = original ?? (await accounts.loginAttempt(client));
        try {
          return await service.call(
            'devLogin',
            {},
            { ...launchMutation(attempt.idempotencyKey), client: { ...client, version: attempt.client.version } },
            null,
            signal
          );
        } catch (error) {
          if (dead(error)) await accounts.forgetLogin(attempt.idempotencyKey);
          throw error;
        }
      };
      const login = async (): Promise<LaunchAccount | null> => {
        let guest = await accounts.guestState();
        // #179: a sign-in handed to a person is finished as it was issued. Recovering a pending guest enrollment first
        // would activate that guest and clear the grant the person may have approved; the enrollment stays pending, to
        // be recovered later, as when the service refuses it.
        if (guest && !guest.participantId && !(await accounts.browserAuthorization()).handedOff) {
          // A guest enrollment the service is refusing for now (a request budget, or a hosted service with no
          // published Terms) does not stand in the way of signing in to an account; its pending attempt is kept, so
          // a lost reply can still be recovered later.
          await signInGuest(true).catch((error: unknown) => {
            // #179: a guest recovered while an account is signed in here is kept beside it, not activated; the store
            // reports that as a conflict, and the sign-in goes on (it may claim the guest it now retains).
            if (error instanceof PrivateStoreError && error.reason === 'conflict' && !signal.aborted) return;
            if (
              !(
                error instanceof LaunchServiceError &&
                ['RATE_LIMITED', 'FORBIDDEN', 'NONINTERACTIVE_CLOSED'].includes(error.code)
              ) ||
              signal.aborted
            )
              throw error;
          });
          guest = await accounts.guestState();
        }
        const active = await accounts.active();
        const browser = await accounts.browserAuthorization();
        const guestReceipt = guest?.participantId === active?.accountId ? (active?.receipt ?? null) : null;
        let authorization = browser.pending;
        const retainedGuest = await accounts.retainedGuest();
        let guestProof = retainedGuest?.receipt ?? null;
        // The authorizing account and guest are both verified by the server. Keep the
        // guest credential until a successful, exact claim receipt is durably stored.
        const finishLogin = async (
          reply: Awaited<ReturnType<typeof send>>,
          browserFlow = false,
          deviceCode: string | null = null
        ) => {
          // A standalone development server has no website sign-in: there the development login itself claims this
          // install's retained guest, with the same notice, pending claim and receipt handling as a website sign-in.
          // A development claim this login records itself (none was pending): one a server refuses was never made.
          let freshDevelopmentClaim = false;
          if (!browserFlow) {
            const guestHere = await accounts.retainedGuest();
            if (releaseBuild || !guestHere) return accounts.loggedIn(reply);
            const staged = await accounts.guestState();
            // A claim already recorded is replayed (this account) or reconciled (another account) below, as after a
            // website sign-in, without asking again.
            freshDevelopmentClaim = !staged?.claim;
            if (freshDevelopmentClaim) {
              const anonymous = async (why: string) => {
                const account = await accounts.loggedIn(reply);
                await ui.line(why);
                return account;
              };
              // The participant decides, as in the browser: Enter attaches, Cancel signs in without attaching.
              if (!ui.interactive())
                return anonymous(
                  `Guest research was not attached: run ${name} login in an interactive terminal to attach it. Its runs stay with the guest, which this install keeps.`
                );
              // A guest receipt this server no longer accepts cannot prove the guest: no claim is recorded for it.
              const live = await service
                .call('session', {}, undefined, guestHere.receipt!, signal)
                .then((session) => session.participantId === guestHere.accountId)
                .catch((error: unknown) => {
                  if (dead(error) || (error instanceof LaunchServiceError && error.code === 'FORBIDDEN')) return false;
                  throw error;
                });
              if (!live)
                return anonymous(
                  'Guest research was not attached: this server no longer accepts the guest’s receipt. Its runs stay with the guest.'
                );
              const attach = await ui.acknowledge(
                `Signing in as ${sanitizeTerminalText(reply.participant.handle)} attaches this install’s completed guest research to that account: its runs move there and the guest ends. Open guest work must be finished or closed first.`,
                signal
              );
              if (attach !== true)
                return anonymous(
                  'Guest research was not attached. Its runs stay with the guest, which this install keeps.'
                );
            }
          }
          const accountOnly = async () => {
            if (
              (await ui.confirm(
                'Guest research is not confirmed as attached. Sign in to the selected account without attaching it, keeping the guest receipt and pending claim?',
                signal
              )) !== true
            )
              return null;
            const live = await service.call('session', {}, undefined, reply.receipt, signal);
            if (live.participantId !== reply.participant.id) throw new LaunchServiceError('INVALID_RESPONSE');
            return accounts.loggedIn(reply, browserFlow, deviceCode);
          };
          const guestNow = await accounts.guestState();
          const pending = guestNow?.claim;
          // A new account created in place from the guest keeps the guest's own participant ID: that verified
          // upgrade replaces the guest receipt and is not a login to another account.
          if (
            pending &&
            pending.accountId !== reply.participant.id &&
            guestNow?.participantId !== reply.participant.id
          ) {
            await ui.line(
              'A guest attachment is pending with another account. Sign in to the originally selected account to reconcile it.'
            );
            const separate = await accountOnly();
            if (separate) return separate;
            await accounts.saveAuthorization(null, deviceCode, reply.idempotencyKey);
            throw new PrivateStoreError('conflict');
          }
          // A sign-in approved without the attachment notice (a grant begun without the guest proof, for example
          // after the guest receipt was refused) never starts a claim: the account signs in, and the guest and its
          // research stay on this machine, anonymous.
          if (
            browserFlow &&
            !pending &&
            retainedGuest &&
            guestNow?.participantId !== reply.participant.id &&
            (await accounts.browserAuthorization()).claimGuestId !== retainedGuest.accountId
          ) {
            const account = await accounts.loggedIn(reply, true, deviceCode);
            await ui.line(
              'Guest research was not attached: this sign-in was approved without the attachment notice. The guest and its research stay on this machine, anonymous.'
            );
            return account;
          }
          const claim = await accounts.guestClaimAttempt(reply, deviceCode, retainedGuest, !browserFlow);
          if (!claim) return accounts.loggedIn(reply, browserFlow, deviceCode);
          try {
            const attach = async () => {
              const result = await service.call(
                'guestClaim',
                {},
                {
                  ...launchMutation(claim.idempotencyKey),
                  guestParticipantId: claim.guestParticipantId,
                  guestReceipt: claim.guestReceipt,
                },
                reply.receipt,
                signal
              );
              if (result.participantId !== reply.participant.id) throw new LaunchServiceError('INVALID_RESPONSE');
              return result;
            };
            await ui.request('Attaching this install’s anonymous research…', 'Guest research attached.', attach);
          } catch (error) {
            // A development server that predates development claims refuses one before doing anything: nothing was
            // attached, so the claim this login recorded is withdrawn and the account signs in on its own.
            if (freshDevelopmentClaim && error instanceof LaunchServiceError && error.code === 'FORBIDDEN') {
              await accounts.withdrawGuestClaim(reply.participant.id, claim.idempotencyKey);
              const account = await accounts.loggedIn(reply);
              await ui.line(
                'Guest research was not attached: this development server does not attach guest research on login. The runs stay with the guest, which this install keeps.'
              );
              return account;
            }
            // #147 S1: guest research that does not fit the account's storage, or the service's, is refused before
            // anything is attached. Nothing moved, so the claim is withdrawn (a later login would only be refused
            // again) and the account signs in on its own, with or without a terminal; the guest and its research stay.
            if (error instanceof LaunchServiceError && error.code === 'BODY_TOO_LARGE') {
              await accounts.withdrawGuestClaim(reply.participant.id, claim.idempotencyKey);
              const account = await accounts.loggedIn(reply, browserFlow, deviceCode);
              await ui.line(
                `${serviceWords(error) ?? 'The guest’s research does not fit this account’s storage.'} Guest research was not attached: its runs stay with the guest, which this install keeps. Signed in to ${sanitizeTerminalText(reply.participant.handle)} without them.`
              );
              return account;
            }
            if (error instanceof LaunchServiceError && error.code === 'WORKFLOW_ACTIVE') {
              // The guest stays selected only when it already was: another account is never switched to it.
              if (guestReceipt) await accounts.activateGuest();
              await ui.line(
                'Finish or close the guest’s active attempt first, then run ' +
                  name +
                  ' login again. Guest research and credential are retained.'
              );
            } else {
              await ui.line(
                'Guest research was not confirmed as attached. Its credential is retained; retry login with the same account to reconcile.'
              );
              if (
                error instanceof LaunchServiceError &&
                ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'AUTH_REVOKED', 'FORBIDDEN', 'IDEMPOTENCY_CONFLICT'].includes(
                  error.code
                )
              ) {
                const separate = await accountOnly();
                if (separate) return separate;
                await ui.line('Use an interactive login if you want to sign in without completing this attachment.');
              }
            }
            throw error;
          }
          const { account, guestKeys } = await accounts.attachedLogin(reply, browserFlow, deviceCode, claim);
          for (const { provider, outcome } of guestKeys) {
            const label = providerNames[provider] ?? provider;
            await ui.line(
              outcome === 'moved'
                ? `The guest’s ${label} API key now belongs to this account.`
                : `This account’s ${label} API key is kept. The guest’s ${label} API key was deleted from this machine; it stays valid at ${label} until you revoke it there.`
            );
          }
          return account;
        };
        let began = Boolean(authorization);
        for (let start = 0; start < 2; start++) {
          const attempt = await accounts.loginAttempt(client, guestReceipt);
          // A grant handed to a person was issued as it is: without the guest when its proof was refused then.
          if (
            authorization &&
            retainedGuest &&
            !guest?.claim &&
            !browser.handedOff &&
            browser.claimGuestId !== retainedGuest.accountId
          ) {
            await accounts.saveAuthorization(null, authorization.deviceCode, attempt.idempotencyKey);
            authorization = null;
            await ui.line(
              'The previous browser approval predates guest attachment. Approve a new sign-in to attach this install’s research.'
            );
          }
          if (authorization) {
            // #192 W8: a pending grant keeps the expiry it was issued with. One handed to a person that expired meanwhile
            // is not replaced by a new code nobody would see: only another sign-in that does not wait starts one.
            const issued = await accounts.browserAuthorization();
            const expired = issued.expiresAt !== null && Date.parse(issued.expiresAt) <= Date.now();
            if (expired || (noWait && issued.expiresAt === null)) {
              await accounts.saveAuthorization(null, authorization.deviceCode, attempt.idempotencyKey);
              const code = authorization.userCode;
              authorization = null;
              if (expired && issued.handedOff && !noWait) {
                await ui.line(
                  `The sign-in code ${code} expired at ${issued.expiresAt} before it was approved. Nothing was signed in; run ${name} login --no-wait to hand over a new code, or ${name} login to sign in here.`
                );
                signInStop = 'expired';
                return null;
              }
              if (expired)
                await ui.line(`The sign-in code ${code} expired before it was approved. Starting a new sign-in.`);
            }
          }
          if (!authorization) {
            const begin = (receipt: string | null) =>
              service.call('accountAuthorization', {}, { protocol: 'go-v2', client }, receipt, signal);
            const initial = await ui.request(
              releaseBuild ? 'Connecting to ColdHarvest…' : 'Connecting to local development account…',
              (result) => ('account' in result ? 'Development receipt saved.' : 'Browser authorization ready.'),
              async () => {
                try {
                  let grant;
                  try {
                    grant = await begin(guestProof);
                  } catch (error) {
                    if (!guestProof || !dead(error)) throw error;
                    await ui.line(
                      'The guest receipt cannot start a guest-bound authorization. Sign in to recover an account already created or reconcile an attachment.'
                    );
                    guestProof = null;
                    grant = await begin(null);
                  }
                  // Only a grant started with the guest proof shows the attachment notice, so only it can
                  // authorize a claim.
                  await accounts.saveAuthorization(
                    grant,
                    null,
                    attempt.idempotencyKey,
                    guestProof ? (retainedGuest?.accountId ?? null) : null
                  );
                  return { authorization: grant };
                } catch (error) {
                  if (
                    !(
                      error instanceof LaunchServiceError &&
                      error.code === 'DEV_MODE_UNAVAILABLE' &&
                      !releaseBuild &&
                      !browser.preferred &&
                      !began
                    )
                  )
                    throw error;
                  const reply = await send(attempt).catch((failure) => {
                    if (dead(failure)) return send();
                    throw failure;
                  });
                  return { account: await finishLogin(reply) };
                }
              }
            );
            if ('account' in initial) return initial.account!;
            authorization = initial.authorization!;
            began = true;
          }
          // Only a guest-bound grant shows the attachment notice in the browser and can attach guest research.
          if (retainedGuest && new URL(authorization.verificationUriComplete).searchParams.get('research') === 'guest')
            await ui.line(
              'Sign in to attach this install’s completed guest research to your account. Open guest work must be finished or closed first.'
            );
          await ui.line('Open this link to sign in:');
          await ui.copyable(authorization.verificationUriComplete);
          // The code stands alone on its line, so a double-click copies it without punctuation.
          await ui.line('Terminal code: ' + authorization.userCode);
          // #192: only a page the service itself names for typing the code is offered; a research sign-in names none (its
          // link carries the sign-up intent), and no page is made up by taking the link's parameters away.
          const codeUrl =
            authorization.verificationUri !== authorization.verificationUriComplete
              ? authorization.verificationUri
              : null;
          if (codeUrl) await ui.line('If the link does not open, go to ' + codeUrl + ' and enter the code.');
          await ui.line(
            new URL(authorization.verificationUriComplete).searchParams.get('research') === 'guest'
              ? 'If creating a new account, enter this code during signup. Signing in to an existing account also attaches this install’s guest research.'
              : 'Approve research access in the browser.'
          );
          // The grant's own expiry, as recorded when it was issued (a grant from an earlier build: counted from now).
          const issued = await accounts.browserAuthorization();
          const expiresAt =
            issued.pending?.deviceCode === authorization.deviceCode && issued.expiresAt
              ? issued.expiresAt
              : new Date(Date.now() + authorization.expiresIn * 1000).toISOString();
          if (noWait) {
            // #192 W8: kept pending for a later plain `login`, which polls this same code until that expiry.
            await accounts.handOffAuthorization(authorization.deviceCode);
            await ui.line(
              `The code expires at ${expiresAt}. Once it is approved, run ${name} login to finish signing in.`
            );
            options.handOff?.({
              url: authorization.verificationUriComplete,
              ...(codeUrl && { codeUrl }),
              userCode: authorization.userCode,
              expiresAt,
            });
            signInStop = 'handed_off';
            return null;
          }
          const deadline = Date.parse(expiresAt);
          let interval = authorization.interval;
          // A handed-off grant may have been approved long ago: its first poll goes at once. Every later one waits the
          // interval the service last asked for. No wait outlasts the grant.
          let first = issued.handedOff;
          while (Date.now() < deadline) {
            const remaining = deadline - Date.now();
            // #179: a wait that the expiry cuts short ends the polling. Its timer can fire a moment before the clock
            // reaches the expiry, and a poll sent then would come sooner than the interval the service asked for.
            const expires = !first && interval * 1000 >= remaining;
            const pause = first ? 0 : Math.min(interval * 1000, Math.max(0, remaining));
            first = false;
            await new Promise<void>((resolve, reject) => {
              const abort = () => {
                clearTimeout(timer);
                reject(signal.reason);
              };
              const timer = setTimeout(() => {
                signal.removeEventListener('abort', abort);
                resolve();
              }, pause);
              signal.addEventListener('abort', abort, { once: true });
              if (signal.aborted) abort();
            });
            if (expires || Date.now() >= deadline) break;
            const result = await service
              .call(
                'accountLogin',
                {},
                {
                  ...launchMutation(attempt.idempotencyKey),
                  client: { ...client, version: attempt.client.version },
                  deviceCode: authorization.deviceCode,
                },
                null,
                signal,
                {},
                // #179: a poll the service asks to wait on (a refused request budget) is sent again only while the
                // grant lasts; a wait that ends past it is the grant's expiry.
                deadline
              )
              .catch((error: unknown) => {
                if (dead(error)) return null;
                if (
                  error instanceof LaunchServiceError &&
                  error.retryAfterSeconds !== null &&
                  Date.now() + error.retryAfterSeconds * 1000 >= deadline
                )
                  return null;
                throw error;
              });
            if (!result) break;
            if ('login' in result) {
              const account = await finishLogin(result.login, true, authorization.deviceCode);
              await ui.line(releaseBuild ? 'Signed in.' : 'Development receipt saved.');
              return account;
            }
            if (result.error === 'authorization_pending' || result.error === 'slow_down') {
              interval = result.interval ?? interval;
              continue;
            }
            if (result.error === 'access_denied') {
              await accounts.saveAuthorization(null, authorization.deviceCode, attempt.idempotencyKey);
              throw new LaunchServiceError('AUTH_REQUIRED');
            }
            break;
          }
          // Do not erase a newer terminal's grant.
          await accounts.saveAuthorization(null, authorization.deviceCode, attempt.idempotencyKey);
          const code = authorization.userCode;
          authorization = null;
          // #192 W8: a code handed to a person is not followed by a new one nobody would see.
          if (issued.handedOff) {
            await ui.line(
              `The sign-in code ${code} expired before it was approved. Nothing was signed in; run ${name} login --no-wait to hand over a new code, or ${name} login to sign in here.`
            );
            signInStop = 'expired';
            return null;
          }
          await ui.line('The authorization expired or was rejected. Starting a new browser sign-in.');
        }
        throw new LaunchServiceError('AUTH_EXPIRED');
      };
      const account = await login();
      if (!account) {
        signingIn = false;
        return null;
      }
      if (account.claimedIndexPending && account.receipt) {
        try {
          const index = indexFor(account.accountId, service, account.receipt, account.claimedGuests, true);
          if (wsl && !(await privateStorageAllowed([index.file, launchJournalRoot(context.env, context.profile)])))
            await ui.line(
              'Guest attachment is confirmed; the local index remains pending until private storage is safe.'
            );
          else {
            const paths = localResultPaths(
              await localLaunchHistory(
                new LaunchJournal(launchJournalRoot(context.env, context.profile)),
                account.accountId,
                account.claimedGuests
              )
            );
            await index.rebindClaimed(paths, signal);
          }
        } catch (error) {
          signal.throwIfAborted();
          await ui.line('Guest attachment is confirmed; run ' + name + ' sync to reconcile the local run index.');
        }
      }
      await ui.line(
        releaseBuild
          ? `Signed in at ${context.profile.backendOrigin}`
          : (await accounts.browserAuthorization()).preferred
            ? 'LOCAL DEVELOPMENT — browser-authorized research account'
            : 'LOCAL DEVELOPMENT — not a GitHub session'
      );
      await ui.line(`Account: ${account.handle}`);
      // Only a refusal thrown by the sign-in itself (a guest attachment blocked by an open workflow) is reported
      // as a sign-in's; once it returns, the command's later errors are reported as its own.
      signingIn = false;
      return account;
    };
    if (command.kind === 'login') {
      // #192 W8: finishing a sign-in that was handed to a person asks nothing, as handing it off did: whoever is at
      // this terminal may not be that person. Read after this command's storage checks, from the grant it finishes.
      if ((await accounts.browserAuthorization()).handedOff) ui.stopAsking();
      // K: the guest this install used before signing in, whose answers an account with none can take over.
      const guestBefore = await accounts.retainedGuest();
      const account = await signIn();
      if (!account) return signInStop === 'expired' ? EXIT.setup : EXIT.ok;
      // Refreshing a ready account does not repeat setup or alter its stored provider choice.
      if (ready(account)) {
        await ui.line(`Stored setup is ready. Run ${name} go to start the initial research workflow.`);
        return EXIT.ok;
      }
      // Only from a guest this login attached: an account signed in without attaching takes nothing of the guest's.
      const carried = account.claimedGuests?.includes(guestBefore?.accountId ?? '')
        ? await carryGuestSetup(accounts, service, account, guestBefore, signal)
        : null;
      // With the guest's answers carried, setup asks only for what is still missing (the account's own consent).
      return setup(accounts, service, carried ?? account, signal, 'login', carried !== null);
    }
    let account = await accounts.active();
    if (auto && account?.accountId !== auto.run.accountId) return EXIT.setup;
    // 0.1.25: nor is a GO the command starts on its own, after a known result: not as another account, a guest or
    // nobody.
    const changed =
      !handoff && span?.accountId !== undefined
        ? accountChangedLine(account, span.accountId, span.again ?? `\`${name} go${slotOption}\``, name)
        : null;
    if (changed) {
      await ui.line(changed);
      return EXIT.setup;
    }
    if (handoff && account?.accountId !== handoff.accountId) {
      await ui.line(
        `Another account is now signed in on this machine, so CH-${handoff.run} was not started. Run ${name} run CH-${handoff.run}${slotOption}${ownProviders()}${checkOptions} to start it.`
      );
      return EXIT.setup;
    }
    // #193: a start once more without the solve-only model runs as the account the refused start did, or not at all.
    if (!handoff && notices.ordinaryOnly !== undefined && account?.accountId !== notices.ordinaryOnly) {
      await ui.line(
        account
          ? `Another account is now signed in on this machine, so nothing was started. Run ${name} ${retry()} to start it as that account.`
          : `This machine was signed out while the command ran, so nothing was started. Run ${name} login, then ${name} ${retry()} to start it.`
      );
      return EXIT.setup;
    }
    let guest = await accounts.guestState();
    if (
      options.selectedRun &&
      command.kind === 'resume' &&
      account?.accountId !== options.selectedRun.batch.accountId
    ) {
      await ui.line('The signed-in account changed. This run was left alone.');
      return EXIT.setup;
    }
    if (options.continuing && account?.accountId !== options.continuing.accountId) {
      await ui.line('The signed-in account changed, so nothing was continued.');
      return EXIT.setup;
    }
    // A numbered slot cannot use a guest identity. Stop before creating a guest or probing providers.
    if (slot !== undefined && (!account?.receipt || guest?.participantId === account.accountId)) {
      const line = `Sign in with ${name} login to use numbered slots.`;
      summary({ message: line, next: `${name} login` });
      await ui.line(line);
      return EXIT.setup;
    }
    // #156 E2-5: `target` is admin-only, and a guest is never an admin: with no signed-in account, or a guest active,
    // it is refused before any notice, guest or setup question.
    if (
      command.kind === 'target' &&
      (!account?.receipt || (guest?.participantId !== undefined && account.accountId === guest.participantId))
    ) {
      await ui.line(`This command isn't available yet. Use ${name} go (or ${name} go --choose to pick a candidate).`);
      return EXIT.setup;
    }
    // #179 (owner decision): publishing is for administrators, and a guest is never one.
    if (
      ((command.kind === 'publish' && !command.draftAttemptId) || (command.kind === 'check' && command.publish)) &&
      (!account?.receipt || (guest?.participantId !== undefined && account.accountId === guest.participantId))
    ) {
      await ui.line(publishUnavailableLine);
      return EXIT.setup;
    }
    const guestStart = ['go', 'run', 'setup'].includes(command.kind);
    const ordinary =
      guestStart ||
      ['resume', 'close', 'sync'].includes(command.kind) ||
      (command.kind === 'check' && !command.novelty && !command.verify && !command.publish);
    // #157: a research command with no active account starts as a guest (or resumes the retained one) after one
    // notice that folds in the contribution policy; cancelling it does nothing. It is shown every time a guest is
    // activated by research, so outside an interactive terminal no guest is, and the command says to log in.
    // `setup` reactivates a retained guest without the notice and asks for the contribution consent itself, as it
    // does for an active guest or account. Client-go E: a new guest is issued only after the notice, whose Continue
    // accepts the Terms of Use (sent as `acceptedTermsVersion`), so `setup` shows it too when it creates one.
    // #157: a guest this research command just created has never been set up: its inline setup asks every
    // first-run question (work type, fields), not only what is missing.
    let firstRun = false;
    if (guestStart && !account?.receipt) {
      const explicitSetup = command.kind === 'setup';
      // A retained guest that is activated again was set up before: only a newly created one is a first run.
      const created = !(await accounts.retainedGuest());
      const noticed = !explicitSetup || created;
      // #192 (W5): `go --accept-terms` accepts the notice, printed in full, as its Continue would, in a terminal or
      // outside one. `--yes` never does.
      const accepted = noticed && command.kind === 'go' && command.acceptTerms === true;
      const notice = anonymousNotice(context.standalone, name);
      if (accepted) {
        await ui.line(notice, Number.MAX_SAFE_INTEGER, true);
        await ui.line('Accepted with --accept-terms.');
      }
      const proceed = accepted
        ? true
        : noticed
          ? await ui.acknowledge(notice, signal, 'Continue as a guest?')
          : ui.interactive()
            ? true
            : null;
      // Outside a terminal a GO says to sign in, as before; its summary (`--json`) says a person must accept the terms.
      if (proceed === null && noticed && command.kind === 'go') needsTerms();
      if (proceed === false) {
        await ui.line('Cancelled. Nothing was started.');
        return EXIT.setup;
      }
      if (proceed) {
        try {
          account = await ui.request(
            'Connecting as a guest…',
            (account) => (account ? 'Running as a guest' : 'Could not start a guest session.'),
            () => signInGuest(false, noticed ? termsVersion(context.profile) : undefined)
          );
        } catch (error) {
          if (nonInteractiveClosed(error)) return closedToNonInteractive(error as LaunchServiceError);
          throw error;
        }
        if (!account) return EXIT.setup;
        guest = await accounts.guestState();
        firstRun = !explicitSetup && created;
        // #156 B1 #1: a retained guest whose server settings already enable a provider, but whose consent was never
        // recorded here, never finished setup on this machine: the notice does not record its consent, so setup
        // (with its harness check) still runs before any research. A guest that accepted an earlier version did
        // finish it, and the notice's acceptance is recorded. B1 #2: the consent is the guest session's that was
        // just shown the notice, not whatever session later holds the account.
        if (
          noticed &&
          account.disclosures.contribution !== LAUNCH_CONTRIBUTION_VERSION &&
          (created || account.disclosures.contribution !== null || startRoutes(account).length === 0)
        )
          account = await accounts.update(
            account.accountId,
            { disclosures: { ...account.disclosures, contribution: LAUNCH_CONTRIBUTION_VERSION } },
            account.receipt
          );
      }
    }
    if (!account?.receipt) {
      await ui.line(`Run ${name} login to begin.`);
      return EXIT.setup;
    }
    guestResearch = guest?.participantId === account.accountId;
    summary({ identity: guestResearch ? 'guest' : 'account' });
    if (guest?.participantId === account.accountId && !ordinary) {
      await ui.line(`Run ${name} login to use this command.`);
      return EXIT.setup;
    }
    if (wsl && !(await privateStorageAllowed(privateRoots.map((root) => path.join(state, root, account!.accountId)))))
      return EXIT.setup;
    if (command.kind === 'verify') {
      const root = verificationToolchainRoot(context.env);
      try {
        const release = await leanLock(root, signal, auto, (message) => ui.line(message));
        if (!release) return EXIT.ok;
        releaseAttempt = release;
        if (auto && (await accounts.active())?.accountId !== auto.run.accountId) return EXIT.setup;
      } catch (error) {
        if (!(error instanceof PathLockBusy)) throw error;
        await ui.line('A Lean check is already running on this computer. Wait for it to finish.');
        return EXIT.setup;
      }
    }
    if (freshSolve && platform === 'darwin') {
      try {
        // The configured state volume can differ from /private/tmp. Exercise both
        // before scouting, including creation of a private directory on the research volume.
        const root = workRoot(context, account.accountId, '');
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        const directory = await fs.mkdtemp(path.join(root, 'probe-'));
        try {
          await checkMacSolveJob(directory, signal);
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      } catch (error) {
        signal.throwIfAborted();
        const job = error instanceof ProviderError && error.kind !== 'storage';
        await ui.line(
          job
            ? 'Solves need a working user launchd job and developer-tools Python on macOS (' + error.kind + ').'
            : 'Solves need writable research and temporary directories on macOS volumes with file-ID lookup.'
        );
        return EXIT.setup;
      }
    }
    // Authenticated use renews the session, so this read is also the refresh before a long run. A session
    // that has already ended is reported here, before anything is started.
    activeAccountId = account.accountId;
    const receipt = account.receipt;
    // go-v2.53 (#162): read only when a part starts, at most once per command.
    stageEstimates = stageEstimateReader(service, receipt, signal);
    // #156 K3-2: the contract revision this receipt's session was negotiated at, read with it.
    const sessionRevision = account.sessionRevision;
    const helperAllowed = !options.gateRoles && !options.executor;
    let helperBlocked = false;
    const writeHelper = async (
      key: string,
      runId: string | null,
      route?: Parameters<typeof refreshHelper>[6],
      /**
       * #179 (the owner's call): a run's wrap-up says nothing of the helper; its outcome stays in the records (the
       * usage ledger's `helper` role, a kept failure).
       */
      say: (text: string) => Promise<void> = (text) => ui.line(text)
    ) => {
      if (!helperAllowed || helperBlocked || signal.aborted) return false;
      // #179 (the owner's call): only `helpers refresh` names the refresh as it starts; a run's is its wrap-up.
      if (runId === null) await ui.line('Refreshing the ' + key + ' helper…');
      // A run's wrap-up is optional and unasked: held at the plan's limit it is left out, and no question follows.
      const credits = runId === null ? undefined : options.paidCredits;
      const running = credits?.running ?? null;
      if (credits) credits.running = null;
      try {
        const executor = nativeFor(path.join(workRoot(context, account!.accountId, randomUUID()), 'executions'));
        const access = runRoutes(account!)
          .filter((choice) => choice.mode === 'subscription')
          .map((choice) => choice.provider);
        const written = await refreshHelper(service, receipt, executor, key, runId, signal, route, access);
        await say(
          (written?.version
            ? key +
              ' helper v' +
              written.version +
              ' published with ' +
              written.lessons +
              ' lesson' +
              (written.lessons === 1 ? '' : 's') +
              '.'
            : key + ' has no new lessons to publish.') + droppedText(written?.dropped)
        );
        return true;
      } catch (error) {
        if (error instanceof HelperRouteError) {
          helperBlocked = true;
          await say(error.message);
          return false;
        }
        let kept = '';
        if (error instanceof HelperPublishError) {
          const directory = path.join(
            path.dirname(launchJournalRoot(context.env, context.profile)),
            'helper-failures',
            account!.accountId
          );
          if (!wsl || (await privateStorageAllowed([directory], true)))
            kept = await saveHelperFailure(directory, key, error).then(
              (file) => ' Its lessons and the failure details are kept in ' + file,
              () => ''
            );
        }
        await say('Could not publish ' + key + '. If still due, a later eligible run can retry.' + kept);
        return false;
      } finally {
        if (credits) credits.running = running;
      }
    };
    if (command.kind === 'publish' && command.draftAttemptId) {
      const index = indexFor(account.accountId, service, receipt, account.claimedGuests, account.claimedIndexPending);
      const root = path.join(
        path.dirname(launchJournalRoot(context.env, context.profile)),
        'publication',
        account.accountId
      );
      let attemptId = command.draftAttemptId;
      if (attemptId.startsWith('CH-') || isVerificationPrefix(attemptId)) {
        // #156: rows kept from before the renumbering are named by their numbers now before CH-N is resolved.
        const numbered = attemptId.startsWith('CH-')
          ? attemptsForTarget((await index.readNumbered(signal, true)) ?? [], attemptId)
          : null;
        const moved = numbered && targetSelectorLine(attemptId, numbered, name + ' publish draft');
        if (moved) {
          await ui.line(moved);
          return EXIT.usage;
        }
        const matches =
          numbered?.entries ??
          (await publicationDraftPrefixMatches(path.join(root, 'recovery'), index, attemptId, signal));
        if (matches.length !== 1) {
          await ui.line(
            matches.length
              ? 'This selector matches more than one local attempt. Use a longer prefix or a full attempt ID.'
              : 'This selector matches no local attempt. Check the ID or use a full attempt ID.'
          );
          return EXIT.usage;
        }
        attemptId = matches[0]!.attemptId;
      }
      return await openPublicationHandoff({
        root,
        journals: await journalPublicationHandoffs(path.join(root, 'recovery'), attemptId, signal, index),
        index,
        ui,
        attemptId,
        signal,
        privateTexts: await accounts.privateTexts(account, receipt),
      });
    }
    const journal = new LaunchJournal(launchJournalRoot(context.env, context.profile));
    const history = () => localLaunchHistory(journal, account!.accountId, account!.claimedGuests);
    // #114: before an attempt's folder is recorded, its default results folder is `resultsFolderName` in the directory
    // its command ran in, as `resultsFolder` derives it. Checked like a results folder once its run is known.
    const derivedFolderAllowed = async (invocation: StoredInvocation, workflow: LaunchWorkflow | null | undefined) => {
      if (recordedFolder(invocation) || !invocation.cwd || !workflow?.runId || !workflow.targetCard) return true;
      const card = await readArtifactJson(service, receipt, workflow.targetCard, targetCardSchema, signal);
      return resultsPathAllowed(path.join(invocation.cwd, resultsFolderName(card.targetNo, workflow.runId)));
    };
    let syncHistory: LocalLaunchInvocation[] | undefined;
    if (command.kind === 'sync' && command.path === null && isWsl(context.env)) {
      syncHistory = await history();
      const latest = syncHistory.findLast(defaultSyncAttempt);
      if (
        latest &&
        (!(await resultsPathAllowed(recordedResultsPath(latest), recordedFolder(latest))) ||
          !(await derivedFolderAllowed(latest, latest.workflow)))
      ) {
        await ui.line('Choose a Linux directory with ' + name + ' sync --path <directory>');
        return EXIT.setup;
      }
    }
    let wslResume:
      | {
          invocations: StoredInvocation[];
          latest: LaunchWorkflow | null;
          retainedOnly: boolean;
          folderBlocked: boolean;
        }
      | undefined;
    const latestForSlot = (signal: AbortSignal) =>
      service.call('latestWorkflow', {}, undefined, receipt, signal, slotQuery);
    const live = await service.call('session', {}, undefined, receipt, signal);
    account = await accounts.refreshed(account.accountId, live.settings, live.validUntil, receipt);
    // #156 K3-2: a sign-in from another terminal replaced this session after it was read: its capabilities (the
    // revision it was negotiated at) are not this receipt's, so the command stops before it does anything.
    if (account.receipt !== receipt || account.sessionRevision !== sessionRevision) {
      await ui.line(
        `Another sign-in on this machine replaced this session while ${name} ${command.kind} was starting. Nothing was done; run it again.`
      );
      return EXIT.setup;
    }
    limit = live.capabilities?.maxRunSlots ?? (account.capabilities.adminScout ? 12 : 5);
    const readable = live.capabilities?.maxRunSlots ? maxRunSlot : limit;
    const slots = (through: number) =>
      runSlots(
        through,
        async (n) => (await service.call('latestWorkflow', {}, undefined, receipt, signal, queryForSlot(n))).workflow,
        readable
      );
    let chosen: OpenRun | undefined;
    if (
      !guestResearch &&
      slot === undefined &&
      !options.selectedRun &&
      (command.kind === 'close' || command.kind === 'resume')
    ) {
      // A lower cap restricts new starts. Older slots are still readable and resumable.
      const snapshot = await slots(readable);
      const { open } = snapshot;
      if (command.kind === 'close') {
        if (!open.length) {
          await ui.line('There is no open attempt to close.');
          return EXIT.ok;
        }
        if (open.length === 1) chosen = open[0];
        else {
          if (!ui.interactive()) for (const run of open) await ui.line(runLabel(run));
          const id = await ui.choose(
            'Which run do you want to close?',
            [
              { value: 'keep', label: 'Leave all runs open' },
              ...open.map((run) => ({ value: run.workflow.id, label: runLabel(run) })),
            ],
            'keep',
            signal
          );
          chosen = open.find((run) => run.workflow.id === id);
          if (!chosen) {
            await ui.line('All runs were left open.');
            return EXIT.ok;
          }
        }
        slot = chosen!.slot === 1 ? undefined : chosen!.slot;
        slotOption = slot === undefined ? '' : ` --slot ${slot}`;
        slotLabel = `slot ${chosen!.slot}`;
      } else {
        const local = ownInvocations(await journal.load(account.accountId));
        const runs = resumeRuns(snapshot, local, live.serverTime).filter(
          (run) => !options.continuing || run.slot === options.continuing.slot
        );
        // Selected slots and the single default-slot path report their own missed replies.
        for (let n = 1; n <= readable; n++) {
          if (runs.some((r) => r.slot === n) || (n === 1 && !runs.length && !open.length)) continue;
          const lane = n === 1 ? undefined : n;
          const newest = local.findLast((row) => invocationSlot(row) === lane);
          if (!newest || newest.workflow || newest.startRejected) continue;
          const latest = [...open, ...snapshot.finished].find((r) => r.slot === n)?.workflow;
          if (latest?.invocationId === newest.invocationId) continue;
          await ui.line(
            missingStart(
              name,
              newest.command,
              lane,
              !!latest && !local.some((row) => row.invocationId === latest.invocationId)
            )
          );
        }
        if (runs.length) {
          if (runs.length > 1) await ui.line(`Continuing ${runs.length} runs, one at a time.`);
          next.resumeBatch = { accountId: account.accountId, runs };
          return EXIT.ok;
        }
        if (open.length) {
          await ui.line('All open runs are still active. Nothing to resume.');
          return EXIT.ok;
        }
      }
    }
    if (command.kind === 'resume' && options.selectedRun) await ui.line(runLabel(options.selectedRun.run));
    if ((wsl || !solveHost) && command.kind === 'resume') {
      // #156: an attempt adopted from the local-development profile is never resumed here.
      const invocations = ownInvocations(await journal.load(account.accountId));
      const { workflow: latest } = await latestForSlot(signal);
      const found = latest && invocations.find((value) => value.invocationId === latest.invocationId);
      const local = found ? await journal.restore(account.accountId, found) : found;
      const folderBlocked =
        wsl &&
        !!local &&
        !runless(local.command) &&
        (!(await resultsPathAllowed(recordedResultsPath(local), recordedFolder(local))) ||
          !(await derivedFolderAllowed(local, latest)));
      // #57: a finished attempt only finishes (no lease, no dispatch), and seed collection never solves.
      const hostBlocked =
        !solveHost &&
        !!local &&
        !runless(local.command) &&
        !!latest &&
        latest.status !== 'completed' &&
        latest.status !== 'closed';
      if (hostBlocked) {
        await hostNeeds();
        await ui.line(
          'This machine starts no new provider work for the attempt. Only saved receipts can be delivered here.'
        );
      }
      if (folderBlocked)
        await ui.line('This attempt keeps its recorded results location. Only saved receipts can be delivered here.');
      folderBlockedResume = folderBlocked;
      wslResume = { invocations, latest, retainedOnly: folderBlocked || hostBlocked, folderBlocked };
    }
    const hasSelection = ({ workflow }: OpenRun) =>
      workflow.selection && !['closed', 'completed'].includes(workflow.status);
    let selected: OpenRun[] = [];
    if (!guestResearch && span && (command.kind === 'go' || command.kind === 'run')) {
      automatic = slot === undefined && span.selectedSlot === undefined && !handoff;
      if (span.selectedSlot === undefined || command.kind === 'run') {
        const { open, free } = await slots(limit);
        selected = open.filter(hasSelection);
        if (free === null || (automatic && span.lostSlots?.has(free))) {
          const lines = [
            free === null
              ? `You have reached the limit of ${limit} open runs. Nothing was started.`
              : `Slot ${free} is still unavailable. Nothing was started. Try again later.`,
            ...open.map(runLabel),
          ];
          summary({ outcome: 'refused', refusal: { code: 'WORKFLOW_ACTIVE', message: lines.join('\n') }, next: null });
          for (const line of lines) await ui.line(line);
          return EXIT.setup;
        }
        secondRun = span.selectedSlot === undefined && open.length === 1;
        if (automatic) slot = free === 1 ? undefined : free;
      }
      if (span.selectedSlot !== undefined) slot = span.selectedSlot === 1 ? undefined : span.selectedSlot;
      slotOption = slot === undefined ? '' : ` --slot ${slot}`;
    }
    // #179 (owner decision): publishing is for administrators. The service refuses anyone else at its first publication
    // read, which comes first here: before setup, adoption or anything else is asked.
    if ((command.kind === 'publish' && !command.draftAttemptId) || (command.kind === 'check' && command.publish)) {
      const refused = await service.call('readPublicationLane', {}, undefined, receipt, signal).then(
        () => null,
        (error: unknown) => {
          if (publishUnavailable(error)) return publishUnavailableLine;
          // Only an administrator gets past that refusal, so a service with no publication lane staged is said plainly.
          if (error instanceof LaunchServiceError && error.code === 'POLICY_UNAVAILABLE')
            return `${name} publish isn't set up on this server.`;
          // A lane this account cannot use for another reason is said where the command reads it again.
          if (error instanceof LaunchServiceError && error.code === 'CAPABILITY_UNAVAILABLE') return null;
          throw error;
        }
      );
      if (refused) {
        await ui.line(refused);
        return EXIT.setup;
      }
    }
    if (command.kind === 'setup') return setup(accounts, service, account, signal, 'setup');
    // #192: providers a person named are ones this machine is set up to use, checked before setup can reach any of
    // them; none is ever added. With none set up yet, setup takes the named ones. go-v2.63: naming some of the saved
    // providers uses only those, for this command; the saved choice is not changed.
    const applyNamed = async (current: LaunchAccount): Promise<number | null> => {
      if (!namedProviders) return null;
      const saved = [...new Set(startRoutes(current).map((route) => route.provider))].filter(
        (provider): provider is ClientProvider => provider === 'openai' || provider === 'anthropic'
      );
      if (!namedProviders.every((provider) => saved.includes(provider)))
        return providerChoice(saved, 'saved', [], signal);
      if (saved.length === namedProviders.length) return null;
      // A start takes a subset by this client's revision; a check, by the revision its requests are served under.
      const revision = command.kind === 'verify' ? (service.revisionFor(current) ?? null) : researchContractRevision;
      if (!supportsProviderSubset(revision)) return providerChoice(saved, 'stale', [], signal);
      const used = new Set<string>(namedProviders);
      narrowed = used;
      const unused = saved.filter((provider) => !used.has(provider));
      await ui.line(
        `This ${command.kind} uses ${providerList(namedProviders)} only, as named. This machine is also set up to use ${providerList(unused)}; that is not changed.`
      );
      summary({ providerSubset: { used: [...namedProviders], savedNotUsed: unused } });
      return null;
    };
    // With no provider saved yet, setup below saves one first; the names are then checked against what it saved.
    const namedBeforeSetup = startRoutes(account).length > 0;
    if (namedBeforeSetup) {
      const stopped = await applyNamed(account);
      if (stopped !== null) return stopped;
    }
    if (!guestResearch && (command.kind === 'go' || command.kind === 'run') && !notices.checks) {
      const prompts =
        command.yes || (command.kind === 'go' && command.json)
          ? null
          : (options.setupPrompts ?? (await ui.setupPrompts(signal)));
      const choices = await checkChoices(accounts, prompts?.afterSolve, command.afterSolve);
      notices.checks = { ...choices, ...(command.providers && { providers: [...command.providers] }) };
    }
    // #134: a research command that finds setup incomplete (the contribution notice not accepted, no provider
    // enabled, or an API-key route without its key here) finishes it inline in an interactive terminal, asking
    // only for what is missing (#157: everything, for a guest it just started), and then goes on. Outside one it
    // says what to run, as before.
    if (
      ['go', 'run', 'target'].includes(command.kind) &&
      !ready(account, narrowed) &&
      (options.setupPrompts ?? (await ui.setupPrompts(signal)) ?? yesSetup)
    ) {
      await ui.line('Let’s set up ColdHarvest on this machine.');
      if (command.kind === 'go') {
        const requested = scoutingLine(command);
        if (requested)
          await ui.line(
            `Requested for this run only · ${requested}\nSetup saves defaults for future runs.`,
            Number.MAX_SAFE_INTEGER,
            true
          );
      }
      // #156 (B2): a first run follows durable setup completion, not guest creation: a guest whose settings were
      // never saved gets the full first-run questions again, as when it cancelled part way through. Never saved: the
      // service's first revision with the solver seed unanswered (every save makes a new revision; an older client's
      // inline save kept the seed unanswered, so the revision is what tells them apart).
      const firstSetup =
        firstRun ||
        (guestResearch && account.settings.revision === 1 && account.settings.preferences.solverSeed === 'unset');
      const code = await setup(accounts, service, account, signal, 'setup', !firstSetup);
      if (code !== EXIT.ok) return code;
      if (setupDefaults.length) await ui.line(`${name} setup changes these.`);
      const refreshed = await accounts.active();
      if (refreshed?.accountId !== account.accountId || refreshed.receipt !== account.receipt) {
        await ui.line('The active account changed during setup. Retry the research command with the intended account.');
        return EXIT.setup;
      }
      account = refreshed;
      if (!namedBeforeSetup && startRoutes(account).length) {
        const stopped = await applyNamed(account);
        if (stopped !== null) return stopped;
      }
    }
    // Research starts only after the participant accepted the contribution notice in `setup`. Closing or syncing
    // work already done starts none, so an acceptance of an older notice does not hold those up.
    if (
      account.disclosures.contribution !== LAUNCH_CONTRIBUTION_VERSION &&
      command.kind !== 'close' &&
      command.kind !== 'sync'
    ) {
      await ui.line(`Run ${name} setup to acknowledge the contribution policy and any funding advisory.`);
      // #192 W8: `go --json` without `--yes` reaches here without asking: the summary says a person must accept. An
      // acceptance given with `--accept-terms` is applied by `--yes`'s setup, so that is what is missing.
      if (command.kind === 'go' && command.acceptTerms && !command.yes) {
        await ui.line(
          `--accept-terms takes effect with --yes, which also fills the rest of setup with stated defaults.`
        );
        summary({
          outcome: 'needs_setup',
          message:
            'Setup without a terminal needs --yes: it applies --accept-terms and fills the rest of setup with stated defaults.',
          next: null,
        });
      } else if (command.kind === 'go') needsTerms();
      return EXIT.setup;
    }
    if (command.kind === 'helpers') {
      if (!helperAllowed) return EXIT.setup;
      const { subfields } = await service.call('dueHelpers', {}, undefined, receipt, signal);
      const selected = subfields.filter((x) => !command.subfield || command.subfield === x.subfieldKey);
      if (!selected.length) await ui.line('No matching helpers are due.');
      let failed = false;
      for (const row of selected) {
        if (!(await writeHelper(row.subfieldKey, null))) failed = true;
        if (signal.aborted) {
          await ui.line(
            `Interrupted. Run ${name} ${retry()} again to write the rest; a helper still due is requested again, which may repeat its provider work.`
          );
          return EXIT.interrupted;
        }
      }
      return failed ? EXIT.connectivity : EXIT.ok;
    }

    const disclosuresByTarget = new Map<string, Set<string>>();
    /** go-v2.66: the subfield helpers already due when the run started; the wrap-up credits the run with the rest. */
    const dueAtStart = new Map<string, Set<string>>();
    const previewHelpers = async (targetVersionId: string) => {
      if (!helperAllowed || disclosuresByTarget.has(targetVersionId)) return;
      const disclosed = new Set<string>();
      disclosuresByTarget.set(targetVersionId, disclosed);
      const current = await service.call('targetHelpers', { targetVersionId }, undefined, receipt, signal);
      if (!current.enabled) return;
      // Concurrent completions can make any of these keys due. #179 (the owner's call): the refresh is the run's
      // wrap-up, in its critique's step, and is no longer announced here.
      for (const row of current.subfields) disclosed.add(row.subfieldKey);
      dueAtStart.set(
        targetVersionId,
        new Set(current.subfields.filter((row) => row.due).map((row) => row.subfieldKey))
      );
    };
    if (command.kind === 'close') {
      const workflow = chosen?.workflow ?? (await latestForSlot(signal)).workflow;
      if (!workflow || (['completed', 'closed'].includes(workflow.status) && workflow.archive === 'complete')) {
        await ui.line(`There is no open attempt in ${slotLabel}.`);
        return EXIT.ok;
      }
      if (workflow.lease && Date.parse(workflow.lease.expiresAt) > Date.parse(live.serverTime)) {
        await ui.line(
          'Another command holds this attempt. Interrupt it on its machine or wait for its lease to expire, then run ' +
            name +
            ' close' +
            slotOption +
            '.'
        );
        return EXIT.setup;
      }
      const header =
        workflow.tasks.find((task) => task.state === 'dispatched' || task.state === 'unknown') ??
        workflow.tasks.find((task) => task.state === 'ready' || task.state === 'awaiting_input') ??
        workflow.tasks.at(-1);
      if (!header) {
        await ui.line('The service has no task to identify this attempt for closure.');
        return EXIT.setup;
      }
      const { task } = await service.call('getTask', { taskId: header.id }, undefined, receipt, signal);
      // The attempt ID accepted by sync is the workflow ID. The invocation ID only identifies the local journal entry.
      await ui.line('Latest ' + workflow.command + ' attempt ' + workflow.id + ' (' + workflow.status + ').');
      if (['completed', 'closed'].includes(workflow.status))
        await ui.line('Closing its unfinished archive gives up any missing uploads and keeps the completed results.');
      await ui.line(
        'Any dispatched provider calls may still run or incur charges. Closing ends the whole attempt. Late receipts can only be kept as evidence.'
      );
      const local = (await journal.load(account.accountId)).invocations.find(
        (entry) => entry.invocationId === workflow.invocationId
      );
      if (
        local?.executions.some((execution) => !execution.delivered && holdsReceipt(execution)) ||
        // A compacted attempt finalized every upload before it was archived.
        (local && !isArchived(local) && local.uploads.some((upload) => !upload.finalized))
      ) {
        await ui.line(
          'This machine has undelivered work. Closing gives up adopting it permanently. Run ' +
            name +
            ' resume' +
            slotOption +
            ' first to reconcile saved work.'
        );
      } else {
        await ui.line(
          'Closing gives up adopting any undelivered work, including output saved on another machine. To keep it, resume on the machine that ran it first.'
        );
      }
      if (!(await prompts.closeAttempt(signal))) {
        await ui.line('The attempt was left open.');
        return EXIT.ok;
      }
      const params = { workflowId: workflow.id };
      const body = (key: string) => ({
        ...launchMutation(key),
        workflowRevision: workflow.revision,
        lease: null,
        taskId: task.id,
        executionId: task.execution?.executionId ?? null,
        dispatchId: task.execution?.dispatchId ?? null,
        confirmation: closeAttemptConfirmation,
        reason: 'participant_closed',
      });
      // Keep a local participant decision recoverable before any later provider work. A second
      // machine can close a released attempt from the service projection under the same revision check.
      if (local) {
        const session = new LaunchSession(
          journal,
          service,
          account.accountId,
          receipt,
          local.invocationId,
          randomUUID()
        );
        await session.adopt(workflow);
        await session.mutate(
          'close:' + task.id + ':' + (task.execution?.dispatchId ?? 'undispatched'),
          'closeAttempt',
          params,
          body,
          signal
        );
      } else {
        await service.call('closeAttempt', params, body(randomUUID()), receipt, signal);
      }
      await ui.line('Attempt closed. Earlier results and evidence are kept.');
      return EXIT.ok;
    }
    const noveltyRoot = path.join(
      path.dirname(launchJournalRoot(context.env, context.profile)),
      'novelty-checks',
      account.accountId
    );
    let entry: LaunchInvocation | null;
    // HW-C: whether this run's preview already warned of a 5-star rating.
    let previewedFiveStar = false;
    /** RC1: the CH number the preview says a `run` is of (see `preview.targetNo`). */
    let runTargetRef: string | null = null;
    // go-v2.46: the human hint this `run` sends with its start, if any.
    let sharedReset: ReturnType<typeof knownUsageReset> = null;
    let skipRefresh = false;
    let runHint: RunHint | null = null;
    if (command.kind === 'sync') {
      if (command.path !== null && context.invocationCwd === null && !path.isAbsolute(command.path)) {
        await ui.line('The current directory no longer exists. Change directory or use an absolute results path.');
        return EXIT.usage;
      }
      const given =
        command.path === null
          ? null
          : resolveResultsPath(context.invocationCwd ?? path.parse(command.path).root, command.path);
      // An explicit ID must identify an attempt on this account and machine, even if a newer run reused the slot.
      const invocations = syncHistory ?? (await history());
      const exact = command.attemptId
        ? invocations.find((value) => value.workflow?.id === command.attemptId && !runless(value.command))
        : undefined;
      if (command.attemptId && (!exact || given === null)) {
        await ui.line('Use a full attempt ID from this account on this machine and specify --path <directory>.');
        return EXIT.setup;
      }
      if (given !== null && !(await resultsPathAllowed(given))) return EXIT.setup;
      const named = given === null ? null : await resultsFolderWorkflow(given);
      const byRecord =
        named !== null
          ? invocations.find((value) => value.workflow?.id === named)
          : given === null
            ? undefined
            : await resultsFolderOwner(invocations, given, service, receipt, signal, attemptLocks);
      if (byRecord === 'uncertain') {
        await ui.line(
          'Cannot confirm which attempt owns this results folder. Check directory access or choose another directory.'
        );
        return EXIT.setup;
      }
      if (byRecord === 'busy') {
        await ui.line('A start is still in progress for this results folder. Let it finish before retrying.');
        return EXIT.setup;
      }
      const owner = named ?? byRecord?.workflow?.id;
      if (exact && (named !== null || byRecord) && owner !== command.attemptId) {
        await ui.line('This results folder belongs to a different attempt. Choose another directory.');
        return EXIT.setup;
      }
      if (byRecord && !byRecord.workflow) {
        const lane = invocationSlot(byRecord);
        const option = lane === undefined ? '' : ` --slot ${lane}`;
        await ui.line(
          `This results folder is reserved by an unacknowledged start. Run ${name} resume${option} to recover it.`
        );
        return EXIT.setup;
      }
      const index = indexFor(account.accountId, service, receipt, account.claimedGuests, account.claimedIndexPending);
      const paths = localResultPaths(invocations);
      // N2b: a session signed in before go-v2.29 is never handed a check only the current rules accept, so its sync
      // leaves pending checks unsettled and says its novelty history is incomplete; the next current sync restores it.
      const staleSession = !supportsResultHeadline(service.revisionFor(account) ?? null);
      if (staleSession)
        await ui.line(
          `This sign-in was made by an earlier version of ${name}: novelty checks made under the current rules are left out of this sync, and pending ones are kept. Run ${name} login, then ${name} ${retry()} again.`
        );
      const noveltyIncomplete = await syncPendingNovelty({
        root: noveltyRoot,
        service,
        receipt,
        signal,
        ui,
        staleSession,
        index,
      });
      const recoveryRoot = path.join(
        path.dirname(launchJournalRoot(context.env, context.profile)),
        'publication',
        account.accountId,
        'recovery'
      );
      // Recover a confirmed first publication before a hidden attempt can be pruned by the rebuild.
      // Print its draft hint after the rebuild, when all local selector collisions are known.
      const recoveredDrafts: string[] = [];
      const recovered = await syncPublicationRecovery(recoveryRoot, index, signal, ui, (id) => {
        recoveredDrafts.push(id);
      }).catch(async () => {
        signal.throwIfAborted();
        await ui.line(`Publication recovery files could not be read. Run ${name} publish to check the saved push.`);
        return { recovered: 0, incomplete: true, localFailure: true };
      });
      let unreadablePublicationReceipts = 0;
      let indexSetupFailed = !!recovered.localFailure;
      let publicationIncomplete = recovered.incomplete;
      // #179: each read of the service says what `sync` waits on while it waits; it used to run in silence.
      const indexed = await ui
        .request(
          'Reading your attempts from the service…',
          'Attempts read.',
          () =>
            index.rebuild(paths, signal, (count) => {
              unreadablePublicationReceipts = count;
            }),
          { transient: true }
        )
        .catch(async (error: unknown) => {
          signal.throwIfAborted();
          if (error instanceof LaunchServiceError || error instanceof TransportError) publicationIncomplete = true;
          else indexSetupFailed = true;
          await ui.line(`The run index could not be rebuilt (${indexProblem(error)}).`);
          return null;
        });
      for (const id of recoveredDrafts) {
        const entry = indexed?.find(({ attemptId }) => attemptId === id);
        const selector = entry ? publicationDraftHintSelector(entry, indexed ?? []) : id;
        await ui.line('Open the email draft with ' + name + ' publish draft ' + selector);
      }
      if (unreadablePublicationReceipts) {
        indexSetupFailed = true;
        await ui.line('Some saved publication receipts could not be read. Their local files were preserved.');
      }
      // A novelty check the service could not settle stays pending, so this sync is incomplete as an unfinished
      // publication sync is.
      const incompleteExit = () =>
        indexSetupFailed ? EXIT.setup : publicationIncomplete || noveltyIncomplete ? EXIT.connectivity : null;
      if (indexed) {
        await ui.line(`Run index rebuilt with ${indexed.length} ${indexed.length === 1 ? 'attempt' : 'attempts'}.`);
        await ui.path(index.file, 'Run index:');
        const cursor = publicationSyncCursor(path.join(path.dirname(recoveryRoot), 'publication-sync.json'));
        const position = indexed.some(({ published }) => published?.length)
          ? await cursor.read().catch(() => null)
          : null;
        const sync = () => syncPublications(indexed, service, receipt, signal, fetch, position);
        const { recorded, conflicts, unconfirmed, ineligible, declined, incomplete, progress } = indexed.some(
          ({ published }) => published?.length
        )
          ? await ui.request('Checking your published repositories…', 'Repositories checked.', sync, {
              transient: true,
            })
          : await sync();
        publicationIncomplete = incomplete || recovered.incomplete;
        const previous = position ?? { next: null, retry: [] };
        if (!isDeepStrictEqual(previous, progress)) {
          await cursor
            .update((state) => {
              if (isDeepStrictEqual(state, previous)) Object.assign(state, progress);
            })
            .catch(async () => {
              signal.throwIfAborted();
              publicationIncomplete = true;
              await ui.line('The publication visibility check position could not be saved.');
            });
        }
        if (conflicts)
          await ui.line(
            `Conflicting publication bindings in the local and server history: ${conflicts}. Inspect the matching GitHub repository and check receipts.`
          );
        if (recorded)
          await ui.line(`Recorded ${recorded} public GitHub ${recorded === 1 ? 'repository' : 'repositories'}.`);
        // C7: a publication the service declined to record is said, never skipped in silence.
        for (const repo of unconfirmed)
          await ui.line(
            `The ColdHarvest service could not confirm ${sanitizeTerminalText(repo, { maxLength: 200 })} as public for its attempt, so it was not recorded. GitHub may not show it as public to the service yet; run ${name} ${retry()} again later.`
          );
        for (const repo of ineligible)
          await ui.line(
            `The ColdHarvest service did not record ${sanitizeTerminalText(repo, { maxLength: 200 })}: its result or checks no longer qualify for public publication.`
          );
        // #179 (owner decision): publishing is for administrators; this account's repository is not recorded.
        for (const repo of declined ?? [])
          await ui.line(
            `The ColdHarvest service did not record ${sanitizeTerminalText(repo, { maxLength: 200 })}: publishing isn't available on this account.`
          );
        if (incomplete)
          await ui.line(
            `Publication synchronization could not finish. Run ${name} ${retry()} again to retry the remaining records.`
          );
      }
      // #67 H03: a known folder selects its own attempt. Only unqualified requests fall back to the default slot.
      const known = exact ?? byRecord ?? invocations.findLast(defaultSyncAttempt);
      if (!known) {
        await ui.line(
          invocations.some((value) => value.workflow && invocationSlot(value) !== undefined)
            ? 'No default-slot attempt was found here. For a numbered attempt, use --path with its existing folder or add --attempt <full ID> for a new folder.'
            : 'No attempt was started from this machine, so there is no results folder to write.'
        );
        return incompleteExit() ?? EXIT.ok;
      }
      const { workflow } = await ui.request(
        exact ? 'Reading the selected attempt from the service…' : 'Reading the latest attempt from the service…',
        'Attempt read.',
        () => service.call('getWorkflow', { workflowId: known.workflow!.id }, undefined, receipt, signal),
        { transient: true }
      );
      if (!workflow.runId) {
        await ui.line(
          exact
            ? 'The selected attempt has no run yet, so it has no results folder.'
            : 'The latest attempt from this machine has no run yet, so it has no results folder.'
        );
        return incompleteExit() ?? EXIT.ok;
      }
      const reader = new LaunchSession(
        journal,
        service,
        known.localAccountId,
        receipt,
        known.invocationId,
        randomUUID(),
        {
          participantId: account.accountId,
          claimedGuests: account.claimedGuests ?? [],
          claimedIndexPending: account.claimedIndexPending ?? false,
        }
      );
      const store = invocationEvidence(known.localAccountId, known.invocationId);
      if (!(await evidenceAllowed(store))) return EXIT.setup;
      const writer = {
        session: reader,
        transfer: new LaunchTransfer(reader, store),
        signal,
        // Selection can predate another command's GO. Check again under the folder lock, without switching attempts.
        async canClaim(destination: string) {
          const owner = await resultsFolderOwner(await history(), destination, service, receipt, signal, attemptLocks);
          return !owner || (typeof owner !== 'string' && owner.workflow?.id === workflow.id);
        },
      };
      if (!command.relocate || given === null) {
        const written = await ui.request(
          'Writing the results folder…',
          // A folder that could not be written already said why.
          (folder) => (folder === null ? 'Results folder not written.' : 'Results folder written.'),
          () => resultsFolder(workflow, writer, given),
          { transient: true }
        );
        // Record the attempt's own folder after rebuild, also when the rebuild used an older snapshot of it. A copy at
        // --path does not replace the attempt's location in the journal or the index.
        if (written && indexed && given === null && paths.get(workflow.id) !== written)
          await recordAttempt(workflow, reader, written, signal);
        return incompleteExit() ?? (written ? EXIT.ok : EXIT.setup);
      }
      // #106: relocation holds the attempt's verification lock, so no check starts on either folder meanwhile.
      const verificationRoot = path.join(
        path.dirname(launchJournalRoot(context.env, context.profile)),
        'verification',
        account.accountId
      );
      if (wsl && !(await privateStorageAllowed([verificationRoot], true))) return EXIT.setup;
      const release = await lockVerificationAttempt(verificationRoot, workflow.id);
      if (!release) {
        await ui.line('A verification is running for this attempt; nothing was relocated.');
        return EXIT.setup;
      }
      try {
        await ui.line(`Relocating the results folder of attempt ${workflow.id}`);
        // Lean checks keep their evidence in the folder they ran in, so an attempt with any is not relocated.
        if ((await savedVerificationAttempts(verificationRoot)).has(workflow.id)) {
          await ui.line(
            'This attempt has a Lean verification saved on this machine, bound to its current results folder. Nothing was relocated.'
          );
          return EXIT.setup;
        }
        // Only an empty or missing directory, a first write that stopped early, or this attempt's own folder is adopted.
        if ((await relocationDestination(given, workflow.id)) !== 'ready') {
          await ui.line(
            'Relocation needs an empty directory or this attempt’s own results folder. Nothing was relocated.'
          );
          return EXIT.setup;
        }
        const before = await reader.entry();
        const written = await resultsFolder(workflow, writer, given, undefined, true);
        if (!written) return incompleteExit() ?? EXIT.setup;
        // A rerun that finishes an earlier relocation still names the folder the attempt had before it.
        const previous = !before.workspace
          ? null
          : before.relocated === written
            ? before.workspace.path
            : savedFolder(before);
        // The run index names the new folder too; until it does, the relocation is reported unfinished.
        if (
          (workflow.status === 'closed' || workflow.status === 'completed') &&
          (!indexed || !(await recordAttempt(workflow, reader, written, signal)))
        ) {
          await ui.line(
            `The run index still names the earlier folder. Run ${name} ${retry()} again to finish the relocation.`
          );
          return incompleteExit() ?? EXIT.connectivity;
        }
        await ui.line(
          previous === written
            ? 'This folder already is the attempt’s results folder.'
            : 'This folder is now the attempt’s results folder. verify and novelty use it from now on.'
        );
        // The earlier folder may be on a Windows drive: it is neither read nor changed, so edits made there stay there.
        if (previous && previous !== written) {
          await ui.path(previous, 'Previous folder, not read or changed:');
          await ui.line('Copy any files you edited there yourself.');
        }
        return incompleteExit() ?? EXIT.ok;
      } finally {
        await release();
      }
    }
    if (command.kind === 'novelty' || command.kind === 'verify' || command.kind === 'publish') {
      const currentAccount = account;
      // N2b (go-v2.29): the server never hands a session signed in before go-v2.29 a check that only the current
      // rules accept, so a check run or published through it could vanish from its own history. Sign in again first.
      if (command.kind !== 'verify' && !supportsResultHeadline(service.revisionFor(currentAccount) ?? null)) {
        await ui.line(
          `This sign-in was made by an earlier version of ${name}, which cannot read back current novelty checks. Run ${name} login, then ${name} ${command.kind} again. Nothing was started.`
        );
        return EXIT.setup;
      }
      // go-v2.43 (VF2): the service starts and delivers verification checks only for a session signed in since
      // go-v2.43, which back-translates statements. A saved check stays on this machine until then.
      if (
        command.kind === 'verify' &&
        !supportsVerificationBackTranslation(service.revisionFor(currentAccount) ?? null)
      ) {
        await ui.line(
          `This sign-in was made by an earlier version of ${name}, which cannot verify with back-translated statements. Run ${name} login, then ${name} verify again. Nothing was started.`
        );
        return EXIT.setup;
      }
      // go-v2.52: nor one that the service would refuse a stronger statement's catalog-claim assessment from, which a
      // review may return only after its provider has run. go-v2.57: nor one that cannot read back the fidelity label
      // every fresh check now carries, which the service hands only a session signed in since then.
      // go-v2.72: nor one the service would refuse a `stronger` label only go-v2.72's rule gives, after the review ran.
      if (
        command.kind === 'verify' &&
        (!supportsFidelityLabel(service.revisionFor(currentAccount) ?? null) ||
          !supportsDroppedHypotheses(service.revisionFor(currentAccount) ?? null))
      ) {
        await ui.line(
          `This sign-in was made by an earlier version of ${name}, which cannot record current statement reviews. Run ${name} login, then ${name} verify again. Nothing was started.`
        );
        return EXIT.setup;
      }
      // #192 W8b (go-v2.61): the service records a supplied proof's check only for a session signed in since then, so
      // its review is never paid for under an older one (a saved supplied check is held to this when it continues).
      if (
        command.kind === 'verify' &&
        command.proof?.length &&
        !supportsSuppliedProof(service.revisionFor(currentAccount) ?? null)
      ) {
        await ui.line(
          `This sign-in was made by an earlier version of ${name}, which cannot record a check of a supplied proof. Run ${name} login, then ${name} verify again. Nothing was started.`
        );
        return EXIT.setup;
      }
      // go-v2.57: the service hands a labelled Lean check only to a session signed in since then, so publishing one
      // through an older sign-in would read as an out-of-date client. Sign in again first.
      if (
        command.kind === 'publish' &&
        (!supportsFidelityLabel(service.revisionFor(currentAccount) ?? null) ||
          !supportsDroppedHypotheses(service.revisionFor(currentAccount) ?? null))
      ) {
        await ui.line(
          `This sign-in was made by an earlier version of ${name}, which cannot read back current Lean checks. Run ${name} login, then ${name} publish again. Nothing was started.`
        );
        return EXIT.setup;
      }
      // #156: a release profile offers once to bring in the attempts this machine solved under the local-development
      // profile, so they can be verified and published here.
      const index = indexFor(account.accountId, service, receipt, account.claimedGuests, account.claimedIndexPending);
      if (context.profile.kind === 'release' && (command.kind === 'verify' || command.kind === 'publish')) {
        const home = path.dirname(
          noveltyIndexFile(options.runIndexHome === undefined ? context.env : { HOME: options.runIndexHome })
        );
        await adoptBeforeCommand({
          source: developmentStateRoot(context.env),
          target: path.dirname(launchJournalRoot(context.env, context.profile)),
          receipts: {
            source: path.join(home, runIndexLockDirFor(LOCAL_DEVELOPMENT), 'publication-receipts'),
            target: path.join(home, runIndexLockDirFor(context.profile), 'publication-receipts'),
          },
          accountId: currentAccount.accountId,
          journal,
          service,
          receipt,
          ui,
          commandName: name,
          signal,
          ...(wsl && { storageAllowed: (locations) => privateStorageAllowed(locations, true) }),
          // `--yes` asks nothing, so it is not offered then.
          yes: 'yes' in command && command.yes === true,
          // The run index takes in the adopted attempts, with their results folders and earlier publications.
          refreshIndex: async () => {
            await index.rebuild(
              localResultPaths(
                await localLaunchHistory(journal, currentAccount.accountId, currentAccount.claimedGuests)
              ),
              signal,
              undefined,
              false,
              true
            );
          },
        });
      }
      try {
        if (auto) {
          // A manual check could have finished while this command waited for Lean.
          const run = auto.run;
          const current = await index.upsert(run.attemptId, null, signal);
          if (current.participantId !== run.accountId || current.eligibleResultId !== run.resultId) return EXIT.setup;
          const remaining = solvedRun(current, run.checks, run.accountId);
          if (remaining?.found) run.found = true;
          if (command.kind === 'novelty' ? !remaining?.checks.novelty : !remaining?.checks.verify) {
            await ui.line(
              'Skipping the ' +
                (command.kind === 'verify' ? 'Lean' : 'novelty') +
                ' check. This result already has one.'
            );
            auto.complete = true;
            return EXIT.ok;
          }
          if (command.kind === 'verify' && run.found && !run.checks.forceVerify) {
            auto.skipped = true;
            await ui.line('Skipping the Lean check because the novelty check found an earlier answer.');
            auto.complete = true;
            return EXIT.ok;
          }
          await ui.line(
            'Starting the ' + (command.kind === 'verify' ? 'Lean' : 'novelty') + ' check for ' + run.target + '.'
          );
        }
        const executor: VerificationPhaseExecutor = (
          task,
          directory,
          verificationSources,
          verificationToolchain,
          stagedResultFiles
        ) =>
          options.executor?.(task, directory, verificationSources, verificationToolchain, stagedResultFiles) ??
          new SubscriptionExecutor({
            root: directory,
            env: context.env,
            ...(options.paidCredits && { paidCredits: options.paidCredits }),
            key: (provider) =>
              usable(currentAccount, { provider, mode: 'api_key' }) ? (currentAccount.keys[provider] ?? null) : null,
            ...(verificationSources ? { verificationSources } : {}),
            ...(verificationToolchain ? { verificationToolchain } : {}),
            ...(stagedResultFiles?.length ? { stagedResultFiles } : {}),
          });
        // #92 B4/B5: an attempt run from this machine has its results folder rebuilt after a check, so it holds
        // novelty.md and verify.md.
        const refreshResults = async (
          attemptId: string,
          current: AbortSignal,
          report: 'novelty.md' | 'verify.md'
        ): Promise<string | null> => {
          const known = (
            await localLaunchHistory(journal, currentAccount.accountId, currentAccount.claimedGuests)
          ).find((invocation) => invocation.workflow?.id === attemptId);
          if (!known?.workflow) return null;
          // The service's current workflow, as sync reads it: the journal's copy may be older than the folder's.
          const { workflow } = await service.call(
            'getWorkflow',
            { workflowId: attemptId },
            undefined,
            receipt,
            current
          );
          if (!workflow.runId) return null;
          const reader = new LaunchSession(
            journal,
            service,
            known.localAccountId,
            receipt,
            known.invocationId,
            randomUUID(),
            {
              participantId: currentAccount.accountId,
              claimedGuests: currentAccount.claimedGuests ?? [],
              claimedIndexPending: currentAccount.claimedIndexPending ?? false,
            }
          );
          const store = invocationEvidence(known.localAccountId, known.invocationId);
          if (!(await evidenceAllowed(store))) return null;
          let folder: string | null = null;
          await resultsFolder(
            workflow,
            { session: reader, transfer: new LaunchTransfer(reader, store), signal: current },
            null,
            (written) => {
              // A report the participant changed is kept, so it does not hold the new check; the caller's report
              // is the one that matters (another changed file is reported by the rebuild as usual).
              if (written.conflicts.includes(report))
                void ui.line(
                  report === 'novelty.md'
                    ? 'Your changed novelty.md was kept; the new check is in the report shown below.'
                    : 'Your changed verify.md was kept; it does not list this check.'
                );
              else folder = written.path;
              // Any other changed file was kept too, and is said to be, as a rebuild without this callback says.
              const others = written.conflicts.filter((relative) => relative !== report);
              if (others.length)
                void ui.line(
                  `${others.length} files in the results folder differ from what was delivered and were kept as they are: ${others
                    .slice(0, 5)
                    .map((value) => sanitizeTerminalText(value))
                    .join(', ')}${others.length > 5 ? ', …' : ''}.`
                );
            }
          );
          return folder;
        };
        const standalone = {
          ui,
          service,
          receipt,
          index,
          signal,
          commandName: name,
          retryCommand: retry(),
          localPaths: async () =>
            localResultPaths(await localLaunchHistory(journal, currentAccount.accountId, currentAccount.claimedGuests)),
          // go-v2.53 (#162): how long verify, novelty and publish usually take, read at most once per command.
          stageEstimate: (part: string, configuration?: { provider: string; model: string } | null) =>
            stageEstimates!.line(part, configuration),
          // Whether this machine ran the attempt's solve: publication scans for its private inputs from that record.
          solvedHere: async (attemptId: string) =>
            (await localLaunchHistory(journal, currentAccount.accountId, currentAccount.claimedGuests)).some(
              (invocation) => invocation.workflow?.id === attemptId && invocation.workspace?.state === 'created'
            ),
          executor,
          refreshResults,
          async resultsPathAllowed(location: string | null, attemptId: string) {
            if (!isWsl(context.env)) return true;
            if (!(await resultsPathAllowed(location))) return false;
            const known = (
              await localLaunchHistory(journal, currentAccount.accountId, currentAccount.claimedGuests)
            ).find((invocation) => invocation.workflow?.id === attemptId);
            return !known || (await resultsPathAllowed(recordedResultsPath(known), recordedFolder(known)));
          },
        };
        if (command.kind === 'publish') {
          const state = path.dirname(launchJournalRoot(context.env, context.profile));
          return await runPublicationCommand({
            ...standalone,
            context,
            root: path.join(state, 'publication', currentAccount.accountId),
            showPublished: Boolean(command.all),
            ...(command.selector && { selector: command.selector }),
            ...(command.formalizer && { formalizer: command.formalizer }),
            providers: startRoutes(currentAccount)
              .filter((r) => usable(currentAccount, r))
              .map((r) => r.provider),
            verificationRoot: path.join(state, 'verification', currentAccount.accountId),
            toolchainRoot: verificationToolchainRoot(context.env),
            defaultProvider: currentAccount.settings.preferences.defaultProvider,
            usable: (model) => usable(currentAccount, model),
            privateTexts: await accounts.privateTexts(currentAccount, receipt),
            ...(options.publicationPaperLookup ? { paperLookup: options.publicationPaperLookup } : {}),
            async attempt(attemptId) {
              const known = (
                await localLaunchHistory(journal, currentAccount.accountId, currentAccount.claimedGuests)
              ).find(
                (invocation) => invocation.workflow?.id === attemptId && invocation.workspace?.state === 'created'
              );
              if (!known) throw new Error('The selected attempt has no results written by this machine.');
              const { workflow } = await service.call(
                'getWorkflow',
                { workflowId: attemptId },
                undefined,
                receipt,
                signal
              );
              const session = new LaunchSession(
                journal,
                service,
                known.localAccountId,
                receipt,
                known.invocationId,
                randomUUID(),
                {
                  participantId: currentAccount.accountId,
                  claimedGuests: currentAccount.claimedGuests ?? [],
                  claimedIndexPending: currentAccount.claimedIndexPending ?? false,
                }
              );
              const store = invocationEvidence(known.localAccountId, known.invocationId);
              if (!(await evidenceAllowed(store)))
                throw new Error('The saved publication evidence is on a Windows drive.');
              const transfer = new LaunchTransfer(session, store);
              return { session, transfer, workflow };
            },
          });
        }
        if (command.kind === 'verify') {
          const verifyRoutes = runRoutes(currentAccount).filter(
            (route) => providerNames[route.provider] && usable(currentAccount, route)
          );
          // go-v2.63: a provider named for this check is one it can use here; none is quietly left out.
          const unusable = (namedProviders ?? []).filter(
            (provider) => !verifyRoutes.some((route) => route.provider === provider)
          );
          if (unusable.length) {
            const setUp = new Set(currentAccount.settings.preferences.providers.map((route) => route.provider));
            const notSetUp = unusable.filter((provider) => !setUp.has(provider));
            await ui.line(
              notSetUp.length
                ? `${providerList(notSetUp)} ${notSetUp.length > 1 ? 'are not providers' : 'is not a provider'} this machine is set up to use. Run ${name} setup to add ${notSetUp.length > 1 ? 'them' : 'it'}, or name only providers it is set up to use. Nothing was started.`
                : `${providerList(unusable)} ${unusable.length > 1 ? 'are' : 'is'} set up with an API key that this machine cannot use yet (its key here, or the API-key notice, is missing). Finish it in ${name} setup, or name only providers this machine can use. Nothing was started.`
            );
            return EXIT.setup;
          }
          // go-v2.63: a check that uses only some of the saved providers, none of them the default, names its
          // formalizer among them, so the service never pins the default's lane.
          // #192 W8b: the supplied files are read where the command was typed.
          const typedFile = (file: string) =>
            path.isAbsolute(file)
              ? file
              : context.invocationCwd === null
                ? null
                : path.resolve(context.invocationCwd, file);
          const proofFiles = (command.proof ?? []).map(typedFile);
          const citations = command.citations === undefined ? undefined : typedFile(command.citations);
          if (proofFiles.includes(null) || citations === null) {
            await ui.line(
              'The current directory no longer exists. Change directory or give the --proof ' +
                (citations === null ? 'and --citations ' : '') +
                'files as absolute paths.'
            );
            return EXIT.usage;
          }
          const [verificationFile] = proofFiles.filter((file) => path.basename(file!) === 'Verification.lean');
          const [mainFile] = proofFiles.filter((file) => path.basename(file!) !== 'Verification.lean');
          const { proof: _typed, declaration, citations: _citations, hint: hintOptions, ...selection } = command;
          // go-v2.66: `verify --hint`, read where the command was typed and screened as a run's hint is: it is public.
          let verifyHint: RunHint | null = null;
          if (hintOptions) {
            if (context.invocationCwd === null) {
              await ui.line('The invocation directory no longer exists. Change directory and run it again.');
              return EXIT.usage;
            }
            try {
              verifyHint = await runHintFromOptions(hintOptions, context.invocationCwd);
              const kept = await accounts.retainedSecrets().catch(() => {
                throw new RunHintError(
                  'The credentials saved on this machine could not be read to check the hint, so it was not sent. Try again in a moment.'
                );
              });
              await screenRunHint(verifyHint, [
                receipt,
                ...Object.values(currentAccount.keys).filter((key): key is string => typeof key === 'string'),
                ...kept,
              ]);
            } catch (error) {
              if (!(error instanceof RunHintError)) throw error;
              await ui.line(error.message + ' Nothing was started.');
              return EXIT.usage;
            }
          }
          const proof =
            mainFile && verificationFile
              ? {
                  main: mainFile,
                  verification: verificationFile,
                  ...(declaration && { declaration }),
                  ...(citations && { citations }),
                }
              : undefined;
          // Never a check whose statement a model drafts in place of the files named.
          if (command.proof?.length && !proof) {
            await ui.line(
              'verify --proof takes two files: the main Lean file with the proof, and its Verification.lean. Nothing was started.'
            );
            return EXIT.usage;
          }
          // A supplied proof has no formalizer: this names only the lane the service pins for the check's start.
          const verifySelection = {
            ...selection,
            ...(proof && { proof }),
            ...(verifyHint && { hint: verifyHint }),
            ...(!command.formalizer &&
              runDefault(currentAccount) !== currentAccount.settings.preferences.defaultProvider && {
                formalizer: runDefault(currentAccount) as ClientProvider,
              }),
          };
          return await runVerificationCommand(verifySelection, {
            ...(auto && {
              automaticResult: auto.run.resultId,
              onVerificationStored: auto.onVerification,
              onAlreadyChecked: () => {
                auto.complete = true;
              },
            }),
            origin: context.profile.backendOrigin,
            installedHarnesses: (providers, probeSignal) =>
              installedHarnesses(
                providers.filter(
                  (provider): provider is ClientProvider => provider === 'openai' || provider === 'anthropic'
                ),
                probeSignal
              ),
            ...standalone,
            // go-v2.28: only a session negotiated at go-v2.28 or later may deliver a labelled spend minimum.
            spendMinimumLabels: supportsSpendMinimum(service.revisionFor(currentAccount) ?? null),
            // go-v2.77 (HB33): a step that ended at the output cap is done once more only where the session can say so.
            lowerEffortRetry: supportsVerifyOutputLimit(service.revisionFor(currentAccount) ?? null),
            // #192 W8b: a saved supplied check continues only under a session that can record it.
            suppliedProofs: supportsSuppliedProof(service.revisionFor(currentAccount) ?? null),
            // go-v2.66: a hinted check starts, or continues, only under a session that can record its hint.
            proofHints: supportsProofHint(service.revisionFor(currentAccount) ?? null),
            // go-v2.66 (A2): `verify CH-N` lists the problem's public results only where the session can read them.
            targetResults: supportsVerifyTargetResults(service.revisionFor(currentAccount) ?? null),
            // go-v2.66 (CH-5741): a refused blind check's record says so only where the session can record it.
            blindStops: supportsBlindStopCause(service.revisionFor(currentAccount) ?? null),
            // go-v2.78: a re-review starts, or continues, only where the session can record the label that confirms it.
            servedRevision: service.revisionFor(currentAccount) ?? null,
            rereviewLabels: supportsRereviewLabel(service.revisionFor(currentAccount) ?? null),
            // #192 W8c: a supplied check leaves out a provider without its harness here only where the session can.
            providerSubsets: supportsProviderSubset(service.revisionFor(currentAccount) ?? null),
            privateTexts: await accounts.privateTexts(currentAccount, receipt),
            root: path.join(
              path.dirname(launchJournalRoot(context.env, context.profile)),
              'verification',
              currentAccount.accountId
            ),
            // #112/#114: the account's verification journals, including each saved run, stay off Windows drives.
            privatePathAllowed: async (location: string) => !wsl || (await privateStorageAllowed([location], true)),
            relocatedFolder: async (attemptId: string) =>
              (await localLaunchHistory(journal, currentAccount.accountId, currentAccount.claimedGuests)).find(
                (invocation) => invocation.workflow?.id === attemptId
              )?.relocated ?? null,
            toolchainRoot: verificationToolchainRoot(context.env),
            ...(options.screenLookup && { lookup: options.screenLookup }),
            ...(options.verificationToolchain && { toolchain: options.verificationToolchain }),
            ...(options.verificationSessionBudget && { sessionBudget: options.verificationSessionBudget }),
            defaultProvider: runDefault(currentAccount),
            routes: verifyRoutes,
            // #192 W8c: the names typed, whether or not they narrowed anything, and the routes set up here, so a saved
            // check that needs another says why it cannot continue.
            ...(namedProviders && { providersNamed: namedProviders }),
            // #179: every route set up, an API-key one beside a subscription for the same provider included.
            savedRoutes: currentAccount.settings.preferences.providers.map(({ provider, mode }) => ({
              provider,
              mode,
            })),
            // #179: and the routes it would use without --provider, so a route set up but never chosen is told apart.
            availableRoutes: startRoutes(currentAccount).filter(
              (route) => providerNames[route.provider] && usable(currentAccount, route)
            ),
            ...(options.verificationStatementSpike ? { verificationStatementSpike: true } : {}),
            ...(options.onVerificationStatementFrozen
              ? { onFrozenStatement: options.onVerificationStatementFrozen }
              : {}),
          });
        }
        return await runNoveltyCommand(command, {
          ...standalone,
          root: noveltyRoot,
          // HB32 (go-v2.76): the check reads open PDFs where the session's start freezes each paper's public record.
          ...(supportsNoveltyPapers(service.revisionFor(currentAccount) ?? null) && { papers: {} }),
          // `--update`: a person's own copy of a paper, where the session's start can record it.
          ...(supportsSuppliedPapers(service.revisionFor(currentAccount)) && {
            supply: {
              cwd: context.invocationCwd,
              windowsPath: wsl ? wslPath : null,
              names: () => ownNames(context.env, context.invocationCwd),
            },
          }),
          // HB31 (go-v2.75): another participant's public result, only for a session that can check one.
          ...(supportsNoveltyByOthers(service.revisionFor(currentAccount) ?? null) && {
            others: {
              find: (query, current) => service.call('findNoveltyTarget', {}, undefined, receipt, current, query),
              list: (targetRef, current) =>
                service.call('listNoveltyTargets', { targetRef }, undefined, receipt, current),
            },
          }),
          defaultProvider: currentAccount.settings.preferences.defaultProvider,
          routes: currentAccount.settings.preferences.providers.filter((route) => usable(currentAccount, route)),
          ...(options.screenLookup && { lookupReader: options.screenLookup }),
          ...(options.lookupRetryMs !== undefined && { lookupRetryMs: options.lookupRetryMs }),
          openAlexKey: (await accounts.openAlexKey().catch(() => null))?.key ?? null,
          ...(auto && {
            automaticResult: auto.run.resultId,
            onAlreadyChecked: (check) => {
              auto.onNovelty(check);
              auto.complete = true;
            },
          }),
          onStored: (check) => {
            auto?.onNovelty(check);
            options.onNoveltyCheck?.(check);
          },
          refreshResults,
        });
      } catch (error) {
        if (!(error instanceof NoveltyIndexError)) throw error;
        await ui.line(indexStopLine(error, name, retry(), slotOption));
        return EXIT.setup;
      }
    }
    if (command.kind === 'check') {
      if (command.publish) {
        const { lane } = await service.call('readPublicationLane', {}, undefined, receipt, signal);
        return (await routeCheck(null, account.accountId, signal, publicationCheckRoutes(lane), 'publication')) ===
          'passed'
          ? EXIT.ok
          : EXIT.setup;
      }
      if (command.verify) {
        const { lanes } = await service.call('listVerificationLanes', {}, undefined, receipt, signal);
        return (await routeCheck(
          null,
          account.accountId,
          signal,
          verificationCheckRoutes(lanes),
          'Lean formalization'
        )) === 'passed'
          ? EXIT.ok
          : EXIT.setup;
      }
      if (command.novelty) {
        const { lanes } = await service.call('listNoveltyLanes', {}, undefined, receipt, signal);
        return (await routeCheck(null, account.accountId, signal, noveltyCheckRoutes(lanes))) === 'passed'
          ? EXIT.ok
          : EXIT.setup;
      }
      // A standalone check belongs to the default slot. A later numbered run may use other providers.
      const plans = await localLaunchHistory(journal, account.accountId, account.claimedGuests);
      const known = plans.findLast((value) => value.workflow && invocationSlot(value) === undefined);
      if (!known && plans.some((value) => value.workflow)) {
        await ui.line('There is no default-slot plan here. Numbered runs offer their own route check when they start.');
        return EXIT.setup;
      }
      if (!known) {
        await ui.line(
          `No attempt has been started from this machine, so the routes to check are not known yet. Start with ${name} go: the check is offered there before any model works.`
        );
        await probeModelAccess(account, service, signal, 0, null, true);
        await fallbackChecked(account.accountId, supportsRunFallback(service.revisionFor(account)));
        return EXIT.ok;
      }
      const store = invocationEvidence(known.localAccountId, known.invocationId);
      if (!(await evidenceAllowed(store))) return EXIT.setup;
      const reader = new LaunchSession(
        journal,
        service,
        known.localAccountId,
        receipt,
        known.invocationId,
        randomUUID(),
        {
          participantId: account.accountId,
          claimedGuests: account.claimedGuests ?? [],
          claimedIndexPending: account.claimedIndexPending ?? false,
        }
      );
      const plan = await new LaunchTransfer(reader, store).json(known.workflow!.plan, invocationPlanSchema, signal);
      const tally: { spend: number; stopped?: true } = { spend: 0 };
      const checked = await routeCheck(plan, account.accountId, signal, [], undefined, tally);
      // A check stopped for its spend admits no further call: the probe is then not run.
      await probeModelAccess(
        account,
        service,
        signal,
        tally.stopped ? Number.POSITIVE_INFINITY : tally.spend,
        null,
        true
      );
      await fallbackChecked(account.accountId, supportsRunFallback(service.revisionFor(account)));
      return checked === 'passed' ? EXIT.ok : EXIT.setup;
    }
    ordinaryName = ordinaryModelName(account.modelAccess);
    fallbackOn = account.refusalFallback !== false;
    if (command.kind === 'resume') {
      // `resume` continues the account's latest invocation, and only the service says which one that is.
      // It never starts anything: a start of this machine is replayed only when the service names that very
      // invocation as the latest (its reply was lost), and one the service does not know stays unsent.
      // #156: an attempt adopted from the local-development profile is never resumed, nor taken for an unsent start.
      const invocations = wslResume?.invocations ?? ownInvocations(await journal.load(account.accountId));
      const latest = wslResume ? wslResume.latest : (await latestForSlot(signal)).workflow;
      if (options.selectedRun && latest?.id !== options.selectedRun.run.workflow.id) {
        await ui.line('This slot changed. The new run was left alone.');
        return EXIT.setup;
      }
      if (options.continuing && latest?.invocationId !== options.continuing.invocationId) {
        await ui.line('Another run has taken the place of the one that stopped, so nothing was continued.');
        return EXIT.setup;
      }
      // A lost final reply can leave a locally active workflow. Reconciliation
      // of already finished research must never dispatch a provider.
      skipRefresh = !latest || ['closed', 'completed'].includes(latest.status) || !!wslResume?.retainedOnly;
      const found = latest && invocations.find((value) => value.invocationId === latest.invocationId);
      entry = found ? await journal.restore(account.accountId, found) : null;
      if (entry?.afterSolve) checkOptions = resumedCheckFlags(entry.afterSolve, await accounts.checkDefaults());
      if (options.selectedRun && !command.now && entry?.startRequest && 'routes' in entry.startRequest) {
        sharedReset = sharedUsageReset(
          entry.startRequest.routes,
          options.selectedRun.batch.runs.filter((run) => run.workflow.id !== latest?.id),
          invocations,
          Date.now()
        );
      }
      // Only the newest local invocation in this slot can still be owed a start reply.
      const newest = invocations.findLast((invocation) => invocationSlot(invocation) === slot);
      const unsent =
        newest && !newest.startRejected && !newest.workflow ? await journal.restore(account.accountId, newest) : null;
      if (
        !entry &&
        latest &&
        ['closed', 'completed'].includes(latest.status) &&
        latest.archive === 'complete' &&
        account.claimedGuests?.length &&
        (await localLaunchHistory(journal, account.accountId, account.claimedGuests)).some(
          (row) => row.localAccountId !== account!.accountId && row.workflow?.id === latest.id
        )
      ) {
        await ui.line(
          'This claimed guest attempt is closed. Run ' +
            name +
            ' sync to rebuild its retained results; no provider work was started.'
        );
        // A newer start of this machine that the service does not know is still reported.
        if (unsent) await ui.line(missingStart(name, unsent.command, slot, true));
        return EXIT.ok;
      }
      if (!entry && latest)
        // Started from another machine or state directory: this journal holds nothing that could continue
        // it, and an older local attempt is not reported in its place.
        await ui.line(
          `The latest attempt in ${slotLabel} was not started from this machine's state, so ${name} resume${slotOption} cannot continue it here.`
        );
      // A newer start of this machine that the service does not know is reported whatever else is resumed.
      if (unsent && unsent !== entry) await ui.line(missingStart(name, unsent.command, slot, !!latest && !entry));
      // #57: on a host that cannot solve, running it again would be refused.
      if (unsent && unsent !== entry && !(latest && !entry) && !solveHost) await hostNeeds();
      if (!entry && (latest || unsent)) return latest ? EXIT.setup : EXIT.ok;
      if (!entry) {
        if (slot !== undefined) await ui.line(`Nothing to resume in ${slotLabel}.`);
        else if (solveHost) await ui.line(`Nothing to resume. Start with ${name} go`);
        else {
          await ui.line('Nothing to resume.');
          await hostNeeds();
        }
        return EXIT.ok;
      }
      if (wslResume?.retainedOnly && !entry.workflow && latest) {
        // The service already acknowledged the start; reconciliation never replays it.
        await journal.update(account.accountId, entry.invocationId, (value) => {
          value.workflow ??= latest;
        });
        entry = { ...entry, workflow: latest };
      }
      // go-v2.2 (#67 H05): a start an older client sent, whose reply was lost, cannot be replayed (this client
      // speaks only the current revision, and so does the service). The service names it as the latest: its
      // workflow is adopted as that reply would have been, and the journaled request stays as it was sent.
      const sent = (entry.startRequest as { client?: { contractRevision?: string } } | null)?.client;
      if (!entry.workflow && latest && sent && sent.contractRevision !== researchContractRevision) {
        await journal.update(account.accountId, entry.invocationId, (value) => {
          value.workflow ??= latest;
        });
        const adopted = await journal.entry(account.accountId, entry.invocationId);
        if (!adopted) throw new LaunchJournalError('conflict');
        entry = adopted;
      }
      // U1c: an attempt paused at a subscription usage limit waits for the reset its provider stated (`--now` tries
      // sooner). The driver decides it after delivering what this machine owes, before any lease or dispatch.
    } else {
      const routes = runRoutes(account);
      if (!routes.length) {
        await ui.line(`No providers are enabled. Run ${name} setup`);
        // #192 W8: as `go --json` reaches here without asking, the summary says a person must choose.
        if (command.kind === 'go')
          summary({
            outcome: 'needs_provider',
            action: 'ask_human',
            message:
              'A person must choose which provider subscriptions ColdHarvest may use on this machine. Ask them which to use; do not choose for them.' +
              (command.yes ? '' : ' ' + setupNeedsYes),
            choose: goAgain(...(command.yes ? [] : ['--yes']), '--provider <provider>', '[--provider <provider>]'),
            next: null,
          });
        return EXIT.setup;
      }
      // Refused before anything is allocated: a started attempt keeps its routes, and one that cannot run
      // here could be neither finished nor replaced. An API-key route needs this account's own provider key
      // on this machine and the accepted notice about using it.
      const unusable = routes.filter((route) => !usable(account, route));
      if (unusable.length) {
        await ui.line(
          `The API-key route is not set up on this machine (${unusable.map((route) => providerNames[route.provider] ?? route.provider).join(', ')}). Run ${name} setup to enter the provider key, or choose the subscription route.`
        );
        return EXIT.setup;
      }
      // What this machine knows about the preferred models; a start asks about one it has no answer for.
      let modelAccess = account.modelAccess;
      if (!handoff && (command.kind === 'go' || command.kind === 'run')) {
        await probeModelAccess(
          account,
          service,
          signal,
          0,
          new Set(routes.map(({ provider }) => provider)),
          false,
          true
        );
        const asked = await accounts.active();
        if (asked?.accountId === account.accountId) modelAccess = asked.modelAccess;
        ordinaryName = ordinaryModelName(modelAccess);
      }
      // #193 (go-v2.69): a `go` or `run` whose only route is a Claude subscription names Opus 5.6 for its solve when
      // this machine's probe found the plan has it. A run that continues a declined one never does; nor does a start the
      // service said it offers no such model for, or a start of a target Opus 5.6 declined for this account here within
      // 30 days (this machine's own record, never the public one).
      let sentRoutes =
        (command.kind === 'go' || command.kind === 'run') &&
        !notices.ordinaryOnly &&
        !handoff?.fallback &&
        !handoff?.declinedSkip
          ? solveOnlyRoutes(routes, modelAccess, service.revisionFor(account))
          : ordinaryRoutes(routes);
      if (
        command.kind === 'run' &&
        !supportsRunFallback(service.revisionFor(account)) &&
        namesSolveOnly(sentRoutes) &&
        anyDeclined(account.solveRefusals)
      ) {
        // A target that cannot be read is tried on Opus 5.6: a refusal kept here never stops a start on its own.
        const versionId = await service
          .call('getTarget', { targetRef: String(command.target) }, undefined, receipt, signal)
          .then(({ target }) => readArtifactJson(service, receipt, target, targetCardSchema, signal))
          .then(
            (card) => card.versionId,
            (error) => {
              if (signal.aborted) throw error;
              return null;
            }
          );
        const earlier = declinedEarlier(account.solveRefusals, versionId);
        if (earlier) {
          sentRoutes = ordinaryRoutes(sentRoutes);
          await ui.line(
            declinedLine(
              earlier,
              typeof command.target === 'number' ? command.target : null,
              ordinaryModelName(modelAccess)
            )
          );
        }
      }
      // GO checks other selections on the server. A direct run only checks a short-lived
      // reservation there, so also check the preview's canonical problem against paused runs.
      let previewCard: z.infer<typeof targetCardSchema> | undefined;
      const alreadyOpen = async (targetRef: string) => {
        if (!selected.length) return false;
        try {
          const { target } = await service.call('getTarget', { targetRef }, undefined, receipt, signal);
          previewCard = await readArtifactJson(service, receipt, target, targetCardSchema, signal);
        } catch (error) {
          // A catalog entry which has never become a target cannot have a selection.
          if (error instanceof LaunchServiceError && error.operation === 'getTarget' && error.code === 'NOT_FOUND')
            return false;
          throw error;
        }
        const other = selected.find(({ workflow }) => workflow.selection?.targetId === previewCard?.targetId);
        if (!other) return false;
        await ui.line(`CH-${previewCard.targetNo} is already open in slot ${other.slot}. Nothing was started.`);
        await ui.line(runLabel(other));
        return true;
      };
      // HW1 (go-v2.39): `ch run` reads what it would repeat before anything is allocated (no workflow, lease or
      // selection), so the participant can decline. The service owns the warning's words. A `go --choose` handoff
      // already showed its candidate's prior attempts and is not asked again.
      // RC1 (go-v2.50): a `go --choose` handoff's candidate can have gained a warning since the list was shown (the
      // service no longer refuses its start for one): the preview is read, and any warning is said and asked about.
      // #193: a run continuing a declined one asks nothing: the participant's setup chose that it continues.
      if (command.kind === 'run' && handoff && !handoff.fallback) {
        const warned = await service
          .call(
            'previewRun',
            { targetRef: String(command.target) },
            { protocol: 'go-v2', client, routes: sentRoutes },
            receipt,
            signal
          )
          .then(
            ({ preview }) => preview,
            (error) => {
              if (signal.aborted) throw error;
              return null;
            }
          );
        runTargetRef = String(warned?.targetNo ?? command.target);
        if (await alreadyOpen(runTargetRef)) return EXIT.setup;
        if (warned?.warnings?.length) {
          await ui.line(warned.text ?? runPreviewText(warned) ?? '', Number.MAX_SAFE_INTEGER, true);
        }
        // #193: a candidate the GO handed over because Opus 5.6 declined it here was not the participant's choice: its
        // warnings are said, and it starts as the GO would have started it.
        if (warned?.warnings?.length && !handoff.declinedSkip) {
          const answer = prompts.runAnyway
            ? await prompts.runAnyway(signal)
            : ui.interactive()
              ? await ui.confirm('Run anyway?', signal)
              : null;
          if (answer !== true) {
            await ui.line(
              `Nothing was started. Run ${name} run CH-${command.target}${slotOption}${answer === null ? ' --yes' : ''}${ownProviders()}${checkOptions} to start it${answer === null ? ' anyway' : ''}.`
            );
            return EXIT.ok;
          }
        }
      }
      if (command.kind === 'run' && handoff?.fallback && (await alreadyOpen(String(command.target)))) return EXIT.setup;
      if (command.kind === 'run' && !handoff) {
        const runAgain = `${name} ${attemptRetry(command)}`;
        // go-v2.46: what a hint must not publish: every receipt, key and pending login kept on this machine, read when
        // the hint is screened. A store that cannot be read refuses the hint; an unhinted run does not read it.
        const screen = async (hint: RunHint) => {
          const kept = await accounts.retainedSecrets().catch(() => {
            throw new RunHintError(
              'The credentials saved on this machine could not be read to check the hint, so it was not sent. Try again in a moment.'
            );
          });
          await screenRunHint(hint, [
            receipt,
            ...Object.values(account.keys).filter((key): key is string => typeof key === 'string'),
            ...kept,
          ]);
        };
        if (optionHint) {
          try {
            await screen(optionHint);
          } catch (error) {
            if (!(error instanceof RunHintError)) throw error;
            await ui.line(error.message + ' Nothing was started.');
            return EXIT.usage;
          }
          runHint = optionHint;
        }
        let preview;
        for (;;)
          try {
            ({ preview } = await ui.request('Checking earlier attempts on this target…', 'Target checked.', () =>
              service.call(
                'previewRun',
                { targetRef: String(command.target) },
                {
                  protocol: 'go-v2',
                  client,
                  routes: sentRoutes,
                  // go-v2.55: the preview names the model the start would pin.
                  ...modelAccessBody(modelAccess, service.revisionFor(account)),
                },
                receipt,
                signal
              )
            ));
            break;
          } catch (error) {
            if (!(error instanceof LaunchServiceError)) throw error;
            // #193: the policy names no solve-only model now (nothing is read or kept): the preview and the start go
            // without it, once.
            if (error.code === 'POLICY_UNAVAILABLE' && namesSolveOnly(sentRoutes)) {
              sentRoutes = ordinaryRoutes(sentRoutes);
              await ui.line(solveOnlyUnofferedLine(ordinaryModelName(modelAccess)));
              continue;
            }
            const said = serviceWords(error);
            // go-v2.54 (#164): no run starts before or during a maintenance window.
            const down = maintenanceRefusal(error);
            if (down) {
              await ui.line(`${down} Nothing was started.`);
              return EXIT.connectivity;
            }
            // RC1 (go-v2.50): every numbered catalog problem can be run; NOT_FOUND is a number with no problem, or one whose
            // entry cannot become a target (removed by its source, or its question held by two targets).
            if (error.code === 'NOT_FOUND') {
              await ui.line(
                `${typeof command.target === 'number' ? `CH-${command.target} is not a catalog problem that can be run.` : 'No catalog problem with that ID can be run.'} Nothing was started.`
              );
              return EXIT.usage;
            }
            if (error.code === 'POLICY_UNAVAILABLE' || error.code === 'CAPABILITY_UNAVAILABLE') {
              await ui.line(
                `${said ?? 'One of your providers or routes is not offered for research right now.'} Nothing was started. Run ${name} setup to choose again.`
              );
              return EXIT.setup;
            }
            if (error.code === 'RATE_LIMITED') {
              await ui.line(
                `${said ?? 'The ColdHarvest service is limiting requests from this client.'} Nothing was started. Try again in ${waitWords(error.retryAfterSeconds ?? 60)}.`
              );
              return EXIT.connectivity;
            }
            if (['AUTH_EXPIRED', 'AUTH_REVOKED', 'AUTH_REQUIRED'].includes(error.code)) {
              await ui.line(
                `Your session has ended, so nothing was started. Run ${name} login, then ${runAgain} again.`
              );
              return EXIT.setup;
            }
            throw error;
          }
        if (await alreadyOpen(String(preview.targetNo))) return EXIT.setup;
        // RC1 (go-v2.50): a catalog entry whose question a target already holds runs as that target, which may have
        // another number: the number it runs under is said first.
        if (typeof command.target === 'number' && preview.targetNo !== command.target)
          await ui.line(
            `CH-${command.target} is held by CH-${preview.targetNo}; this run is of CH-${preview.targetNo}`
          );
        // RC1: the warnings that need an answer before a start: every go-v2.50 warning (a proof on record, a
        // resolution, a settled or unlisted entry, a flagged statement, a duplicate, 5 stars). A repeat by the
        // current models on its own is only warned about.
        const confirms = preview.warnings ? preview.warnings.length > 0 : preview.fiveStar;
        // A warning is always said before it is asked about: a preview that names warnings without its text has them
        // worded here, from the contract's own words.
        const previewText = preview.text ?? (confirms ? runPreviewText(preview) : null);
        if (previewText !== null) await ui.line(previewText, Number.MAX_SAFE_INTEGER, true);
        // Before go-v2.50 a proof on record refused the start: nothing is asked and nothing is started. From
        // go-v2.50 (`warnings` present) nothing refuses it; it is one of the warnings asked about below.
        if (preview.supported && !preview.warnings) {
          await ui.line('Nothing was started.');
          return EXIT.ok;
        }
        previewedFiveStar = preview.fiveStar;
        // RC1: the number this run is of (another target's, for an entry it holds); an entry that is not a target yet
        // becomes one under this number when the start is sent.
        runTargetRef = String(preview.targetNo);
        // go-v2.46: after the preview, a terminal asks for a hint unless the options gave one. Enter skips it.
        // Without an invocation directory nothing is asked: the run is refused below.
        if (!command.hint && span?.runHint === undefined && prompts.runHint && context.invocationCwd !== null) {
          let answer = '';
          for (;;) {
            const reply = await prompts.runHint(answer, signal);
            if (reply === null) break;
            try {
              const hint = await runHintFromAnswer(reply, context.invocationCwd);
              if (hint) await screen(hint);
              runHint = hint;
              break;
            } catch (error) {
              if (!(error instanceof RunHintError)) throw error;
              await ui.line(error.message);
              answer = reply;
            }
          }
        }
        if (span) span.runHint = runHint;
        if (helperAllowed && (!runHint || sharesRunHistory()) && routes[0]?.mode === 'subscription') {
          try {
            if (!previewCard) {
              const { target } = await service.call(
                'getTarget',
                { targetRef: runTargetRef },
                undefined,
                receipt,
                signal
              );
              previewCard = await readArtifactJson(service, receipt, target, targetCardSchema, signal);
            }
            await previewHelpers(previewCard.versionId);
          } catch (error) {
            // RC1: a catalog entry that is not a target yet has none to read; its helpers are previewed once the
            // start has made it one (`helpersFor`), so the refresh is kept. Otherwise a subscription call is never
            // added to a run whose preview was unavailable.
            if (
              !(error instanceof LaunchServiceError && error.code === 'NOT_FOUND' && error.operation === 'getTarget') ||
              signal.aborted
            ) {
              // #179 (the owner's call): a run names no helper, so the skipped refresh is not said either.
              skipRefresh = true;
            }
          }
        }
        // A hinted run is not the models' own repeat, so its same-configuration warning is not asked about; a
        // 5-star target is still confirmed.
        if (previewText !== null && (!runHint || confirms)) {
          // Warnings never block, but they are asked about. Outside an interactive terminal a warning that needs an
          // answer starts nothing without `--yes`; a repeat is only warned about.
          // `--yes` answers it (the owner's "warn, never block"), in a terminal or outside one.
          const answer = command.yes
            ? true
            : prompts.runAnyway
              ? await prompts.runAnyway(signal)
              : ui.interactive()
                ? await ui.confirm('Run anyway?', signal)
                : confirms
                  ? null
                  : true;
          if (answer !== true) {
            await ui.line(
              answer === null && !ui.interactive()
                ? `Nothing was started. Run ${name} ${attemptRetry(command, true)} to start it anyway.`
                : 'Nothing was started.'
            );
            return EXIT.ok;
          }
        }
      }
      // The journal records where the command was run; without a directory nothing is started.
      if (command.kind === 'go' && command.path !== null) {
        if (context.invocationCwd === null && !path.isAbsolute(command.path)) {
          await ui.line('The current directory no longer exists. Change directory or use an absolute results path.');
          return EXIT.usage;
        }
        // The path is shown exactly as it resolves: the attempt's results folder is written there (#67 H03).
        const folder = resolveResultsPath(context.invocationCwd ?? path.parse(command.path).root, command.path);
        // A new attempt's folder is new or empty: a path already holding files is refused before anything starts.
        const refused = await unusableResultsFolder(folder);
        if (refused) {
          await ui.line(refused);
          await ui.path(folder);
          await ui.line(
            refused.startsWith('The results path’s parent')
              ? 'Nothing was started. Create it, or choose another path.'
              : 'Nothing was started. Choose another path.'
          );
          return EXIT.usage;
        }
        await ui.line('Results folder for this attempt:');
        await ui.path(folder);
      } else if (handoff?.destination) {
        // #156 (B4): the GO's folder is checked again: it may have been filled or removed since the GO began.
        const refused = await unusableResultsFolder(handoff.destination);
        if (refused) {
          await ui.line(refused);
          await ui.path(handoff.destination);
          await ui.line(
            `CH-${handoff.run} was not started. Run ${name} run CH-${handoff.run}${slotOption}${ownProviders()}${checkOptions} in the directory where its results folder should be made.`
          );
          return EXIT.usage;
        }
        await ui.line('Results folder for this attempt:');
        await ui.path(handoff.destination);
      } else if (!runless(command.kind) && context.invocationCwd === null) {
        await ui.line(
          command.kind === 'go'
            ? 'The invocation directory no longer exists. Change directory or use an absolute results path.'
            : 'The invocation directory no longer exists. Change directory and run it again.'
        );
        return EXIT.usage;
      }
      // A one-off selection (#51) is settled against the registries before anything is allocated: what is
      // named must be available, and the half that is not named is the stored one. Settings are not changed.
      let scouting: { workTypes: string[]; fields: string[]; subfields?: string[] } | null = null;
      if (command.kind === 'go' && (command.workTypes?.length || command.fields?.length || command.subfields?.length)) {
        const registries = await ui.request(
          'Checking your filters…',
          'Filters loaded.',
          () => readRegistries(service, receipt, signal),
          { transient: true }
        );
        const override = scoutingOverride(registries, account.settings.preferences, {
          workTypes: command.workTypes ?? [],
          fields: command.fields ?? [],
          subfields: command.subfields ?? [],
        });
        if (!override.ok) {
          await ui.line(
            override.exit === 'setup'
              ? override.message.replace('run setup', `run ${name} setup`)
              : sanitizeTerminalText(override.message)
          );
          return override.exit === 'setup' ? EXIT.setup : EXIT.usage;
        }
        for (const { kind, key } of override.dropped)
          await ui.line(`No longer available, and not used: ${kind} ${sanitizeTerminalText(key)}.`);
        scouting = override.scouting;
        const saved = account.settings.preferences;
        const allFields = saved.fields.selection === 'all_active';
        await ui.card({
          compact: true,
          tone: 'info',
          title: 'Run filters · saved defaults unchanged',
          rows: [
            scoutingRow('This run', scouting, allFields && !command.fields?.length && !command.subfields?.length),
            scoutingRow(
              'Default',
              { workTypes: saved.workTypes, fields: saved.fields.selection === 'named' ? saved.fields.keys : [] },
              allFields
            ),
          ],
        });
      }
      let text: string | null = null;
      if (command.kind === 'target') {
        text = await prompts.targetText(undefined, signal);
        if (text === null) {
          await ui.line(`No target was submitted. Run ${name} target in an interactive terminal.`);
          return EXIT.ok;
        }
        await submitted(text);
      }
      // #157: the solver seed is always on. An account whose earlier setup left it off (or never answered) is
      // switched on before the start, in its own settings change; if the service refuses that change (a saved
      // selection is no longer available), the start goes ahead as before and setup switches it on later.
      let settingsRevision = account.settings.revision;
      if (!runless(command.kind) && account.settings.preferences.solverSeed !== 'on') {
        const current = account;
        try {
          const reply = await service.call(
            'settings',
            {},
            {
              ...launchMutation(randomUUID()),
              settings: {
                baseRevision: current.settings.revision,
                change: { ...current.settings.preferences, solverSeed: 'on' },
              },
            },
            receipt,
            signal
          );
          await accounts.update(current.accountId, { settings: reply.settings });
          settingsRevision = reply.settings.revision;
        } catch (error) {
          if (
            signal.aborted ||
            !(error instanceof LaunchServiceError) ||
            ['AUTH_EXPIRED', 'AUTH_REVOKED', 'AUTH_REQUIRED'].includes(error.code)
          )
            throw error;
          await ui.line(`The solver seed stays as saved until ${name} setup saves your settings again.`);
        }
      }
      // go-v2.53 (#162): the whole run's usual duration, before it starts: the sum of its parts' (one screen), said only
      // when every part has an estimate.
      if (command.kind === 'go' || command.kind === 'run') {
        const overall = overallEstimate(
          await stageEstimates!.estimates(),
          (command.kind === 'go' ? ['scout', ...runParts] : runParts).map((part) => ({ part }))
        );
        if (overall) await ui.line(overallEstimateWords(overall));
        // The read gives up quietly on an interrupt too; nothing is journaled or started after one.
        signal.throwIfAborted();
      }
      // Another slot may have selected this target while we waited for a hint or confirmation.
      if (command.kind === 'run' && !guestResearch) {
        selected = (await slots(readable)).open.filter(hasSelection);
        if (await alreadyOpen(runTargetRef ?? String(command.target))) return EXIT.setup;
      }
      entry = newLaunchInvocation(
        command.kind === 'go'
          ? { kind: 'go', path: command.path }
          : command.kind === 'seed'
            ? { kind: 'seed', count: command.count }
            : command.kind === 'recritique'
              ? { kind: 'recritique' }
              : { kind: command.kind },
        context.invocationCwd,
        handoff?.destination ?? null
      );
      const base = {
        ...launchMutation(entry.startKey),
        client,
        invocationId: entry.invocationId,
        workerId: entry.workerId,
        settings: { baseRevision: settingsRevision, change: null },
        routes: sentRoutes,
        // go-v2.55: what this machine's probe found, so the service stages Mythos 5.2 only for a plan that has it.
        ...modelAccessBody(modelAccess, service.revisionFor(account)),
        // go-v2.61 (#192): journaled with the start, so a replay says what the first send said.
        interaction,
      };
      entry.startRequest = (
        command.kind === 'go'
          ? // #157: a GO always ranks the seed inventory, whatever an earlier setup chose; the service ends it when
            // none is left (no internet search instead).
            { ...base, scouting, targetSource: 'inventory' as const, ...(slot !== undefined && { slot }) }
          : command.kind === 'seed'
            ? { ...base, scouting: null, count: command.count }
            : command.kind === 'recritique'
              ? { ...base, resultRevisionId: command.resultRevisionId }
              : command.kind === 'run'
                ? {
                    ...base,
                    target: command.target,
                    fresh: command.fresh,
                    ...(slot !== undefined && { slot }),
                    screenProvider: null,
                    ...(runHint && { hint: runHint }),
                    // #193 (go-v2.69): the same target, continued from the declined run on the ordinary route.
                    ...(handoff?.fallback && {
                      continueFrom: { workflowId: handoff.fallback.workflowId, fallback: true as const },
                    }),
                  }
                : { ...base, text: text!, screenProvider: null }
      ) as LaunchInvocation['startRequest'];
      // #156 (B4): a `go --choose` owes its participant the Next question until it is answered, across a `resume` too.
      if (command.kind === 'go' && command.choose) entry.asksNext = true;
      if (notices.checks) {
        entry.afterSolve = notices.checks;
        entry.checksHandled = guestResearch || !(notices.checks.novelty || notices.checks.verify);
      }
    }
    const root = workRoot(context, account.accountId, entry.invocationId);
    // #164: one command at a time drives an attempt on this machine. A `resume` started while the command that began
    // (or resumed) it is still running would find that command's provider work unfinished and could only offer to
    // start it again; it stops here instead, before anything is reconciled or sent. A lock whose process has ended
    // is taken over.
    try {
      releaseAttempt = await acquirePathLock(attemptLocks, path.join(attemptLocks, entry.invocationId));
    } catch (error) {
      if (!(error instanceof PathLockBusy)) throw error;
      await ui.line(
        error.pid
          ? `This attempt is still running in another terminal (pid ${error.pid}). Let it finish; it will tell you when to resume.`
          : `This attempt is still running in another ${name} command. Let it finish; it will tell you when to resume.`
      );
      return EXIT.setup;
    }
    if (command.kind !== 'resume') {
      // Publish a GO or handoff destination while holding both locks. Once the folder lock is released,
      // sync can see the journal entry and its live attempt lock even before the start reaches the service.
      const folder = entry.destination;
      let releaseFolder: (() => Promise<void>) | undefined;
      if (folder) {
        try {
          releaseFolder = await acquirePathLock(resultsLocks, folder);
        } catch (error) {
          if (
            !(error instanceof PathLockBusy) &&
            !['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
          )
            throw error;
          await ui.line('The results folder is busy or its parent is unavailable. Nothing was started.');
          return EXIT.setup;
        }
      }
      try {
        if (folder) {
          const refused = await unusableResultsFolder(folder);
          if (refused) {
            await ui.line(refused);
            await ui.path(folder);
            await ui.line('Nothing was started. Choose another path.');
            return EXIT.usage;
          }
        }
        // The exact first request is journaled before it is sent: a lost reply is answered by replaying it.
        await journal.create(account.accountId, entry);
      } finally {
        await releaseFolder?.();
      }
    }
    const evidenceStore = invocationEvidence(account.accountId, entry.invocationId);
    const executionsRoot = path.join(root, 'executions');
    if (wsl) {
      const receipts = entry.executions
        .filter(({ delivered }) => !delivered)
        .flatMap((execution) => [
          execution.clientExecutionId,
          ...execution.requests
            .filter(({ index, started }) => index > 1 && started)
            .map(({ index }) => repairExecutionId(execution.clientExecutionId, index)),
        ]);
      // #114: this invocation's own directory, including its computation scratch, evidence and executions, is
      // also refused when a Windows drive is mounted below it.
      if (
        !(await privateStorageAllowed([root], true)) ||
        !(await privateStorageAllowed([executionsRoot, ...receipts.map((id) => path.join(executionsRoot, id))]))
      )
        return EXIT.setup;
      if (!(await evidenceAllowed(evidenceStore))) return EXIT.setup;
    }
    // `resume` always acts as a new worker on the journaled invocation; a start acts as the worker it
    // named. A start whose reply never arrived is replayed with its own bytes (which name that worker), but
    // this command never drives as that worker: the command that sent the start may still be alive, and
    // two drivers under one identity would each take the other's lease for its own. The lease the replayed
    // start granted lapses, and until then this command is told the work is active elsewhere.
    const workerId = command.kind === 'resume' ? randomUUID() : entry.workerId;
    const session = new LaunchSession(journal, service, account.accountId, receipt, entry.invocationId, workerId, {
      participantId: account.accountId,
      claimedGuests: account.claimedGuests ?? [],
      claimedIndexPending: account.claimedIndexPending ?? false,
    });
    // From here a request for research may have reached the service: a failure is reconciled by `resume`.
    attempted = true;
    runningInvocation = entry.invocationId;
    if (!entry.workflow) {
      const started = await start(entry, session, signal);
      if (started !== null) return started;
    }
    // A new start already holds a lease, even if reading its plan fails.
    held = session;
    const transfer = new LaunchTransfer(session, evidenceStore);
    const shared = new SubscriptionExecutor({
      root: executionsRoot,
      env: context.env,
      ...(options.paidCredits && { paidCredits: options.paidCredits }),
      key: (provider) => (usable(account, { provider, mode: 'api_key' }) ? (account.keys[provider] ?? null) : null),
      solveUploadDirectory: () => transfer.store.blobDirectory(),
    });
    const decide = { session, clientVersion: context.version };
    const started = entry.startRequest;
    const requestedRoutes = started && 'routes' in started ? started.routes : undefined;
    // Resumes follow the saved plan, even after a client upgrade or another sign-in.
    if (namesSolveOnly(requestedRoutes) && supportsRunFallback(started?.client.contractRevision)) {
      const workflow = (await session.entry()).workflow!;
      const plan = await transfer.json(workflow.plan, invocationPlanSchema, signal);
      runFallback = plan.refusalFallback;
    }
    laneStart = !runFallback && solveOnlyLane(requestedRoutes);
    const helperRoute = async (workflow: LaunchWorkflow) => {
      const plan = await transfer.json(workflow.plan, invocationPlanSchema, signal);
      // Match the service writer to the pinned provider’s preparation model.
      const pinned = plan.models[0];
      const route =
        plan.roleProfiles.find((p) => p.role === 'solve_preparation' && p.model.provider === pinned?.provider)?.model ??
        pinned;
      return !supportsSubfieldHelpers(plan.contractRevision) ||
        (plan.hint && !sharesRunHistory(plan.contractRevision)) ||
        route?.mode !== 'subscription'
        ? null
        : route;
    };
    const helpersFor = async (workflow: LaunchWorkflow) => {
      const targetVersionId = workflow.selection?.targetVersionId;
      if (!helperAllowed || skipRefresh || !targetVersionId || signal.aborted) return;
      if (disclosuresByTarget.has(targetVersionId) || !(await helperRoute(workflow))) return;
      return previewHelpers(targetVersionId);
    };
    /** The helpers noted at this run's start that its finish makes due, with the route that writes them. */
    const dueHelpers = async (workflow: LaunchWorkflow) => {
      const targetVersionId = workflow.selection?.targetVersionId;
      if (!helperAllowed || skipRefresh || !targetVersionId || signal.aborted) return null;
      const disclosed = disclosuresByTarget.get(targetVersionId);
      if (!disclosed?.size || !workflow.runId || !workflow.tasks.some((t) => t.role === 'solve')) return null;
      const route = await helperRoute(workflow);
      if (!route) return null;
      const current = await service.call('targetHelpers', { targetVersionId }, undefined, receipt, signal);
      if (!current.enabled) return null;
      const keys = current.subfields
        .filter((row) => disclosed.has(row.subfieldKey) && row.due && row.eligibleCount >= helperRefreshInterval)
        .map((row) => row.subfieldKey);
      const before = dueAtStart.get(targetVersionId);
      return keys.length ? { keys, made: keys.filter((key) => !before?.has(key)), route, runId: workflow.runId } : null;
    };
    reveal = async (workflow) => {
      progress.subject = '';
      await helpersFor(workflow).catch(() => {});
      try {
        const card = await transfer.json(workflow.targetCard!, targetCardSchema, signal);
        // #92 B2: an open-problem target is shown as a short card; its full statement goes to target.md.
        progress.subject = targetSubject(card);
        const short = selectedTargetCard(card);
        if (short) {
          await ui.card(short);
          shortCard = card;
        } else
          for (const line of targetCardLines(card))
            await (line.exact ? ui.exact(line.text) : ui.line(line.text, Number.MAX_SAFE_INTEGER));
      } catch {
        // The display never decides the run: the driver reports an interrupt, a session or a service
        // failure itself.
        if (!signal.aborted) await ui.line('The selected target could not be read for display; the attempt continues.');
      }
    };
    // #57 R7c: a new attempt says when the harness, the model policy or its routes have changed since the
    // route check last passed on this machine, and offers to run the check before any model works. Only a
    // start does this; `resume` continues what was already begun.
    if (command.kind !== 'resume') await excludedSelections(session, transfer, signal);
    // #157: an attempt the service ended at its start (a GO with nothing left in the seed inventory, a target that
    // cannot be solved) will run no model: no route check is offered for it.
    const startedWorkflow = await session.entry().then(
      (value) => value.workflow,
      () => null
    );
    const endedAtStart = !!startedWorkflow && ['completed', 'closed'].includes(startedWorkflow.status);
    if (startedWorkflow && !endedAtStart) await helpersFor(startedWorkflow).catch(() => {});
    // E2 (go-v2.30/31): a chosen target tried before on its exact statement, or rated beyond what current models
    // solve, is warned once, as the service words it, before anything else is asked. A warning only: the attempt goes
    // on without another question. HW1: a `ch run` the participant started from its preview was warned there (by the
    // current models' configuration, which is what the owner asks about); only a `go --choose` handoff is warned here.
    // #193: a run continuing a declined one is not warned of that run, or of anything else again.
    if (handoff?.fallback) {
      // Nothing is said.
    } else if (command.kind === 'run' && handoff && startedWorkflow && !endedWithoutResearch(startedWorkflow))
      for (const text of warningTexts(startedWorkflow)) await ui.line(text, Number.MAX_SAFE_INTEGER, true);
    // A 5-star rating recorded between the preview and the start was not in the preview: it is still said.
    else if (
      command.kind === 'run' &&
      !previewedFiveStar &&
      startedWorkflow?.difficultyWarning &&
      !endedWithoutResearch(startedWorkflow)
    )
      await ui.line(startedWorkflow.difficultyWarning.text, Number.MAX_SAFE_INTEGER, true);
    // #193: a run continuing a declined one asks nothing, the route check included.
    if (
      (command.kind === 'go' || command.kind === 'run' || command.kind === 'target') &&
      !endedAtStart &&
      !handoff?.fallback
    ) {
      const outcome = await offerRouteCheck(session, transfer, account.accountId, signal);
      if (outcome === 'failed' || outcome === 'stopped') {
        // Only the default slot can repeat its check as a standalone command.
        const retryCheck = slotOption ? '' : `, or run ${name} check again first`;
        const route =
          outcome === 'failed'
            ? `Fix the route, then run ${name} resume${slotOption}${retryCheck}.`
            : `No route was found failing: the check did not finish. Run ${slotOption ? '' : name + ' check again, or '}${name} resume${slotOption} to continue without it.`;
        await ui.line(`The attempt has started and is paused; no model has worked on it. ${route}`);
        return EXIT.setup;
      }
    }
    // #157 D: the one startup hint for picking a candidate, for a GO that will rank, in a terminal where a question
    // could be asked.
    if (command.kind === 'go' && !command.choose && !endedAtStart && (options.nextCandidate || ui.interactive()))
      await ui.line(`The top pick starts automatically. To choose next time, use ${name} go${slotOption} --choose`);
    // A selected attempt is shown what is on record for its target before any model works on it: earlier
    // attempts and findings, and whether this attempt is given them. #67 H02: an attempt the service already
    // ended at its start (a target that cannot be solved) is not shown a preview of work it will not do; its
    // report says why it ended.
    // Display only: a journal that cannot be read here leaves the preview to its own error line.
    const begun =
      command.kind === 'run'
        ? await session.entry().then(
            (value) => value.workflow,
            () => null
          )
        : null;
    if (command.kind === 'run' && !(begun && endedWithoutResearch(begun)))
      try {
        // RC1: the target the start selected (an entry another target holds runs as that one).
        const record = await readTargetRecord(
          session,
          transfer,
          begun?.selection?.targetId ?? runTargetRef ?? String(command.target),
          signal
        );
        // This attempt is on record already (it has just started): the preview is of what came before it.
        const attempts = record.attempts.filter((value) => value.invocationId !== entry.invocationId);
        const own = record.attempts.length - attempts.length;
        const earlier = {
          ...record,
          attempts,
          summary: {
            ...record.summary,
            attemptCount: Math.max(0, record.summary.attemptCount - own),
            // Its start is the record's latest activity; the preview's is that of what came before.
            latestActivityAt: own ? (attempts[0]?.updatedAt ?? null) : record.summary.latestActivityAt,
          },
        };
        // The owner's outcome words: a refute_claim target's standing outcome reads "refuted as stated".
        const refutes = begun?.targetCard
          ? await transfer.json(begun.targetCard, targetCardSchema, signal).then(
              (card) => card.workType === refuteClaimWorkType,
              () => false
            )
          : false;
        for (const line of previewLines(earlier, command.fresh, refutes)) await ui.line(line);
      } catch {
        if (!signal.aborted) await ui.line("The target's record could not be read for display; the attempt continues.");
      }
    // #92 B2: whatever phase is still live collapses before the command reports how it ended (a stop, a decision it
    // leaves for later, or an error from the drive or a decision), so a phase that ran for hours never leaves the
    // screen without a line. Between drives a decision only pauses: phases whose lanes have settled collapse, and
    // work still running stays live.
    // #156 (B4): a resumed `go --choose` whose Next question is still unanswered asks it, as the GO would have.
    // The invocation as loaded for this command: an unreadable journal has already ended it.
    const asksOnResume = command.kind === 'resume' && entry.command === 'go' && entry.asksNext === true;
    // #164: how many times this command has taken its attempt back after its lease lapsed.
    let reconnections = 0;
    // #164: when this command stops waiting for the service. One limit covers consecutive waits until a drive's writes
    // land again (a delivery, or a provider started on a dispatch): reads that answer while writes do not never extend
    // it, and such a wait does not count as another reconnection either.
    let waitUntil: number | null = null;
    let outages = 0;
    // #164: whether the last wait for the service ran out without an answer.
    let waited = false;
    // go-v2.55: a refused model's record, awaited before the command ends; a failed one is said.
    const accessRecords: Promise<string | null>[] = [];
    try {
      for (;;) {
        let completedHere = false;
        // #164: whether this drive's lease ended while it ran (not a lease it could not take to begin with).
        let lapsed = false;
        let lapse: unknown = null;
        let progressed = false;
        // Whether this drive held the lease at some point: a transient failure after that is an outage, not a refusal.
        let entered = false;
        const checkFallback = (task: LaunchTask) => {
          const { model, role } = task.profile;
          if (
            runFallback &&
            task.retryOfTaskId &&
            model.provider === runFallback.provider &&
            model.modelId === runFallback.modelId &&
            (role === 'solve_preparation' || role === 'solve' || role === 'critique')
          ) {
            if (!fallbackOn)
              throw new ProviderError(
                'unsupported_capability',
                `fallback is off. Turn it on with ${name} setup to continue this run`
              );
            say(`Continuing the ${roleNames[role]} on ${claudeModelName(model.modelId)} in this run.`);
          }
        };
        let stop = await driveWorkflow({
          ...(options.screenLookup && { screenLookup: options.screenLookup }),
          session,
          transfer,
          beforeProviderStart: (task) => {
            if (task.state !== 'awaiting_input' && task.state !== 'ready') checkFallback(task);
          },
          executor: (task) => {
            if (task.state === 'awaiting_input' || task.state === 'ready') checkFallback(task);
            // A queued GO card may still be waiting on the preview endpoint.
            // Don't charge for a refresh that wasn't disclosed before solve.
            if (task.profile.role === 'solve' && !disclosuresByTarget.get(task.targetVersionId ?? '')?.size)
              skipRefresh = true;
            return options.executor?.(task, executionsRoot) ?? shared;
          },
          executionsRoot,
          ...(sharedReset && { sharedReset }),
          ...(wslResume?.retainedOnly && { retainedOnly: true }),
          // #164: `--now` is said of the pause the command was given. A drive that takes the attempt back after a lapse
          // honours any pause reached meanwhile, and stops on a limit a kept result reached.
          ...(command.kind === 'resume' && command.now && !reconnections && { resumeNow: true }),
          ...(reconnections > 0 && { recovering: true }),
          credentials: Object.values(account.keys).filter((key): key is string => typeof key === 'string'),
          clientVersion: context.version,
          interrupt: signal,
          events: (event) => {
            if (event.kind === 'contact' && event.end !== 'authentication') lapsed = true;
            if (
              event.kind === 'delivered' ||
              (event.kind === 'task' && event.event.kind === 'phase' && event.event.phase === 'running')
            ) {
              progressed = true;
              waitUntil = null;
            }
            if (event.kind === 'workflow') {
              entered = true;
              notices.working = true;
            }
            // Only a delivery that ended research can authorize the writer,
            // including a retained receipt delivered before taking a lease.
            if (
              event.kind === 'delivered' &&
              event.result.disposition === 'adopted' &&
              event.result.workflow.status === 'completed'
            )
              completedHere = true;
            // go-v2.55: the plan refused the run's preferred model; the next start of this machine is staged on the
            // fallback. Recorded before the end is said, whatever else this command does.
            // #193: a probed model the plan refused that does not close the attempt (Opus 5.6) is recorded too.
            const refused =
              event.kind === 'delivered' &&
              (event.result.settlement?.cause === 'model_unavailable' || event.result.modelRefused)
                ? probedModelOf(event.task.profile)
                : null;
            // #193: Opus 5.6's refusal of a solve is kept for this account on this machine, by target version and dated
            // when the provider refused it, so a later start of the same version runs on the ordinary route for 30 days.
            // One that cannot be saved only means Opus 5.6 is tried again.
            if (
              event.kind === 'delivered' &&
              !runFallback &&
              event.result.refusal &&
              event.result.disposition === 'adopted' &&
              event.task.profile.role === 'solve' &&
              event.task.profile.model.modelId === solveOnlyModel &&
              event.result.workflow.selection?.targetVersionId
            )
              accessRecords.push(
                accounts
                  .recordSolveRefusal(account.accountId, {
                    model: solveOnlyModel,
                    targetVersionId: event.result.workflow.selection.targetVersionId,
                    targetNo: catalogNumberOf(event.result.workflow),
                    refusedAt: event.result.settlement?.settledAt || new Date().toISOString(),
                  })
                  .then(
                    () => null,
                    () => null
                  )
              );
            if (refused)
              accessRecords.push(
                accounts
                  .recordModelAccess(account.accountId, {
                    ...refused,
                    access: 'unavailable',
                    // When the provider refused it: a refusal delivered late never replaces a newer probe.
                    probedAt:
                      (event.kind === 'delivered' && event.result.settlement?.settledAt) || new Date().toISOString(),
                  })
                  .then(
                    () => null,
                    (error: unknown) =>
                      `This machine could not save that your Claude plan can't use ${probedModelNames[refused.model] ?? refused.model} (${error instanceof PrivateStoreError ? error.reason : 'unknown'}). Run ${name} ${slotOption ? 'setup --recheck' : 'check'} before starting again, or the next run may be staged on it again.`
                  )
              );
            void present(event);
          },
          // #157 D: once a GO's ranking is in, the candidate it puts next is named on one line and started at once.
          // With --choose (in a terminal) the participant is asked first: Start, or Show other candidates. Once per
          // command.
          ...((command.kind === 'go' || asksOnResume) &&
            !nextAsked && {
              nextCandidate: async (workflow: LaunchWorkflow, scope: AbortSignal) => {
                nextAsked = true;
                const asks = Boolean(
                  (command.kind === 'go' ? command.choose : asksOnResume) && (options.nextCandidate || ui.interactive())
                );
                show(() => progress.pause(asks));
                await settled;
                const next = nextUp(workflow)!;
                const rows = workflow
                  .ranked!.candidates.filter((candidate) => candidate.state !== 'used')
                  .map((candidate) => {
                    const titled = workflow.candidateTitles?.find((entry) => entry.rank === candidate.rank);
                    return {
                      rank: candidate.rank,
                      targetNo: titled?.targetNo ?? null,
                      title: titled?.title ?? null,
                      triedBefore: !!titled?.priorAttempts,
                    };
                  });
                // E2 (go-v2.30): the candidate put next was tried before on its exact statement: said before the
                // question, which it does not change. Another candidate chosen is warned when its run starts.
                const tried = workflow.candidateTitles?.find((entry) => entry.rank === next.rank)?.priorAttempts;
                if (asks && tried) await ui.line(tried.text, Number.MAX_SAFE_INTEGER, true);
                // #193: Opus 5.6 declined the candidate put next for this account here within 30 days, and this GO's
                // solve would run on it: Start hands the candidate to a run on the ordinary route instead, said in one line.
                const nextNo = rows.find((row) => row.rank === next.rank)?.targetNo ?? null;
                const startedOn = (await session.entry().catch(() => null))?.startRequest as {
                  routes?: { solveModel?: string }[];
                } | null;
                const declined =
                  !runFallback && nextNo !== null && namesSolveOnly(startedOn?.routes)
                    ? declinedEarlier(
                        account.solveRefusals,
                        workflow.ranked?.candidates.find((candidate) => candidate.rank === next.rank)?.targetVersionId
                      )
                    : undefined;
                const started = async () => {
                  if (!declined) return 'start' as const;
                  await ui.line(declinedLine(declined, nextNo, ordinaryName));
                  declinedSwitch = nextNo;
                  return nextNo!;
                };
                if (!asks) {
                  await ui.line(nextLine(rows.find((row) => row.rank === next.rank)!), Number.MAX_SAFE_INTEGER);
                  // Start taken without a terminal to ask in answers the question as well (#156 B4).
                  if (command.kind === 'resume' || command.choose) await session.note({ asksNext: undefined });
                  return started();
                }
                try {
                  const answer = options.nextCandidate
                    ? await options.nextCandidate(rows, next.rank)
                    : await ui.nextCandidate(rows, next.rank, scope);
                  // Client-go F: the screen's timer starts once the participant has answered Start.
                  show(() => progress.answered(answer === 'start'));
                  // #156 (B4): answered: a later `resume` does not ask again.
                  if (answer === 'start') await session.note({ asksNext: undefined });
                  return answer === 'start' ? started() : answer;
                } catch (error) {
                  if (error instanceof PromptCancelled) return 'interrupt';
                  // #164: a lease that lapsed while the question was open left it unanswered: a drive that takes the
                  // attempt back asks it again rather than start the candidate unasked.
                  nextAsked = false;
                  throw error;
                }
              },
            }),
        }).catch(async (error: unknown): Promise<DriverStop> => {
          // #164: the service stopped answering while this drive held the lease and a lane was delivering (before the
          // lease window closed): every lane has ended and its result is kept, so this is the same lapse.
          // A drive taking the attempt back after an outage may meet it again before its lease (reads can answer before
          // writes do): that is the same lapse, within the same cap. A first drive that never held the lease is refused.
          if ((!entered && reconnections === 0) || signal.aborted || !outage(error)) throw error;
          lapsed = true;
          lapse = error;
          void present({ kind: 'contact', end: 'unreachable' });
          return { kind: 'lease', end: { reason: 'unreachable' }, workflow: (await session.entry()).workflow! };
        });
        // #164: a lease that lapsed while the service was away (a restart, a deploy, a stalled database) is taken back
        // once it answers again, as `resume` would take it: what the providers returned meanwhile is delivered first,
        // and nothing is redone. A lease another command now holds is not: that command is the attempt's.
        const reconnect =
          lapsed &&
          stop.kind === 'lease' &&
          stop.end.reason !== 'authentication' &&
          !signal.aborted &&
          !heldElsewhere(stop.workflow, session.workerId) &&
          (outages < 10 || (!progressed && reconnections > 0));
        const decision = stop.kind === 'decision' || stop.kind === 'decision_refused';
        // #179 (the owner's call): helpers this finished run makes due are written as its wrap-up, in the critique's
        // step (held open meanwhile), once the run is saved (its results folder and attempt record written); the step
        // reads "Critique and wrap-up" only then. An interrupt then stops only the wrap-up. An attempt whose evidence is
        // still undelivered is not saved: it writes none.
        const due =
          stop.kind === 'finished' &&
          !endedAtStart &&
          mayWriteAfterResearch(stop.workflow.status, completedHere) &&
          stop.workflow.command !== 'recritique'
            ? await dueHelpers(stop.workflow).catch(() => null)
            : null;
        if (due) show(() => progress.hold());
        show(() =>
          decision || reconnect
            ? progress.pause()
            : progress.finish(stop.kind === 'interrupted' ? 'interrupted' : 'undelivered')
        );
        await settled;
        if (reconnect) {
          // A drive that took the attempt back and wrote nothing: the next one waits a growing back-off first.
          const stalled = !progressed && reconnections > 0;
          if (!stalled) outages++;
          reconnections++;
          const clock = options.reconnect?.now ?? Date.now;
          waitUntil ??= clock() + (options.reconnect?.limitMs ?? 30 * 60_000);
          const back = await awaitService((scope) => session.refresh(scope), signal, {
            ...options.reconnect,
            limitMs: Math.max(0, waitUntil - clock()),
            after: { error: lapse, round: reconnections, stalled },
          }).catch((error: unknown) => {
            if (signal.aborted) return { kind: 'interrupted' as const };
            throw error;
          });
          if (back.kind === 'restored') {
            // What the service answered: another command's live lease carries the attempt. Otherwise this command
            // takes it back, delivering what was kept first; a limit pause found then stops it (`limit_paused`).
            const answered = (await session.entry()).workflow ?? stop.workflow;
            if (!heldElsewhere(answered, session.workerId)) {
              await ui.line('The service answers again. Delivering what was kept and continuing this attempt.');
              continue;
            }
            stop = { ...stop, workflow: answered };
          }
          if (back.kind === 'interrupted') {
            // A lease this worker may still hold (a 503 can end a drive well inside it) is given back, so `resume`
            // is not refused as active elsewhere; it has its own short deadlines.
            await giveBackLease(session, 'participant_interrupted').catch(() => {});
            show(() => progress.finish('interrupted'));
            await settled;
            await showStatement().catch(() => {});
            await ui.line(
              `Interrupted while waiting for the service. Finished provider work is saved on this machine. Run ${name} resume${slotOption} once the service is back: it delivers that work and continues, and nothing is redone or paid for twice.`
            );
            return EXIT.interrupted;
          }
          // A lasting refusal (a client too old for the service, a lost account) is reported as the service gave it.
          if (back.kind === 'refused') {
            // #179: the attempt was started and stays open: `go --json`'s summary says so, from what this machine
            // holds, before the refusal is reported as the service gave it.
            if (options.summary) {
              const ref = stop.workflow.targetCard;
              summary({
                ...startedParts(stop.workflow, ref ? await transfer.heldJson(ref, targetCardSchema) : null, []),
                next: `${name} resume${slotOption}`,
              });
            }
            throw back.error;
          }
          if (back.kind === 'authentication')
            stop = { kind: 'lease', end: { reason: 'authentication', code: back.code }, workflow: stop.workflow };
          else waited = true;
        }
        // #164: a stop that ends the command with its next step first shows the target it did not write to a results
        // folder, so that the step is the last line said.
        if (endsWithNextStep.includes(stop.kind)) {
          show(() => progress.finish(stop.kind === 'interrupted' ? 'interrupted' : 'undelivered'));
          await settled;
          await showStatement().catch(() => {});
        }
        let wrapped = false;
        const wrapUp = due
          ? async (write: boolean) => {
              if (wrapped) return;
              wrapped = true;
              if (write && !signal.aborted) {
                show(() => progress.wrapUp());
                await settled;
                for (const key of due.keys) {
                  if (signal.aborted) break;
                  await writeHelper(key, due.runId, due.route, async () => {}).catch(() => false);
                }
              }
              show(() => progress.wrapped(signal.aborted));
              await settled;
              // go-v2.66: nothing is said of helpers before a run; its wrap-up names those that became due for a
              // refresh while it ran (another participant's run finishing meanwhile can count too).
              if (write && !signal.aborted && due.made.length)
                await ui.line(
                  'The ' +
                    due.made.join(' and ') +
                    (due.made.length === 1 ? ' helper' : ' helpers') +
                    ' became due for a refresh during this run (' +
                    helperRefreshInterval +
                    ' eligible public runs since the last version).'
                );
            }
          : undefined;
        // Journals written before checksHandled never start new work on an already completed attempt.
        const pending =
          !guestResearch &&
          entry.afterSolve &&
          (entry.checksHandled === false || (entry.checksHandled === undefined && !endedAtStart)) &&
          stop.kind === 'finished' &&
          stop.workflow.status === 'completed' &&
          stop.workflow.closeReason === 'research_complete' &&
          (stop.workflow.command === 'go' || stop.workflow.command === 'run');
        let handled;
        try {
          handled = await handle(stop, decide, transfer, signal, waited, wrapUp);
        } finally {
          if (pending && signal.aborted)
            await ui.line(`Automatic checks are pending. Run ${name} resume${slotOption} to continue.`);
        }
        if (pending && signal.aborted) return EXIT.interrupted;
        if (handled === EXIT.ok && pending && entry.afterSolve) {
          if (reportedAttempt === null) {
            const { novelty, verify, providers } = entry.afterSolve;
            const target = reportedTarget ?? stop.workflow.id;
            await ui.line(`Automatic checks have not started. Run ${name} resume${slotOption} to try again.`);
            if (novelty) await ui.line(`${name} novelty ${target}${keepProviders('novelty', providers ?? null)}`);
            if (verify) await ui.line(`${name} verify ${target}${keepProviders('verify', providers ?? null)}`);
            return EXIT.ok;
          }
          const solved = reportedAttempt && solvedRun(reportedAttempt, entry.afterSolve, session.participantId);
          // Claim once while this command still owns the attempt lock. Check recovery uses the check's own journal.
          let claimed = false;
          try {
            await journal.update(session.accountId, session.invocationId, (current) => {
              if (current.checksHandled) return;
              current.checksHandled = true;
              claimed = true;
            });
          } catch {
            await ui.line(`Could not save the check decision. Run ${name} resume${slotOption} to try again.`);
            return EXIT.ok;
          }
          if (claimed && solved) next.solved = solved;
        }
        if (wrapUp && signal.aborted) return EXIT.interrupted;
        if (handled !== null) return handled;
      }
    } finally {
      for (const unsaved of await Promise.all(accessRecords)) if (unsaved) await ui.line(unsaved);
      // #179: a wrap-up step an error left open collapses too.
      show(() => progress.wrapped(signal.aborted));
      show(() => progress.finish(signal.aborted ? 'interrupted' : 'undelivered'));
      await settled;
      // Every other way the command ends (an interrupt, a lost session or lease, a block, a decision left for
      // later, an error) still shows the statement it did not write to a results folder.
      await showStatement().catch(() => {});
    }
  };
  /**
   * What the participant's research works on and with (#51): provider access, then work types and fields, from the
   * service's registries (#156 B2), then the default provider, any key, the funding advisory and the solver seed.
   */
  /**
   * c#153: the folder harness probes, a guided install and an interactive sign-in run in. It must be this account's
   * own, private and on the WSL Linux filesystem, never a shared, linked or Windows-backed one; otherwise the reason,
   * as a line for setup to say.
   */
  const harnessProbeFolder = async (): Promise<{ folder: string } | { refusal: string }> => {
    const probeRoot = path.join(path.dirname(launchJournalRoot(context.env, context.profile)), 'harness-probe');
    if (isWsl(context.env) && (await isWslWindowsPath(probeRoot, context.env, { within: true })))
      return {
        refusal:
          'ColdHarvest private files must live on the WSL Linux filesystem. Move your configured storage before retrying.',
      };
    const notPrivate = {
      refusal: `The harness check folder ${probeRoot} is not private to this account (a link, shared, another owner's, or not a folder). Remove it, then run ${name} setup again.`,
    };
    try {
      await fs.mkdir(probeRoot, { recursive: true, mode: 0o700 });
    } catch {
      // Something already there (a file, a dangling link) is in the way: removing it is the fix.
      if (
        await fs.lstat(probeRoot).then(
          () => true,
          () => false
        )
      )
        return notPrivate;
      return {
        refusal: `The harness check folder ${probeRoot} could not be created. Check that its storage is writable and has free space, then run ${name} setup again.`,
      };
    }
    // The folder's own place too (#156): every folder above it is this account's or the system's, and none is open to
    // another account's renames, so the folder handed to the terminal is the one checked.
    let folder: string;
    try {
      await privateDirectory(probeRoot);
      folder = await fs.realpath(probeRoot);
      await privateDirectory(folder);
    } catch {
      return notPrivate;
    }
    try {
      await unreplaceableAncestors(folder);
    } catch {
      return {
        refusal: `A folder above the harness check folder ${folder} can be changed by another account (or could not be checked). Make each folder above it writable only by you, then run ${name} setup again.`,
      };
    }
    return { folder };
  };
  /**
   * go-v2.63: which of these providers have a harness on PATH here: only `--version` runs, no provider call. Null when
   * that cannot be checked (the probe folder is refused, or a probe fails), so nothing is said about it.
   */
  const installedHarnesses = async (
    providers: readonly ClientProvider[],
    signal: AbortSignal
  ): Promise<ClientProvider[] | null> => {
    const place = await harnessProbeFolder();
    if ('refusal' in place) return null;
    const probe = nativeFor(place.folder);
    const installed: ClientProvider[] = [];
    for (const provider of providers) {
      let status: Awaited<ReturnType<typeof probe.harnessStatus>>;
      try {
        status = await probe.harnessStatus(provider, signal);
      } catch {
        signal.throwIfAborted();
        return null;
      }
      if (status.installed) installed.push(provider);
    }
    return installed;
  };
  const setup = async (
    accounts: LaunchAccounts,
    service: LaunchService,
    account: LaunchAccount,
    signal: AbortSignal,
    from: 'login' | 'setup',
    inline = false
  ): Promise<number> => {
    const ask = options.setupPrompts ?? (await ui.setupPrompts(signal)) ?? yesSetup;
    if (!ask) {
      await ui.line(`Run ${name} setup in an interactive terminal to configure providers and disclosures.`);
      return from === 'login' ? EXIT.ok : EXIT.setup;
    }
    const declined = async () => {
      await ui.line('Login remains available. Research contribution is not enabled by this setup.');
      return EXIT.setup;
    };
    const disclosures = { ...account.disclosures };
    if (disclosures.contribution !== LAUNCH_CONTRIBUTION_VERSION) {
      await ask.notice(LAUNCH_CONTRIBUTION_NOTICE);
      if (!(await ask.consent())) return declined();
      disclosures.contribution = LAUNCH_CONTRIBUTION_VERSION;
    }
    const stored = account.settings.preferences;
    const keys = { ...account.keys };
    // What can be selected is what the service's registries say is active (#51). The stored selection is
    // the initial answer; a stored entry that is no longer selectable is named and left out of what is saved.
    let workTypes = stored.workTypes;
    let fields = stored.fields;
    let providers: { provider: ClientProvider; mode: ClientMode }[] = [];
    // #134: setup run inline by a research command asks only for what is missing. Stored work types, fields and
    // target source are kept; provider access is asked only when no provider is enabled.
    const storedAccess = inline && startRoutes(account).length > 0;
    if (storedAccess)
      for (const { provider, mode } of stored.providers)
        if ((provider === 'openai' || provider === 'anthropic') && (mode === 'subscription' || mode === 'api_key'))
          providers.push({ provider, mode });
    if (storedAccess) {
      // Kept as stored.
    } else if (ask.select) {
      const select = ask.select.bind(ask);
      const registries = await ui.request(
        'Loading providers and fields…',
        'Options loaded.',
        () => readRegistries(service, account.receipt, signal),
        { transient: true }
      );
      const dropped = async (kind: string, keys: readonly string[]) => {
        if (keys.length)
          await ui.line(
            `No longer available, and removed from your selection: ${kind} ${keys.map((key) => sanitizeTerminalText(key)).join(', ')}.`
          );
      };
      // Registry labels are the service's text: shown with terminal controls removed.
      const shown = (choices: readonly { value: string; label: string }[]) =>
        choices.map(({ value, label }) => ({ value, label: sanitizeTerminalText(label) }));
      // #156 (B2): provider access first, as #157 orders the first-run questions; then work type and fields.
      const access = accessChoices(registries);
      const storedAccess = stored.providers.map((choice) => accessValue(choice.provider, choice.mode));
      const knownAccess = storedAccess.filter((value) => access.some((choice) => choice.value === value));
      await dropped(
        'provider access',
        storedAccess.filter((value) => !knownAccess.includes(value))
      );
      if (access.length > 1)
        await ui.line('Choose one way to connect per provider. You can use more than one provider.');
      const chosenAccess = access.length ? await select('access', shown(access), knownAccess) : [];
      // No access at all is not a selection to save: research could not run, and the stored one would be lost.
      if (!chosenAccess.length) {
        await ui.line(
          access.length
            ? `Select at least one provider access. Run ${name} setup again.`
            : 'No provider access this client can run is available yet. Setup cannot be completed.'
        );
        return EXIT.setup;
      }
      for (const value of chosenAccess) {
        const choice = access.find((option) => option.value === value);
        if (!choice || providers.some((taken) => taken.provider === choice.provider)) {
          await ui.line(`Select one access mode for a provider. Run ${name} setup again.`);
          return EXIT.setup;
        }
        providers.push({ provider: choice.provider, mode: choice.mode });
      }
      if (!inline) {
        const types = workTypeChoices(registries);
        if (!types.length) {
          await ui.line('No work type is available yet. Setup cannot be completed.');
          return EXIT.setup;
        }
        const knownTypes = stored.workTypes.filter((key) => types.some((type) => type.value === key));
        await dropped(
          'work type',
          stored.workTypes.filter((key) => !knownTypes.includes(key))
        );
        // #157: one work type is chosen, and while only one is active it is chosen without a question. A
        // participant who never chose starts from the launch default.
        workTypes =
          types.length === 1
            ? [types[0]!.value]
            : (
                await select(
                  'workTypes',
                  shown(types),
                  knownTypes.length
                    ? knownTypes
                    : types.filter((type) => type.value === 'open_problem').map((type) => type.value)
                )
              ).slice(0, 1);
        const typesRefused = selectionRefusal('work type', workTypes, types);
        if (typesRefused) {
          await ui.line(`${typesRefused} Run ${name} setup again.`);
          return EXIT.setup;
        }
        const fieldOptions = fieldChoices(registries);
        if (!fieldOptions.length) {
          await ui.line('No field is available yet. Setup cannot be completed until the registry has one.');
          return EXIT.setup;
        }
        const knownFields =
          stored.fields.selection === 'named'
            ? stored.fields.keys.filter((key) => fieldOptions.some((field) => field.value === key))
            : [];
        if (stored.fields.selection === 'named')
          await dropped(
            'field',
            stored.fields.keys.filter((key) => !knownFields.includes(key))
          );
        // Every field is the initial answer only for a participant whose stored selection is every field. A
        // named list whose fields are all gone starts from nothing: setup never broadens a selection by itself.
        const chosenFields = await select(
          'fields',
          shown(fieldOptions),
          stored.fields.selection === 'named' ? knownFields : [ALL_FIELDS]
        );
        const fieldsRefused = selectionRefusal('field', chosenFields, fieldOptions);
        if (fieldsRefused) {
          await ui.line(`${fieldsRefused} Run ${name} setup again.`);
          return EXIT.setup;
        }
        // Every field, chosen with or without others, is every field: it follows the registry as it grows.
        // A list of named fields does not.
        fields = chosenFields.includes(ALL_FIELDS)
          ? { selection: 'all_active' }
          : { selection: 'named', keys: chosenFields };
      }
    }
    // A scripted caller that answers one provider at a time (it has no registry questions).
    else
      for (const provider of ['openai', 'anthropic'] as const) {
        const initial = stored.providers.find((choice) => choice.provider === provider)?.mode;
        const mode = await ask.mode(
          provider,
          initial === 'subscription' || initial === 'api_key' ? initial : 'disabled'
        );
        if (mode === 'disabled') continue;
        if (mode !== 'subscription' && mode !== 'api_key') {
          await ui.line('That access mode is not available.');
          return EXIT.setup;
        }
        providers.push({ provider, mode });
      }
    if (ask.harness) {
      const place = await harnessProbeFolder();
      if ('refusal' in place) {
        await ui.line(place.refusal);
        return EXIT.setup;
      }
      const probeFolder = place.folder;
      const probe = nativeFor(probeFolder);
      // go-v2.63: a command that uses only some of the stored providers checks only their harnesses here; the others
      // are kept as stored, unchecked (they may run on another machine).
      const unused = storedAccess && narrowed ? providers.filter((choice) => !narrowed!.has(choice.provider)) : [];
      const checked = providers.filter((choice) => !unused.includes(choice));
      const chosenProviders = checked.map((choice) => choice.provider);
      const passed = await checkHarnesses(
        checked,
        {
          env: context.env,
          status: (provider, current) => probe.harnessStatus(provider, current),
          prompts: ask.harness,
          run:
            options.harnessRunner ??
            terminalRunner(context.env, probeFolder, command.kind === 'go' && command.json ? 'stderr' : 'inherit'),
          line: (text) => ui.line(text),
        },
        signal
      );
      providers = providers.filter((choice) => passed.includes(choice) || unused.includes(choice));
      // #192: `--yes` installs nothing, so a provider the person named or saved without an installed harness stops
      // setup for them (when none is installed, too); the rest is never saved in its place.
      const missing = chosenProviders.filter((provider) => !passed.some((choice) => choice.provider === provider));
      // go-v2.63: a named provider this machine cannot run stops setup before anything is saved, naming the saved
      // providers installed here; the saved choice is not changed for this one command.
      if (storedAccess && namedProviders && missing.length) {
        const others =
          (await installedHarnesses(
            unused.map((choice) => choice.provider),
            signal
          )) ?? [];
        return providerChoice([...passed.map((choice) => choice.provider), ...others], 'missing', missing);
      }
      if (ask === yesSetup && !providerChoiceNeeded && missing.length)
        return providerChoice(
          passed.map((choice) => choice.provider),
          'missing',
          missing
        );
      if (!providers.length) {
        await ui.line(`No enabled provider has a usable harness. Run ${name} setup again after installing one.`);
        return EXIT.setup;
      }
    }
    // #192: `--yes` with no provider chosen: the installed ones are named for a person to choose from.
    if (providerChoiceNeeded) return providerChoice(providers.map((choice) => choice.provider));
    const enabled = providers.map((choice) => choice.provider);
    const keptDefault =
      storedAccess && enabled.some((provider) => provider === stored.defaultProvider)
        ? (stored.defaultProvider as ClientProvider)
        : null;
    const defaultProvider = keptDefault
      ? keptDefault
      : enabled.length > 1
        ? await ask.defaultProvider(
            enabled,
            stored.defaultProvider === 'openai' || stored.defaultProvider === 'anthropic'
              ? stored.defaultProvider
              : null
          )
        : (enabled[0] ?? null);
    // Inline setup kept stored access: only the routes a start uses need a key here (`startRoutes` prefers the
    // subscription when a provider has both modes). Both stored modes are still saved.
    // go-v2.63: a command using only some of them needs keys only for those.
    const routes = storedAccess
      ? startRoutes(account).filter((route) => !narrowed || narrowed.has(route.provider))
      : providers;
    const keyed = providers.filter(
      (choice) =>
        choice.mode === 'api_key' &&
        routes.some((route) => route.provider === choice.provider && route.mode === choice.mode)
    );
    for (const { provider, mode } of keyed) {
      if (mode !== 'api_key' || (inline && keys[provider])) continue;
      const value = await ask.key(provider, keys[provider] !== null);
      if (value !== null) keys[provider] = providerKeySchema.parse(value);
      if (!keys[provider]) {
        await ui.line(`An enabled provider has no local API key. Run ${name} setup again.`);
        return EXIT.setup;
      }
    }
    if (keyed.length && disclosures.byok !== BYOK_VERSION) {
      await ask.notice(BYOK_NOTICE);
      if (!(await ask.acknowledgeByok())) return declined();
      disclosures.byok = BYOK_VERSION;
    }
    // #157: the solver seed is always on; setup no longer asks.
    const solverSeed = 'on' as const;
    // A typed key is kept whatever happens next. The accepted notices are saved only with the settings the
    // service acknowledged: a failed request must not leave setup looking complete while the providers the
    // participant just changed are still the old ones.
    await accounts.update(account.accountId, { keys });
    try {
      const reply = await ui.request(
        'Saving settings…',
        'Settings saved.',
        () =>
          service.call(
            'settings',
            {},
            {
              ...launchMutation(randomUUID()),
              settings: {
                baseRevision: account.settings.revision,
                change: { workTypes, fields, providers, defaultProvider, solverSeed },
              },
            },
            account.receipt,
            signal
          ),
        { transient: true }
      );
      const saved = await accounts.update(account.accountId, {
        settings: reply.settings,
        disclosures,
      });
      if (!guestResearch && (command.kind === 'setup' || command.kind === 'login'))
        await checkChoices(accounts, ask.afterSolve, {}, true);
      await ui.line('Setup saved. We’ll check provider access as each task starts.');
      await probeModelAccess(
        saved,
        service,
        signal,
        0,
        narrowed ?? (namedProviders && new Set(namedProviders)),
        command.kind === 'setup' && command.recheck === true,
        // Setup that another command needed first asks only what was never answered.
        command.kind !== 'setup' && command.kind !== 'login'
      );
      // #193: with a plan that includes Opus 5.6 (as the probe just found or kept), whether a run it declines continues
      // on the ordinary route. On until answered; `--yes` and a caller that cannot ask keep it (on).
      const probed = await accounts.active().catch(() => null);
      if (probed?.accountId === saved.accountId && solveOnlyOffered(probed.modelAccess)) {
        const initial = probed.refusalFallback !== false;
        const steps = supportsRunFallback(service.revisionFor(probed));
        const model = steps ? 'Fable 5.2' : ordinaryModelName(probed.modelAccess);
        if (ask.refusalFallback) {
          const answer = await ask.refusalFallback(
            fallbackQuestion(model),
            steps
              ? 'Retries the refused step in the same run. Fable uses about twice as much usage per token.'
              : fallbackHelp,
            initial
          );
          if (answer !== probed.refusalFallback)
            await accounts.update(saved.accountId, { refusalFallback: answer }).catch(async (error: unknown) => {
              if (!(error instanceof PrivateStoreError)) throw error;
              await ui.line(`That answer could not be saved (${error.reason}); the last one stands.`);
            });
        } else if (ask === yesSetup && probed.refusalFallback === undefined)
          await stateDefault(
            steps
              ? 'If Opus 5.6 declines a step, Fable 5.2 continues it in this run.'
              : `If Opus 5.6 declines a problem (when Claude is your only provider), it continues on ${model}.`
          );
      }
      // 0.1.35: only setup itself asks, and not where OPENALEX_API_KEY already gives one.
      if (command.kind === 'setup' && !guestResearch && ask.openAlexKey) {
        const own = await accounts.openAlexKey().catch(() => null);
        const answer = own?.from === 'environment' ? null : await ask.openAlexKey(own !== null);
        if (answer !== null)
          await accounts.saveOpenAlexKey(answer || null).catch(async (error: unknown) => {
            if (!(error instanceof PrivateStoreError)) throw error;
            await ui.line(`That key could not be saved (${error.reason}); the last answer stands.`);
          });
      }
      if (command.kind === 'setup' && ready(saved)) await ui.outro({ label: 'Start a run', command: `${name} go` });
      return EXIT.ok;
    } catch (error) {
      // The service names a stale settings base `SETTINGS_CONFLICT`.
      if (!(error instanceof LaunchServiceError) || !['SETTINGS_CONFLICT', 'REVISION_CONFLICT'].includes(error.code))
        throw error;
      // The settings moved since this command read them (another setup, or this one's own lost reply).
      const again = command.kind === 'setup' && command.recheck ? `${name} setup --recheck` : `${name} setup`;
      await ui.line(`The settings changed while you were answering. Run ${again} again to review them.`);
      return EXIT.setup;
    }
  };
  /**
   * K: an account that has never chosen its research settings takes over the ones this install's guest saved
   * (work types, fields, provider access and default provider), so signing in does not ask them again. The
   * contribution consent is not carried: it stays the account's own. Returns null when nothing was carried.
   */
  const carryGuestSetup = async (
    accounts: LaunchAccounts,
    service: LaunchService,
    account: LaunchAccount,
    guest: LaunchAccount | null,
    signal: AbortSignal
  ): Promise<LaunchAccount | null> => {
    if (!guest || guest.accountId === account.accountId || !account.receipt) return null;
    if (startRoutes(account).length > 0 || startRoutes(guest).length === 0) return null;
    const { workTypes, fields, providers, defaultProvider } = guest.settings.preferences;
    try {
      const reply = await service.call(
        'settings',
        {},
        {
          ...launchMutation(randomUUID()),
          settings: {
            baseRevision: account.settings.revision,
            change: { workTypes, fields, providers, defaultProvider, solverSeed: 'on' },
          },
        },
        account.receipt,
        signal
      );
      const updated = await accounts.update(account.accountId, { settings: reply.settings });
      await ui.line('The guest’s fields, work type and provider access are kept for this account.');
      return updated;
    } catch (error) {
      signal.throwIfAborted();
      // Settings the service refuses (or that moved meanwhile) are simply asked again by setup.
      if (error instanceof LaunchServiceError) return null;
      throw error;
    }
  };
  /** Sends (or replays) the journaled first request. Returns an exit code when the start did not happen. */
  const start = async (
    entry: LaunchInvocation,
    session: LaunchSession,
    signal: AbortSignal
  ): Promise<number | null> => {
    const request = entry.startRequest as StartRequest;
    const operation: StartOperation =
      entry.command === 'go'
        ? 'startGo'
        : entry.command === 'run'
          ? 'startRun'
          : entry.command === 'target'
            ? 'startTarget'
            : entry.command === 'recritique'
              ? 'startRecritique'
              : 'startCollection';
    try {
      const reply = await ui.request('Starting…', slot === undefined ? 'Started.' : `Started in slot ${slot}.`, () =>
        session.service.call(operation, {}, request as never, session.receipt, signal)
      );
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        value.workflow ??= reply.workflow;
      });
      if (span) span.selectedSlot = slot ?? 1;
      if (secondRun)
        await ui.line('All runs share one subscription. A run left idle for about 8 days closes automatically.');
      return null;
    } catch (error) {
      // On `resume` this is the replay of a start the service already applied (it names this invocation as
      // the latest): whatever it answers now, the start is not refused, and the journal must stay able to
      // adopt its workflow. The error is reported and the next `resume` replays it again.
      if (command.kind === 'resume') throw error;
      // For a new start, an answer of the service is a definite refusal: nothing was allocated, and the
      // journal says so, so the entry is never taken for a start that is still owed an answer. Only a
      // failure that does not say whether the request was applied (the service's own storage or an
      // unreadable reply) leaves it open.
      if (
        !(error instanceof LaunchServiceError) ||
        [
          'MONGO_UNAVAILABLE',
          'STORAGE_UNAVAILABLE',
          'INTERNAL_ERROR',
          'INVALID_RESPONSE',
          'MESSAGE_TOO_LARGE',
        ].includes(error.code)
      )
        throw error;
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        value.startRejected = true;
      });
      // #193: the policy names no solve-only model now. The refusal recorded nothing, so the command starts once more
      // without it (`launchOnce`).
      if (
        error.code === 'POLICY_UNAVAILABLE' &&
        namesSolveOnly((request as { routes?: { solveModel?: string }[] }).routes) &&
        !notices.ordinaryOnly
      ) {
        notices.retryOrdinary = session.accountId;
        await ui.line(solveOnlyUnofferedLine(ordinaryName));
        return EXIT.ok;
      }
      // #193 (go-v2.69): the declined run cannot be continued: its target or earlier work changed since, or it is no
      // longer one that may be (the 24-hour window passed, or it was continued already). Nothing was started.
      if (handoff?.fallback && (error.code === 'CONTENT_CONFLICT' || error.code === 'INVALID_TRANSITION')) {
        const line = fallbackFailedLine(
          error.code === 'CONTENT_CONFLICT' ? 'changed' : 'unavailable',
          handoff.fallback.targetNo,
          handoff.fallback.run,
          handoff.fallback.model
        );
        summary({ outcome: 'refused', refusal: { code: error.code, message: line }, next: handoff.fallback.run });
        await ui.line(line);
        return EXIT.connectivity;
      }
      const startSlot = 'slot' in request ? request.slot : undefined;
      const startSlotOption = startSlot === undefined ? '' : ` --slot ${startSlot}`;
      const again = `${name} ${retry()}`;
      if (error.code === 'WORKFLOW_ACTIVE') {
        // Another terminal won this slot. Only a definite rejection permits a fresh invocation.
        if (automatic && span && (span.lostSlots?.size ?? 0) < limit) {
          span.accountId = session.accountId;
          (span.lostSlots ??= new Set()).add(startSlot ?? 1);
          span.retrySlot = true;
          await ui.line('That slot is busy. Checking again…');
          return EXIT.setup;
        }
        // U1b: the account's latest attempt, which `resume` would continue, says why it paused, in plain words,
        // with the same two ways on. A read that fails keeps the general wording.
        const open = await session.service
          .call(
            'latestWorkflow',
            {},
            undefined,
            session.receipt,
            signal,
            startSlot === undefined ? {} : { slot: String(startSlot) }
          )
          .then(
            (reply) => reply.workflow,
            () => null
          );
        const why = open?.status === 'paused' ? pauseWords(open.pauseReason) : null;
        // R2: only when the account's latest workflow was read and has fully ended (its archive complete too) was a
        // re-critique refused because another workflow still owes this result's critique (the attempt's own, queued,
        // running or paused for resume, or another re-critique). Otherwise the general wording points at its own.
        if (
          command.kind === 'recritique' &&
          open &&
          (open.status === 'completed' || open.status === 'closed') &&
          open.archive === 'complete'
        ) {
          await ui.line(
            "This result's critique is still owed by an open workflow (its attempt's own, or another re-critique). Nothing was started; try again once that workflow ends."
          );
          return EXIT.setup;
        }
        if (command.kind === 'go' || command.kind === 'run') {
          // Only the machine that started the open attempt holds what `resume` needs to continue it.
          const here = open
            ? await session.journal.entry(session.accountId, open.invocationId).then(
                (entry) => entry !== null,
                () => null
              )
            : null;
          // A lapsed lease is the machine running the attempt, which need not be this one.
          const paused =
            open?.status === 'paused' && open.pauseReason === 'lease_expired'
              ? 'the machine running it stopped reporting to the service before the attempt finished.'
              : why;
          const lines = openAttemptLines(name, startSlot, paused, !guestResearch, here);
          summary({ message: lines[0]!, next: here ? `${name} resume${startSlotOption}` : null });
          for (const line of lines) await ui.line(line);
          return EXIT.setup;
        }
        await ui.line(
          why
            ? `Another attempt is paused: ${why} Your work is saved: run ${name} resume${startSlotOption} to continue it, or ${name} close${startSlotOption} to end it.`
            : `Another attempt is still open. Run ${name} resume${startSlotOption} to continue it or ${name} close${startSlotOption} to discard it.`
        );
        return EXIT.setup;
      }
      if (nonInteractiveClosed(error)) return closedToNonInteractive(error);
      // go-v2.78: the service offers numbered slots only to its configured owner, an admin, up to its ceiling.
      // A refusal with the service's own reason (a blocked address, prelaunch access) keeps its words below.
      if (
        error.code === 'FORBIDDEN' &&
        error.retryAfterSeconds == null &&
        serviceWords(error) === null &&
        startSlot !== undefined &&
        (command.kind === 'go' || command.kind === 'run')
      ) {
        const line = slotRefusedLine(startSlot);
        summary({ outcome: 'refused', refusal: { code: error.code, message: line }, next: null });
        await ui.line(line);
        return EXIT.setup;
      }
      if (command.kind === 'recritique' && error.code === 'FORBIDDEN' && error.retryAfterSeconds == null) {
        await ui.line('Re-critique is for admins, and this account is not one. Nothing was started.');
        return EXIT.setup;
      }
      if (command.kind === 'recritique' && error.code === 'INVALID_TRANSITION') {
        await ui.line(
          'This result cannot be re-critiqued. Only the current revision of a result that needs a critique, has a research snapshot and has no standing review can be, and its run must not be hidden. Nothing was started.'
        );
        return EXIT.usage;
      }
      if (error.code === 'SETUP_REQUIRED') {
        // The service never broadens a selection or replaces a provider: with no selected work type or
        // field still available, a default provider that is gone, or a one-off selection that stopped being
        // available as it was sent, it starts nothing. Which of them it was, the answer does not say.
        await ui.line(
          `Nothing was started: part of your selection (work types, fields or the default provider) is no longer available. Run ${name} setup to choose again.`
        );
        return EXIT.setup;
      }
      if (['AUTH_EXPIRED', 'AUTH_REVOKED', 'AUTH_REQUIRED'].includes(error.code)) {
        await ui.line(`Your session has ended, so nothing was started. Run ${name} login, then ${again} again.`);
        return EXIT.setup;
      }
      // E2 (go-v2.31): `target` is admin-only; a participant is pointed at GO in one plain line. `run` is open to
      // every participant since go-v2.39 (HW1), so its refusals keep the service's own words.
      if (error.code === 'FORBIDDEN' && error.retryAfterSeconds == null && !handoff && command.kind === 'target') {
        await ui.line(`This command isn't available yet. Use ${name} go (or ${name} go --choose to pick a candidate).`);
        return EXIT.setup;
      }
      const said = serviceWords(error);
      // go-v2.54 (#164): refused before or during a maintenance window; nothing was allocated.
      const down = maintenanceRefusal(error);
      if (down) {
        await ui.line(`${down} Nothing was started.`);
        return EXIT.connectivity;
      }
      // #189 (go-v2.58): the service is the authority on which subfields exist; one it does not know starts nothing.
      const unknownSubfields =
        error.code === 'BAD_REQUEST' &&
        !!(request as { scouting?: { subfields?: unknown[] } | null }).scouting?.subfields?.length &&
        /^unknown subfields?:/iu.exec(error.serverMessage ?? '');
      if (unknownSubfields) {
        const named = (error.serverMessage ?? '')
          .slice(unknownSubfields[0].length)
          .trim()
          .replace(/[.\s]+$/u, '');
        await ui.line(
          `Not an available subfield: ${sanitizeTerminalText(named, { maxLength: 400 })}. Nothing was started. A subfield is spelled <field>.<subfield>, as on the ColdHarvest homepage, for example mathematics.combinatorics.`
        );
        return EXIT.usage;
      }
      // go-v2.46: a hint the service cannot keep (past the author's retained storage) is the participant's to change.
      if (error.code === 'BODY_TOO_LARGE' && (request as { hint?: unknown }).hint) {
        await ui.line(
          `${said ?? 'The service could not accept this hint.'} Nothing was started. Run it again with a shorter hint, or without one.`
        );
        return EXIT.usage;
      }
      // #164: the request ID is said first, so what to do stays the last line.
      if (error.requestId) await ui.line(`Request ID: ${error.requestId}`);
      await ui.line(
        error.code === 'RATE_LIMITED'
          ? // #156 (go-v2.25 12, C2–C4 2): a throttled start says when to try again, as any refused budget does.
            `${said ?? 'The ColdHarvest service is limiting requests from this client.'} Nothing was started. Try again in ${waitWords(error.retryAfterSeconds ?? 60)}.`
          : error.code === 'FORBIDDEN'
            ? // The service decides who may run an admin collection; the cached capability flag never does.
              `${said ?? (runless(command.kind) ? 'The service did not authorize this admin operation.' : `The service did not authorize this ${releaseBuild ? '' : 'local '}request.`)} Nothing was started.`
            : said
              ? `The start was rejected (${error.code}): ${said} Nothing was started.`
              : `The start was rejected (${error.code}); it authorized no new workflow and nothing was started.`
      );
      return EXIT.connectivity;
    }
  };
  // Progress is written in order, one item at a time. The chain never rejects: display decides nothing about
  // the run, and a failed or cancelled display must not end the process while providers are being stopped
  // and their work delivered.
  let nextAsked = false;
  let settled: Promise<unknown> = Promise.resolve();
  const show = (work: () => Promise<unknown>) => (settled = settled.then(work).catch(() => {}));
  const say = (text: string) => show(() => ui.line(text));
  /** The echo of a target description, exactly as it is about to be sent (bounded display, hidden characters shown). */
  const submitted = async (text: string) => {
    for (const line of submittedLines(text))
      await (line.exact ? ui.exact(line.text) : ui.line(line.text, Number.MAX_SAFE_INTEGER));
  };
  /** Provider receipts this command could not deliver, by task: they are retained on this machine. */
  const undelivered = new Map<string, string>();
  const reported = new Set<string>();
  /** #192: the providers whose solve ran without computation in this command, for the end card. */
  const computationOff = new Set<string>();
  // #193: the solves the model's safety check refused in this command, by task, said on the end card with the target.
  const solveRefusals = new Map<string, { model: string; category: string | null }>();
  // #193 (go-v2.71): whether this attempt started with Opus 5.6 as one lane beside another provider's, and the lanes
  // it declined in this command (for the card and `--json`, which reports them however the command ends).
  let runFallback: ExecutionProfile['model'] | undefined;
  let laneStart = false;
  const laneRefusals: LaneRefusal[] = [];
  // The model each task of this command ran on, as its events name it (the workflow's task headers name none).
  const taskModels = new Map<string, { provider: string; modelId: string }>();
  // #193 (go-v2.69): what this machine knows of the account's solve-only route, once the account is settled: the model
  // its ordinary Claude route runs, and whether a run Opus 5.6 declined continues on it.
  let ordinaryName = ordinaryModelName(undefined);
  let fallbackOn = true;
  // #193: the candidate a GO hands to a run on the ordinary route, because Opus 5.6 declined it here earlier.
  let declinedSwitch: number | null = null;
  /** #193: the catalog number of a workflow's target: as its GO ranked it, or as the run named it. */
  const catalogNumberOf = (workflow: LaunchWorkflow): number | null => {
    const versionId = workflow.selection?.targetVersionId;
    const rank = versionId
      ? workflow.ranked?.candidates.find((candidate) => candidate.targetVersionId === versionId)?.rank
      : undefined;
    const titled = rank === undefined ? undefined : workflow.candidateTitles?.find((t) => t.rank === rank)?.targetNo;
    return titled ?? (command.kind === 'run' && typeof command.target === 'number' ? command.target : null);
  };
  const progress = new GoProgress(ui);
  // go-v2.53 (#162): each part's usual duration, said once as its step opens (the reader is set once the session is
  // known; a screen shown in the candidates' list opens no step and says nothing). A role every enabled provider runs
  // side by side is one step, so it is given the pooled figure, whichever lane opens it.
  const pooledRoles = new Set(['novelty', 'quick_screen', 'solve_preparation', 'solve', 'critique']);
  // Client #41: the newest progress of each running session not yet shown, by role, provider and session generation
  // (each run or correction of a lane starts a new generation, so a correction never inherits an older display).
  const liveProgress = new Map<string, LiveProgress>();
  const generations = new Map<string, number>();
  let revealed = '';
  // The target shown as a short card: its full statement is in target.md, or printed when the command ends without
  // a results folder, however it ends (#92 B2).
  let shortCard: z.infer<typeof targetCardSchema> | null = null;
  let folderWritten = false;
  let statementShown = false;
  const showStatement = async () => {
    if (!shortCard || folderWritten || statementShown) return;
    statementShown = true;
    for (const line of [
      { text: 'The selected target, as no results folder holds its target.md:' },
      ...targetCardLines(shortCard),
    ])
      await (line.exact ? ui.exact(line.text) : ui.line(line.text, Number.MAX_SAFE_INTEGER));
  };
  let reveal: ((workflow: LaunchWorkflow) => Promise<void>) | null = null;
  const present = async (event: DriverEvent) => {
    if (event.kind === 'workflow') {
      // R5 and #92 B2: the ranked candidates of this search cycle, screened one at a time in a live list. The
      // list collapses before the selected target is shown.
      show(() => progress.workflow(event.workflow));
      // The selected target is shown as soon as the service reveals it, once per command.
      const card = event.workflow.targetCard;
      if (card && card.sha256 !== revealed && reveal) {
        revealed = card.sha256;
        const display = reveal;
        show(() => display(event.workflow));
      }
      return;
    }
    if (event.kind === 'undeliverable') {
      // Only a receipt the journal names is called retained.
      if (event.retained) undelivered.set(event.taskId, event.reason);
      // Said once per command, however many times the attempt is looked at again.
      const key = `${event.taskId}\0${event.reason}\0${event.retained}`;
      if (reported.has(key)) return;
      reported.add(key);
      return void say(
        event.retained
          ? `A retained provider receipt could not be delivered (${event.reason}). It stays on this machine.`
          : `The local record of a provider call could not be used (${event.reason}). Whether it left a receipt is not known.`
      );
    }
    // #164: said the moment the lease ends, not once the providers still running have finished.
    if (event.kind === 'contact')
      return void say(
        event.end === 'unreachable'
          ? 'Lost contact with the service. Provider work on this machine carries on; its results are kept and delivered once the service answers again.'
          : event.end === 'lease_lost'
            ? 'The service no longer holds this attempt for this command. Provider work on this machine carries on; its results are kept.'
            : 'Your sign-in ended. Provider work on this machine carries on; its results are kept.'
      );
    const who = `${providerNames[event.task.profile.model.provider] ?? event.task.profile.model.provider} ${roleNames[event.task.profile.role]}`;
    const { role, model } = event.task.profile;
    taskModels.set(event.task.id, { provider: model.provider, modelId: model.modelId });
    if (event.kind === 'time_limit_final')
      return void say(`${who}: time limit reached, and this attempt has no extensions left.`);
    if (event.kind === 'task') {
      if (event.event.kind === 'provider-diagnostic') {
        const detail = sanitizeTerminalText(event.event.detail, { maxLength: 300 });
        const key = `${event.task.id}\0provider-diagnostic\0${detail}`;
        if (detail && !reported.has(key)) {
          reported.add(key);
          const mode = model.mode === 'api_key' ? 'API key' : model.mode;
          say(`${who} · ${sanitizeTerminalText(model.modelId)} (${mode}) · ${detail}`);
          // #192: there is no version gate, but a refusal from a harness older than the supported version names the
          // update, once per harness.
          const provider = model.provider === 'openai' || model.provider === 'anthropic' ? model.provider : null;
          const ran = provider && new RegExp(`^${harnesses[provider].name} (\\S+): `, 'u').exec(detail)?.[1];
          if (
            provider &&
            ran &&
            olderThan(ran, harnesses[provider].minimum) &&
            !reported.has(`outdated\0${provider}`)
          ) {
            reported.add(`outdated\0${provider}`);
            say(
              `${harnesses[provider].name} ${ran} is older than the supported version, ${harnesses[provider].minimum}, which may be why. To update it: ${shown(installArgv(provider))}`
            );
          }
        }
        return;
      }
      // #192: a solve the host cannot sandbox runs without computation, said once per task.
      if (event.event.kind === 'computation') {
        const key = `${event.task.id}\0computation`;
        if (!reported.has(key)) {
          reported.add(key);
          computationOff.add(model.provider);
          const detail = event.event.detail ? sanitizeTerminalText(event.event.detail, { maxLength: 200 }) : '';
          say(
            `${who} · runs without computation: this machine cannot start the computation sandbox` +
              (detail ? ` (${detail})` : '') +
              '. The sandbox is never skipped; the run records no computation.'
          );
        }
        return;
      }
      // go-v2.14 (#93): the scout's step is named for what it ranks, and a fallback search says why.
      if (event.event.kind === 'source') {
        const source = event.event.source;
        show(() => progress.source(source));
        return;
      }
      // #179 W8o: a computing session that runs without its memory limit, said once per run with why.
      if (event.event.kind === 'provider' && event.event.event.kind === 'memory') {
        if (!reported.has('memory')) {
          reported.add('memory');
          say(`${who} · ${memoryScopeNotice(event.event.event.failure)}`);
        }
        return;
      }
      // Client #41: what a running provider is doing, in its lane and the line under the lanes. Display only.
      if (event.event.kind === 'provider' && event.event.event.kind === 'progress') {
        // At most one display of a lane's progress waits at a time: a slow terminal sees the latest, not a backlog.
        const key = `${role}\0${model.provider}\0${generations.get(`${role}\0${model.provider}`) ?? 0}`;
        const queued = liveProgress.has(key);
        liveProgress.set(key, event.event.event.progress);
        if (!queued)
          show(async () => {
            const latest = liveProgress.get(key);
            liveProgress.delete(key);
            if (latest) await progress.live(role, model.provider, latest);
          });
        return;
      }
      // #92 B2: a running task is a lane of its phase's live step. R1c/R1d: a refusal is said when the task is
      // delivered; here the lane only shows that a correction was requested.
      if (event.event.kind === 'phase' && (event.event.phase === 'running' || event.event.phase === 'repairing')) {
        const repairing = event.event.phase === 'repairing';
        const lane = `${role}\0${model.provider}`;
        generations.set(lane, (generations.get(lane) ?? 0) + 1);
        show(async () =>
          progress.running(
            role,
            model.provider,
            repairing,
            repairing || !stageEstimates
              ? null
              : await stageEstimates.line(
                  role,
                  pooledRoles.has(role) ? null : { provider: model.provider, model: model.modelId }
                )
          )
        );
      }
      // #156 F–I 3: a lane delivering its results is not described as still working.
      if (event.event.kind === 'phase' && event.event.phase === 'delivering')
        show(() => progress.delivering(role, model.provider));
      return;
    }
    const { result } = event;
    // #92 B2: the tokens a task used stay in its delivered observation and the usage ledger, not on screen.
    show(() =>
      progress.delivered(role, model.provider, result.delivered === 'complete', result.disposition === 'evidence_only')
    );
    if (result.delivered === 'complete') {
      if (result.preAttempt && result.preAttempt !== 'recorded')
        say(`${who}: the rating given before the attempt was not recorded (${preAttemptText[result.preAttempt]}).`);
      // go-v2.64 (run 50): an explicit run is told of a known result its preparation found, and goes on without a
      // question. A GO's run closes on it instead, and its end card says so.
      const known = result.knownResult;
      if (known && result.disposition === 'adopted' && result.workflow.command !== 'go')
        say(
          `${who}: found a known result that may already settle this target as stated: ${sanitizeTerminalText(known.title ?? known.url, { maxLength: 300 })}, ${sanitizeTerminalText(known.locator, { maxLength: 200 })}. The run goes on.`
        );
    } else {
      if (result.refusal) {
        if (!runFallback && role === 'solve' && result.disposition === 'adopted') {
          solveRefusals.set(event.task.id, { model: model.modelId, category: result.refusal.category });
        }
        // #193 (go-v2.71): Opus 5.6's lane beside another provider's (one the accepted plan kept): only that lane ends,
        // and the run goes on. The other lane is said to continue only while it has not ended.
        const other =
          laneStart && role === 'solve' && model.modelId === solveOnlyModel && result.disposition === 'adopted'
            ? result.workflow.tasks.flatMap((task) => {
                const ran = taskModels.get(task.id);
                return (task.role === 'solve' || task.role === 'solve_preparation') &&
                  ran &&
                  ran.provider !== model.provider
                  ? [{ task, modelId: ran.modelId }]
                  : [];
              })
            : [];
        if (other.length) {
          laneRefusals.push({ provider: model.provider, model: model.modelId, category: result.refusal.category });
          summary({ laneRefusals: [...laneRefusals] });
          const solve = other.filter(({ task }) => task.role === 'solve').at(-1);
          const ended = solve
            ? solve.task.state === 'returned' || solve.task.state === 'failed' || solve.task.state === 'closed'
            : other.every(({ task }) => task.state === 'failed' || task.state === 'closed');
          say(
            laneDeclinedLine(
              catalogNumberOf(result.workflow),
              result.refusal.category,
              ended ? null : modelDisplayName((solve ?? other.at(-1)!).modelId)
            )
          );
        } else
          say(
            `${who}: stopped: ${sanitizeTerminalText(modelDisplayName(model.modelId), { maxLength: 60 })}'s safety check refused it.`
          );
      } else say(`${who}: stopped (${result.settlement?.cause ?? 'unknown'}).`);
      // R1d: the validation message, as schema paths and rule names only.
      if (result.issues.length) say(`${who}: the output was refused: ${issueText(result.issues)}`);
    }
    if (result.diagnosticStop)
      say(
        result.diagnosticStop === 'cleanup_unconfirmed'
          ? `${who}: the diagnostic guard could not confirm that every child stopped. The solve was stopped.`
          : `${who}: the diagnostic guard observed scratch above the hard allowance. The solve was stopped.`
      );
    if (result.emptyCommandStop)
      say(`${who}: it ran ${emptyCommandStop}, so it was stopped. The files it made are kept.`);
    for (const line of crossingLines(
      result.observation.crossings,
      event.task.profile,
      result.largestScratchFile,
      result.capacityStop
    ))
      say(`${who}: ${line}`);
  };
  /** Acts on a driver stop. Returns an exit code, or null to drive again. */
  const handle = async (
    stop: DriverStop,
    decide: { session: LaunchSession; clientVersion: string },
    transfer: LaunchTransfer,
    signal: AbortSignal,
    /** #164: the command waited for the service to answer again, and it did not. */
    waited = false,
    /** #179: the finished run's wrap-up, run once its results are saved and before its card. */
    wrapUp?: (write: boolean) => Promise<void>
  ): Promise<number | null> => {
    // #179: a stop of a started attempt is said in `go --json`'s summary as its end card would say it: open (or
    // ended), with its target, stages and lanes, never as setup that started nothing. The stops that print the end
    // card, an interrupt, and those the command goes on from report themselves, once. The reads are bounded as the
    // solver names are. A service that cannot be reached, or a sign-in it ended, is not read from: the target is
    // then the card this machine already holds, and the lanes (read from the service) are not listed.
    let reported = false;
    const reportStarted = async () => {
      if (!options.summary || reported) return;
      reported = true;
      const reads = stop.kind !== 'lease' || stop.end.reason === 'lease_lost';
      const lookup = AbortSignal.any([signal, AbortSignal.timeout(solverNameBoundMs)]);
      const ref = stop.workflow.targetCard;
      const card = !ref
        ? null
        : reads
          ? await transfer.json(ref, targetCardSchema, lookup).catch(() => null)
          : await transfer.heldJson(ref, targetCardSchema);
      summary(
        startedParts(
          stop.workflow,
          card,
          reads ? await summaryLanes(stop.workflow, { session: decide.session, signal: lookup }) : []
        )
      );
    };
    const later = async (what: string) => {
      await reportStarted();
      // #192 (W5): an answer only a person gives (continue an exhausted search, or settle uncertain work).
      summary({ outcome: 'waiting_for_decision', next: `${name} resume${slotOption}` });
      await ui.line(`${what} Run ${name} resume${slotOption} in an interactive terminal to decide.`);
      return EXIT.ok;
    };
    const busy = async () => {
      await reportStarted();
      await ui.line(
        `This work is active elsewhere (another run, or the target is held by another attempt). Try ${name} resume${slotOption} shortly.`
      );
      summary({ next: `${name} resume${slotOption}` });
      return EXIT.setup;
    };
    if (!['finished', 'archive', 'interrupted', 'decision', 'decision_refused', 'switch'].includes(stop.kind))
      await reportStarted();
    switch (stop.kind) {
      case 'retained_only': {
        await ui.line(
          stop.delivered ? 'Saved provider receipts were delivered.' : 'No saved provider receipt was delivered.'
        );
        const ended = ['completed', 'closed'].includes(stop.workflow.status);
        const exportToLinux = solveHost || folderBlockedResume;
        const recovery = retainedOnlyRecovery(name, slotOption, ended, exportToLinux, stop.workflow.id);
        await ui.line(recovery.line);
        summary({ ...(ended ? {} : { message: recovery.line }), next: recovery.next });
        return ended ? EXIT.ok : EXIT.setup;
      }
      case 'finished': {
        const next = await results(stop.workflow, { session: decide.session, transfer, signal }, wrapUp, 'finished');
        // #156 (B4): a GO closed for another candidate whose run was never started (its close reply was lost, or the
        // command was interrupted) says how to start it.
        // Only a close the service acknowledged for that choice says so; a GO closed otherwise reports as itself.
        const chosen = await decide.session.entry().then(
          (value) =>
            value.operations.some(
              (operation) =>
                operation.operation === 'closeAttempt' &&
                operation.state === 'acknowledged' &&
                switchReasons.includes((operation.body as { reason?: string }).reason ?? '')
            )
              ? value.switchTo
              : undefined,
          () => undefined
        );
        if (chosen !== undefined && stop.workflow.status === 'closed') {
          await ui.outro(
            `This attempt was closed for CH-${chosen}. Next: ${name} run CH-${chosen}${slotOption}${keepProviders('run', await attemptNarrowedTo(stop.workflow, { transfer, signal }))}${checkOptions} to start it.`
          );
          return EXIT.ok;
        }
        if (next) await ui.outro(next);
        return EXIT.ok;
      }
      case 'interrupted': {
        // Only what the service acknowledged and what the journal names is claimed.
        const { workflow: at } = stop;
        const unconfirmed =
          'The service did not confirm the state of the attempt; it may stay active until its lease lapses.';
        const state = !stop.confirmed
          ? unconfirmed
          : ['completed', 'closed'].includes(at.status)
            ? 'The attempt had already ended.'
            : at.lease
              ? // A lease still shown for this very worker was not given back, whatever the local clock says.
                at.lease.workerId === decide.session.workerId
                ? unconfirmed
                : 'The attempt is running under another run of this account, which this command did not stop.'
              : at.status === 'paused'
                ? 'The attempt is paused.'
                : at.status === 'active'
                  ? 'No run holds the attempt now.'
                  : 'The attempt is waiting for your decision.';
        const kept = [
          ...(stop.retained
            ? [
                `${stop.retained} provider receipt${stop.retained === 1 ? ' is' : 's are'} retained on this machine and not yet delivered.`,
              ]
            : []),
          ...(stop.unresolved
            ? [
                `${stop.unresolved} provider call${stop.unresolved === 1 ? ' has' : 's have'} no known outcome on this machine.`,
              ]
            : []),
        ];
        // U1b (go-v2.33): the plain case, a paused attempt with everything delivered, is one line.
        if (!kept.length && stop.confirmed && at.status === 'paused' && !at.lease) {
          await ui.line(
            `Stopped. Your work is saved: run ${name} resume${slotOption} to continue, or ${name} close${slotOption} to end it.`
          );
          return EXIT.interrupted;
        }
        await ui.line(
          [
            'Interrupted.',
            ...(kept.length ? kept : ['Completed work was delivered.']),
            state,
            `Run ${name} resume${slotOption} to continue.`,
          ].join(' ')
        );
        return EXIT.interrupted;
      }
      case 'lease':
        if (stop.end.reason === 'authentication') {
          // The session ended; a provider that was running finished, and its output is retained.
          const ended = `Your sign-in ended. Finished provider work is saved on this machine. Run ${name} login, then ${name} resume${slotOption}: it delivers that work and continues, and nothing is redone or paid for twice.`;
          await ui.line(ended);
          summary({ message: ended, next: `${name} login` });
          return EXIT.setup;
        }
        const lost = heldElsewhere(stop.workflow, decide.session.workerId)
          ? `This attempt is now held by another ${name} command, which carries it on. Finished provider work from this one is saved on this machine; once the other command ends, run ${name} resume${slotOption} to deliver it.`
          : `${waited ? 'The service is still not answering.' : stop.end.reason === 'unreachable' ? 'Lost contact with the service.' : 'The service no longer holds this attempt for this command.'} Finished provider work is saved on this machine. Run ${name} resume${slotOption}${stop.end.reason === 'unreachable' ? ' once it is back' : ''}: it delivers that work and continues, and nothing is redone or paid for twice.`;
        await ui.line(lost);
        summary({ message: lost, next: `${name} resume${slotOption}` });
        return EXIT.connectivity;
      case 'busy':
        if (stop.refused)
          await ui.line(
            'An earlier choice was not applied because this work is active elsewhere. You will be asked again.'
          );
        return busy();
      case 'archive': {
        await results(stop.workflow, { session: decide.session, transfer, signal });
        const undelivered = `Some retained evidence is still undelivered. Restore any unreadable retained files, then run ${name} resume${slotOption} where the original uploads are held.`;
        await ui.line(undelivered);
        // #192 (W5): delivering the evidence comes before anything the end card suggests.
        summary({ message: undelivered, next: `${name} resume${slotOption}` });
        return EXIT.setup;
      }
      case 'waiting':
        await ui.line(`Nothing is runnable here and the service has not moved. Run ${name} resume${slotOption} later.`);
        // #192 (W5): the attempt is still open, however the command exits.
        summary({ outcome: 'open', next: `${name} resume${slotOption}` });
        return EXIT.ok;
      case 'usage_exhausted':
      case 'usage_wait': {
        // A simultaneous time limit gets an extra session on the same resume. Do not repeat the command per lane.
        // Only when this run was held, not another one this command took up before it.
        const last = options.paidCredits?.held;
        const credits =
          stop.kind === 'usage_exhausted' && last && last.invocationId === runningInvocation ? last : null;
        const rows =
          stop.kind === 'usage_wait'
            ? [usageWaitLine(stop.waiting, name, Date.now(), undefined, slotOption)]
            : [
                // Without an answer from Codex nothing says that its limit was reached.
                ...stop.stops
                  .filter((usage) => !(credits?.unread && usage.provider === 'openai' && usage.resetsAt === null))
                  .map((usage) => usageStopLine(usage)),
                ...(stop.time ?? []).map(
                  (limit) =>
                    `A solve also reached its time limit after ${remaining(limit.elapsedMs)}. It gets one more session (up to ${remaining(limit.deadlineMs)}) when the attempt resumes.`
                ),
              ];
        if (credits) rows.push(creditsHeldLine(credits.unread));
        await ui.card({ compact: true, title: 'Paused · Work saved', tone: 'warning', rows });
        summary({ outcome: 'open', next: `${name} resume${slotOption}` });
        await ui.outro({
          label:
            stop.kind === 'usage_exhausted' && stop.stops.some((usage) => usage.mode === 'api_key')
              ? 'Continue when all providers have access again'
              : 'Continue after the usage limit resets',
          command: `${name} resume${slotOption}`,
        });
        return stop.kind === 'usage_wait' ? EXIT.ok : EXIT.setup;
      }
      case 'time_limit':
        // U1b (go-v2.33): another session is held for `resume`; what the stopped one kept is carried into it.
        for (const limit of stop.stops) await ui.line(timeLimitLine(limit, name, slotOption), Number.MAX_SAFE_INTEGER);
        summary({ outcome: 'open', next: `${name} resume${slotOption}` });
        return EXIT.setup;
      case 'limit_paused':
        // #164: what was kept is delivered; the limit reached before the service went away is the participant's.
        await ui.line(
          `This attempt paused while the service was away: ${pauseWords(stop.reason)} Your work is saved: run ${name} resume${slotOption} to continue.`,
          Number.MAX_SAFE_INTEGER
        );
        summary({ outcome: 'open', next: `${name} resume${slotOption}` });
        return EXIT.setup;
      case 'blocked': {
        const blocked = `A task cannot continue on this machine (${stop.detail ?? stop.reason}). Fix it, then run ${name} resume${slotOption}`;
        await ui.line(blocked);
        // #192 (W5): the attempt was started and stays open; the summary says what to fix.
        summary({ outcome: 'open', message: blocked, next: `${name} resume${slotOption}` });
        return EXIT.setup;
      }
      case 'decision_refused':
        await ui.line('An earlier choice could not be applied because the attempt had moved on. Please choose again.');
        return null;
      case 'switch': {
        // #157: nothing after the ranking was dispatched. The attempt is closed, and the command goes on with the chosen one.
        const screen = nextUp(stop.workflow)?.task;
        if (!screen) {
          await ui.line(
            `The attempt moved on before it could be closed. Run ${name} resume${slotOption} to continue it.`
          );
          await reportStarted();
          summary({ next: `${name} resume${slotOption}` });
          return EXIT.setup;
        }
        // #156 (B4): the choice is saved before the close is sent: had its reply been lost, `resume` still names it.
        let target = await decide.session.claimSwitch(stop.targetNo);
        // #193: a candidate Opus 5.6 declined here earlier goes to a run on the ordinary route, not the participant's choice.
        const declinedHere = declinedSwitch === stop.targetNo && target === stop.targetNo;
        // The close names the screen as undispatched: had another worker dispatched it since the lease was given
        // back, the service refuses the close and that work is not abandoned.
        let closed: LaunchWorkflow;
        try {
          ({ workflow: closed } = await decisions.closeAttempt(
            decide,
            { id: screen.id, execution: null },
            declinedHere ? 'solve_model_declined' : 'participant_chose_another_candidate',
            signal
          ));
        } catch (error) {
          if (
            !(error instanceof LaunchServiceError) ||
            !['CONTENT_CONFLICT', 'LEASE_LOST', 'WORKFLOW_ACTIVE', 'REVISION_CONFLICT'].includes(error.code)
          )
            throw error;
          // Not closed: the choice no longer stands, so `resume` continues the GO itself.
          await decide.session.note({ switchTo: undefined }).catch(() => {});
          await ui.line(
            `The attempt moved on before it could be closed, so CH-${target} was not started. Run ${name} resume${slotOption} to continue it.`
          );
          await reportStarted();
          summary({ next: `${name} resume${slotOption}` });
          return EXIT.setup;
        }
        const closedEntry = await decide.session.entry();
        const destination = closedEntry.destination;
        // The choice the journaled close was made for: another command closing this GO at the same time may have made it.
        if (closedEntry.switchTo !== undefined && closedEntry.switchTo !== target) target = closedEntry.switchTo;
        if (target !== stop.targetNo)
          await ui.line(`This attempt was already being closed for CH-${target}, chosen by another command.`);
        // #156 (B4): the closed GO reports what it did and cost (its scout's usage, its row in the run index) before
        // the run that replaces it starts. Display only: the switch goes on whatever it shows.
        await results(closed, { session: decide.session, transfer, signal }).catch(() => {});
        // #156 (B4): `resume` reconciles only this attempt; the run on the chosen candidate is the participant's to
        // start, with its own allowances and the account's current routes.
        if (command.kind === 'resume') {
          await ui.outro(
            `Closed this attempt before any work on its candidate. Next: ${name} run CH-${target}${slotOption}${keepProviders('run', await attemptNarrowedTo(closed, { transfer, signal }))}${checkOptions} to start it.`
          );
          return signal.aborted ? EXIT.interrupted : EXIT.ok;
        }
        await ui.line(
          declinedHere
            ? `Closed this attempt before any work on its candidate. Starting CH-${target} on ${ordinaryName} instead.`
            : `Closed this attempt before any work on its candidate. Starting CH-${target} instead.`
        );
        // An interrupt after the close starts nothing new; the handoff is published only once it is complete.
        if (signal.aborted) {
          await ui.line(
            `Interrupted: CH-${target} was not started. Run ${name} run CH-${target}${slotOption}${keepProviders('run')}${checkOptions} to start it.`
          );
          return EXIT.interrupted;
        }
        Object.assign(next, {
          run: target,
          accountId: decide.session.accountId,
          destination,
          ...(declinedHere && { declinedSkip: true }),
        });
        return EXIT.ok;
      }
      case 'decision':
        break;
    }
    try {
      const next = await takeDecision(stop, decide, transfer, signal, later);
      // Only a refusal that keeps repeating ends the command: an applied choice starts the count again.
      if (next === null) refusedChoices = 0;
      return next;
    } catch (error) {
      // The service refused the choice for good (the attempt moved while the participant was deciding). The
      // attempt is looked at again, which also gives back a lease the choice had taken; a refusal that
      // keeps repeating ends the command instead of asking for ever.
      if (!(error instanceof LaunchServiceError) || !settlingRefusals.includes(error.code)) throw error;
      // Refused only because the work is active elsewhere: asking again could not succeed either.
      if (error.code === 'WORKFLOW_ACTIVE') {
        await ui.line('That choice was not applied because this work is active elsewhere. You will be asked again.');
        // The choice may have taken the lease again before it was refused: the command ends here, so it is
        // given back now, or the next command would be refused until it lapsed.
        await giveBackLease(decide.session, 'participant_decision').catch(() => {});
        return busy();
      }
      if (++refusedChoices > 2) throw error;
      await ui.line(`That choice could not be applied (${error.code}). Looking at the attempt again.`);
      return null;
    }
  };
  let refusedChoices = 0;
  const takeDecision = async (
    stop: Extract<DriverStop, { kind: 'decision' }>,
    decide: { session: LaunchSession; clientVersion: string },
    transfer: LaunchTransfer,
    signal: AbortSignal,
    later: (what: string) => Promise<number>
  ): Promise<number | null> => {
    const { workflow } = stop;
    if (stop.decision === 'continue_search') {
      await ui.line(
        `The search used its ${workflow.cycles.allowed} authorized cycles without a target that passed screening.`
      );
      const answer = await prompts.continueSearch(signal);
      if (answer === null) return later('The search is waiting for your decision.');
      if (answer) {
        await decisions.continueSearch(decide, signal);
        return null;
      }
      // Ending the search closes the attempt: the contract has no other end for a search that found no
      // target, and an attempt left waiting would refuse every new start. The closure names the attempt's
      // newest task; nothing of it is in flight while the search waits.
      const last = workflow.tasks.at(-1);
      if (!last) return later('The search is waiting for your decision.');
      await decisions.closeAttempt(decide, await decide.session.task(last.id, signal), 'search_stopped', signal);
      return null;
    }
    if (stop.decision === 'confirm_target') {
      if (!workflow.proposal) return later('The target is waiting for your decision.');
      const proposal = await transfer.json(workflow.proposal.output, proposalSchema, signal);
      const { output } = proposal;
      // The catalog the resolver was shown says whether a chosen entry is completed (display only).
      const resolver = workflow.tasks.filter((header) => header.role === 'target_resolution').at(-1);
      const offered = resolver
        ? await decide.session
            .task(resolver.id, signal)
            .then((task) => transfer.json(task.instructions, taskInstructionsSchema, signal))
            .then((instructions) => z.object({ offeredTargets: catalogTargetsSchema }).parse(instructions.context))
            .then((context) => context.offeredTargets)
            .catch((error) => {
              if (signal.aborted) throw error;
              return null;
            })
        : null;
      // Without the catalog the resolver was shown, a chosen entry may still be one this completes: said plainly.
      if (offered === null && output.catalogChoice !== null)
        await ui.line(
          "The chosen catalog entry's readiness could not be read: if it is not ready for a solve, confirming adds what follows as its next version."
        );
      // Yes binds the whole proposal by digest: every field of it is shown first, exactly and in full.
      for (const line of launchProposalLines(output, offered ?? []))
        await (line.exact ? ui.exact(line.text) : ui.line(line.text, Number.MAX_SAFE_INTEGER));
      // E2 (go-v2.30): the catalog target the proposal chose was tried before; the question stays the same.
      for (const text of warningTexts(workflow)) await ui.line(text, Number.MAX_SAFE_INTEGER, true);
      const answer = await prompts.confirmTarget(output.outcome === 'resolved', signal);
      if (answer === null) return later('The target is waiting for your decision.');
      if (answer === 'confirm') await decisions.confirmTarget(decide, proposal, signal);
      else if (answer === 'withdraw') await decisions.withdrawTarget(decide, { proposalId: proposal.id }, signal);
      else {
        // The editor opens on the description the participant typed last, in whatever state its request
        // ended (acknowledged, pending or refused): an edit is never retyped from scratch.
        const text = await prompts.targetText(submittedText(await decide.session.entry()), signal);
        if (text === null) return later('The target is waiting for your decision.');
        await submitted(text);
        await decisions.reviseTarget(decide, proposal.id, text, signal);
      }
      return null;
    }
    if (stop.decision === 'restart_or_withdraw') {
      const failed = workflow.tasks.findLast((task) => task.role === 'target_resolution' && task.state === 'failed');
      await ui.line('The target resolver failed and produced no proposal.');
      const answer = failed ? await prompts.restartOrWithdraw(signal) : null;
      if (!failed || answer === null) return later('The target is waiting for your decision.');
      if (answer === 'restart') await decisions.restartTarget(decide, failed.id, signal);
      else await decisions.withdrawTarget(decide, { taskId: failed.id }, signal);
      return null;
    }
    // U1b (go-v2.33): a plan that can replace them offers to continue instead. A plan that cannot be read is not
    // taken for an older one: the choice waits rather than being narrowed to closing.
    const supported = !prompts.unknownOutcome
      ? false
      : await transfer.json(workflow.plan, invocationPlanSchema, signal).then(
          (plan) => supportsInterruptResume(plan.contractRevision),
          (error: unknown) => {
            if (signal.aborted) throw error;
            return null;
          }
        );
    // U1c: continuing releases every held replacement, so before a provider's stated usage reset it is not offered
    // (`resume --now` offers it anyway); closing stays available.
    const waiting =
      supported && !(command.kind === 'resume' && command.now)
        ? knownUsageReset((await decide.session.entry()).executions, Date.now())
        : null;
    if (waiting)
      await ui.line(
        `Continuing would start work before your ${providerNames[waiting.provider] ?? waiting.provider} usage limit resets (${resetTime(waiting.resetsAt)}): run ${name} resume${slotOption} then to continue, or ${name} resume${slotOption} --now to continue sooner.`
      );
    const replaceable = waiting ? false : supported;
    // reconcile_or_close: a provider call whose outcome is unknown and for which nothing is retained here.
    const uncertain = workflow.tasks.filter((task) => task.state === 'unknown');
    // What this machine holds for them decides what closing costs, so it is said exactly: a receipt that is
    // retained here but could not be delivered is not "nothing".
    const retained = uncertain.filter((task) => undelivered.has(task.id));
    const empty = uncertain.length - retained.length;
    if (empty > 1)
      await ui.line(
        `${empty} provider calls have an unknown outcome and nothing is retained for them on this machine.`
      );
    else if (empty === 1 || !retained.length)
      await ui.line('A provider call has an unknown outcome and nothing is retained for it on this machine.');
    // Closing is not cancelling: the participant is told what may still be happening at the provider.
    if (empty || !retained.length)
      await ui.line(
        `${empty > 1 ? 'These calls' : 'This call'} may still be running or may have been billed without a visible result. Closing stops waiting; it does not cancel or repeat a provider call.`
      );
    for (const task of retained)
      await ui.line(
        `A provider call left a receipt that is retained on this machine but could not be delivered (${undelivered.get(task.id)}). ${replaceable ? 'Closing or continuing' : 'Closing'} gives up adopting what it holds for good; deciding later keeps it.`
      );
    if (replaceable === null)
      return later("The attempt's plan could not be read, so whether it can continue is not known.");
    if (replaceable)
      await ui.line(
        "Continue starts the lost work again in a new session and costs again: it starts from each lost call's accepted input, the lost session's in-session reasoning can't be recovered, and a result it delivers later is kept as evidence only."
      );
    // #164: the lost call may still be running, from a command on another machine that this one cannot see. Said only
    // where the question is asked, naming the answer it offers.
    if (ui.interactive())
      await ui.line(
        `If the original work may still be running (in another terminal or on another machine), choose ${replaceable ? 'Wait' : 'Decide later'}: nothing is changed, and that command tells you when to resume.`
      );
    await ui.line('Closing ends this attempt. A result delivered later is kept as evidence only and changes nothing.');
    const choice = replaceable
      ? await prompts.unknownOutcome!(signal)
      : (await prompts.closeAttempt(signal))
        ? 'close'
        : null;
    const [first] = uncertain;
    if (!choice || !first) {
      if (!ui.interactive()) return later('The attempt is waiting for your decision.');
      await ui.line(
        `Nothing was changed. Once the original work has finished, or if it is not running anywhere, run ${name} resume${slotOption} again to decide.`
      );
      return EXIT.ok;
    }
    if (choice === 'continue') {
      try {
        // The consent is for the calls shown: if they changed while the participant decided, they are asked again.
        const shown = uncertain.map((task) => task.id);
        const waiting = () =>
          ui.line(
            `The service still reports this work as active; trying again for up to ${Math.round(replaceUnknownWait.totalMs / 1000)} seconds…`
          );
        if ((await decisions.replaceUnknown(decide, signal, shown, replaceUnknownWait, waiting)) === 'changed')
          await ui.line('The calls with an unknown outcome changed while you decided. Looking at the attempt again.');
      } catch (error) {
        if (!(error instanceof LaunchServiceError) || error.code !== 'INVALID_TRANSITION') throw error;
        await ui.line('There was nothing left to replace: the attempt has moved on. Looking at it again.');
      }
      return null;
    }
    // One closure ends the whole attempt: it names one uncertain dispatch, and every other open dispatch
    // of the attempt is closed with it.
    await decisions.closeAttempt(decide, await decide.session.task(first.id, signal), 'participant_closed', signal);
    return null;
  };
  const checkStore = () =>
    new RouteCheckStore(routeCheckFile(path.dirname(launchAccountFile(context.env, context.profile))));
  const nativeFor = (root: string) =>
    options.native?.(root) ??
    new SubscriptionExecutor({
      root,
      env: context.env,
      ...(options.paidCredits && { paidCredits: options.paidCredits }),
    });
  const routeName = (route: { provider: string; modelId: string; effort: string }) =>
    `${providerNames[route.provider] ?? route.provider} ${route.modelId} (${route.effort})`;
  /**
   * Runs the route check for a plan and reports each route. `passed` when every route passed (the pass is
   * then recorded), `failed` when a route did not pass, `stopped` when the check did not run to its end for
   * another reason (nothing to check, a limit that is not an amount, the spend limit, unmeasured spend).
   */
  const routeCheck = async (
    plan: z.infer<typeof invocationPlanSchema> | null,
    accountId: string,
    signal: AbortSignal,
    standalone: readonly CheckRoute[] = [],
    roleLabel = 'post-solve novelty',
    /** What the check spent, for a probe that follows it under the same limit. */
    tally?: { spend: number; stopped?: true }
  ): Promise<'passed' | 'failed' | 'stopped'> => {
    const routes = plan ? checkRoutes(planProfiles(plan)) : standalone;
    const apiKeyRoutes = plan ? uncheckedApiKeyRoutes(planProfiles(plan)) : [];
    if (apiKeyRoutes.length) await ui.line('API-key routes skipped: ' + apiKeyRoutes.map(routeName).join(', ') + '.');
    if (!routes.length) {
      await ui.line(
        plan
          ? 'The latest plan has no subscription route that can be checked.'
          : `No ${roleLabel} subscription lanes are available for this account.`
      );
      return 'stopped';
    }
    const limit = checkLimit(context.env);
    if (limit === 'invalid') {
      await ui.line(
        'COLDHARVEST_CHECK_LIMIT_USD is not an amount in dollars (for example 2.50). The route check was not run and no provider was called.'
      );
      return 'stopped';
    }
    const dollars = (microusd: number) => `$${(microusd / 1e6).toFixed(2)}`;
    await ui.line(
      `Route check: ${routes.length} subscription ${routes.length === 1 ? 'route' : 'routes'}, one small task each. ${limit === null ? 'This calls the providers.' : 'Each route must have an enforceable spend bound.'}` +
        (limit === null ? '' : ` Spend limit: ${dollars(limit)} API-equivalent.`)
    );
    const root = path.join(
      path.dirname(launchJournalRoot(context.env, context.profile)),
      'route-checks',
      accountId,
      new Date().toISOString().replaceAll(/[:.]/g, '-'),
      'executions'
    );
    const executor = nativeFor(root);
    const harness: Partial<Record<'openai' | 'anthropic', string>> = {};
    let failed = 0,
      ran = 0,
      spend = 0,
      // Whether every route that ran had its whole spend measured.
      measured = true,
      // Why the check stopped before its last route, if it did.
      stopped: string | null = null;
    if (limit !== null) {
      for (const route of routes) {
        const bound = checkSpendBound(executor, route.provider, route.modelId);
        if (bound === null) stopped ??= unboundedCheckRoute(route.provider);
        await ui.line(
          routeName(route) +
            ' · ' +
            (bound === null
              ? unboundedCheckRoute(route.provider)
              : 'enforceable execution bound ' + dollars(bound) + ' API-equivalent')
        );
      }
    }
    for (const route of routes) {
      if (stopped) break;
      const bound = limit === null ? null : checkSpendBound(executor, route.provider, route.modelId);
      if (limit !== null) {
        if (bound === null || bound > limit - spend) {
          stopped =
            bound === null
              ? unboundedCheckRoute(route.provider)
              : 'the next route requires a guaranteed reservation of ' +
                dollars(bound) +
                ', exceeding the remaining ' +
                dollars(limit - spend);
          break;
        }
      }
      const result = await ui.request(
        `Checking ${routeName(route)} with a ${roleNames[route.role]} task…`,
        'Checked.',
        () => checkRoute(route, executor, signal)
      );
      ran++;
      if (result.harnessVersion) harness[route.provider] = result.harnessVersion;
      spend += result.spend.microusd;
      if (tally) tally.spend = spend;
      if (!result.passed) failed++;
      // #179 W8l: a participant's check says what passed; the amounts are a script's, under its check limit.
      await ui.line(
        `${routeName(route)}: ${result.passed ? 'passed' : `did not pass (${result.failure ?? 'unknown'})`}` +
          (limit === null
            ? ''
            : '; ' +
              (result.spend.measured
                ? `about ${dollars(result.spend.microusd)} API-equivalent`
                : `its spend could not be measured (the usage ledger accounts for ${dollars(result.spend.microusd)} of it)`)) +
          '.'
      );
      // Read before either stop below: the total of a check with an unmeasured route is a lower bound,
      // whichever way the check ends.
      if (!result.spend.measured) measured = false;
      if (bound !== null && result.spend.microusd > bound) {
        stopped = 'the execution exceeded its advertised spend bound; further calls cannot be admitted';
        break;
      }
      // Retain the measured evidence even if an adapter violates its reported bound.
      if (limit !== null && spend > limit) {
        stopped = `its spend of ${measured ? 'about' : 'at least'} ${dollars(spend)} passed the spend limit of ${dollars(limit)}`;
        break;
      }
      if (!result.spend.measured) {
        // A limit that cannot be counted against is not a limit: under one, a check whose spend the ledger
        // cannot measure calls no further provider. Without one (a participant's own check, perhaps on a
        // model the price table does not know) the check goes on, and its total is given as a lower bound.
        if (limit !== null) {
          stopped = 'the usage ledger could not measure the spend of that route, so the spend limit cannot be kept';
          break;
        }
      }
    }
    if (tally && stopped) tally.stopped = true;
    if (limit !== null)
      await ui.line(
        `Route check spend: ${measured ? 'about' : 'at least'} ${dollars(spend)} API-equivalent by the usage ledger.`
      );
    const unchecked = plan ? uncheckedRoutes(planProfiles(plan)) : [];
    if (unchecked.length) await ui.line(`Not checked (no small task exists for their roles): ${unchecked.join(', ')}.`);
    if (stopped) {
      await ui.line(
        `The route check stopped after ${ran} of ${routes.length} routes: ${stopped}. It did not pass and nothing was recorded.`
      );
      return failed ? 'failed' : 'stopped';
    }
    if (failed) {
      await ui.line(`The route check did not pass on ${failed} of ${routes.length} routes.`);
      return 'failed';
    }
    if (!plan) {
      await ui.line(`The ${roleLabel} route check passed on the tested subscription routes.`);
      if (roleLabel === 'Lean formalization') await ui.line(verificationRoutePass);
      return 'passed';
    }
    try {
      await checkStore().passed({
        format: 'route-check-v1',
        checkedAt: new Date().toISOString(),
        modelPolicy: { id: plan.modelPolicy.id, sha256: plan.modelPolicy.sha256 },
        contractRevision: checkContractRevision,
        promptPolicies: promptPolicies(plan.roleProfiles),
        harness,
        routes: routes.map(({ provider, modelId, effort, role }) => ({ provider, modelId, effort, role })),
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      // The check itself passed; only its record is missing, so the next start offers it again.
      await ui.line(
        `The route check passed on the tested subscription routes, but the pass could not be recorded${error instanceof PrivateStoreError ? ` (${error.reason})` : ''}. The next start will offer the check again.`
      );
      return 'passed';
    }
    await ui.line('The route check passed on the tested subscription routes.');
    return 'passed';
  };
  /**
   * At a start: what of the stored selection this attempt does not use, because the registry no longer
   * offers it (#51). The attempt runs within the rest; the warning says so once, and never decides the run.
   */
  const excludedSelections = async (session: LaunchSession, transfer: LaunchTransfer, signal: AbortSignal) => {
    try {
      const plan = await transfer.json((await session.entry()).workflow!.plan, invocationPlanSchema, signal);
      // go-v2.63: a saved provider this command did not name is not unavailable: the narrowing was said at the start.
      const unavailable = plan.excludedSelections.filter((entry) => entry.reason !== notRouted);
      if (!unavailable.length) return;
      const kinds = { work_type: 'work type', field: 'field', provider_mode: 'provider access' } as const;
      const names = unavailable.map(
        (entry) =>
          `${kinds[entry.kind]} ${sanitizeTerminalText(entry.key)}${entry.mode === null ? '' : ` (${sanitizeTerminalText(entry.mode)})`}`
      );
      await ui.line(
        `Not available any more, and not used in this attempt: ${names.join(', ')}. Run ${name} setup to update your selection.`,
        Number.MAX_SAFE_INTEGER
      );
    } catch {
      if (signal.aborted) throw signal.reason;
    }
  };
  /**
   * go-v2.55: probes each preferred model the account's enabled routes could run (Mythos 5.2 on a Claude
   * subscription) with one small task, and keeps a clear answer with the account; every later start and run preview
   * sends it. An unclear answer keeps the last one. Under COLDHARVEST_CHECK_LIMIT_USD a probe runs only within what is
   * left of it. #179: a model an earlier probe found in the plan is not probed again (`knownAvailable`) unless the
   * participant asks (`recheck`: `setup --recheck`, and `check`). 0.1.34: a start (`unaskedOnly`) asks only about a
   * model this machine has no answer for: only setup and `check` asked before, so a machine set up by an older version
   * never used Opus 5.6.
   */
  const probeModelAccess = async (
    account: LaunchAccount,
    service: LaunchService,
    signal: AbortSignal,
    spent = 0,
    only: ReadonlySet<string> | null = null,
    recheck = false,
    unaskedOnly = false
  ): Promise<void> => {
    const enabled = account.settings.preferences.providers;
    // go-v2.63: a command using only some of the saved providers spends nothing on the others.
    const offered = probedModels.filter(
      (model) =>
        (!only || only.has(model.provider)) &&
        (!unaskedOnly || neverProbed(account.modelAccess, model)) &&
        enabled.some((choice) => choice.provider === model.provider && choice.mode === model.mode)
    );
    if (!offered.length || !account.receipt) return;
    const models: ProbedModel[] = [];
    for (const model of offered) {
      const known = recheck ? null : knownAvailable(account.modelAccess, model);
      if (known)
        await ui.line(
          `Your Claude plan includes ${probedModelNames[model.model] ?? model.model} (checked ${known.probedAt.slice(0, 10)}).`
        );
      else models.push(model);
    }
    if (!models.length) return;
    const limit = checkLimit(context.env);
    if (limit === 'invalid') return;
    let lanes: readonly NoveltyLane[];
    try {
      ({ lanes } = await service.call('listNoveltyLanes', {}, undefined, account.receipt, signal));
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof LaunchServiceError) && !(error instanceof TransportError)) throw error;
      lanes = [];
    }
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const executor = nativeFor(
      path.join(
        path.dirname(launchJournalRoot(context.env, context.profile)),
        'route-checks',
        account.accountId,
        `model-access-${stamp}`,
        'executions'
      )
    );
    for (const model of models) {
      const label = probedModelNames[model.model] ?? model.model;
      const route = probeRoute(model, lanes);
      const bound = route && limit !== null ? checkSpendBound(executor, route.provider, route.modelId) : null;
      if (!route || !probeWithinLimit(limit, bound, spent)) {
        await ui.line(
          `Whether your Claude plan includes ${label} was not checked${route ? ' (it could go over the spend limit for checks)' : ''}; the last answer stands.`
        );
        continue;
      }
      await ui.line(
        `Checking whether your Claude plan includes ${label}: one small task, a tiny amount of your plan${route.laneEffort ? ` (and one more at ${route.laneEffort} effort if Claude Code refuses the quick one's settings)` : ''}.`
      );
      // #179 W8h: a second run is admitted as the first was, within what is left of a check limit.
      const result = await ui.request(`Checking ${label}…`, 'Checked.', () =>
        checkAccess(
          route,
          executor,
          signal,
          (first) =>
            limit === null || (first.spend.measured && probeWithinLimit(limit, bound, spent + first.spend.microusd))
        )
      );
      spent += result.spend.microusd;
      // #179 W8h: the harness did not take the quick check as asked; it was run once more as real work runs.
      if (result.retriedAfter)
        await ui.line(
          `Claude Code did not take the quick check at ${route.effort} effort (${result.retriedAfter}); it was checked once more at ${result.route.effort} effort.`
        );
      // #179 W8l: amounts are said only under a script's check limit.
      const spend =
        limit === null
          ? ''
          : result.spend.measured
            ? ` (about $${(result.spend.microusd / 1e6).toFixed(2)} API-equivalent)`
            : ' (its spend could not be measured)';
      if (result.modelAccess) {
        try {
          await accounts.recordModelAccess(account.accountId, {
            ...model,
            access: result.modelAccess,
            probedAt: new Date().toISOString(),
          });
        } catch (error) {
          if (!(error instanceof PrivateStoreError)) throw error;
          await ui.line(
            `What the check found about ${label} could not be saved (${error.reason}); the last answer stands.`
          );
          continue;
        }
      }
      await ui.line(
        (result.modelAccess
          ? accessLine(model.model, result.modelAccess)
          : `Could not tell whether your Claude plan includes ${label} (${result.failure ?? 'no answer'}); the last answer stands`) +
          `${spend}.`
      );
    }
  };
  /** #193: `check` says the saved answer about a run Opus 5.6 declines, when the plan includes Opus 5.6. */
  const fallbackChecked = async (accountId: string, steps: boolean) => {
    const checked = await accounts.active().catch(() => null);
    if (checked?.accountId === accountId && solveOnlyOffered(checked.modelAccess))
      await ui.line(fallbackCheckLine(checked.refusalFallback !== false, steps));
  };
  /**
   * At a start: says what changed since the last passing check and offers to run it. `failed` only when the
   * participant ran it and it did not pass; a display or read problem never holds an attempt up.
   */
  const offerRouteCheck = async (
    session: LaunchSession,
    transfer: LaunchTransfer,
    accountId: string,
    signal: AbortSignal
  ): Promise<'unchanged' | 'declined' | 'passed' | 'failed' | 'stopped'> => {
    let plan: z.infer<typeof invocationPlanSchema>, changes: string[];
    try {
      plan = await transfer.json((await session.entry()).workflow!.plan, invocationPlanSchema, signal);
      const routes = checkRoutes(planProfiles(plan));
      if (!routes.length) return 'unchanged';
      const probe = nativeFor(
        path.join(path.dirname(launchJournalRoot(context.env, context.profile)), 'route-checks', accountId, 'probe')
      );
      const harness: Partial<Record<'openai' | 'anthropic', string>> = {};
      for (const provider of new Set(routes.map((route) => route.provider))) {
        const version = await probe.harnessVersion(provider, signal);
        if (version) harness[provider] = version;
      }
      // A record that cannot be read is not a passing check: it is said, and the check is offered.
      const last = await checkStore()
        .last()
        .catch(() => 'unreadable' as const);
      if (signal.aborted) throw signal.reason;
      changes =
        last === 'unreadable'
          ? ['the record of the last route check cannot be read']
          : changedSince(last, {
              modelPolicy: plan.modelPolicy,
              contractRevision: checkContractRevision,
              promptPolicies: promptPolicies(plan.roleProfiles),
              harness,
              routes,
            });
    } catch {
      if (signal.aborted) throw signal.reason;
      return 'unchanged';
    }
    if (!changes.length) return 'unchanged';
    await ui.line(`Since the route check last passed: ${changes.join('; ')}.`);
    // A limit that is not an amount would refuse the check: it is said before the question, the check is
    // not offered and the attempt is not paused for it.
    if (checkLimit(context.env) === 'invalid') {
      await ui.line(
        `COLDHARVEST_CHECK_LIMIT_USD is not an amount in dollars (for example 2.50), so the route check is not offered here.${slotOption ? '' : ' ' + name + ' check runs it once the value is corrected.'}`
      );
      return 'declined';
    }
    const run = await prompts.routeCheck(signal);
    if (!run) {
      await ui.line(
        slotOption ? 'The route check was not run.' : `The route check was not run. ${name} check runs it at any time.`
      );
      return 'declined';
    }
    // The check takes minutes and this worker would not be heartbeating: the lease is given back first, and
    // the driver takes it again when the attempt continues.
    await giveBackLease(session, 'route_check');
    return routeCheck(plan, accountId, signal);
  };
  /**
   * The source of the prior resolution this invocation's own screen reported: the `prior_resolution` lead
   * that matches an exact-statement source, from the newest delivered screen output that found one. go-v2.64 (run 50):
   * or a known result, only as the service adopts one: the newest screen of the selection's target version, where that
   * selection's one re-screen was the known-result confirmation (`retryCause`) and it agreed. A confirmation that
   * disagreed, a re-screen's known result no confirmation could check, or one held only as evidence is not cited.
   */
  const priorResolutionSource = async (
    at: { session: LaunchSession; transfer: LaunchTransfer; signal: AbortSignal },
    selection: LaunchWorkflow['selection']
  ) => {
    const entry = await at.session.entry();
    const screened = new Set<string>();
    for (const upload of acknowledgedRecords(entry)) {
      // A record that cannot be read is passed over: an older one may still name the source.
      const read = await at.transfer.json(upload.artifact, completionRecordSchema, at.signal).catch((error) => {
        if (at.signal.aborted) throw error;
        return null;
      });
      if (!read) continue;
      const { output } = read;
      if (output.kind !== 'novelty' || !output.targetVersionId) continue;
      const newest = !screened.has(output.targetVersionId);
      screened.add(output.targetVersionId);
      if (output.verdict !== 'prior_resolution_found') continue;
      const { sources, materialLeads } = output.retrieval;
      const known = materialLeads.find((lead) => lead.disposition === 'known_result');
      if (known && !materialLeads.some((lead) => lead.disposition === 'prior_resolution')) {
        const confirmed =
          newest && selection?.targetVersionId === output.targetVersionId && selection.retryCause === 'known_result';
        if (confirmed) return knownCitation(known, sources);
        continue;
      }
      // go-v2.2 (#67 H05): the exact-statement reading may be another copy of the same work; the copy read is the
      // one named, since the lead's own address may be one that refused.
      for (const lead of materialLeads) {
        if (lead.disposition !== 'prior_resolution') continue;
        const matching = sources.filter((s) => s.role === lead.source.role && s.matchesExactStatement);
        // The lead's own address and citation details first; another
        // copy of the work only when that address is not among the readings.
        const exact = matching.find((s) => s.url === lead.source.url);
        if (exact)
          return { ...exact, title: lead.source.title ?? exact.title, locator: lead.source.locator ?? exact.locator };
        const copy = matching.find((s) => leadSourceMatches(s, lead.source));
        if (copy) return copy;
      }
    }
    return null;
  };
  /**
   * What the check that stopped this run left open: the leads of the newest screen the service has of its selection. Its
   * re-screen, when that answered; none when no screen of this run did (a check already on record stopped it).
   */
  const incompleteCheckLeads = async (
    at: { session: LaunchSession; transfer: LaunchTransfer; signal: AbortSignal },
    selection: LaunchWorkflow['selection']
  ): Promise<OpenLead[]> => {
    for (const upload of acknowledgedRecords(await at.session.entry())) {
      const { output } = await at.transfer.json(upload.artifact, completionRecordSchema, at.signal);
      if (output.kind !== 'novelty') continue;
      if (selection && output.targetVersionId && output.targetVersionId !== selection.targetVersionId) continue;
      return openLeads(output);
    }
    return [];
  };
  /** go-v2.64 (run 50): the known result this invocation's own solve preparation reported, from its delivery record. */
  const preparationKnownSource = async (at: {
    session: LaunchSession;
    transfer: LaunchTransfer;
    signal: AbortSignal;
  }) => {
    for (const upload of acknowledgedRecords(await at.session.entry())) {
      const read = await at.transfer.json(upload.artifact, completionRecordSchema, at.signal).catch((error) => {
        if (at.signal.aborted) throw error;
        return null;
      });
      const known = read ? preparationKnownResult(read.output) : undefined;
      if (known) return known;
    }
    return null;
  };
  /**
   * The API-equivalent estimates this invocation's executions delivered (#67 H07), summed once per execution:
   * every dispatched execution counts, and its delivery record (the failure that followed a refused completion
   * states the same observation) supplies its estimate. An execution with no record yet, an unpriced one, or one
   * stated as a lower bound makes the sum a lower bound.
   */
  const attemptEstimate = async (at: { session: LaunchSession; transfer: LaunchTransfer; signal: AbortSignal }) => {
    const entry = await at.session.entry();
    const executions = entry.executions.filter((execution) => execution.dispatch !== null);
    let billedMicrousd = 0,
      billedCalls = 0,
      claudeEstimate = false;
    const paidCalls = executions.filter((execution) => execution.mode === 'api_key').length;
    let microusd = 0,
      priced = 0,
      complete = 0;
    // U3 (go-v2.44): per execution, for the share of each provider's plan week, and the account's own weekly reading.
    const usage: WeeklyUsageExecution[] = [];
    const readings: WeeklyReading[] = [];
    const executionsRoot = path.join(workRoot(context, at.session.accountId, at.session.invocationId), 'executions');
    for (const execution of executions) {
      const id = execution.clientExecutionId;
      const record = (suffix: string) =>
        entry.uploads.find((upload) => upload.label === `record:${id}:${suffix}` && upload.artifact);
      const failure = record('failure'),
        completion = record('complete');
      const observation = await (failure
        ? at.transfer.json(failure.artifact!, failureRecordSchema, at.signal).then((value) => value.observation)
        : completion
          ? at.transfer.json(completion.artifact!, completionRecordSchema, at.signal).then((value) => value.observation)
          : Promise.resolve(null)
      ).catch((error) => {
        if (at.signal.aborted) throw error;
        return null;
      });
      if (execution.mode === 'api_key' && observation?.actualCost.amountMicrousd != null) {
        billedMicrousd += observation.actualCost.amountMicrousd;
        billedCalls++;
      }
      const cost = observation?.apiEquivalentEstimate;
      usage.push({
        provider: execution.provider,
        mode: execution.mode,
        state: execution.state,
        estimate: cost ? { amountMicrousd: cost.amountMicrousd, completeness: cost.completeness } : null,
      });
      const harness = execution.harness?.harness;
      if (harness && execution.mode === 'subscription')
        for (const id of [
          execution.clientExecutionId,
          ...execution.requests
            .filter(({ index, started }) => index > 1 && started)
            .map(({ index }) => repairExecutionId(execution.clientExecutionId, index)),
        ]) {
          // Display only: a stream that cannot be read states no reading.
          // From the end, so a long stream is not read whole for one reading.
          const reading = await findInCaptureFromEnd(path.join(executionsRoot, id), 'stdout.ndjson', (line) =>
            weeklyReading(line, harness)
          ).catch(() => null);
          if (reading) readings.push(reading);
        }
      if (cost?.source === 'Claude Code list-price estimate') claudeEstimate = true;
      if (!cost || cost.amountMicrousd === null) continue;
      microusd += cost.amountMicrousd;
      priced++;
      if (cost.completeness === 'complete') complete++;
    }
    return {
      microusd,
      priced,
      complete,
      executions: executions.length,
      billedMicrousd,
      billedCalls,
      paidCalls,
      claudeEstimate,
      basis: spendBasis(executions.map((e) => e.mode)),
      usage,
      readings,
    };
  };
  /**
   * #67 H03: writes, or rebuilds, the attempt's results folder: at `given`, else where it was written before, else
   * the path `go` was given, else `coldharvest-<target-no>-<run>` in the directory its command ran in. Says where,
   * and what it kept; never fails the attempt. True when the folder is complete.
   */
  const resultsFolder = async (
    workflow: LaunchWorkflow,
    at: {
      session: LaunchSession;
      transfer: LaunchTransfer;
      signal: AbortSignal;
      canClaim?: (folder: string) => Promise<boolean>;
    },
    given: string | null,
    // #92 B2: an attempt's own end shows the folder in its results card instead of these lines.
    shown?: (written: ResultsFolder) => void,
    // #106: `given` becomes the attempt's own results folder once it is written.
    relocate = false
  ): Promise<string | null> => {
    // A sync, verification or novelty refresh can select a numbered attempt by its record.
    // Until we know which one it is, avoid suggesting a command that selects the default.
    let defaultSlot = false;
    try {
      if (!workflow.runId || !workflow.targetCard) throw new ResultsFolderError('no_run');
      const entry = await at.session.entry();
      defaultSlot =
        slot === undefined && invocationSlot(entry) === undefined && !(command.kind === 'sync' && command.attemptId);
      const retainedPath = given ?? savedFolder(entry);
      const card = await at.transfer.json(workflow.targetCard, targetCardSchema, at.signal);
      const destination =
        retainedPath ?? (entry.cwd ? path.join(entry.cwd, resultsFolderName(card.targetNo, workflow.runId)) : null);
      if (!destination) {
        await ui.line(
          !defaultSlot
            ? `This attempt's directory is not known. Run ${exportAttempt(name, workflow.id)} to write its results folder.`
            : `This attempt's directory is not known. Run ${name} sync --path <directory> to write its results folder.`
        );
        return null;
      }
      if (!(await resultsPathAllowed(destination))) {
        await ui.line(
          !defaultSlot
            ? `Choose a Linux directory with ${exportAttempt(name, workflow.id)}`
            : 'Choose a Linux directory with ' + name + ' sync --path <directory>'
        );
        return null;
      }
      // go-v2.52: a sign-in from before then is not handed every stored Lean check, so its exports are kept as written.
      // go-v2.57: nor one from before labelled checks, which the service does not hand it.
      const signedIn = await accounts.active();
      const written = await writeResultsFolder({
        ...at,
        workflow,
        destination,
        verificationHistory:
          !signedIn ||
          supportsFidelityLabel(
            at.session.service.revisionFor({
              // These reads are signed with the attempt's own receipt, which another sign-in may have replaced here.
              receipt: at.session.receipt,
              sessionRevision: signedIn.receipt === at.session.receipt ? signedIn.sessionRevision : undefined,
            }) ?? null
          ),
        lockRoot: resultsLocks,
        noveltyRoot: path.join(
          path.dirname(launchJournalRoot(context.env, context.profile)),
          'novelty-checks',
          at.session.participantId
        ),
      });
      // The attempt's folder is recorded once, where it belongs: a copy written elsewhere with `sync --path` is not
      // the attempt's folder and leaves the record as it is, unless it was written to be relocated there (#106).
      const previous = savedFolder(entry);
      // #106: the first folder ever written is the attempt's workspace; a later one is its relocation.
      if (relocate && (!entry.workspace || previous !== written.path))
        await at.session.journal.update(at.session.accountId, at.session.invocationId, (value) => {
          if (value.workflow && value.workflow.revision < workflow.revision) value.workflow = workflow;
          if (!value.workspace) value.workspace = { path: written.path, state: 'created' };
          else if (value.workspace.path !== written.path || value.relocated) value.relocated = written.path;
        });
      else if (!entry.workspace && given === null)
        await at.session.journal.update(at.session.accountId, at.session.invocationId, (value) => {
          // The journal's copy of the workflow may predate its run: the folder is recorded with the run it belongs to.
          if (value.workflow && value.workflow.revision < workflow.revision) value.workflow = workflow;
          value.workspace ??= { path: written.path, state: 'created' };
        });
      if (shown) {
        shown(written);
        return written.path;
      }
      await ui.path(written.path);
      await ui.line(
        `${written.written} files written, ${written.kept} already there.` +
          (written.conflicts.length
            ? ` ${written.conflicts.length} files differ from what was delivered and were kept as they are: ${written.conflicts
                .slice(0, 5)
                .map((value) => sanitizeTerminalText(value))
                .join(', ')}${written.conflicts.length > 5 ? ', …' : ''}.`
            : '')
      );
      return written.path;
    } catch (error) {
      if (at.signal.aborted) throw error;
      // 0.1.30: an archived attempt whose archive fails its checks is refused naming that attempt and its file, by the
      // command (`sync`) or the caller that asked for the folder.
      if (error instanceof LaunchJournalError && error.archive) throw error;
      const reason =
        error instanceof ResultsFolderError
          ? error.message
          : `it could not be written (${sanitizeTerminalText(error instanceof Error ? error.message : String(error), { maxLength: 200 })}).`;
      if (error instanceof ResultsFolderError && error.reason === 'reserved') {
        await ui.line(error.message);
        return null;
      }
      const needsNewFolder = error instanceof ResultsFolderError && !['no_run', 'busy', 'stale'].includes(error.reason);
      let advice = '';
      if (!needsNewFolder && command.kind === 'sync' && command.path !== null)
        advice = ` Run ${name} ${syncRetry(command)} to retry this folder.`;
      else if (defaultSlot)
        advice = needsNewFolder
          ? ` Run ${name} sync --path <directory> to write it elsewhere.`
          : ` Run ${name} sync to write it.`;
      else if (workflow.runId) advice = ` Run ${exportAttempt(name, workflow.id)} to write it elsewhere.`;
      await ui.line(`The results folder was not written: ${reason}${advice}`);
      return null;
    }
  };
  const attemptIndex = (session: LaunchSession) =>
    indexFor(
      session.participantId,
      session.service,
      session.receipt,
      session.claimedGuests,
      session.claimedIndexPending
    );
  const recordAttempt = async (
    workflow: LaunchWorkflow,
    session: LaunchSession,
    resultsPath: string | null,
    signal: AbortSignal
  ) => {
    if (runless(workflow.command) || (workflow.status !== 'closed' && workflow.status !== 'completed')) return null;
    try {
      return await attemptIndex(session).upsert(workflow.id, resultsPath, signal, async () =>
        localResultPaths(await localLaunchHistory(session.journal, session.participantId, session.claimedGuests))
      );
    } catch (error) {
      if (signal.aborted) throw error;
      // A go that never selected a target has no attempt to index.
      if (error instanceof LaunchServiceError && error.code === 'NOT_FOUND' && error.operation === 'readNoveltyAttempt')
        return null;
      const advice =
        slotOption || (command.kind === 'sync' && command.path !== null)
          ? 'The attempt is saved on the service.'
          : `Run ${name} sync to rebuild it.`;
      await ui.line(`The run index could not be updated (${indexProblem(error)}). ${advice}`);
      return null;
    }
  };
  /**
   * Put the supported finding before the individual verdicts. Keep the public link even if the export fails.
   * Only suggest a command after gathering the attempt's current selector.
   */
  const results = async (
    workflow: LaunchWorkflow,
    at?: { session: LaunchSession; transfer: LaunchTransfer; signal: AbortSignal },
    /**
     * #179: the run's wrap-up. `true` once every row is gathered and the results folder and attempt record are
     * written; `false` (after that, or instead of it) collapses its step before the card. It never throws.
     */
    wrapUp?: (write: boolean) => Promise<void>,
    /** 0.1.25: the card ends a finished attempt (a `go` may then start another on its own). */
    ending?: 'finished'
  ): Promise<NextAction | null> => {
    // Whether the rows open with the run's answer.
    let answered = false;
    const rows: CardRow[] = [];
    const locations: CardRow[] = [];
    let resultTarget: Parameters<typeof targetSubject>[0] | null = null;
    let summaryFolder: string | null = null;
    // An admin collection (`seed`) attempts nothing: it is reported as what it is, with its cycle count. #67 H02:
    // an attempt that ended without a research result says why, in plain words.
    // #189: an attempt scouted in fields or subfields named for it says its selection, not the saved settings, found
    // nothing. Under `resume`, the journaled start shows a subfield selection (named fields are filled in like saved).
    const sent =
      command.kind !== 'go' && at ? ((await at.session.entry().catch(() => null))?.startRequest ?? null) : null;
    // #179: a `go` is named again with the options it was given (selection, --choose, providers), when it had any and
    // they can be spelled out.
    const repeat = selected() + ownProviders();
    const oneOff =
      command.kind === 'go'
        ? !!(command.fields?.length || command.subfields?.length)
        : workflow.command === 'go' &&
          !!(sent as { scouting?: { subfields?: unknown[] } } | null)?.scouting?.subfields?.length;
    // go-v2.78: a GO in a numbered slot is named again in it, also when `resume --slot N` ends it.
    const goSlotOption = workflow.command === 'go' ? slotOption : '';
    const again =
      command.kind === 'go' && repeat && !repeat.includes(' with the same ')
        ? name + ' go' + repeat
        : command.kind !== 'go' && goSlotOption && !oneOff
          ? `${name} go${goSlotOption}`
          : undefined;
    const ended = endLine(workflow, name, oneOff, again, goSlotOption);
    // R2: a re-critique reports its verdict, never a result headline of its own.
    const researched = !endedWithoutResearch(workflow) && workflow.command !== 'recritique';
    // A disproof says "Refuted as stated". An unreadable card says "Standard met as stated"
    // and starts no automatic checks.
    // A closed attempt still lists the results it kept, so the work type is read whenever a result claims the standard.
    const refutes =
      workflow.command !== 'recritique' &&
      at &&
      workflow.targetCard &&
      workflow.results.some((result) => result.outcome === 'standard_met')
        ? await at.transfer
            .json(workflow.targetCard, targetCardSchema, at.signal)
            .then((card) => {
              reportedTarget = 'CH-' + card.targetNo;
              return card.workType === refuteClaimWorkType;
            })
            .catch(() => null)
        : false;
    const headline = researched ? resultHeadline(workflow.results, refutes) : null;
    let title = headline?.title ?? ended;
    // An attempt that ended without a research result is incomplete (▲) unless it was closed (■).
    let tone: CardTone =
      headline?.tone ??
      (workflow.status === 'closed'
        ? 'stop'
        : endedWithoutResearch(workflow) && !nothingLeftToRank(workflow) && workflow.closeReason !== 'known_result'
          ? 'warning'
          : 'info');
    // go-v2.64 (run 50): the known result the solve preparation reported, which ended a GO's run or which an explicit
    // run was told about and went on past.
    let known: KnownResultCitation | null = null;
    // The leads the incomplete check that stopped this run left open.
    let open: OpenLead[] = [];
    // #92 B2: the card is printed whatever happens while its rows are gathered: an interrupt or an error part way
    // through still shows the outcome and what was gathered, and says that the rest is missing.
    let selector: string | null = null;
    // Use the current catalog number for a repeat, regardless of whether the participant added a hint.
    let continueTarget: string | null = null;
    let gathered = false;
    // The step the card's outro names, once read (before a wrap-up, which an interrupt may stop).
    let action: { read: NextAction | null } | null = null;
    // #179: whether this run's results folder and attempt record were both written (a wrap-up writes only then), and
    // `go --json`'s lanes, read before the wrap-up for the same reason as the next step.
    let saved = false;
    let lanes: RunLane[] | null = null;
    const nextAction = async () => {
      if (runless(workflow.command)) return null;
      // go-v2.63: an attempt that ran on only some of the saved providers keeps them in the next command it names.
      const used = await attemptNarrowedTo(workflow, at);
      const continuation =
        researched &&
        (workflow.command === 'go' || workflow.command === 'run') &&
        continueTarget &&
        headlinePartial(workflow.results)
          ? continuationStep(name, continueTarget + slotOption + keepProviders('run', used) + checkOptions)
          : null;
      return runAction(name, selector, guestResearch, continuation, keepProviders('novelty', used));
    };
    try {
      // RC1 (go-v2.50): a named run whose screen found a prior resolution goes on to its solves; the source it found is
      // still said, as for an attempt that ended there.
      const prior =
        at && (workflow.closeReason === 'prior_resolution_found' || workflow.command === 'run')
          ? await priorResolutionSource(at, workflow.selection).catch(() => null)
          : null;
      if (at && (workflow.closeReason === 'prior_resolution_found' || prior)) {
        const source = prior;
        // The whole citation, never shortened: a cut URL cannot be followed.
        rows.push({
          label: 'Prior resolution',
          value: source
            ? `${exactLine(source.title ?? 'Untitled source')} — ${exactLine(source.url)}${source.locator ? ` (${exactLine(source.locator)})` : ''}${'known' in source ? ' · a known result, stated differently' : ''}`
            : "on the target's prior-resolution record",
          exact: true,
        });
      }
      if (at && workflow.closeReason === 'check_incomplete') {
        // A record that cannot be read leaves the plain reason: another screen's leads are never named for it.
        open = await incompleteCheckLeads(at, workflow.selection).catch((error) => {
          if (at.signal.aborted) throw error;
          return [];
        });
        if (open.length) {
          title = endLine({ ...workflow, openLeads: open.length }, name, oneOff, again, goSlotOption);
          rows.push(...openLeadRows(open));
        }
      }
      if (at && (workflow.closeReason === 'known_result' || workflow.command === 'run')) {
        known = await preparationKnownSource(at).catch((error) => {
          if (at.signal.aborted) throw error;
          return null;
        });
        if (known)
          rows.push({
            label: 'Known result',
            value: `${exactLine(known.title ?? 'Untitled source')} — ${exactLine(known.url)} (${exactLine(known.locator)})${workflow.closeReason === 'known_result' ? '' : ' · reported by its solve preparation; the run went on'}`,
            exact: true,
          });
      }
      if (workflow.command === 'seed')
        rows.push({ label: 'Cycles', value: `${workflow.cycles.consumed} of ${workflow.cycles.allowed}` });
      if (workflow.command === 'recritique') {
        rows.push(...verdictRows(workflow.results));
        // R2: who reviewed it. With one provider in the plan, the service's rule (another isolated provider than the
        // solver's when there is one) may fall back to the solver's own: that review is weaker evidence, said plainly.
        const critique = workflow.tasks.findLast((header) => header.role === 'critique');
        if (at && critique)
          try {
            const task = await at.session.task(critique.id, at.signal);
            const { provider, modelId } = task.profile.model;
            rows.push({ label: 'Critic', value: `${providerNames[provider] ?? provider} ${modelId}` });
            const plan = await at.transfer.json(workflow.plan, invocationPlanSchema, at.signal);
            if (new Set(plan.models.map((model) => model.provider)).size === 1)
              rows.push(
                `Only ${providerNames[provider] ?? provider} was available, so this critic may be the solver's own provider. A same-provider review is weaker evidence than an independent one.`
              );
          } catch {
            // The display never decides anything: the review has been adopted either way.
            if (!at.signal.aborted) rows.push('The critic could not be read for display.');
          }
      } else {
        // The owner's CH-1 run: each result is named by its solver, read from the task that produced it. The names are
        // advisory: the reads share a short bound, a task that cannot be read leaves its row unlabelled, and an
        // interrupt still prints every recorded result (unlabelled where no name was read) before it stops the card.
        const solvers = new Map<string, string>();
        if (at && !(headline?.complete ?? false)) {
          const lookup = AbortSignal.any([at.signal, AbortSignal.timeout(solverNameBoundMs)]);
          for (const taskId of new Set(workflow.results.map((result) => result.taskId))) {
            if (lookup.aborted) break;
            const task = await at.session.task(taskId, lookup).catch(() => null);
            if (task) solvers.set(taskId, modelDisplayName(task.profile.model.modelId));
          }
        }
        rows.push(...resultRows(workflow.results, headline?.complete ?? false, refutes, solvers));
        at?.signal.throwIfAborted();
      }
      // #192: a solve this machine could not sandbox ran without computation; the run records none. A solve an earlier
      // command ran (before `resume`) is read from its saved preparation, as the summary's lanes are.
      const withoutComputation = new Set(computationOff);
      if (at) for (const provider of await savedComputationOff(workflow, at.session)) withoutComputation.add(provider);
      if (withoutComputation.size)
        rows.push({
          label: 'Computation',
          value: `none for the ${[...withoutComputation].map((provider) => providerNames[provider] ?? provider).join(' and ')} solve (sandbox unavailable on this machine)`,
        });
      // go-v2.46 (#148): a hinted run says so; its hint is published with it. A re-critique's plan carries its run's hint.
      let hinted = false;
      if (at && (workflow.command === 'run' || workflow.command === 'recritique')) {
        const hint = await at.transfer
          .json(workflow.plan, invocationPlanSchema, at.signal)
          .then((plan) => plan.hint ?? null)
          .catch((error) => {
            if (at.signal.aborted) throw error;
            return 'unread' as const;
          });
        // A plan that cannot be read is said so: it is never taken for a hinted or an unhinted run.
        if (hint === 'unread') rows.push({ label: 'Hinted', value: 'could not be read for display' });
        else if (hint) {
          hinted = true;
          rows.push({
            label: 'Hinted',
            value: `yes · ${exactLine(runHintLabel(hint))} (a provided hint, published with the run)`,
            exact: true,
          });
        }
      }
      // What this attempt added to the target's record: its headline proof and its findings by standing.
      let leading = false;
      if (at && workflow.targetCard && workflow.runId)
        try {
          const card = await at.transfer.json(workflow.targetCard, targetCardSchema, at.signal);
          // Keep the card for the final summary even if gathering findings or exporting files is interrupted.
          resultTarget = card;
          const record = await readTargetRecord(at.session, at.transfer, card.targetId, at.signal, {
            // Two solves may add 100 findings each; the newest are this attempt's.
            findings: 200,
            attempts: 0,
            run: workflow.runId,
          });
          const mine = record.findings.filter((finding) => finding.runId === workflow.runId);
          const findings = findingRows(mine, !record.more, workflow.results.some(resultMet));
          const lead = findings[0];
          if (lead && typeof lead !== 'string' && lead.highlight) {
            rows.unshift(lead, '');
            leading = true;
            findings.shift();
          }
          rows.push(...summaryRows(record.summary, card.workType === refuteClaimWorkType, hinted));
          locations.unshift(...findings);
        } catch {
          // The display never decides anything: the attempt has ended either way.
          if (!at.signal.aborted) rows.push("The target's record could not be read for display.");
        }
      // #67 H03: an attempt with a run writes its results folder where its command ran.
      if (at && !runless(workflow.command)) {
        const shown: { folder?: ResultsFolder } = {};
        const written = workflow.runId
          ? await resultsFolder(workflow, at, null, (value) => {
              shown.folder = value;
            })
          : null;
        if (shown.folder) {
          const { path: where, written: count, kept, conflicts, answers } = shown.folder;
          summaryFolder = where;
          const met = workflow.results.find(resultMet);
          const answer = met && answers.get(met.taskId);
          // The answer comes first, in the solver's own sentences, in place of a finding that stood for it.
          if (answer) rows.splice(0, leading ? 2 : 0, answerRow(answer), '');
          answered = !!answer;
          locations.unshift(
            { label: 'Results', value: displayPath(where), exact: true },
            { label: 'Files', value: String(count + kept + conflicts.length) }
          );
          if (conflicts.length)
            rows.push({
              label: 'Kept',
              value: `${conflicts.length} changed file${conflicts.length === 1 ? '' : 's'} left as they were: ${conflicts
                .slice(0, 5)
                .map((value) => sanitizeTerminalText(value))
                .join(', ')}${conflicts.length > 5 ? ', …' : ''}`,
            });
        }
        folderWritten = shown.folder !== undefined;
        const attempt = await recordAttempt(workflow, at.session, written, at.signal);
        if (ending === 'finished' && workflow.targetCard && supportedEndCard(refutes, workflow.results))
          reportedAttempt = attempt;
        saved = written !== null && attempt !== null;
        // The number the service names the target by now, read with the attempt (a run kept from before a renumbering
        // carries its old one in its card).
        if (attempt) {
          continueTarget = attempt.unlistedAt ? null : attempt.problem.target;
          if (resultTarget) {
            const number = continueTarget?.match(/^CH-([1-9][0-9]*)$/u)?.[1];
            resultTarget = { ...resultTarget, targetNo: number ? Number(number) : null };
          }
        }
        if (attempt?.eligibleResultId != null)
          selector = verificationHintSelector(
            attempt,
            (await attemptIndex(at.session)
              .read()
              .catch(() => null)) ?? []
          );
      }
      if (rows.length) rows.push('');
      // #67 H07: what this attempt's executions used, as they delivered it.
      if (at && workflow.command !== 'seed') {
        const spent = await attemptEstimate(at).catch((error) => {
          if (at.signal.aborted) throw error;
          return null;
        });
        // U3 (go-v2.44): the share of each plan week, with the conversion pinned in this invocation's plan. #179 W8l:
        // the API-equivalent and billed dollars stay in the usage reports and on the run page, not on the card.
        const conversion = spent?.executions
          ? await at.transfer
              .json(workflow.plan, invocationPlanSchema, at.signal)
              .then((plan) => plan.usageConversion ?? null)
              .catch((error) => {
                if (at.signal.aborted) throw error;
                return null;
              })
          : null;
        const own = spent
          ? { usage: spent.usage, readings: spent.readings, conversion }
          : { usage: [], readings: [], conversion: null, unread: true as const };
        // 0.1.25: a `go`'s usage is the whole command's, each attempt counted once, with its own conversion. An
        // attempt whose usage could not be read makes the rest a lower bound.
        if (span) span.spent.set(at.session.invocationId, own);
        const all = span ? [...span.spent.values()] : [own];
        if (all.some((one) => one.usage.length)) {
          const shares = weeklyUsageSharesAcross(
            all.map((one) => ({ executions: one.usage, conversion: one.conversion })),
            all.some((one) => 'unread' in one && one.unread)
          );
          if (shares.length) rows.push({ label: 'Usage', value: shares.join(' · ') });
          const week = yourWeekText(
            all.flatMap((one) => one.readings),
            Date.now()
          );
          // The providers' own account-wide reading: everything run on the subscription, on this machine only.
          if (week) rows.push({ label: 'Your week', value: 'now ' + week });
        }
      }
      if (wrapUp) {
        action = { read: await nextAction() };
        if (options.summary && at) lanes = await summaryLanes(workflow, at);
        // A run whose results folder or attempt record could not be written is not saved: its wrap-up writes nothing.
        await wrapUp(saved);
      }
      rows.push({ label: 'Time', value: `${elapsedText(performance.now() - commandStarted)} (this command)` });
      gathered = true;
    } finally {
      await wrapUp?.(false);
      if (!gathered)
        rows.push(
          at?.signal.aborted
            ? 'The rest of this summary was not gathered: the command was interrupted.'
            : 'The rest of this summary could not be gathered.'
        );
      // A target shown only as a short card has its statement in target.md; with no results folder it is shown here.
      await showStatement();
      // go-v2.64 (run 50): a GO whose preparation found the target already settled says so, with what settles it.
      // 0.1.25: the same `go` then starts a new GO on its own, at most twice, unless it was interrupted or given a
      // results path (which the settled run's folder now holds).
      // Only a GO that finished, whose card was gathered and whose results folder was written: otherwise the steps
      // its card and lines name (a sync of the latest attempt among them) stay this attempt's.
      const restarting =
        ending === 'finished' &&
        gathered &&
        (!workflow.runId || folderWritten) &&
        command.kind === 'go' &&
        command.path === null &&
        workflow.command === 'go' &&
        workflow.closeReason === 'known_result' &&
        !!span &&
        span.left > 0 &&
        !!at &&
        !at.signal.aborted;
      if (restarting)
        span!.settled = {
          number: resultTarget?.targetNo ?? null,
          again: goAgainText(name, oneOff, again, goSlotOption),
          command: again ?? (oneOff ? null : `${name} go`),
          accountId: at!.session.accountId,
        };
      if (known && workflow.command === 'go' && workflow.closeReason === 'known_result')
        title = settledLine(resultTarget?.targetNo ?? null, known, name, oneOff, again, restarting, goSlotOption);
      // #193: each model whose safety check refused a solve of this attempt, with the target. With no result, it is the
      // card's title in place of an end that names no reason; any other end keeps its own title.
      const refusedLines = [
        ...new Set(
          workflow.tasks.flatMap((task) => {
            const refusal = task.role === 'solve' ? solveRefusals.get(task.id) : undefined;
            return refusal ? [solveRefusedLine(refusal.model, refusal.category, resultTarget?.targetNo ?? null)] : [];
          })
        ),
      ];
      const started = at
        ? ((await at.session.entry().catch(() => null))?.startRequest as {
            routes?: { solveModel?: string }[];
            hint?: unknown;
            fresh?: boolean;
          } | null)
        : null;
      const startRoutes = started?.routes ?? [];
      // #193 (go-v2.71): a lane declined beside another provider's ended only itself: a result keeps the run's own
      // title, with the refusal beside it.
      if (
        refusedLines.length &&
        !workflow.results.length &&
        (!endedWithoutResearch(workflow) || workflow.closeReason === 'provider_refusal')
      ) {
        title = refusedLines.join(' ');
        tone = 'warning';
      } else rows.splice(answered ? 2 : 0, 0, ...refusedLines);
      // #193 (go-v2.69): a run Opus 5.6 declined, on a start whose only route was a Claude subscription. With the
      // fallback on, a `go` or `run` that finished on it continues the same target at once on the ordinary route (the
      // command's next run); otherwise its card says how to.
      const declinedSolve = workflow.tasks
        .flatMap((task) => {
          const refusal = task.role === 'solve' ? solveRefusals.get(task.id) : undefined;
          return refusal?.model === solveOnlyModel ? [refusal] : [];
        })
        .at(-1);
      const declinedNo = resultTarget?.targetNo ?? null;
      if (
        declinedSolve &&
        declinedNo !== null &&
        workflow.closeReason === 'provider_refusal' &&
        startRoutes.length === 1
      ) {
        // An explicit run's own options (its slot, `--fresh`, a hint); otherwise the providers the attempt ran on.
        const declinedRun =
          command.kind === 'run'
            ? `${name} ${attemptRetry(command)}`
            : `${name} run CH-${declinedNo}${keepProviders('run', await attemptNarrowedTo(workflow, at))}${slotOption}${checkOptions}`;
        // A continuation inherits the declined run's work, with no hint: a run that excluded earlier research or gave a
        // hint (as an option or typed when asked) is not continued on its own, nor one given a results path (the
        // declined run's folder holds it), nor one whose folder could not be written (`sync` would find the new run).
        const continuing =
          ending === 'finished' &&
          gathered &&
          (!workflow.runId || folderWritten) &&
          fallbackOn &&
          (command.kind === 'go' || command.kind === 'run') &&
          (workflow.command === 'go' || workflow.command === 'run') &&
          !(command.kind === 'run' && (command.fresh || command.hint)) &&
          started?.fresh !== true &&
          started?.hint === undefined &&
          !(command.kind === 'go' && command.path !== null) &&
          !handoff?.destination &&
          !handoff?.fallback &&
          !!at &&
          !at.signal.aborted;
        if (continuing) {
          notices.declined = {
            workflowId: workflow.id,
            targetNo: declinedNo,
            model: ordinaryName,
            run: declinedRun,
            accountId: at!.session.accountId,
            ...(slot !== undefined && { slot }),
          };
          title = fallbackLine(declinedNo, declinedSolve.category, ordinaryName);
        } else rows.push(declinedRunLine(declinedRun, ordinaryName));
      }
      // #193 (go-v2.69, server #147): a fallback the service accepted but could not admit is spent; a new run is next.
      if (handoff?.fallback && workflow.closeReason === 'reservation_lost') {
        title = fallbackFailedLine(
          'not_admitted',
          handoff.fallback.targetNo,
          handoff.fallback.run,
          handoff.fallback.model
        );
        tone = 'warning';
      }
      if (open.length)
        rows.push(
          openLeadAdvice(
            open.length,
            command.kind === 'run'
              ? `${name} ${attemptRetry(continueTarget ? { ...command, target: continueTarget } : command)}`
              : continueTarget
                ? `${name} run ${continueTarget}${keepProviders('run', await attemptNarrowedTo(workflow, at).catch(() => null))}${slotOption}${checkOptions}`
                : null
          )
        );
      const subject = resultTarget ? targetSubject(resultTarget) : '';
      const pages = resultTarget ? publicPageRows(context.profile, resultTarget.targetNo) : [];
      locations.push(...pages);
      // #192 (W5): the same end, for `go --json`'s summary; nothing more is read without one.
      if (options.summary)
        summary({
          outcome: workflowOutcome(workflow.status),
          closeReason: workflow.closeReason ?? null,
          headline: title,
          target: resultTarget
            ? { id: resultTarget.targetNo ? `CH-${resultTarget.targetNo}` : null, title: resultTarget.title }
            : null,
          stages: [...new Set(workflow.tasks.map((task) => task.role))],
          lanes: lanes ?? (at ? await summaryLanes(workflow, at) : []),
          results: workflow.results.map((result) => ({
            outcome: result.outcome,
            review: result.review ?? null,
            targetMatch: result.targetMatch ?? null,
          })),
          targetUrl:
            pages.flatMap((row) => (typeof row !== 'string' && row.label === 'Public page' ? [row.value] : []))[0] ??
            null,
          resultsFolder: summaryFolder,
          ...(laneRefusals.length && { laneRefusals: [...laneRefusals] }),
        });
      await ui.card({ tone, title, compact: true, subject, rows: [...rows, ...locations] });
    }
    // 0.1.25: a GO followed by a new one names no next step; the new GO is it. #193: nor does a run the command
    // continues on the ordinary route.
    if (runless(workflow.command) || span?.settled || notices.declined) return null;
    const next = action ? action.read : await nextAction();
    summary({ next: next?.command ?? null });
    return next;
  };
  /**
   * #192 (W5): each task of the attempt with the model and route it ran on, read within the same short bound as the
   * solver names; a task that cannot be read is left out. A solve's computation is read from its saved preparation,
   * so a resumed run reports a solve an earlier command ran without the sandbox.
   */
  /** #192: the providers whose solves in `workflow` were prepared on this machine without computation. */
  const savedComputationOff = async (workflow: LaunchWorkflow, session: LaunchSession): Promise<Set<string>> => {
    const off = new Set<string>();
    const executions = await session.entry().then(
      (entry) => entry.executions,
      () => []
    );
    const executionsRoot = path.join(workRoot(context, session.accountId, session.invocationId), 'executions');
    for (const header of workflow.tasks) {
      if (header.role !== 'solve') continue;
      const execution = executions.findLast((value) => value.taskId === header.id);
      const prepared = execution
        ? await loadLaunchPrepared(executionsRoot, execution.clientExecutionId).catch(() => null)
        : null;
      if (prepared?.request.task.launch.computationOff) off.add(prepared.request.task.model.provider);
    }
    return off;
  };
  const summaryLanes = async (
    workflow: LaunchWorkflow,
    at: { session: LaunchSession; signal: AbortSignal }
  ): Promise<RunLane[]> => {
    const lookup = AbortSignal.any([at.signal, AbortSignal.timeout(solverNameBoundMs)]);
    const executions = await at.session.entry().then(
      (entry) => entry.executions,
      () => []
    );
    const executionsRoot = path.join(workRoot(context, at.session.accountId, at.session.invocationId), 'executions');
    const lanes: RunLane[] = [];
    for (const header of workflow.tasks) {
      if (lookup.aborted) break;
      const task = await at.session.task(header.id, lookup).catch(() => null);
      if (!task) continue;
      const { provider, modelId, mode } = task.profile.model;
      let computation: RunLane['computation'];
      if (header.role === 'solve') {
        const authorized = !!(task.profile as { computation?: unknown }).computation;
        const execution = executions.findLast((value) => value.taskId === header.id);
        const prepared = execution
          ? await loadLaunchPrepared(executionsRoot, execution.clientExecutionId).catch(() => null)
          : null;
        computation = !authorized
          ? 'none'
          : prepared
            ? prepared.request.task.launch.computationOff
              ? 'none:sandbox_unavailable'
              : 'sandboxed'
            : undefined;
      }
      lanes.push({
        role: header.role,
        state: header.state,
        provider,
        model: modelId,
        route: mode,
        ...(computation ? { computation } : {}),
      });
    }
    return lanes;
  };
  // Prompts: scripted in tests, the terminal otherwise. Outside an interactive terminal every answer is null.
  const prompts: LaunchPrompts = options.prompts ?? terminalPrompts(ui);
  // The session a failed command may still hold a lease under: a decision takes the lease again before its
  // request, outside the driver, and a cancel or an error there must not leave it held until it lapses.
  let held: LaunchSession | null = null;
  let attempted = false;
  // #164: the attempt lock this command holds, given back however it ends.
  let releaseAttempt = null as (() => Promise<void>) | null;
  // 0.1.25: an interrupted save another command left is finished or set aside on the next read, with one line.
  const stopRecoveryLines = onJournalRecovery((recovery) => void say(journalRecoveryLine(recovery)));
  // 0.1.29: a save that waits for another command's (parallel slots on one account) says so once per command, across
  // its GOs and handoffs.
  const stopWaitLines = onJournalWait(() => {
    if (notices.journalWaitTold) return;
    notices.journalWaitTold = true;
    void say(journalWaitLine);
  });
  const stopSizeLines = onJournalSize((bytes) => {
    if (notices.journalSizeTold) return;
    notices.journalSizeTold = true;
    void say(journalSizeLine(bytes));
  });
  try {
    return options.signal ? await work(options.signal) : await withInterrupt(work);
  } catch (error) {
    // #164: queued progress is written before the lines that end the command, so its next step stays the last line.
    await settled;
    if (command.kind === 'publish' && command.draftAttemptId) {
      if (error instanceof NoveltyIndexError || error instanceof PublicationHandoffError) {
        await ui.line(error.message);
        return EXIT.setup;
      }
      if (error instanceof ImmutableFileError || (error instanceof ProviderError && error.kind === 'storage')) {
        await ui.line('Check that the saved receipt and draft are private files owned by this account.');
        return EXIT.setup;
      }
    }
    if (held) await giveBackLease(held, 'client_stopped').catch(() => {});
    if (
      error instanceof PromptCancelled ||
      (error instanceof Error && error.name === 'AbortError') ||
      // Ctrl+C during a request is a cancellation, not an unreachable service.
      (error instanceof TransportError && error.failure === 'aborted')
    ) {
      await ui.line(
        attempted
          ? `Cancelled. No new provider work will start. Run ${name} resume${slotOption} to reconcile retained work.`
          : command.kind === 'verify'
            ? // #164: a cancelled check keeps its saved phases; the same command continues it.
              `Cancelled. No further requests were made. Run ${name} ${retry()} again to continue a saved check.`
            : 'Cancelled. No further requests were made.'
      );
      return EXIT.interrupted;
    }
    if (error instanceof LaunchServiceError) {
      if (
        command.kind === 'close' &&
        ['NOT_LATEST', 'LEASE_LOST', 'REVISION_CONFLICT', 'CONTENT_CONFLICT', 'INVALID_TRANSITION'].includes(error.code)
      ) {
        await ui.line(
          `The attempt changed before closure. Run ${name} close${slotOption} again to review its current state.`
        );
        return EXIT.setup;
      }
      if (signingIn && error.code === 'WORKFLOW_ACTIVE') return EXIT.setup;
      if (error.code === 'DEV_MODE_UNAVAILABLE') {
        await ui.line(
          releaseBuild
            ? `Sign-in is not available at ${context.profile.backendOrigin} right now. Try ${name} login again later.`
            : 'The local backend has not enabled development login. Enable its explicit development mode before retrying login.'
        );
        return EXIT.connectivity;
      }
      if (['AUTH_EXPIRED', 'AUTH_REVOKED', 'AUTH_REQUIRED'].includes(error.code)) {
        if (attempted) {
          await ui.line('Your session has ended. Retained work is kept.');
          await ui.line(`Run ${name} login, then ${name} resume${slotOption}`);
        } else
          await ui.line(
            `Run ${name} login to begin. The service rejected this ${releaseBuild ? '' : 'development '}session; retained work is kept.`
          );
        return EXIT.setup;
      }
      // go-v2.54 (#164): a refusal for maintenance says when to come back, in the window's own words.
      const down = maintenanceRefusal(error);
      if (down) {
        await ui.line(down);
        if (attempted)
          await ui.line(`Retained work is kept. Run ${name} resume${slotOption} to continue it after maintenance.`);
        return EXIT.connectivity;
      }
      // 0.1.26: a web page from something in front of the service, in place of its reply, is said as that, with its
      // status: the request never reached the service.
      const edge = edgeWords(error);
      if (edge) {
        summary({ edgeStatus: error.edgeStatus! });
        await ui.line(edge);
        if (attempted) await ui.line(`Retained work is kept. Run ${name} resume${slotOption} to reconcile it.`);
        if (command.kind === 'verify')
          await ui.line(`Run ${name} ${retry()} again to reconcile saved verification work.`);
        return EXIT.connectivity;
      }
      // C2: the service's own words come first whenever it sent some; this client's text stands in only without them.
      const said = serviceWords(error);
      const update = updateAdvice(context.profile, name);
      // #164: the request ID is said first, so what to do stays the last line.
      if (error.requestId) await ui.line(`Request ID: ${error.requestId}`);
      await ui.line(
        error.code === 'WORKFLOW_ACTIVE'
          ? 'The latest invocation still has a live worker lease. Wait for that command to stop or its lease to expire before resuming.'
          : error.code === 'RATE_LIMITED' || (error.code === 'FORBIDDEN' && error.retryAfterSeconds !== null)
            ? `${said ?? 'The ColdHarvest service is limiting requests from this client.'} Try again in ${waitWords(error.retryAfterSeconds ?? 60)}${
                // C6: the new-guest budget is per address; an account is not limited by it.
                error.operation === 'guestLogin' ? `, or sign in: ${name} login` : ''
              }.`
            : error.code === 'PROTOCOL_UNSUPPORTED'
              ? said
                ? `${said} To update: ${update}, then run the command again.`
                : `This ColdHarvest CLI is out of date for the service. Update it (${update}) and run the command again.`
              : error.code === 'FORBIDDEN'
                ? (said ??
                  (runless(command.kind)
                    ? 'The service did not authorize this admin operation.'
                    : `The service did not authorize this ${releaseBuild ? '' : 'local '}request.`))
                : (error.policyRoute ??
                  (said
                    ? `${said} (${error.code})`
                    : `${releaseBuild ? 'Service' : 'Local service'} error: ${error.code}.`))
      );
      if (attempted) await ui.line(`Retained work is kept. Run ${name} resume${slotOption} to reconcile it.`);
      if (command.kind === 'verify')
        await ui.line(`Run ${name} ${retry()} again to reconcile saved verification work.`);
      return EXIT.connectivity;
    }
    if (error instanceof TransportError) {
      await ui.line(
        error.failure === 'refused'
          ? `Could not connect to ${backend}.`
          : releaseBuild
            ? `Service request failed: ${error.failure}${error.code ? ` (${error.code})` : ''}.`
            : `Local service request failed: ${error.failure}.`
      );
      await ui.line(`Endpoint: ${context.profile.backendOrigin}`);
      if (command.kind === 'verify')
        await ui.line(`Run ${name} ${retry()} again to reconcile saved verification work.`);
      if (command.kind === 'novelty')
        await ui.line(
          `When ${backend} is available, run ${name} sync for a pending check or retry ${name} ${retry()} to start one.`
        );
      else
        await ui.line(
          `${releaseBuild ? 'When ColdHarvest is reachable again,' : 'Start the local backend, then'} ${attempted ? `run ${name} resume${slotOption} to reconcile retained work` : `retry ${name} ${retry()}`}. ${automaticRetryWords(error)}`
        );
      return EXIT.connectivity;
    }
    // #164: the run index's stop ends with what to do: wait for the other command, or repair it.
    if (error instanceof NoveltyIndexError) {
      await ui.line(indexStopLine(error, name, retry(), slotOption));
      return EXIT.setup;
    }
    // 0.1.25: records a newer ColdHarvest wrote ask for an update, not a repair, and name no files.
    // A start that may already have reached the service is continued with `resume`, never started again.
    if (error instanceof LaunchJournalError && error.reason === 'newer') {
      await ui.line(
        newerRecordsLine(
          context.profile,
          name,
          context.standalone,
          attempted
            ? { command: `${name} resume${slotOption}`, resume: true }
            : handoff?.run !== undefined
              ? { command: `${name} run CH-${handoff.run}${slotOption}${ownProviders()}${checkOptions}`, resume: false }
              : undefined
        )
      );
      return EXIT.setup;
    }
    if (error instanceof LaunchJournalError || error instanceof PrivateStoreError) {
      // #164: a busy journal is usually another command at work; a lock it cannot attribute is recovered.
      const busyJournal = error instanceof LaunchJournalError && error.reason === 'busy';
      await ui.line(
        error instanceof PrivateStoreError && error.reason === 'busy'
          ? 'Local credentials/settings are busy. Wait for the other command to finish, then retry.'
          : busyJournal
            ? `Another ${name} command is using this account's journal, or one that stopped left its lock. Existing records were preserved.`
            : error.message
      );
      const journalAccount = error instanceof LaunchJournalError ? (error.accountId ?? activeAccountId) : undefined;
      if (error instanceof LaunchJournalError && error.archive) {
        // One compacted attempt's archive failed its checks: only what needs that attempt stops; it names the file.
        await ui.path(error.archive.file, 'Archived attempt records:');
        await ui.line(`Keep this file as it is; don't delete it. What to do: ${LOCAL_RECORDS_HELP}`);
      } else if (error instanceof LaunchJournalError && journalAccount) {
        const file = path.join(launchJournalRoot(context.env, context.profile), `${journalAccount}.json`);
        await ui.path(file, 'Account journal:');
        await ui.path(`${file}.lock`, 'Journal lock:');
        await ui.path(`${file}.<UUID>.tmp`, 'Staged journal files:');
        await ui.line(
          busyJournal
            ? busyJournalStep(name, attempted, handoff?.run, slotOption)
            : `Keep these files as they are; don't delete them. What to do: ${LOCAL_RECORDS_HELP}${
                attempted
                  ? `. Once they can be used, run ${name} resume${slotOption} to continue this attempt; don't start it again.`
                  : ''
              }`
        );
      }
      return EXIT.setup;
    }
    // Anything else is a defect of this client. It is not shown as a stack trace, and retained work is
    // not touched.
    await ui.line('ColdHarvest failed unexpectedly.');
    // Its cause is named (a full disk is not a client defect), as text only: no stack, nothing unprintable.
    if (error instanceof Error && error.message)
      await ui.line(`Cause: ${sanitizeTerminalText(error.message, { maxLength: 500 })}`);
    if (attempted) await ui.line(`Retained work is kept. Run ${name} resume${slotOption} to reconcile it.`);
    return EXIT.internal;
  } finally {
    stopRecoveryLines();
    stopWaitLines();
    stopSizeLines();
    await releaseAttempt?.().catch(() => {});
    // Whatever ended the command, queued progress is written before the terminal is released.
    await settled;
    await ui.close();
  }
}
/**
 * The description the participant typed last: the newest journaled revision in any state, else the text the
 * attempt was started with.
 */
function submittedText(entry: LaunchInvocation): string | undefined {
  const revised = entry.operations.findLast((operation) => operation.operation === 'reviseTarget');
  const text =
    (revised?.body as { text?: unknown } | null | undefined)?.text ??
    (entry.startRequest as { text?: unknown } | null)?.text;
  return typeof text === 'string' ? text : undefined;
}
/**
 * Whether a route can run on this machine: a subscription route through the installed CLI's own login; an
 * API-key route with this account's provider key stored here and the notice about using it accepted.
 */
function usable(account: LaunchAccount, route: { provider: string; mode: string }): boolean {
  if (route.mode === 'subscription') return true;
  const key = (account.keys as Record<string, string | null | undefined>)[route.provider];
  return route.mode === 'api_key' && !!key && account.disclosures.byok === BYOK_VERSION;
}
/**
 * Whether stored setup lets research start in this build: the notice is accepted and every enabled route is
 * one a start accepts. An API-key route without its key here is not, so `login` leads such an account into
 * setup instead of calling it ready.
 */
function ready(account: LaunchAccount, only?: ReadonlySet<string> | null): boolean {
  // go-v2.63: a command that uses only some of the saved providers needs only those ready here.
  const routes = startRoutes(account).filter((route) => !only || only.has(route.provider));
  return (
    account.disclosures.contribution === LAUNCH_CONTRIBUTION_VERSION &&
    routes.length > 0 &&
    routes.every((route) => usable(account, route))
  );
}
/** One route per enabled provider: the subscription route when both modes are enabled. */
/** Lessons the service's publication rules would refuse, left out before publishing (#158). */
function droppedText(dropped: DroppedLessons | undefined) {
  if (!dropped) return '';
  const reasons = [
    [dropped.uncited, 'cited no citable run'],
    [dropped.namesRun, 'named a run in their text'],
    [dropped.identifier, 'carried an identifier'],
    [dropped.length, 'exceeded the length limit'],
  ] as const;
  const named = reasons.filter(([n]) => n > 0).map(([n, why]) => n + ' ' + why);
  const total = reasons.reduce((sum, [n]) => sum + n, 0);
  return total ? ' ' + total + ' lesson' + (total === 1 ? '' : 's') + ' left out (' + named.join('; ') + ').' : '';
}
/** go-v2.63: the reason a plan gives for a saved provider its start did not route. */
const notRouted = 'not_routed';
function startRoutes(account: LaunchAccount) {
  const byProvider = new Map<string, { provider: string; mode: string }>();
  for (const choice of account.settings.preferences.providers) {
    const held = byProvider.get(choice.provider);
    if (!held || (held.mode !== 'subscription' && choice.mode === 'subscription'))
      byProvider.set(choice.provider, choice);
  }
  return [...byProvider.values()];
}
function terminalPrompts(ui: LocalUi): LaunchPrompts {
  const target = ui.targetPrompts();
  // Every choice offers "decide later", and that is what is preselected: nothing that calls a provider,
  // ends a target or closes an attempt is ever one keypress away.
  const select = async <T extends string>(
    message: string,
    choices: readonly { value: T; label: string }[],
    signal: AbortSignal
  ): Promise<T | null> => {
    const answer = await ui.choose<T | 'later'>(
      message,
      [{ value: 'later', label: 'Decide later' }, ...choices],
      'later',
      signal
    );
    return answer === 'later' ? null : answer;
  };
  return {
    runHint: (initial, signal) => ui.inputText(runHintPrompt, initial, () => undefined, signal),
    targetText: async (initial, signal) => (target ? targetTextSchema.parse(await target.text(initial, signal)) : null),
    confirmTarget: (resolved, signal) =>
      select<'confirm' | 'revise' | 'withdraw'>(
        resolved ? 'Attempt exactly this target?' : 'How do you want to continue?',
        [
          ...(resolved ? [{ value: 'confirm' as const, label: 'Yes, attempt this target (calls providers)' }] : []),
          { value: 'revise', label: 'No, let me describe it again (calls the resolver)' },
          { value: 'withdraw', label: 'Withdraw this target' },
        ],
        signal
      ),
    continueSearch: async (signal) => {
      const answer = await select<'stop' | 'continue'>(
        'Search up to three more cycles?',
        [
          { value: 'continue', label: 'Continue (calls providers)' },
          { value: 'stop', label: 'Stop the search and close this attempt' },
        ],
        signal
      );
      return answer === null ? null : answer === 'continue';
    },
    restartOrWithdraw: (signal) =>
      select<'restart' | 'withdraw'>(
        'The resolver failed. How do you want to continue?',
        [
          { value: 'restart', label: 'Restart the resolver (calls a provider)' },
          { value: 'withdraw', label: 'Withdraw this target' },
        ],
        signal
      ),
    closeAttempt: async (signal) => {
      const answer = await select<'close'>(
        'Close this attempt?',
        [{ value: 'close', label: 'Close this attempt (sends nothing to a provider)' }],
        signal
      );
      return answer === null ? null : true;
    },
    // #164: waiting is the default: the lost work may still be running where this command cannot see it.
    unknownOutcome: async (signal) => {
      const answer = await ui.choose<'wait' | 'continue' | 'close'>(
        'Continue this attempt?',
        [
          { value: 'wait', label: 'Wait (exit without changes)' },
          { value: 'continue', label: 'Continue in a new session (starts the lost work again and costs again)' },
          { value: 'close', label: 'Close this attempt (sends nothing to a provider)' },
        ],
        'wait',
        signal
      );
      return answer === 'wait' ? null : answer;
    },
    // Not the shared `select`: its "decide later" would not be true here. The attempt has started at the
    // participant's own command and there is no later for this choice, so the two answers say what each
    // does, and the preselected one is the command that was given.
    routeCheck: async (signal) =>
      (await ui.choose<'start' | 'check'>(
        'Run the route check before this attempt works?',
        [
          { value: 'start', label: 'Start the attempt without the check' },
          { value: 'check', label: 'Run the route check first (one small provider call per route)' },
        ],
        'start',
        signal
      )) === 'check'
        ? true
        : null,
  };
}

/** #164: the stops that end a command with its next step as the last line. */
const endsWithNextStep: readonly DriverStop['kind'][] = [
  'interrupted',
  'lease',
  'busy',
  'waiting',
  'usage_exhausted',
  'usage_wait',
  'time_limit',
  'limit_paused',
  'blocked',
];

/** #164: whether another command's live lease now holds the attempt: that command carries it on, not this one. */
function heldElsewhere(workflow: LaunchWorkflow, workerId: string, now = Date.now()): boolean {
  return !!workflow.lease && workflow.lease.workerId !== workerId && Date.parse(workflow.lease.expiresAt) > now;
}
