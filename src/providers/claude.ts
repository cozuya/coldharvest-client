import { macVerificationProfile } from '../launch/verification-macos.ts';
import {
  memoryScopeAvailable,
  memoryScopeFailure,
  sessionMemoryBytes,
  untilAborted,
  type MemoryScopeFailure,
} from './memory-scope.ts';
import { checkScratchCompiler, proofSandboxFailure } from '../launch/verification-scratch.ts';
import type { VerificationToolchain } from '../launch/verification-toolchain.ts';
import { boundNativeTerminal, localStopReason } from './native-control.ts';
// Claude Code's supported print interface retains native OAuth/keychain login. --bare is API-key
// only and is deliberately absent. Safe/restricted mode leaves managed provider policy in force.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { keySchema, type ExecutionProfile } from '@coldharvest/contracts/go-v1';
import {
  NativeProcess,
  type MacSolveBinding,
  nativeEnvironment,
  nativeCliEnvironment,
  probe,
  resolveExecutable,
  statedFailureDrain,
} from './process.ts';
import { record, type NativeRun } from './codex.ts';
import { NativeRetrieval } from './native-retrieval.ts';
import { profileComputation, tokenCount, unavailableUsage, type ProfileBudget } from './profile-budget.ts';
import {
  checkClaudeSandbox,
  ClaudePolicyCheck,
  claudeUserFrame,
  claudeRuntime,
  claudeSandboxFilesystem,
  claudeProofFilesystem,
  claudeSandboxSettings,
  resolveClaudeSandbox,
} from './claude-sandbox.ts';
import {
  budgetStatusVariable,
  checkMacSolveJob,
  withMacProbeJob,
  sandboxRuntimeRoot,
  sandboxWorkDirectory,
  type Access,
  type SandboxLocations,
} from './codex-sandbox.ts';
import { parseClaudeBashResult, sandboxProfileSha256 } from './computation.ts';
import type { ModelPlan } from './types.ts';
import { LiveProgressObserver } from './live-progress.ts';
import {
  ProviderError,
  claudeUsageReset,
  capabilityError,
  harnessVersionPattern,
  withHarness,
  classifyFailure,
  isOutputCap,
  archivalUsage,
  outputSchema,
  providerLimits,
  type AnyRequest,
  type ExecutionRequest,
  type PreparedExecution,
  beyondRetrievalAllowance,
  launchOf,
  stopOnSafetyRefusal,
  parseAnyResearch,
  type ProviderEvent,
  type FailureKind,
  launchRefusalLimit,
  providerRequestIdSchema,
  takesNotices,
} from './types.ts';
import { compactProfile } from './profile-format.ts';
import {
  claudeStatusTool,
  claudeSubmitTool,
  submitServerCommand,
  submitServerName,
  submitServerRecord,
} from '../launch/submit.ts';

// Any installed Claude Code may run; its version is provenance. Model availability
// (for example Haiku 5.5) is established by the native init/model echo or a definitive
// rejection before execution, never by a minimum version.
export const isClaudeVersion = (value: string): boolean => harnessVersionPattern.test(value);
function parseVersion(output: string): string {
  const version = /^(\S+) \(Claude Code\)$/.exec(output.trim())?.[1];
  if (!version || !isClaudeVersion(version)) throw capabilityError('Claude Code', 'recognizable version output', null);
  return version;
}
/** The installed Claude Code version, from `--version` output. */
export const claudeVersionOf = parseVersion;
// Launch flags the official --help documents (2.1.284 and 2.1.312 list all of these).
// --max-turns and --system-prompt-file are documented online but hidden from --help, and
// `--version` short-circuits option parsing, so they cannot be checked offline. A CLI that
// rejected them would leave an unknown, never-redispatched outcome (documented gap).
export const CLAUDE_HELP_FLAGS = [
  '--print',
  '--safe-mode',
  '--restricted',
  '--setting-sources',
  '--strict-mcp-config',
  '--mcp-config',
  '--disallowedTools',
  '--disable-slash-commands',
  '--no-chrome',
  '--no-session-persistence',
  '--permission-mode',
  '--permission-prompts',
  '--tools',
  '--allowedTools',
  '--settings',
  '--input-format',
  '--output-format',
  '--verbose',
  '--include-partial-messages',
  '--model',
  '--effort',
  '--session-id',
  '--json-schema',
] as const;
export const CLAUDE_HIDDEN_FLAGS = ['--max-turns', '--system-prompt-file'] as const;
// Claude Code computes this figure from list prices. It is not a provider-billed charge.
export function claudeCodeListPrice(dollars: unknown): number | null {
  if (typeof dollars !== 'number' || dollars < 0) return null;
  const microusd = Math.round(dollars * 1_000_000);
  return Number.isSafeInteger(microusd) ? microusd : null;
}

/** The terminal total and summed model entries are overlapping list-price estimates. */
export function claudeCodeResultEstimate(value: Record<string, unknown>): number | null {
  const total = claudeCodeListPrice(value.total_cost_usd);
  const models = Object.values(record(value.modelUsage ?? {})).flatMap((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const cost = claudeCodeListPrice(record(entry).costUSD);
    return cost === null ? [] : [cost];
  });
  if (!models.length) return total;
  const sum = models.reduce((amount, value) => Math.min(Number.MAX_SAFE_INTEGER, amount + value), 0);
  return Math.max(total ?? 0, sum);
}

function withoutRetryLimit(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { CLAUDE_CODE_MAX_RETRIES: _, ...rest } = environment;
  return rest;
}
/**
 * System subtypes that carry nothing this adapter acts on. #67 H01: `thinking_tokens` is the harness's running
 * estimate of the thinking streamed so far, and `informational` a notice it shows the user (such as continuing
 * after a refusal, which the synthetic user frame that follows states in a form the adapter acts on).
 */
const knownSubtypes = [
  'status',
  'compact_boundary',
  'hook_started',
  'hook_response',
  'task_notification',
  'thinking_tokens',
  'informational',
];
/** A provider's fixed refusal label (#67 H01), or null when it is not one. */
const refusalCategory = (value: unknown) =>
  typeof value === 'string' && /^[a-z0-9_]{1,100}$/.test(value) ? value : null;
const refusalExplanation = (value: unknown) =>
  typeof value === 'string' && /[^\s\p{Cc}\p{Cf}]/u.test(value) && value.isWellFormed()
    ? value.slice(0, 500).toWellFormed()
    : null;
/** The flags the account check itself is run with. */
const CLAUDE_PROBE_FLAGS = ['--safe-mode', '--restricted'];
/**
 * #57 R3e: the documented flags a go-v2 launch of this request actually passes, with those of the checks
 * that precede it (the account check, and the sandbox startup check of a computing solve). A flag this role's launch does not use is not required of the harness.
 */
