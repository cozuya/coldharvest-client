import { PublicationReferenceRefusal } from './links.ts';
import { isDeepStrictEqual } from 'node:util';
import type { StageEstimateLine } from '../stage-estimates.ts';
import type {
  ReadmeScopeDecision,
  ReadmeScopeInput,
  SavedReadmeReviewSpend,
  ReadmeReviewAdmission,
} from './scope-review.ts';
import { SavedReadmeReviewError } from './scope-review.ts';
import { spendBasis } from '../spend-label.ts';
import { elapsedText, runStage, type StageUi } from '../../ui/stage.ts';
import { providerName } from '../../ui/names.ts';
import { PublicationHandoffError } from './record.ts';
import { settlePublicationTopics } from './recovery.ts';
import { deliverPublicationHandoff, noPublicationOutreach, outreachNotOffered, outreachOffered } from './handoff.ts';
import { publicationSubjectTopics, pendingTopicMessage, PublicationTopicConflict } from './metadata.ts';
import { publicationPresentation, publicationHeadline, type PublicationResultFacts } from './presentation.ts';
import { publicationSearchEvidence } from './prior-art.ts';
import { priorArtDraft, publicationAnswer } from './readme.ts';
import { draftPrivacy, type SavedPublicationAuthor } from './author.ts';
import { routeReserveMicrousd } from '../route-check.ts';
import {
  githubPublicationRepoSchema,
  transportDigest,
  type VerificationCheck as VerifiedCheck,
} from '@coldharvest/contracts/go-v2';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { EXIT, type ExitCode } from '../../exit-codes.ts';
import { usdText } from '../../providers/usage-report.ts';
import { sanitizeTerminalText } from '../../text.ts';
import type { LocalUi } from '../../ui/local.ts';
import { PublicationStopError } from './model.ts';
import {
  publicationSlugSuggestion,
  publicationRepositoryPrefix,
  type PublicationGitHub,
  type PublicationSlugPrompt,
} from './github.ts';
import {
  authorPublication,
  publicationModelRequest,
  inspectPublicationModelInput,
  publicationCapMicrousd,
  publicationAttribution,
  type PublicationAuthor,
  type PublicationModelRequest,
  type PublicationRoute,
} from './model.ts';
import {
  extractPublicationRecipients,
  publicationEmail,
  publicationSearchSummary,
  validatePublicationOutreach,
  type PublicationNovelty,
  type PublicationOutreachInput,
} from './outreach.ts';
import {
  assemblePublicationPackage,
  stagePublicationSources,
  validatePublicationSources,
  validatePublicationDraft,
  type PublicationPackageInput,
} from './package.ts';
import { publicationScanner, publicationTextCheck, type PublicationExclusions } from './privacy.ts';
import { inspectPublicationSources, validatePublicationPackage, type IsolatedPublicationRunner } from './validation.ts';
import type { PublicationRecord } from './record.ts';
import {
  publicationPoserCredit,
  publicationPoserDisplayName,
  validatePublicationPoserName,
  type publicationPoserAttribution,
} from './poser.ts';
import { publicationSourceExcerpts } from './source-excerpts.ts';
import { publicationRestatement } from './restatement.ts';
import type { ReviewedProofCitation } from './reviewed-proof.ts';
export type { PublicationRecord } from './record.ts';

/** #92 B6: make the two decisions distinct, including when resuming a saved draft. */
export const publicationWarnings = [
  'Prepare the documents and review the README’s scope.',
  'You’ll confirm creation of a private GitHub repository separately.',
  'Only you decide whether to make it public or send email.',
  'Review the model-written documents and statement match before sharing.',
  'The search cannot establish novelty.',
];

export const publicationWarning = publicationWarnings.join(' ');

type NoveltyCheck = { id: string } & (PublicationNovelty | { verdict: 'prior_found'; checkedAt: string });
type VerificationCheck = { id: string; checkedAt: string; passed: boolean; needsRecheck?: boolean };

function draftingSpend(amount: number | null, mode: string) {
  return amount === null ? 'unmeasured' : usdText(amount) + ' ' + spendBasis([mode]);
}

export interface PublicationAttempt {
  id: string;
  target: string;
  title: string;
  result: 'standard_met' | 'partial';
  /** The index adapter supplies the latest records, including a superseding failed verification. */
  latestVerification: VerificationCheck | null;
  latestNovelty: NoveltyCheck | null;
  earlierRepos: readonly string[];
  localEvidenceAvailable?: boolean;
  publicationBlock?: string;
  /** No check on this revision, distinct from a search with no qualifying report. */
  missingSearch?: boolean;
  /**
   * An attempt solved on another machine whose check is here: the folders that machine needs to publish it (the
   * check's `verify-*` folder and its evidence workspace), and this machine's ColdHarvest state folder they sit under.
   */
  elsewhereCopy?: { folders: readonly string[]; stateRoot: string };
}

export interface PublicationSelection {
  attemptId: string;
  verifyCheckId: string;
  noveltyCheckId: string;
}

export interface PublicationEvidence {
  selection: PublicationSelection;
  runNumber?: number;
  /**
   * #156 H2-1: the fetched novelty check's publication text. The author states the text the participant chose
   * from, so the two must agree; a check corrected since the list was read is chosen again.
   */
  novelty?: NoveltyCheck;
  resultFacts: PublicationResultFacts;
  verifiedProofExport?: string;
  formalScope?: NonNullable<VerifiedCheck['statement']>['scope'];
  /** go-v2.57: the checked statement's fidelity label, which the publication carries. Older checks have none. */
  fidelity?: VerifiedCheck['fidelity'];
  /** #192 W8f: the reviewer of a supplied formalization (no ColdHarvest model wrote it) and its verdict on the question. */
  suppliedFormalization?: {
    reviewer: string;
    verdict: NonNullable<NonNullable<VerifiedCheck['review']>['targetVerdict']> | null;
  };
  literature?: readonly {
    title: string;
    authors: readonly string[] | null;
    year: number | null;
    url: string;
  }[];
  subjects?: readonly string[];
  informalCitations?: readonly ReviewedProofCitation[];
  recordedCitations?: { urls: readonly string[]; originals: readonly { url: string; title: string | null }[] };
  package: Omit<PublicationPackageInput, 'documents' | 'noveltyDate'>;
  outreach: Omit<PublicationOutreachInput, 'novelty'>;
  poserAttribution?: NonNullable<ReturnType<typeof publicationPoserAttribution>>;
  exclusions: PublicationExclusions;
  publicEvidence: readonly string[];
}

