import { spendBasis } from './spend-label.ts';
import type { StageEstimateLine } from './stage-estimates.ts';
import { publicationNextCommand } from './publish/evidence.ts';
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
} from './novelty-report.ts';
import {
  budgetInstructions,
  canonicalTransportJson,
  modelOutputGrammar,
  eligibleVerificationSolve,
  noveltyContextSchema,
  noveltyTaskInputSchema,
  submitInstructions,
  submitToolDefinition,
  type NoveltyCheck,
  type NoveltyDelivery,
  type NoveltyLane,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { EXIT } from '../exit-codes.ts';
import { digest } from '../providers/storage.ts';
import { ProviderError, type LaunchPrepared, type LaunchExecutor } from '../providers/types.ts';
import { usdText } from '../providers/usage-report.ts';
import { displayPath, sanitizeTerminalText } from '../text.ts';
import type { LocalUi } from '../ui/local.ts';
import { readArtifactBytes, readArtifactJson } from './artifacts.ts';
import { adapterOf, launchRequest } from './engine.ts';
import { nextNoveltyRepair, type NoveltyTurn } from './novelty-repair.ts';
import { attemptsForTarget, targetSelectorLine, type NoveltyIndex, type NoveltyIndexEntry } from './novelty-index.ts';
import { noveltyLookups, noveltySearchGuidance } from './novelty-lookups.ts';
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
  verificationHintSelector,
  verificationPrefixMatches,
} from './verification-selector.ts';

type FrozenInput = z.infer<typeof noveltyTaskInputSchema>;
type Selection = { selector: string | null; yes: boolean; formalizer?: string; doi?: string };
type Route = { provider: string; mode: string };
type Options = {
  /** go-v2.53 (#162): the owner's line for how long a part usually takes, or null when the service lists none. */
  stageEstimate?: StageEstimateLine;
  ui: StageUi & Pick<LocalUi, 'choose' | 'confirm' | 'path'> & Partial<Pick<LocalUi, 'step' | 'card' | 'outro'>>;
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

const date = (value: string) => value.slice(0, 10);
const outcome = (value: string) => value.replaceAll('_', ' ');
const routeMode = (mode: string) => (mode === 'api_key' ? 'API key' : outcome(mode));
function attemptDetails(entry: NoveltyIndexEntry) {
  const check = entry.noveltyCheck.at(-1);
  const solve = entry.solves.find(({ resultRevisionId }) => resultRevisionId === entry.eligibleResultId);
  const result = solve ? outcomeWords(solve.outcome, !!entry.problem.refutation) : 'Outcome unavailable';
  const history = check ? 'Last check ' + date(check.checkedAt) + ' · ' + noveltyTitle(check, check.headline) : '';
  return { result, history };
}

export async function selectNoveltyAttempt(
  entries: readonly NoveltyIndexEntry[],
  { selector, yes, doi }: Selection,
  ui: Pick<Options['ui'], 'line' | 'choose' | 'confirm'>,
  commandName: string,
  signal: AbortSignal,
  // The routes the question names: read when it is asked (the service's offer can change).
  routes: readonly Route[] | (() => Promise<readonly Route[] | null>),
  resultsPathAllowed?: Options['resultsPathAllowed']
): Promise<{ attempt: NoveltyIndexEntry } | { code: number }> {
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
  if (doi) await ui.line('Paper to check · ' + doi + ' · This identifier will be public with the new search.');
  if (!yes) {
    // #92 B4: the question names the routes that will run, instead of a separate line.
    const named = typeof routes === 'function' ? await routes() : routes;
    if (!named) {
      await ui.line('Select a provider interactively, or use --yes with --formalizer openai or --formalizer anthropic');
      return { code: EXIT.usage };
    }
    const modes = new Set(named.map(({ mode }) => mode));
    const names = named.map(({ provider, mode }) =>
      modes.size > 1 ? providerName(provider) + ' (' + routeMode(mode) + ')' : providerName(provider)
    );
    const using = names.length
      ? ' with ' + names.join(' and ') + (modes.size === 1 ? ' (' + routeMode([...modes][0]!) + ')' : '')
      : '';
    const consent = await ui.confirm('Check ' + selected.problem.target + ' for earlier work' + using + '?', signal);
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
  options: Options
): Promise<NoveltyDelivery> {
  const { profile, outputRole, instructions } = lane;
  const provider = adapterOf(profile);
  const { signal } = options;
  const executor = options.executor(task, path.join(options.root, task.workflowId, 'executions'));
  const grammar = modelOutputGrammar(outputRole, provider, profile.model.mode);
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
          tool: submitToolDefinition(outputRole, provider, profile.model.mode),
        },
        suppliedPolicies: [],
        context: frozen,
        currentDate: frozen.currentDate,
        grammar,
      },
      executionId,
      { selectedFieldKeys: [], artifactIds, suppliedFindingIds: frozen.claim.findings?.map((f) => f.findingId) ?? [] },
      { outputRole }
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
    originalSourceKeys
  );
}