export function claudeLaunchFlags(request: AnyRequest): string[] {
  const used = new Set([
    ...claudeControls(request),
    '--model',
    '--effort',
    '--session-id',
    '--json-schema',
    // A computing solve is preceded by the sandbox startup check, which runs its own launch flags: a flag
    // only that check passes is named here, not reported later as a sandbox failure.
    ...(request.task.profile && profileComputation(request.task.profile)
      ? sandboxProbeArgs(request.task.profile, claudeSandboxFilesystem, !!launchOf(request))
      : []),
  ]);
  return CLAUDE_HELP_FLAGS.filter((flag) => used.has(flag) || CLAUDE_PROBE_FLAGS.includes(flag));
}
function checkHelpFlags(help: string, required: readonly string[] = CLAUDE_HELP_FLAGS): void {
  // An option definition line (`  --flag`, `  -p, --flag`), never a mention in another option's text.
  for (const flag of required)
    if (!new RegExp(`^ {1,6}(?:-[A-Za-z], )?${flag}(?=[\\s,=<]|$)`, 'm').test(help))
      throw new ProviderError('unsupported_capability', `print-mode launch flag ${flag}`);
}
type Common = {
  macBinding?: MacSolveBinding | undefined;
  solveDirectory?: string | undefined;
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
};
async function claudeVersion(common: Common): Promise<string> {
  try {
    return parseVersion(await probe({ ...common, args: ['--version'] }));
  } catch (error) {
    throw withHarness(error, 'Claude Code', null);
  }
}
// Offline launch-flag inventory and the safe/restricted account check, after the version probe.
async function checkClaude(
  common: Common,
  version: string,
  source: Readonly<NodeJS.ProcessEnv>,
  required?: readonly string[]
): Promise<void> {
  try {
    // Offline, before the safe/restricted auth probe: an unknown flag is named, not
    // mistaken for an authentication failure or discovered after input is sent.
    checkHelpFlags(await probe({ ...common, args: ['--help'] }, 'unsupported_capability', 'offline --help'), required);
  } catch (error) {
    throw withHarness(error, 'Claude Code', version);
  }
  const authEnv = nativeCliEnvironment(source, common.cwd);
  let auth: Record<string, any>;
  try {
    auth = record(
      JSON.parse(
        await probe(
          { ...common, env: authEnv, args: ['--safe-mode', '--restricted', 'auth', 'status', '--json'] },
          'authentication'
        )
      )
    );
  } catch (error) {
    if (common.signal.aborted && error === common.signal.reason) throw error;
    throw error instanceof ProviderError ? error : new ProviderError('authentication');
  }
  if (auth.loggedIn !== true || auth.authMethod !== (authEnv.ANTHROPIC_API_KEY ? 'api_key' : 'claude.ai'))
    throw new ProviderError('authentication');
}
// The sandbox startup check at preparation uses a disposable copy of the dispatch layout.
async function checkPreparedSandbox(
  common: Common,
  directory: string,
  env: Readonly<NodeJS.ProcessEnv>,
  profile: ExecutionProfile,
  launch: boolean,
  verificationToolchain?: VerificationToolchain
): Promise<void> {
  let layout: string | null = null;
  let runtime: string | null = null;
  const macBinding = common.macBinding ?? { unconfirmed: false };
  try {
    try {
      layout = await fs.mkdtemp(path.join(directory, '.sandbox-check-'));
      await fs.mkdir(path.join(layout, 'scratch', 'check'), { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(layout, 'executions'), { mode: 0o700 });
    } catch {
      throw new ProviderError('storage');
    }
    runtime = await claudeRuntime();
    const locations: SandboxLocations = {
      executions: path.join(layout, 'executions'),
      scratchRoot: path.join(layout, 'scratch'),
      scratch: path.join(layout, 'scratch', 'check'),
      runtimeRoot: sandboxRuntimeRoot(),
      runtime,
      ...(verificationToolchain ? { verificationToolchain } : {}),
    };
    const filesystem = resolveClaudeSandbox(locations, env);
    await checkClaudeSandbox(
      common.binary,
      sandboxProbeArgs(profile, filesystem, launch),
      sandboxWorkDirectory(locations.scratch),
      nativeEnvironment(env, runtime),
      common.signal,
      macBinding
    ).catch((error) => proofSandboxFailure(error, verificationToolchain));
    if (verificationToolchain) {
      // Claude checks its policy at empty-input startup but exposes no offline Bash subcommand.
      // Exercise the advertised compiler command with just its declared read grants and scratch.
      const mounts = Object.entries(filesystem)
        .filter(([, access]) => access === 'read')
        .flatMap(([root]) => ['--ro-bind', root, root]);
      const scratch = sandboxWorkDirectory(locations.scratch);
      const compilerTemporary = process.platform === 'darwin' ? await fs.realpath(runtime) : runtime;
      await checkScratchCompiler(
        scratch,
        verificationToolchain,
        process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap',
        process.platform === 'darwin'
          ? [
              '-p',
              macVerificationProfile(
                [scratch, compilerTemporary, path.dirname(verificationToolchain.bin), verificationToolchain.packages],
                [scratch, compilerTemporary]
              ),
            ]
          : [
              '--unshare-all',
              '--die-with-parent',
              '--clearenv',
              '--ro-bind',
              '/usr',
              '/usr',
              '--ro-bind-try',
              '/lib',
              '/lib',
              '--ro-bind-try',
              '/lib64',
              '/lib64',
              '--ro-bind',
              '/bin/sh',
              '/bin/sh',
              '--tmpfs',
              '/tmp',
              '--dev',
              '/dev',
              '--proc',
              '/proc',
              '--setenv',
              'PATH',
              '/usr/bin:/bin',
              ...mounts,
              '--bind',
              locations.scratch,
              locations.scratch,
              '--chdir',
              locations.scratch,
            ],
        {
          PATH: '/usr/bin:/bin',
          ...(process.platform === 'darwin' && { TMPDIR: compilerTemporary, HOME: compilerTemporary }),
        },
        common.signal,
        macBinding
      ).catch((error) => proofSandboxFailure(error, verificationToolchain));
    }
  } finally {
    for (const location of [runtime, layout])
      if (location && !macBinding.unconfirmed) await fs.rm(location, { recursive: true, force: true }).catch(() => {});
  }
}
export async function prepareClaude(
  binary: string,
  directory: string,
  env: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
  plan?: ModelPlan,
  profile?: ExecutionProfile,
  /** #57 R3e: the flags to require, for a go-v2 launch; every documented flag otherwise. */
  required?: readonly string[],
  verificationToolchain?: VerificationToolchain,
  macBinding: MacSolveBinding = { unconfirmed: false }
): Promise<string> {
  const common = { binary, macBinding, cwd: directory, env: nativeEnvironment(env, directory), signal };
  if (profile && profileComputation(profile)) await checkMacSolveJob(directory, signal, macBinding);
  const version = await claudeVersion(common);
  await withMacProbeJob(
    (solveDirectory) => checkClaude({ ...common, solveDirectory }, version, env, required),
    !!(profile && profileComputation(profile))
  );
  if (plan && profile && profileComputation(profile))
    await checkPreparedSandbox(common, directory, env, profile, !!required, verificationToolchain).catch((error) => {
      throw withHarness(error, 'Claude Code', version);
    });
  return version;
}
// Only a computation-enabled solve offers Bash, under the sandbox settings; the input binds the tokens.
// Claude Code spends one agentic turn per tool round trip, so a computation solve's turn ceiling also
// admits its command allowance; commands and tool calls stay separately accounted.
function launchControls(
  plan: ModelPlan,
  // null for a go-v2 task: its tool and command counts are observed, and the wall clock bounds the session.
  turns: number | null,
  sandbox: Readonly<Record<string, Access>> | null,
  // R6: the CH-owned `submit` server for this execution, when the tool is offered.
  submit: { command: string; args: string[] } | null = null,
  status = false,
  statementCheck = false,
  inputFormat: 'text' | 'stream-json' = 'text'
): string[] {
  const tools = [
    ...(plan.capabilities.includes('retrieval') ? ['WebSearch', 'WebFetch'] : []),
    ...(sandbox ? ['Bash'] : []),
  ].join(',');
  return [
    '--print',
    // Safe mode disables every MCP server, the one given here included (#50 S0), so an execution that
    // offers `submit` runs without it. `--restricted`, the empty setting sources, the strict MCP config
    // (this one server and no other) and the permission switches below are unchanged.
    ...(submit ? [] : ['--safe-mode']),
    '--restricted',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    submit ? JSON.stringify({ mcpServers: { [submitServerName]: submit } }) : '{"mcpServers":{}}',
    // Without the tool every MCP tool is refused by name; with it, only `submit` is allowed below.
    ...(submit ? [] : ['--disallowedTools', 'mcp__*']),
    '--disable-slash-commands',
    '--no-chrome',
    '--no-session-persistence',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--tools',
    tools,
    '--allowedTools',
    submit
      ? [
          ...(tools ? [tools] : []),
          claudeSubmitTool,
          ...(status ? [claudeStatusTool] : []),
          ...(statementCheck ? ['mcp__ch__check_statement'] : []),
        ].join(',')
      : tools,
    '--settings',
    JSON.stringify({
      availableModels: [plan.modelId],
      switchModelsOnFlag: false,
      disableAllHooks: true,
      autoMemoryEnabled: false,
      ...(sandbox ? { sandbox: claudeSandboxSettings(sandbox) } : {}),
    }),
    '--input-format',
    inputFormat,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    ...(turns === null ? [] : ['--max-turns', String(turns + 1)]),
  ];
}
const turnAllowance = (profile: ExecutionProfile | undefined): number =>
  (profile?.limits.maxToolCalls ?? providerLimits.toolCalls) +
  (profile ? (profileComputation(profile)?.limits.maxCommands ?? 0) : 0);
const computes = (request: AnyRequest): boolean => !!(request.task.profile && profileComputation(request.task.profile));
export function claudeControls(
  request: AnyRequest,
  sandbox: Readonly<Record<string, Access>> | null = computes(request) ? claudeSandboxFilesystem : null,
  // The execution directory, which the `submit` server is given. Without one the controls are the record of
  // the launch (the registered, uploaded request), which names the server without any local path.
  directory: string | null = null
): string[] {
  return launchControls(
    request.task.model,
    launchOf(request) ? null : turnAllowance(request.task.profile),
    sandbox,
    launchOf(request)?.submit ? (directory ? submitServerCommand(directory) : submitServerRecord) : null,
    launchOf(request)?.context.declaredStatus,
    launchOf(request)?.statementCheck,
    // #147: a session that can be told something while it runs keeps its input open.
    takesNotices(request) || (sandbox && process.platform === 'darwin') ? 'stream-json' : 'text'
  );
}
// The startup check runs the launch flags that decide the sandbox, without a session or prompt file. It
// does not name the `submit` server: there is no prepared request for one to read yet, and the sandbox
// settings it checks are the same with or without it.
function sandboxProbeArgs(
  profile: ExecutionProfile,
  sandbox: Readonly<Record<string, Access>>,
  launch = false
): string[] {
  return [
    ...launchControls(profile.model, launch ? null : turnAllowance(profile), sandbox),
    '--model',
    profile.model.modelId,
    '--effort',
    profile.model.effort,
  ];
}
/**
 * Client-go S (L1): a submit-only session's final text, the fallback answer when the tool accepted nothing. JSON is
 * read as the answer; other text (a closing sentence, a fenced block) is kept as it is and read like any returned
 * value, so its paths and rules are named and a repair turn can correct it, as with Codex's final message. An accepted
 * submission always takes its place.
 */
function finalText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
export function claudeArgs(
  prepared: PreparedExecution<AnyRequest>,
  sandbox?: Readonly<Record<string, Access>> | null,
  outcomeBranches = true
): string[] {
  const plan = prepared.request.task.model;
  return [
    ...(sandbox === undefined
      ? claudeControls(prepared.request, undefined, prepared.directory)
      : claudeControls(prepared.request, sandbox, prepared.directory)),
    '--model',
    plan.modelId,
    '--effort',
    plan.effort,
    '--session-id',
    prepared.request.executionId,
    '--system-prompt-file',
    path.join(prepared.directory, 'system.txt'),
    // Scout latency (L1): where the `submit` tool is offered, its first accepted value is the output (R6), so the
    // session is not made to end by restating the whole answer as a structured final message.
    ...(launchOf(prepared.request)?.submitOnly
      ? []
      : [
          '--json-schema',
          JSON.stringify(
            launchOf(prepared.request)?.grammar ??
              outputSchema(
                prepared.request.task.kind,
                (prepared.request as ExecutionRequest).task.profile,
                outcomeBranches
              )
          ),
        ]),
  ];
}
export async function dispatchClaude(
  binary: string,
  prepared: PreparedExecution<AnyRequest>,
  env: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
  attach: (process: NativeProcess) => void,
  emit: (event: ProviderEvent) => void,
  timeoutMs: number,
  flushEvents?: () => Promise<void>,
  budget?: ProfileBudget,
  locations?: SandboxLocations,
  outcomeBranches = true
): Promise<NativeRun> {
  const deadline = budget ? Date.now() + timeoutMs : Infinity;
  const { request } = prepared;
  const plan = request.task.model;
  const computation = !!(budget && profileComputation(budget.profile));
  // A computation solve runs in its scratch directory with a short private runtime directory as TMPDIR.
  let cwd = prepared.directory;
  const temporary = computation && locations?.runtime ? locations.runtime : prepared.directory;
  let sandbox: Record<string, Access> | null = null;
  const run: NativeRun = {
    identity: {
      executionId: request.executionId,
      taskId: request.task.id,
      requestedModel: plan.modelId,
      requestedEffort: plan.effort,
      effectiveModel: null,
      effectiveEffort: null,
      // A configured UUID is not an observed provider session before the harness emits it.
      sessionId: budget && 'computation' in budget.profile ? null : request.executionId,
      requestId: null,
    },
    terminal: null,
    localProcess: 'stopped',
    localStop: 'none',
    invoked: false,
    returned: undefined,
    failure: null,
    tools: [],
    retrieval: new NativeRetrieval(),
    completed: false,
    usage: null,
  };
  // Client #41: what the session is doing, for the progress display only.
  const live = new LiveProgressObserver((progress) => emit({ kind: 'progress', progress }));
  const launch = launchOf(request);
  if (launch) run.launch = { requests: 0, structuredCalls: 0, terminalStatus: null, frames: 0 };
  const structured = new Set<string>();
  // A frame that carries model output: an assistant message without an API error, or a streamed event.
  const modelFrame = (message: Record<string, any>) =>
    (message.type === 'assistant' && !message.error) || message.type === 'stream_event';
  const preflight = async (signal: AbortSignal) => {
    cwd = computation && locations ? sandboxWorkDirectory(locations.scratch) : prepared.directory;
    if (computation && !locations?.runtime)
      throw capabilityError('Claude Code', 'sandbox scratch and runtime directories', prepared.adapterVersion);
    sandbox = computation ? resolveClaudeSandbox(locations!, env) : null;
    const common = {
      binary,
      macBinding: locations?.macBinding,
      cwd: prepared.directory,
      env: nativeEnvironment(env, prepared.directory),
      signal,
    };
    const version = await claudeVersion(common);
    // A different installed version is recorded for this task, not fatal; the prepared input keeps the
    // version under which it was acknowledged. Provenance comes before the remaining checks, so a
    // help, account or sandbox failure still records the harness that was found.
    run.harness = {
      harness: 'claude',
      command: binary,
      path: await resolveExecutable(binary, nativeEnvironment(env, prepared.directory), prepared.directory),
      version,
      preparedVersion: prepared.adapterVersion,
      initializedVersion: null,
    };
    emit({ kind: 'harness', harness: run.harness });
    await withMacProbeJob(
      (solveDirectory) =>
        checkClaude({ ...common, solveDirectory }, version, env, launch ? claudeLaunchFlags(request) : undefined),
      computation
    );
    if (sandbox && budget) {
      const args = sandboxProbeArgs(budget.profile, sandbox, !!launch);
      await checkClaudeSandbox(
        binary,
        args,
        cwd,
        nativeEnvironment(env, temporary),
        signal,
        locations?.macBinding,
        deadline
      ).catch((error) => {
        throw withHarness(error, 'Claude Code', version);
      });
    }
    // The observation names the sandbox only once its readiness has been shown.
    if (sandbox && budget)
      budget.sandbox = {
        harness: 'claude_code',
        harnessVersion: keySchema.safeParse(version).success ? version : null,
        engine: 'claude-code-sandbox',
        networkDenied: true,
        readConfinement: 'home_denied',
        profileSha256: sandboxProfileSha256(
          claudeSandboxSettings(locations?.verificationToolchain ? claudeProofFilesystem : claudeSandboxFilesystem)
        ),
      };
  };
  // V2: a computing session and its sandbox commands share one memory limit on Linux. The probe is part of
  // readiness, so a cancellation during it stops before dispatch.
  let memoryLimitBytes: number | undefined;
  let unscoped: MemoryScopeFailure | null = null;
  const stopWatching = budget?.watchReadinessInterrupt(signal, deadline);
  try {
    if (budget) await budget.checkReadiness(signal, deadline, preflight);
    else await preflight(signal);
    // The probe is cached per process; a cancellation stops waiting for it without settling its result.
    if (
      computation &&
      (await untilAborted(
        memoryScopeAvailable(env),
        AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))])
      ))
    )
      memoryLimitBytes = sessionMemoryBytes();
    // #179 W8o: a computing session that runs without its memory limit says why, in the run output.
    else if (computation && !signal.aborted) unscoped = memoryScopeFailure(env);
    // An interrupt queued by the last readiness job can arrive at this await.
    // Keep the final check inside the receipt handler, immediately before handoff.
    if (signal.aborted) {
      budget?.checkDispatchDeadline(deadline);
      throw new ProviderError('cancelled');
    }
  } catch (error) {
    run.failure = error instanceof ProviderError ? error.kind : signal.aborted ? 'cancelled' : 'authentication';
    const stoppedAt = error instanceof ProviderError ? error.observedAt : Date.now();
    // A local probe limit before the task deadline is a readiness transport stop.
    run.localStop = run.failure === 'timeout' && stoppedAt < deadline ? 'transport' : localStopReason(run.failure);
    // Draining readiness cannot consume a launch task's remaining allowance.
    if (launch) budget?.finish(Math.min(stoppedAt, deadline));
    // Layout failures before the version probe still name the harness, as later checks do.
    const named = withHarness(error, 'Claude Code', run.harness?.version ?? null);
    run.detail = named instanceof ProviderError ? named.detail : null;
    return run;
  } finally {
    stopWatching?.();
  }
  if (Date.now() >= deadline) {
    run.failure = 'timeout';
    budget?.stopped('timeout', true);
    return run;
  }
  if (unscoped) emit({ kind: 'memory', failure: unscoped });
  let sawInit = false;
  const tools = new Set<string>();
  const retrievalIds = new Set<string>();
  const internalTools = new Map<string, string>();
  const commands = new Set<string>();
  const named = (capability: string) =>
    `Claude Code ${run.harness?.initializedVersion ?? run.harness?.version ?? 'version unavailable'}: missing or mismatched ${capability}`;
  const stop = (stated: FailureKind, capability?: string, local = true, awaitEnd = false) => {
    // #156 K4-6: a request refused for its length after the model produced output is the session out of room, not
    // its input: only a refusal before any model frame is the request's length.
    const reason: FailureKind = stated === 'input_too_large' && run.launch?.frames ? 'output_limit' : stated;
    if (local && run.localStop === 'none') run.localStop = localStopReason(reason);
    if (reason === 'unsupported_capability' && capability && !run.failure) run.detail ??= named(capability);
    run.failure ??= reason;
    budget?.stopped(reason);
    // #179 W8j: an error frame that ends the exchange is followed by the harness's own result frame, which carries
    // the usage. Any other stop, a policy's included, signals at once.
    if (awaitEnd) native.stopAfterStatement(reason, statedFailureDrain.ms);
    else native.stop(reason);
    emit({ kind: 'stop', reason });
  };
  /** HB33: the kind of a stated error, noting the cap on one response's output when it is what ends the session. */
  const ended = (error: unknown): FailureKind => {
    if (run.launch && !run.failure && isOutputCap(error)) run.launch.outputCapped = true;
    return classifyFailure(error);
  };
  const observeModel = (model: unknown) => {
    if (typeof model !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(model)) throw new ProviderError('invalid_output');
    run.identity = { ...run.identity, effectiveModel: model };
    emit({ kind: 'identity', identity: { ...run.identity } });
    if (model !== plan.modelId) stop('model_rollback');
  };
  const messages = new Map<string, Record<string, number | null>>();
  let streamMessage: string | null = null;
  /**
   * #67 H01: the go-v2 response the provider's safeguards stopped most recently, while the session may still
   * go on. Claude Code answers its model's refusal by continuing once with the refusal noted: a synthetic user
   * frame names the refused message and the harness sends a new request. So a refusal frame is not yet the end
   * of the session. It settles `refusal` only when the session ends with it still standing: the harness did not
   * continue, or the continuation was refused too.
   */
  let refused: { messageId: string | null; noticed: boolean } | null = null;
  /**
   * Records the refusal of the response `messageId` once, whichever of its two statements comes first: the
   * response's own `stop_reason: refusal` or the harness's `model_refusal_no_fallback` notice. The notice
   * also says the harness will not continue after it.
   */
  const refuse = (messageId: string | null, category: unknown, explanation: unknown, notice: boolean) => {
    if (refused && refused.messageId === messageId) {
      refused.noticed ||= notice;
      return;
    }
    recordRefusal(category, explanation);
    if (messageId !== null) refusedResponses.add(messageId);
    // #193: a response that completed before this one is output; one the provider refused is not.
    run.launch!.refusedBeforeOutput = [...responses].every((id) => refusedResponses.has(id));
    refused = { messageId, noticed: notice };
    if (stopOnSafetyRefusal(launch)) stop('refusal', undefined, false);
  };
  /**
   * #67 H01: Claude Code 2.1.321 ends a session whose last response was refused with `subtype: success`,
   * `is_error: true` and `stop_reason: refusal`. That pair is not a contradiction to refuse as invalid: the
   * session ended refused.
   */
  const recordRefusal = (category: unknown, explanation: unknown) => {
    const refusals = (run.launch!.refusals ??= []);
    if (refusals.length < launchRefusalLimit)
      refusals.push({
        category: refusalCategory(category),
        explanation: refusalExplanation(explanation),
        continued: false,
      });
  };
  /**
   * #193: the request IDs of refused requests, kept privately with the receipt. Claude Code names one on its
   * `model_refusal_no_fallback` notice and on the refused response's frames; a response the harness then continued past
   * is named by the synthetic user frame (`refused_message_id`), so the last response's request ID is held until then.
   */
  let lastResponse: { messageId: string; requestId: unknown } | null = null;
  /** #193: every response of the session so far, and those the provider refused, by message ID. */
  const responses = new Set<string>(),
    refusedResponses = new Set<string>();
  const noteRefusedRequest = (requestId: unknown) => {
    if (!run.launch || !providerRequestIdSchema.safeParse(requestId).success) return;
    const ids = (run.launch.refusalRequestIds ??= []);
    if (!ids.includes(requestId as string) && ids.length < launchRefusalLimit) ids.push(requestId as string);
  };
  const refusedEnd = (message: Record<string, any>) =>
    message.stop_reason === 'refusal' && message.subtype === 'success' && message.is_error === true;
  /**
   * K4: Claude Code ends a request the API refused for its length (`prompt_too_long`, before any model frame) with
   * `subtype: success` and `is_error: true` as well: the session ended refused, not contradictorily.
   */
  const lengthEnd = (message: Record<string, any>) =>
    message.terminal_reason === 'prompt_too_long' && message.subtype === 'success' && message.is_error === true;
  /**
   * K4: an invalid request the API refused before any model frame, whose wording this adapter does not recognize. The
   * harness ends the single exchange itself; its end reason then says whether the request was too long.
   */
  let pendingInvalid = false;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  const sum = (values: Record<string, any>[], key: string) => {
    const counts = values.map((value) => tokenCount(value[key]));
    return !counts.length || counts.some((value) => value === null)
      ? null
      : tokenCount(counts.reduce<number>((total, value) => total + value!, 0));
  };
  const lowerBound = (values: Record<string, any>[], key: string) =>
    values.reduce((total, value) => Math.min(Number.MAX_SAFE_INTEGER, total + (tokenCount(value[key]) ?? 0)), 0);
  const checkBudget = () => {
    const failure = budget?.check();
    if (failure) stop(failure);
  };
  const observeMessageUsage = (id: unknown, value: unknown) => {
    if (!budget) return;
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(id)) throw new ProviderError('invalid_output');
    const usage = record(value ?? {}),
      previous = messages.get(id) ?? {};
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens']) {
      const count = tokenCount(usage[key]);
      previous[key] = count === null ? (previous[key] ?? null) : Math.max(previous[key] ?? 0, count);
    }
    messages.set(id, previous);
    const values = [...messages.values()];
    budget.totals(
      {
        ...unavailableUsage(),
        inputTokens: sum(values, 'input_tokens'),
        outputTokens: sum(values, 'output_tokens'),
        cachedTokens: sum(values, 'cache_read_input_tokens'),
      },
      null,
      values.some((value) => value.output_tokens !== null) ? 'includes_reasoning' : 'unavailable',
      { outputTokens: lowerBound(values, 'output_tokens'), reasoningTokens: 0 }
    );
    checkBudget();
  };
  const observeTerminalCost = (message: Record<string, unknown>) => {
    const estimate = claudeCodeResultEstimate(message);
    if (estimate !== null) run.usage = { ...run.usage, claudeCodeListEstimateMicrousd: estimate };
  };
  const observeTerminal = (message: Record<string, any>) => {
    if (
      run.detail === 'model_not_found' &&
      message.session_id === request.executionId &&
      message.is_error === true &&
      message.api_error_status === 404
    )
      run.detail = 'HTTP 404 (model_not_found)';
    if (
      !sawInit ||
      !run.invoked ||
      run.terminal ||
      message.session_id !== request.executionId ||
      (message.is_error !== (message.subtype !== 'success') && !refusedEnd(message) && !lengthEnd(message))
    )
      throw new ProviderError('invalid_output');
    // Contradictory success/error frames stay raw evidence; never invent a failed subtype.
    run.terminal = boundNativeTerminal(run.identity, {
      harness: 'claude_code',
      event: 'result',
      status: message.subtype,
      observedAt: new Date().toISOString(),
      providerSessionId: message.session_id,
      providerRequestId: run.identity.requestId,
    });
  };
  run.localProcess = 'unknown';
  const args = claudeArgs(prepared, sandbox, outcomeBranches);
  const reachable = takesNotices(request);
  /** The client ended the harness itself after its terminal frame. */
  let endedHere = false;
  let lingering: NodeJS.Timeout | undefined;
  const policy = computation && process.platform === 'darwin' ? new ClaudePolicyCheck(args) : null;
  const native = new NativeProcess({
    binary,
    args: policy?.args ?? args,
    deferCapture: !!policy,
    ...(computation && { solveDirectory: prepared.directory, macBinding: locations?.macBinding }),
    ...(memoryLimitBytes && { memoryLimitBytes }),
    cwd,
    // Issue 28 B05: commands inherit the read-only budget status path (go-v1.6 computed solves only).
    env: {
      // #57 R3c: a go-v2 session keeps the harness's own transport retries (they are counted, and the wall
      // clock bounds them); only go-v1 runs with them switched off.
      ...(launch ? withoutRetryLimit(nativeCliEnvironment(env, temporary)) : nativeCliEnvironment(env, temporary)),
      // R1c: the harness's own structured-output retry spends the shared `repairs` allowance. The setting is the
      // number of invalid attempts that ends the session, so one more than the corrections granted.
      ...(launch ? { MAX_STRUCTURED_OUTPUT_RETRIES: String(launch.repairs + 1) } : {}),
      ...(computation && process.platform === 'darwin' ? { CLAUDE_CODE_TMPDIR: temporary } : {}),
      ...(computation && locations?.status ? { [budgetStatusVariable]: locations.status } : {}),
    },
    signal,
    timeoutMs: budget ? Math.max(1, deadline - Date.now()) : timeoutMs,
    capture: prepared.directory,
    json: true,
    ...(!!budget && compactProfile(budget.profile)
      ? {
          onDrainMessage: (value: unknown) => {
            if (policy && !run.invoked) return;
            const message = record(value);
            budget?.roundTrips?.observe(message);
            // Bounded teardown observes only terminal proof; no more model/tool processing.
            if (message.type === 'result') {
              observeTerminal(message);
              observeTerminalCost(message);
              // #179 W8j: the end a stated failure waited for has been read.
              native.stop();
            }
            // U1c: a usage report that follows the limit's error still states when the window resets.
            if (run.launch && message.type === 'rate_limit_event') {
              const reset = claudeUsageReset(message.rate_limit_info);
              if (reset) run.launch.usageResetsAt = reset;
              // A generic throttle followed by the provider's own rejected report is a stop at the usage limit;
              // any other failure keeps its cause.
              if (run.failure === 'rate_limited' && record(message.rate_limit_info).status === 'rejected') {
                run.failure = 'allowance_exhausted';
                // Say so at once, so no new work is admitted while the process drains; it is already stopping.
                emit({ kind: 'stop', reason: 'allowance_exhausted' });
              }
            }
            // R4: output that arrived while the process drained was still captured.
            if (run.launch && modelFrame(message)) run.launch.frames++;
            // (P1) So was a final answer: it is retained and read like any other, and nothing else in the
            // frame is acted on.
            if (run.launch && message.type === 'assistant' && !message.error) {
              const content = record(message.message ?? {}).content;
              for (const block of Array.isArray(content) ? content : [])
                if (block?.type === 'tool_use' && block.name === 'StructuredOutput') run.returned = block.input;
            } else if (run.launch && message.type === 'result' && message.structured_output !== undefined)
              run.returned = message.structured_output;
            else if (
              launch?.submitOnly &&
              message.type === 'result' &&
              run.returned === undefined &&
              typeof message.result === 'string'
            )
              run.returned = finalText(message.result);
          },
        }
      : {}),
    onMessage: (value) => {
      if (policy && !run.invoked) return policy.observe(value);
      const message = record(value);
      // Arrival time of every frame, before any check can stop processing (private measurement only).
      budget?.roundTrips?.observe(message);
      live.claude(message);
      if (message.session_id !== undefined && message.session_id !== request.executionId)
        throw new ProviderError('invalid_output');
      if (message.session_id === request.executionId) run.identity = { ...run.identity, sessionId: message.session_id };
      if (message.type === 'system' && message.subtype === 'init') {
        if (sawInit || (!!budget && compactProfile(budget.profile) && message.session_id !== request.executionId))
          throw new ProviderError('invalid_output');
        sawInit = true;
        if (message.effort !== undefined) {
          const effort = keySchema.safeParse(message.effort);
          // Raw capture retains malformed telemetry; durable identity must remain
          // readable so failure delivery and archive recovery can still proceed.
          if (!effort.success) {
            stop('invalid_output');
            return;
          }
          run.identity = {
            ...run.identity,
            effectiveEffort: effort.data,
          };
          if (message.effort !== plan.effort) stop('model_rollback');
        }
        observeModel(message.model);
        const offered = [
          'WebSearch',
          'WebFetch',
          'StructuredOutput',
          'EndConversation',
          ...(computation ? ['Bash'] : []),
          // R6: offered when the launch names the CH server. Its absence is not a failure: the final
          // envelope is then the output.
          ...(launch?.submit ? [claudeSubmitTool] : []),
        ];
        // A computation solve must actually be offered Bash, or it would run as a solve without computation.
        // #57 R3b: on a go-v2 execution a harness that lists tools this launch did not grant has not failed;
        // a granted tool that is missing has (the session would run without retrieval or computation), and
        // an ungranted tool actually called stops it where the call is seen.
        const granted = [
          ...(plan.capabilities.includes('retrieval') ? ['WebSearch', 'WebFetch'] : []),
          ...(computation ? ['Bash'] : []),
        ];
        if (
          !Array.isArray(message.tools) ||
          (launch
            ? granted.some((name) => !message.tools.includes(name))
            : message.tools.some((name: unknown) => !offered.includes(String(name))) ||
              (computation && !message.tools.includes('Bash')))
        )
          stop('unsupported_capability', 'init tool inventory');
        // Without safe mode (R6) the strict MCP configuration is what keeps every other server out: the
        // harness's own inventory must show none but the CH one.
        else if (
          launch?.submit &&
          message.mcp_servers !== undefined &&
          (!Array.isArray(message.mcp_servers) ||
            message.mcp_servers.some((server: unknown) => record(server).name !== submitServerName))
        )
          stop('unsupported_capability', 'init MCP server inventory');
      } else if (message.type === 'assistant') {
        if (!sawInit || run.completed) throw new ProviderError('invalid_output');
        // Native API failures can use a synthetic model identity. Classify the typed error
        // before inspecting a model name, without mistaking it for a replacement response.
        if (message.error) {
          // #67 H01: while a refusal stands, the harness states it once more as a synthetic error frame (Claude
          // Code 2.1.321: `invalid_request` from `<synthetic>`). It is the refused end, which the terminal frame
          // settles, not another failure. #193: its request ID is the refused request's.
          if (refused) noteRefusedRequest(message.request_id);
          else {
            // K4: Claude Code states a request refused for its length in the synthetic frame's text, and in the end
            // reason of the result frame that follows. Only a refusal before any model frame is the request's length.
            const before = !run.launch?.frames;
            // #156 K4-6: the same refusal after model output is the session out of room, not a missing capability.
            const failure = promptTooLong(message)
              ? before
                ? 'input_too_large'
                : 'output_limit'
              : ended(message.error);
            // #156 K4-6: after output too, the harness's end reason names a length refusal whatever the words.
            if (
              run.launch &&
              !run.failure &&
              failure === 'unsupported_capability' &&
              message.error === 'invalid_request' &&
              message.is_api_error_message === true
            ) {
              pendingInvalid = true;
              // A harness that writes no end soon after is stopped: the refused request is the cause, as before.
              pendingTimer = setTimeout(() => {
                if (pendingInvalid && !run.failure && !run.completed) stop('unsupported_capability', undefined, false);
              }, invalidRequestDrain.ms);
              pendingTimer.unref?.();
              return;
            }
            const error =
              typeof message.error === 'object' && !Array.isArray(message.error) ? record(message.error) : null;
            if (
              !run.failure &&
              failure === 'unsupported_capability' &&
              (message.error === 'model_not_found' || error?.code === 'model_not_found')
            ) {
              // Display only observed typed facts, without copying the provider's message.
              const status =
                message.api_error_status ?? error?.status ?? error?.statusCode ?? message.status ?? message.statusCode;
              run.detail = status === 404 ? 'HTTP 404 (model_not_found)' : 'model_not_found';
            }
            stop(failure, undefined, false, !(failure === 'refusal' && stopOnSafetyRefusal(launch)));
          }
          return;
        }
        // R4: a model frame is provider output; a synthetic API-error frame above is not.
        if (run.launch) run.launch.frames++;
        if (message.parent_tool_use_id) {
          stop('unsupported_capability', 'no-subagent control');
          return;
        }
        const assistant = record(message.message);
        // #193: the response a later refusal notice or synthetic user frame may name, and a refused one's request.
        if (typeof assistant.id === 'string') {
          lastResponse = { messageId: assistant.id, requestId: message.request_id };
          responses.add(assistant.id);
          if (assistant.stop_reason === 'refusal') refusedResponses.add(assistant.id);
        }
        if (assistant.stop_reason === 'refusal' || (refused !== null && refused.messageId === assistant.id))
          noteRefusedRequest(message.request_id);
        // A usage cutoff can stop processing this frame. Retain complete research
        // already inside it without consuming any later frames or weakening the stop.
        if (budget && Array.isArray(assistant.content))
          for (const block of assistant.content)
            if (
              block?.type === 'tool_use' &&
              block.name === 'StructuredOutput' &&
              typeof block.id === 'string' &&
              /^[A-Za-z0-9._:-]{1,200}$/.test(block.id)
            )
              try {
                // A go-v2 value stays as returned; it is read once, where the receipt is built.
                const read = parseAnyResearch(request, block.input);
                run.returned = launch ? block.input : read;
              } catch {
                // Invalid bytes stay in the capture; they cannot replace useful research.
              }
        observeMessageUsage(assistant.id, assistant.usage);
        observeModel(assistant.model);
        if (run.failure) return;
        if (typeof assistant.id === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(assistant.id)) {
          run.identity = { ...run.identity, requestId: assistant.id };
          emit({ kind: 'identity', identity: { ...run.identity } });
        }
        if (!Array.isArray(assistant.content)) throw new ProviderError('invalid_output');
        if (assistant.content.length && typeof assistant.id === 'string') budget?.notices?.answered(assistant.id);
        for (const block of assistant.content)
          if (block.type === 'tool_use') {
            if (typeof block.id !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(block.id))
              throw new ProviderError('invalid_output');
            // R6: a `submit` call is an output attempt, like the final envelope. Its verdict and its value
            // are the server's own record, read when the process has ended; here it is only told apart from
            // an ungranted tool. Its result frame is skipped with the other output-only tools.
            if (
              launch?.submit &&
              (block.name === claudeSubmitTool ||
                (launch.statementCheck && block.name === 'mcp__ch__check_statement') ||
                (launch.context.declaredStatus && block.name === claudeStatusTool))
            ) {
              if (tools.has(block.id) || commands.has(block.id)) throw new ProviderError('invalid_output');
              const previous = internalTools.get(block.id);
              if (previous && previous !== block.name) throw new ProviderError('invalid_output');
              internalTools.set(block.id, block.name);
              if (block.name !== claudeStatusTool) budget?.notices?.worked();
              // Like the other output-only tools it is an internal call of the all-tool count, as the raw
              // `exec` call that carries it is on Codex.
              budget?.start(block.id, 'internal');
              checkBudget();
              if (run.failure) return;
              continue;
            }
            if (['StructuredOutput', 'EndConversation'].includes(block.name)) {
              if (tools.has(block.id)) throw new ProviderError('invalid_output');
              const previous = internalTools.get(block.id);
              if (previous && previous !== block.name) throw new ProviderError('invalid_output');
              internalTools.set(block.id, block.name);
              if (block.name === 'StructuredOutput') {
                budget?.notices?.worked();
                run.returned = block.input;
                // Each further attempt is one harness retry of an invalid output (R1c).
                structured.add(block.id);
                if (run.launch) run.launch.structuredCalls = structured.size;
              }
              // Output-only native tools do not retrieve, but still consume the
              // profile's all-tool allowance. Repeated frames retain the same ID.
              budget?.start(block.id, 'internal');
              checkBudget();
              if (run.failure) return;
              continue;
            }
            if (block.name === 'Bash') {
              // Sandboxed commands have their own budget kind; they are not tool or retrieval calls.
              if (!computation) {
                stop('unsupported_capability', 'command execution for this role');
                return;
              }
              if (internalTools.has(block.id) || tools.has(block.id)) throw new ProviderError('invalid_output');
              commands.add(block.id);
              // Claude Code does not report each command's working directory. Invalid model args
              // remain a private evidence gap while the native validation result and turn continue.
              const command = typeof block.input?.command === 'string' ? block.input.command : '';
              budget!.startCommand(block.id, 'command', typeof block.input?.command === 'string' ? command : null);
              budget!.computation!.start(block.id, command, null);
              checkBudget();
              if (run.failure) return;
              budget!.notices?.deliver();
              continue;
            }
            if (!plan.capabilities.includes('retrieval') || !['WebSearch', 'WebFetch'].includes(block.name)) {
              stop(
                'unsupported_capability',
                // Fixed labels only: provider-supplied names stay in private evidence.
                ['WebSearch', 'WebFetch'].includes(block.name)
                  ? 'retrieval capability for this role'
                  : 'native tool surface (unexpected tool; see private capture)'
              );
              return;
            }
            if (internalTools.has(block.id)) throw new ProviderError('invalid_output');
            // Client-go S: a menu scout's retrievals are bounded by its task's allowance, in the harness.
            let beyond = false;
            if (!tools.has(block.id) && !retrievalIds.has(block.id)) {
              retrievalIds.add(block.id);
              beyond = beyondRetrievalAllowance(request, retrievalIds.size);
            }
            run.retrieval.start(block.id, block.name);
            if (budget) budget.start(block.id, block.name === 'WebSearch' ? 'search' : 'fetch');
            // #156 (go-v2.25 1): the call that crosses the allowance was made, so it is counted above before the
            // session stops.
            if (beyond) {
              // Named in the observed tools too, so the receipt names the tool its counters report.
              if (!tools.has(block.id)) {
                tools.add(block.id);
                if (tools.size <= providerLimits.toolCalls) run.tools.push(block.name);
              }
              stop('unsupported_capability', 'retrieval beyond the scout’s allowance');
              return;
            }
            if (budget) {
              checkBudget();
              if (run.failure) return;
              budget.notices?.deliver();
            }
            if (!tools.has(block.id)) {
              tools.add(block.id);
              // Keep the contract-bound summary within the admitted call budget.
              // The overflowing event is still retained in the private raw capture.
              // go-v2 subscription routes observe the tool count (#57 R2); the summary keeps its bound either way.
              if (tools.size > providerLimits.toolCalls) {
                if (!budget?.observes) {
                  stop('tool_limit');
                  return;
                }
              } else run.tools.push(block.name);
            }
            emit({ kind: 'activity', activity: 'retrieval', toolCalls: tools.size });
          } else if (block?.type === 'text' && typeof block.text === 'string')
            // A solve's pre-attempt checkpoint is stated in assistant text, in order with its tool calls.
            // Claude Code sends one frame per content block; the blocks of one message share its id.
            budget?.assistantText(block.text, typeof assistant.id === 'string' ? assistant.id : '');
          // #57 R3a: a content block type this adapter does not know.
          else if (run.launch && !['text', 'thinking', 'redacted_thinking'].includes(block?.type))
            run.launch.unknownFrames = (run.launch.unknownFrames ?? 0) + 1;
      } else if (message.type === 'user') {
        if (!sawInit || run.completed || message.parent_tool_use_id || message.session_id !== request.executionId)
          throw new ProviderError('invalid_output');
        const user = record(message.message);
        if (user.role !== 'user') throw new ProviderError('invalid_output');
        // #193: the response the harness names as refused, whether or not it continues after it.
        if (message.isSynthetic === true && typeof message.refused_message_id === 'string')
          refusedResponses.add(message.refused_message_id);
        if (
          message.isSynthetic === true &&
          typeof message.refused_message_id === 'string' &&
          lastResponse?.messageId === message.refused_message_id
        )
          noteRefusedRequest(lastResponse.requestId);
        // #67 H01: the harness continues after the refused response it names; the refusal no longer stands.
        if (
          refused &&
          message.isSynthetic === true &&
          // A harness that said it will not go on has nothing to continue.
          !refused.noticed &&
          typeof message.refused_message_id === 'string' &&
          message.refused_message_id === refused.messageId
        ) {
          const last = run.launch?.refusals?.at(-1);
          if (last) last.continued = true;
          refused = null;
        }
        if (!Array.isArray(user.content)) return;
        for (const block of user.content) {
          if (block.type !== 'tool_result') continue;
          budget?.notices?.toolResult();
          // An accepted output is final: nothing more is said to the session.
          if (internalTools.get(block.tool_use_id) === claudeSubmitTool && block.is_error !== true)
            budget?.notices?.close();
          // R6: the first `submit` result that is not an error fixes whether the retrieval evidence was
          // complete when the output was accepted; what the session starts afterwards cannot take it away.
          if (
            run.launch &&
            internalTools.get(block.tool_use_id) === claudeSubmitTool &&
            block.is_error !== true &&
            run.launch.evidencedAtAcceptance === undefined
          ) {
            const missing = run.retrieval.missing(request);
            run.launch.evidencedAtAcceptance = !missing;
            if (missing) run.launch.evidenceFailure = { kind: missing.kind, detail: missing.detail };
          }
          if (internalTools.get(block.tool_use_id) === claudeStatusTool && block.is_error !== true)
            live.status(block.content);
          if (internalTools.has(block.tool_use_id)) continue;
          if (block.is_error !== undefined && typeof block.is_error !== 'boolean')
            throw new ProviderError('invalid_output');
          if (commands.has(block.tool_use_id)) {
            budget?.completeCommand(block.tool_use_id, block.is_error !== true);
            const result = parseClaudeBashResult(block.content, block.is_error === true);
            budget?.computation?.record(block.tool_use_id, result.output, {
              exitCode: result.exitCode,
              finished: true,
              truncated: result.truncated,
            });
            // The sandbox starts lazily: a refused start appears only as the command's failed result,
            // which begins with Claude Code's own message (a command's output never comes first there).
            const text =
              typeof block.content === 'string'
                ? block.content
                : Array.isArray(block.content) && typeof block.content[0]?.text === 'string'
                  ? block.content[0].text
                  : '';
            if (block.is_error === true && /^Sandbox is required but failed to initialize/.test(text.trimStart())) {
              stop('unsupported_capability', 'native sandbox startup (Claude Code)');
              return;
            }
            checkBudget();
            if (run.failure) return;
            continue;
          }
          run.retrieval.complete(block.tool_use_id, block.is_error === true);
          budget?.complete(block.tool_use_id, block.is_error === true);
        }
      } else if (message.type === 'result') {
        if (!sawInit || run.completed || run.terminal) throw new ProviderError('invalid_output');
        // K4: the harness ends a request refused for its length `prompt_too_long`, before any model frame: the cause,
        // whatever the synthetic frame before it said. Any other end of a pending invalid request is that request.
        // Only a terminal bound to this session names the cause.
        if (lengthEnd(message) && message.session_id === request.executionId)
          stop(run.launch?.frames ? 'output_limit' : 'input_too_large', undefined, false);
        else if (pendingInvalid) stop('unsupported_capability', undefined, false);
        clearTimeout(pendingTimer);
        if (!!budget && compactProfile(budget.profile)) observeTerminal(message);
        budget?.finish();
        if (run.launch) {
          run.launch.requests = messages.size;
          if (typeof message.subtype === 'string' && /^[a-z0-9_]{1,100}$/.test(message.subtype))
            run.launch.terminalStatus = message.subtype;
          // #67 H01: the session ended with a refusal standing, or the harness says it ended refused, and there
          // is no answer: it ended refused, whatever the terminal status says of it.
          if (
            (refused || message.stop_reason === 'refusal') &&
            !(
              message.subtype === 'success' &&
              message.is_error === false &&
              (message.structured_output !== undefined || run.returned !== undefined)
            )
          )
            stop('refusal', undefined, false);
          // R1b: the harness's terminal status names the cause before any aggregate usage is consulted. A refused
          // end has been stopped once, as a refusal: no second stop is reported for the same frame.
          else if (!(message.subtype === 'success' && message.is_error === false))
            stop(ended(message), undefined, false);
        }
        // Keep received research even when the final model-usage report exposes a replacement.
        if (message.structured_output !== undefined) run.returned = message.structured_output;
        // Client-go S (L1): a submit task runs without a final schema, so its final text is the fallback answer when
        // the tool accepted nothing, read as Codex's final message is. An accepted submission still takes precedence.
        else if (launch?.submitOnly && run.returned === undefined && typeof message.result === 'string')
          run.returned = finalText(message.result);
        // Aggregate accounting includes native helpers/internal calls. Only the main response
        // and explicit fallback events identify a solver change; retain accounting separately.
        if (message.modelUsage) run.usage = archivalUsage(record(message.modelUsage));
        observeTerminalCost(message);
        if (budget) {
          const values = Object.values(record(message.modelUsage ?? {})).map(record);
          const finalUsage = record(message.usage ?? {});
          budget.totals(
            {
              ...unavailableUsage(),
              inputTokens: sum(values, 'inputTokens'),
              outputTokens: sum(values, 'outputTokens'),
              cachedTokens: sum(values, 'cacheReadInputTokens'),
            },
            sum(values, 'thinkingTokens'),
            values.length ? 'includes_reasoning' : 'unavailable',
            {
              // These overlapping reports are not additive. A final aggregate can
              // still prove an overrun when per-model or streamed usage is absent.
              outputTokens: Math.max(lowerBound(values, 'outputTokens'), tokenCount(finalUsage.output_tokens) ?? 0),
              reasoningTokens: lowerBound(values, 'thinkingTokens'),
            }
          );
          checkBudget();
        }
        run.completed = message.subtype === 'success' && message.is_error === false;
        if (!run.completed && !run.launch)
          stop(message.stop_reason === 'refusal' ? 'refusal' : classifyFailure(message), undefined, false);
        // #147: the input was open for notices. When none was sent, the harness ends by itself once its input does. One
        // it still holds would start another turn, which nobody asked for, and `read` is only inferred from the order of
        // the frames: a session that was told anything is ended here.
        if (reachable && !run.failure) {
          const end = () => {
            endedHere = true;
            native.finishTurn(true);
          };
          if (budget?.notices?.spoken) end();
          else {
            native.endInput();
            // A harness that stays although its input ended must not hold the finished answer until the deadline.
            lingering = setTimeout(end, inputEndDrain.ms);
          }
        }
      } else if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback') {
        // The harness will not go on after this refusal: the session ends refused. #67 H01: on a go-v2 execution
        // the harness is left to end it, because Claude Code writes this notice before the refused response's own
        // frames and its terminal frame, which is the evidence of that end (the result branch settles it, and an
        // exit without one is settled after the process ends). The wall clock still bounds it.
        if (!run.launch) stop('refusal');
        else {
          noteRefusedRequest(message.request_id);
          refuse(streamMessage, message.api_refusal_category, message.api_refusal_explanation, true);
          // #147: a harness whose input stays open could otherwise wait for more of it.
          budget?.notices?.close();
          if (reachable) native.endInput();
        }
      } else if (message.type === 'system' && message.subtype === 'model_refusal_fallback') {
        observeModel(message.fallback_model);
        stop('model_rollback');
      } else if (message.type === 'system' && message.subtype === 'api_retry') {
        // #57 R3c: on a go-v2 execution the harness's own retries are observed. The wall clock bounds them,
        // and a failure that ends the session arrives as one.
        if (stopOnSafetyRefusal(launch) && classifyFailure(message.error) === 'refusal')
          stop('refusal', undefined, false);
        else if (run.launch) {
          run.launch.transportRetries = (run.launch.transportRetries ?? 0) + 1;
          emit({ kind: 'activity', activity: 'retrying', toolCalls: tools.size });
        } else stop(classifyFailure(message.error), undefined, false);
      } else if (message.type === 'system' && /model.*(switch|fallback|rollback)|safety/.test(String(message.subtype)))
        stop('model_rollback');
      else if (message.type === 'rate_limit_event') {
        // U1c: when a rejected window resets, kept for `ch resume`; an allowed report stops nothing.
        const reset = claudeUsageReset(message.rate_limit_info);
        if (run.launch && reset) run.launch.usageResetsAt = reset;
        if (record(message.rate_limit_info).status === 'rejected') stop('allowance_exhausted');
      } else if (message.type === 'error') {
        // #179 W8j: a standalone error frame is followed by the harness's own result frame, as an assistant one is.
        const failure = ended(message);
        stop(failure, undefined, false, !(failure === 'refusal' && stopOnSafetyRefusal(launch)));
      } else if (message.type === 'stream_event') {
        // R4: a streamed model event is provider output, like a complete assistant frame.
        if (run.launch && modelFrame(message)) run.launch.frames++;
        const event = record(message.event);
        if (event.type === 'message_start' && event.message?.model) observeModel(event.message.model);
        if (event.type === 'message_start') {
          // A started response is no output yet: its assistant frame or its refusal names it (go-v2.69 `beforeOutput`).
          streamMessage = typeof event.message?.id === 'string' ? event.message.id : null;
          observeMessageUsage(streamMessage, event.message?.usage);
        } else if (event.type === 'message_delta') observeMessageUsage(streamMessage, event.usage);
        else if (event.type === 'message_stop') streamMessage = null;
        if (event.type === 'message_delta' && event.delta?.stop_reason === 'refusal') {
          if (!run.launch) stop('refusal');
          else {
            // The details are diagnostics only: a shape this adapter does not know is the same refusal without them.
            const details = event.delta.stop_details;
            const known = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
            // #193: the refused response's request, when its frame has come.
            if (streamMessage !== null && lastResponse?.messageId === streamMessage)
              noteRefusedRequest(lastResponse.requestId);
            refuse(streamMessage, known.category, known.explanation, false);
            // The harness may still continue once by itself. Nothing more is said to it, so its input ends here.
            budget?.notices?.close();
            if (reachable) native.endInput();
          }
        }
      } else if (
        run.launch &&
        !(message.type === 'rate_limit_event' || (message.type === 'system' && knownSubtypes.includes(message.subtype)))
      )
        // #57 R3a: a frame type or system subtype this adapter does not know: in the capture, counted, skipped.
        run.launch.unknownFrames = (run.launch.unknownFrames ?? 0) + 1;
    },
  });
  attach(native);
  // Keep the caller's stop time through the private handshake in the process
  // that will receive the prompt. Its teardown can cross the task deadline.
  let lateInterrupt = false;
  const cancelBeforePrompt = () => {
    if (native.failure !== 'cancelled') return;
    const now = Date.now();
    lateInterrupt = now >= deadline;
    if (lateInterrupt) budget?.stopped('timeout', true);
    else budget?.finish(now);
  };
  if (budget) signal.addEventListener('abort', cancelBeforePrompt, { once: true });
  try {
    await native.ready;
    // Durable harness provenance (and any other pending notification) must settle before the
    // prompt is written, so a persistence failure stays a pre-execution rejection.
    await flushEvents?.();
    signal.throwIfAborted();
    let prompt = request.user;
    if (policy) {
      await policy.verify(native, deadline);
      await native.beginCapture();
      prompt = policy.userFrame(request.user);
    }
    signal.throwIfAborted();
    budget?.checkDispatchDeadline(deadline);
    if (reachable) {
      native.write(policy ? prompt : claudeUserFrame(prompt));
      budget?.notices?.open((text, taken) => native.offer(claudeUserFrame(text), taken));
    } else native.end(prompt);
    signal.removeEventListener('abort', cancelBeforePrompt);
    run.invoked = true; // A synchronous stopped-process refusal submitted no input.
    if (budget) budget.providerSubmission = 'submitted'; // Enables monitoring while the native run is active.
    await native.done.finally(() => {
      clearTimeout(pendingTimer);
      clearTimeout(lingering);
    });
    // A nonzero exit after input was written stays uncertain even without an init frame:
    // missing frames are not affirmative evidence that no provider call occurred.
    if (native.failure) {
      if (!run.failure) run.localStop = localStopReason(native.failure);
      run.failure ??= native.failure;
    }
    // #67 H01: the harness ended with a refusal standing and no terminal frame: it ended refused.
    if (refused && !run.failure && !run.completed) run.failure = 'refusal';
    // K4: an invalid request the harness ended without a terminal frame is that invalid request.
    if (pendingInvalid && !run.failure && !run.completed) run.failure = 'unsupported_capability';
    if (native.exitCode !== 0 && !run.failure && !endedHere) {
      run.failure = 'transport';
      run.localStop = 'transport';
    }
    if (native.failure === 'missing_binary') {
      // A definite spawn failure means no native executable received the buffered input.
      run.invoked = false;
      if (budget) budget.providerSubmission = 'not_submitted';
    }
  } catch (error) {
    // The native clock or interrupt may already have stopped the process while
    // we were awaiting a distinct durable event. Keep its first observed cause.
    const failure =
      (lateInterrupt ? 'timeout' : native.failure) ??
      (error instanceof ProviderError ? error.kind : signal.aborted ? 'cancelled' : 'transport');
    if (!run.failure) run.localStop = localStopReason(failure);
    if (
      !run.failure &&
      failure === 'unsupported_capability' &&
      error instanceof ProviderError &&
      error.kind === failure
    ) {
      const named = withHarness(error, 'Claude Code', run.harness?.version ?? null);
      if (named instanceof ProviderError) run.detail = named.detail;
    }
    run.failure ??= failure;
    if (!run.invoked)
      budget?.finish(
        Math.min(native.stoppedAt ?? (error instanceof ProviderError ? error.observedAt : Date.now()), deadline)
      );
  } finally {
    signal.removeEventListener('abort', cancelBeforePrompt);
    live.close();
    native.stop();
    await native.done;
    run.localProcess = native.localProcessStopped ? 'stopped' : 'unknown';
    if (native.deadlineExpired && run.failure === 'timeout' && !run.completed) budget?.stopped('timeout', true);
  }
  return run;
}

/**
 * K4: Claude Code's synthetic API-error frame for a request above the model's context (`invalid_request`, "Prompt is
 * too long · the request is ~N tokens (limit M)…"). The result frame that follows ends `prompt_too_long`.
 */
/**
 * K4: how long the adapter waits, after an invalid request it does not recognize, for the harness's own end of the
 * exchange (which names a length refusal) before it stops the harness itself. Tests shorten it.
 */
export const invalidRequestDrain = { ms: 15_000 };
/** #147: how long a harness may take to end once its terminal frame is read and its input closed. Tests shorten it. */
export const inputEndDrain = { ms: 15_000 };
function promptTooLong(message: Record<string, any>): boolean {
  if (message.error !== 'invalid_request' || !message.is_api_error_message) return false;
  const content = message.message?.content;
  const first = Array.isArray(content) ? content[0] : null;
  return typeof first?.text === 'string' && /^Prompt is too long\b/.test(first.text);
}