export interface PublicationWorkflow {
  /** The command this run was invoked by (`ch`, `coldharvest` or `npx coldharvest`), for the hints it prints. */
  commandName: string;
  attemptSelector?: (attemptId: string) => Promise<string>;
  showPublished?: boolean;
  /**
   * `publish <selector>`: the attempts it names, resolved over the whole index (`resolvePublicationSelector`),
   * published ones included. One eligible match in an interactive terminal skips the picker; several narrow it.
   */
  named?: { selector: string; attemptIds: ReadonlySet<string> };
  /** Whether questions can be asked here. The picker is skipped only where the next confirmation can be answered. */
  interactive?: boolean;
  /** Reads the current index both for the picker and at the repository creation boundary. */
  readAttempts(signal: AbortSignal, selectedAttemptId?: string): Promise<readonly PublicationAttempt[]>;
  resolveRoute(signal: AbortSignal): Promise<PublicationRoute>;
  /** go-v2.53 (#162): the owner's line for how long a part usually takes, or null when the service lists none. */
  stageEstimate?: StageEstimateLine;
  now: Date;
  signal: AbortSignal;
  workParent: string;
  /** Private participant storage that survives cleanup of the disposable work directory. */
  recoveryParent: string;
  ui: StageUi & Pick<LocalUi, 'choose' | 'confirm'> & Partial<Pick<LocalUi, 'card' | 'inputText' | 'path' | 'outro'>>;
  /** #92 B6: the original sources whose byline could not be read, once the evidence is read. */
  unreadBylines?: () => readonly string[];
  handoff(attemptId: string, publication: PublicationRecord): Promise<void>;
  promptSlug: PublicationSlugPrompt;
  connectGitHub(signal: AbortSignal): Promise<PublicationGitHub>;
  readEvidence(selection: PublicationSelection, signal: AbortSignal): Promise<PublicationEvidence>;
  author(...args: [...Parameters<PublicationAuthor>, binding: string]): ReturnType<PublicationAuthor>;
  reviewReadme(
    input: ReadmeScopeInput,
    ceiling: number,
    signal: AbortSignal,
    binding: string,
    confirmNewReview?: (remaining: number) => Promise<boolean>
  ): Promise<ReadmeScopeDecision>;
  checkAuthorAccess?(context?: {
    binding: string;
    selection: PublicationSelection;
    attribution: ReturnType<typeof publicationAttribution>;
  }): Promise<void> | void;
  /** #143: one small task on the publication author route, after consent and before paid work starts. */
  checkAuthorRoute?(): Promise<void>;
  /**
   * N3 (go-v2.34): whether the service would record these checks now: null when it would, otherwise the reason's
   * fixed text. Read before any paid drafting and again before the GitHub repository is created.
   */
  checkEligibility?(selection: PublicationSelection, signal: AbortSignal): Promise<string | null>;
  packageScanned?(inventory: string, suggestion?: string): Promise<boolean>;
  savedReviewSpend?(binding: string, executionId: string): Promise<SavedReadmeReviewSpend | null>;
  reviewAdmission?(
    input: ReadmeScopeInput,
    ceiling: number,
    binding: string,
    executionId?: string,
    fingerprintUnknown?: boolean
  ): Promise<ReadmeReviewAdmission>;
  prepareReplay?(): Promise<void>;
  certifyProof(root: string, signal: AbortSignal): Promise<string>;
  authorStopUnconfirmed?(): Promise<boolean>;
  recoverAuthors?(
    draft: PublicationModelRequest,
    binding: string,
    signal: AbortSignal
  ): AsyncIterable<SavedPublicationAuthor>;
  runner: {
    run(root: string, entry: './verify.sh', signal: AbortSignal): ReturnType<IsolatedPublicationRunner['run']>;
  };
  /** Appends to this attempt's local history and resolves once the exact receipt is durable. */
  record(attemptId: string, publication: PublicationRecord): Promise<void>;
}

function eligibleChecks(attempt: PublicationAttempt) {
  const verify = attempt.latestVerification;
  const novelty = attempt.latestNovelty;
  if (
    !verify?.passed ||
    verify.needsRecheck ||
    !novelty ||
    novelty.verdict === 'prior_found' ||
    (novelty.verdict === 'prior_partial' && attempt.result !== 'standard_met')
  )
    return null;
  return { verify, novelty };
}

function publicationCandidates(attempts: readonly PublicationAttempt[]) {
  const targetCounts = new Map<string, number>();
  const selectable = attempts.flatMap((attempt) => {
    if (attempt.publicationBlock || attempt.localEvidenceAvailable === false) return [];
    const eligible = eligibleChecks(attempt);
    if (!eligible) return [];
    targetCounts.set(attempt.target, (targetCounts.get(attempt.target) ?? 0) + 1);
    return [{ attempt, ...eligible }];
  });
  return selectable.map(({ attempt, verify, novelty }) => {
    const label = sanitizeTerminalText(attempt.target) + ' · ' + sanitizeTerminalText(attempt.title, { maxLength: 32 });
    const hint = 'Verified ' + verify.checkedAt.slice(0, 10) + ' · Novelty checked ' + novelty.checkedAt.slice(0, 10);
    const identified =
      targetCounts.get(attempt.target)! > 1 ? label + ' · Attempt ' + sanitizeTerminalText(attempt.id) : label;
    // #92 B6: the select names how many earlier repositories there are; the card lists them.
    const earlier = attempt.earlierRepos.map((repo) => sanitizeTerminalText(repo));
    return {
      selection: { attemptId: attempt.id, verifyCheckId: verify.id, noveltyCheckId: novelty.id },
      title: attempt.title,
      target: attempt.target,
      verifiedAt: verify.checkedAt,
      novelty: { ...novelty },
      hint,
      label: earlier.length
        ? identified + ' · ' + earlier.length + ' earlier repositor' + (earlier.length === 1 ? 'y' : 'ies')
        : identified,
      earlier,
    };
  });
}

const needsSearch = (attempt: PublicationAttempt) =>
  attempt.missingSearch === true &&
  !attempt.latestNovelty &&
  attempt.latestVerification?.passed &&
  !attempt.latestVerification.needsRecheck &&
  !attempt.publicationBlock &&
  attempt.localEvidenceAvailable === true;

/** A CH number the participant named that a refresh now gives to this attempt under another number. */
function renamedTarget(options: PublicationWorkflow, attempt: Pick<PublicationAttempt, 'target'>): string | null {
  const selector = options.named?.selector;
  if (!selector || !/^CH-/u.test(selector) || attempt.target === selector) return null;
  return (
    selector +
    ' is now ' +
    attempt.target +
    '. Run ' +
    options.commandName +
    ' publish ' +
    attempt.target +
    ' to publish it.'
  );
}

