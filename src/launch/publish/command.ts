import {
  attemptsForTarget,
  isVerificationPrefix,
  namesNoAttempt,
  publicationDraftHintSelector,
  targetSelectorLine,
  verificationHintSelector,
  verificationPrefixMatches,
} from '../verification-selector.ts';
import type { StageEstimateLine } from '../stage-estimates.ts';
import { reviewPublicationReadme, savedScopeReviewSpend, preflightScopeReview } from './scope-review.ts';
import { LaunchServiceError } from '../service.ts';
import { TransportError } from '../../http.ts';
import { requirePublicationAuthorRoute } from './route-preflight.ts';
import { providerName } from '../../ui/names.ts';
import { linuxPublicationRetry, publicationProofIdentity } from './proof-identity.ts';
import { verificationLeanPinFor } from '../verification-pins.ts';
import { publicationPinsMatch } from '../verification-toolchain.ts';
import type { StageUi } from '../../ui/stage.ts';
import * as fs from 'node:fs/promises';
import { z } from 'zod';
import path from 'node:path';
import type { PublicationLane } from '@coldharvest/contracts/go-v2';
import { EXIT } from '../../exit-codes.ts';
import type { CliContext } from '../../context.ts';
import { RELEASE_ORIGIN, type BuildProfile } from '../../profile.ts';
import { publicationHandoffEmail, savePublicationHandoff } from './handoff.ts';
import type { LocalUi } from '../../ui/local.ts';
import { privateDirectory } from '../../providers/storage.ts';
import { ProviderError, type LaunchExecutor } from '../../providers/types.ts';
import type { NoveltyIndex, NoveltyIndexEntry } from '../novelty-index.ts';
import { checkedEvidenceWorkspace } from '../verification-workspace.ts';
import type { LaunchSession, LaunchTask, LaunchWorkflow } from '../session.ts';
import type { LaunchService } from '../service.ts';
import type { LaunchTransfer } from '../transfer.ts';
import type { LookupReader } from '../novelty-http.ts';
import { retainVerificationJson } from '../verification-phase.ts';
import {
  checkPublicationNativeAccess,
  draftPrivacy,
  publicationAuthor,
  publicationAuthorStopUnconfirmed,
  savedPublicationAuthors,
  type DraftPrivacy,
} from './author.ts';
import { localVerificationApprovalDirectories } from '../verification-proof.ts';
import { readVerificationJson } from '../verification-phase.ts';
import { verificationFinishedLocally } from '../verification-delivery.ts';
import { importsPinnedVerificationModule } from '../verification-inputs.ts';
import {
  externalPublicationSource,
  publicationAttempts,
  publicationEvidence,
  publicationExclusions,
  solvedElsewhere,
} from './evidence.ts';
import { connectPublicationGitHub, publicationSlugError } from './github.ts';
import { publicationAttribution, publicationRoute, type PublicationModelRequest } from './model.ts';
import {
  certifyPublicationProof,
  PublicationReplayFailure,
  publicationReplayToolchain,
  verifyCertifiedPackage,
} from './replay.ts';
import { PublicationHandoffError } from './record.ts';
import {
  acquirePublicationRecoveryLock,
  publicationDraftPrefixMatches,
  recoverConfirmedPublications,
} from './recovery.ts';
import { runPublication, type PublicationWorkflow } from './workflow.ts';
import { usesClack } from '../../presenter.ts';
import { isWslWindowsPath, wslWindowsDriveMessage } from '../../windows.ts';

interface PublicationOptions {
  ui: StageUi &
    Pick<LocalUi, 'choose' | 'confirm' | 'path' | 'copyable' | 'inputText'> &
    Partial<Pick<LocalUi, 'card'>>;
  context: CliContext;
  signal: AbortSignal;
  root: string;
  verificationRoot: string;
  toolchainRoot: string;
  index: NoveltyIndex;
  localPaths(): Promise<ReadonlyMap<string, string>>;
  service: LaunchService;
  receipt: string;
  defaultProvider: string | null;
  providers: readonly string[];
  showPublished?: boolean;
  /** `publish <selector>`: CH-N, an attempt ID or a verification prefix. */
  selector?: string;
  formalizer?: 'openai' | 'anthropic';
  usable(model: PublicationLane['profile']['model']): boolean;
  executor(task: LaunchTask, root: string): LaunchExecutor;
  attempt(attemptId: string): Promise<{ session: LaunchSession; transfer: LaunchTransfer; workflow: LaunchWorkflow }>;
  /** Whether this machine ran the attempt's solve, whose record of private inputs the publication scan needs. */
  solvedHere?(attemptId: string): Promise<boolean>;
  privateTexts: readonly string[];
  paperLookup?: LookupReader;
  /** go-v2.53 (#162): the owner's line for how long a part usually takes, or null when the service lists none. */
  stageEstimate?: StageEstimateLine;
}