function noveltySpendUnit(lanes: readonly NoveltyLane[]) {
  return ' ' + spendBasis(lanes.map(({ profile }) => profile.model.mode));
}

/** #92 B4: what the check's providers cost, as one value: the API-equivalent estimate, its route, and the time. */
function noveltySpendText(lanes: readonly NoveltyLane[], deliveries: readonly NoveltyDelivery[], started: number) {
  const amounts = lanes.map(({ profile }) => ({
    provider: profile.model.provider,
    spend: deliveries.find((d) => d.provider === profile.model.provider)?.spendMicrousd ?? null,
  }));
  const unknown = amounts.filter(({ spend }) => spend === null).map(({ provider }) => providerName(provider));
  const measured = amounts.flatMap(({ spend }) => (spend === null ? [] : [spend]));
  const amount = measured.reduce((sum, cost) => sum + cost, 0);
  // The estimate is labelled by its routes: a subscription lane's is API-equivalent, an API-key lane's estimates participant billing.
  const modes = new Set(lanes.map(({ profile }) => profile.model.mode));
  const route = modes.size === 1 && modes.has('subscription') ? ' (subscription)' : '';
  return (
    (measured.length
      ? (measured.length < amounts.length ? 'at least ' : '≈ ') + usdText(amount) + noveltySpendUnit(lanes) + route
      : 'unavailable') +
    (unknown.length ? ' · usage unavailable for ' + unknown.join(', ') : '') +
    ' · ' +
    elapsedText(performance.now() - started)
  );
}

async function reportNoveltySpend(
  ui: Pick<LocalUi, 'line'>,
  lanes: readonly NoveltyLane[],
  deliveries: readonly NoveltyDelivery[],
  started: number
) {
  const amounts = lanes.map(({ profile }) => ({
    provider: profile.model.provider,
    spend: deliveries.find((d) => d.provider === profile.model.provider)?.spendMicrousd ?? null,
  }));
  const unknown = amounts.filter(({ spend }) => spend === null).map(({ provider }) => providerName(provider));
  const costs = amounts.map(({ spend }) => spend);
  const measured = costs.filter((amount) => amount !== null);
  const amount = measured.reduce((sum, cost) => sum + cost, 0);
  const price = !measured.length
    ? 'unavailable'
    : (measured.length < costs.length ? 'at least ' : 'about ') + usdText(amount) + noveltySpendUnit(lanes);
  await ui.line(
    'Check spend ' +
      price +
      (unknown.length ? ' · usage unavailable for ' + unknown.join(', ') : '') +
      ' · ' +
      elapsedText(performance.now() - started) +
      ' this session.'
  );
  if (lanes.some(({ profile }) => profile.model.mode === 'subscription'))
    await ui.line('Subscription usage is shown at equivalent API prices.');
}

function reportPendingSpend(ui: Pick<LocalUi, 'line'>, pending: PendingNovelty, started: number) {
  return reportNoveltySpend(
    ui,
    pending.lanes,
    pending.deliveries.map(({ delivery }) => delivery),
    started
  );
}

function reportSettlement(ui: Options['ui'], state: 'cancelled' | 'expired') {
  return ui.line(
    state === 'cancelled'
      ? 'The pending novelty check was cancelled.'
      : 'The service can no longer finish the retained novelty check. Its evidence is kept locally.'
  );
}