export async function runPublication(options: PublicationWorkflow): Promise<ExitCode> {
  const { ui, signal } = options;
  signal.throwIfAborted();
  const named = options.named;
  const selector = named?.selector;
  const attempts = [...(await options.readAttempts(signal))].filter(
    (attempt) => !named || named.attemptIds.has(attempt.id)
  );
  signal.throwIfAborted();
  const nothing = selector ? 'Nothing to publish for ' + selector + '.' : 'Nothing to publish.';
  if (selector && !attempts.length) {
    // The selector names an attempt in the index, but none of its results is one publish can take.
    await ui.line(nothing + ' It has no solved or partial result that can be checked and published.');
    return EXIT.ok;
  }
  // A named target is shown even if it was published before, as --all shows every result.
  const isVisible = (attempt: PublicationAttempt) =>
    options.showPublished || !!selector || !attempt.earlierRepos.length;
  const pending = attempts.filter((attempt) => isVisible(attempt) && needsSearch(attempt));
  // The listing may predate a search on another machine. Confirm this one gap through the same
  // per-attempt refresh used before creation. A newly eligible result goes through the normal picker.
  if (
    ui.card &&
    ui.outro &&
    pending.length === 1 &&
    !attempts.some((attempt) => isVisible(attempt) && eligibleChecks(attempt))
  ) {
    const stale = pending[0]!;
    const fresh = await options.readAttempts(signal, stale.id).catch(() => null);
    signal.throwIfAborted();
    if (!fresh) {
      await ui.line(
        'Could not confirm the latest checks. Run ' + options.commandName + ' sync to refresh the history.'
      );
      return EXIT.ok;
    }
    const current = fresh.find((attempt) => attempt.id === stale.id);
    const moved = current && renamedTarget(options, current);
    if (moved) {
      await ui.line(moved);
      return EXIT.usage;
    }
    if (current && isVisible(current) && needsSearch(current)) {
      const hint = (await options.attemptSelector?.(current.id).catch(() => current.id)) ?? current.id;
      signal.throwIfAborted();
      await ui.card({
        compact: true,
        tone: 'warning',
        title: current.target + ' needs an earlier-work search',
        rows: [
          { label: 'Lean', value: 'Passed' },
          { label: 'Novelty', value: 'No check on record for this result' },
        ],
      });
      await ui.outro({
        label: 'Search for earlier work on this result',
        command: options.commandName + ' novelty ' + hint,
      });
      return EXIT.ok;
    }
    attempts.splice(attempts.indexOf(stale), 1, ...(current ? [current] : []));
  }
  const visible = attempts.filter(isVisible);
  const candidates = publicationCandidates(visible);
  if (options.showPublished || selector)
    candidates.sort((a, b) => Number(Boolean(a.earlier.length)) - Number(Boolean(b.earlier.length)));
  if (!candidates.length) {
    const blocked = visible.filter((attempt) => attempt.publicationBlock && eligibleChecks(attempt));
    if (blocked[0]) {
      const copies = blocked.filter(
        (attempt): attempt is typeof attempt & { elsewhereCopy: NonNullable<PublicationAttempt['elsewhereCopy']> } =>
          !!attempt.elsewhereCopy
      );
      // The reason shown first is the one the advice below answers.
      await ui.line(nothing + ' ' + (copies[0] ?? blocked[0]).publicationBlock);
      if (copies[0]) {
        // Until a solving machine can adopt a check verified elsewhere: what to copy there.
        await ui.line(
          'To publish from the machine that solved it, copy each folder below from this machine’s ColdHarvest state folder to the same place under that machine’s, keeping its permissions (for example with rsync -a). Every copied file and folder, and any folder you create above them there, must stay private to you: chmod 700 for folders and 600 for files.'
        );
        await (ui.path?.(copies[0].elsewhereCopy.stateRoot, 'This machine’s ColdHarvest state folder:') ??
          ui.line('This machine’s ColdHarvest state folder: ' + copies[0].elsewhereCopy.stateRoot));
        for (const { target, elsewhereCopy } of copies)
          for (const folder of elsewhereCopy.folders)
            await (ui.path?.(folder, 'Folder for ' + target + ':') ?? ui.line('Folder for ' + target + ': ' + folder));
        // --all: the solving machine may have published it before, with a receipt this machine never saw.
        await ui.line('Then, on the machine that solved it, run');
        await ui.line(options.commandName + ' sync');
        await ui.line('and then');
        await ui.line(options.commandName + ' publish --all');
      }
      return EXIT.ok;
    }
    const missingEvidence = visible.some(
      (attempt) => attempt.localEvidenceAvailable === false && eligibleChecks(attempt)
    );
    // Only results publish could offer again: not blocked, with their Lean evidence here.
    const published = attempts.filter(
      (attempt) =>
        attempt.earlierRepos.length &&
        eligibleChecks(attempt) &&
        !attempt.publicationBlock &&
        attempt.localEvidenceAvailable !== false
    );
    if (!missingEvidence && !options.showPublished && !selector && published.length) {
      // CH-55532: name what is hidden and where it went, so a deleted repository can be published again (#190).
      await ui.line('Nothing to publish. Every checked result here was published before:');
      for (const attempt of published) {
        const name = (await options.attemptSelector?.(attempt.id).catch(() => attempt.id)) ?? attempt.id;
        signal.throwIfAborted();
        await ui.line(
          '- ' +
            sanitizeTerminalText(attempt.target) +
            ' (attempt ' +
            attempt.id +
            ') · ' +
            attempt.earlierRepos.map((repo) => sanitizeTerminalText(repo)).join(', ') +
            ' · ' +
            options.commandName +
            ' publish ' +
            name
        );
      }
      await ui.line(
        'To publish one again (for example after deleting its repository), run the command beside it, or ' +
          options.commandName +
          ' publish --all to choose.'
      );
      return EXIT.ok;
    }
    if (
      !missingEvidence &&
      !options.showPublished &&
      !selector &&
      attempts.some((attempt) => attempt.earlierRepos.length && eligibleChecks(attempt))
    ) {
      // Published before, but blocked or without its Lean evidence here: --all shows what stops it.
      await ui.line(
        'Nothing to publish. Every checked result here was published before and cannot be published again on this machine as it is. Run ' +
          options.commandName +
          ' publish --all to see why.'
      );
      return EXIT.ok;
    }
    const reason = missingEvidence
      ? 'No eligible attempt has its checked Lean evidence on this machine. Run ' +
        options.commandName +
        ' verify <attempt ID> to check it again.'
      : visible.some((attempt) => attempt.latestVerification?.needsRecheck)
        ? 'An earlier native_decide check needs a fresh verification. Run ' +
          options.commandName +
          ' verify for that attempt.'
        : visible.some((attempt) => attempt.latestVerification?.passed)
          ? 'No passed verification has a qualifying novelty check.'
          : 'No attempt has a passed verification.';
    await ui.line(nothing + ' ' + reason + ' Run ' + options.commandName + ' sync to refresh the local check history.');
    return EXIT.ok;
  }

  const choices = new Map(candidates.map((candidate) => [candidate.selection.attemptId, candidate]));
  if (choices.size !== candidates.length) throw new Error('The publication index contains duplicate attempt IDs.');
  // A selector that names one eligible attempt needs no picker, where its confirmation can be answered.
  const picked =
    selector && candidates.length === 1 && options.interactive
      ? candidates[0]!.selection.attemptId
      : await ui.choose(
          'Choose an attempt to publish',
          candidates.map(({ selection, label, hint }) => ({ value: selection.attemptId, label, hint })),
          candidates[0]!.selection.attemptId,
          signal
        );
  signal.throwIfAborted();
  if (picked === null) {
    await ui.line('Choose a publication attempt in an interactive terminal.');
    return EXIT.usage;
  }
  const candidate = choices.get(picked);
  if (!candidate) throw new Error('The selected publication attempt is unavailable.');

  if (!ui.card) await ui.line(publicationWarning);
  try {
    return await publishAttempt(options, candidate);
  } catch (error) {
    if (error instanceof PublicationIneligibleError && !signal.aborted) {
      await ui.line(error.message);
      return EXIT.setup;
    }
    // CH-55532: a link publication cannot carry is named, with its field and reason, before anything is spent.
    if (error instanceof RefusedLinkStop && !signal.aborted) {
      for (const line of error.refusal.lines()) await ui.line(line);
      return EXIT.setup;
    }
    // #92 B6: a known failure ends on a card that says what happened, what was spent, what was kept and what to do.
    if (!(error instanceof PublicationStopError) || !ui.card || signal.aborted) throw error;
    await ui.card({
      tone: 'stop',
      compact: true,
      title: 'Publication stopped',
      rows: [
        { label: 'What happened', value: error.message },
        { label: 'Spent', value: error.spent },
        { label: 'Kept', value: error.kept },
        { label: 'Next', value: error.next },
      ],
    });
    return EXIT.setup;
  }
}

// A legacy saved draft has no retained export digest. Its zero placeholder only
// sizes the review quote and is never sent, so it is not scanned as content.
function withoutQuoteFingerprint(input: ReadmeScopeInput): ReadmeScopeInput {
  const { proofExportSha256: _placeholder, ...approvedRecord } = input.approvedRecord as Record<string, unknown>;
  return { ...input, approvedRecord };
}

// #143: the author route check is consented to with the paid work it guards.
const publicationRouteCheckNotice =
  'If this route hasn’t passed a check in the last hour, we run a small check first. Its usage is shown separately, outside this allowance.';

/** N3: the service would not record this publication; its message is printed as is and nothing more is done. */
export class PublicationIneligibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicationIneligibleError';
  }
}

async function requireEligible(options: PublicationWorkflow, selection: PublicationSelection): Promise<void> {
  // A named CH number is checked again here, before the paid route check and the proof certification.
  if (options.named && /^CH-/u.test(options.named.selector)) {
    const current = (await options.readAttempts(options.signal, selection.attemptId)).find(
      ({ id }) => id === selection.attemptId
    );
    options.signal.throwIfAborted();
    const moved = current && renamedTarget(options, current);
    if (moved) throw new PublicationIneligibleError(moved);
  }
  const message = await options.checkEligibility?.(selection, options.signal);
  options.signal.throwIfAborted();
  if (message !== undefined && message !== null) throw new PublicationIneligibleError(message);
}

async function requireCurrentSelection(options: PublicationWorkflow, selection: PublicationSelection): Promise<void> {
  const { signal } = options;
  signal.throwIfAborted();
  const attempts = (await options.readAttempts(signal, selection.attemptId)).filter(
    ({ id, localEvidenceAvailable, publicationBlock }) =>
      id === selection.attemptId && localEvidenceAvailable !== false && !publicationBlock
  );
  signal.throwIfAborted();
  const moved = attempts.length === 1 && renamedTarget(options, attempts[0]!);
  if (moved) throw new Error(moved);
  if (!options.showPublished && !options.named && attempts.length === 1 && attempts[0]!.earlierRepos.length)
    throw new Error(
      'This attempt has already been published. ' + options.commandName + ' publish --all lists published results.'
    );
  const latest = attempts.length === 1 ? eligibleChecks(attempts[0]!) : null;
  if (latest?.verify.id !== selection.verifyCheckId || latest?.novelty.id !== selection.noveltyCheckId)
    throw new Error('The selected publication checks changed. Choose the attempt again.');
}