export function publicationWorkflowUi(
  ui: PublicationWorkflow['ui'],
  context: Pick<CliContext, 'env' | 'stdout' | 'stdin'>
): PublicationWorkflow['ui'] {
  return {
    choose: ui.choose.bind(ui),
    confirm: ui.confirm.bind(ui),
    line: ui.line.bind(ui),
    ...(ui.stage && { stage: ui.stage.bind(ui) }),
    ...(ui.card && { card: ui.card.bind(ui) }),
    ...(ui.outro && { outro: ui.outro.bind(ui) }),
    ...(ui.path && { path: ui.path.bind(ui) }),
    ...(ui.inputText && usesClack(context) && context.stdin?.isTTY && { inputText: ui.inputText.bind(ui) }),
  };
}

const lineageApproval = z.object({ reusedApprovalFrom: z.string().uuid().nullish() });
const journalAttempt = z.object({ attemptId: z.string() });

/** One read of the account's journals: finished checks by published ID, and journals by attempt. */
export async function publicationJournalInventory(verificationRoot: string, signal: AbortSignal) {
  const root = await fs.realpath(verificationRoot);
  const finished = new Map<string, string>();
  const byAttempt = new Map<string, string[]>();
  for (const name of (await fs.readdir(root)).sort()) {
    signal.throwIfAborted();
    if (!name.startsWith('verify-')) continue;
    const directory = path.join(root, name);
    const receipt = await verificationFinishedLocally(directory).catch(() => null);
    if (receipt) finished.set(receipt.id, directory);
    const start = await readVerificationJson(directory, 'start.json', journalAttempt).catch(() => null);
    const closed = (await fs.lstat(path.join(directory, 'closed.json')).catch(() => null))?.isFile();
    // An interrupted journal is left out: copied, it would be resumed there as pending work.
    if (start && (receipt || closed))
      byAttempt.set(start.attemptId, [...(byAttempt.get(start.attemptId) ?? []), directory]);
  }
  return { verificationRoot, root, finished, byAttempt };
}

const lineageRecords = ['published.json', 'start.json', 'scope.json', 'approval.json'];

/**
 * What the machine that solved an attempt needs from this one to publish its check: the check's journal, every
 * journal its approval was reused from, the attempt's other journals (publication reads their earlier statements)
 * and its evidence workspace. Each is named relative to the state folder as configured (`verification/<account>/…`),
 * so the copy lands where `publish` looks on the other machine. Null when a lineage journal is not here whole: the
 * check cannot be copied, and no copy is advised.
 */
export async function publicationElsewhereCopy(
  inventory: Awaited<ReturnType<typeof publicationJournalInventory>>,
  journal: string,
  workspace: string,
  attemptId: string
) {
  const { root, finished, byAttempt, verificationRoot } = inventory;
  const journals = [path.join(root, path.basename(journal))];
  for (let current = journals[0]!; ; ) {
    for (const record of lineageRecords)
      if (!(await fs.lstat(path.join(current, record)).catch(() => null))?.isFile()) return null;
    const approval = await readVerificationJson(current, 'approval.json', lineageApproval).catch(() => null);
    if (!approval) return null;
    if (!approval.reusedApprovalFrom) break;
    const next = finished.get(approval.reusedApprovalFrom);
    if (!next || journals.includes(next)) return null;
    journals.push(next);
    current = next;
  }
  const workspaceReal = await fs.realpath(workspace).catch(() => null);
  if (!workspaceReal) return null;
  const stateRoot = path.dirname(path.dirname(verificationRoot));
  const account = path.relative(stateRoot, verificationRoot);
  const folders: string[] = [];
  for (const folder of new Set([...journals, ...(byAttempt.get(attemptId) ?? []), workspaceReal])) {
    const inside = path.relative(root, folder);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
    folders.push(path.join(account, inside));
  }
  return { folders, stateRoot };
}

