import { checkScratchCompiler, proofSandboxFailure } from '../launch/verification-scratch.ts';
import {
  memoryScopeAvailable,
  memoryScopeFailure,
  sessionMemoryBytes,
  untilAborted,
  type MemoryScopeFailure,
} from './memory-scope.ts';
import type { VerificationToolchain } from '../launch/verification-toolchain.ts';
import { boundNativeTerminal, localStopReason, type NativeControl } from './native-control.ts';
// Qualified official Codex app-server versions, stdio JSON-RPC. Native tokens remain native-owned.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexCredits, type PaidCredits } from './paid-credits.ts';
import { canonicalTransportJson, keySchema } from '@coldharvest/contracts/go-v1';
import { submitServerCommand, submitServerName } from '../launch/submit.ts';
import {
  NativeProcess,
  type MacSolveBinding,
  nativeEnvironment,
  nativeCliEnvironment,
  probe,
  resolveExecutable,
  statedFailureDrain,
} from './process.ts';
import { NativeRetrieval } from './native-retrieval.ts';
import {
  codexRuntimeControlsFor,
  codexUsesBuiltInWeb,
  codexWebCount,
  codexWebKind,
  hasCodexRuntimeControls,
  type CodexWebKind,
} from './codex-runtime.ts';
import {
  checkCodexSandbox,
  checkMacSolveJob,
  withMacProbeJob,
  checkSandboxReadback,
  checkShellEnvironment,
  disabledDesktopLists,
  codexDesktopCommandEnvironment,
  codexCommandEnvironment,
  codexComputationControlsFor,
  codexProofControls,
  codexSolvePermissionProfile,
  hasCodexComputationControls,
  isCodexComputation,
  prepareCodexRunIndex,
  resolveCodexControls,
  tomlValue,
  sandboxRuntimeRoot,
  sandboxTemporary,
  sandboxWorkDirectory,
  type SandboxLocations,
} from './codex-sandbox.ts';
import { parseCodexExecOutput, sandboxProfileSha256, scratchToken } from './computation.ts';
import { budgetStatusRoot } from './budget-status.ts';
// Code-mode outputs are content arrays; keep only their text.
const codexOutputText = (output: unknown): string =>
  Array.isArray(output)
    ? output
        .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
        .join('')
    : '';
import { profileComputation, tokenCount, unavailableUsage, type ProfileBudget } from './profile-budget.ts';
import {
  codexUsageReset,
  archivalUsage,
  capabilityError,
  harnessVersionPattern,
  withHarness,
  ProviderError,
  classifyFailure,
  isOutputCap,
  codexTurnInputChars,
  outputSchema,
  providerLimits,
  type PreparedExecution,
  type AnyRequest,
  type ExecutionRequest,
  beyondRetrievalAllowance,
  launchOf,
  stopOnSafetyRefusal,
  type ExecutionIdentity,
  type ProviderEvent,
  type FailureKind,
  type ModelPlan,
  type HarnessProvenance,
  type LaunchRefusal,
  takesNotices,
} from './types.ts';
import { LiveProgressObserver } from './live-progress.ts';
import { packageVersion } from '../context.ts';

import { compactProfile } from './profile-format.ts';

// Read once, as the CLI reads its own version at startup: an in-place upgrade during a run does not change it.
let startupVersion: string | undefined;
const clientVersion = () => (startupVersion ??= packageVersion());

// Any installed Codex may run. The version is provenance; behaviour checks below
// (config readback, catalog, thread echo, event surface) are what protect a task.
export const isCodexVersion = (value: string): boolean => harnessVersionPattern.test(value);
function parseVersion(output: string): string {
  const match = /^codex-cli (\S+)$/.exec(output.trim());
  if (!match || !isCodexVersion(match[1]!)) throw capabilityError('Codex', 'recognizable version output', null);
  return match[1]!;
}
/** The installed Codex CLI version, from `--version` output. */
export const codexVersionOf = parseVersion;
// Both 0.172 and 0.173 can apply a participant's enabled alias after the canonical CLI override.
const legacyFeatureAliases = ['memory_tool', 'request_permissions'] as const;
// The first-party Responses endpoint accepts the participant's key from the native CLI environment.
const paidProvider = 'coldharvest_openai';
const paidControls = {
  model_provider: paidProvider,
  forced_login_method: 'api',
  [`model_providers.${paidProvider}.name`]: 'OpenAI',
  [`model_providers.${paidProvider}.base_url`]: 'https://api.openai.com/v1',
  [`model_providers.${paidProvider}.wire_api`]: 'responses',
  [`model_providers.${paidProvider}.env_key`]: 'OPENAI_API_KEY',
  [`model_providers.${paidProvider}.supports_standalone_web_search`]: true,
};
function checkAccount(account: Record<string, any>, mode: string) {
  if (mode === 'api_key' ? account.requiresOpenaiAuth !== false : account.account?.type !== 'chatgpt')
    throw new ProviderError('authentication');
}
const switches: Record<string, unknown> = {
  model_provider: 'openai',
  forced_login_method: 'chatgpt',
  check_for_update_on_startup: false,
  'analytics.enabled': false,
  'otel.exporter': 'none',
  'otel.trace_exporter': 'none',
  'otel.metrics_exporter': 'none',
  'otel.log_user_prompt': false,
  'otel.log_agent_responses': false,
  'otel.log_guardian_assessments': false,
  approval_policy: 'never',
  sandbox_mode: 'read-only',
  project_doc_max_bytes: 0,
  developer_instructions: '',
  notify: [],
  include_environment_context: false,
  include_environment_context_time: false,
  include_apps_instructions: false,
  include_collaboration_mode_instructions: false,
  'skills.include_instructions': false,
  'skills.bundled.enabled': false,
  'features.hooks': false,
  'features.plugin_hooks': false,
  'features.memories': false,
  'features.multi_agent': false,
  'features.multi_agent_mode': false,
  'features.multi_agent_v2.enabled': false,
  'features.code_mode.enabled': false,
  'features.unified_exec': false,
  'features.apps': false,
  'features.plugins': false,
  'features.remote_plugin': false,
  'features.skip_host_skill_discovery': true,
  'features.skill_search': false,
  'features.shell_tool': false,
  'features.js_repl': false,
  'features.js_repl_tools_only': false,
  'features.skill_mcp_dependency_install': false,
  'features.exec_permission_approvals': false,
  'features.personality': false,
  'features.apply_patch_freeform': false,
  'features.view_image': false,
  'features.image_generation': false,
  'features.browser_use': false,
  'features.browser_use_external': false,
  'features.in_app_browser': false,
  'features.remote_control': false,
  'features.computer_use': false,
  'features.shell_snapshot': false,
  'features.unbounded_connection_retries': false,
};
// A computation-enabled solve replaces the read-only sandbox mode with its named permission profile
// (Codex refuses both together) and turns on only the native shell. No login shell runs, and
// commands inherit only the core variables of the already reduced native environment plus the
// client's fixed compile-cache switch (issue 28 B04), which config readback must echo exactly.
const computationSwitches: Record<string, unknown> = {
  ...Object.fromEntries(Object.entries(switches).filter(([key]) => key !== 'sandbox_mode')),
  'features.shell_tool': true,
  allow_login_shell: false,
  'shell_environment_policy.inherit': 'core',
  'shell_environment_policy.set': codexCommandEnvironment,
};
/** The model whose runtime controls a launch carries, and the controls its input was prepared with, if any. */
type CodexRuntime = { modelId: string; prepared?: Readonly<Record<string, unknown>> };
// Effective-config expectations for one launch: fixed switches plus any profile runtime controls.
// The permission profile itself is compared separately, exactly, after its paths are resolved.
function expectedControls(computation: boolean, runtime: false | CodexRuntime): Record<string, unknown> {
  const base = computation ? computationSwitches : switches;
  if (!runtime) return base;
  const profile = computation
    ? { ...codexRuntimeControlsFor(runtime.modelId, runtime.prepared), ...codexComputationControlsFor(runtime.modelId) }
    : codexRuntimeControlsFor(runtime.modelId, runtime.prepared);
  return {
    ...base,
    ...Object.fromEntries(
      Object.entries(profile).filter(([key]) => key !== 'default_permissions' && !key.startsWith('permissions.'))
    ),
  };
}
export function codexConfigArgs(controls: Readonly<Record<string, unknown>>, retrieval: boolean): string[] {
  const config: Record<string, unknown> = {
    ...(isCodexComputation(controls) ? computationSwitches : switches),
    web_search: retrieval ? 'live' : 'disabled',
    ...controls,
  };
  return Object.keys(config)
    .sort()
    .flatMap((key) => ['-c', `${key}=${tomlValue(config[key])}`]);
}
/**
 * R6 (#50 S0): the launch configuration that offers the CH-owned `submit` tool. The tool is pre-approved by
 * name because `approval_policy` stays `never`; without it the call fails inside the harness.
 */
const statementToolTimeoutSeconds = 330; // Five-minute Lean build plus MCP response and cleanup.
export function codexSubmitControls(
  server: { command: string; args: string[] },
  status = false,
  statementCheck = false
): Record<string, unknown> {
  return {
    [`mcp_servers.${submitServerName}.command`]: server.command,
    [`mcp_servers.${submitServerName}.args`]: server.args,
    [`mcp_servers.${submitServerName}.tools.submit.approval_mode`]: 'approve',
    ...(statementCheck
      ? {
          [`mcp_servers.${submitServerName}.tool_timeout_sec`]: statementToolTimeoutSeconds,
          [`mcp_servers.${submitServerName}.tools.check_statement.approval_mode`]: 'approve',
        }
      : {}),
    ...(status ? { [`mcp_servers.${submitServerName}.tools.status.approval_mode`]: 'approve' } : {}),
  };
}
export function codexArgs(controls: Readonly<Record<string, unknown>>, retrieval: boolean): string[] {
  return ['app-server', '--stdio', ...codexConfigArgs(controls, retrieval)];
}
export function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('invalid_output');
  return value as Record<string, any>;
}
function nativeId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(value)) throw new ProviderError('invalid_output');
  return value;
}
class RpcResponseError extends ProviderError {
  readonly rejectedRequest: boolean;
  /** The app-server refused the turn's text for its length (`input_too_large`), not for its interface. */
  readonly inputTooLarge: boolean;
  /** This app-server has no such method: an older one, which is no failure of the account or the network. */
  readonly unknownMethod: boolean;
  constructor(error: Record<string, any>, method: string) {
    // Invalid request/params or an unknown method (-32601, e.g. an older app-server) is a
    // definitive rejection of an unsupported interface, never a network uncertainty.
    const kind = classifyFailure(error);
    const rejectedRequest =
      kind !== 'refusal' && (error.code === -32600 || error.code === -32602 || error.code === -32601);
    super(rejectedRequest ? 'unsupported_capability' : kind, rejectedRequest ? `app-server ${method}` : null);
    this.rejectedRequest = rejectedRequest;
    this.unknownMethod =
      error.code === -32601 || (error.code === -32600 && /unknown (?:variant|method)/iu.test(String(error.message)));
    this.inputTooLarge = error.code === -32602 && error.data?.input_error_code === 'input_too_large';
  }
}
const unreadLimits = Symbol('unread limits');
/**
 * What the account's plan has left. Null from a Codex without the method: its reports while it runs still stop the
 * step. `unreadLimits` when it has the method and three tries gave no answer: the plan may be used up, so the caller
 * holds the step.
 */
