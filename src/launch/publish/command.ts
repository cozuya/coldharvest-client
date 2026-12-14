import { publicationDraftHintSelector, verificationHintSelector } from '../verification-selector.ts';
import type { StageEstimateLine } from '../stage-estimates.ts';
import { reviewPublicationReadme, savedScopeReviewSpend, preflightScopeReview } from './scope-review.ts';
import { LaunchServiceError } from '../service.ts';
import { requirePublicationAuthorRoute } from './route-preflight.ts';
import { providerName } from '../../ui/names.ts';
import { publicationProofIdentity } from './proof-identity.ts';
import { verificationLeanPinFor } from '../verification-pins.ts';
import { publicationPinsMatch } from '../verification-toolchain.ts';
import type { StageUi } from '../../ui/stage.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { PublicationLane } from '@coldharvest/contracts/go-v2';
import { EXIT } from '../../exit-codes.ts';
import type { CliContext } from '../../context.ts';
import { publicationHandoffEmail, savePublicationHandoff } from './handoff.ts';
import type { LocalUi } from '../../ui/local.ts';
import { privateDirectory } from '../../providers/storage.ts';
import { ProviderError, type LaunchExecutor } from '../../providers/types.ts';
import type { NoveltyIndex } from '../novelty-index.ts';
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
import { localVerificationApprovalIds } from '../verification-proof.ts';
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
import { acquirePublicationRecoveryLock, recoverConfirmedPublications } from './recovery.ts';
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
    ...(ui.inputText && usesClack(context) && context.stdin?.isTTY && { inputText: ui.inputText.bind(ui) }),
  };
}

export async function runPublicationCommand(options: PublicationOptions) {
  await privateDirectory(options.root, true);
  const workParent = await fs.realpath(options.root);
  const recoveryParent = path.join(workParent, 'recovery');
  await privateDirectory(recoveryParent, true);
  const release = await acquirePublicationRecoveryLock(recoveryParent);
  if (!release) {
    await options.ui.line('Another publication is active for this account.');
    return EXIT.setup;
  }
  try {
    return await runLockedPublication(options, workParent, recoveryParent);
  } catch (error) {
    if (!(error instanceof PublicationReplayFailure)) throw error;
    await options.ui.line('Clean-copy publication verification failed. ' + error.message);
    return EXIT.internal;
  } finally {
    await release();
  }
}

async function runLockedPublication(options: PublicationOptions, workParent: string, recoveryParent: string) {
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
  let reuseKernel = false;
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
  const code = await runPublication({
    commandName: context.commandName,
    ...(options.stageEstimate && { stageEstimate: options.stageEstimate }),
    showPublished: Boolean(options.showPublished),
    async readAttempts(_, selectedAttemptId) {
      const paths = await options.localPaths();
      const entries = selectedAttemptId
        ? [await index.upsert(selectedAttemptId, paths.get(selectedAttemptId) ?? null, signal, async () => paths)]
        : await index.readForVerification(paths, signal);
      const checks = entries.flatMap((entry) => {
        const check = entry.verified?.at(-1);
        return check?.status === 'passed' ? [check] : [];
      });
      const localChecks = await localVerificationApprovalIds(options.verificationRoot, checks, signal);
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
          const publicationBlock = blockedPath
            ? wslWindowsDriveMessage
            : recovery.blockedAttempts.has(attempt.id)
              ? 'This attempt has an unresolved GitHub publication. Reconcile its saved recovery files before publishing again.'
              : workspace && !workspace.ownFolder && options.solvedHere && !(await options.solvedHere(attempt.id))
                ? solvedElsewhere
                : statement?.origin.kind === 'existing' &&
                    !importsPinnedVerificationModule(statement.origin, statement.relativePath, statement.source.sha256)
                  ? externalPublicationSource
                  : undefined;
          const available =
            !blockedPath &&
            !unreadable.has(attempt.id) &&
            !!workspace &&
            // #112: a private workspace on a Windows drive mounted below the verification state is not read either.
            (workspace.ownFolder || !(await isWslWindowsPath(workspace.resultsPath, context.env, { within: true })));
          return {
            ...attempt,
            localEvidenceAvailable: Boolean(available),
            ...(publicationBlock ? { publicationBlock } : {}),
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
          ? 'That GitHub name is taken. Choose another name (Enter confirms private creation).'
          : 'Name the private GitHub repository (Enter confirms creation)',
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
      // #92 B6: the workflow names these in its pre-run card.
      return checked.evidence;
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
        reuseKernel = true;
        await ui.line(reused);
        return decision.fingerprint;
      }
      if (decision.kind === 'full') await ui.line('Running the full Lean check because ' + decision.reason + '.');
      else
        await ui.line('Rebuilding to compare the compiled tree with the passing receipt before exporting the proof.');
      toolchain = await publicationReplayToolchain(options.toolchainRoot, checked.check, signal, async (plan) => {
        await ui.line('Publication replay needs Lean ' + plan.lean + ' and Mathlib ' + plan.mathlib + '.');
        await ui.line('The installation uses about ' + plan.installedGiB + ' GiB.');
        await ui.path(plan.directory, 'Toolchain path:');
        return (await ui.confirm('Install the pinned Lean and Mathlib toolchain for publication?', signal)) === true;
      });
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
            : undefined,
          checked.moduleTypeRepresentation
        ),
        checkSignal
      );
      reuseKernel = certificate.reusedCompiled;
      if (reuseKernel) await ui.line(reused);
      compiledSha256 = certificate.compiledSha256;
      return certificate.proofExportSha256;
    },
    runner: {
      async run(root, _, checkSignal) {
        if (reuseKernel) return { exitCode: 0 };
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