/** A public run number belongs to a result, not to its catalog entry or verification. */
export async function publicationRunNumber(
  profile: BuildProfile,
  service: Pick<LaunchService, 'call'>,
  receipt: string,
  signal: AbortSignal,
  attemptId: string,
  resultRevisionId: string | null
) {
  if (profile.kind !== 'release' || profile.backendOrigin !== RELEASE_ORIGIN || !resultRevisionId) return null;
  try {
    const { target } = await service.call('findVerificationTarget', {}, undefined, receipt, signal, {
      result: resultRevisionId,
    });
    return target.own && target.attemptId === attemptId && target.resultRevisionId === resultRevisionId
      ? target.runNumber
      : null;
  } catch (error) {
    signal.throwIfAborted();
    // A missing public run or dropped connection can leave out this optional link. Propagate
    // explicit service errors (including authentication and maintenance) before starting paid work.
    if (error instanceof TransportError || (error instanceof LaunchServiceError && error.code === 'NOT_FOUND'))
      return null;
    throw error;
  }
}

/**
 * `publish <selector>`: the attempt IDs it names, or the line that says why it names none. It reads the same backfilled
 * index the listing does. CH-N follows `attemptsForTarget` (#156); an ID must be in the index; a prefix must name one
 * attempt among the index and the retained publication identities (`retained`, as `publish draft` reads them).
 */
export function resolvePublicationSelector(
  selector: string,
  entries: readonly NoveltyIndexEntry[],
  commandName: string,
  retained: readonly string[] = []
): ReadonlySet<string> | string {
  let ids: string[];
  if (/^CH-/u.test(selector)) {
    const numbered = attemptsForTarget(entries, selector);
    const moved = targetSelectorLine(selector, numbered, commandName + ' publish');
    if (moved) return moved;
    ids = numbered.entries.map(({ attemptId }) => attemptId);
  } else if (entries.some(({ attemptId }) => attemptId === selector)) ids = [selector];
  else if (isVerificationPrefix(selector)) {
    ids = verificationPrefixMatches(entries, selector).map(({ attemptId }) => attemptId);
    if (new Set([...ids, ...retained]).size > 1)
      return 'This selector matches more than one local attempt. Use a longer prefix or a full attempt ID.';
  } else ids = [];
  // #179 W8g: `readPublicationSelector` has read the service's attempt list again by now.
  if (!ids.length)
    return (
      'Nothing to publish for ' +
      selector +
      '. None of your attempts matches it, on this machine or on the service. Check the CH number or attempt ID.'
    );
  return new Set(ids);
}

/**
 * #179 W8g: `resolvePublicationSelector` over the index, read again from the service's attempt list once when the
 * selector names none of the indexed attempts: one made on another machine is missing here until then, as after
 * `sync`.
 */
export async function readPublicationSelector(
  selector: string,
  read: () => Promise<readonly NoveltyIndexEntry[]>,
  refresh: () => Promise<readonly NoveltyIndexEntry[]>,
  commandName: string,
  retained: readonly string[] = []
) {
  let entries = await read();
  if (namesNoAttempt(entries, selector)) entries = await refresh();
  return resolvePublicationSelector(selector, entries, commandName, retained);
}

export async function runPublicationCommand(options: PublicationOptions) {
  await privateDirectory(options.root, true);
  const workParent = await fs.realpath(options.root);
  const recoveryParent = path.join(workParent, 'recovery');
  await privateDirectory(recoveryParent, true);
  // A prefix must be unique among retained publication identities too, read under the lock as `publish draft` does.
  let retained: readonly string[] = [];
  if (options.selector && isVerificationPrefix(options.selector))
    try {
      // #179 W8g: a machine with no rows for this account reads them from the service first, so a prefix of an
      // attempt made elsewhere is resolved as after `sync`.
      const own = await options.index.readForVerification(await options.localPaths(), options.signal);
      // The service lists none of this account's attempts: the prefix names nothing, and the index is not missing.
      if (!own.length) {
        await options.ui.line(resolvePublicationSelector(options.selector, [], options.context.commandName) as string);
        return EXIT.usage;
      }
      retained = (
        await publicationDraftPrefixMatches(recoveryParent, options.index, options.selector, options.signal)
      ).map(({ attemptId }) => attemptId);
    } catch (error) {
      if (!(error instanceof PublicationHandoffError)) throw error;
      await options.ui.line(error.message);
      return EXIT.usage;
    }
  const release = await acquirePublicationRecoveryLock(recoveryParent);
  if (!release) {
    await options.ui.line('Another publication is active for this account.');
    return EXIT.setup;
  }
  try {
    return await runLockedPublication(options, workParent, recoveryParent, retained);
  } catch (error) {
    if (!(error instanceof PublicationReplayFailure)) throw error;
    await options.ui.line('Clean-copy publication verification failed. ' + error.message);
    return EXIT.internal;
  } finally {
    await release();
  }
}