async function accountLimits(request: () => Promise<unknown>): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const reply = await Promise.race([
      request().catch((error: unknown) => {
        if (!(error instanceof RpcResponseError)) throw error;
        return error.unknownMethod ? null : unreadLimits;
      }),
      delay(15_000, unreadLimits, { ref: false }),
    ]);
    if (reply !== unreadLimits || attempt === 3) return reply;
    await delay(attempt * 1000);
  }
}
const turnInputTooLarge = (version: string | null) =>
  `Codex ${version ?? 'version unavailable'}: turn input above its ${codexTurnInputChars.toLocaleString('en-US')}-character limit`;
/**
 * Refuses turn text the app-server would refuse, counting code points as it does. Preparing a repair calls it
 * so a repair that cannot fit is never registered; dispatch calls it for every turn, which settles a first
 * session that is too long without starting a harness process.
 */
export function requireCodexTurnInput(text: string, version: string | null): void {
  let characters = 0;
  for (const _ of text) if (++characters > codexTurnInputChars) break;
  if (characters > codexTurnInputChars) throw new ProviderError('input_too_large', turnInputTooLarge(version));
}
class Rpc {
  readonly process: NativeProcess;
  // The harness asked the host to approve/execute something; named for the operator.
  refusal: string | null = null;
  private serial = 0;
  private pending = new Map<
    number,
    { method: string; resolve: (value: Record<string, any>) => void; reject: (error: Error) => void }
  >();
  constructor(
    options: ConstructorParameters<typeof NativeProcess>[0],
    onEvent?: (method: string, params: Record<string, any>) => void
  ) {
    this.process = new NativeProcess({
      ...options,
      json: true,
      onMessage: (value) => {
        const message = record(value);
        if (typeof message.method === 'string') {
          if (message.id !== undefined) {
            // No host approval, dynamic tool, credential refresh, or elicitation may authorize work.
            this.process.send({
              id: message.id,
              error: { code: -32601, message: 'Host tool execution is unavailable.' },
            });
            this.refusal ??= 'host-free execution (app-server request; see private capture)';
            this.process.stop('unsupported_capability');
            return;
          }
          onEvent?.(message.method, record(message.params ?? {}));
          return;
        }
        const pending = this.pending.get(message.id);
        if (!pending) throw new ProviderError('invalid_output');
        if (message.error) pending.reject(new RpcResponseError(record(message.error), pending.method));
        else pending.resolve(record(message.result));
        // Keep malformed replies pending until process teardown rejects them as invalid_output.
        this.pending.delete(message.id);
      },
    });
    void this.process.done.then(() => {
      for (const item of this.pending.values())
        item.reject(new ProviderError(this.process.failure ?? 'transport', null, this.process.stoppedAt));
      this.pending.clear();
    });
  }
  request(method: string, params: unknown, sent?: () => void, beforeWrite?: () => void): Promise<Record<string, any>> {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try {
        this.process.send({ id, method, params }, beforeWrite);
        sent?.();
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  /** A request nobody waits for: `taken` runs when it is granted, in the order of the frames. A refusal is no failure. */
  offer(method: string, params: unknown, taken: () => void): void {
    const id = ++this.serial;
    this.pending.set(id, { method, resolve: taken, reject: () => {} });
    this.process.offer(`${JSON.stringify({ id, method, params })}\n`);
  }
  // Returns the version the app-server reports for itself. A difference from the
  // separate --version probe (for example, a concurrent reinstall) is recorded, not fatal.
  async initialize(rawEvents = false): Promise<string | null> {
    const initialized = await this.request('initialize', {
      // #156 Q2: the installed package's own version (0.1.0 in a release), as `--version` reports it.
      clientInfo: { name: 'coldharvest', version: clientVersion() },
      capabilities: { experimentalApi: rawEvents },
    });
    if (typeof initialized.userAgent !== 'string' || !initialized.userAgent.startsWith('coldharvest/'))
      throw new ProviderError('unsupported_capability', 'app-server initialization user agent');
    this.process.send({ method: 'initialized', params: {} });
    const version = /^coldharvest\/(\S+)/.exec(initialized.userAgent)?.[1] ?? null;
    return version && isCodexVersion(version) ? version : null;
  }
}
function checkConfig(
  config: Record<string, any>,
  requireDisabled: boolean,
  /** The model whose runtime controls the launch carries; false for an unprofiled launch. */
  runtime: false | CodexRuntime = false,
  provenance?: Record<string, any>,
  sandbox: Readonly<Record<string, unknown>> | null = null,
  // R6: the CH-owned `submit` server this launch configured, which is the one server that must be enabled.
  submit: { command: string; args: string[] } | null = null,
  status = false,
  statementCheck = false,
  paid = false
): void {
  if (paid) {
    const provider = record(config.model_providers?.[paidProvider] ?? {});
    const approved = new Set(['name', 'base_url', 'wire_api', 'env_key', 'supports_standalone_web_search']);
    if (Object.entries(provider).some(([key, value]) => !approved.has(key) && value !== null && value !== false))
      throw new ProviderError('unsupported_capability', 'API-key model provider configuration');
    for (const [key, value] of Object.entries(paidControls)) {
      const field = key.split('.').at(-1)!;
      if ((key.includes('.') ? provider[field] : config[key]) !== value)
        throw new ProviderError('unsupported_capability', 'first-party API-key route');
    }
  }
  if (
    config.openai_base_url ||
    // Authenticated config/read exposes this official default in the qualified interface.
    // Match the literal URL; userinfo, alternate origins/paths and query strings stay rejected.
    (config.chatgpt_base_url && config.chatgpt_base_url !== 'https://chatgpt.com/backend-api/') ||
    config.model_providers?.openai ||
    (config.model_provider && config.model_provider !== (paid ? paidProvider : 'openai'))
  )
    throw new ProviderError('unsupported_capability', 'official OpenAI provider endpoint');
  if (requireDisabled) {
    for (const alias of legacyFeatureAliases)
      if (config.features?.[alias] !== undefined && config.features[alias] !== false)
        throw new ProviderError('unsupported_capability', `disabled features.${alias} readback`);
    for (const key of ['mcp_servers', 'plugins'])
      if (
        Object.entries(record(config[key] ?? {})).some(
          ([name, item]) =>
            !(submit && key === 'mcp_servers' && name === submitServerName) && record(item).enabled !== false
        )
      )
        throw new ProviderError('unsupported_capability', `disabled ${key} readback`);
    if (submit) {
      // Exactly the server this launch named, with the one tool pre-approved and nothing else changed:
      // `approval_policy` stays `never`, so no other MCP call could run even if one were offered.
      const server = record(record(config.mcp_servers ?? {})[submitServerName]);
      const tools = record(server.tools ?? {});
      // Anything set beyond what this launch configured (an environment, a working directory, a remote
      // endpoint, a tool filter) came from the participant's own configuration of a server of this name,
      // merged with ours after preparation. The harness may list its own unset defaults.
      const set = (value: unknown) =>
        value !== null &&
        value !== undefined &&
        !(Array.isArray(value) && !value.length) &&
        !(typeof value === 'object' && !Object.keys(value as object).length);
      const foreign = [
        'env',
        'env_vars',
        'cwd',
        'url',
        'http_headers',
        'env_http_headers',
        'bearer_token_env_var',
        'enabled_tools',
        'disabled_tools',
      ];
      if (
        server.enabled === false ||
        server.command !== submit.command ||
        canonicalTransportJson(server.args ?? null) !== canonicalTransportJson(submit.args) ||
        record(tools.submit).approval_mode !== 'approve' ||
        (statementCheck &&
          (record(tools.check_statement).approval_mode !== 'approve' ||
            server.tool_timeout_sec !== statementToolTimeoutSeconds)) ||
        (status && record(tools.status).approval_mode !== 'approve') ||
        Object.keys(tools).some(
          (name) =>
            name !== 'submit' &&
            !(statementCheck && name === 'check_statement') &&
            !(status && name === 'status') &&
            set(tools[name])
        ) ||
        foreign.some((key) => set(server[key]))
      )
        throw new ProviderError('unsupported_capability', 'submit server readback');
    }
    // The launch-resolved command variables (compile-cache switch, optional budget status path) are exact.
    const commandVariables = sandbox?.['shell_environment_policy.set'] as Record<string, string> | undefined;
    if (sandbox) {
      checkSandboxReadback(config, sandbox);
      checkShellEnvironment(config, commandVariables);
    }
    for (const [key, value] of Object.entries({
      ...expectedControls(!!sandbox, runtime),
      ...(paid ? { model_provider: paidProvider, forced_login_method: 'api' } : {}),
      ...(commandVariables ? { 'shell_environment_policy.set': commandVariables } : {}),
    })) {
      let source = config;
      if (runtime && key.startsWith('tools.')) {
        // Config.tools (ToolsV2) exposes only web_search in 0.164. Resolve omitted
        // controls through Codex's effective-key origin, not guessed layer order.
        const origin = provenance?.origins?.[key];
        if (!origin || !Array.isArray(provenance?.layers) || provenance.layers.length > 128)
          throw new ProviderError('unsupported_capability', `config control ${key} origin`);
        const layers = provenance.layers.filter(
          (layer: Record<string, any>) =>
            !layer.disabledReason &&
            layer.version === origin.version &&
            canonicalTransportJson(layer.name) === canonicalTransportJson(origin.name)
        );
        if (layers.length !== 1) throw new ProviderError('unsupported_capability', `config control ${key} origin`);
        source = record(layers[0].config);
      }
      // A harness that does not know a control omits it from readback: name it.
      const effective = key
        .split('.')
        .reduce<unknown>(
          (v, part) =>
            v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>)[part] : undefined,
          source
        );
      if (effective === undefined || canonicalTransportJson(effective) !== canonicalTransportJson(value))
        throw new ProviderError('unsupported_capability', `config control ${key}`);
    }
  }
}
async function checkModel(rpc: Rpc, plan: ModelPlan): Promise<void> {
  // Config/thread readback can echo unsupported effort strings. Require catalog evidence,
  // including later pages, without accepting upgrade suggestions or selecting a fallback.
  const seen = new Set<string>();
  let cursor: string | null = null;
  let selected: Record<string, any> | null = null;
  for (let page = 0; page < 10; page++) {
    const result = await rpc.request('model/list', { cursor, limit: 100, includeHidden: true });
    if (!Array.isArray(result.data) || result.data.length > 100)
      throw new ProviderError('unsupported_capability', 'model catalog page');
    for (const value of result.data) {
      const model = record(value);
      if (model.model !== plan.modelId) continue;
      if (selected) throw new ProviderError('unsupported_capability', 'unique model catalog entry');
      selected = model;
    }
    if (result.nextCursor == null) {
      if (
        !selected ||
        !Array.isArray(selected.supportedReasoningEfforts) ||
        !selected.supportedReasoningEfforts.some((option: unknown) => record(option).reasoningEffort === plan.effort) ||
        !Array.isArray(selected.inputModalities) ||
        !selected.inputModalities.includes('text')
      )
        throw new ProviderError('unsupported_capability', 'model catalog support for the requested model/effort');
      return;
    }
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || seen.has(result.nextCursor))
      throw new ProviderError('unsupported_capability', 'model catalog pagination');
    cursor = result.nextCursor;
    seen.add(cursor);
  }
  throw new ProviderError('unsupported_capability', 'bounded model catalog');
}
/** Item types that are a tool being used. One this launch did not grant stops the execution (#57 R3b). */
const ungrantedToolItems = [
  'mcpToolCall',
  'commandExecution',
  'fileChange',
  'dynamicToolCall',
  'collabToolCall',
  'collabAgentToolCall',
  'imageView',
  'imageGeneration',
  'enteredReviewMode',
  'exitedReviewMode',
];
/**
 * The notifications of the app-server this adapter was written against (the methods of Codex CLI 0.167.0's
 * exported `ServerNotification` schema, with the two experimental raw-event methods it asks for). The ones
 * not handled above carry nothing it acts on. Any other method is counted as unknown on a go-v2 execution
 * (#57 R3a), a new one in a known namespace included.
 */