export async function syncPendingNovelty(options: Recovery): Promise<void> {
  let attempts: string[];
  try {
    attempts = await pendingNoveltyAttempts(options.root);
  } catch {
    options.signal.throwIfAborted();
    await options.ui.line('Pending novelty check files could not be read. Their local evidence was kept.');
    return;
  }
  if (options.staleSession) return;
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
            await reportNoveltySpend(
              options.ui,
              result.check.providers,
              result.check.providers.map(({ delivery }) => delivery),
              started
            );
            if (result.reportPath) await options.ui.path(result.reportPath, 'Full report');
            else {
              await options.ui.line(
                'The service stored the full report. A standalone local copy could not be written.'
              );
            }
          } else {
            await reportPendingSpend(options.ui, result.pending, started);
            await reportSettlement(options.ui, result.state);
          }
        } catch (error) {
          options.signal.throwIfAborted();
          if (!(error instanceof LaunchServiceError) && !uncertainNoveltyMutation(error)) throw error;
          await reportPendingSpend(options.ui, (await journal.read().catch(() => null)) ?? pending, started);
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
}

export async function runNoveltyCommand(selection: Selection, options: Options): Promise<number> {
  const { ui, service, index, receipt, signal } = options;
  const started = performance.now();
  const indexed = await index.readNumbered(signal);
  let entries = indexed ?? (await index.rebuild(await options.localPaths(), signal, undefined, false));
  // #179 W8g: an attempt made on another machine is missing from this one's index until the service's attempt list is
  // read again: a selector that names none of the indexed attempts reads it once, as `sync` does (a rebuild just did).
  if (indexed && selection.selector && namesNoAttempt(entries, selection.selector))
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
            label: providerName(provider) + ' · ' + modelId,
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
  const selected = await selectNoveltyAttempt(
    entries,
    selection,
    ui,
    options.commandName,
    signal,
    running,
    options.resultsPathAllowed
  );
  if ('code' in selected) return selected.code;
  const { attempt } = selected;
  const { attemptId, eligibleResultId } = attempt;
  const resultRevisionId = eligibleResultId!;
  const result = await lockPendingNovelty(options, attemptId, async (journal) => {
    const cleanupSignal = () => AbortSignal.timeout(15_000);
    const interrupt = async (pending: PendingNovelty) => {
      const cancelled = await journal.cancel(pending, cleanupSignal()).catch(() => null);
      if (cancelled?.state === 'stored') return cancelled;
      const observed = cancelled?.pending ?? (await journal.read().catch(() => null)) ?? pending;
      await reportPendingSpend(ui, observed, started);
      // #164: what to do is the last line.
      await ui.line('Novelty check interrupted.');
      if (!cancelled) await ui.line('The cancellation is pending. Run ' + options.commandName + ' sync to confirm it.');
      return EXIT.interrupted;
    };
    // A second command can reconcile the previous one, but a re-check always starts with a fresh consent.
    const prior = await journal.read();
    if (prior) {
      await ui.line('Recovering the pending novelty check without running providers…');
      try {
        const recovered = await journal.settle(prior, signal, true);
        if (selection.doi && (recovered.state !== 'stored' || !requestedPaperIncluded(recovered.check, selection.doi)))
          await ui.line('To include the requested DOI in a new search, run novelty again with --doi.');
        return recovered;
      } catch (error) {
        await reportPendingSpend(ui, (await journal.read().catch(() => null)) ?? prior, started);
        if (!signal.aborted) throw error;
        await ui.line(
          'Novelty recovery interrupted. Run ' + options.commandName + ' sync to finish the retained check.'
        );
        return EXIT.interrupted;
      }
    }

    let lookupContext;
    try {
      const { context } = await service.call('readNoveltyContext', { attemptId }, undefined, receipt, signal);
      lookupContext = await readArtifactJson(service, receipt, context, noveltyContextSchema, signal);
    } catch (error) {
      if (!(error instanceof LaunchServiceError) || error.code !== 'NOT_FOUND') throw error;
      await ui.line('Nothing to check. The selected solve is no longer eligible.');
      return EXIT.ok;
    }
    if (
      lookupContext.attempt.attemptId !== attemptId ||
      lookupContext.attempt.eligibleResultId !== resultRevisionId ||
      lookupContext.claim.resultRevisionId !== resultRevisionId ||
      !sameNoveltyValue(lookupContext.attempt.problem, attempt.problem)
    ) {
      await ui.line('The selected result has changed. Run ' + options.commandName + ' sync and select it again.');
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
    const lookupInput = await runStage(ui, 'Searching scholarly sources and Lean projects…', () =>
      noveltyLookups(
        lookupContext,
        (ref, limit, current) => readArtifactBytes(service, receipt, ref, limit, current),
        signal,
        undefined,
        selection.doi
      )
    );
    const startBody = {
      ...launchMutation(randomUUID()),
      attemptId,
      resultRevisionId,
      lookupInput,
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
      const frozen = await readArtifactJson(service, receipt, draft.input, noveltyTaskInputSchema, signal);
      if (
        draft.attemptId !== attemptId ||
        !sameNoveltyValue(draft.lanes, lanes) ||
        !sameNoveltyValue(frozen.problem, lookupContext.attempt.problem) ||
        !sameNoveltyValue(frozen.claim, lookupContext.claim) ||
        !sameNoveltyValue({ lookups: frozen.lookups, lean: frozen.lean }, lookupInput)
      )
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'startNoveltyCheck');
      const current: PendingNovelty = {
        id: draft.id,
        attemptId,
        inputSha256: digest(canonicalTransportJson(frozen)),
        resultRevisionId,
        target: attempt.problem.target,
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
          options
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
      if (!signal.aborted) {
        if (pending) {
          await reportPendingSpend(ui, (await journal.read().catch(() => null)) ?? pending, started);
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
  if (typeof result === 'number') return result;
  return reportRecoveredCheck(result, attempt, options, started);
}

async function reportRecoveredCheck(
  result: NoveltySettlement,
  attempt: NoveltyIndexEntry,
  options: Options,
  started: number
) {
  const { index, signal, ui } = options;
  if (result.state !== 'stored') {
    await reportPendingSpend(ui, result.pending, started);
    await reportSettlement(ui, result.state);
    return signal.aborted ? EXIT.interrupted : result.state === 'expired' ? EXIT.setup : EXIT.ok;
  }
  const { check } = result;
  options.onStored?.(check);
  let indexed = false;
  let publish: ReturnType<typeof publicationNextCommand> = null;
  // go-v2.56 (#148): whether Lean can state this attempt's problem, as the service says when the attempt is read again
  // below (the run index does not keep it); unread, it is unknown and verification is offered as before.
  let leanDiscipline = attempt.leanDiscipline;
  // The target's number as the service names it now, read with the attempt below; unread, it is not named.
  let currentTarget: string | null = null;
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
    publish = leanDiscipline === 'other' ? null : publicationNextCommand(refreshed);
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
  const cost = noveltySpendText(
    check.providers,
    check.providers.map(({ delivery }) => delivery),
    started
  );
  if (ui.card) {
    await ui.card(noveltyCard(check, { cost, report, target: currentTarget }));
    // Only publish knows where the checked evidence lives. A synchronized results folder can
    // support publication even if the solve is absent from this machine's launch journal.
    if (!signal.aborted && ui.outro) {
      // A problem Lean cannot state (another discipline's) is not offered verification; unknown or absent still is.
      const verifiable =
        leanDiscipline !== 'other' &&
        attempt.solves.some((s) => s.resultRevisionId === check.resultRevisionId && eligibleVerificationSolve(s));
      const needsSelector = !publish && verifiable && noveltyOutcome(check) === 'clear';
      const selector = needsSelector
        ? verificationHintSelector(attempt, (await index.read().catch(() => null)) ?? [])
        : attempt.attemptId;
      if (!signal.aborted)
        await ui.outro(noveltyNext(check, options.commandName, selector, report, publish, verifiable, currentTarget));
    }
  } else {
    for (const line of noveltyReportLines(check)) await ui.line(line, headlineLineMaxLength);
    await ui.line('Check spend ' + cost + '.');
    if (report) await ui.line('Full report: ' + report);
  }
  return signal.aborted ? EXIT.interrupted : EXIT.ok;
}