async function runLockedPublication(
  options: PublicationOptions,
  workParent: string,
  recoveryParent: string,
  retained: readonly string[] = []
) {
  const { context, ui, signal, index, service, receipt } = options;
  const readIndex = async () => index.readForVerification(await options.localPaths(), signal);
  let github: ReturnType<typeof connectPublicationGitHub> | undefined;
  const connectGitHub = () => (github ??= connectPublicationGitHub({ env: context.env, signal }));
  const recovery = await recoverConfirmedPublications(
    recoveryParent,
    index,
    signal,
    ui,
    connectGitHub,
    async (attemptId, publication) => {
      await savePublicationHandoff(workParent, ui, publication, () =>
        publicationHandoffEmail(publication, index, attemptId, signal, options.privateTexts)
      );
    }
  );
  let lane: PublicationLane | null = null;
  let compiledSha256: string | undefined;
  let skipPackageBuild = false;
  async function replayStep<T>(step: Promise<T>, checkSignal: AbortSignal): Promise<T> {
    try {
      return await step;
    } catch (error) {
      checkSignal.throwIfAborted();
      const message = error instanceof Error ? error.message.slice(0, 4096) : 'Local replay error.';
      try {
        const location = await fs.mkdtemp(path.join(workParent, 'replay-diagnostics-'));
        await retainVerificationJson(
          location,
          'replay.json',
          error instanceof PublicationReplayFailure ? error.diagnostics : { message }
        );
        await ui.path(path.join(location, 'replay.json'), 'Publication replay log:');
      } catch {
        await ui.line('Could not save the publication replay log.');
      }
      if (error instanceof PublicationReplayFailure) throw error;
      throw new Error('Clean-copy publication verification failed. Could not complete the local replay.');
    }
  }
  let checked: Awaited<ReturnType<typeof publicationEvidence>> | undefined;
  let privacy: DraftPrivacy | undefined;
  const executionRoot = (binding: string) => path.join(workParent, 'executions-' + binding);
  const scopeReviewRoot = (binding: string, executionId: string) => path.join(executionRoot(binding), executionId);
  async function readAttemptInputs(attemptId: string) {
    const attempt = await options.attempt(attemptId);
    const exclusions = await publicationExclusions(attempt.session, attempt.transfer, options.privateTexts, signal);
    privacy = await draftPrivacy(exclusions);
    return { ...attempt, exclusions };
  }
  let inputs: ReturnType<typeof readAttemptInputs> | undefined;
  // One attempt is selected per command. Fetch retained private inputs only after finding a valid local
  // output in the credential-free preflight. Use that exact exclusion snapshot for the full attempt.
  const attemptInputs = (id: string) => (inputs ??= readAttemptInputs(id));
  function history(
    binding: string,
    attribution: ReturnType<typeof publicationAttribution>,
    getPrivacy: () => Promise<DraftPrivacy>,
    draft?: PublicationModelRequest
  ) {
    if (!lane) throw new Error('The publication route is unavailable.');
    const root = executionRoot(binding);
    return savedPublicationAuthors({
      lane,
      root,
      signal,
      executor: (task) => options.executor(task, root),
      draft,
      privacy: getPrivacy,
      attribution,
    });
  }
  let nativeReady = false;
  async function requireNativeAccess(nativeLane: PublicationLane) {
    if (nativeReady) return;
    const root = await fs.mkdtemp(path.join(workParent, 'author-readiness-'));
    try {
      await checkPublicationNativeAccess(nativeLane, (task) => options.executor(task, root), signal);
      nativeReady = true;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProviderError && ['missing_binary', 'authentication'].includes(error.kind)) {
        const cli = nativeLane.profile.model.provider === 'openai' ? 'Codex' : 'Claude Code';
        throw new Error(
          'Install ' +
            cli +
            (nativeLane.profile.model.mode === 'api_key'
              ? ' and configure its API key in ' + context.commandName + ' setup'
              : ' and sign in with your subscription') +
            ' before drafting publication documents.'
        );
      }
      throw error;
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
  // #143: one small task on the author route before the proof is prepared, reused for an hour.
  let authorRouteReady = false;
  async function requireAuthorRoute(nativeLane: PublicationLane) {
    if (authorRouteReady) return;
    await requirePublicationAuthorRoute({
      lane: nativeLane,
      workParent,
      executor: options.executor,
      line: (message) => ui.line(message),
      commandName: context.commandName,
      signal,
    });
    authorRouteReady = true;
  }
  let toolchain: Awaited<ReturnType<typeof publicationReplayToolchain>> | undefined;
  // 0.1.10 panel: a named result is resolved over the whole index with the rule verify, novelty and `publish draft`
  // use (unlisted rows, renumbered and uncertain numbers, unique prefixes), before eligibility narrows anything.
  let named: { selector: string; attemptIds: ReadonlySet<string> } | undefined;
  if (options.selector) {
    const resolved = await readPublicationSelector(
      options.selector,
      readIndex,
      async () => index.refresh(await options.localPaths(), signal),
      context.commandName,
      retained
    );
    signal.throwIfAborted();
    if (typeof resolved === 'string') {
      await ui.line(resolved);
      return EXIT.usage;
    }
    named = { selector: options.selector, attemptIds: resolved };
  }
  const code = await runPublication({
    commandName: context.commandName,
    ...(options.stageEstimate && { stageEstimate: options.stageEstimate }),
    showPublished: Boolean(options.showPublished),
    ...(named && { named }),
    interactive: usesClack(context) && !!context.stdin?.isTTY,
    async readAttempts(_, selectedAttemptId) {
      const paths = await options.localPaths();
      const entries = selectedAttemptId
        ? [await index.upsert(selectedAttemptId, paths.get(selectedAttemptId) ?? null, signal, async () => paths)]
        : await index.readForVerification(paths, signal);
      const checks = entries.flatMap((entry) => {
        const check = entry.verified?.at(-1);
        return check?.status === 'passed' ? [check] : [];
      });
      const localChecks = await localVerificationApprovalDirectories(options.verificationRoot, checks, signal);
      // Read once per listing, and only if an attempt needs copy advice.
      let inventory: ReturnType<typeof publicationJournalInventory> | undefined;
      const unreadable = await index.unreadablePublicationReceipts(signal);
      const localAttempts = new Map(entries.map((entry) => [entry.attemptId, entry]));
      if (!selectedAttemptId && unreadable.size)
        await ui.line(
          'Some saved publication receipts could not be read. Synchronize the run index and inspect its publication receipts.'
        );
      return Promise.all(
        publicationAttempts(entries).map(async (attempt) => {
          const resultsPath = paths.get(attempt.id);
          const check = attempt.latestVerification;
          const statement = localAttempts.get(attempt.id)?.verified?.at(-1)?.statement;
          const indexedPath = localAttempts.get(attempt.id)?.resultsPath ?? null;
          const blockedPath =
            (await isWslWindowsPath(resultsPath ?? null, context.env, { within: true })) ||
            (await isWslWindowsPath(indexedPath, context.env, { within: true }));
          // The check's evidence is in the attempt's results folder, or in the private workspace of a check run without
          // one on this machine.
          const workspace =
            check?.passed && localChecks.has(check.id)
              ? await checkedEvidenceWorkspace(
                  { attemptId: attempt.id, resultsPath: resultsPath ?? null },
                  check.id,
                  options.verificationRoot
                ).catch(() => null)
              : null;
          const elsewhere =
            !!workspace && !workspace.ownFolder && !!options.solvedHere && !(await options.solvedHere(attempt.id));
          const external =
            statement?.origin.kind === 'existing' &&
            !importsPinnedVerificationModule(statement.origin, statement.relativePath, statement.source.sha256);
          const approvalFolder = check && localChecks.get(check.id);
          // An external source refuses publication on every machine, so it is named before "solved elsewhere".
          const publicationBlock = blockedPath
            ? wslWindowsDriveMessage
            : recovery.blockedAttempts.has(attempt.id)
              ? 'This attempt has an unresolved GitHub publication. Reconcile its saved recovery files before publishing again.'
              : external
                ? externalPublicationSource
                : elsewhere
                  ? solvedElsewhere
                  : undefined;
          const available =
            !blockedPath &&
            !unreadable.has(attempt.id) &&
            !!workspace &&
            // #112: a private workspace on a Windows drive mounted below the verification state is not read either.
            (workspace.ownFolder || !(await isWslWindowsPath(workspace.resultsPath, context.env, { within: true })));
          // Advice only where this machine itself reads the evidence; any read failure just drops the advice.
          const copy =
            publicationBlock === solvedElsewhere && available && workspace && approvalFolder
              ? await (inventory ??= publicationJournalInventory(options.verificationRoot, signal))
                  .then((journals) =>
                    publicationElsewhereCopy(journals, approvalFolder, workspace.resultsPath, attempt.id)
                  )
                  .catch(() => {
                    signal.throwIfAborted();
                    return null;
                  })
              : null;
          return {
            ...attempt,
            localEvidenceAvailable: Boolean(available),
            ...(publicationBlock ? { publicationBlock } : {}),
            ...(copy && { elsewhereCopy: copy }),
          };
        })
      );
    },
    async resolveRoute() {
      let selected = options.formalizer;
      const readLane = async (provider?: string) =>
        (await service.call('readPublicationLane', {}, undefined, receipt, signal, provider ? { provider } : {})).lane;
      if (selected && !options.providers.includes(selected))
        throw new Error(
          'Enable the ' + selected + ' access in ' + context.commandName + ' setup before publishing with it.'
        );
      if (!selected && options.providers.length > 1) {
        const lanes: PublicationLane[] = [];
        for (const provider of options.providers) {
          try {
            lanes.push(await readLane(provider));
          } catch (error) {
            if (!(error instanceof LaunchServiceError && error.code === 'CAPABILITY_UNAVAILABLE')) throw error;
          }
        }
        if (lanes.length > 1) {
          const models = lanes.map((l) => l.profile.model);
          const chosen = await ui.choose(
            'Choose the publication author',
            models.map(({ provider, modelId }) => ({
              value: provider,
              label: providerName(provider) + ' · ' + modelId,
            })),
            models.find((m) => m.provider === options.defaultProvider)?.provider ?? models[0]!.provider,
            signal
          );
          if (chosen !== 'openai' && chosen !== 'anthropic')
            throw new Error('Select a publication author or pass --formalizer openai or --formalizer anthropic.');
          selected = chosen;
        }
        lane =
          lanes.find((l) => l.profile.model.provider === (selected ?? options.defaultProvider)) ??
          (lanes.length === 1 ? lanes[0] : undefined) ??
          (await readLane());
      } else lane = await readLane(selected);
      const { provider, modelId, effort, mode } = lane.profile.model;
      if (provider !== 'openai' && provider !== 'anthropic')
        throw new Error('Configure usable access for your default provider’s publication route.');
      return publicationRoute(selected ?? provider, [
        { role: lane.role, tier: lane.tier, provider, model: modelId, effort, mode },
      ]);
    },
    now: new Date(),
    signal,
    workParent,
    recoveryParent,
    ui: publicationWorkflowUi(ui, options.context),
    unreadBylines: () => checked?.unreadUrls ?? [],
    async attemptSelector(id) {
      const entries = (await index.read(true).catch(() => null)) ?? [];
      const entry = entries.find(({ attemptId }) => attemptId === id);
      return entry ? publicationDraftHintSelector(entry, entries) : id;
    },
    handoff: (_, publication) => savePublicationHandoff(workParent, ui, publication),
    promptSlug: ({ initialValue, taken }) =>
      ui.inputText(
        taken
          ? 'Name taken. Choose another name · Enter creates a private repository'
          : 'Name the private GitHub repository · Enter creates it',
        initialValue,
        publicationSlugError,
        signal
      ),
    connectGitHub,
    async checkEligibility(selection) {
      const entry = (await readIndex()).find(({ attemptId }) => attemptId === selection.attemptId);
      const resultRevisionId = entry?.verified?.find(({ id }) => id === selection.verifyCheckId)?.resultRevisionId;
      try {
        const { eligibility } = await service.call(
          'readPublicationEligibility',
          { attemptId: selection.attemptId },
          undefined,
          receipt,
          signal,
          {
            ...(resultRevisionId ? { resultRevisionId } : {}),
            verifyCheckId: selection.verifyCheckId,
            noveltyCheckId: selection.noveltyCheckId,
          }
        );
        return eligibility.eligible ? null : eligibility.message;
      } catch (error) {
        // An attempt that is not this account's closed public one reads as missing, as it would for the record.
        if (error instanceof LaunchServiceError && error.code === 'NOT_FOUND')
          return 'This attempt is not one of your closed public attempts, so it cannot be published from this account.';
        throw error;
      }
    },
    async readEvidence(selection) {
      const entries = await readIndex();
      const entry = entries.find(({ attemptId }) => attemptId === selection.attemptId);
      if (!entry) throw new Error('The selected publication attempt is unavailable.');
      if (await isWslWindowsPath(entry.resultsPath, context.env, { within: true }))
        throw new Error(wslWindowsDriveMessage);
      checked = await publicationEvidence({
        ...(await attemptInputs(selection.attemptId)),
        entry,
        selection,
        attemptSelector: verificationHintSelector(entry, entries),
        commandName: context.commandName,
        signal,
        verificationRoot: options.verificationRoot,
        ...(options.paperLookup ? { paperLookup: options.paperLookup } : {}),
      });
      const runNumber = await publicationRunNumber(
        context.profile,
        service,
        receipt,
        signal,
        entry.attemptId,
        entry.eligibleResultId
      );
      return runNumber ? { ...checked.evidence, runNumber } : checked.evidence;
    },
    authorStopUnconfirmed() {
      return publicationAuthorStopUnconfirmed(workParent, signal);
    },
    recoverAuthors(draft, binding) {
      return history(
        binding,
        draft.context,
        async () => {
          if (!privacy) throw new Error('The publication evidence is unavailable.');
          return privacy;
        },
        draft
      );
    },
    async checkAuthorAccess(saved) {
      if (!lane) throw new Error('The publication route is unavailable.');
      const configured = options.usable(lane.profile.model);
      if (saved) {
        const candidates = history(saved.binding, saved.attribution, async () => {
          await attemptInputs(saved.selection.attemptId);
          return privacy!;
        });
        let blockedReview: Error | undefined;
        for await (const candidate of candidates) {
          if (!candidate.executionId) continue;
          try {
            const review = await savedScopeReviewSpend(
              scopeReviewRoot(saved.binding, candidate.executionId),
              options.executor,
              lane.profile,
              context.commandName
            );
            const authorEstimate = candidate.spendMicrousd ?? candidate.observedEstimateMicrousd ?? 0;
            const remaining = lane.defaultCapMicrousd - authorEstimate - (review?.spendMicrousd ?? 0);
            if (remaining >= 0 && review?.hasPassingReview) return;
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof Error) blockedReview = error;
          }
        }
        if (!configured && blockedReview) throw blockedReview;
      }
      if (configured) {
        await requireNativeAccess(lane);
        return;
      }
      throw new Error('Configure usable access for your default provider’s publication route.');
    },
    async checkAuthorRoute() {
      if (!lane) throw new Error('The publication route is unavailable.');
      if (options.usable(lane.profile.model)) await requireAuthorRoute(lane);
    },
    async packageScanned(inventory, suggestion) {
      if (!privacy?.packageScanned) throw new Error('The publication draft has no usage receipt.');
      return privacy.packageScanned(inventory, suggestion);
    },
    async author(draft, meter, requestSignal, binding) {
      if (!lane || !privacy) throw new Error('The publication evidence or route is unavailable.');
      return publicationAuthor(lane, (task) => options.executor(task, executionRoot(binding)), privacy)(
        draft,
        meter,
        requestSignal
      );
    },
    async reviewAdmission(input, ceiling, binding, executionId, fingerprintUnknown) {
      if (!lane || !privacy) throw new Error('The publication route is unavailable.');
      const admission = await preflightScopeReview(lane, options.executor, input, ceiling, {
        ...(executionId && { directory: scopeReviewRoot(binding, executionId) }),
        ...(fingerprintUnknown && { fingerprintUnknown }),
        allowNewReview: !privacy.reviewClearedOnly && options.usable(lane.profile.model),
        commandName: context.commandName,
      });
      if (executionId && admission.canRun && !admission.hasPassingReview && !admission.needsCertification) {
        try {
          await requireNativeAccess(lane);
        } catch {
          signal.throwIfAborted();
          return { ...admission, canRun: false };
        }
      }
      return admission;
    },
    async reviewReadme(input, ceiling, requestSignal, binding, confirmNewReview) {
      if (!lane || !privacy?.authoringExecutionId) throw new Error('The saved authoring execution is unavailable.');
      return reviewPublicationReadme(
        lane,
        (task, root) => options.executor(task, root),
        input,
        ceiling,
        requestSignal,
        {
          directory: scopeReviewRoot(binding, privacy.authoringExecutionId),
          exclusionsDigest: privacy.exclusionsDigest,
          allowNewReview: !privacy.reviewClearedOnly && options.usable(lane.profile.model),
          commandName: context.commandName,
        },
        confirmNewReview
      );
    },
    async certifyProof(root, checkSignal) {
      if (!checked) throw new Error('The checked project is unavailable.');
      const decision = await publicationProofIdentity(
        root,
        checked,
        () => publicationPinsMatch(options.toolchainRoot, checkSignal),
        checkSignal,
        verificationLeanPinFor(process.platform, process.arch)
      );
      const reused = 'Reusing the passing Lean check from ' + checked.check.checkedAt + ' (same sources and toolchain)';
      if (decision.kind === 'export') {
        skipPackageBuild = true;
        await ui.line(reused);
        return decision.fingerprint;
      }
      toolchain = await publicationReplayToolchain(options.toolchainRoot, checked.check, signal, async (plan) => {
        await ui.line('Publication replay needs Lean ' + plan.lean + ' and Mathlib ' + plan.mathlib + '.');
        await ui.line('The installation uses about ' + plan.installedGiB + ' GiB.');
        await ui.path(plan.directory, 'Toolchain path:');
        return (await ui.confirm('Install the pinned Lean and Mathlib toolchain for publication?', signal)) === true;
      });
      const retry =
        decision.kind === 'full'
          ? await linuxPublicationRetry(workParent, root, checked, toolchain, context.version, checkSignal)
          : undefined;
      if (retry) await ui.line('Rebuilding on Linux to check for a matching publication certificate.');
      else if (decision.kind === 'full') await ui.line('Running the full Lean check because ' + decision.reason + '.');
      else
        await ui.line('Rebuilding to compare the compiled tree with the passing receipt before exporting the proof.');
      const certificate = await replayStep(
        certifyPublicationProof(
          root,
          checked.sourcePaths,
          checked.frozen,
          checked.check,
          toolchain,
          checkSignal,
          undefined,
          decision.kind === 'compiled'
            ? {
                compiledSha256: decision.digest,
                checker: decision.round.checker,
                onMismatch: async () => {
                  await ui.line(
                    'The rebuilt compiled tree does not match the Linux GNU tar v1 receipt. Running the full Lean check.'
                  );
                },
              }
            : retry && {
                checker: retry.checker,
                proofExportSha256: retry.proofExportSha256,
                async matches(compiled) {
                  const match = await retry.matches(compiled);
                  if (!match) await ui.line('No matching Linux certificate. Running the full Lean check.');
                  return match;
                },
                onMismatch: () => ui.line('The proof export could not be confirmed. Running the full Lean check.'),
              },
          checked.moduleTypeRepresentation
        ),
        checkSignal
      );
      await retry?.remember(certificate);
      skipPackageBuild = certificate.skipPackageBuild;
      if (skipPackageBuild) await ui.line(reused);
      else if (certificate.reusedCompiled)
        await ui.line('The Linux build and proof export match the passing publication check.');
      compiledSha256 = certificate.compiledSha256;
      return certificate.proofExportSha256;
    },
    runner: {
      async run(root, _, checkSignal) {
        if (skipPackageBuild) return { exitCode: 0 };
        if (!toolchain || !compiledSha256) throw new Error('The independent proof certificate is unavailable.');
        await replayStep(verifyCertifiedPackage(root, compiledSha256, toolchain, checkSignal), checkSignal);
        return { exitCode: 0 };
      },
    },
    record: (attemptId, publication) => index.recordPublication(attemptId, publication, signal),
  });
  if (code !== EXIT.ok || !recovery.incomplete) return code;
  return recovery.localFailure ? EXIT.setup : EXIT.connectivity;
}