const knownNotifications: ReadonlySet<string> = new Set([
  'account/gatewayOAuth/changed',
  'account/login/completed',
  'account/rateLimits/updated',
  'account/updated',
  'app/list/updated',
  'autoApprovalReview/strictReviewRequired',
  'command/exec/outputDelta',
  'configWarning',
  'deprecationNotice',
  'error',
  'externalAgentConfig/import/completed',
  'externalAgentConfig/import/progress',
  'fs/changed',
  'fuzzyFileSearch/sessionCompleted',
  'fuzzyFileSearch/sessionUpdated',
  'guardianWarning',
  'hook/completed',
  'hook/started',
  'item/agentMessage/delta',
  'item/autoApprovalReview/completed',
  'item/autoApprovalReview/started',
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'item/completed',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/mcpToolCall/progress',
  'item/plan/delta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/started',
  'mcpServer/event/stream/notification',
  'mcpServer/oauthLogin/completed',
  'mcpServer/startupStatus/updated',
  'model/rerouted',
  'model/safetyBuffering/updated',
  'model/verification',
  'modelProvider/authRecoveryCompleted',
  'modelProvider/authRecoveryStarted',
  'process/exited',
  'process/outputDelta',
  'project/changed',
  'rawResponse/completed',
  'rawResponseItem/completed',
  'remoteControl/status/changed',
  'serverRequest/resolved',
  'skills/changed',
  'thread/archived',
  'thread/attachment/updated',
  'thread/closed',
  'thread/compacted',
  'thread/deleted',
  'thread/environment/connected',
  'thread/environment/disconnected',
  'thread/goal/cleared',
  'thread/goal/updated',
  'thread/name/updated',
  'thread/prediction/updated',
  'thread/project/updated',
  'thread/queue/changed',
  'thread/readState/changed',
  'thread/realtime/closed',
  'thread/realtime/error',
  'thread/realtime/item/completed',
  'thread/realtime/item/started',
  'thread/realtime/item/transcript/delta',
  'thread/realtime/itemAdded',
  'thread/realtime/outputAudio/delta',
  'thread/realtime/sdp',
  'thread/realtime/started',
  'thread/realtime/transcript/delta',
  'thread/realtime/transcript/done',
  'thread/reverted',
  'thread/section/changed',
  'thread/settings/updated',
  'thread/started',
  'thread/status/changed',
  'thread/tokenUsage/updated',
  'thread/unarchived',
  'turn/completed',
  'turn/diff/updated',
  'turn/moderationMetadata',
  'turn/plan/updated',
  'turn/started',
  'warning',
  'windows/worldWritableWarning',
  'windowsSandbox/setupCompleted',
]);
export async function prepareCodex(
  binary: string,
  directory: string,
  env: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
  plan: ModelPlan,
  checkRetrieval = false,
  computation = false,
  // Issue 28 B07: a go-v1.6 computed solve also exports the budget status variable; readiness checks it too.
  budgetStatus = false,
  verificationToolchain?: VerificationToolchain,
  macBinding: MacSolveBinding = { unconfirmed: false }
): Promise<{ version: string; controls: Record<string, unknown> }> {
  const environment = nativeEnvironment(env, directory);
  if (computation) await checkMacSolveJob(directory, signal, macBinding);
  let version: string | null = null;
  let layout: string | null = null;
  try {
    version = parseVersion(await probe({ binary, args: ['--version'], cwd: directory, env: environment, signal }));
    let sandbox: { locations: SandboxLocations; sentinel: string; env: Readonly<NodeJS.ProcessEnv> } | null = null;
    if (computation) {
      // A disposable copy of the dispatch layout: scratch beside denied evidence and other scratch.
      layout = await fs.mkdtemp(path.join(directory, '.sandbox-check-')).catch(() => {
        throw new ProviderError('storage');
      });
      const locations = {
        macBinding,
        executions: path.join(layout, 'executions'),
        scratchRoot: path.join(layout, 'scratch'),
        scratch: path.join(layout, 'scratch', 'check'),
        runtimeRoot: sandboxRuntimeRoot(),
        // Only the variable's presence matters here (an allowlist must keep it); the file is never created.
        ...(budgetStatus ? { status: path.join(budgetStatusRoot(), 'readiness', 'status.json') } : {}),
        ...(verificationToolchain ? { verificationToolchain } : {}),
      };
      const sentinel = path.join(locations.executions, 'prepared.json');
      try {
        await fs.mkdir(sandboxTemporary(locations), { recursive: true, mode: 0o700 });
        await fs.mkdir(locations.executions, { mode: 0o700 });
        await fs.writeFile(sentinel, 'sandbox readiness sentinel', { mode: 0o600 });
      } catch {
        throw new ProviderError('storage');
      }
      sandbox = { locations, sentinel, env };
    }
    const controls = await withMacProbeJob(
      (probeDirectory) => checkCodex(binary, directory, env, signal, plan, checkRetrieval, sandbox, probeDirectory),
      !!sandbox
    );
    if (verificationToolchain && sandbox) {
      const { locations } = sandbox;
      const args = codexConfigArgs(
        resolveCodexControls(controls, locations, env),
        plan.capabilities.includes('retrieval')
      );
      await checkScratchCompiler(
        locations.scratch,
        verificationToolchain,
        binary,
        ['sandbox', ...args, '-P', codexSolvePermissionProfile, '-C', locations.scratch],
        nativeEnvironment(env, sandboxTemporary(locations)),
        signal,
        macBinding
      ).catch((error) => proofSandboxFailure(error, verificationToolchain));
    }
    return { version, controls };
  } catch (error) {
    throw withHarness(error, 'Codex', version);
  } finally {
    if (layout && !macBinding.unconfirmed) await fs.rm(layout, { recursive: true, force: true }).catch(() => {});
  }
}
// Profile retrieval depends on experimental raw response-item events. Config readback echoes
// unknown keys, so ask the harness to describe its own experimental protocol offline (no
// account, network or model) and require the opt-in field and notification before any thread.
async function checkRawEventSchema(
  binary: string,
  directory: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal
): Promise<void> {
  const out = await fs.mkdtemp(path.join(directory, '.harness-schema-')).catch(() => {
    throw new ProviderError('storage');
  });
  try {
    await probe(
      {
        binary,
        args: ['app-server', 'generate-json-schema', '--experimental', '--out', out],
        cwd: directory,
        env: environment,
        signal,
      },
      'unsupported_capability',
      'experimental app-server schema export'
    );
    const start = await fs
      .readFile(path.join(out, 'v2', 'ThreadStartParams.json'), 'utf8')
      .then((text) => (text.length > 1024 * 1024 ? null : JSON.parse(text)))
      .catch(() => null);
    const notification = await fs
      .stat(path.join(out, 'v2', 'RawResponseItemCompletedNotification.json'))
      .then((stat) => stat.isFile())
      .catch(() => false);
    if (!start?.properties?.experimentalRawEvents || !notification)
      throw new ProviderError('unsupported_capability', 'raw retrieval events in the experimental app-server schema');
  } finally {
    // A leftover temporary export is harmless and never read; it must not mask the result.
    await fs.rm(out, { recursive: true, force: true }).catch(() => {});
  }
}
// Config readback echoes unknown keys, so an ignored feature flag cannot be detected there.
// The harness's own offline feature inventory lists only features it implements. A feature
// this client turns ON must be one of them; disabling a feature the harness lacks is already
// satisfied.
async function checkKnownFeatures(
  binary: string,
  directory: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  controls: Readonly<Record<string, unknown>>
): Promise<void> {
  const listed = await probe(
    { binary, args: ['features', 'list'], cwd: directory, env: environment, signal },
    'unsupported_capability',
    'offline feature inventory (codex features list)'
  );
  const known = new Set(
    listed
      .split('\n')
      .map((line) => /^([a-z0-9_]+)\s+\S/.exec(line)?.[1])
      .filter((name): name is string => !!name)
  );
  for (const [key, value] of Object.entries(controls)) {
    const name = /^features\.([a-z0-9_]+)$/.exec(key)?.[1];
    if (name && value === true && !known.has(name))
      throw new ProviderError('unsupported_capability', `config control ${key} (not a feature of this harness)`);
  }
}
// Both offline self-descriptions, run before any metadata RPC at preparation and again at
// dispatch so a harness replaced in between is checked before its thread starts.
async function checkProfileSurface(
  binary: string,
  directory: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  modelId: string,
  computation = false
): Promise<void> {
  await checkRawEventSchema(binary, directory, environment, signal);
  await checkKnownFeatures(binary, directory, environment, signal, expectedControls(computation, { modelId }));
}
// Metadata-only behaviour checks: no thread, turn or inference. Profile retrieval needs the
// raw-item/direct-web observation surface; a harness lacking it fails here or at thread/start.
/**
 * #192: Codex keeps its sessions and logs in its home (CODEX_HOME, else ~/.codex). Where that cannot be written (a
 * read-only home directory), say what to set before Codex starts rather than let it
 * fail inside a run. A home that does not exist yet passes when its nearest existing parent can be written (Codex
 * creates it); any other problem is left to Codex's own checks. It says plainly that Codex cannot be used here, so an
 * agent running ColdHarvest relays it as that rather than as a setting to fix (many agent environments ship such a Codex).
 */
