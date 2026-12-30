import type { StageEstimateLine } from './stage-estimates.ts';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { elapsedText, runStage, type StageUi } from '../ui/stage.ts';
import { providerName } from '../ui/names.ts';
import {
  headlineLineMaxLength,
  noveltyCard,
  noveltyNext,
  noveltyOutcome,
  noveltyReportLines,
  noveltyTitle,
  suppliedPaperLines,
} from './novelty-report.ts';
import {
  budgetInstructions,
  canonicalTransportJson,
  modelOutputGrammar,
  eligibleVerificationSolve,
  noveltyCheckLanes,
  noveltyCheckSchema,
  noveltyContextSchema,
  noveltyLookupInputSchema,
  noveltyPaperSchema,
  noveltyTaskInputSchema,
  researchContractRevision,
  submitInstructions,
  submitToolDefinition,
  suppliedPaperAddresses,
  type NoveltyCheck,
  type NoveltyDelivery,
  type NoveltyLane,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { EXIT } from '../exit-codes.ts';
import { digest } from '../providers/storage.ts';
import { ProviderError, type LaunchPrepared, type LaunchExecutor } from '../providers/types.ts';
import { displayPath, sanitizeTerminalText } from '../text.ts';
import type { LocalUi } from '../ui/local.ts';
import { readArtifactBytes, readArtifactJson } from './artifacts.ts';
import { adapterOf, launchRequest } from './engine.ts';
import { nextNoveltyRepair, type NoveltyTurn } from './novelty-repair.ts';
import {
  attemptsForTarget,
  NoveltyIndexError,
  targetSelectorLine,
  type NoveltyIndex,
  type NoveltyIndexEntry,
} from './novelty-index.ts';
import { TransportError } from '../http.ts';
import { noveltyLookups, noveltySearchGuidance } from './novelty-lookups.ts';
import { openAlexReader, politeReader, readPublicLookup, type LookupReader } from './novelty-http.ts';
import { unreadAddresses } from './novelty-unread.ts';
import {
  paperCandidates,
  paperLimits,
  paperRows,
  readOpenPapers,
  readPaperText,
  type PaperText,
  type PdfExtractor,
  copiedShare,
  type PaperTexts,
} from './novelty-pdf.ts';
import {
  localNoveltyArtifact,
  lockPendingNovelty,
  noveltyTurnDelivery,
  noveltyMutation,
  pendingNoveltyAttempts,
  sameNoveltyValue,
  uncertainNoveltyMutation,
  type NoveltySettlement,
  type PendingNovelty,
} from './novelty-pending.ts';
import { launchMutation, LaunchServiceError, type LaunchService } from './service.ts';
import { outcomeWords } from './go-output.ts';
import type { LaunchTask } from './session.ts';
import { noveltyDeliverySourceKeys, requestedPaperIncluded } from './novelty-source.ts';
import {
  isVerificationPrefix,
  namesNoAttempt,
  noAttemptLine,
  othersResultsSignInLine,
  verificationHintSelector,
  verificationPrefixMatches,
} from './verification-selector.ts';
import { addressDoi, doiAddress } from './novelty-doi.ts';
import { attemptNoveltyChecks } from './novelty-history.ts';
import {
  keepSuppliedTexts,
  keptCopies,
  missesPaper,
  othersUpdateLine,
  papersOfCheck,
  papersToSupply,
  rememberedLines,
  rememberedPapers,
  rememberGiven,
  suppliedPrivacyLines,
  suppliedRows,
  type SuppliedNow,
  type SuppliedPaper,
} from './novelty-update.ts';
import type { DocumentReader, PathPlace } from './supplied-file.ts';
import { masksOf, type Masks } from './supplied-masks.ts';
import type { PaperFile } from './supplied-paper.ts';
import {
  findNoveltyOthers,
  latestCheckText,
  listNoveltyOthers,
  noveltyListingLines,
  othersResultLines,
  runNoveltyLabel,
  solverUnchecked,
  type FoundNoveltyTarget,
  writeOthersReport,
  type NoveltyOthers,
  type NoveltyTarget,
  type NoveltyTargets,
} from './novelty-others.ts';

type FrozenInput = z.infer<typeof noveltyTaskInputSchema>;
type LookupInput = z.infer<typeof noveltyLookupInputSchema>;

/**
 * HB32: the lookup input with the paper rows the contract accepts: each row on its own, then all of them within the
 * input's size limit, dropping unreadable rows before read ones (the last first) until they fit.
 */
export function sentPapers(lookupInput: LookupInput, rows: readonly unknown[]): LookupInput {
  const papers = rows.flatMap((row) => {
    const parsed = noveltyPaperSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
  const unreadable = ({ kind }: (typeof papers)[number]) => kind === 'unreadable';
  const order = [...papers.filter((paper) => !unreadable(paper)), ...papers.filter(unreadable)];
  for (let kept = order.length; kept > 0; kept--) {
    const chosen = new Set(order.slice(0, kept));
    const candidate = { ...lookupInput, papers: papers.filter((paper) => chosen.has(paper)) };
    if (noveltyLookupInputSchema.safeParse(candidate).success) return candidate;
  }
  return lookupInput;
}
/** 0.1.31: said before any provider work by a check whose sign-in is too old to record the papers it would read. */
export const papersNeedSignInLine = (count: number, commandName: string) =>
  `${count === 1 ? '1 open paper' : `${count} open papers`} won't be read: this sign-in was made by an earlier version of ${commandName}. Run ${commandName} login, then run this check again to read ${count === 1 ? 'it' : 'them'}.`;
/** `--doi`: said before any provider work, of the account's own result and another participant's alike. */
const paperToCheckLine = (doi: string) =>
  'Paper to check · ' + doi + ' · This identifier will be public with the new search.';
type Selection = {
  selector: string | null;
  yes: boolean;
  formalizer?: string;
  doi?: string;
  /** `--update`: the papers named on the command line; empty when they are asked for. */
  update?: readonly PaperFile[];
  /** `--hide`: texts to mask in the person's copies before a provider is given them. */
  hide?: readonly string[];
};
/** `--update` where the service cannot record a supplied paper for this sign-in. */
export const updateUnavailableLine = (commandName: string) =>
  `The service cannot take your copy of a paper from this sign-in yet. Run ${commandName} login, then try again; if it says the same, the service has not been updated yet. Nothing was started.`;
/** The options a command suggested in place of this one repeats: `--update`, how papers are named with it, `--hide`. */
const updateOptions = ({ update, hide }: Pick<Selection, 'update' | 'hide'>) =>
  (update ? ' --update' + (update.length ? ' --paper <address or DOI> --file <path to the PDF>' : '') : '') +
  (hide?.length ? ' --hide <text>' : '');
type Route = { provider: string; mode: string };
type Options = {
  automaticResult?: string;
  onAlreadyChecked?: (check: NoveltyCheck) => void;
  /** go-v2.68 (Batch F): the reader for public lookups (the public reader unless a test replays it). */
  lookupReader?: LookupReader;
  /** How long before a silent service is asked again; null: never (a test's reader). */
  lookupRetryMs?: number | null;
  /** 0.1.35: a person's own OpenAlex key, which only OpenAlex is sent. */
  openAlexKey?: string | null;
  /**
   * HB32 (go-v2.76): set where the check reads open PDFs, for a session whose start freezes each paper's public record
   * into the lookup input (the sandboxed reader unless a test supplies one). Absent for a sign-in made before go-v2.76,
   * which a check with papers to read then says.
   */
  papers?: { readonly extractor?: PdfExtractor };
  /** `--update`: set where the session's start can record a paper the person supplies, and where paths are read from. */
  supply?: PathPlace & {
    readonly reader?: DocumentReader;
    /** The person's own full names, to mask on the pages: looked up here, shown to them, and given to nothing else. */
    readonly names?: () => Promise<readonly string[]>;
  };
  /** go-v2.53 (#162): the owner's line for how long a part usually takes, or null when the service lists none. */
  stageEstimate?: StageEstimateLine;
  ui: StageUi &
    Pick<LocalUi, 'choose' | 'confirm' | 'path'> &
    Partial<Pick<LocalUi, 'step' | 'card' | 'outro' | 'inputText'>>;
  service: LaunchService;
  receipt: string;
  index: NoveltyIndex;
  localPaths: () => Promise<ReadonlyMap<string, string>>;
  resultsPathAllowed?: (location: string | null, attemptId: string) => Promise<boolean>;
  executor: (task: LaunchTask, root: string) => LaunchExecutor;
  root: string;
  signal: AbortSignal;
  commandName: string;
  defaultProvider: string | null;
  routes: readonly Route[];
  onStored?: (check: NoveltyCheck) => void;
  /**
   * HB31 (go-v2.75): the service's reads of public results for a novelty check. Absent for a sign-in made before
   * go-v2.75, which a run number (or another participant's result ID) then says.
   */
  others?: NoveltyOthers;
  /** #92 B4: rebuilds the attempt's results folder (which then holds novelty.md); its path, or null. */
  // It returns the folder only when the folder holds this check's novelty.md, not when the participant's copy was kept.
  refreshResults?: (
    attemptId: string,
    signal: AbortSignal,
    report: 'novelty.md' | 'verify.md'
  ) => Promise<string | null>;
};
type Recovery = Pick<Options, 'root' | 'service' | 'receipt' | 'signal' | 'ui'> & {
  /**
   * N2b: set when the session was signed in before go-v2.29. Its server never hands that session a check only the
   * current rules accept, so pending checks are kept as they are (the caller says why).
   */
  readonly staleSession?: boolean;
  /** #156: the run index, which names each attempt's target by its number now (once read). */
  readonly index?: Pick<NoveltyIndex, 'readNumbered'>;
};

/** What a check is of: the account's own attempt, or (HB31) another participant's public result. */
type Subject = {
  attemptId: string;
  resultRevisionId: string;
  /** The CH number the pending check is saved under. */
  target: string;
  /** The problem as this machine's index names it, which the service's context must match; null for another's. */
  problem: NoveltyIndexEntry['problem'] | null;
  /** Earlier checks whose unread sources are looked up first: the account's own only (HB31: inputs are public). */
  earlier: readonly NoveltyCheck[];
};

const date = (value: string) => value.slice(0, 10);
const outcome = (value: string) => value.replaceAll('_', ' ');
const routeMode = (mode: string) => (mode === 'api_key' ? 'API key' : outcome(mode));
/** #92 B4: the routes a consent question names. */
function routesUsing(named: readonly Route[]) {
  const modes = new Set(named.map(({ mode }) => mode));
  const names = named.map(({ provider, mode }) =>
    modes.size > 1 ? providerName(provider) + ' (' + routeMode(mode) + ')' : providerName(provider)
  );
  return names.length
    ? ' with ' + names.join(' and ') + (modes.size === 1 ? ' (' + routeMode([...modes][0]!) + ')' : '')
    : '';
}
function attemptDetails(entry: NoveltyIndexEntry) {
  const check = entry.noveltyCheck.at(-1);
  const solve = entry.solves.find(({ resultRevisionId }) => resultRevisionId === entry.eligibleResultId);
  const result = solve ? outcomeWords(solve.outcome, !!entry.problem.refutation) : 'Outcome unavailable';
  const history = check ? 'Last check ' + date(check.checkedAt) + ' · ' + noveltyTitle(check, check.headline) : '';
  return { result, history };
}

export async function selectNoveltyAttempt(
  entries: readonly NoveltyIndexEntry[],
  { selector, yes, doi, formalizer, update, hide }: Selection,
  ui: Pick<Options['ui'], 'line' | 'choose' | 'confirm'>,
  commandName: string,
  signal: AbortSignal,
  // The routes the question names: read when it is asked (the service's offer can change).
  routes: readonly Route[] | (() => Promise<readonly Route[] | null>),
  resultsPathAllowed?: Options['resultsPathAllowed'],
  /** HB31: other participants' results on the `CH-N` named that can be checked now, newest run first. */
  offered: readonly NoveltyTarget[] = [],
  /** `--update`: asked of the result chosen before the question that starts the check; a code ends the command. */
  prepare?: (attempt: NoveltyIndexEntry) => Promise<number | null>
): Promise<{ attempt: NoveltyIndexEntry } | { run: NoveltyTarget } | { code: number }> {
  if (selector && isVerificationPrefix(selector)) {
    const matches = verificationPrefixMatches(entries, selector);
    if (matches.length !== 1) {
      await ui.line(
        matches.length
          ? 'This prefix matches more than one local attempt. Use a longer prefix or a full attempt ID.'
          : noAttemptLine(selector)
      );
      return { code: EXIT.usage };
    }
    selector = matches[0]!.attemptId;
  }
  const eligible = entries
    .filter((entry) => entry.eligibleResultId !== null)
    .sort(
      (left, right) =>
        Date.parse(right.completedAt) - Date.parse(left.completedAt) || right.attemptId.localeCompare(left.attemptId)
    );
  const byId = selector === null ? undefined : eligible.find((entry) => entry.attemptId === selector);
  // #156: CH-N is resolved against every indexed attempt, so a number another target now holds never selects the
  // attempt that held it before; the newest supported solve among the attempts it names is checked.
  const numbered = selector === null || byId ? null : attemptsForTarget(entries, selector);
  const named = byId ?? eligible.find((entry) => numbered?.entries.includes(entry)) ?? null;
  // #156: a number a target had before the renumbering, or one that cannot be trusted yet, names nothing.
  const moved = numbered && targetSelectorLine(selector!, numbered, commandName + ' novelty');
  if (moved) {
    await ui.line(moved);
    return { code: EXIT.usage };
  }
  // HB31: as for verify, with --yes the account's own attempt named is checked; another participant's is named by
  // its run. Without it, the results listed are offered together.
  if (offered.length && (!named || !yes)) {
    // The command suggested keeps the provider named, so following it runs no other.
    const byRun =
      commandName +
      ' novelty <run number>' +
      (formalizer ? ' --formalizer ' + formalizer : '') +
      (doi ? ' --doi <DOI>' : '') +
      updateOptions({ ...(update && { update }), ...(hide && { hide }) }) +
      ' --yes';
    if (yes) {
      await ui.line('Select a result by its run number: ' + byRun);
      return { code: EXIT.usage };
    }
    const own = named
      ? [
          {
            // An attempt ID never starts with "run:".
            value: named.attemptId,
            label: [
              'Yours',
              named.problem.target,
              sanitizeTerminalText(named.problem.title, { maxLength: 32 }),
              date(named.completedAt),
            ].join(' · '),
            hint: Object.values(attemptDetails(named)).filter(Boolean).join(' · '),
          },
        ]
      : [];
    const choices = [
      ...own,
      ...offered.map((row) => ({
        value: 'run:' + row.runNumber,
        label: 'Run ' + row.runNumber + ' · solved by ' + sanitizeTerminalText(row.solver.label, { maxLength: 32 }),
        hint: latestCheckText(row),
      })),
    ];
    const id = await ui.choose('Check which result for prior work?', choices, choices[0]!.value, signal);
    if (id === null) {
      await ui.line(
        named
          ? 'Use an interactive terminal or ' + commandName + ' novelty <target or attempt ID> --yes'
          : 'Use an interactive terminal, or select a result by its run number: ' + byRun
      );
      return { code: EXIT.usage };
    }
    const run = offered.find((row) => id === 'run:' + row.runNumber);
    if (run) return { run };
  }
  // #179 W8g: by now `runNoveltyCommand` has read the service's attempt list again, so the selector names nothing.
  if (selector !== null && namesNoAttempt(entries, selector)) {
    await ui.line('Nothing to check. ' + noAttemptLine(selector));
    return { code: EXIT.ok };
  }
  if (!eligible.length || (selector !== null && !named)) {
    await ui.line(
      'Nothing to check. ' +
        (selector === null
          ? 'No completed attempt has a supported solve.'
          : 'The selected target or attempt has no indexed supported solve.')
    );
    return { code: EXIT.ok };
  }
  const labels = new Map(
    eligible.map((entry) => [
      entry.attemptId,
      [
        entry.problem.target,
        sanitizeTerminalText(entry.problem.title, { maxLength: 32 }),
        date(entry.completedAt),
      ].join(' · '),
    ])
  );
  const counts = new Map<string, number>();
  for (const label of labels.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  const suffix = (id: string) => (counts.get(labels.get(id)!)! > 1 ? ' · ' + id : '');
  let selected = named ?? eligible[0]!;
  if (selector === null && eligible.length > 1) {
    const id = yes
      ? null
      : await ui.choose(
          'Which result should we search for in earlier work?',
          eligible.map((entry) => {
            const { result, history } = attemptDetails(entry);
            return {
              value: entry.attemptId,
              label: labels.get(entry.attemptId)! + suffix(entry.attemptId),
              hint: [result, history].filter(Boolean).join(' · '),
            };
          }),
          selected.attemptId,
          signal
        );
    if (id === null) {
      await ui.line('Choose a target or attempt ID with ' + commandName + ' novelty <target or attempt ID> --yes');
      return { code: EXIT.usage };
    }
    selected = eligible.find((entry) => entry.attemptId === id)!;
  }
  if ((await resultsPathAllowed?.(selected.resultsPath, selected.attemptId)) === false) return { code: EXIT.setup };
  // A collapsed Clack choice has no hint. Keep the full last-check details visible before confirmation.
  const { result, history } = attemptDetails(selected);
  await ui.line(
    [
      selected.problem.target,
      sanitizeTerminalText(selected.problem.title, { maxLength: 120 }),
      result,
      date(selected.completedAt),
      history,
    ]
      .filter(Boolean)
      .join(' · ') + suffix(selected.attemptId)
  );
  if (doi) await ui.line(paperToCheckLine(doi));
  const stopped = await prepare?.(selected);
  if (stopped !== null && stopped !== undefined) return { code: stopped };
  if (!yes) {
    // #92 B4: the question names the routes that will run, instead of a separate line.
    const named = typeof routes === 'function' ? await routes() : routes;
    if (!named) {
      await ui.line('Select a provider interactively, or use --yes with --formalizer openai or --formalizer anthropic');
      return { code: EXIT.usage };
    }
    const consent = await ui.confirm(
      'Check ' + selected.problem.target + ' for earlier work' + routesUsing(named) + '?',
      signal
    );
    if (consent === null) {
      await ui.line('Use --yes to confirm this check without an interactive terminal.');
      return { code: EXIT.usage };
    }
    if (!consent) {
      await ui.line('Novelty check skipped.');
      return { code: EXIT.ok };
    }
  }
  signal.throwIfAborted();
  return { attempt: selected };
}

async function runLane(
  lane: NoveltyLane,
  frozen: FrozenInput,
  task: LaunchTask,
  executionId: string,
  originalSourceKeys: readonly string[],
  options: Options,
  read: LookupReader,
  /** How many reports this check asks for. */
  reports: number
): Promise<NoveltyDelivery> {
  const { profile, outputRole, instructions } = lane;
  const provider = adapterOf(profile);
  const { signal } = options;
  const executor = options.executor(task, path.join(options.root, task.workflowId, 'executions'));
  // go-v2.80: only a check that carries papers a person supplied is asked about them, under exactly their addresses.
  const suppliedPapers = suppliedPaperAddresses(frozen.papers);
  const asked = suppliedPapers.length ? { suppliedPapers } : {};
  const grammar = modelOutputGrammar(outputRole, provider, profile.model.mode, researchContractRevision, asked);
  const artifactIds = [
    ...new Set(
      [...frozen.lean.map(({ url }) => url), ...frozen.lookups.flatMap(({ results }) => results.map(({ url }) => url))]
        .filter((url) => url.startsWith(localNoveltyArtifact))
        .map((url) => url.slice(localNoveltyArtifact.length))
    ),
  ];
  const turns: NoveltyTurn[] = [];
  const started = performance.now();
  let failure: string | null = null;
  try {
    // HB32: the texts of the papers the frozen input records as read, each read back from this checker's private state
    // and given only while it still matches the sha256 its row names; one that does not is named to the checker as read
    // but not given.
    const paperTexts: PaperTexts & { given: PaperText[]; notGiven: string[] } = {
      given: [],
      notGiven: [],
      words: copiedShare(reports),
    };
    for (const row of frozen.papers ?? []) {
      if (row.kind === 'unreadable') continue;
      // One supplied text under two addresses is given once, headed by both. Papers the client read are given each.
      const same =
        row.kind === 'supplied' ? paperTexts.given.findIndex(({ textSha256 }) => textSha256 === row.textSha256) : -1;
      if (same >= 0) {
        const paper = paperTexts.given[same]!;
        paperTexts.given[same] = { ...paper, also: [...(paper.also ?? []), row.url] };
        continue;
      }
      const text = await readPaperText(options.root, row.textSha256);
      if (text === null) paperTexts.notGiven.push(row.url);
      else paperTexts.given.push({ address: row.url, textSha256: row.textSha256, text });
    }
    const request = await launchRequest(
      task,
      {
        instructions: [
          instructions,
          ...noveltySearchGuidance(frozen),
          ...(frozen.searchInstructions
            ? [
                'Apply these task-specific instructions to the search and to the comparison of Lean leads:\n' +
                  frozen.searchInstructions,
              ]
            : []),
        ].join('\n'),
        budget: budgetInstructions(profile),
        submit: {
          instructions: submitInstructions,
          tool: submitToolDefinition(outputRole, provider, profile.model.mode, researchContractRevision, asked),
        },
        suppliedPolicies: [],
        context: frozen,
        currentDate: frozen.currentDate,
        grammar,
      },
      executionId,
      {
        selectedFieldKeys: [],
        artifactIds,
        suppliedFindingIds: frozen.claim.findings?.map((f) => f.findingId) ?? [],
        suppliedPapers,
      },
      { outputRole, paperTexts }
    );
    let prepared: LaunchPrepared = await executor.prepareLaunch(request, signal);
    while (true) {
      signal.throwIfAborted();
      const turn: NoveltyTurn = { prepared, result: null };
      turns.push(turn);
      turn.result = await executor.dispatchLaunch(prepared, signal);
      signal.throwIfAborted();
      try {
        const repair = await nextNoveltyRepair(profile, turns, Math.ceil(performance.now() - started));
        if (!repair) break;
        await executor.releasePreparedLaunch?.();
        prepared = await executor.prepareLaunch(repair, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProviderError) break;
        throw error;
      }
      // The adapter enforces the grant it prepared. Preparation that consumed the entire
      // setup reserve leaves insufficient wall time to dispatch that grant.
      if (performance.now() - started + prepared.request.task.profile.limits.deadlineMs > profile.limits.deadlineMs)
        break;
    }
  } catch (error) {
    signal.throwIfAborted();
    failure = error instanceof ProviderError ? outcome(error.kind) : 'Provider execution could not finish';
  } finally {
    await executor.releasePreparedLaunch?.();
  }
  signal.throwIfAborted();
  return noveltyTurnDelivery(
    provider,
    profile.model.mode,
    turns,
    failure,
    artifactIds,
    frozen.claim.findings?.map((f) => f.findingId),
    originalSourceKeys,
    {
      read,
      signal,
      announce: () => options.ui.line('Checking the sources the ' + providerName(provider) + ' report could not read…'),
    }
  );
}

/** #92 B4, #179 W8l: how long the check took. What its providers spent stays in the stored check and its report. */
function noveltyTimeText(started: number) {
  return elapsedText(performance.now() - started);
}

async function reportNoveltyTime(ui: Pick<LocalUi, 'line'>, started: number) {
  await ui.line('Check time ' + noveltyTimeText(started) + ' this session.');
}

function reportSettlement(ui: Options['ui'], state: 'cancelled' | 'expired') {
  return ui.line(
    state === 'cancelled'
      ? 'The pending novelty check was cancelled.'
      : 'The service can no longer finish the retained novelty check. Its evidence is kept locally.'
  );
}

/**
 * #179: whether this result revision's current Lean check passed: the attempt's latest check is of it and passed. Such
 * a result is not sent to verify again after its novelty check.
 */
export function leanCheckedRevision(entry: Pick<NoveltyIndexEntry, 'verified'>, resultRevisionId: string) {
  const last = entry.verified?.findLast((check) => check.resultRevisionId === resultRevisionId);
  return last?.status === 'passed' && entry.verified?.at(-1)?.id === last.id;
}

/**
 * Settles each pending check from its saved receipts. Returns whether a check stayed pending because the service
 * could not settle it (a failed or uncertain service call), which leaves the sync incomplete. Local damage is said
 * and kept, and is not counted.
 */
export async function syncPendingNovelty(options: Recovery): Promise<boolean> {
  let attempts: string[];
  let incomplete = false;
  try {
    attempts = await pendingNoveltyAttempts(options.root);
  } catch {
    options.signal.throwIfAborted();
    await options.ui.line('Pending novelty check files could not be read. Their local evidence was kept.');
    return false;
  }
  if (options.staleSession) return false;
  // #156: a pending check names the number its target had then; the message names the number it has now. The numbers
  // are read only once a check has settled, so reading them never delays its delivery.
  let indexed: Promise<readonly NoveltyIndexEntry[] | null> | undefined;
  const numbered = async (attemptId: string, recorded: string) => {
    indexed ??= options.index?.readNumbered(options.signal).catch(() => null) ?? Promise.resolve(null);
    const entry = (await indexed)?.find((row) => row.attemptId === attemptId);
    return entry ? entry.problem.target : recorded;
  };
  for (const attemptId of attempts) {
    options.signal.throwIfAborted();
    const started = performance.now();
    try {
      await lockPendingNovelty(options, attemptId, async (journal) => {
        const pending = await journal.read();
        if (!pending) return;
        try {
          const result = await journal.settle(pending, options.signal, true);
          if (result.state === 'stored') {
            await options.ui.line(
              'Recovered a stored novelty check for ' +
                (await numbered(attemptId, result.check.input.problem.target)) +
                '.'
            );
            await reportNoveltyTime(options.ui, started);
            // HB31: a check of another participant's result gets its readable report in the checker's own folder.
            const report = pending.others
              ? ((await writeOthersReport(options.root, attemptId, result.check)) ?? result.reportPath)
              : result.reportPath;
            if (report) await options.ui.path(report, 'Full report');
            else {
              await options.ui.line(
                'The service stored the full report. A standalone local copy could not be written.'
              );
            }
          } else {
            await reportNoveltyTime(options.ui, started);
            await reportSettlement(options.ui, result.state);
          }
        } catch (error) {
          options.signal.throwIfAborted();
          if (!(error instanceof LaunchServiceError) && !uncertainNoveltyMutation(error)) throw error;
          incomplete = true;
          await reportNoveltyTime(options.ui, started);
          await options.ui.line(
            'Novelty check evidence is still pending for ' + (await numbered(attemptId, pending.target))
          );
        }
      });
    } catch {
      options.signal.throwIfAborted();
      await options.ui.line(
        'Pending novelty check evidence could not be reconciled. It was kept locally, for attempt ' + attemptId
      );
    }
  }
  return incomplete;
}

/** The result chosen for a check, and how the person names it: in a command, and in a sentence. */
type Chosen = {
  readonly attemptId: string;
  readonly resultRevisionId: string | null;
  readonly selector: string;
  readonly result: string;
};
/** What is said and asked before the question that starts a check; an exit code when it stops there. */
type Prepare = (chosen: Chosen, settles: boolean) => Promise<number | null>;
/** The copies said before the question that starts a check, which are the only ones it is given. */
type Supply = {
  readonly supplied: readonly SuppliedPaper[];
  /** Those from before for this result, as they were at the question. */
  readonly kept: readonly SuppliedPaper[];
  readonly masks: Masks;
};

export async function runNoveltyCommand(selection: Selection, options: Options): Promise<number> {
  const { ui, service, index, receipt, signal } = options;
  const started = performance.now();
  if (selection.update && !options.supply) {
    await ui.line(updateUnavailableLine(options.commandName));
    return EXIT.setup;
  }
  // Null while nothing was said: a check was pending then, or this sign-in's checks take no copies.
  let supply: Supply | null = null;
  /**
   * Before the question that starts the check of the result chosen: the papers the person supplies for it (`--update`),
   * and the copies from before that it is given. A check still pending here is finished first, without either.
   */
  const prepare: Prepare | undefined = options.supply
    ? async (chosen, settles) => {
        if ((await pendingNoveltyAttempts(options.root)).includes(chosen.attemptId)) return null;
        const before = async () =>
          chosen.resultRevisionId ? rememberedPapers(options.root, chosen.resultRevisionId) : [];
        // The person's name is looked up only where there are pages to look for it in.
        const wanted = !!selection.update || (await before()).length > 0;
        const masks = masksOf((wanted && (await options.supply?.names?.())) || [], selection.hide);
        let now: SuppliedNow = { papers: [], found: [] };
        if (selection.update) {
          const asked = await suppliedFor(chosen, selection, options, settles, masks);
          if (typeof asked === 'number') return asked;
          now = asked;
        }
        const kept = keptCopies(await before(), masks);
        for (const line of rememberedLines(now, kept, selection.doi ?? null, masks)) await ui.line(line);
        supply = { supplied: now.papers, kept: kept.papers, masks };
        return null;
      }
    : undefined;
  const indexed = await index.readNumbered(signal);
  let entries = indexed ?? (await index.rebuild(await options.localPaths(), signal, undefined, false));
  // #179 W8g: an attempt made on another machine is missing from this one's index until the service's attempt list is
  // read again: a selector that names none of the indexed attempts reads it once, as `sync` does (a rebuild just did).
  // HB31: a run number is looked up on the service anyway; an all-digit prefix of 8 or more digits is also an attempt
  // prefix, as for verify.
  const runOnly =
    !!selection.selector && /^[1-9][0-9]*$/u.test(selection.selector) && !isVerificationPrefix(selection.selector);
  // A CH number's public results, read once: the listing `novelty CH-N` shows, and the lookup below. What it says when
  // it cannot be read waits for where the listing is shown (`said`), and is said once.
  let listing: { selector: string; listed: NoveltyTargets | null; said: string[] } | undefined;
  const listedFor = async (selector: string) => {
    if (listing?.selector !== selector) {
      const said: string[] = [];
      const quiet = { ...options, ui: { line: async (line: string) => void said.push(line) } };
      listing = { selector, listed: await listNoveltyOthers(selector, quiet), said };
    }
    return listing.listed;
  };
  // As for verify: a CH number's own results the service lists, missing from this machine's index, are read by their
  // IDs rather than the whole account again, where the listing is complete and the number then names an attempt. A
  // listed attempt this index holds otherwise (another number, no longer listed, or another result) is brought up to
  // date only by the full read, and a lookup that fails goes on as before it was tried. A number
  // that moved, or cannot be trusted yet, says so before any listing is read.
  const lookUp = async (selector: string) => {
    if (!/^CH-/u.test(selector)) return false;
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
      const ids = own.map(({ attemptId }) => attemptId);
      const added = await index
        .addTargetAttempts(selector, ids, await options.localPaths(), signal)
        .catch((error: unknown) => {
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
        });
      if (!added) return false;
      entries = added;
    }
    return !namesNoAttempt(entries, selector);
  };
  if (
    indexed &&
    selection.selector &&
    !runOnly &&
    !(await lookUp(selection.selector)) &&
    namesNoAttempt(entries, selection.selector)
  )
    entries = await index.refresh(await options.localPaths(), signal);
  // #92 B4: the consent question names the routes that will run (enabled here and offered by the service), read
  // only once an attempt is selected; exactly those routes are then dispatched.
  let confirmed: readonly Route[] | null = null;
  const running = async () => {
    const { lanes: offered } = await service.call('listNoveltyLanes', {}, undefined, receipt, signal);
    const available = offered
      .filter(({ profile: { model } }) =>
        options.routes.some(({ provider, mode }) => provider === model.provider && mode === model.mode)
      )
      .map(({ profile: { model } }) => model);
    const providers = available;
    let selected: string | null = selection.formalizer ?? 'all';
    if (!selection.formalizer && providers.length > 1) {
      selected = await ui.choose(
        'Choose the novelty check provider',
        [
          ...providers.map(({ provider, modelId }) => ({
            value: provider,
            label: providerName(provider) + ' · ' + sanitizeTerminalText(modelId, { maxLength: 96 }),
          })),
          { value: 'all', label: 'Both providers' },
        ],
        providers.find(({ provider }) => provider === options.defaultProvider)?.provider ?? providers[0]!.provider,
        signal
      );
      if (selected === null) return null;
    }
    confirmed = available.filter(({ provider }) => selected === 'all' || provider === selected);
    return confirmed;
  };
  // HB31: a run number, or a result ID that is none of this account's attempts, names a public result.
  const others = await findNoveltyOthers(selection.selector, entries, options);
  if (typeof others === 'number') return others;
  if (others?.target.own) {
    selection = { ...selection, selector: others.target.attemptId };
    if (indexed && namesNoAttempt(entries, others.target.attemptId))
      entries = await index.refresh(await options.localPaths(), signal);
  } else if (others)
    return checkOthersResult(
      others,
      selection,
      options,
      running,
      () => confirmed,
      started,
      prepare,
      () => supply
    );
  // HB31: `novelty CH-N` lists the problem's public results, each with its newest novelty check, and offers another
  // participant's that can be checked now.
  if (selection.selector && /^CH-/u.test(selection.selector)) {
    // A number that moved, or cannot be trusted yet, says so before another problem's results are listed.
    const moved = targetSelectorLine(
      selection.selector,
      attemptsForTarget(entries, selection.selector),
      options.commandName + ' novelty'
    );
    if (moved) {
      await ui.line(moved);
      return EXIT.usage;
    }
  }
  const lists = !!selection.selector && /^CH-/u.test(selection.selector);
  const listed = lists ? await listedFor(selection.selector!) : null;
  // A listing that could not be read says so here, where it would have been shown.
  if (lists) for (const line of listing?.said.splice(0) ?? []) await ui.line(line);
  if (listed?.results.length)
    for (const line of noveltyListingLines(
      selection.selector!,
      listed,
      options.commandName,
      (selection.doi ? ' --doi <DOI>' : '') + updateOptions(selection)
    ))
      await ui.line(line);
  // #179 W8g, HB31: a CH number none of the account's attempts is on says so, and what of others' can be checked.
  if (
    selection.selector &&
    /^CH-/u.test(selection.selector) &&
    !attemptsForTarget(entries, selection.selector).entries.length &&
    !listed?.results.some((row) => !row.own && row.available)
  ) {
    await ui.line(
      'Nothing to check. ' +
        noAttemptLine(selection.selector) +
        (!listed
          ? ' To check another participant’s result for prior work, name it by its run number: ' +
            options.commandName +
            ' novelty <run number>'
          : listed.results.length
            ? ' No other participant’s result listed on it can be checked now.'
            : ' It has no public result to check.')
    );
    return EXIT.ok;
  }
  const selected = await selectNoveltyAttempt(
    entries,
    selection,
    ui,
    options.commandName,
    signal,
    running,
    options.resultsPathAllowed,
    listed?.results.filter((row) => !row.own && row.available) ?? [],
    prepare &&
      ((attempt) =>
        prepare(
          {
            attemptId: attempt.attemptId,
            resultRevisionId: attempt.eligibleResultId,
            selector: selection.selector ?? attempt.attemptId,
            result: attempt.problem.target,
          },
          true
        ))
  );
  if ('code' in selected) return selected.code;
  if ('run' in selected) {
    // The run chosen is read again: its result may have changed since it was listed.
    const found = await findNoveltyOthers(String(selected.run.runNumber), entries, options, true);
    if (typeof found === 'number') return found;
    const target = found?.target;
    if (!found || !target || target.own || target.attemptId !== selected.run.attemptId)
      throw new LaunchServiceError('INVALID_RESPONSE', null);
    if (target.resultRevisionId !== selected.run.resultRevisionId) {
      await ui.line(
        'Run ' +
          target.runNumber +
          ' has a newer result than the one listed. Nothing was started. Run ' +
          options.commandName +
          ' novelty ' +
          selection.selector +
          ' again to see it.'
      );
      return EXIT.setup;
    }
    return checkOthersResult(
      found,
      selection,
      options,
      running,
      () => confirmed,
      started,
      prepare,
      () => supply
    );
  }
  const { attempt } = selected;
  const result = await runCheck(
    {
      attemptId: attempt.attemptId,
      resultRevisionId: attempt.eligibleResultId!,
      target: attempt.problem.target,
      problem: attempt.problem,
      earlier: attempt.noveltyCheck,
    },
    selection,
    options,
    () => confirmed,
    started,
    supply
  );
  if (typeof result === 'number') return result;
  return reportRecoveredCheck(result, attempt, options, started);
}

/**
 * HB31: a novelty check of another participant's public result. Its inputs are the run's public record and, with
 * `--doi`, one paper the checker names in public (nothing from this machine's earlier checks), its report goes to this checker's own folder,
 * and nothing is written to this machine's run index or to a results folder.
 */
async function checkOthersResult(
  found: FoundNoveltyTarget,
  selection: Selection,
  options: Options,
  running: () => Promise<readonly Route[] | null>,
  confirmed: () => readonly Route[] | null,
  started: number,
  prepare: Prepare | undefined,
  supply: () => Supply | null
): Promise<number> {
  const { ui, signal } = options;
  const { target } = found;
  for (const line of othersResultLines(found)) await ui.line(line);
  if (selection.doi) await ui.line(paperToCheckLine(selection.doi));
  if (prepare) {
    if (selection.update && !solverUnchecked(target)) await ui.line(othersUpdateLine);
    const stopped = await prepare(
      {
        attemptId: target.attemptId,
        resultRevisionId: target.resultRevisionId,
        selector: String(target.runNumber),
        result: 'Run ' + target.runNumber,
      },
      solverUnchecked(target)
    );
    if (stopped !== null) return stopped;
  }
  if (!selection.yes) {
    const named = await running();
    if (!named) {
      await ui.line('Select a provider interactively, or use --yes with --formalizer openai or --formalizer anthropic');
      return EXIT.usage;
    }
    // A usable check on record is not repeated unasked.
    const consent = await ui.confirm(
      (target.newest?.usable
        ? 'Run ' + target.runNumber + ' already has a novelty check. Check it for earlier work again'
        : 'Check run ' + target.runNumber + ' (CH-' + target.targetNo + ') for earlier work') +
        routesUsing(named) +
        '?',
      signal
    );
    if (consent === null) {
      await ui.line('Use --yes to confirm this check without an interactive terminal.');
      return EXIT.usage;
    }
    if (!consent) {
      await ui.line('Novelty check skipped.');
      return EXIT.ok;
    }
  }
  signal.throwIfAborted();
  const result = await runCheck(
    {
      attemptId: target.attemptId,
      resultRevisionId: target.resultRevisionId,
      target: 'CH-' + target.targetNo,
      problem: null,
      earlier: [],
    },
    selection,
    options,
    confirmed,
    started,
    supply()
  );
  if (typeof result === 'number') return result;
  return reportOthersCheck(result, target, options, started);
}

/** `--update`: the papers the person supplies for a check of this result, or the command's exit code. */
async function suppliedFor(
  { attemptId, selector, result }: Chosen,
  selection: Selection,
  options: Options,
  settles: boolean,
  masks: Masks
): Promise<SuppliedNow | number> {
  const { ui, service, receipt, signal } = options;
  const command = options.commandName + ' novelty ' + selector;
  const [checks, about] = await runStage(ui, 'Reading the earlier checks…', () =>
    Promise.all([
      attemptNoveltyChecks(
        service,
        receipt,
        attemptId,
        (ref) => readArtifactJson(service, receipt, ref, noveltyCheckSchema, signal),
        signal
      ),
      service
        .call('readNoveltyContext', { attemptId }, undefined, receipt, signal)
        .then(({ context }) => readArtifactJson(service, receipt, context, noveltyContextSchema, signal)),
    ])
  );
  const { problem } = about.attempt;
  const asked = await papersToSupply({
    ...options.supply!,
    ui,
    signal,
    // The service takes a copy only of a paper that a check of this same result could not read.
    checks: checks.filter(({ resultRevisionId }) => resultRevisionId === about.claim.resultRevisionId),
    result,
    subject: [problem.title, problem.statement, about.claim.statement].join('\n'),
    command,
    files: selection.update ?? [],
    yes: selection.yes,
    settles,
    reader: options.supply!.reader,
    masks,
    stage: (label, work) => runStage(ui, label, work),
  });
  if ('code' in asked) return asked.code;
  for (const line of suppliedPrivacyLines) await ui.line(line);
  return asked;
}

/** HB31: the service refused a check of another participant's result (one's own keeps the service's own words). */
const refused = (subject: Subject, error: unknown) =>
  subject.problem === null && error instanceof LaunchServiceError && error.code === 'FORBIDDEN';

/** The check itself, of the account's own attempt or another participant's result, under its pending journal. */
async function runCheck(
  subject: Subject,
  selection: Selection,
  options: Options,
  confirmedRoutes: () => readonly Route[] | null,
  started: number,
  supply: Supply | null
): Promise<NoveltySettlement | number> {
  const { ui, service, receipt, signal } = options;
  const { attemptId, resultRevisionId } = subject;
  const confirmed = confirmedRoutes();
  const result = await lockPendingNovelty(options, attemptId, async (journal) => {
    const cleanupSignal = () => AbortSignal.timeout(15_000);
    const interrupt = async (pending: PendingNovelty) => {
      // Leave the draft and completed lanes for ordinary novelty recovery.
      if (options.automaticResult) return EXIT.interrupted;
      const cancelled = await journal.cancel(pending, cleanupSignal()).catch(() => null);
      if (cancelled?.state === 'stored') return cancelled;
      await reportNoveltyTime(ui, started);
      // #164: what to do is the last line.
      await ui.line('Novelty check interrupted.');
      if (!cancelled) await ui.line('The cancellation is pending. Run ' + options.commandName + ' sync to confirm it.');
      return EXIT.interrupted;
    };
    // A second command can reconcile the previous one, but a re-check always starts with a fresh consent.
    const prior = await journal.read();
    if (options.automaticResult) {
      if (prior || resultRevisionId !== options.automaticResult) return EXIT.setup;
      const current = await options.index.upsert(attemptId, null, signal, options.localPaths);
      if (current.eligibleResultId !== resultRevisionId) return EXIT.setup;
      const recorded = current.noveltyCheck.findLast((c) => c.resultRevisionId === resultRevisionId);
      if (recorded) {
        options.onAlreadyChecked?.(recorded);
        await ui.line('Skipping the novelty check. This result already has one.');
        return EXIT.ok;
      }
    }
    if (prior) {
      await ui.line('Recovering the pending novelty check without running providers…');
      try {
        const recovered = await journal.settle(prior, signal, true);
        if (selection.doi && (recovered.state !== 'stored' || !requestedPaperIncluded(recovered.check, selection.doi)))
          await ui.line('To include the requested DOI in a new search, run novelty again with --doi.');
        if (selection.update) {
          const given = recovered.state === 'stored' ? suppliedPaperAddresses(recovered.check.input.papers) : undefined;
          await ui.line(
            !given
              ? 'That check was started before and has ended without a report. Run novelty again with --update to supply your copy.'
              : given.length
                ? 'That check was started before, with your copy of ' +
                  given.map((url) => sanitizeTerminalText(url, { maxLength: 300 })).join(' and ') +
                  '. To supply another, run novelty again with --update.'
                : 'That check was started before, without your copy. Run novelty again with --update to add it.'
          );
        }
        return recovered;
      } catch (error) {
        await reportNoveltyTime(ui, started);
        if (!signal.aborted) throw error;
        await ui.line(
          'Novelty recovery interrupted. Run ' + options.commandName + ' sync to finish the retained check.'
        );
        return EXIT.interrupted;
      }
    }

    // While a check was pending, no paper was asked for (`--update`) and no copy from before was said. Another command
    // has finished that one since: a new one is given only copies the person was told of, so it starts without none.
    if (
      !supply &&
      options.supply &&
      (selection.update || (await rememberedPapers(options.root, resultRevisionId)).length)
    ) {
      await ui.line(
        'The check that was pending has finished meanwhile. Nothing was started. Run the command again to ' +
          (selection.update ? 'add your copy.' : 'check with the copies kept on this computer.')
      );
      return EXIT.setup;
    }
    const { supplied, kept, masks } = supply ?? { supplied: [], kept: [], masks: masksOf() };

    let lookupContext;
    try {
      const { context } = await service.call('readNoveltyContext', { attemptId }, undefined, receipt, signal);
      lookupContext = await readArtifactJson(service, receipt, context, noveltyContextSchema, signal);
    } catch (error) {
      if (refused(subject, error)) {
        await ui.line(othersResultsSignInLine('novelty', options.commandName));
        return EXIT.setup;
      }
      if (!(error instanceof LaunchServiceError) || error.code !== 'NOT_FOUND') throw error;
      await ui.line('Nothing to check. The selected solve is no longer eligible.');
      return EXIT.ok;
    }
    if (
      lookupContext.attempt.attemptId !== attemptId ||
      lookupContext.attempt.eligibleResultId !== resultRevisionId ||
      lookupContext.claim.resultRevisionId !== resultRevisionId ||
      (subject.problem && !sameNoveltyValue(lookupContext.attempt.problem, subject.problem)) ||
      // HB31: another participant's result is saved under the number it was looked up by, which its check must name.
      lookupContext.attempt.problem.target !== subject.target
    ) {
      await ui.line(
        subject.problem
          ? 'The selected result has changed. Run ' + options.commandName + ' sync and select it again.'
          : 'The selected result has changed. Run ' + options.commandName + ' novelty again to see it as it is now.'
      );
      return EXIT.setup;
    }
    const { lanes: offered } = await service.call('listNoveltyLanes', {}, undefined, receipt, signal);
    // Only routes the participant confirmed (all enabled routes with --yes, which asks nothing).
    const lanes = offered.filter(
      ({ profile: { model } }) =>
        (!selection.formalizer || model.provider === selection.formalizer) &&
        (confirmed ?? options.routes).some(({ provider, mode }) => provider === model.provider && mode === model.mode)
    );
    if (!lanes.length) {
      await ui.line(
        (selection.formalizer
          ? 'The ' + selection.formalizer + ' route is unavailable for this novelty check. Run '
          : 'No enabled provider route can run this novelty check on this machine. Run ') +
          options.commandName +
          ' setup.'
      );
      return EXIT.setup;
    }
    // go-v2.53 (#162): the check's usual duration (its own model's when one provider runs it), and its time from here.
    const estimate = await options.stageEstimate?.(
      'novelty_check',
      lanes.length === 1 ? { provider: lanes[0]!.profile.model.provider, model: lanes[0]!.profile.model.modelId } : null
    );
    if (estimate) await ui.line('Novelty check: ' + estimate);
    const checkStarted = performance.now();
    // go-v2.68 (Batch F): the lookups and every lane's unread sources share one reader, so Zenodo is asked at its pace.
    let keyRefused = false;
    const lookupReader = politeReader(
      openAlexReader(options.lookupReader ?? readPublicLookup, options.openAlexKey ?? null, () => (keyRefused = true))
    );
    // go-v2.68 (Batch F): what an earlier check of this attempt could not read is looked up first (latest first).
    const earlierUnread = subject.earlier
      .toReversed()
      .flatMap((check) =>
        check.providers.flatMap(({ delivery }) =>
          delivery.output ? unreadAddresses(delivery.output, noveltyDeliverySourceKeys(check.input.problem)) : []
        )
      );
    const lookupInput = await runStage(ui, 'Searching scholarly sources and Lean projects…', () =>
      noveltyLookups(
        lookupContext,
        (ref, limit, current) => readArtifactBytes(service, receipt, ref, limit, current),
        signal,
        lookupReader,
        selection.doi,
        earlierUnread,
        options.lookupRetryMs
      )
    );
    if (keyRefused)
      await ui.line(
        `OpenAlex did not accept your key, so it was searched without one. Change the key in ${options.commandName} setup, or OPENALEX_API_KEY if you set it.`
      );
    // The owner's PDF batch: the open PDFs of what an earlier check could not read, then of the material leads. Their
    // texts stay in this checker's private state; only their records may be published.
    // A paper the person named is tried before any other, under its lead's own address, so its record says if it opened.
    const requested = selection.doi ? [doiAddress(selection.doi)] : [];
    // `--update`: a paper supplied now, or here before for this result, is given in place of any look for it.
    const own = papersOfCheck(supplied, kept, selection.doi);
    const ownAddresses = new Set(own.flatMap(({ addresses }) => addresses));
    const open = paperCandidates([...requested, ...earlierUnread], lookupContext.screeningLeads).filter(
      (address) => !ownAddresses.has(address)
    );
    if (!options.papers && open.length) await ui.line(papersNeedSignInLine(open.length, options.commandName));
    const candidates = options.papers ? open : [];
    const records = candidates.length
      ? (
          await runStage(ui, 'Reading open papers…', () =>
            readOpenPapers(candidates, {
              read: lookupReader,
              signal,
              root: options.root,
              extractor: options.papers?.extractor,
              missingReader: (line) => ui.line(line),
              room: { papers: paperLimits.papers - own.length, attempts: paperLimits.attempts - ownAddresses.size },
            })
          )
        ).records
      : [];
    // HB32: the public rows, each checked against the contract before it is sent, and all of them within the lookup
    // input's size (unreadable rows go first when they do not fit). A row not sent gives the checker no text: the
    // lanes give only the texts of the rows the service froze.
    const sent = sentPapers(lookupInput, [...suppliedRows(own), ...paperRows(records)]);
    // A check the person started for a paper of theirs never runs without it.
    if (own.length) {
      const recorded = new Set((sent.papers ?? []).flatMap((row) => (row.kind === 'unreadable' ? [] : [row.url])));
      if ([...ownAddresses].some((address) => !recorded.has(address))) {
        await ui.line('The public record of your paper could not be sent. Nothing was started.');
        return EXIT.setup;
      }
      await keepSuppliedTexts(options.root, own);
    }
    const dropped =
      records.filter(({ reason }) => reason === null).length -
      (sent.papers ?? []).filter(({ kind }) => kind === 'read').length;
    if (dropped > 0)
      await ui.line(
        (dropped === 1 ? 'One paper’s' : dropped + ' papers’') +
          ' public record could not be sent, so the checker is not given ' +
          (dropped === 1 ? 'its text.' : 'their texts.')
      );
    const startBody = {
      ...launchMutation(randomUUID()),
      attemptId,
      resultRevisionId,
      lookupInput: sent,
      routes: lanes.map(({ profile: { model } }) => ({ provider: model.provider, mode: model.mode })),
    };
    const start = (current: AbortSignal) => service.call('startNoveltyCheck', {}, startBody, receipt, current);
    let draftId: string | null = null;
    let pending: PendingNovelty | null = null;
    try {
      signal.throwIfAborted();
      const draft = await noveltyMutation(start, signal).catch(async (error: unknown) => {
        if (signal.aborted || uncertainNoveltyMutation(error)) {
          // Before any paid work, replay the same key to recover a draft whose reply was lost.
          const recovered = await start(cleanupSignal()).catch(() => null);
          if (!signal.aborted && recovered) return recovered;
          draftId = recovered?.id ?? null;
        }
        throw error;
      });
      draftId = draft.id;
      if (own.length) await rememberGiven(options.root, resultRevisionId, { now: supplied, given: own, masks });
      const frozen = await readArtifactJson(service, receipt, draft.input, noveltyTaskInputSchema, signal);
      if (
        draft.attemptId !== attemptId ||
        // go-v2.80: with a supplied paper, the lanes the service freezes state the rules for it as well.
        !sameNoveltyValue(draft.lanes, noveltyCheckLanes(lanes, sent.papers)) ||
        !sameNoveltyValue(frozen.problem, lookupContext.attempt.problem) ||
        !sameNoveltyValue(frozen.claim, lookupContext.claim) ||
        !sameNoveltyValue(
          { lookups: frozen.lookups, lean: frozen.lean, ...(frozen.papers !== undefined && { papers: frozen.papers }) },
          sent
        )
      )
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'startNoveltyCheck');
      const current: PendingNovelty = {
        id: draft.id,
        attemptId,
        inputSha256: digest(canonicalTransportJson(frozen)),
        resultRevisionId,
        target: subject.target,
        ...(subject.problem === null && { others: true as const }),
        originalSourceKeys: noveltyDeliverySourceKeys(frozen.problem),
        lanes: draft.lanes,
        finishKey: randomUUID(),
        cancelKey: null,
        deliveries: [],
        executions: draft.lanes.map(({ profile }) => ({ provider: adapterOf(profile), id: randomUUID() })),
      };
      await journal.keep(current);
      pending = current;
      // Retain every delivery before handing any of them to the service. Failures in either lane's
      // network settlement leave both receipts intact for sync. A signal still waits for both adapters.
      const reviewLane = async (lane: (typeof draft.lanes)[number], index: number): Promise<boolean> => {
        const task: LaunchTask = {
          id: randomUUID(),
          workflowId: draft.id,
          revision: 1,
          state: 'awaiting_input',
          attempt: 1,
          retryOfTaskId: null,
          runId: null,
          targetVersionId: frozen.problem.targetVersionId,
          profile: lane.profile,
          instructions: draft.input,
          input: null,
          execution: null,
          settlement: {
            state: 'pending',
            cause: null,
            check: null,
            validationIssues: [],
            settledAt: null,
            localStop: null,
            lateReceiptEvidenceOnly: false,
          },
          continuation: null,
          critiqueTarget: null,
        };
        const delivery = await runLane(
          lane,
          frozen,
          task,
          current.executions[index]!.id,
          current.originalSourceKeys ?? [],
          options,
          lookupReader,
          draft.lanes.length
        );
        await journal.retain(current, delivery);
        if (delivery.failure === 'refusal')
          await ui.line(
            providerName(delivery.provider) +
              ' stopped the novelty review under its safety policy. Your check and the provider receipt are saved.'
          );
        // A provider that failed still delivers (without a report): its lane did not return one.
        return delivery.output !== null;
      };
      // #92 B4: each provider's review is a lane of one live step.
      const step = ui.step ? await ui.step('Reviewing the evidence…') : null;
      if (!step) await ui.line('Reviewing the evidence…');
      const settled = await Promise.allSettled(
        draft.lanes.map(async (lane, index) => {
          const name = providerName(lane.profile.model.provider);
          await step?.lane(name, 'reviewing');
          try {
            const reported = await reviewLane(lane, index);
            await step?.lane(name, reported ? 'returned' : 'no usable report', reported ? 'success' : 'error');
            return reported;
          } catch (error) {
            await step?.lane(name, signal.aborted ? 'interrupted' : 'stopped', signal.aborted ? 'cancel' : 'error');
            throw error;
          }
        })
      );
      await step?.done(
        signal.aborted ? 'Reviewing the evidence · interrupted' : 'Reviewed',
        signal.aborted
          ? 'cancel'
          : settled.some((lane) => lane.status === 'rejected') ||
              !settled.some((lane) => lane.status === 'fulfilled' && lane.value)
            ? 'error'
            : 'success'
      );
      signal.throwIfAborted();
      for (const lane of settled) if (lane.status === 'rejected') throw lane.reason;
      // go-v2.53 (#162): the whole check's time, from its lookups until both reviews are back.
      return await journal.settle(await journal.timed(current, performance.now() - checkStarted), signal, false);
    } catch (error) {
      if (pending && signal.aborted) return interrupt(pending);
      if (!pending && draftId) {
        const params = { checkId: draftId };
        const body = launchMutation(randomUUID());
        await noveltyMutation(
          (current) => service.call('cancelNoveltyCheck', params, body, receipt, current),
          cleanupSignal()
        ).catch(() => {});
      }
      // `--update`: the service takes a copy only of a paper a finished check could not read in full, and says so.
      if (!pending && !signal.aborted && error instanceof LaunchServiceError && error.code === 'BAD_REQUEST') {
        // The reason names the address (a very long one cut short); its DOI is the one to have looked for first.
        const reason = error.serverMessage;
        const refusedAddress = [...ownAddresses]
          .sort((left, right) => right.length - left.length)
          .find((address) => reason?.includes(address.slice(0, 500)));
        if (reason && refusedAddress) {
          const doi = addressDoi(refusedAddress);
          await ui.line(sanitizeTerminalText(reason, { maxLength: 1000 }));
          await ui.line(
            `To have a check look for a paper first, run ${options.commandName} novelty ${selection.selector ?? attemptId} --doi ${doi ? sanitizeTerminalText(doi, { maxLength: 200 }) : '<DOI>'}`
          );
          return EXIT.usage;
        }
      }
      // HB31: the service decides who may start a check (a guest never may, whatever a listing said): nothing started.
      if (!pending && !signal.aborted && refused(subject, error)) {
        await ui.line(othersResultsSignInLine('novelty', options.commandName));
        return EXIT.setup;
      }
      if (!signal.aborted) {
        if (pending) {
          await reportNoveltyTime(ui, started);
          await ui.line(
            'Novelty check evidence was retained. Run ' +
              options.commandName +
              ' sync to finish it without running providers again.'
          );
        }
        throw error;
      }
      await ui.line('Novelty check interrupted.');
      return EXIT.interrupted;
    }
  });
  if (result === null) {
    await ui.line('A novelty check for this attempt is already running here.');
    return EXIT.setup;
  }
  return result;
}

/**
 * HB31: the end of a check of another participant's result: its card names the run's label as the service decides it
 * (a contributor's prior work counts; its "nothing found" never clears the owner's), and its report is this checker's.
 */
async function reportOthersCheck(result: NoveltySettlement, target: NoveltyTarget, options: Options, started: number) {
  const { signal, ui } = options;
  if (result.state !== 'stored') {
    await reportNoveltyTime(ui, started);
    await reportSettlement(ui, result.state);
    return signal.aborted ? EXIT.interrupted : result.state === 'expired' ? EXIT.setup : EXIT.ok;
  }
  const { check } = result;
  options.onStored?.(check);
  const written = await writeOthersReport(options.root, target.attemptId, check);
  const report = written ? displayPath(written) : result.reportPath ? displayPath(result.reportPath) : null;
  // The run's novelty as the service decides it now that this check is stored (read again; unread, it is not named).
  const label = signal.aborted
    ? null
    : await options
        .others!.find({ result: target.resultRevisionId }, signal)
        .then((current) =>
          current.target.resultRevisionId === target.resultRevisionId ? runNoveltyLabel(current.target) : null
        )
        .catch(() => null);
  const time = noveltyTimeText(started);
  const subject = 'CH-' + target.targetNo;
  const run = label ? { number: target.runNumber, label } : null;
  const supply = supplyHint(check, String(target.runNumber), options);
  const settles = solverUnchecked(target);
  if (ui.card) {
    await ui.card(noveltyCard(check, { time, report, target: subject, run, supply: supply.row, settles }));
    // Another participant's result is never in this machine's run index: without a local copy, the service has it.
    if (!signal.aborted && ui.outro)
      await ui.outro(
        report
          ? noveltyNext(check, options.commandName, String(target.runNumber), report, false, subject, supply.offered)
          : 'The service stored the full report. A standalone local copy could not be written.'
      );
  } else {
    for (const line of noveltyReportLines(check)) await ui.line(line, headlineLineMaxLength);
    for (const line of suppliedPaperLines(check, settles)) await ui.line('Your copy: ' + line, headlineLineMaxLength);
    if (run) await ui.line('Run ' + run.number + ': ' + sanitizeTerminalText(run.label, { maxLength: 120 }));
    if (supply.command) await ui.line(supplyLine(supply.command));
    await ui.line('Check time ' + time + '.');
    if (report) await ui.line('Full report: ' + report);
  }
  return signal.aborted ? EXIT.interrupted : EXIT.ok;
}

/** `--update`: whether this check left a paper unread that matters and can be supplied here, and the command that does. */
function supplyHint(check: NoveltyCheck, selector: string, options: Options) {
  const offered = !!options.supply && missesPaper(check);
  const command = offered ? options.commandName + ' novelty ' + selector + ' --update' : null;
  const outcome = noveltyOutcome(check);
  // Where the command is what to do next, the card does not name it too.
  return { offered, command, row: outcome === 'clear' || outcome === 'labelled' ? command : null };
}
const supplyLine = (command: string) =>
  `If you have a copy of a paper this check could not read in full, run ${command}`;

async function reportRecoveredCheck(
  result: NoveltySettlement,
  attempt: NoveltyIndexEntry,
  options: Options,
  started: number
) {
  const { index, signal, ui } = options;
  if (result.state !== 'stored') {
    await reportNoveltyTime(ui, started);
    await reportSettlement(ui, result.state);
    return signal.aborted ? EXIT.interrupted : result.state === 'expired' ? EXIT.setup : EXIT.ok;
  }
  const { check } = result;
  options.onStored?.(check);
  let indexed = false;
  // go-v2.56 (#148): whether Lean can state this attempt's problem, as the service says when the attempt is read again
  // below (the run index does not keep it); unread, it is unknown and verification is offered as before.
  let leanDiscipline = attempt.leanDiscipline;
  // The target's number as the service names it now, read with the attempt below; unread, it is not named.
  let currentTarget: string | null = null;
  // #179: whether this result's current Lean check passed, as the refreshed index says; unread, verify is still offered.
  let leanChecked = false;
  try {
    const refreshed = await index.upsert(
      attempt.attemptId,
      attempt.resultsPath,
      signal.aborted ? AbortSignal.timeout(15_000) : signal,
      options.localPaths
    );
    if (!refreshed.noveltyCheck.some(({ id }) => id === check.id))
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'readNoveltyCheck');
    indexed = true;
    leanDiscipline = refreshed.leanDiscipline;
    currentTarget = refreshed.problem.target;
    leanChecked = leanCheckedRevision(refreshed, check.resultRevisionId);
  } catch {
    await ui.line('The check is stored. Run ' + options.commandName + ' sync to refresh the local index.');
  }
  // #92 B4: the readable report goes to the attempt's results folder as novelty.md; report.json stays the record.
  // The check is stored: whatever happens to the refresh (an interrupt included), its card is still shown. The
  // folder's novelty.md is offered only when it holds this check (it is kept as it was when the checks could not be
  // read, and a participant's own copy is never replaced).
  const refreshed = signal.aborted
    ? null
    : await options.refreshResults?.(attempt.attemptId, signal, 'novelty.md').catch(() => null);
  const folder =
    refreshed &&
    (await fs.readFile(path.join(refreshed, 'novelty.md'), 'utf8').then(
      (text) => text.includes('Check ' + check.id + '.'),
      () => false
    ))
      ? refreshed
      : null;
  // A refresh that wrote the attempt's folder for the first time records it in the run index, so verify finds it.
  if (refreshed && indexed && attempt.resultsPath !== refreshed && !signal.aborted)
    await index.upsert(attempt.attemptId, refreshed, signal, options.localPaths).catch(() => {});
  const report = folder
    ? displayPath(path.join(folder, 'novelty.md'))
    : result.reportPath
      ? displayPath(result.reportPath)
      : indexed
        ? displayPath(index.file)
        : null;
  const time = noveltyTimeText(started);
  // A paper supplied next is named with the shortest name of this result, read only when there is one to supply.
  const short = async () => verificationHintSelector(attempt, (await index.read().catch(() => null)) ?? []);
  const misses = !!options.supply && missesPaper(check);
  const supply = supplyHint(check, misses ? await short() : attempt.attemptId, options);
  if (ui.card) {
    await ui.card(noveltyCard(check, { time, report, target: currentTarget, supply: supply.row }));
    if (!signal.aborted && ui.outro) {
      // A problem Lean cannot state (another discipline's) is not offered verification; unknown or absent still is.
      const verifiable =
        leanDiscipline !== 'other' &&
        !leanChecked &&
        attempt.solves.some((s) => s.resultRevisionId === check.resultRevisionId && eligibleVerificationSolve(s));
      const needsSelector = verifiable && noveltyOutcome(check) === 'clear';
      const selector = needsSelector || misses ? await short() : attempt.attemptId;
      if (!signal.aborted)
        await ui.outro(
          noveltyNext(check, options.commandName, selector, report, verifiable, currentTarget, supply.offered)
        );
    }
  } else {
    for (const line of noveltyReportLines(check)) await ui.line(line, headlineLineMaxLength);
    for (const line of suppliedPaperLines(check)) await ui.line('Your copy: ' + line, headlineLineMaxLength);
    if (supply.command) await ui.line(supplyLine(supply.command));
    await ui.line('Check time ' + time + '.');
    if (report) await ui.line('Full report: ' + report);
  }
  return signal.aborted ? EXIT.interrupted : EXIT.ok;
}