/**
 * go-v2.53 (#162): adds up the time spent inside the wrapped calls (the participant's answers), so it can be left out
 * of a measured duration. The interface is a proxy: everything else reaches the real object unchanged.
 */
function waitingClock() {
  let total = 0;
  const wrap =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const from = performance.now();
      try {
        return await call(...args);
      } finally {
        total += performance.now() - from;
      }
    };
  const asking = new Set<PropertyKey>(['confirm', 'choose', 'inputText']);
  // Read through on every access, so a value replaced later (a test's, or a refreshed one) is the one used.
  const timed = <T extends object>(object: T, keys: ReadonlySet<PropertyKey>, nested?: PropertyKey): T =>
    new Proxy(object, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === nested && value && typeof value === 'object') return timed(value, asking);
        if (typeof value !== 'function') return value;
        const bound = value.bind(target);
        return keys.has(key) ? wrap(bound) : bound;
      },
    });
  return {
    total: () => total,
    /** The workflow's options with its interface's questions and the named calls timed. */
    options: <T extends object>(options: T, calls: readonly (keyof T & string)[]): T =>
      timed(options, new Set(calls), 'ui'),
  };
}

/** A refused link found while checking publication inputs, before any model or repository work. */
class RefusedLinkStop extends Error {
  readonly refusal: PublicationReferenceRefusal;
  constructor(refusal: PublicationReferenceRefusal) {
    super(refusal.message);
    this.refusal = refusal;
  }
}

async function stopOnRefusedLink<T>(run: () => T | Promise<T>, where?: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PublicationReferenceRefusal) {
      error.where ??= where;
      throw new RefusedLinkStop(error);
    }
    throw error;
  }
}

