import { placeCarried } from '../launch/carried.ts';
import { absoluteSearchPath, resolveExecutable } from '../launch/harness-setup.ts';
import { containsEncodedText } from './private-text.ts';
import { installDiagnostic, diagnosticStopRequested, type DiagnosticStop } from './diagnostic.ts';
import { reserveScratchSpace, ScratchAdmissionError } from './scratch-space.ts';
import { executionControl, localStopReason } from './native-control.ts';
import { prepareRuntimeCapabilities } from './runtime-capabilities.ts';
import { selectCompactFiles } from './compact.ts';
import { recoverReceipt } from './receipt.ts';
import { publishImmutable } from '../persistence/atomic-file.ts';
import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs/promises';
import {
  canonicalTransportJson,
  compactSolveDeadlineMs,
  computationLimitBounds,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import {
  isCodexVersion,
  codexArgs,
  codexSubmitControls,
  codexVersionOf,
  dispatchCodex,
  prepareCodex,
  requireCodexTurnInput,
} from './codex.ts';
import { codexUsesBuiltInWeb, hasCodexRuntimeControls } from './codex-runtime.ts';
import {
  codexSolvePermissionProfile,
  codexProofControls,
  orderCodexFilesystem,
  proofFilesystem,
  hasCodexComputationControls,
  prepareSandboxRuntimeRoot,
  sandboxTemporary,
  checkMacDirectory,
  type SandboxLocations,
} from './codex-sandbox.ts';
import { claudeProofFilesystem, claudeRuntime, retireRuntime } from './claude-sandbox.ts';
import {
  fileBudgetCleanupMs,
  retainScratch,
  traversalEntries,
  observeScratch,
  sandboxHostPaths,
  type ComputationRecord,
  type ComputationRecorder,
  type ComputationRoots,
  type RetainedFile,
} from './computation.ts';
import {
  isClaudeVersion,
  claudeControls,
  claudeLaunchFlags,
  claudeVersionOf,
  dispatchClaude,
  prepareClaude,
} from './claude.ts';
import {
  ProfileBudget,
  profileComputation,
  requireNativeProfile,
  requireNativePlan,
  submissionOutcome,
} from './profile-budget.ts';
import { NativeProcess, nativeEnvironment, nativeKeyEnvironment, probe, type MacSolveBinding } from './process.ts';
import { removeVerificationScratch, samePrivateDirectory } from '../launch/verification-macos.ts';
import { BudgetStatus } from './budget-status.ts';
import {
  ensureUsageLedger,
  ledgerObservation,
  replayCapture,
  unavailableLedgerObservation,
  type CaptureReplay,
} from './usage-ledger.ts';
import { publishRoundTrips } from './round-trips.ts';
import type { PaidCredits } from './paid-credits.ts';
import {
  checkPrepared,
  digest,
  executionScratchDirectory,
  prepareDirectory,
  saveOutcome,
  savePrepared,
  validateRequest,
  writeExclusive,
  privateDirectory,
  privateInputTexts,
} from './storage.ts';
import {
  LaunchOutputError,
  ProviderError,
  SandboxUnavailableError,
  capabilityError,
  launchOf,
  outputSchema,
  parseAnyResearch,
  parseLaunchResearch,
  providerLimits,
  requiresRetrieval,
  stopOnSafetyRefusal,
  withHarness,
  type AnyRequest,
  type AnyResearch,
  type ExecutionOutcome,
  type ExecutionRequest,
  type LaunchExecutionOutcome,
  type ScratchFile,
  type CapacityStop,
  type LaunchExecutor,
  type LaunchPrepared,
  type LaunchRequest,
  type PreparedExecution,
  type ProviderEvent,
  type ProviderExecutor,
  type FailureKind,
  type ResearchFor,
  type LaunchRefusal,
} from './types.ts';
import type { ValidationIssue } from '../launch/output.ts';
import { refusedOutputFile } from '../launch/repair.ts';
import { readSubmissions, submitServerName, submitServerRecord, type Submissions } from '../launch/submit.ts';
import { commandAllowanceProfile, compactProfile } from './profile-format.ts';
import {
  writeStagedResultFile,
  writeVerificationSource,
  type StagedResultFile,
} from '../launch/verification-inputs.ts';
import {
  proofScratchUnavailable,
  seedVerificationScratch,
  VerificationProofSetupError,
} from '../launch/verification-scratch.ts';
import type { VerificationToolchain } from '../launch/verification-toolchain.ts';
import { isVerificationSourcePath, type VerificationSource } from '../launch/verification-snapshot.ts';

export interface SubscriptionOptions {
  key?: (provider: 'openai' | 'anthropic') => string | null;
  // Source-only dependency seams. There is no installed CLI flag or config selecting an adapter,
  // endpoint or fixture. The default executables are the participant's official PATH binaries.
  root: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  binaries?: { codex: string; claude: string };
  timeoutMs?: number;
  reserveSpace?: typeof reserveScratchSpace;
  solveUploadDirectory?: () => Promise<string>;
  verificationSources?: readonly VerificationSource[];
  verificationToolchain?: VerificationToolchain;
  /** #179 W8i: copies of the result's files, staged below `.result/` in a formalizer's workspace. */
  stagedResultFiles?: readonly StagedResultFile[];
  /** 0.1.34: the command's answer about paid Codex credits; every installed command gives one. */
  paidCredits?: PaidCredits;
}
/**
 * Client #41: a display queue for live progress. The newest update waits for the one being shown; older waiting ones
 * are replaced, never queued. Delivery failures are swallowed. After `end()` a waiting update is dropped and no new one
 * is shown, so one session's late update never lands on a later session's lane.
 */
export function latestWins<T>(deliver: (event: T) => Promise<unknown>): { show(event: T): void; end(): void } {
  let showing = false;
  let ended = false;
  let next: T | null = null;
  const show = (event: T): void => {
    if (ended) return;
    if (showing) {
      next = event;
      return;
    }
    showing = true;
    void deliver(event)
      .catch(() => undefined)
      .finally(() => {
        showing = false;
        const waiting = next;
        next = null;
        if (waiting !== null) show(waiting);
      });
  };
  return {
    show,
    end: () => {
      ended = true;
      next = null;
    },
  };
}

export function nativeInput(
  request: AnyRequest,
  controls: Readonly<Record<string, unknown>>,
  adapterVersion: string,
  outcomeBranches = true,
  proofTools = false
): string {
  const plan = request.task.model;
  const openai = plan.provider === 'openai';
  const launch = launchOf(request);
  if (proofTools && launch?.outputRole !== 'formalize') throw new ProviderError('storage');
  // Only a computation solve binds a sandbox and local tool identity; every older input is unchanged.
  const computation = openai
    ? hasCodexComputationControls(controls, plan.modelId)
    : !!(request.task.profile && profileComputation(request.task.profile));
  const ordered = openai && computation ? orderCodexFilesystem(controls) : controls;
  const boundControls = proofTools && openai ? codexProofControls(ordered) : ordered;
  return canonicalTransportJson({
    adapter: openai ? 'codex-app-server' : 'claude-print',
    adapterVersion,
    system: request.system,
    user: request.user,
    model: plan.modelId,
    effort: plan.effort,
    // A go-v2 task carries the grammar its instructions were issued with; nothing is derived locally.
    outputSchema: launch
      ? launch.grammar
      : outputSchema(request.task.kind, (request as ExecutionRequest).task.profile, outcomeBranches),
    ...(launch
      ? {
          launch: {
            outputRole: launch.outputRole,
            repairs: launch.repairs,
            requests: launch.requests,
            // Named only when offered, so a request that does not offer the tool is the bytes it always was.
            ...(launch.submit ? { submit: true } : {}),
            // Client-go S (go-v2.25): with submitOnly, outputSchema above is the submit tool's grammar only; the
            // session's final answer was sent no schema. The allowance bounds the retrievals the session may make.
            ...(launch.submitOnly ? { submitOnly: true } : {}),
            ...(launch.retrievalAllowance !== undefined ? { retrievalAllowance: launch.retrievalAllowance } : {}),
            ...(launch.repair ? { repair: launch.repair } : {}),
          },
        }
      : {}),
    capabilities: plan.capabilities,
    localTools: computation ? ['native-shell'] : [],
    ...(computation
      ? {
          sandbox: openai
            ? {
                harness: 'codex',
                engine: 'codex-permission-profile',
                permissionProfile: codexSolvePermissionProfile,
                ...(proofTools ? { readOnly: proofFilesystem } : {}),
                readConfinement: 'deny_list',
                network: 'denied',
                workingDirectory: '<scratch>',
              }
            : {
                harness: 'claude_code',
                engine: 'claude-code-sandbox',
                ...(proofTools ? { readOnly: proofFilesystem } : {}),
                readConfinement: 'home_denied',
                network: 'denied',
                workingDirectory: '<scratch>',
                temporaryDirectory: '<runtime>',
              },
        }
      : {}),
    retrieval: plan.capabilities.includes('retrieval') ? 'native-hosted' : 'disabled',
    controls: openai ? boundControls : {},
    // Capture current fixed controls as well as model/schema parameters. Execution IDs
    // and local file locations are separate identities, not reusable task input.
    nativeControls: openai
      ? codexArgs(
          // R6: the `submit` server is recorded without any local path, as the Claude Code record names it.
          launch?.submit
            ? {
                ...boundControls,
                ...codexSubmitControls(submitServerRecord, launch.context.declaredStatus, launch.statementCheck),
              }
            : boundControls,
          plan.capabilities.includes('retrieval')
        )
      : claudeControls(request, proofTools ? claudeProofFilesystem : undefined),
    nativePolicy: 'Managed vendor policy and undisclosed provider-internal context remain outside client observation.',
    ...(request.task.profile
      ? {
          profile: request.task.profile,
          ...(openai
            ? {
                retrievalObservation:
                  // #42: a model with a reserved web.run keeps the built-in search, observed by its items.
                  hasCodexRuntimeControls(controls, plan.modelId) || computation
                    ? codexUsesBuiltInWeb(plan.modelId)
                      ? 'codex-builtin-web-item-v0.172.0'
                      : 'codex-direct-web-v0.164.0'
                    : 'codex-raw-response-item-v0.164.0',
                experimentalApi: true,
                experimentalRawEvents: true,
              }
            : {}),
        }
      : {}),
  });
}
/** Native spend controls apply to a provider's whole harness, including calls it makes between client events. */
export function subscriptionCheckSpendUpperBound(_provider: string): number | null {
  // Codex reports usage after work; Claude's dollar threshold can be crossed by an in-flight request.
  return null;
}
export class SubscriptionExecutor implements ProviderExecutor, LaunchExecutor {
  private readonly root: string;
  private readonly key: SubscriptionOptions['key'];
  private readonly env: Readonly<NodeJS.ProcessEnv>;
  private readonly binaries: { codex: string; claude: string };
  private readonly timeoutMs: number;
  private readonly verificationSources: readonly VerificationSource[] | undefined;
  private readonly verificationToolchain: VerificationToolchain | undefined;
  private readonly stagedResultFiles: readonly StagedResultFile[];
  private readonly active = new Map<string, NativeProcess>();
  private readonly cancellations = new Map<string, AbortController>();
  private readonly reserveSpace: typeof reserveScratchSpace;
  private readonly solveUploadDirectory: (() => Promise<string>) | undefined;
  private readonly paidCredits: PaidCredits | undefined;
  checkSpendUpperBound = subscriptionCheckSpendUpperBound;
  constructor(options: SubscriptionOptions) {
    this.reserveSpace = options.reserveSpace ?? reserveScratchSpace;
    this.solveUploadDirectory = options.solveUploadDirectory;
    this.paidCredits = options.paidCredits;
    this.root = path.resolve(options.root);
    this.key = options.key;
    this.verificationSources = options.verificationSources;
    this.verificationToolchain = options.verificationToolchain;
    this.stagedResultFiles = options.stagedResultFiles ?? [];
    this.env = options.env ?? process.env;
    this.binaries = options.binaries ?? { codex: 'codex', claude: 'claude' };
    this.timeoutMs = options.timeoutMs ?? compactSolveDeadlineMs;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > compactSolveDeadlineMs)
      throw new ProviderError('unsupported_capability');
  }
  /**
   * c#153: the harness executable every probe, preparation, profile check and dispatch runs. A configured path is used
   * as given. The default `codex`/`claude` is resolved as setup resolves it (absolute PATH entries, none a package's
   * `node_modules/.bin`), so under `npx` or a package script the program setup checked and signed in to is the one
   * that runs, never a project-local copy. Not found there: `missing_binary`, before anything is spawned.
   */
  private harness(provider: 'openai' | 'anthropic'): string {
    const given = provider === 'openai' ? this.binaries.codex : this.binaries.claude;
    if (given.includes('/') || given.includes(path.sep)) return given;
    const found = resolveExecutable(given, this.env);
    if (!found) throw new ProviderError('missing_binary');
    return found;
  }
  /**
   * c#153: the environment a harness runs in searches the same PATH, so the program it starts in turn (an npm
   * launcher's `node`, a tool) is never a project-local copy either, and an API key never reaches one.
   */
  private get harnessEnv(): NodeJS.ProcessEnv {
    return { ...this.env, PATH: absoluteSearchPath(this.env) };
  }
  async checkProfiles(profiles: readonly ExecutionProfile[], signal: AbortSignal): Promise<void> {
    for (const profile of profiles) requireNativeProfile(profile);
    await privateDirectory(this.root, true);
    const directory = await fs.mkdtemp(path.join(this.root, '.profile-check-'));
    const macBinding = { unconfirmed: false };
    try {
      for (const profile of profiles) {
        signal.throwIfAborted();
        const env = await this.environment(profile.model, directory);
        if (profile.model.provider === 'openai')
          await prepareCodex(
            this.harness('openai'),
            directory,
            env,
            signal,
            profile.model,
            true,
            !!profileComputation(profile),
            BudgetStatus.applies(profile),
            undefined,
            macBinding
          );
        else
          await prepareClaude(
            this.harness('anthropic'),
            directory,
            env,
            signal,
            profile.model,
            profile,
            undefined,
            undefined,
            macBinding
          );
      }
    } finally {
      if (!macBinding.unconfirmed) await fs.rm(directory, { recursive: true, force: true });
    }
  }
  /** #192: one answer per provider for this executor's lifetime; a thrown readiness failure is not remembered. */
  private readonly sandboxes = new Map<string, Promise<{ available: true } | { available: false; detail: string }>>();
  solveSandbox(
    request: LaunchRequest,
    signal: AbortSignal
  ): Promise<{ available: true } | { available: false; detail: string }> {
    const key = request.task.model.provider;
    const known = this.sandboxes.get(key);
    if (known) return known;
    const checked = this.checkSolveSandbox(request, signal);
    this.sandboxes.set(key, checked);
    checked.catch(() => this.sandboxes.delete(key));
    return checked;
  }
  // The solve's own readiness, exactly as its preparation runs it (harness, account, configuration and the sandbox
  // under the real permission profile), in a disposable directory. Only a sandbox that cannot start is an answer.
  private async checkSolveSandbox(
    request: LaunchRequest,
    signal: AbortSignal
  ): Promise<{ available: true } | { available: false; detail: string }> {
    // Any other failure is reported as preparation reports it: a ProviderError, never a raw one.
    const fail = (error: unknown) =>
      error instanceof ProviderError ? error : new ProviderError(signal.aborted ? 'cancelled' : 'storage');
    if (signal.aborted) throw new ProviderError('cancelled');
    const directory = await privateDirectory(this.root, true)
      .then(() => fs.mkdtemp(path.join(this.root, '.sandbox-check-')))
      .catch((error) => {
        throw fail(error);
      });
    const macBinding = { unconfirmed: false };
    try {
      await this.prepareHarness(request, directory, signal, undefined, macBinding);
      return { available: true };
    } catch (error) {
      if (error instanceof SandboxUnavailableError) return { available: false, detail: error.detail ?? 'sandbox' };
      throw fail(error);
    } finally {
      if (!macBinding.unconfirmed) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
  prepare(value: ExecutionRequest, signal: AbortSignal): Promise<PreparedExecution> {
    return this.prepareAny(value, signal);
  }
  async reserveSolveUpload(directory: string, bytes: number, staging?: { directory: string; bytes: number }) {
    return this.reserveSpace(path.join(await prepareSandboxRuntimeRoot(), 'scratch-reservations'), {}, 0, {
      directory,
      capture: bytes,
      runtimeCopy: 0,
      ...(staging ? { staging } : {}),
    });
  }
  prepareLaunch(value: LaunchRequest, signal: AbortSignal): Promise<LaunchPrepared> {
    return this.prepareAny(value, signal);
  }
  async adoptLaunch(previous: LaunchPrepared, executionId: string): Promise<LaunchPrepared> {
    try {
      await checkPrepared(this.root, previous);
      const request = validateRequest({ ...previous.request, executionId });
      const claim = await prepareDirectory(this.root, request);
      try {
        const prepared: LaunchPrepared = { ...previous, request, directory: claim.directory };
        await savePrepared(prepared);
        return prepared;
      } finally {
        await claim.release();
      }
    } catch (error) {
      throw error instanceof ProviderError ? error : new ProviderError('storage');
    }
  }
  private environment(
    model: AnyRequest['task']['model'],
    directory: string,
    phase: 'preparation' | 'dispatch' = 'preparation'
  ) {
    return nativeKeyEnvironment(
      this.harnessEnv,
      model,
      model.mode === 'api_key' ? (this.key?.(model.provider) ?? null) : null,
      directory,
      phase
    );
  }
  private async prepareHarness(
    request: AnyRequest,
    directory: string,
    signal: AbortSignal,
    toolchain?: VerificationToolchain,
    macBinding?: MacSolveBinding
  ) {
    const plan = request.task.model;
    const env = await this.environment(plan, directory);
    const openai = plan.provider === 'openai';
    const computation = !!(request.task.profile && profileComputation(request.task.profile));
    const codex = openai
      ? await prepareCodex(
          this.harness('openai'),
          directory,
          env,
          signal,
          plan,
          !!request.task.profile,
          computation,
          BudgetStatus.applies(request.task.profile),
          toolchain,
          macBinding
        )
      : null;
    const controls = codex?.controls ?? {};
    // R6: the participant's own Codex configuration already defines a server of the submit server's name.
    // The two would be merged at launch, so the execution is refused here, before its input is registered
    // or anything is dispatched.
    if (
      codex &&
      launchOf(request)?.submit &&
      Object.keys(controls).some((key) => key.startsWith(`mcp_servers.${submitServerName}.`))
    )
      throw capabilityError('Codex', 'a free MCP server name for the submit tool', codex.version);
    const claudeVersion = !openai
      ? await prepareClaude(
          this.harness('anthropic'),
          directory,
          env,
          signal,
          plan,
          request.task.profile,
          launchOf(request) ? claudeLaunchFlags(request) : undefined,
          toolchain,
          macBinding
        )
      : null;
    return { controls, adapterVersion: codex?.version ?? claudeVersion! };
  }
  private async withProofProbe<T>(check: (directory: string, macBinding: MacSolveBinding) => Promise<T>): Promise<T> {
    const storageFailure = (error: unknown): never => {
      throw new VerificationProofSetupError('the private proof check directory is unavailable', String(error));
    };
    await privateDirectory(this.root, true).catch(storageFailure);
    const staged = await fs.mkdtemp(path.join(this.root, '.proof-preflight-')).catch(storageFailure);
    const directory = process.platform === 'darwin' ? await fs.realpath(staged).catch(storageFailure) : staged;
    const identity = process.platform === 'darwin' ? await fs.lstat(directory).catch(storageFailure) : null;
    const macBinding: MacSolveBinding = { unconfirmed: false };
    let checked = false;
    try {
      const result = await check(directory, macBinding);
      checked = true;
      return result;
    } catch (error) {
      if (
        (error instanceof ProviderError && error.kind === 'storage') ||
        (error instanceof Error && 'syscall' in error && 'code' in error)
      )
        throw new VerificationProofSetupError('the native proof check could not use local storage', String(error));
      throw error;
    } finally {
      if (identity) {
        if (!macBinding.unconfirmed && (await samePrivateDirectory(directory, identity)))
          await removeVerificationScratch(directory);
      } else {
        await fs.rm(directory, { recursive: true, force: true }).catch((error) => {
          if (checked) storageFailure(error);
        });
      }
    }
  }
  async recheckPreparedProof(prepared: LaunchPrepared, signal: AbortSignal): Promise<'replace' | void> {
    if (!JSON.parse(prepared.input).sandbox?.readOnly) return 'replace';
    if (!this.verificationToolchain) throw new VerificationProofSetupError('acknowledged pinned tools are unavailable');
    try {
      const current = await this.withProofProbe((directory, macBinding) =>
        this.prepareHarness(prepared.request, directory, signal, this.verificationToolchain, macBinding)
      );
      if (canonicalTransportJson(current.controls) !== canonicalTransportJson(prepared.controls)) return 'replace';
    } catch (error) {
      if (error instanceof VerificationProofSetupError) throw error;
      const cause = error instanceof ProviderError ? (error.detail ?? error.kind) : 'local storage';
      throw new VerificationProofSetupError(
        'the saved native preparation could not be confirmed (' + cause + ')',
        String(error)
      );
    }
  }
  private async prepareAny<R extends AnyRequest>(value: R, signal: AbortSignal): Promise<PreparedExecution<R>> {
    if (signal.aborted) throw new ProviderError('cancelled');
    let request = validateRequest(value);
    const key = request.task.model.mode === 'api_key' ? this.key?.(request.task.model.provider) : null;
    if (key && containsEncodedText(JSON.stringify(request), [key])) throw new ProviderError('authentication');
    if (request.task.model.mode === 'api_key' && launchOf(request)?.request)
      throw new ProviderError('unsupported_capability', 'archived direct API execution profile');
    if (request.task.profile) requireNativeProfile(request.task.profile, !!launchOf(request));
    const plan = request.task.model;
    requireNativePlan(plan);
    if (requiresRetrieval(request) && !plan.capabilities.includes('retrieval'))
      throw new ProviderError('unsupported_capability');
    let release: (() => Promise<void>) | undefined;
    try {
      const claimDirectory = async () => {
        const claim = await prepareDirectory(this.root, request);
        release = claim.release;
        return claim.directory;
      };
      if (this.verificationToolchain) {
        if (launchOf(request)?.outputRole !== 'formalize') throw new ProviderError('storage');
        const tools = this.verificationToolchain;
        try {
          await fs.access(path.join(tools.bin, 'lean'), fs.constants.X_OK);
          await fs.access(tools.packages, fs.constants.R_OK | fs.constants.X_OK);
        } catch (error) {
          throw new VerificationProofSetupError('pinned Lean or Mathlib is unavailable', String(error));
        }
      }
      let directory = this.verificationToolchain ? undefined : await claimDirectory();
      const prepare = (location: string, macBinding?: MacSolveBinding) =>
        this.prepareHarness(request, location, signal, this.verificationToolchain, macBinding);
      const { controls, adapterVersion } = directory ? await prepare(directory) : await this.withProofProbe(prepare);
      signal.throwIfAborted();
      directory ??= await claimDirectory();
      // c#153: the solve's tools are found on the harness's own search path, so none is advertised that it cannot use.
      const runtime = await prepareRuntimeCapabilities(request, directory, this.harnessEnv, signal);
      request = runtime.request;
      // A Codex repair that cannot fit is refused before it is saved or registered, so the task skips it and
      // delivers the refusal it would have corrected. A first session too long for its turn is still prepared
      // and registered: its dispatch refuses the turn before any harness process and settles the task.
      if (plan.provider === 'openai' && launchOf(request)?.repair) requireCodexTurnInput(request.user, adapterVersion);
      const input = nativeInput(request, controls, adapterVersion, true, !!this.verificationToolchain);
      const prepared: PreparedExecution<R> = {
        request,
        directory,
        input,
        inputSha256: digest(input),
        ...(runtime.runtimeCapabilities ? { runtimeCapabilities: runtime.runtimeCapabilities } : {}),
        adapterVersion,
        controls,
      };
      await savePrepared(prepared);
      return prepared;
    } catch (error) {
      if (error instanceof VerificationProofSetupError) throw error;
      throw error instanceof ProviderError ? error : new ProviderError(signal.aborted ? 'cancelled' : 'storage');
    } finally {
      await release?.();
    }
  }
  // Each computation solve gets a fresh private scratch directory beside, never inside, the evidence
  // directories. The exclusive dispatch marker precedes it, so an existing one is never reused. It is
  // retained after the run: produced files are research evidence (capture and upload: #15 C05).
  // Codex keeps TMPDIR inside scratch; Claude Code needs a short runtime directory (removed after).
  private async scratch(
    prepared: PreparedExecution<AnyRequest>,
    openai: boolean,
    toolchain: VerificationToolchain | undefined
  ): Promise<SandboxLocations> {
    const scratch = executionScratchDirectory(this.root, prepared.request.executionId);
    const scratchRoot = path.dirname(scratch);
    const locations: SandboxLocations = {
      executions: this.root,
      scratchRoot,
      scratch,
      runtimeRoot: await prepareSandboxRuntimeRoot(),
      ...(openai && this.verificationSources ? { temporaryName: '.ch-tmp' } : {}),
      ...(toolchain ? { verificationToolchain: toolchain } : {}),
    };
    try {
      await privateDirectory(scratchRoot, true);
      await fs.mkdir(locations.scratch, { mode: 0o700 });
      await privateDirectory(locations.scratch);
      await checkMacDirectory(locations.scratch);
      await checkMacDirectory(locations.runtimeRoot);
      if (this.verificationSources || toolchain) {
        if (launchOf(prepared.request)?.outputRole !== 'formalize') throw new ProviderError('storage');
        for (const source of this.verificationSources ?? [])
          await writeVerificationSource(locations.scratch, source.relativePath, source.bytes);
        // #179 W8i: the result's own files, claimed under the shared admission as carried files are.
        const staged = this.stagedResultFiles.reduce((sum, { bytes }) => sum + bytes.byteLength, 0);
        // A refusal is a proof setup failure, which pauses the check, not a capacity stop of the session.
        const grant = staged
          ? await this.reserveSolveUpload(locations.scratch, staged).catch((error: unknown) => {
              throw error instanceof ScratchAdmissionError ? new ProviderError('storage') : error;
            })
          : undefined;
        try {
          for (const file of this.stagedResultFiles) await writeStagedResultFile(locations.scratch, file);
        } finally {
          await grant?.release();
        }
      }
      if (openai) await fs.mkdir(sandboxTemporary(locations), { mode: 0o700 });
      if (toolchain) await seedVerificationScratch(locations.scratch, toolchain);
      // U2 (go-v2.35): the files a stopped session kept, which its replacement continues from.
      // Their bytes are claimed under the shared admission, as a solve's own upload copies are.
      await placeCarried(prepared.directory, locations.scratch, (bytes) =>
        this.reserveSolveUpload(locations.scratch, bytes)
      );
    } catch (error) {
      // An admission refusal keeps its observed capacity and bound, so the receipt says why the session did not start.
      if (error instanceof ScratchAdmissionError) throw error;
      throw new ProviderError('storage');
    }
    return openai ? locations : { ...locations, runtime: await claudeRuntime(prepared.request.executionId) };
  }
  // Observed limits that only time or disk use can reveal: a command's wall time and the scratch size.
  private monitor(
    recorder: ComputationRecorder,
    scratch: ComputationRoots,
    executionId: string,
    submitted: () => boolean,
    // Issue 28 B05: refresh the advisory status after each live inventory; the hard stop is unchanged.
    report?: (inventory: { files: number; complete: boolean }) => Promise<unknown>,
    // go-v2 subscription routes (#57 R2): only the hard computation limits stop the process.
    observes = false,
    checkCapacity?: (observed: Awaited<ReturnType<typeof observeScratch>>) => Promise<boolean>
  ) {
    let measuring: Promise<unknown> | null = null;
    let ticks = 0,
      unobserved = 0;
    const stop = (reason: FailureKind = 'computation_budget') => this.active.get(executionId)?.stop(reason);
    const timer = setInterval(() => {
      // Readiness helpers are local probes, not provider computation. Do not poison proof that a
      // rejected attempt was uncalled with bytes observed before the provider request was written.
      if (!submitted()) return;
      if (observes ? (recorder.check(), recorder.hardBudget) : recorder.check()) return stop();
      if (measuring || ticks++ % 5) return;
      measuring = observeScratch(scratch, recorder.limits, undefined, observes)
        .then(async (observed) => {
          recorder.observe(observed);
          if (await checkCapacity?.(observed)) return stop('computation_budget');
          if (observes ? recorder.hardBudget : recorder.budget) return stop();
          // Fail closed when disk use cannot be observed: past the traversal bound immediately, and
          // after three consecutive incomplete inventories (unreadable entries or a stalled walk).
          // The final capture of such a tree is an evidence gap too; this only stops it growing.
          unobserved = observed.complete ? 0 : unobserved + 1;
          // Observed counts never stop a go-v2 solve; an unobservable tree is still a hard storage stop,
          // because the scratch size limit can then no longer be enforced.
          if (observed.bounded || unobserved >= 3) return stop('storage');
          // Advisory delivery never fails the run; an unwritten status is simply not recorded.
          return report?.({ files: observed.files, complete: observed.complete }).catch(() => null);
        })
        .catch(() => stop('storage'))
        .finally(() => {
          measuring = null;
        });
    }, 1000);
    timer.unref();
    return {
      stop: async () => {
        clearInterval(timer);
        await measuring;
      },
    };
  }
  cancel(executionId: string): void {
    this.cancellations.get(executionId)?.abort();
    this.active.get(executionId)?.stop('cancelled');
  }
  async recoverKnown(prepared: PreparedExecution): Promise<ExecutionOutcome | null> {
    return recoverReceipt(this.root, prepared);
  }
  async recoverLaunch(prepared: LaunchPrepared): Promise<LaunchExecutionOutcome | null> {
    return recoverReceipt(this.root, prepared);
  }
  /**
   * The version of the installed harness for a provider, or null when it cannot be read. Only `--version`
   * is run: no login is looked at and nothing is sent to a provider.
   */
  async harnessVersion(provider: 'openai' | 'anthropic', signal: AbortSignal): Promise<string | null> {
    try {
      await privateDirectory(this.root, true);
      const output = await probe({
        binary: this.harness(provider),
        args: ['--version'],
        cwd: this.root,
        env: nativeEnvironment(this.harnessEnv, this.root),
        signal,
      });
      return provider === 'openai' ? codexVersionOf(output) : claudeVersionOf(output);
    } catch {
      return null;
    }
  }
  /**
   * #134: whether the provider's harness is on PATH, and its version when `--version` can be read. Like
   * `harnessVersion`, nothing but `--version` runs.
   */
  async harnessStatus(
    provider: 'openai' | 'anthropic',
    signal: AbortSignal
  ): Promise<{ installed: false } | { installed: true; version: string | null }> {
    // A probe directory that cannot be made, or is not private to this account (shared, linked, another owner's), is a
    // storage failure, reported as such: it says nothing about the harness. Only an executable that ran (or was not
    // found) is classified.
    await privateDirectory(this.root, true);
    try {
      const output = await probe({
        binary: this.harness(provider),
        args: ['--version'],
        cwd: this.root,
        // #134: the absolute search path the guided install and sign-in also resolve on, so all name one program.
        env: nativeEnvironment(this.harnessEnv, this.root),
        signal,
      });
      return { installed: true, version: provider === 'openai' ? codexVersionOf(output) : claudeVersionOf(output) };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProviderError && error.kind === 'missing_binary') return { installed: false };
      return { installed: true, version: null };
    }
  }
  dispatch(
    prepared: PreparedExecution,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>
  ): Promise<ExecutionOutcome> {
    return this.dispatchAny(prepared, signal, events);
  }
  dispatchLaunch(
    prepared: LaunchPrepared,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>
  ): Promise<LaunchExecutionOutcome> {
    return this.dispatchAny(prepared, signal, events);
  }
  private async dispatchAny<R extends AnyRequest>(
    prepared: PreparedExecution<R>,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>
  ): Promise<ExecutionOutcome<ResearchFor<R>>> {
    if (prepared.request.task.model.mode === 'api_key' && launchOf(prepared.request)?.request)
      throw new ProviderError('unsupported_capability', 'archived direct API execution profile');
    prepared = structuredClone(prepared);
    const id = prepared.request.executionId;
    if (this.cancellations.has(id)) throw new ProviderError('unknown');
    const cancellation = new AbortController();
    this.cancellations.set(id, cancellation);
    try {
      return await this.execute(prepared, AbortSignal.any([signal, cancellation.signal]), events);
    } finally {
      this.cancellations.delete(id);
    }
  }
  private async execute<R extends AnyRequest>(
    prepared: PreparedExecution<R>,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>
  ): Promise<ExecutionOutcome<ResearchFor<R>>> {
    type Outcome = ExecutionOutcome<ResearchFor<R>>;
    try {
      await checkPrepared(this.root, prepared);
    } catch {
      throw new ProviderError('storage');
    }
    const known = await recoverReceipt(this.root, prepared);
    if (known) return known;
    const startedAt = Date.now();
    const launch = launchOf(prepared.request);
    const budget = prepared.request.task.profile
      ? new ProfileBudget(
          prepared.request.task.profile,
          startedAt,
          [
            ...privateInputTexts(prepared.request),
            ...(prepared.request.task.model.mode === 'api_key'
              ? [this.key?.(prepared.request.task.model.provider) ?? ''].filter(Boolean)
              : []),
          ],
          launch
        )
      : undefined;
    // R6: what the `submit` tool's server recorded for this execution, read once the process has ended.
    let submissions: Submissions = { calls: 0, accepted: 0, rejected: 0 };
    let submitted = false;
    // R1c: stated once the session has ended (see `launchOutcomeSchema.evidenced`).
    let evidenced: boolean | null = null;
    let diagnosticStopFile: string | undefined;
    let diagnosticStop: DiagnosticStop | undefined;
    let largestScratchFile: ScratchFile | undefined;
    let space: Awaited<ReturnType<typeof reserveScratchSpace>> | undefined;
    let capacityStop: CapacityStop | undefined;
    // What a go-v2 receipt states beyond the profile observation, wherever the execution ended.
    const launched = (
      run?: {
        launch?: {
          requests: number | null;
          structuredCalls: number;
          terminalStatus: string | null;
          frames: number;
          unknownFrames?: number;
          transportRetries?: number;
          outputCapped?: true;
          refusals?: LaunchRefusal[];
          refusalRequestIds?: string[];
          refusedBeforeOutput?: boolean;
          usageResetsAt?: string;
        };
      },
      issues: readonly ValidationIssue[] = []
    ) =>
      launch
        ? {
            launch: {
              requests: run?.launch?.requests ?? null,
              harnessRetries: Math.min(launch.repairs, Math.max(0, (run?.launch?.structuredCalls ?? 0) - 1)),
              issues: [...issues],
              terminalStatus: run?.launch?.terminalStatus ?? null,
              outputCaptured: (run?.launch?.frames ?? 0) > 0,
              ...(evidenced === null ? {} : { evidenced }),
              ...(largestScratchFile ? { largestScratchFile } : {}),
              ...(capacityStop ? { capacityStop } : {}),
              ...(diagnosticStop ? { diagnosticStop } : {}),
              ...(budget?.preAttempt === undefined ? {} : { preAttempt: budget.preAttempt }),
              // #147: stated only when the session was told something, or was stopped on empty commands.
              ...(budget?.notices?.records.length
                ? { notices: budget.notices.records.map((notice) => ({ ...notice })) }
                : {}),
              ...(budget?.stoppedOnEmptyCommands ? { emptyCommandStop: true as const } : {}),
              // #57 R3a/R3c: stated only when something was counted.
              ...(run?.launch?.unknownFrames ? { unknownFrames: run.launch.unknownFrames } : {}),
              ...(run?.launch?.transportRetries ? { transportRetries: run.launch.transportRetries } : {}),
              // HB33: stated only when that cap ended the session, and not when an accepted answer can no longer be read back.
              ...(run?.launch?.outputCapped && !submissions?.lost ? { outputCapped: true as const } : {}),
              // #67 H01: stated only when the provider's safeguards stopped a response.
              ...(run?.launch?.refusals?.length ? { refusals: run.launch.refusals.map((r) => ({ ...r })) } : {}),
              // #193: private, in the local receipt only.
              ...(run?.launch?.refusalRequestIds?.length
                ? { refusalRequestIds: [...run.launch.refusalRequestIds] }
                : {}),
              ...(run?.launch?.refusedBeforeOutput === undefined
                ? {}
                : { refusedBeforeOutput: run.launch.refusedBeforeOutput }),
              // U1c: private account telemetry, in the local receipt only.
              ...(run?.launch?.usageResetsAt ? { usageResetsAt: run.launch.usageResetsAt } : {}),
              // Only an execution that offered the tool states these; any other receipt keeps its shape.
              ...(launch.submit
                ? {
                    submissions: {
                      calls: submissions.calls,
                      accepted: submissions.accepted,
                      rejected: submissions.rejected,
                    },
                    submitted,
                  }
                : {}),
              endedAt: new Date(Date.now()).toISOString(),
            },
          }
        : {};
    try {
      await writeExclusive(
        prepared.directory,
        'dispatch.json',
        canonicalTransportJson({ inputSha256: prepared.inputSha256, startedAt: new Date(startedAt).toISOString() })
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const known = await recoverReceipt(this.root, prepared);
        if (known) return known;
        throw new ProviderError('unknown');
      }
      throw new ProviderError('storage');
    }
    const notifications: Promise<void>[] = [];
    let eventFailure: FailureKind | null = null;
    const deliver = async (event: ProviderEvent): Promise<void> => {
      if (!events) return;
      if (signal.aborted) throw new ProviderError('cancelled');
      const controller = new AbortController();
      let reject!: (error: ProviderError) => void;
      const interrupted = new Promise<never>((_, no) => {
        reject = no;
      });
      const stop = (reason: FailureKind) => {
        const error = new ProviderError(reason);
        controller.abort(error);
        reject(error);
      };
      const abort = () => stop('cancelled');
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const timer = setTimeout(() => stop('storage'), Math.min(this.timeoutMs, providerLimits.probeMs));
      // Client #41: a display-only update never keeps the process alive.
      if (event.kind === 'progress') timer.unref?.();
      try {
        const work = Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return events(event, controller.signal);
        });
        await Promise.race([work, interrupted]);
      } catch (error) {
        throw error instanceof ProviderError ? error : new ProviderError('storage');
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
    };
    // Client #41: live progress is display only. It is never awaited by the run and a failed or slow display can
    // never stop it.
    const progress = latestWins(deliver);
    const emit = (event: ProviderEvent): void => {
      if (events && event.kind === 'progress') {
        progress.show(event);
        return;
      }
      if (events)
        notifications.push(
          deliver(event).catch((error: ProviderError) => {
            eventFailure ??= error.kind;
            this.active.get(prepared.request.executionId)?.stop(error.kind);
          })
        );
    };
    const attach = (native: NativeProcess) => {
      this.active.set(prepared.request.executionId, native);
      if (eventFailure) native.stop(eventFailure);
    };
    const flushEvents = async () => {
      await Promise.all(notifications);
      if (eventFailure) throw new ProviderError(eventFailure);
    };
    const openai = prepared.request.task.model.provider === 'openai';
    let env: Awaited<ReturnType<typeof nativeKeyEnvironment>>;
    let binary: string;
    let locations: SandboxLocations | undefined;
    let status: BudgetStatus | undefined;
    // Which result grammar the acknowledged input carries (see outputSchema); set before any dispatch.
    let outcomeBranches: boolean | null = null;
    try {
      // The first durable notification must settle before even a native probe starts.
      try {
        if (signal.aborted) throw new ProviderError('cancelled');
        if (prepared.request.task.profile)
          requireNativeProfile(prepared.request.task.profile, !!launchOf(prepared.request));
        env = await this.environment(prepared.request.task.model, prepared.directory, 'dispatch');
        // c#153: a harness no longer on the search path stops here, before anything is started.
        binary = this.harness(openai ? 'openai' : 'anthropic');
        // The recorded preparation version is provenance (format only). The acknowledged
        // bytes must still equal what this client derives for the same request and controls.
        const recorded = openai ? isCodexVersion(prepared.adapterVersion) : isClaudeVersion(prepared.adapterVersion);
        // An input acknowledged before issue 46 B03 carries the earlier result grammar; it is sent unchanged.
        const proofTools = JSON.parse(prepared.input).sandbox?.readOnly !== undefined;
        if (proofTools && !this.verificationToolchain)
          throw new ProviderError('unsupported_capability', 'the acknowledged pinned Lean toolchain');
        const derive = (branches: boolean) =>
          nativeInput(prepared.request, prepared.controls, prepared.adapterVersion, branches, proofTools);
        outcomeBranches = prepared.input === derive(true) ? true : prepared.input === derive(false) ? false : null;
        if (!recorded || outcomeBranches === null)
          throw new ProviderError(
            'unsupported_capability',
            'acknowledged input matching current client adapter controls'
          );
        await deliver({ kind: 'activity', activity: 'starting', toolCalls: 0 });
        const failure = budget?.check();
        if (failure) throw new ProviderError(failure);
        if (
          openai
            ? hasCodexComputationControls(prepared.controls, prepared.request.task.model.modelId)
            : !!(prepared.request.task.profile && profileComputation(prepared.request.task.profile))
        ) {
          try {
            locations = await this.scratch(prepared, openai, proofTools ? this.verificationToolchain : undefined);
          } catch (error) {
            if (proofTools && error instanceof ProviderError && error.kind === 'storage')
              throw new ProviderError('storage', proofScratchUnavailable);
            throw error;
          }
          if (
            (launch?.outputRole === 'compact_solve' || launch?.outputRole === 'inline_solve') &&
            budget?.computation
          ) {
            const limits = budget.computation.limits;
            const capture = 'retainedBytes' in limits ? limits.retainedBytes : limits.maxFiles * limits.maxFileBytes;
            const blobs = (await this.solveUploadDirectory?.()) ?? prepared.directory;
            space = await this.reserveSpace(
              path.join(locations.runtimeRoot, 'scratch-reservations'),
              { research: locations.scratch, ...(locations.runtime ? { runtime: locations.runtime } : {}) },
              limits.scratchBytes,
              {
                directory: prepared.directory,
                // Private capture, one transient delivery file, and a distinct durable public copy.
                capture: capture + Math.min(capture, limits.maxFileBytes),
                staging: { directory: blobs, bytes: capture },
                runtimeCopy: locations.runtime ? computationLimitBounds.scratchBytes : 0,
              }
            );
          }
          if (process.platform === 'darwin')
            locations = {
              ...locations,
              macBinding: { unconfirmed: false, ...(space?.scratchGrant && { scratchGrant: space.scratchGrant }) },
            };
          // Issue 28 B05: go-v1.6 computed solves get a read-only budget status file before launch. The
          // initial write has no inventory and is not a recorded observation (nothing was submitted yet).
          // The surface is advisory: if it cannot be created, the solve runs without it (no variable, no samples).
          if (BudgetStatus.applies(prepared.request.task.profile)) {
            const profile = prepared.request.task.profile!;
            const created = await BudgetStatus.create(
              profile,
              undefined,
              Math.min(this.timeoutMs, profile.limits.deadlineMs)
            ).catch(() => undefined);
            // No command can have started before launch: a v3 status starts at zero observed command starts.
            if (created && (await created.write(0, null, false, 0))) {
              status = created;
              if (space && budget?.computation) {
                diagnosticStopFile = await installDiagnostic(created.file, {
                  workspace: locations.scratch,
                  ...(locations.runtime ? { runtime: locations.runtime } : {}),
                  pinned: budget.computation.limits.scratchBytes,
                  workspaceAllowance: space.workspaceAllowance,
                  sharedRuntime: space.sharedRuntime,
                  runtimeAllowance: space.runtimeAllowance,
                }).catch(() => undefined);
              }
              locations = { ...locations, status: created.file };
            } else await created?.close();
          }
          budget?.computation?.protect(await sandboxHostPaths(locations, [os.homedir(), this.env.HOME]));
          await writeExclusive(
            prepared.directory,
            'sandbox.json',
            canonicalTransportJson({
              executionId: prepared.request.executionId,
              scratch: locations.scratch,
              runtime: locations.runtime ?? null,
              ...(locations.verificationToolchain ? { proofToolchain: locations.verificationToolchain.evidence } : {}),
            })
          );
        }
      } catch (error) {
        if (error instanceof ScratchAdmissionError) capacityStop = error.stop;
        // No native probe or process exists yet. Retain that certainty even when
        // notification persistence failed after our exclusive dispatch marker.
        budget?.finish();
        budget?.stopped(error instanceof ProviderError ? error.kind : 'storage');
        budget?.check();
        if (!!budget && compactProfile(budget.profile))
          budget.control = executionControl(
            { executionId: prepared.request.executionId },
            {
              terminal: null,
              localProcess: 'stopped',
              localStop: localStopReason(error instanceof ProviderError ? error.kind : 'storage'),
            },
            budget.snapshot(null),
            status?.samples() ?? []
          );
        const outcome: ExecutionOutcome<AnyResearch> = submissionOutcome({
          ...launched(),
          identity: {
            executionId: prepared.request.executionId,
            taskId: prepared.request.task.id,
            requestedModel: prepared.request.task.model.modelId,
            requestedEffort: prepared.request.task.model.effort,
            effectiveModel: null,
            effectiveEffort: null,
            sessionId: null,
            requestId: null,
          },
          state: budget?.hasBudgetFailure() ? 'unknown' : 'rejected_before_execution',
          failure: error instanceof ProviderError ? error.kind : signal.aborted ? 'cancelled' : 'storage',
          research: null,
          observedTools: [],
          usage: null,
          ...(budget ? { profile: budget.snapshot(null), reportedUsage: { ...budget.usage } } : {}),
          ...(error instanceof ProviderError && error.detail ? { detail: error.detail } : {}),
          directory: prepared.directory,
        });
        await saveOutcome(prepared, outcome);
        return outcome as Outcome;
      }
      const remaining = Math.max(
        1,
        // Each issued profile keeps its own bound; unprofiled historical tasks retain 90 minutes.
        Math.min(this.timeoutMs, budget?.profile.limits.deadlineMs ?? providerLimits.timeoutMs) -
          (budget ? Date.now() - startedAt : 0)
      );
      const roots: ComputationRoots = locations?.runtime
        ? [
            { directory: locations.scratch, prefix: 'scratch', kind: 'research' },
            { directory: locations.runtime, prefix: 'runtime', kind: 'runtime' },
          ]
        : (locations?.scratch ?? []);
      const monitor =
        budget?.computation && locations
          ? this.monitor(
              budget.computation,
              roots,
              prepared.request.executionId,
              () => budget.providerSubmission === 'submitted',
              // An inventory drained after execution finished cannot become a later, over-deadline sample.
              status &&
                ((files) =>
                  budget.finished
                    ? Promise.resolve(null)
                    : status!.write(Date.now() - budget.startedAt, files, true, budget.computation!.commandCount)),
              budget.observes,
              space &&
                (async (observed) => {
                  capacityStop ??= await space!.check(observed);
                  diagnosticStop ??= await diagnosticStopRequested(diagnosticStopFile);
                  return !!capacityStop || !!diagnosticStop;
                })
            )
          : null;
      const run = await (openai
        ? dispatchCodex(
            binary!,
            prepared,
            env,
            signal,
            attach,
            emit,
            remaining,
            flushEvents,
            budget,
            locations,
            outcomeBranches!,
            this.paidCredits
          )
        : dispatchClaude(
            binary!,
            prepared,
            env,
            signal,
            attach,
            emit,
            remaining,
            flushEvents,
            budget,
            locations,
            outcomeBranches!
          )
      ).finally(() => {
        // The adapter returns only after its native process settled: close the round-trip timing window here, not
        // at a terminal frame (which can precede teardown).
        progress.end();
        budget?.roundTrips?.stop();
        budget?.finish();
        return monitor?.stop();
      });
      budget?.finish();
      await Promise.all(notifications);
      if (locations?.macBinding?.unconfirmed) run.localProcess = 'unknown';
      if (eventFailure) run.failure ??= eventFailure;
      // go-v1.4 receipts state whether the provider turn/request was written at all.
      if (budget && run.invoked) budget.providerSubmission = 'submitted';
      // After the native group has stopped: retain produced scratch files and the command record as
      // private evidence, bound to the receipt. Uploading them as the computation log happens at transfer.
      let computation: ExecutionOutcome['computation'];
      let capturedFiles: readonly RetainedFile[] | undefined;
      // No command can run before the provider turn was submitted.
      if (budget?.computation && locations && budget.providerSubmission !== 'not_submitted') {
        const finalDiagnosticStop = await diagnosticStopRequested(diagnosticStopFile, true).catch(() => {
          // The workspace may have become unreadable. Preserve the native receipt and still attempt capture.
          run.failure ??= 'storage';
          return undefined;
        });
        diagnosticStop ??= finalDiagnosticStop;
        let verificationSourceOmission: Exclude<ComputationRecord['verificationSourceOmission'], undefined> = null;
        const retained = await retainScratch(
          roots,
          path.join(prepared.directory, 'computation', 'files'),
          budget.computation.limits,
          undefined,
          budget.computation.reliability,
          this.verificationSources
            ? (reason, relativePath) => {
                if (isVerificationSourcePath(relativePath) && (!verificationSourceOmission || reason === 'unsafePath'))
                  verificationSourceOmission = reason;
              }
            : undefined,
          this.verificationSources ? isVerificationSourcePath : undefined
        ).catch(() => null);
        capturedFiles = retained?.files;
        const stopped = run.localProcess === 'stopped';
        const capture = retained?.capture;
        budget.computation.finish(
          stopped ? (retained?.scratchBytes ?? null) : null,
          stopped ? (retained?.producedFiles ?? null) : null,
          { scratchBytes: retained?.observedScratchBytes ?? 0, producedFiles: retained?.observedProducedFiles ?? 0 },
          capture && !stopped ? { ...capture, complete: false, totalFiles: null, gaps: capture.gaps + 1 } : capture,
          retained?.diagnostics
        );
        if (space && retained && !capacityStop)
          capacityStop = await space.check(
            {
              bytes: retained.observedScratchBytes,
              files: retained.observedProducedFiles,
              complete: stopped && !retained.incomplete,
              bounded: false,
              diagnostics: retained.diagnostics,
            },
            true
          );
        if ((capacityStop || diagnosticStop) && (!run.failure || run.failure === 'invalid_output')) {
          run.failure = 'computation_budget';
          if (run.localStop === 'none') run.localStop = 'computation_budget';
        }
        if (
          launch &&
          (capacityStop ||
            diagnosticStop === 'hard_limit' ||
            (budget.computation.counters().scratchBytes ?? 0) > budget.computation.limits.scratchBytes)
        )
          largestScratchFile = retained?.largestFile;
        // go-v2 subscription routes (#57 R2d): a capture that truncates says what it left out and stops nothing.
        // Only a capture that could not run at all, or a hard limit, is a failure there.
        if (budget.observes ? !retained || budget.computation.hardBudget : !retained || retained.incomplete)
          run.failure ??= (budget.observes ? budget.computation.hardBudget : budget.computation.budget)
            ? 'computation_budget'
            : 'storage';
        const captured = budget.computation.toRecord(
          retained?.files ?? [],
          retained?.omittedFiles ?? { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
          !stopped || !retained || retained.incomplete
        );
        if (captured.unrepresentableCommands) run.failure ??= 'storage';
        const record = canonicalTransportJson({
          ...captured,
          ...(this.verificationSources ? { verificationSourceOmission } : {}),
        });
        await publishImmutable(prepared.directory, 'computation.json', Buffer.from(record));
        computation = { recordSha256: digest(record) };
      }
      if (budget) {
        budget.stopped(run.failure);
        const limitFailure = budget.check();
        run.failure ??= limitFailure;
      }
      let research: AnyResearch | null = null;
      let issues: readonly ValidationIssue[] = [];
      // Issues describe the stop only when the refused output is the stop: nothing else had failed before
      // the output was read, or the harness itself gave up correcting it. A stream fault that leaves an
      // abandoned attempt behind is not a contract failure.
      const contractStop = !run.failure || run.launch?.terminalStatus === 'error_max_structured_output_retries';
      // R6: the first accepted submission is the output, whatever the final envelope then said; the final
      // envelope is the fallback when the tool accepted nothing.
      if (launch?.submit && run.invoked) {
        // A record that exists and cannot be read is not "no submissions": an acceptance may be in it.
        submissions = await readSubmissions(prepared.directory, prepared.request.task.model.mode === 'api_key').catch(
          (): Submissions => ({ calls: 0, accepted: 0, rejected: 0, lost: true })
        );
        if ('output' in submissions) {
          run.returned = submissions.output;
          submitted = true;
        } else if (submissions.lost) {
          // The tool accepted an output and its value can no longer be read back. The final envelope is
          // not put in its place (it may be a different answer): the execution fails on its local record.
          run.returned = undefined;
          run.failure ??= 'storage';
          run.detail ??= 'the accepted submission could not be read back';
        }
        // What the final envelope alone would have meant (a final message that reads as a refusal) is a
        // failure only when that envelope is the output. An accepted submission is not vetoed by it.
        if (!submitted && run.launch?.envelopeFailure) {
          if (run.launch.envelopeFailure === 'refusal' && stopOnSafetyRefusal(launch)) run.failure = 'refusal';
          else run.failure ??= run.launch.envelopeFailure;
        }
      }
      if (run.returned !== undefined && run.invoked) {
        try {
          const parsed: AnyResearch = launch
            ? parseLaunchResearch(launch, run.returned, budget?.computation ? (capturedFiles?.length ?? null) : null)
            : parseAnyResearch(prepared.request, run.returned);
          // A go-v1 compact envelope stays retained when only its file selection fails.
          if ('format' in parsed) {
            research = parsed;
            selectCompactFiles(parsed.files, prepared.request.task.model.provider, capturedFiles);
          } else if ('launch' in parsed && parsed.role === 'compact_solve')
            try {
              selectCompactFiles(
                (parsed.output as { files: { path: string }[] }).files,
                prepared.request.task.model.provider,
                capturedFiles
              );
            } catch {
              // A named file that was not captured is a contract failure the model can correct.
              throw new LaunchOutputError([{ path: 'files', rule: 'compact_paths' }], parsed.applied);
            }
          research = parsed;
        } catch (error) {
          if (error instanceof LaunchOutputError) {
            research = null;
            if (contractStop) {
              issues = error.issues;
              // R1c: the refused value is kept beside the receipt, privately, for a repair turn to show the
              // model what it returned. It is written once and never uploaded on its own.
              await writeExclusive(prepared.directory, refusedOutputFile, JSON.stringify(run.returned)).catch(() => {});
            }
          }
          const failure = error instanceof ProviderError ? error.kind : 'invalid_output';
          // The failed contract rule is fixed text; it is kept only when it is the stop cause.
          // (R1d) The harness's own terminal status may already name the contract failure; the paths and
          // rules of the refused output are its detail either way.
          if (
            (!run.failure ||
              (error instanceof LaunchOutputError && run.failure === 'invalid_output' && contractStop)) &&
            failure === 'invalid_output' &&
            error instanceof ProviderError &&
            error.detail
          )
            run.detail ??= error.detail;
          run.failure ??= failure;
          // Parsing enforces our local return-byte bound, not a provider token ceiling.
          // An earlier local stop (deadline, budget, cancellation) stays the primary cause (B03-R2-P3a);
          // the oversized return is still a failure and still retained.
          if (failure === 'output_limit' && run.localStop === 'none') run.localStop = 'other_limit';
        }
      }
      if (!research && run.completed) run.failure ??= 'invalid_output';
      const retrievalDetail = (error: unknown) => {
        if (run.failure === 'unsupported_capability' && error instanceof ProviderError)
          run.detail ??= (
            withHarness(
              error,
              openai ? 'Codex' : 'Claude Code',
              run.harness?.initializedVersion ?? run.harness?.version ?? null
            ) as ProviderError
          ).detail;
      };
      if (submitted && research) {
        // R6: an accepted submission is the output only with the retrieval evidence the role requires
        // behind it, and that evidence is judged at the moment the output was accepted. A retrieval the
        // session started afterwards and never finished does not take the output away; a retrieval that
        // only succeeded afterwards does not make it good. When the stream did not show the acceptance,
        // the evidence at the end of the session is all there is to judge by. An output that fails this is
        // not retained, and the final envelope does not take its place.
        const at = run.launch?.evidencedAtAcceptance;
        let cause: unknown = null;
        if (at === false) {
          // The cause is the one the evidence check named at that moment (failed retrievals are a provider
          // failure, a pending or missing one is not), as it would be named for a final envelope.
          const named = run.launch?.evidenceFailure;
          cause = new ProviderError(named?.kind ?? 'unsupported_capability', named?.detail ?? null);
        } else if (at === undefined)
          try {
            run.retrieval.require(prepared.request);
          } catch (error) {
            cause = error;
          }
        if (cause) {
          research = null;
          run.failure ??= cause instanceof ProviderError ? cause.kind : 'invalid_output';
          retrievalDetail(cause);
        }
      } else {
        // go-v2 keeps a valid answer from a session that did not end in success (a limit stop, the harness
        // giving up on corrections). Such an answer is held to the same retrieval evidence as any other:
        // without it, it is not retained as an output.
        if (launch && research && !run.completed)
          try {
            run.retrieval.require(prepared.request);
          } catch {
            research = null;
          }
        if (run.completed && research) {
          try {
            run.retrieval.require(prepared.request);
          } catch (error) {
            run.failure ??= error instanceof ProviderError ? error.kind : 'invalid_output';
            retrievalDetail(error);
          }
        }
      }
      // The receipt names a submission as its output only when that output was retained.
      if (!research) submitted = false;
      if (launch && run.invoked) evidenced = run.retrieval.missing(prepared.request) === null;
      budget?.stopped(run.failure);
      // go-v1.9 (#48): the receipt's aggregate and the private ledger come from one replay of the closed capture, so they
      // describe the same frames. A capture that cannot be read back is stated as unknown (`capture_incomplete`), never
      // as zero responses. Nothing is read when no provider request was submitted.
      let replayed: CaptureReplay | undefined;
      if (
        budget?.ledgerHarness &&
        commandAllowanceProfile(budget.profile) &&
        budget.providerSubmission !== 'not_submitted'
      ) {
        replayed = await replayCapture(prepared.directory, budget.ledgerHarness);
        budget.usageLedger = replayed.read
          ? ledgerObservation(replayed.report)
          : unavailableLedgerObservation(budget.ledgerHarness, 'capture_incomplete');
      }
      if (!!budget && compactProfile(budget.profile))
        budget.control = executionControl(
          run.identity,
          run,
          budget.snapshot(run.identity.effectiveEffort),
          status?.samples() ?? []
        );
      // Legacy receipt classification stays unchanged; submissionOutcome applies go-v1.4
      // whole-observation rejection rules without hiding elapsed time or other evidence.
      const state =
        run.completed && research
          ? 'returned'
          : run.invoked ||
              (budget && 'computation' in budget.profile && budget.providerSubmission !== 'not_submitted') ||
              budget?.hasBudgetFailure()
            ? 'unknown'
            : 'rejected_before_execution';
      const outcome: ExecutionOutcome<AnyResearch> = submissionOutcome({
        ...launched(run, run.failure === 'invalid_output' ? issues : []),
        identity: run.identity,
        state,
        failure: run.failure ?? (state === 'unknown' ? 'unknown' : null),
        research,
        observedTools: run.tools,
        usage: run.usage,
        ...(budget
          ? { profile: budget.snapshot(run.identity.effectiveEffort), reportedUsage: { ...budget.usage } }
          : {}),
        // K4: a length refusal names the limit it crossed, as a capability failure names what is missing.
        ...((run.failure === 'unsupported_capability' ||
          run.failure === 'invalid_output' ||
          run.failure === 'input_too_large') &&
        run.detail
          ? { detail: run.detail }
          : {}),
        // The running app-server's own report wins over the earlier --version probe.
        ...(run.harness ? { harnessVersion: run.harness.initializedVersion ?? run.harness.version } : {}),
        ...(computation ? { computation } : {}),
        directory: prepared.directory,
      });
      if (this.active.get(prepared.request.executionId)?.captureFailure) throw new ProviderError('storage');
      await saveOutcome(prepared, outcome);
      // Private provenance of the harness actually launched. The terminal receipt above is
      // already durable and the journal holds the same record, so this copy is best effort:
      // its failure must not turn a completed task into a storage stop.
      if (run.harness)
        await writeExclusive(prepared.directory, 'harness.json', canonicalTransportJson(run.harness)).catch(() => {});
      // Client #32: the private usage ledger, built from the closed raw capture (frames received while the process
      // drained count too) by the same replay receipt recovery uses. It follows the durable receipt so that it can
      // never widen the receipt's crash window; optional telemetry, a failure here changes nothing.
      if (budget?.ledgerHarness && budget.providerSubmission !== 'not_submitted')
        await ensureUsageLedger(prepared.directory, budget.ledgerHarness, {
          ...(launch?.outputRole === 'helper' ? { role: 'helper' as const } : {}),
          model: outcome.identity.effectiveModel,
          apiKey: prepared.request.task.model.mode === 'api_key',
          requestedModel: prepared.request.task.model.modelId,
          ...(replayed ? { replayed } : {}),
        });
      if (budget?.roundTrips && budget.providerSubmission !== 'not_submitted')
        await publishRoundTrips(prepared.directory, budget.roundTrips);
      return outcome as Outcome;
    } catch (error) {
      throw error instanceof ProviderError ? error : new ProviderError(signal.aborted ? 'cancelled' : 'storage');
    } finally {
      const native = this.active.get(prepared.request.executionId);
      native?.stop();
      await native?.done;
      this.active.delete(prepared.request.executionId);
      // Claude Code's runtime holds its sandbox sockets, command temporaries and the spooled output of a
      // command a cutoff interrupted; it is copied into the private evidence before it is removed.
      // sandbox.json already binds the original runtime for recovery. An unconfirmed
      // job may still be writing there, so leave its files and directory intact.
      if (
        locations?.runtime &&
        (process.platform !== 'darwin' ||
          (!locations.macBinding?.unconfirmed && (!native || native.localProcessStopped)))
      ) {
        const limits = budget?.computation?.limits as { salvageFiles?: number } | undefined;
        await retireRuntime(
          locations.runtime,
          prepared.directory,
          undefined,
          limits?.salvageFiles === undefined
            ? undefined
            : { entries: traversalEntries(limits), deadlineMs: fileBudgetCleanupMs },
          !!space && (budget?.computation?.limits.scratchBytes ?? 0) > computationLimitBounds.scratchBytes
        ).catch(() => {});
      }
      try {
        await status?.close();
      } finally {
        // Revoke future starts. An unconfirmed coalition keeps its ledger charge.
        await space?.release().catch(() => {});
      }
    }
  }
}