export const codexHomeCapability =
  'writable Codex home (Codex is not usable by ColdHarvest in this environment: set CODEX_HOME to a writable directory where Codex is signed in)';
export async function checkCodexHome(env: Readonly<NodeJS.ProcessEnv>): Promise<void> {
  const configured = env.CODEX_HOME;
  let location =
    configured && path.isAbsolute(configured)
      ? configured
      : env.HOME && path.isAbsolute(env.HOME)
        ? path.join(env.HOME, '.codex')
        : null;
  while (location) {
    try {
      await fs.access(location, fs.constants.W_OK);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM')
        throw new ProviderError('unsupported_capability', codexHomeCapability);
      if (code !== 'ENOENT' || path.dirname(location) === location) return;
      location = path.dirname(location);
    }
  }
}

async function checkCodex(
  binary: string,
  directory: string,
  source: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
  plan: ModelPlan,
  checkRetrieval: boolean,
  sandbox: { locations: SandboxLocations; sentinel: string; env: Readonly<NodeJS.ProcessEnv> } | null = null,
  solveDirectory?: string
): Promise<Record<string, unknown>> {
  const environment = nativeEnvironment(source, directory);
  if (checkRetrieval) await checkProfileSurface(binary, directory, environment, signal, plan.modelId, !!sandbox);
  // Every launch turns on base isolation features (skip_host_skill_discovery), profiled or not.
  else await checkKnownFeatures(binary, directory, environment, signal, switches);
  const controls: Record<string, unknown> = checkRetrieval
    ? { ...codexRuntimeControlsFor(plan.modelId), ...(sandbox ? codexComputationControlsFor(plan.modelId) : {}) }
    : {};
  if (plan.mode === 'api_key') Object.assign(controls, paidControls);
  const retrieval = checkRetrieval && plan.capabilities.includes('retrieval');
  // A computation solve runs in its scratch directory; read its effective config from there.
  const cwd = sandbox ? sandboxWorkDirectory(sandbox.locations.scratch) : directory;
  const launched = () => resolveCodexControls(controls, sandbox?.locations ?? null, sandbox?.env ?? {});
  // Discover per-installation disabling overrides, then verify the actual dispatch
  // configuration in a separate metadata-only process with those overrides applied.
  const authEnv = nativeCliEnvironment(source, directory);
  await checkCodexHome(authEnv);
  for (const requireDisabled of checkRetrieval ? [false, true] : [false]) {
    const resolved = launched();
    const rpc = new Rpc({
      binary,
      args: codexArgs(resolved, retrieval),
      solveDirectory,
      macBinding: sandbox?.locations.macBinding,
      cwd,
      env: authEnv,
      signal,
      timeoutMs: providerLimits.probeMs,
    });
    try {
      await rpc.initialize(checkRetrieval);
      const auth = await rpc.request('account/read', { refreshToken: false });
      checkAccount(auth, plan.mode);
      const configuration = await rpc.request('config/read', { includeLayers: checkRetrieval, cwd });
      const { config } = configuration;
      if (
        sandbox &&
        process.platform === 'darwin' &&
        checkRetrieval &&
        !requireDisabled &&
        Object.keys(disabledDesktopLists).some((name) =>
          Object.hasOwn(config?.shell_environment_policy?.set ?? {}, name)
        )
      )
        controls['shell_environment_policy.set'] = codexDesktopCommandEnvironment;
      checkConfig(
        record(config),
        requireDisabled,
        checkRetrieval && { modelId: plan.modelId },
        configuration,
        sandbox ? resolved : null,
        null,
        false,
        false,
        plan.mode === 'api_key'
      );
      await checkModel(rpc, plan);
      if (checkRetrieval) {
        const retrieval = plan.capabilities.includes('retrieval');
        const requirements = retrieval ? (await rpc.request('configRequirements/read', null)).requirements : null;
        const allowed = requirements === null ? null : record(requirements).allowedWebSearchModes;
        if (
          config.web_search !== (retrieval ? 'live' : 'disabled') ||
          (retrieval && allowed != null && (!Array.isArray(allowed) || !allowed.includes('live')))
        )
          throw new ProviderError('unsupported_capability', 'live web search mode');
      }
      if (!requireDisabled) {
        for (const alias of legacyFeatureAliases)
          if (config.features?.[alias] === true) controls[`features.${alias}`] = false;
        for (const key of ['mcp_servers', 'plugins'])
          for (const name of Object.keys(record(config[key] ?? {}))) {
            // Codex -c splits keys literally on '.', rather than parsing TOML quoted keys.
            // Reject unrepresentable names before dispatch instead of disabling a different entry.
            if (!/^[A-Za-z0-9_@/-]+$/.test(name))
              throw new ProviderError('unsupported_capability', `representable ${key} override name`);
            controls[`${key}.${name}.enabled`] = false;
          }
      }
    } finally {
      rpc.process.stop();
      await rpc.process.done;
      rpc.process.requireProbeStopped();
    }
  }
  if (sandbox)
    await checkCodexSandbox(
      binary,
      codexConfigArgs(launched(), retrieval),
      sandbox.locations,
      sandbox.sentinel,
      nativeEnvironment(sandbox.env, sandboxTemporary(sandbox.locations)),
      signal
    ).catch((error) => proofSandboxFailure(error, sandbox.locations.verificationToolchain));
  return controls;
}
export interface NativeRun extends NativeControl {
  /**
   * go-v2 stream counts: harness requests, structured-output attempts, the terminal status, output frames.
   * `envelopeFailure` is a failure read from the final message alone, on an execution that offers `submit`:
   * it applies only if the final message turns out to be the output (R6).
   */
  launch?: {
    requests: number | null;
    structuredCalls: number;
    terminalStatus: string | null;
    frames: number;
    /**
     * #156 K4-3: items the model produced, not the turn's own input echoed back (instructions, tool outputs). Only
     * this tells a turn refused for its input's length from a session that ran out of room.
     */
    outputs?: number;
    envelopeFailure?: FailureKind;
    /**
     * R6: whether the retrieval evidence the role requires was complete when the stream showed a `submit`
     * call being accepted for the first time. What the session started afterwards cannot take it away.
     */
    evidencedAtAcceptance?: boolean;
    /** Why it was not complete then: the same cause the end-of-session check would have named. */
    evidenceFailure?: { kind: FailureKind; detail: string | null };
    /** #57 R3a: frames, items and subtypes this adapter does not know, written to the capture and skipped. */
    unknownFrames?: number;
    /** #57 R3c: retry notices of the harness's own transport retries. Counted, never a reason to stop. */
    transportRetries?: number;
    /** HB33: the provider's cap on one response's output ended the session (see `isOutputCap`). */
    outputCapped?: true;
    /** #67 H01: each model response the provider's safeguards stopped, in order (see `LaunchRefusal`). */
    refusals?: LaunchRefusal[];
    /** #193: the request IDs of the refused requests, each once (private; never uploaded). */
    refusalRequestIds?: string[];
    /** #193: whether no response completed before the last refused one (thinking on the refused one included). */
    refusedBeforeOutput?: boolean;
    /** U1c: when the usage window the provider last reported exhausted resets (private; never uploaded). */
    usageResetsAt?: string;
  };
  identity: ExecutionIdentity;
  invoked: boolean;
  returned: unknown;
  failure: FailureKind | null;
  tools: string[];
  retrieval: NativeRetrieval;
  completed: boolean;
  usage: Record<string, unknown> | null;
  // Named capability failure or failed contract rule, if any; private evidence and operator message only.
  detail?: string | null;
  harness?: HarnessProvenance | null;
}
export async function dispatchCodex(
  binary: string,
  prepared: PreparedExecution<AnyRequest>,
  env: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
  attach: (process: NativeProcess) => void,
  emit: (event: ProviderEvent) => void,
  timeoutMs: number,
  flushEvents: () => Promise<void>,
  budget?: ProfileBudget,
  locations?: SandboxLocations,
  outcomeBranches = true,
  paidCredits?: PaidCredits
): Promise<NativeRun> {
  const deadline = budget ? Date.now() + timeoutMs : Infinity;
  const { request } = prepared;
  const plan = request.task.model;
  const retrieval = plan.capabilities.includes('retrieval');
  const computation = hasCodexComputationControls(prepared.controls, plan.modelId);
  const runtime = computation || hasCodexRuntimeControls(prepared.controls, plan.modelId);
  // #42: a model with a reserved web.run keeps the built-in search, which runs nested in code mode.
  const builtInWeb = runtime && codexUsesBuiltInWeb(plan.modelId);
  // A computation solve's cwd and TMPDIR are in its own scratch directory, never the evidence directory.
  let cwd = prepared.directory;
  let temporary = prepared.directory;
  let launched: Record<string, unknown> = { ...prepared.controls };
  const run: NativeRun = {
    identity: {
      executionId: request.executionId,
      taskId: request.task.id,
      requestedModel: plan.modelId,
      requestedEffort: plan.effort,
      effectiveModel: null,
      effectiveEffort: null,
      sessionId: null,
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
  const credits =
    paidCredits && launchOf(request) && plan.mode === 'subscription' ? new CodexCredits(plan.modelId) : null;
  // Client #41: what the session is doing, for the progress display only.
  const live = new LiveProgressObserver((progress) => emit({ kind: 'progress', progress }));
  const launch = launchOf(request);
  // R6: the CH-owned `submit` server for this execution, when the tool is offered.
  const submit = launch?.submit ? submitServerCommand(prepared.directory) : null;
  // R4: an item the provider produced. The echo of the submitted user message is input, not output.
  const modelDeltas = new Set([
    'item/agentMessage/delta',
    'item/reasoning/textDelta',
    'item/reasoning/summaryTextDelta',
    'item/reasoning/summaryPartAdded',
    'item/plan/delta',
  ]);
  const modelItemTypes = new Set([
    'agentMessage',
    'reasoning',
    'commandExecution',
    'fileChange',
    'mcpToolCall',
    'webSearch',
  ]);
  const modelRawItemTypes = new Set([
    'reasoning',
    'function_call',
    'custom_tool_call',
    'local_shell_call',
    'web_search_call',
  ]);
  const providerItem = (method: unknown, params: unknown) =>
    typeof method === 'string' &&
    /^(item|rawResponseItem)\//.test(method) &&
    (params as { item?: { type?: unknown; role?: unknown } } | null)?.item?.type !== 'userMessage' &&
    (params as { item?: { role?: unknown } } | null)?.item?.role !== 'user';
  // go-v2: the app-server reports no per-request frames; the usage ledger counts requests from the capture.
  /**
   * K4-3: evidence the model produced something, by kinds the adapter knows: its messages, reasoning and the calls
   * it made, and their streamed deltas. An echo of the turn's input, a tool's output, compaction and any frame this
   * adapter does not know are captured and counted as frames, never as the model's output.
   */
  const modelItem = (method: unknown, params: unknown) => {
    if (typeof method !== 'string') return false;
    if (modelDeltas.has(method)) return true;
    const item = (params as { item?: { type?: unknown; role?: unknown } } | null)?.item;
    if (typeof item?.type !== 'string') return false;
    if (method === 'item/started' || method === 'item/completed') return modelItemTypes.has(item.type);
    if (method === 'rawResponseItem/completed')
      return item.type === 'message' ? item.role === 'assistant' : modelRawItemTypes.has(item.type);
    return false;
  };
  const counted = (method: unknown, params: unknown) => {
    if (!run.launch || !providerItem(method, params)) return;
    run.launch.frames++;
    if (modelItem(method, params)) run.launch.outputs = (run.launch.outputs ?? 0) + 1;
  };
  if (launch) run.launch = { requests: null, structuredCalls: 0, terminalStatus: null, frames: 0, outputs: 0 };
  const preflight = async (signal: AbortSignal) => {
    cwd = computation && locations ? sandboxWorkDirectory(locations.scratch) : prepared.directory;
    temporary = computation && locations ? sandboxTemporary(locations) : prepared.directory;
    // Old terminal receipts remain transferable unchanged. An unexecuted old
    // profile must not silently acquire new runtime controls after its input ACK.
    if (budget && !runtime)
      throw capabilityError('Codex', 'runtime controls in the acknowledged input', prepared.adapterVersion);
    // The acknowledged controls and the pinned profile must agree on whether this solve computes.
    if (computation !== !!(budget && profileComputation(budget.profile)) || (computation && !locations))
      throw capabilityError(
        'Codex',
        'sandboxed computation controls in the acknowledged input',
        prepared.adapterVersion
      );
    // The app-server would refuse the turn after the thread starts; refuse it before any process runs.
    requireCodexTurnInput(request.user, prepared.adapterVersion);
    launched = resolveCodexControls(prepared.controls, computation ? locations! : null, env);
    if (computation) await prepareCodexRunIndex(env.HOME!);
    if (submit) {
      // The participant's own configuration already defines a server of this name: it would be merged
      // with ours, so the launch is refused instead.
      if (Object.keys(prepared.controls).some((key) => key.startsWith(`mcp_servers.${submitServerName}.`)))
        throw capabilityError('Codex', 'a free MCP server name for the submit tool', prepared.adapterVersion);
      launched = {
        ...launched,
        ...codexSubmitControls(submit, launch?.context.declaredStatus, launch?.statementCheck),
      };
    }
    const version = parseVersion(
      await probe({
        binary,
        args: ['--version'],
        cwd: prepared.directory,
        env: nativeEnvironment(env, prepared.directory),
        signal,
      })
    );
    // A different installed version (for example, another project's concurrent
    // install) is recorded for this task; the prepared input keeps its own version.
    run.harness = {
      harness: 'codex',
      command: binary,
      path: await resolveExecutable(binary, nativeEnvironment(env, prepared.directory), prepared.directory),
      version,
      preparedVersion: prepared.adapterVersion,
      initializedVersion: null,
    };
    emit({ kind: 'harness', harness: run.harness });
    const environment = nativeEnvironment(env, prepared.directory);
    await (budget
      ? checkProfileSurface(binary, prepared.directory, environment, signal, plan.modelId, computation)
      : checkKnownFeatures(binary, prepared.directory, environment, signal, { ...switches, ...prepared.controls })
    ).catch((error) => {
      throw withHarness(error, 'Codex', version);
    });
    // The exact binary and generated profile must confine harmless local commands before a thread exists.
    if (computation && locations && budget) {
      const environment = nativeEnvironment(env, temporary);
      let readbackVersion: string | null = null;
      try {
        // Verify the exact command environment before the first macOS probe.
        if (process.platform === 'darwin') {
          await withMacProbeJob(async (solveDirectory) => {
            const rpc = new Rpc({
              binary,
              args: codexArgs(launched, retrieval),
              solveDirectory,
              macBinding: locations.macBinding,
              cwd,
              env: environment,
              signal,
              timeoutMs: providerLimits.probeMs,
            });
            try {
              readbackVersion = await rpc.initialize(true);
              const cfg = await rpc.request('config/read', { includeLayers: true, cwd });
              checkConfig(
                record(cfg.config),
                true,
                { modelId: plan.modelId },
                cfg,
                launched,
                submit,
                launch?.context.declaredStatus,
                launch?.statementCheck,
                plan.mode === 'api_key'
              );
            } catch (error) {
              if (error instanceof ProviderError && error.kind === 'timeout' && rpc.process.deadlineExpired)
                throw new ProviderError('unsupported_capability', 'command environment readback (probe timed out)');
              throw error;
            } finally {
              rpc.process.stop();
              await rpc.process.done;
              rpc.process.requireProbeStopped();
            }
          });
        }
        await checkCodexSandbox(
          binary,
          codexConfigArgs(launched, retrieval),
          locations,
          path.join(prepared.directory, 'prepared.json'),
          environment,
          signal
        );
      } catch (error) {
        if (readbackVersion && run.harness) {
          run.harness = { ...run.harness, initializedVersion: readbackVersion };
          emit({ kind: 'harness', harness: run.harness });
        }
        throw withHarness(error, 'Codex', readbackVersion ?? version);
      }
    }
    // The observation names the sandbox only once its readiness has been shown.
    if (computation && budget)
      budget.sandbox = {
        harness: 'codex',
        harnessVersion: keySchema.safeParse(version).success ? version : null,
        engine: 'codex-permission-profile',
        networkDenied: true,
        readConfinement: 'deny_list',
        profileSha256: sandboxProfileSha256(
          locations?.verificationToolchain
            ? codexProofControls(codexComputationControlsFor(plan.modelId))
            : codexComputationControlsFor(plan.modelId)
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
    run.failure = error instanceof ProviderError ? error.kind : signal.aborted ? 'cancelled' : 'transport';
    const stoppedAt = error instanceof ProviderError ? error.observedAt : Date.now();
    // A local probe limit before the task deadline is a readiness transport stop.
    run.localStop = run.failure === 'timeout' && stoppedAt < deadline ? 'transport' : localStopReason(run.failure);
    // Draining readiness cannot consume a launch task's remaining allowance.
    if (launch) budget?.finish(Math.min(stoppedAt, deadline));
    const named = withHarness(error, 'Codex', null);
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
  let complete!: () => void;
  const completed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let finalText: string | null = null;
  let toolCalls = 0;
  let retries = 0;
  const toolIds = new Set<string>();
  const directWeb = new Map<string, { kind: CodexWebKind; args: string; started: boolean; completed: boolean }>();
  // #42: built-in searches whose raw `web_search_call` status arrived, those whose item started, and those whose
  // item completed first (with whether that completion was a failure).
  const rawWebStatus = new Map<string, boolean | null>();
  const builtInStarted = new Set<string>();
  const builtInCompleted = new Map<string, boolean>();
  const internalCalls = new Set<string>();
  const commandCalls = new Set<string>();
  const commandItems = new Set<string>();
  const nativeCommandHints = new Map<string, string>();
  const pendingEmptyCommands = new Map<string, { cwd: string | null }>();
  const unresolvedEmptyCommand = (id: string) => {
    const pending = pendingEmptyCommands.get(id);
    if (!pending) return;
    // Without a bound native invocation, zero script bytes still cannot form the frozen public log.
    budget!.computation!.start(id, '', pending.cwd);
    pendingEmptyCommands.delete(id);
  };
  /** The command as the model wrote it, or null when its arguments cannot be read. */
  const commandText = (item: Record<string, any>): string | null => {
    try {
      const { cmd } = record(JSON.parse(String(item.arguments)));
      return typeof cmd === 'string' ? cmd : null;
    } catch {
      return null;
    }
  };
  let uncountedCommand = false;
  const commandPolls = new Set<string>();
  // Command text and scratch-relative cwd of an exec call; write_stdin continues a running session.
  const recordCommand = (id: string, item: Record<string, any>) => {
    let args: Record<string, any> = {};
    try {
      args = record(JSON.parse(String(item.arguments)));
    } catch {
      // Malformed model arguments get a native validation result; they are not a protocol failure.
    }
    const recorder = budget!.computation!;
    if (item.name === 'write_stdin')
      recorder.continuation(id, String(args.session_id), typeof args.chars === 'string' ? args.chars : '');
    else {
      // Keep an explicit private evidence gap when no command text can be represented. The raw
      // capture retains the arguments, and later commands/results must still be allowed to arrive.
      const text = typeof args.cmd === 'string' ? args.cmd : '';
      const directory = scratchToken(cwd, args.workdir);
      // A legal empty script executes a nonempty shell invocation. Use only the harness's bound
      // commandExecution text as that fact; never synthesize bytes or repair malformed arguments.
      if (budget!.observes && args.cmd === '') {
        const native = nativeCommandHints.get(id);
        if (native) recorder.start(id, native, directory);
        else pendingEmptyCommands.set(id, { cwd: directory });
      } else recorder.start(id, text, directory);
      nativeCommandHints.delete(id);
    }
  };
  // Name the harness that is running: the app-server's own report when available.
  const named = (capability: string) =>
    `Codex ${run.harness?.initializedVersion ?? run.harness?.version ?? 'version unavailable'}: missing or mismatched ${capability}`;
  /**
   * K4: the model's context exceeded before it produced anything is the turn's input, refused for its length; after
   * output it is the session running out of room (`output_limit`), as before.
   */
  const beforeOutput = (failure: FailureKind, error: unknown): FailureKind =>
    failure === 'output_limit' &&
    !!run.launch &&
    !run.launch.outputs &&
    /contextWindowExceeded/.test(JSON.stringify(error ?? null))
      ? 'input_too_large'
      : failure;
  const stop = (stated: FailureKind, capability?: string, local = true, awaitEnd = false) => {
    // #156 K4-6: a length refusal after the model's own output is the session out of room, not its input.
    const kind: FailureKind = stated === 'input_too_large' && run.launch?.outputs ? 'output_limit' : stated;
    if (local && run.localStop === 'none') run.localStop = localStopReason(kind);
    if (kind === 'unsupported_capability' && capability && !run.failure) run.detail ??= named(capability);
    run.failure ??= kind;
    budget?.stopped(kind);
    // #179 W8j: an error that will not be retried, a refusal included, is followed by the harness's own completed turn,
    // which carries the usage. Any other stop signals at once.
    if (awaitEnd) rpc.process.stopAfterStatement(kind, statedFailureDrain.ms);
    else rpc.process.stop(kind);
    emit({ kind: 'stop', reason: kind });
  };
  /** HB33: before the stop it is the cause of. */
  const noteOutputCap = (error: unknown) => {
    if (run.launch && !run.failure && isOutputCap(error)) run.launch.outputCapped = true;
  };
  const setTurn = (id: unknown) => {
    const valid = nativeId(id);
    if (run.identity.requestId !== null && run.identity.requestId !== valid) throw new ProviderError('invalid_output');
    if (run.identity.requestId === valid) return;
    run.identity = { ...run.identity, requestId: valid };
    emit({ kind: 'identity', identity: { ...run.identity } });
  };
  // Client-go S: a menu scout's retrievals, by call, with the number of retrievals each asked for: a direct `web.run`
  // can ask for several queries or page reads at once, and each counts against the allowance (#156, go-v2.25 3).
  const retrievalIds = new Map<string, number>();
  let retrievals = 0;
  const observeWebCall = (id: string, kind: 'search' | 'fetch' | null, weight = 1) => {
    // Client-go S: a menu scout's retrievals are bounded by its task's allowance, in the harness.
    // A built-in search reveals its batch only on completion: the call is reweighed then, never counted twice.
    const counted = retrievalIds.get(id) ?? 0;
    const beyond = weight > counted && beyondRetrievalAllowance(request, (retrievals += weight - counted));
    if (weight > counted) retrievalIds.set(id, weight);
    run.retrieval.start(id, 'webSearch');
    budget?.start(id, kind);
    // The call that crosses the allowance was made: it is counted (here and in the tool count) before the session
    // stops (go-v2.25 1).
    const crossed = () => {
      if (!beyond) return false;
      stop('unsupported_capability', 'retrieval beyond the scout’s allowance');
      return true;
    };
    if (!toolIds.has(id)) {
      toolIds.add(id);
      toolCalls++;
      // go-v2 subscription routes observe the tool count (#57 R2); the summary keeps its bound either way.
      if (toolCalls > providerLimits.toolCalls) {
        if (!budget?.observes) {
          if (!crossed()) stop('tool_limit');
          return;
        }
      } else run.tools.push('webSearch');
    }
    if (crossed()) return;
    emit({ kind: 'activity', activity: 'retrieval', toolCalls });
  };
  const observeTerminal = (params: Record<string, any>) => {
    if (!run.invoked || !run.identity.sessionId || !run.identity.requestId || run.terminal)
      throw new ProviderError('invalid_output');
    run.terminal = boundNativeTerminal(run.identity, {
      harness: 'codex',
      event: 'turn/completed',
      status: record(params.turn).status,
      observedAt: new Date().toISOString(),
      providerSessionId: params.threadId,
      providerRequestId: record(params.turn).id,
    });
  };
  run.localProcess = 'unknown';
  const rpc = new Rpc(
    {
      binary,
      args: codexArgs(launched, retrieval),
      ...(computation && { solveDirectory: prepared.directory, macBinding: locations?.macBinding }),
      ...(memoryLimitBytes && { memoryLimitBytes }),
      cwd,
      env: nativeCliEnvironment(env, temporary),
      signal,
      timeoutMs: budget ? Math.max(1, deadline - Date.now()) : timeoutMs,
      capture: prepared.directory,
      deferCapture: true,
      captureStderr: false,
      ...(!!budget && compactProfile(budget.profile)
        ? {
            onDrainMessage: (value: unknown) => {
              const message = record(value);
              budget?.roundTrips?.observe(message);
              // A provider error starts teardown, but a following bound terminal is still evidence.
              // Do not resolve RPCs, handle host requests, or consume tools/research during draining.
              if (message.id === undefined && message.method === 'turn/completed') {
                observeTerminal(record(message.params));
                // #179 W8j: the end a stated failure waited for has been read.
                rpc.process.stop();
              }
              // U1c: a usage report that follows the limit's error still states when the window resets.
              if (run.launch && message.id === undefined && message.method === 'account/rateLimits/updated') {
                const reset = codexUsageReset(message.params);
                if (reset) run.launch.usageResetsAt = reset;
              }
              // R4: output that arrived while the process drained was still captured.
              if (message.id === undefined) counted(message.method, message.params);
              // (P1) So was a completed final message: it is retained and read like any other.
              const item = run.launch && message.method === 'item/completed' ? message.params?.item : null;
              if (item?.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string')
                finalText = item.text;
            },
          }
        : {}),
    },
    (method, params) => {
      // Arrival time of every notification, before any check can stop processing (private measurement only).
      budget?.roundTrips?.observe({ method, params });
      live.codex(method, params);
      counted(method, params);
      const controlled = !!budget && compactProfile(budget.profile);
      if (
        controlled &&
        method === 'turn/completed' &&
        (!run.invoked ||
          !run.identity.sessionId ||
          !run.identity.requestId ||
          params.threadId !== run.identity.sessionId ||
          record(params.turn).id !== run.identity.requestId ||
          run.terminal)
      )
        throw new ProviderError('invalid_output');
      if (params.threadId && run.identity.sessionId && params.threadId !== run.identity.sessionId)
        throw new ProviderError('invalid_output');
      if (params.turnId) setTurn(params.turnId);
      if (method === 'model/rerouted') {
        if (params.toModel) run.identity = { ...run.identity, effectiveModel: nativeId(params.toModel) };
        stop('model_rollback');
      } else if (method === 'model/safetyBuffering/updated') {
        // Buffering is a transient status, not acceptance of the offered fasterModel.
        const effectiveModel = nativeId(params.model);
        if (effectiveModel !== plan.modelId) {
          run.identity = { ...run.identity, effectiveModel };
          stop('model_rollback');
        }
      } else if (method === 'thread/tokenUsage/updated' && budget) {
        if (!run.invoked || params.threadId !== run.identity.sessionId || params.turnId !== run.identity.requestId)
          throw new ProviderError('invalid_output');
        const usage = record(params.tokenUsage);
        const total = record(usage.total);
        run.usage = archivalUsage(usage);
        budget.totals(
          {
            ...unavailableUsage(),
            inputTokens: tokenCount(total.inputTokens),
            outputTokens: tokenCount(total.outputTokens),
            cachedTokens: tokenCount(total.cachedInputTokens),
          },
          tokenCount(total.reasoningOutputTokens),
          'unavailable'
        );
        const failure = budget.check();
        if (failure) stop(failure);
      } else if (method === 'rawResponse/completed' && budget) {
        if (typeof params.responseId === 'string') budget.notices?.answered(params.responseId);
      } else if (method === 'rawResponseItem/completed' && budget) {
        const item = record(params.item);
        if (computation && item.type === 'local_shell_call') {
          uncountedCommand = true;
          budget.computation!.unaccounted();
          stop('unsupported_capability', 'command execution without supported raw call accounting');
          return;
        }
        if (runtime && ['function_call', 'custom_tool_call'].includes(item.type)) {
          if (
            !run.invoked ||
            run.completed ||
            params.threadId !== run.identity.sessionId ||
            params.turnId !== run.identity.requestId
          )
            throw new ProviderError('invalid_output');
          const id = nativeId(item.call_id);
          if (item.type === 'function_call' && item.namespace === 'web' && item.name === 'run') {
            if (!plan.capabilities.includes('retrieval')) {
              stop('unsupported_capability', 'retrieval capability for this role');
              return;
            }
            observeWebCall(id, null, codexWebCount(item.arguments));
            let kind: CodexWebKind;
            try {
              kind = codexWebKind(item.arguments);
            } catch (error) {
              if (!(error instanceof ProviderError) || error.kind !== 'unsupported_capability') throw error;
              stop('unsupported_capability', 'single-category web.run arguments');
              return;
            }
            const previous = directWeb.get(id);
            if (internalCalls.has(id) || (previous && previous.args !== item.arguments))
              throw new ProviderError('invalid_output');
            if (!previous) directWeb.set(id, { kind, args: item.arguments, started: false, completed: false });
            observeWebCall(id, kind);
          } else if (
            (item.type === 'custom_tool_call' && item.name === 'exec') ||
            (item.type === 'function_call' &&
              [undefined, 'functions'].includes(item.namespace) &&
              item.name === 'wait') ||
            // R6: a model that calls tools directly, not through `exec`, reaches `submit` as a raw function
            // call of the CH server. It is the same output-only call, counted the same way.
            (submit &&
              item.type === 'function_call' &&
              (item.name === `mcp__${submitServerName}__submit` ||
                (launch?.statementCheck && item.name === `mcp__${submitServerName}__check_statement`) ||
                (launch?.context.declaredStatus && item.name === `mcp__${submitServerName}__status`) ||
                ((item.name === 'submit' ||
                  (launch?.statementCheck && item.name === 'check_statement') ||
                  (launch?.context.declaredStatus && item.name === 'status')) &&
                  [submitServerName, `mcp__${submitServerName}`, `mcp__${submitServerName}__`].includes(
                    item.namespace
                  ))))
          ) {
            if (directWeb.has(id)) throw new ProviderError('invalid_output');
            internalCalls.add(id);
            budget.start(id, 'internal');
          } else if (
            item.type === 'function_call' &&
            [undefined, 'functions'].includes(item.namespace) &&
            ['exec_command', 'write_stdin'].includes(item.name)
          ) {
            // Native shell commands have their own budget kind; they are not tool or retrieval calls.
            if (!computation) {
              stop('unsupported_capability', 'command execution for this role');
              return;
            }
            if (directWeb.has(id) || internalCalls.has(id)) throw new ProviderError('invalid_output');
            // Repeats still validate their kind; only recorder insertion is deduplicated.
            budget.startCommand(id, item.name === 'write_stdin' ? 'input' : 'command', commandText(item));
            if (!commandCalls.has(id)) {
              commandCalls.add(id);
              if (item.name === 'write_stdin') commandPolls.add(id);
              recordCommand(id, item);
            }
          } else {
            // Fixed labels only: provider-supplied names stay in private evidence.
            stop('unsupported_capability', 'native tool surface (unexpected tool; see private capture)');
            return;
          }
          const failure = budget.check();
          if (failure) stop(failure);
          // #147: the model must answer this call's output, so a notice sent now is read with it. An `exec` cell or a
          // submission may be the last call of the turn.
          else if (!internalCalls.has(id)) budget.notices?.deliver();
          return;
        }
        if (runtime && ['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
          budget.notices?.toolResult();
          const id = nativeId(item.call_id);
          if (internalCalls.has(id)) budget.complete(id, null);
          else if (commandCalls.has(id)) {
            unresolvedEmptyCommand(id);
            const text = typeof item.output === 'string' ? item.output : codexOutputText(item.output);
            const result = parseCodexExecOutput(text, commandPolls.has(id));
            budget.completeCommand(id, result.exitCode === 0);
            budget.computation!.record(id, result.output, result);
            if (result.session !== null) budget.computation!.continueAs(result.session, id);
            const failure = budget.check();
            if (failure) stop(failure);
          }
          return;
        }
        if (item.type !== 'web_search_call') return;
        if (
          !run.invoked ||
          run.completed ||
          params.threadId !== run.identity.sessionId ||
          params.turnId !== run.identity.requestId ||
          !plan.capabilities.includes('retrieval')
        ) {
          stop('unsupported_capability', 'raw retrieval event binding');
          return;
        }
        const id = nativeId(item.id);
        const action = item.action?.type;
        // The ordinary ThreadItem drops upstream status. The pinned raw-item
        // notification preserves it; absent/unknown status cannot prove success.
        const failed =
          item.status === 'completed' ? false : ['failed', 'incomplete'].includes(item.status) ? true : null;
        // #42: an item that already settled this built-in search must agree with a later raw status.
        if (builtInCompleted.has(id)) {
          if (builtInCompleted.get(id) !== failed)
            stop('unsupported_capability', 'consistent built-in retrieval status');
          return;
        }
        observeWebCall(
          id,
          action === 'search' ? 'search' : ['open_page', 'find_in_page'].includes(action) ? 'fetch' : null
        );
        rawWebStatus.set(id, failed);
        budget.complete(id, failed);
        if (failed !== null) run.retrieval.complete(id, failed);
        const failure = budget.check();
        if (failure) stop(failure);
        else if (failed === null) stop('unsupported_capability', 'raw retrieval status');
      } else if (method === 'turn/started') setTurn(record(params.turn).id);
      else if (method === 'item/started' || method === 'item/completed') {
        const item = record(params.item);
        if (item.type === 'webSearch') {
          if (run.completed || params.threadId !== run.identity.sessionId || params.turnId !== run.identity.requestId)
            throw new ProviderError('invalid_output');
          if (!plan.capabilities.includes('retrieval')) {
            stop('unsupported_capability', 'retrieval capability for this role');
            return;
          }
          const id = nativeId(item.id);
          if (typeof item.query !== 'string') throw new ProviderError('invalid_output');
          const direct = directWeb.get(id);
          if (direct) {
            // Standalone web.run emits a started item with no action, and reports
            // only a summary action on completion (reference opens can be `other`).
            // Its raw function arguments establish the category. In pinned 0.164,
            // completion is emitted only after the native search request succeeds.
            if (method === 'item/started') direct.started = true;
            else {
              if (!direct.started) throw new ProviderError('invalid_output');
              direct.completed = true;
              budget!.complete(id, false);
              run.retrieval.complete(id, false);
            }
            const failure = budget!.check();
            if (failure) stop(failure);
            return;
          }
          const action = item.action?.type;
          if (builtInWeb) {
            // #42 (live, Codex 0.172.0, gpt-6.2-astra): the built-in search runs inside code mode's `exec` and
            // reports no raw web_search_call. Its item starts with no action. On completion the action is the
            // category: `search` is a search; `other` (live, a page open by reference), `openPage` and `findInPage`
            // are page reads; anything else stays unclassified. Codex 0.172.0 completes the item whether the request
            // succeeded or failed; only a success carries `results`, so a completion without them is a failure (a
            // rare success without results is counted failed, never the reverse). A raw status, when one arrived
            // first, settled the call already, and the item must agree with it.
            if (method === 'item/started') {
              builtInStarted.add(id);
              observeWebCall(id, action === 'search' ? 'search' : null);
            } else {
              if (!builtInStarted.has(id)) throw new ProviderError('invalid_output');
              observeWebCall(
                id,
                action === 'search' ? 'search' : ['other', 'openPage', 'findInPage'].includes(action) ? 'fetch' : null,
                // #156: a built-in search can batch queries (recorded: `action.queries`); each counts.
                Array.isArray(item.action?.queries) ? Math.max(1, item.action.queries.length) : 1
              );
              const failed = !Array.isArray(item.results);
              // A raw status that arrived first settled the call; the item must agree with it, either order.
              if (rawWebStatus.has(id)) {
                if (rawWebStatus.get(id) !== failed) {
                  stop('unsupported_capability', 'consistent built-in retrieval status');
                  return;
                }
              } else if (builtInCompleted.has(id)) {
                // A repeated completion of the same call must give the same verdict.
                if (builtInCompleted.get(id) !== failed) {
                  stop('unsupported_capability', 'consistent built-in retrieval status');
                  return;
                }
              } else {
                builtInCompleted.set(id, failed);
                budget?.complete(id, failed);
                run.retrieval.complete(id, failed);
              }
            }
            const failure = budget?.check();
            if (failure) stop(failure);
            // It runs inside an `exec` cell, whose output the model must answer.
            else if (method === 'item/started') budget?.notices?.deliver();
            return;
          }
          observeWebCall(
            id,
            action === 'search' ? 'search' : ['openPage', 'findInPage'].includes(action) ? 'fetch' : null
          );
          if (budget) {
            if (method === 'item/completed') budget.complete(id, null);
            const failure = budget.check();
            if (failure) {
              stop(failure);
              return;
            }
          }
          // Historical receipts retain the original completion semantics. New
          // profiles require the matching raw-item status before retrieval passes.
          if (!budget && method === 'item/completed') run.retrieval.complete(id);
        } else if (item.type === 'agentMessage' && method === 'item/completed') {
          if (typeof item.text !== 'string') throw new ProviderError('invalid_output');
          // A solve's pre-attempt checkpoint is stated in a message, in order with its tool calls.
          budget?.assistantText(item.text, typeof item.id === 'string' ? item.id : '');
          if (item.phase !== 'commentary') finalText = item.text;
        } else if (computation && item.type === 'commandExecution') {
          // Direct exec can also emit structured items; nested code-mode calls may not. Raw call IDs
          // are the accounting source in either case, so these companion items never count twice.
          const id = nativeId(item.id);
          commandItems.add(id);
          if (budget!.observes && typeof item.command === 'string' && item.command.length > 0) {
            const pending = pendingEmptyCommands.get(id);
            if (pending) {
              budget!.computation!.start(id, item.command, pending.cwd);
              pendingEmptyCommands.delete(id);
            } else if (!commandCalls.has(id)) nativeCommandHints.set(id, item.command);
          }
          if (method === 'item/completed' && !commandCalls.has(id)) {
            uncountedCommand = true;
            budget!.computation!.unaccounted();
            stop('unsupported_capability', 'command execution without supported raw call accounting');
          }
        } else if (
          submit &&
          launch?.statementCheck &&
          item.type === 'mcpToolCall' &&
          item.server === submitServerName &&
          item.tool === 'check_statement'
        ) {
          // Advisory compiler diagnostics never freeze a submission.
          budget?.notices?.worked();
        } else if (
          submit &&
          launch?.context.declaredStatus &&
          item.type === 'mcpToolCall' &&
          item.server === submitServerName &&
          item.tool === 'status'
        ) {
          if (method === 'item/completed' && item.status === 'completed' && !item.error)
            live.status(item.result?.content);
        } else if (
          submit &&
          item.type === 'mcpToolCall' &&
          item.server === submitServerName &&
          item.tool === 'submit'
        ) {
          // R6: a `submit` call (#50 S0: `item/started` and `item/completed` of this type). Its verdict and
          // value are the server's own record, read when the process has ended. Any other MCP call is an
          // unexpected item, as before. The first call the stream shows as completed, not failed, fixes
          // whether the retrieval evidence was complete at that moment.
          budget?.notices?.worked();
          // An accepted output is final: nothing more is said to the session.
          if (method === 'item/completed' && item.status === 'completed') budget?.notices?.close();
          if (
            run.launch &&
            method === 'item/completed' &&
            item.status === 'completed' &&
            run.launch.evidencedAtAcceptance === undefined
          ) {
            const missing = run.retrieval.missing(request);
            run.launch.evidencedAtAcceptance = !missing;
            if (missing) run.launch.evidenceFailure = { kind: missing.kind, detail: missing.detail };
          }
        } else if (!['agentMessage', 'userMessage', 'reasoning', 'plan', 'contextCompaction'].includes(item.type)) {
          // #57 R3a/R3b: on a go-v2 execution an item type this adapter does not know is in the private
          // capture, counted and skipped. An item that is a tool this launch did not grant actually being
          // used still stops it.
          if (run.launch && !ungrantedToolItems.includes(String(item.type)))
            run.launch.unknownFrames = (run.launch.unknownFrames ?? 0) + (method === 'item/completed' ? 1 : 0);
          else stop('unsupported_capability', 'event surface (unexpected item type; see private capture)');
        }
      } else if (method === 'error') {
        const failure = beforeOutput(classifyFailure(params.error), params.error);
        if (params.willRetry !== true) noteOutputCap(params.error);
        // A refusal Codex would retry is stopped at once, before the request is made again. One it will not retry has
        // ended the turn: the completed turn that follows is waited for, as after any other such error (#179).
        if (failure === 'refusal' && stopOnSafetyRefusal(launch))
          stop('refusal', undefined, false, params.willRetry === false);
        else if (run.launch && params.willRetry === true) {
          // #57 R3c: the harness's own retries are observed, whatever their number or cause. The wall
          // clock bounds them, and a failure that ends the turn arrives as one.
          run.launch.transportRetries = (run.launch.transportRetries ?? 0) + 1;
          emit({ kind: 'activity', activity: 'retrying', toolCalls });
        } else if (params.willRetry === true && ['transport', 'rate_limited'].includes(failure) && ++retries <= 8)
          emit({ kind: 'activity', activity: 'retrying', toolCalls });
        else stop(failure, undefined, false, params.willRetry === false);
      } else if (method === 'turn/completed') {
        const turn = record(params.turn);
        if (controlled) observeTerminal(params);
        uncountedCommand ||= [...commandItems].some((id) => !commandCalls.has(id));
        if (uncountedCommand) {
          budget!.computation!.unaccounted();
          stop('unsupported_capability', 'command execution without supported raw call accounting');
        }
        budget?.finish();
        setTurn(turn.id);
        if (run.launch && typeof turn.status === 'string' && /^[a-z0-9_]{1,100}$/.test(turn.status))
          run.launch.terminalStatus = turn.status;
        if (turn.status !== 'completed') {
          noteOutputCap(turn.error);
          stop(beforeOutput(classifyFailure(turn.error ?? turn.status), turn.error), undefined, false);
        } else if (!uncountedCommand) run.completed = true;
        complete();
      } else if (method === 'account/rateLimits/updated') {
        // U1c: the latest report of a used-up window is when a usage stop can resume.
        const reset = codexUsageReset(params);
        if (run.launch && reset) run.launch.usageResetsAt = reset;
        const paid = credits?.during(params);
        if (paid && !paidCredits!.allowed && !run.completed && !run.failure) {
          paidCredits!.hold(paid.resetsAt);
          stop('allowance_exhausted');
        }
      } else if (run.launch && !knownNotifications.has(method))
        // #57 R3a: a notification this adapter does not know.
        run.launch.unknownFrames = (run.launch.unknownFrames ?? 0) + 1;
    }
  );
  attach(rpc.process);
  try {
    const initializedVersion = await rpc.initialize(!!budget);
    if (run.harness && initializedVersion !== run.harness.initializedVersion) {
      run.harness = { ...run.harness, initializedVersion };
      emit({ kind: 'harness', harness: run.harness });
    }
    const auth = await rpc.request('account/read', { refreshToken: false });
    checkAccount(auth, plan.mode);
    const requirements = retrieval ? (await rpc.request('configRequirements/read', null)).requirements : null;
    const cfg = await rpc.request('config/read', { includeLayers: runtime, cwd });
    checkConfig(
      record(cfg.config),
      true,
      runtime && { modelId: plan.modelId, prepared: prepared.controls },
      cfg,
      computation ? launched : null,
      submit,
      launch?.context.declaredStatus,
      launch?.statementCheck,
      plan.mode === 'api_key'
    );
    if (cfg.config.web_search !== (retrieval ? 'live' : 'disabled'))
      throw new ProviderError('unsupported_capability', 'web search mode readback');
    // Effective config alone may still show the requested mode before managed restrictions
    // are applied. An empty allowed list permits only disabled; null means unconstrained.
    const allowedModes = requirements === null ? null : record(requirements).allowedWebSearchModes;
    if (retrieval && allowedModes != null && (!Array.isArray(allowedModes) || !allowedModes.includes('live')))
      throw new ProviderError('unsupported_capability', 'managed live web search permission');
    await checkModel(rpc, plan);
    if (credits && !paidCredits!.allowed) {
      const limits = await accountLimits(() => rpc.request('account/rateLimits/read', undefined));
      const paid = limits === unreadLimits ? { resetsAt: null, unread: true } : credits.before(limits);
      if (paid) {
        if (run.launch && paid.resetsAt) run.launch.usageResetsAt = paid.resetsAt;
        paidCredits!.hold(paid.resetsAt, paid.unread);
        throw new ProviderError('allowance_exhausted');
      }
    }
    await rpc.process.beginCapture();
    const thread = await rpc
      .request('thread/start', {
        model: plan.modelId,
        modelProvider: plan.mode === 'api_key' ? paidProvider : 'openai',
        cwd,
        ephemeral: true,
        // 0.164 gates raw item status in thread_lifecycle before its typed handler.
        // This per-thread opt-in changes telemetry only; host tools stay disabled.
        ...(budget ? { experimentalRawEvents: true } : {}),
        approvalPolicy: 'never',
        // A named profile cannot be combined with a sandbox mode; its echo is checked below.
        ...(computation ? { permissions: codexSolvePermissionProfile } : { sandbox: 'read-only' }),
        baseInstructions: request.system,
        developerInstructions: computation
          ? codexComputationControlsFor(plan.modelId).developer_instructions
          : runtime
            ? codexRuntimeControlsFor(plan.modelId, prepared.controls).developer_instructions
            : '',
        config: {
          model_reasoning_effort: plan.effort,
          model_instructions_file: path.join(prepared.directory, 'system.txt'),
        },
      })
      .catch((error: unknown) => {
        // A definitive invalid-params reply proves the thread controls are unsupported
        // (for example, raw retrieval events on a harness lacking them). No turn exists.
        throw error instanceof RpcResponseError && error.rejectedRequest
          ? new ProviderError('unsupported_capability', 'app-server thread/start parameters')
          : error;
      });
    const reportedEffort = thread.reasoningEffort == null ? null : keySchema.safeParse(thread.reasoningEffort);
    if (reportedEffort && !reportedEffort.success) throw new ProviderError('invalid_output');
    run.identity = {
      ...run.identity,
      sessionId: nativeId(record(thread.thread).id),
      // A notification in the same frame batch may already have exposed a reroute.
      effectiveModel: run.identity.effectiveModel ?? nativeId(thread.model),
      effectiveEffort: reportedEffort?.success ? reportedEffort.data : null,
    };
    emit({ kind: 'identity', identity: { ...run.identity } });
    if (thread.model !== plan.modelId || thread.reasoningEffort !== plan.effort)
      throw new ProviderError('model_rollback');
    if (
      thread.modelProvider !== (plan.mode === 'api_key' ? paidProvider : 'openai') ||
      !(computation
        ? thread.activePermissionProfile?.id === codexSolvePermissionProfile &&
          thread.sandbox?.type === 'workspaceWrite' &&
          thread.sandbox.networkAccess === false
        : thread.sandbox?.type === 'readOnly') ||
      thread.approvalPolicy !== 'never' ||
      !Array.isArray(thread.instructionSources) ||
      thread.instructionSources.length !== 0
    )
      throw new ProviderError('unsupported_capability', 'thread sandbox/approval/instruction echo');
    await flushEvents();
    if (rpc.process.failure) throw new ProviderError(rpc.process.failure, null, rpc.process.stoppedAt);
    signal.throwIfAborted();
    budget?.checkDispatchDeadline(deadline);
    let turn: Record<string, any>;
    // #147: what the client tells the running turn. Codex refuses it once the turn has ended, which costs nothing.
    if (takesNotices(request))
      budget?.notices?.open((text, taken) => {
        const { sessionId: threadId, requestId: expectedTurnId } = run.identity;
        if (expectedTurnId !== null)
          rpc.offer(
            'turn/steer',
            { threadId, expectedTurnId, input: [{ type: 'text', text, text_elements: [] }] },
            taken
          );
      });
    try {
      turn = await rpc.request(
        'turn/start',
        {
          threadId: run.identity.sessionId,
          input: [{ type: 'text', text: request.user, text_elements: [] }],
          model: plan.modelId,
          effort: plan.effort,
          // Scout latency (L1): with `submit` offered, its accepted value is the output; the final message is free.
          ...(launch?.submitOnly
            ? {}
            : {
                outputSchema: launch
                  ? launch.grammar
                  : outputSchema(request.task.kind, (request as ExecutionRequest).task.profile, outcomeBranches),
              }),
        },
        () => {
          run.invoked = true;
          if (budget) budget.providerSubmission = 'submitted';
        },
        () => {
          signal.throwIfAborted();
          budget?.checkDispatchDeadline(deadline);
        }
      ); // Once stdin accepts the write, a lost reply or asynchronous write error is uncertain.
    } catch (error) {
      // Only a definite invalid-request/params response before any observed turn proves
      // rejection. Internal errors, lost replies and already-observed work remain uncertain.
      // providerSubmission stays `submitted`: it records that the turn request was written (#23 §1.3),
      // which a rejection reply does not undo; only the provider-work claim is withdrawn.
      if (error instanceof RpcResponseError && error.rejectedRequest && run.identity.requestId === null)
        run.invoked = false;
      if (error instanceof RpcResponseError && error.inputTooLarge)
        throw new ProviderError(
          'input_too_large',
          turnInputTooLarge(run.harness?.initializedVersion ?? run.harness?.version ?? null)
        );
      throw error;
    }
    setTurn(record(turn.turn).id);
    await Promise.race([completed, rpc.process.done]);
  } catch (error) {
    if (!run.failure)
      run.localStop = localStopReason(
        error instanceof ProviderError ? error.kind : signal.aborted ? 'cancelled' : 'transport'
      );
    run.failure ??= error instanceof ProviderError ? error.kind : signal.aborted ? 'cancelled' : 'transport';
    if (!run.invoked) {
      const at = rpc.process.stoppedAt ?? (error instanceof ProviderError ? error.observedAt : Date.now());
      if (run.failure === 'cancelled' && at >= deadline) {
        run.failure = 'timeout';
        run.localStop = localStopReason(run.failure);
        budget?.stopped('timeout', true);
      }
      if (launch) budget?.finish(Math.min(at, deadline));
    }
    // A host request refused while an RPC was pending rejects that RPC generically; name it.
    if (run.failure === 'unsupported_capability' && rpc.refusal) run.detail ??= named(rpc.refusal);
    // K4: the turn's length, as the app-server or this adapter counted it, is named the same way.
    if (run.failure === 'input_too_large' && error instanceof ProviderError) run.detail ??= error.detail ?? null;
    if (run.failure === 'unsupported_capability' && error instanceof ProviderError)
      run.detail ??= (
        withHarness(error, 'Codex', run.harness?.initializedVersion ?? run.harness?.version ?? null) as ProviderError
      ).detail;
  } finally {
    live.close();
    if (launch && run.completed && run.terminal?.status === 'completed' && !run.failure) rpc.process.finishTurn();
    else rpc.process.stop();
    await rpc.process.done;
    run.localProcess = rpc.process.localProcessStopped ? 'stopped' : 'unknown';
    if (!run.failure) run.localStop = localStopReason(rpc.process.failure);
    // A disconnect or cutoff can omit turn/completed after a command-start notice. Reconcile
    // the final inventory after draining the native process as well as on normal turn completion.
    for (const id of pendingEmptyCommands.keys()) unresolvedEmptyCommand(id);
    if (uncountedCommand || [...commandItems].some((id) => !commandCalls.has(id))) budget!.computation!.unaccounted();
    if (rpc.refusal && (run.failure ?? rpc.process.failure) === 'unsupported_capability')
      run.detail ??= named(rpc.refusal);
    if (rpc.process.deadlineExpired && (run.failure ?? rpc.process.failure) === 'timeout' && !run.completed)
      budget?.stopped('timeout', true);
    run.failure ??= rpc.process.failure;
    if (!run.completed && !run.failure) {
      run.failure = 'transport';
      run.localStop = 'transport';
    }
    // A later native error does not erase research already received in a completed message.
    if (finalText !== null) {
      try {
        run.returned = JSON.parse(finalText);
      } catch {
        const kind = classifyFailure(finalText) === 'refusal' ? 'refusal' : 'invalid_output';
        if (launch && kind === 'invalid_output') {
          // go-v2: a final message that is not JSON is a refused output. It is read like any other returned
          // value, so the receipt names the failed path and rule (R1d) instead of a stream fault.
          run.returned = finalText;
        } else if (launch?.submit && run.launch) {
          // Whether this message is the output at all is known only once the tool's record is read.
          run.launch.envelopeFailure = kind;
        } else {
          if (!run.failure && kind === 'invalid_output') run.detail ??= 'the final message is not JSON';
          run.failure ??= kind;
        }
      }
    }
  }
  return run;
}