async function publishAttempt(
  options: PublicationWorkflow,
  {
    selection,
    novelty,
    title,
    target,
    verifiedAt,
    earlier = [],
  }: {
    selection: PublicationSelection;
    novelty: PublicationNovelty;
    title: string;
    target: string;
    verifiedAt: string;
    earlier?: readonly string[];
  }
): Promise<ExitCode> {
  const started = performance.now();
  // go-v2.53 (#162): the time a publish reports leaves out waiting on the participant (questions, the repository name,
  // the GitHub sign-in) and the estimate read itself.
  const waiting = waitingClock();
  options = waiting.options(options, ['connectGitHub', 'promptSlug', 'packageScanned', 'stageEstimate']);
  const { ui, signal } = options;
  // N3: nothing is set up, asked or spent for a publication the service would not record.
  await requireEligible(options, selection);
  const route = await options.resolveRoute(signal);
  signal.throwIfAborted();
  if (route.model !== sanitizeTerminalText(route.model, { maxLength: Number.MAX_SAFE_INTEGER }))
    throw new Error('The publication route has an unsafe model identifier.');
  // go-v2.53 (#162): a publish's usual duration, by the model that writes it.
  const estimate = await options.stageEstimate?.('publish', { provider: route.provider, model: route.model });
  if (estimate) await ui.line('Publishing: ' + estimate);
  const github = await options.connectGitHub(signal);
  signal.throwIfAborted();
  const binding = await transportDigest({ selection, account: github.account });
  await options.checkAuthorAccess?.({
    binding,
    selection,
    attribution: publicationAttribution(github.account.name, options.now.getUTCFullYear()),
  });
  signal.throwIfAborted();
  const evidence = await options.readEvidence(selection, signal);
  if (
    evidence.selection.attemptId !== selection.attemptId ||
    evidence.selection.verifyCheckId !== selection.verifyCheckId ||
    evidence.selection.noveltyCheckId !== selection.noveltyCheckId
  )
    throw new Error('Publication evidence differs from the selected attempt and checks.');
  if (evidence.novelty && !isDeepStrictEqual(evidence.novelty, novelty))
    throw new Error('The novelty check was updated since the list was read. Choose the attempt again.');

  const packageInput = { ...evidence.package, noveltyDate: novelty.checkedAt.slice(0, 10) };
  if (!packageInput.proof.statement.trim() || !packageInput.proof.declarations.some((name) => name.trim()))
    throw new Error('Publication requires a checked Lean statement and at least one verified declaration.');
  if (!packageInput.proof.leanVersion.trim() || !packageInput.proof.mathlibRevision.trim())
    throw new Error('Publication requires verified Lean and Mathlib toolchain pins.');
  const { poserAttribution } = evidence;
  const outreach = {
    ...evidence.outreach,
    title,
    reviewedResult: evidence.resultFacts.reviewedResult,
    novelty,
    poserNames: poserAttribution?.names,
  };
  validatePublicationSources(packageInput);
  const scanner = publicationScanner(evidence.exclusions);
  for (const file of packageInput.checked) scanner.checkDigest(file.sha256.toLowerCase());
  const checkIdentity = publicationTextCheck(scanner);
  const subjects = evidence.subjects ?? [];
  for (const label of subjects) checkIdentity(label);
  const topics = publicationSubjectTopics(subjects);
  topics.forEach(checkIdentity);
  const promptForPoser = poserAttribution && !poserAttribution.names.length ? ui.inputText?.bind(ui) : undefined;
  let ownerProvidedPoser: PublicationRecord['ownerProvidedPoser'];
  const repoPrefix = publicationRepositoryPrefix(github.account.login);
  if (!githubPublicationRepoSchema.safeParse(repoPrefix + 'publication').success)
    throw new Error('The connected GitHub account cannot use the current publication repository format.');
  checkIdentity(repoPrefix);
  checkIdentity(github.account.email);
  checkIdentity(github.account.name + ' <' + github.account.email + '>');
  await github.checkPrerequisites(options.recoveryParent, packageInput.checked, signal);
  const work = await mkdtemp(join(options.workParent, 'publish-work-'));
  try {
    const sources = await stagePublicationSources(work, packageInput, signal);
    await stopOnRefusedLink(async () => {
      try {
        await inspectPublicationSources(sources, evidence.exclusions, signal);
      } catch (error) {
        if (error instanceof PublicationReferenceRefusal) error.where ??= 'the checked Lean sources';
        throw error;
      }
    });
    const checkedSource = new TextDecoder('utf-8', { fatal: true }).decode(
      await readFile(join(sources.root, 'Verification.lean'), { signal })
    );
    const { readableStatement, ...proof } = packageInput.proof;
    const subscription = route.mode === 'subscription';
    const provider =
      providerName(route.provider) + ' · ' + route.model + ' · ' + (subscription ? 'subscription' : 'API key');
    const billing = subscription
      ? 'Subscription use is valued at API prices.'
      : 'API usage is billed to your account. Costs are estimated at published list rates.';
    const allowance = subscription ? '$15 API-equivalent' : '$15 estimated API spend';
    // go-v2.57: a statement whose fidelity is in question is published, but no one is written to about it.
    const offersOutreach = outreachOffered(evidence.fidelity?.label);
    const noDraftNotice = 'The statement match is in question. No email draft will be prepared.';
    let hasRecipient = !!outreach.poserNames?.length;
    let unreadableFallback = false;
    // With no draft to address, a source byline is never read for recipients, so an unreadable one cannot stop it.
    if (offersOutreach && !hasRecipient && outreach.papers.some((paper) => paper.authors.length)) {
      try {
        hasRecipient = extractPublicationRecipients(outreach.papers).length > 0;
      } catch (error) {
        if (!promptForPoser) throw error;
        unreadableFallback = true;
      }
    }
    // A typed poser can replace an unreadable byline. The original fallback is
    // still validated when the participant skips, so partial lists aren't silently used.
    const creditHint = outreach.collectionCredit?.entry
      ? 'Credit the person who proposed this entry. Collection editors are credited separately. '
      : '';
    const poserDisclosure =
      creditHint +
      (!offersOutreach
        ? 'A name you enter will appear in the repository.'
        : 'A name you enter will appear in the repository and outreach draft.' +
          (hasRecipient
            ? ' Enter a name to address the draft to that person, or skip to use source bylines.'
            : unreadableFallback
              ? ' The source byline could not be used. Enter a name to continue.'
              : ' If you skip, no email draft will be written.'));
    const priorWork =
      novelty.verdict === 'no_prior_found' && !novelty.paperLimit ? null : publicationSearchSummary(novelty);
    if (ui.card)
      await ui.card({
        tone: 'info',
        compact: true,
        subject: 'Publish · ' + target,
        title,
        rows: [
          ...publicationWarnings,
          ...(priorWork ? [{ label: 'Prior work', value: priorWork }] : []),
          ...earlier.map((repo) => ({ label: 'Earlier repository', value: repo, exact: true })),
          ...(options.unreadBylines?.() ?? []).map((url) => ({
            label: 'Byline not read',
            value:
              sanitizeTerminalText(url) +
              (hasRecipient && !outreach.poserNames?.length && !promptForPoser
                ? ' (using recipients from readable sources)'
                : ''),
          })),
          ...(!offersOutreach ? [{ label: 'Outreach', value: noDraftNotice }] : []),
          ...(promptForPoser
            ? [{ label: 'Problem credit', value: poserDisclosure }]
            : !hasRecipient && offersOutreach
              ? [
                  {
                    label: 'Outreach',
                    value: 'No recipient was identified. This publication will have no email draft.',
                  },
                ]
              : []),
          { label: 'Provider', value: provider },
          { label: 'Allowance', value: allowance + ' for drafting and README scope review', highlight: true },
          'A single session can exceed this amount. We check spend before creating the repository.',
          billing,
        ],
      });
    else {
      if (priorWork) await ui.line(priorWork);
      if (!offersOutreach) await ui.line(noDraftNotice);
      if (promptForPoser) await ui.line(poserDisclosure);
      else if (!hasRecipient && offersOutreach)
        await ui.line('No recipient was identified. This publication will have no email draft.');
      const unread = options.unreadBylines?.() ?? [];
      if (unread.length)
        await ui.line(
          'Could not read the byline of ' +
            unread.map((url) => sanitizeTerminalText(url)).join(', ') +
            (hasRecipient && !outreach.poserNames?.length && !promptForPoser
              ? '. The draft uses recipients from readable sources.'
              : '.')
        );
    }
    if (poserAttribution && promptForPoser) {
      const input = await promptForPoser(
        'Who posed this problem? (Enter to skip)',
        '',
        validatePublicationPoserName,
        signal
      );
      const error = validatePublicationPoserName(input ?? '');
      if (error) throw new Error(error);
      const name = input?.trim();
      if (input && name) {
        await stopOnRefusedLink(() => checkIdentity(input), 'the poser name you entered');
        ownerProvidedPoser = { targetVersionId: poserAttribution.targetVersionId, name };
        outreach.poserNames = [name];
      }
    }
    for (const name of outreach.poserNames ?? []) await stopOnRefusedLink(() => checkIdentity(name), 'a poser name');
    const poserReview = outreach.poserNames ? { poserNames: outreach.poserNames.map(publicationPoserDisplayName) } : {};
    if (poserReview.poserNames?.length) {
      const credit = publicationPoserCredit(poserReview.poserNames);
      await stopOnRefusedLink(() => inspectPublicationModelInput({ ...poserReview, credit }, scanner, signal));
    }
    const headline = publicationHeadline(evidence, outreach, target);
    await stopOnRefusedLink(() => checkIdentity(headline.description), 'the repository description');
    const emailPresentation = {
      author: github.account.name,
      status: headline.status,
      coreOnly: headline.omissions.length > 0,
      ...(evidence.runNumber && { runNumber: evidence.runNumber }),
    };
    // The publication inputs are checked either way; recipients only where a draft is offered.
    const emailTemplate = await stopOnRefusedLink(() =>
      validatePublicationOutreach(
        offersOutreach ? outreach : { ...outreach, papers: [] },
        evidence.exclusions,
        emailPresentation
      )
    );
    const historicalReadable =
      proof.restatementDeclaration === undefined
        ? readableStatement
        : publicationRestatement(Buffer.from(checkedSource), proof.restatementDeclaration, true);
    const maskedStartReadable =
      proof.restatementDeclaration === undefined
        ? undefined
        : publicationRestatement(Buffer.from(checkedSource), proof.restatementDeclaration, false, true);
    const historicalAuthorEvidence = {
      ...(historicalReadable &&
        historicalReadable !== checkedSource.trimEnd() && { readableStatement: historicalReadable }),
      // A whole-file earlier excerpt is kept: over the excerpt limit, the earlier
      // selection then used the checked signature or the approved type.
      ...(maskedStartReadable &&
        maskedStartReadable !== readableStatement && { maskedStartReadableStatement: maskedStartReadable }),
    };
    const sourceEvidence = await publicationSourceExcerpts(sources, signal);
    const request = await stopOnRefusedLink(() =>
      publicationModelRequest(
        route,
        {
          ...packageInput,
          proof: {
            ...proof,
            ...(readableStatement && readableStatement !== checkedSource.trimEnd() && { readableStatement }),
          },
          claim: outreach.claim,
          resultFacts: evidence.resultFacts,
          originalQuestion: outreach.question,
          citationUrls: evidence.recordedCitations?.urls ?? [],
          originalSources: evidence.recordedCitations?.originals ?? [],
          title,
          target,
          verifiedAt,
          novelty,
          publicEvidence: evidence.publicEvidence,
          sourceEvidence,
          historicalAuthorEvidence,
          ...(evidence.suppliedFormalization && { suppliedFormalization: evidence.suppliedFormalization }),
        },
        github.account.name,
        options.now.getUTCFullYear(),
        evidence.exclusions,
        signal
      )
    );
    const { restatementSignature, ...sourceQuoteProof } = proof;
    const publicSignature = proof.restatementSignatureNameChecked ? restatementSignature : undefined;
    const renderedPackage = {
      ...packageInput,
      searchEvidence: publicationSearchEvidence(outreach, evidence.literature ?? []),
      ...(evidence.runNumber && { runNumber: evidence.runNumber }),
      proof: {
        ...sourceQuoteProof,
        ...(publicSignature && { restatementSignature: publicSignature }),
        readableStatement: publicSignature ?? checkedSource,
      },
    };
    const renderPresentation = (
      authored: Awaited<ReturnType<typeof authorPublication>>,
      draft: typeof authored.manuscript | null,
      packageProof: typeof renderedPackage.proof,
      verdict?: ReadmeScopeDecision['verdict']
    ) =>
      publicationPresentation(
        authored.documents,
        draft,
        { ...evidence, package: { ...renderedPackage, proof: packageProof } },
        outreach,
        github.account.name,
        verifiedAt,
        request.context.copyright,
        headline,
        verdict
      );
    const scopeInputFor = async (authored: Awaited<ReturnType<typeof authorPublication>>, fingerprint: string) => {
      const documents = renderPresentation(authored, authored.manuscript, {
        ...renderedPackage.proof,
        readableStatement: '[The checked Lean source is included in the repository.]',
      });
      const answer = publicationAnswer(authored.manuscript);
      const comparison =
        novelty.verdict === 'prior_partial' && novelty.relatedWork
          ? priorArtDraft(authored.documents['PRIOR_ART.md'] ?? '', novelty.headline).summary
          : undefined;
      const quotes = {
        ...(answer && documents['README.md']?.includes(answer) && { answer }),
        ...(comparison && documents['README.md']?.includes(comparison) && { comparison }),
      };
      return {
        draftSha256: await transportDigest(authored.documents),
        candidate: {
          // The former headline proposals stay retired. A collection subject is
          // reviewed in its exact place in the rendered heading.
          proposal: null,
          ...(offersOutreach &&
            emailTemplate.to.length &&
            (quotes.answer || quotes.comparison) && { outreachQuotes: Object.freeze(quotes) }),
          ...(headline.numbered && authored.manuscript.topic && { topic: authored.manuscript.topic }),
          readme: documents['README.md'],
        },
        approvedRecord: {
          selection,
          proofExportSha256: fingerprint,
          title,
          target,
          conclusion: headline.checked ?? null,
          approvedType: proof.statement,
          citedHypotheses: headline.hypotheses,
          ...(evidence.informalCitations?.length && { informalProofCitations: evidence.informalCitations }),
          outsideLean: headline.omissions,
          status: headline.status,
          scope: outreach.claim.scope.kind,
          outcome: outreach.claim.outcome ?? null,
          originalQuestion: request.context.originalQuestion,
          novelty: request.context.novelty,
          reproduction:
            proof.verifiedPlatform === 'macOS arm64'
              ? 'The receipt records a Mac check. The package includes replay scripts for readers to test reproduction on Linux x86-64.'
              : 'The package includes checked local replay scripts and a Linux reproduction guide.',
          author: github.account.name,
          collectionCredit: outreach.collectionCredit ?? null,
          ...poserReview,
          toolchain: {
            lean: proof.leanVersion,
            mathlib: proof.mathlibRevision,
            ...(proof.verifiedPlatform && { verifiedPlatform: proof.verifiedPlatform }),
          },
          trust: {
            usesNativeEvaluation: proof.usesNativeDecide,
            mainAxioms: evidence.resultFacts.axioms,
            restatementAxioms: evidence.resultFacts.restatementAxioms,
            nativeAxioms: evidence.resultFacts.nativeAxioms,
            mainUsesNative: evidence.resultFacts.mainUsesNative,
            witnesses: evidence.resultFacts.witnesses,
            nonvacuity: evidence.resultFacts.nonvacuity,
          },
        },
        referenceMaterial: {
          checkedSourceExcerpts: request.context.sourceEvidence,
          proposedCompanionProof: documents['PROOF.md'],
          historicalResearch: request.context.publicEvidence,
        },
      } satisfies ReadmeScopeInput;
    };
    let saved: SavedPublicationAuthor | undefined;
    let savedAuthored: Awaited<ReturnType<typeof authorPublication>> | undefined;
    let previousAuthorStopUnconfirmed = (await options.authorStopUnconfirmed?.()) ?? false;
    if (previousAuthorStopUnconfirmed)
      await ui.line(
        'A previous native author session did not confirm it stopped (including README review sessions). Saved evidence is kept.'
      );
    const confirmPreviousAuthorStopped = async () => {
      if (!previousAuthorStopUnconfirmed) return true;
      const confirmed = await ui.confirm(
        'Confirm the previous native author sessions have stopped (including README review sessions) before starting more paid work. This acknowledgement is required on later publishes too.',
        signal
      );
      signal.throwIfAborted();
      if (confirmed) previousAuthorStopUnconfirmed = false;
      return confirmed === true;
    };
    let number = 0;
    for await (const candidate of options.recoverAuthors?.(request, binding, signal) ?? []) {
      signal.throwIfAborted();
      number++;
      if (candidate.authorSessionMayBeRunning) {
        await ui.line('Saved draft ' + number + ' is kept. Its native author session did not confirm it stopped.');
        continue;
      }
      const estimatedAuthorSpend = candidate.spendMicrousd ?? candidate.observedEstimateMicrousd ?? 0;
      const room = publicationCapMicrousd - estimatedAuthorSpend;
      let previousReview: SavedReadmeReviewSpend | null | undefined;
      if (!options.reviewAdmission || !candidate.executionId) {
        try {
          if (candidate.executionId) previousReview = await options.savedReviewSpend?.(binding, candidate.executionId);
        } catch {
          signal.throwIfAborted();
          await ui.line(
            'Saved draft ' + number + ' has a README review receipt that could not be reconciled. Choose another draft.'
          );
          continue;
        }
        if (previousReview && previousReview.spendMicrousd > room) {
          await ui.line('Saved draft ' + number + ' exceeded its README review allowance. Choose another draft.');
          continue;
        }
        if (!previousReview?.hasPassingReview && room - (previousReview?.spendMicrousd ?? 0) <= routeReserveMicrousd) {
          await ui.line('Saved draft ' + number + ' has insufficient remaining allowance for a README review.');
          continue;
        }
      }
      let preview: Awaited<ReturnType<typeof authorPublication>> | undefined;
      if (options.reviewAdmission && candidate.executionId) {
        let previewInput: ReadmeScopeInput;
        let admission: ReadmeReviewAdmission;
        try {
          preview = await authorPublication(request, candidate.author, signal);
          // Unknown legacy fingerprint has the same byte length for the quote;
          // it cannot make an unrelated saved verdict eligible.
          previewInput = await scopeInputFor(preview, evidence.verifiedProofExport ?? '0'.repeat(64));
        } catch {
          signal.throwIfAborted();
          await ui.line('Saved draft ' + number + ' could not be prepared for README review. Choose another draft.');
          continue;
        }
        try {
          admission = await options.reviewAdmission(
            previewInput,
            publicationCapMicrousd - preview.observedEstimateMicrousd,
            binding,
            candidate.executionId,
            !evidence.verifiedProofExport
          );
        } catch (error) {
          signal.throwIfAborted();
          // Earlier review receipts decide whether this draft may spend again. Do
          // not present an unsettled or over-allowance history as a manuscript problem.
          await ui.line(
            error instanceof SavedReadmeReviewError
              ? error.reason === 'over_allowance'
                ? 'Saved draft ' + number + ' exceeded its README review allowance. Choose another draft.'
                : 'Saved draft ' +
                  number +
                  ' has a README review receipt that could not be reconciled (missing capture, unknown outcome or unsettled usage). Choose another draft.'
              : 'Saved draft ' + number + ' could not be prepared for README review. Choose another draft.'
          );
          continue;
        }
        if (!admission.hasPassingReview && !admission.canRun && !admission.needsCertification) {
          await ui.line(
            'Saved draft ' +
              number +
              ' has no matching passing review and insufficient remaining allowance or access for a new README review.'
          );
          continue;
        }
        try {
          const previewScan = await draftPrivacy(evidence.exclusions);
          const fallback = renderPresentation(preview, null, renderedPackage.proof, 'unavailable');
          await previewScan.scanDocuments(fallback, signal);
          validatePublicationDraft(
            sources,
            { ...renderedPackage, documents: fallback },
            preview.documents['README.md'],
            preview.documents['PRIOR_ART.md']
          );
          const reviewed = renderPresentation(preview, preview.manuscript, renderedPackage.proof);
          await previewScan.scanDocuments(preview.documents, signal);
          // The legacy zero fingerprint only sizes the quote and is never sent. The
          // certified digest is inspected with the actual review input after certification.
          await inspectPublicationModelInput(
            evidence.verifiedProofExport ? previewInput : withoutQuoteFingerprint(previewInput),
            scanner,
            signal
          );
          await inspectPublicationModelInput(
            { readme: preview.documents['README.md'], ...preview.manuscript },
            scanner,
            signal
          );
          validatePublicationDraft(
            sources,
            { ...renderedPackage, documents: reviewed },
            preview.documents['README.md'],
            preview.documents['PRIOR_ART.md']
          );
          previousReview = admission;
        } catch {
          signal.throwIfAborted();
          await ui.line('Saved draft ' + number + ' could not be prepared for README review. Choose another draft.');
          continue;
        }
      }
      // A draft without any earlier review receipt has no saved review spend to report.
      const reportedReview =
        previousReview && (previousReview.spendMicrousd > 0 || previousReview.hasPassingReview) ? previousReview : null;
      const reuse = await ui.confirm(
        'Use saved publication documents (draft ' +
          number +
          ', newest first) and continue toward creating a private repository? Drafting spend: ' +
          draftingSpend(candidate.spendMicrousd, route.mode) +
          (reportedReview
            ? '. Saved scope review spend: ' + draftingSpend(reportedReview.spendMicrousd, route.mode) + '.'
            : '.') +
          ' A draft without a matching passing review needs your approval for a new review.',
        signal
      );
      signal.throwIfAborted();
      if (reuse) {
        saved = candidate;
        savedAuthored = preview;
        break;
      }
      if (reuse === null) {
        await ui.line('Choose a publication draft in an interactive terminal.');
        return EXIT.usage;
      }
    }
    if (!saved) {
      if (!(await confirmPreviousAuthorStopped())) {
        await ui.line('Publication skipped. The checked result and saved draft are kept.');
        return EXIT.ok;
      }
      await options.checkAuthorAccess?.();
      if (!ui.card) {
        await ui.line('Provider · ' + provider);
        await ui.line('Allowance · ' + allowance + ' for drafting and README scope review.');
        await ui.line('A single session can exceed this amount. We check spend before creating the repository.');
        await ui.line(billing);
      }
      await ui.line(publicationRouteCheckNotice);
      const approved = await ui.confirm('Draft the documents and review the README?', signal);
      signal.throwIfAborted();
      if (!approved) {
        await ui.line('Publication skipped.');
        return EXIT.ok;
      }
      // #156 N3R2-1: a correction made while the consent was asked stops before the route check, which is paid.
      await requireEligible(options, selection);
      // #143: a dead key, signed-out harness or unavailable model stops here, before the proof is prepared.
      await options.checkAuthorRoute?.();
    }
    signal.throwIfAborted();
    await options.prepareReplay?.();
    // Certify the selected source snapshot before spending on a draft. Its deterministic
    // fingerprint accompanies the final inventory through original clearance and script replay.
    const fingerprint = await runStage(ui, 'Preparing the checked proof…', () =>
      options.certifyProof(sources.root, signal)
    );
    await requireCurrentSelection(options, selection);
    // #156 N3R2-1: an owner correction made while the participant answered the prompts stops here, before the paid
    // draft, not only at repository creation.
    await requireEligible(options, selection);
    const author =
      saved?.author ?? ((draft, meter, requestSignal) => options.author(draft, meter, requestSignal, binding));
    const authored =
      savedAuthored ??
      (await runStage(
        ui,
        saved ? 'Using saved publication documents…' : 'Writing publication documents…',
        () =>
          authorPublication(request, author, signal).catch((error: unknown) => {
            // #92 B6: replaying a saved draft spends nothing new; its card says what the draft cost.
            if (saved && error instanceof PublicationStopError)
              throw new PublicationStopError(
                error.message,
                'nothing new (saved draft spend: ' + draftingSpend(saved.spendMicrousd, route.mode) + ')',
                error.kept,
                'The saved draft cannot be used. Run publish again and choose to write new documents.'
              );
            throw error;
          }),
        (value) =>
          saved
            ? 'Using saved publication documents'
            : 'Publication documents written · ' +
              (value.spendUsd === null
                ? 'authoring spend unmeasured'
                : draftingSpend(Math.round(value.spendUsd * 1_000_000), route.mode))
      ));
    signal.throwIfAborted();
    if (savedAuthored) await ui.line('Using saved publication documents');
    const { manuscript } = authored;
    const authorSpend = authored.spendUsd === null ? null : authored.observedEstimateMicrousd;
    const estimatedAuthorSpend = authored.observedEstimateMicrousd;
    const remaining = publicationCapMicrousd - estimatedAuthorSpend;
    let scopeDecision: ReadmeScopeDecision = { verdict: 'unavailable', spendMicrousd: 0 };
    const scan = await draftPrivacy(evidence.exclusions);
    await scan.scanDocuments(authored.documents, signal, false);
    const fallbackDocuments = renderPresentation(authored, null, renderedPackage.proof, 'unavailable');
    await scan.scanDocuments(fallbackDocuments, signal);
    validatePublicationDraft(
      sources,
      { ...renderedPackage, documents: fallbackDocuments },
      authored.documents['README.md'],
      authored.documents['PRIOR_ART.md']
    );
    // Review-only rendering and checks apply to prose that only a passing review can
    // publish. For a fresh draft they never invalidate the checked-record fallback above.
    const reviewOnlyUnavailable = async () => {
      signal.throwIfAborted();
      await ui.line(
        'The authored README cannot be sent for scope review: it did not pass the README checks. No paid review will start.'
      );
    };
    let scopeInput: Awaited<ReturnType<typeof scopeInputFor>> | undefined;
    if (!authored.authorSessionMayBeRunning && (saved || remaining > routeReserveMicrousd)) {
      try {
        scopeInput = await scopeInputFor(authored, fingerprint);
      } catch (error) {
        if (saved || error instanceof PublicationStopError || signal.aborted) throw error;
        // An eligible review's privacy checks still stop the fallback.
        await scan.scanDocuments(authored.documents, signal);
        await inspectPublicationModelInput({ readme: authored.documents['README.md'], ...manuscript }, scanner, signal);
        await reviewOnlyUnavailable();
      }
    }
    if (authored.authorSessionMayBeRunning)
      await ui.line('The native author session did not confirm it stopped. No paid README review will start.');
    else if (scopeInput) {
      const admission = await options.reviewAdmission?.(scopeInput, remaining, binding, saved?.executionId);
      if (admission && !admission.canRun && !admission.hasPassingReview) {
        if (saved)
          throw new Error(
            'This saved draft needs a new README review and cannot run one. Choose another draft or write new documents.'
          );
        await ui.line(
          'The remaining allowance does not cover the README review input and route reserve. No paid review will start.'
        );
        scopeDecision = { verdict: 'unavailable', spendMicrousd: admission.spendMicrousd };
      } else {
        const askForReview = async (available: number) => {
          if (!(await confirmPreviousAuthorStopped())) return false;
          await options.checkAuthorAccess?.();
          await requireCurrentSelection(options, selection);
          const consent =
            (await ui.confirm(
              (authorSpend === null
                ? 'Drafting spend is unmeasured. ' +
                  (estimatedAuthorSpend > 0
                    ? 'Observed usage was estimated at ' + draftingSpend(estimatedAuthorSpend, route.mode) + '. '
                    : 'No drafting usage could be priced. ') +
                  'This is the remaining allowance after observed usage. Missing usage can increase the total. '
                : '') +
                'Run a new README scope review with ' +
                providerName(route.provider) +
                ' ' +
                route.model +
                ' (' +
                (route.mode === 'api_key' ? 'API key' : 'subscription') +
                ') under the remaining ' +
                draftingSpend(available, route.mode) +
                ' allowance? A native session can exceed this amount. ' +
                publicationRouteCheckNotice,
              signal
            )) === true;
          if (consent) {
            // #156 N3R2-1: an owner correction made while this was asked stops before the route check and the review,
            // both paid.
            await requireEligible(options, selection);
            await options.checkAuthorRoute?.();
            await requireCurrentSelection(options, selection);
          }
          return consent;
        };
        // Privacy checks always stop: nothing private is sent or packaged. Check before
        // asking, so consent is never requested for a review that cannot be sent. For a
        // fresh draft a README that cannot be rendered or linked only withholds the optional
        // review; the validated checked record is used. A saved draft keeps its stop.
        await scan.scanDocuments(authored.documents, signal);
        await inspectPublicationModelInput(scopeInput, scanner, signal);
        await inspectPublicationModelInput({ readme: authored.documents['README.md'], ...manuscript }, scanner, signal);
        await requireCurrentSelection(options, selection);
        let checked = false;
        try {
          validatePublicationDraft(
            sources,
            { ...renderedPackage, documents: renderPresentation(authored, manuscript, renderedPackage.proof) },
            authored.documents['README.md'],
            authored.documents['PRIOR_ART.md']
          );
          checked = true;
        } catch (error) {
          if (saved || error instanceof PublicationStopError || signal.aborted) throw error;
          await reviewOnlyUnavailable();
        }
        if (
          checked &&
          (saved || authorSpend !== null || (await askForReview(admission?.availableMicrousd ?? remaining)))
        ) {
          const input = scopeInput;
          // #156 N3R2-1: and again before the paid README review.
          await requireEligible(options, selection);
          scopeDecision = await runStage(ui, 'Reviewing README scope…', () =>
            options
              .reviewReadme(input, remaining, signal, binding, saved ? askForReview : undefined)
              .catch((error: unknown) => {
                if (authorSpend === null && error instanceof PublicationStopError)
                  throw new PublicationStopError(
                    error.message,
                    error.spent + '; drafting spend unmeasured',
                    error.kept,
                    error.next
                  );
                throw error;
              })
          );
        }
      }
      signal.throwIfAborted();
      if (scopeDecision.spendMicrousd > remaining)
        throw new PublicationStopError(
          'The README scope review exceeded the remaining publication allowance.',
          draftingSpend(estimatedAuthorSpend + scopeDecision.spendMicrousd, route.mode) +
            (authorSpend === null ? ' for observed usage, with drafting spend unmeasured' : ''),
          'The checked result and publication draft are saved.',
          'Run ' + options.commandName + ' publish again and choose another draft or write new documents.'
        );
    } else if (remaining <= routeReserveMicrousd)
      await ui.line(
        'The remaining allowance does not cover the README review route reserve. No paid review will start.'
      );
    const manuscriptApproved = scopeDecision.verdict === 'approved';
    if (saved && authorSpend === null && !manuscriptApproved)
      throw new PublicationStopError(
        'The saved draft has unmeasured authoring spend and no matching passing README review.',
        'Drafting spend unmeasured' +
          (scopeDecision.spendMicrousd > 0
            ? '. README scope review estimated at ' + draftingSpend(scopeDecision.spendMicrousd, route.mode)
            : ''),
        'The checked result and publication draft are saved.',
        'Run ' + options.commandName + ' publish again and choose another draft or write new documents.'
      );
    if (!manuscriptApproved)
      await ui.line(
        scopeDecision.verdict === 'rejected'
          ? 'The README prose did not pass scope review. Using the checked record.'
          : 'The README scope review was unavailable. Using the checked record.'
      );
    else if (scopeDecision.quotesWithheld && scopeInput?.candidate.outreachQuotes)
      await ui.line(
        'The README passed scope review, but its quoted sentences did not: the review found that a sentence quoted alone did not state the result or the earlier work fully. The email draft quotes no README sentence.'
      );
    const totalSpend = authorSpend === null ? null : (authorSpend + scopeDecision.spendMicrousd) / 1_000_000;
    await ui.line(
      'Publication spend: ' +
        draftingSpend(totalSpend === null ? null : Math.round(totalSpend * 1_000_000), route.mode) +
        (totalSpend === null && scopeDecision.spendMicrousd > 0
          ? '. README scope review estimated at ' + draftingSpend(scopeDecision.spendMicrousd, route.mode)
          : '') +
        '.'
    );
    // Only the exact standalone quotations in the approved review may join the template.
    // The package inventory must bind that same email before the repository URL is known.
    const quotes =
      manuscriptApproved && !scopeDecision.quotesWithheld ? scopeInput?.candidate.outreachQuotes : undefined;
    const deliveryPresentation = { ...emailPresentation, ...(quotes && { quotes }) };
    const deliveryEmail = quotes
      ? await stopOnRefusedLink(() => validatePublicationOutreach(outreach, evidence.exclusions, deliveryPresentation))
      : emailTemplate;
    const about = { description: headline.description, topics };
    const staged = await assemblePublicationPackage(
      sources,
      {
        ...renderedPackage,
        documents: renderPresentation(
          authored,
          manuscriptApproved ? manuscript : null,
          renderedPackage.proof,
          scopeDecision.verdict
        ),
      },
      signal,
      authored.documents['README.md']
    );
    signal.throwIfAborted();
    let suggestedSlug = publicationSlugSuggestion(authored.slug, repoPrefix, checkIdentity);
    const checked = await runStage(ui, 'Checking publication package…', () =>
      validatePublicationPackage(
        work,
        staged,
        evidence.exclusions,
        {
          proofExportSha256: fingerprint,
          async onScanned(files) {
            // The scanned package can be reused with an empty name even if its optional suggestion was private.
            if (options.packageScanned) {
              const inventory = await transportDigest({
                title: staged.title,
                files,
                about,
                emailTemplate: deliveryEmail,
              });
              const suggestion = suggestedSlug
                ? await transportDigest({ inventory, repo: repoPrefix + suggestedSlug })
                : undefined;
              if (!(await options.packageScanned(inventory, suggestion))) suggestedSlug = '';
            }
          },
          run: (root, entry) => options.runner.run(root, entry, signal),
        },
        signal
      )
    );
    signal.throwIfAborted();

    const { verifyCheckId, noveltyCheckId, attemptId } = selection;
    const drafts = new Map<string, Omit<PublicationRecord, 'createdAt' | 'commit' | 'githubRepositoryId'>>();
    if (ui.card)
      await ui.card({
        compact: true,
        tone: 'info',
        title: 'Documents ready',
        rows: [
          { label: 'GitHub owner', value: github.account.login },
          { label: 'Visibility', value: 'Private' },
        ],
      });
    const pushed = await github.publish(options.recoveryParent, checked, suggestedSlug, options.promptSlug, {
      signal,
      about,
      warn: async (message) => {
        await ui.line(message);
      },
      // N3: eligibility is read again at the repository creation boundary (an owner correction may have landed).
      checkCurrent: async () => {
        await requireCurrentSelection(options, selection);
        await requireEligible(options, selection);
        await ui.line('Creating private repository…');
      },
      validate(repo) {
        githubPublicationRepoSchema.parse(repo);
        const email =
          offersOutreach && deliveryEmail.to.length
            ? publicationEmail(outreach, repo, checked, deliveryPresentation)
            : null;
        const publication = {
          repo,
          visibilityAtCreation: 'private' as const,
          verifyCheckId,
          noveltyCheckId,
          email,
          ...(ownerProvidedPoser && { ownerProvidedPoser }),
          provider: route.provider,
          model: route.model,
          spendUsd: totalSpend,
          elapsedMs: Math.max(0, Math.round(performance.now() - started - waiting.total())),
        };
        drafts.set(repo, publication);
        return JSON.stringify({ attemptId, publication, topics: about.topics }) + '\n';
      },
    });
    if (!pushed) {
      await ui.line('Choose a repository name in an interactive terminal.');
      return EXIT.usage;
    }

    const { repo, createdAt, commit, githubRepositoryId } = pushed;
    const draft = drafts.get(repo);
    if (!draft)
      throw new Error('Publication draft is missing for ' + repo + '. Recovery files are at ' + pushed.recoveryPath);
    const publication = { ...draft, createdAt, commit, githubRepositoryId };
    try {
      await options.record(attemptId, publication);
    } catch {
      const receipt = pushed.recoveryWarning
        ? ' Confirmed commit ' + commit + ', created at ' + createdAt + '. ' + pushed.recoveryWarning
        : '';
      const message =
        'Could not record the confirmed push to ' +
        repo +
        '.' +
        receipt +
        ' Recovery files are at ' +
        pushed.recoveryPath;
      if (signal.aborted) {
        await ui.line(message).catch(() => {});
        signal.throwIfAborted();
      }
      throw new Error(message);
    }
    const elapsed = elapsedText(performance.now() - started - waiting.total());
    if (ui.card)
      await ui.card({
        compact: true,
        tone: 'success',
        title: 'Pushed to a private GitHub repository · ' + elapsed,
        rows: [{ label: 'Repository', value: repo, exact: true }],
      });
    else await ui.line('Pushed ' + repo + ' · private · ' + elapsed);
    const delivered = await deliverPublicationHandoff(
      attemptId,
      pushed.recoveryPath,
      ui,
      signal,
      () =>
        publication.email
          ? options.handoff(attemptId, publication)
          : ui.line(offersOutreach ? noPublicationOutreach : outreachNotOffered),
      options.attemptSelector && (() => options.attemptSelector!(attemptId))
    );
    try {
      await settlePublicationTopics(pushed.recoveryPath, publication, about.topics, async () => {
        if (pushed.topicFailure) throw pushed.topicFailure;
        await github.confirmTopics(pushed, about.topics, signal);
      });
    } catch (error) {
      signal.throwIfAborted();
      await ui.line(pendingTopicMessage(error, repo, pushed.recoveryPath));
      return error instanceof PublicationHandoffError || error instanceof PublicationTopicConflict
        ? EXIT.setup
        : EXIT.connectivity;
    }
    if (!delivered) return EXIT.setup;
    const cleanupWarning = await pushed.acknowledgeRecorded();
    if (cleanupWarning) await ui.line(cleanupWarning);
    if (publication.email && ui.outro) {
      const selector = (await options.attemptSelector?.(attemptId).catch(() => attemptId)) ?? attemptId;
      await ui.outro({ label: 'Reopen the email draft', command: options.commandName + ' publish draft ' + selector });
    }
    return EXIT.ok;
  } finally {
    try {
      await rm(work, { recursive: true, force: true });
    } catch {
      await ui.line('Could not remove temporary publication files at ' + work + '.').catch(() => {});
    }
  }
}
