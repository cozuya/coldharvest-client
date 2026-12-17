import { directoryHandlePath, resourceForkBytes } from '../persistence/directory-handle.ts';
// Solve-only computation in Codex's own sandbox (#15 C03). Only a computation-enabled solve gets a
// named permission profile: the whole filesystem read-only, its own scratch directory writable,
// credentials and ColdHarvest state denied, and no network. Every other role keeps read-only.
import * as fs from 'node:fs/promises';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { protectRunIndexHome, runIndexLockName } from '../persistence/run-index-file.ts';
import { codexRuntimeControlsFor, codexUsesBuiltInWeb } from './codex-runtime.ts';
import { NativeProcess, startupProbe, type MacSolveBinding } from './process.ts';
import { ProviderError, SandboxUnavailableError, sandboxRefused } from './types.ts';
import { VerificationProofSetupError } from '../launch/verification-scratch.ts';
import type { VerificationToolchain } from '../launch/verification-toolchain.ts';

export const codexSolvePermissionProfile = 'coldharvest_solve';
const profileKey = `permissions.${codexSolvePermissionProfile}`;
export type Access = 'read' | 'write' | 'deny';
export const proofFilesystem = { '<lean-runtime>': 'read', '<lean-packages>': 'read' } as const;

export function codexProofControls(controls: Readonly<Record<string, unknown>>) {
  const key = profileKey + '.filesystem';
  return { ...controls, [key]: { ...(controls[key] as Record<string, Access>), ...proofFilesystem } };
}

// The acknowledged input binds these tokens, never host paths: a later container launch mounts the
// same scratch and resolves the same tokens. Codex cannot deny the whole home directory, because it
// re-executes its own binary (normally installed under it) inside the sandbox. The rest of HOME and
// system files stay readable: a documented read-confinement gap, accepted for owner dogfooding.
export const codexSandboxFilesystem: Readonly<Record<string, Access>> = Object.freeze({
  '/': 'read',
  '<executions>': 'deny',
  '<scratch-root>': 'deny',
  // Short private runtime directories of Claude Code lanes (sandbox sockets, command TMPDIR).
  '<runtime-root>': 'deny',
  '<state>': 'deny',
  '<config>': 'deny',
  // Native homes at their override and at the default: a relocated home may leave old tokens behind.
  '<codex-home>': 'deny',
  '<home>/.codex': 'deny',
  '<claude-config>': 'deny',
  '<home>/.claude': 'deny',
  '<home>/.claude.json': 'deny',
  '<home>/.ssh': 'deny',
  '<home>/.gnupg': 'deny',
  '<home>/.aws': 'deny',
  '<home>/.azure': 'deny',
  // gh follows GH_CONFIG_DIR, then XDG_CONFIG_HOME; gcloud follows CLOUDSDK_CONFIG, else ~/.config.
  '<gh-config>': 'deny',
  '<config-home>/gh': 'deny',
  '<home>/.config/gh': 'deny',
  '<gcloud-config>': 'deny',
  '<home>/.config/gcloud': 'deny',
  '<home>/.docker': 'deny',
  '<home>/.kube': 'deny',
  '<home>/.netrc': 'deny',
  '<home>/.git-credentials': 'deny',
  '<home>/.npmrc': 'deny',
  '<home>/.pypirc': 'deny',
  '<scratch>': 'write',
});

/** Restore the original inline TOML order after reading canonically sorted preparation JSON. */
export function orderCodexFilesystem(controls: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const key = profileKey + '.filesystem';
  const value = controls[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return controls;
  const entries = new Map(Object.entries(value));
  const preferred = [...Object.keys(codexSandboxFilesystem), ...Object.keys(proofFilesystem)];
  const order = new Set([...preferred, ...entries.keys()]);
  return {
    ...controls,
    [key]: Object.fromEntries(
      [...order].filter((token) => entries.has(token)).map((token) => [token, entries.get(token)])
    ),
  };
}

// The computation rules every model's solve shares, after its own retrieval sentence.
const computationRules =
  'For computation, use only exec_command, and write_stdin for a command you started. Commands run in a sandbox: the working directory is your private scratch directory and the only writable location, other files are read-only or unavailable, and there is no network access. Do not use apply_patch, MCP resources, agents, escalated permissions, host execution or user input.';
export const codexComputationInstructions =
  'Use the direct web.run tool for retrieval: search_query for searches, and open/find/click/screenshot for page reading. Keep searches separate from page reading; do not combine them in one invocation. Other web actions are unavailable. ' +
  computationRules;

// #42: the same computation rules for a model that keeps its built-in web search (see codexReservedWebRunModels).
export const codexBuiltInWebComputationInstructions =
  'Use the built-in web search for retrieval: searches, and opening or finding text in pages. Keep searches separate from page reading. Other web actions are unavailable. ' +
  computationRules;

// Prepared (tokenized) controls of a computation-enabled solve, on top of the profile runtime controls.
export const codexComputationControls: Readonly<Record<string, unknown>> = Object.freeze({
  'features.code_mode.direct_only_tool_namespaces': ['web', 'functions'],
  developer_instructions: codexComputationInstructions,
  default_permissions: codexSolvePermissionProfile,
  [`${profileKey}.filesystem`]: codexSandboxFilesystem,
  [`${profileKey}.network.enabled`]: false,
});

/** The computation controls a model is launched with: only the retrieval instructions differ. */
export const codexComputationControlsFor = (modelId: string): Readonly<Record<string, unknown>> =>
  codexUsesBuiltInWeb(modelId)
    ? Object.freeze({
        ...codexComputationControls,
        'features.code_mode.direct_only_tool_namespaces': ['functions'],
        developer_instructions: codexBuiltInWebComputationInstructions,
      })
    : codexComputationControls;

export const isCodexComputation = (controls: Readonly<Record<string, unknown>>): boolean =>
  Object.hasOwn(controls, 'default_permissions');

// Exact acknowledged computation controls (tokenized), never a partial or hand-edited variant.
export function hasCodexComputationControls(controls: Readonly<Record<string, unknown>>, modelId: string): boolean {
  return Object.entries({ ...codexRuntimeControlsFor(modelId), ...codexComputationControlsFor(modelId) }).every(
    ([key, value]) => canonicalTransportJson(controls[key] ?? null) === canonicalTransportJson(value)
  );
}

export interface SandboxLocations {
  readonly scratch: string;
  readonly macBinding?: MacSolveBinding;
  readonly scratchRoot: string;
  readonly executions: string;
  // Parent of every lane's short runtime directory; `runtime` is this lane's own (Claude Code only).
  readonly runtimeRoot: string;
  readonly runtime?: string;
  readonly temporaryName?: string;
  // Issue 28 B05: this lane's application-owned, read-only budget status file (go-v1.6 computed solves).
  readonly status?: string;
  readonly verificationToolchain?: VerificationToolchain;
}
// Unix socket paths are limited to about 104-108 bytes, so Claude Code's sandbox runtime cannot live
// under the long evidence/scratch paths or an arbitrary TMPDIR. Every lane's runtime directory is under
// this short parent in the system /tmp (resolved, since macOS links it to /private/tmp).
export function sandboxRuntimeRoot(): string {
  let base = '/tmp';
  try {
    base = realpathSync(base);
  } catch {}
  return path.join(base, `coldharvest-${process.getuid?.() ?? 'user'}`);
}

// Codex skips a missing deny path. Materialize this shared parent before either lane starts,
// so a later Claude runtime cannot appear through the Codex sandbox's read-only root mount.
export async function prepareSandboxRuntimeRoot(root = sandboxRuntimeRoot()): Promise<string> {
  try {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const info = await fs.lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077 || info.uid !== process.getuid?.())
      throw new Error('unsafe runtime root');
    return root;
  } catch {
    throw new ProviderError('storage');
  }
}
export async function checkMacDirectory(directory: string): Promise<void> {
  if (process.platform !== 'darwin') return;
  const handle = await fs.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const parent = await directoryHandlePath(handle);
    const probe = path.join(parent, '.ch-volume-check-' + randomUUID());
    const file = await fs.open(probe, 'wx', 0o600);
    try {
      await resourceForkBytes(file);
    } finally {
      try {
        await file.close();
      } finally {
        await fs.unlink(probe);
      }
    }
  } finally {
    await handle.close();
  }
}

export async function checkMacSolveJob(
  directory: string,
  signal: AbortSignal,
  macBinding?: MacSolveBinding
): Promise<void> {
  if (process.platform !== 'darwin') return;
  await checkMacDirectory(directory);
  const root = await prepareSandboxRuntimeRoot();
  await checkMacDirectory(root);
  await withMacProbeJob(async (solveDirectory) => {
    const native = new NativeProcess({
      binary: '/bin/sleep',
      args: ['30'],
      cwd: directory,
      macBinding,
      solveDirectory,
      env: { PATH: '/usr/bin:/bin' },
      signal,
      timeoutMs: 15000,
    });
    try {
      await native.ready;
    } finally {
      native.stop();
      await native.done;
    }
    if (native.failure || !native.localProcessStopped || native.exitCode === 0)
      throw new ProviderError('unsupported_capability', 'teardown of a live macOS solve job');
  });
}

// Metadata and sandbox probes use the same launchd context as a solve. Their stop
// receipts and cleanup identity cannot be mistaken for a dispatched research task.
export async function withMacProbeJob<T>(run: (directory?: string) => Promise<T>, computation = true): Promise<T> {
  if (!computation || process.platform !== 'darwin') return run();
  const directory = await fs.mkdtemp(path.join(await prepareSandboxRuntimeRoot(), 'probe-'));
  try {
    return await run(directory);
  } finally {
    // Keep an unconfirmed job identity available for participant diagnosis.
    if ((await fs.readdir(directory)).some((name) => name.endsWith('.owner')))
      throw new ProviderError('transport', 'unconfirmed macOS readiness job teardown');
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// TMPDIR of the harness and its commands: inside scratch, so Codex's own sandbox helper files and
// command temporaries stay in the writable area instead of the evidence directory.
export const sandboxTemporary = (locations: SandboxLocations): string =>
  path.join(sandboxWorkDirectory(locations.scratch), locations.temporaryName ?? 'tmp');

function home(env: Readonly<NodeJS.ProcessEnv>, key: string, fallback: string): string {
  const configured = env[key];
  return configured && path.isAbsolute(configured) ? path.resolve(configured) : fallback;
}

// Resolve existing parent links even when the final credential path does not exist. A dangling
// link, loop, inaccessible parent or non-directory ancestor is ambiguous, not a missing store.
function canonicalSandboxPath(location: string, proof = false): string {
  const unresolved = () =>
    proof
      ? new VerificationProofSetupError('a local proof sandbox path could not be resolved', location)
      : new ProviderError('unsupported_capability', 'sandbox path resolution');
  let parent = location;
  const missing: string[] = [];
  for (;;) {
    try {
      lstatSync(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path.dirname(parent)) throw unresolved();
      missing.unshift(path.basename(parent));
      parent = path.dirname(parent);
      continue;
    }
    try {
      // Use kernel path semantics: the JS implementation can collapse a symlink target's
      // link/.. before following link, masking a different directory from the one opened.
      const bytes = realpathSync.native(parent, { encoding: 'buffer' });
      const canonical = bytes.toString('utf8');
      if (!Buffer.from(canonical).equals(bytes)) throw new Error('non-UTF-8 path');
      if (missing.length && !statSync(canonical).isDirectory()) throw new Error('non-directory ancestor');
      return path.join(canonical, ...missing);
    } catch {
      throw unresolved();
    }
  }
}

// Seatbelt compares physical paths, including for the working directory. Preserve the
// participant's spelling in saved preparations and resolve it only at the native boundary.
export const sandboxWorkDirectory = (directory: string): string =>
  process.platform === 'darwin' ? canonicalSandboxPath(directory) : directory;

const within = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent === path.parse(parent).root ? parent : `${parent}${path.sep}`);

// Host paths for the launch only. Any ambiguity (two tokens naming one path differently, a denied
// path inside scratch) fails closed before a native process starts.
export function resolveSandboxFilesystem(
  tokens: Readonly<Record<string, unknown>>,
  locations: SandboxLocations,
  env: Readonly<NodeJS.ProcessEnv>,
  canonicalDenials = process.platform === 'darwin'
): Record<string, Access> {
  const user = env.HOME && path.isAbsolute(env.HOME) ? path.resolve(env.HOME) : null;
  if (!user) throw new ProviderError('unsupported_capability', 'home directory for sandbox read confinement');
  if (canonicalDenials) {
    // Lexically collapsing "link/.." before resolving links can deny a different directory than
    // the native harness opens from the original environment. Do not guess at that spelling.
    const configured = [
      env.HOME,
      env.XDG_CONFIG_HOME,
      env.XDG_STATE_HOME,
      env.CODEX_HOME,
      env.CLAUDE_CONFIG_DIR,
      env.GH_CONFIG_DIR,
      env.CLOUDSDK_CONFIG,
      locations.scratch,
      locations.scratchRoot,
      locations.executions,
      locations.runtimeRoot,
      locations.runtime,
    ];
    if (configured.some((value) => value && path.isAbsolute(value) && value.split(path.sep).includes('..')))
      throw new ProviderError('unsupported_capability', 'unambiguous sandbox filesystem layout');
  }
  const configHome = home(env, 'XDG_CONFIG_HOME', path.join(user, '.config'));
  const values: Record<string, string> = {
    '<scratch>': path.resolve(locations.scratch),
    '<scratch-root>': path.resolve(locations.scratchRoot),
    '<executions>': path.resolve(locations.executions),
    '<runtime-root>': path.resolve(locations.runtimeRoot),
    ...(locations.runtime ? { '<runtime>': path.resolve(locations.runtime) } : {}),
    '<state>': path.join(home(env, 'XDG_STATE_HOME', path.join(user, '.local', 'state')), 'coldharvest'),
    '<config-home>': configHome,
    '<config>': path.join(configHome, 'coldharvest'),
    '<codex-home>': home(env, 'CODEX_HOME', path.join(user, '.codex')),
    '<claude-config>': home(env, 'CLAUDE_CONFIG_DIR', path.join(user, '.claude')),
    '<gh-config>': home(env, 'GH_CONFIG_DIR', path.join(configHome, 'gh')),
    '<gcloud-config>': home(env, 'CLOUDSDK_CONFIG', path.join(user, '.config', 'gcloud')),
    '<home>': user,
  };
  const scratch = values['<scratch>']!;
  const resolved: Record<string, Access> = {};
  const physicalAccess = new Map<string, Access>();
  const writable = [scratch, values['<runtime>']]
    .filter((own): own is string => !!own)
    .map((own) => ({
      spelling: own,
      physical: canonicalDenials ? canonicalSandboxPath(own, !!locations.verificationToolchain) : own,
    }));
  const lean = locations.verificationToolchain;
  const proofPaths: Record<keyof typeof proofFilesystem, string> | null = lean
    ? { '<lean-runtime>': path.dirname(lean.bin), '<lean-packages>': lean.packages }
    : null;
  const leanRead = proofPaths ? Object.values(proofPaths) : [];
  if (
    leanRead.some(
      (location) =>
        !path.isAbsolute(location) ||
        /[*?[\]{}]/.test(location) ||
        canonicalSandboxPath(location, !!locations.verificationToolchain) !== location ||
        writable.some((own) => within(location, own.physical) || within(own.physical, location))
    )
  )
    throw new VerificationProofSetupError(
      'read-only pinned Lean directories are unavailable',
      'The proof tool directories must be canonical, distinct from writable scratch, and readable.'
    );
  // A private home subtree may resolve outside HOME on this Mac. Both native
  // adapters must deny its physical destination even when the parent is denied.
  const hostTokens =
    process.platform === 'darwin'
      ? {
          ...tokens,
          ...Object.fromEntries(
            Object.entries(codexSandboxFilesystem).filter(
              ([token, access]) => token.startsWith('<home>/') && access === 'deny'
            )
          ),
          '<home>/Library/Keychains': 'deny',
        }
      : tokens;
  for (const [token, access] of Object.entries(hostTokens)) {
    if (access !== 'read' && access !== 'write' && access !== 'deny')
      throw new ProviderError('unsupported_capability', 'sandbox filesystem access mode');
    const match = /^(<[a-z-]+>)(\/.*)?$/.exec(token);
    const host =
      token === '/' ? '/' : match && values[match[1]!] ? path.join(values[match[1]!]!, match[2] ?? '') : null;
    if (!host) throw new ProviderError('unsupported_capability', 'sandbox filesystem location');
    // Both harnesses accept glob patterns here: a literal path containing glob syntax could match
    // something else and leave the intended location unconfined.
    if (/[*?[\]{}]/.test(host))
      throw new ProviderError('unsupported_capability', 'sandbox path without glob characters');
    const physical = canonicalDenials ? canonicalSandboxPath(host, !!locations.verificationToolchain) : host;
    if (/[*?[\]{}]/.test(physical))
      throw new ProviderError('unsupported_capability', 'sandbox path without glob characters');
    if ((physicalAccess.get(physical) ?? access) !== access)
      throw new ProviderError('unsupported_capability', 'unambiguous sandbox filesystem layout');
    // Claude denies all of HOME and can re-allow these two pinned directories.
    // A credential alias or any other denied path must never gain that exception.
    if (access === 'deny' && token !== '<home>' && leanRead.length) {
      const denied = canonicalDenials ? physical : canonicalSandboxPath(host, !!locations.verificationToolchain);
      if (leanRead.some((location) => within(location, denied) || within(denied, location)))
        throw new VerificationProofSetupError(
          'Lean directories overlap a denied store',
          'The proof compiler and Mathlib must be outside denied stores. Keep data and state in separate directories.'
        );
    }
    physicalAccess.set(physical, access);
    if (
      access === 'deny' &&
      writable.some(
        (own) =>
          within(physical, own.physical) ||
          // A deliberate denied parent (state/scratch-root) may re-allow its own scratch. A
          // credential alias pointing at that parent must not acquire the same exception.
          (within(own.physical, physical) && token !== '<home>' && !within(own.spelling, host))
      )
    )
      throw new ProviderError('unsupported_capability', 'unambiguous sandbox filesystem layout');
    // bwrap cannot mount over a symlink. Mask its canonical target; the original alias resolves
    // into that same mask. Resolve before pruning, so a nested link escaping a denied parent
    // still contributes its otherwise-readable target. Read/write spellings do not gain aliases.
    // Codex resolves the writable path itself before re-binding it beneath a denied parent;
    // the actual native check exercises a symlinked HOME with scratch under canonical state.
    const mounted = process.platform === 'darwin' || (canonicalDenials && access === 'deny') ? physical : host;
    if ((resolved[mounted] ?? access) !== access)
      throw new ProviderError('unsupported_capability', 'unambiguous sandbox filesystem layout');
    resolved[mounted] = access;
  }
  if (scratch === '/' || resolved[sandboxWorkDirectory(scratch)] !== 'write')
    throw new ProviderError('unsupported_capability', 'writable sandbox scratch directory');
  // bwrap cannot mount an existing denied path inside an already denied parent (it fails to start), and
  // the parent already hides it. A writable scratch nested inside a denied parent is supported.
  const denied = Object.keys(resolved).filter((host) => resolved[host] === 'deny');
  for (const host of denied)
    if (denied.some((parent) => parent !== host && host.startsWith(parent === '/' ? '/' : `${parent}${path.sep}`)))
      delete resolved[host];
  if (proofPaths)
    for (const token of Object.keys(proofFilesystem) as (keyof typeof proofFilesystem)[])
      resolved[proofPaths[token]] = proofFilesystem[token];
  return resolved;
}

export async function prepareCodexRunIndex(userHome: string): Promise<void> {
  try {
    await protectRunIndexHome(userHome);
  } catch {
    throw new ProviderError('storage');
  }
}

export function resolveCodexControls(
  controls: Readonly<Record<string, unknown>>,
  locations: SandboxLocations | null,
  env: Readonly<NodeJS.ProcessEnv>
): Record<string, unknown> {
  if (!isCodexComputation(controls)) return { ...controls };
  if (!locations) throw new ProviderError('unsupported_capability', 'sandbox scratch directory');
  const tokens = orderCodexFilesystem(controls)[`${profileKey}.filesystem`];
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens))
    throw new ProviderError('unsupported_capability', 'sandbox filesystem profile');
  const filesystem = {
    ...tokens,
    // The new host-local index needs confinement even for already acknowledged inputs.
    [`<home>/${runIndexLockName}`]: 'deny',
  };
  const variables = codexCommandVariables(locations);
  const desktop = controls['shell_environment_policy.set'];
  if (desktop !== undefined) {
    if (canonicalTransportJson(desktop) !== canonicalTransportJson(codexDesktopCommandEnvironment))
      throw new ProviderError('unsupported_capability', 'acknowledged desktop command settings');
    Object.assign(variables, codexDesktopCommandEnvironment);
  }
  return {
    ...controls,
    [`${profileKey}.filesystem`]: resolveSandboxFilesystem(filesystem, locations, env, true),
    // Add the host-local budget status path only at launch.
    'shell_environment_policy.set': variables,
  };
}

// Codex -c values are TOML. A table cannot use dotted keys (paths contain dots), so it is an
// inline table of JSON-quoted keys; JSON string escapes are valid TOML basic-string escapes.
export function tomlValue(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const quote = (text: string) => JSON.stringify(text).replaceAll('\u007f', '\\u007f');
    return `{${Object.entries(value)
      .map(([key, item]) => `${quote(key)} = ${typeof item === 'string' ? quote(item) : tomlValue(item)}`)
      .join(', ')}}`;
  }
  return JSON.stringify(value);
}

// Issue 28 B04: `inherit = "core"` drops NODE_DISABLE_COMPILE_CACHE from command environments, so the
// computation launch sets exactly this one variable through the supported command-environment control.
export const codexCommandEnvironment: Readonly<Record<string, string>> = Object.freeze({
  NODE_DISABLE_COMPILE_CACHE: '1',
});
// Issue 28 B05: a go-v1.6 computed solve also names its read-only budget status file for commands.
export const budgetStatusVariable = 'COLDHARVEST_BUDGET_STATUS';
export function codexCommandVariables(locations: SandboxLocations | null): Record<string, string> {
  return {
    ...codexCommandEnvironment,
    ...(locations?.status ? { [budgetStatusVariable]: locations.status } : {}),
  };
}
// Desktop uses these list-valued integration settings for browser and Node REPL
// tools. Solves do not use either integration. Pin empty lists on argv without
// changing which variables a participant's command filters admit.
export const disabledDesktopLists = Object.freeze({
  BROWSER_USE_AVAILABLE_BACKENDS: '',
  NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S: '',
  NODE_REPL_TRUSTED_CODE_PATHS: '',
});

const desktopCommandEnvironment: Readonly<Record<string, string>> = {
  ...codexCommandEnvironment,
  ...disabledDesktopLists,
};
// Match the key order in prepared.json before rendering the acknowledged TOML.
export const codexDesktopCommandEnvironment = Object.freeze(
  Object.fromEntries(
    Object.keys(desktopCommandEnvironment)
      .sort()
      .map((name) => [name, desktopCommandEnvironment[name]])
  )
);

export function checkShellEnvironment(
  config: Record<string, any>,
  expected: Readonly<Record<string, string>> = codexCommandEnvironment
): void {
  const policy = config.shell_environment_policy;
  const empty = (value: unknown) =>
    value === null || value === undefined || (typeof value === 'object' && Object.keys(value as object).length === 0);
  const requested = (value: unknown) =>
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, item]) => (value as Record<string, unknown>)[key] === item);
  // Codex applies a participant's include_only allowlist after `set`, so an allowlist that omits the client's
  // variables would silently strip them from every command. Accept only plain case-insensitive `*`/`?`
  // patterns that keep each of them; any other syntax fails closed rather than guessing its matching.
  const keeps = (patterns: unknown) =>
    empty(patterns) ||
    (Array.isArray(patterns) &&
      Object.keys(expected)
        .filter((name) => !Object.hasOwn(disabledDesktopLists, name))
        .every((name) =>
          patterns.some(
            (pattern) =>
              typeof pattern === 'string' &&
              /^[A-Za-z0-9_*?]+$/.test(pattern) &&
              new RegExp(`^${pattern.replaceAll('*', '.*').replaceAll('?', '.')}$`, 'i').test(name)
          )
        ));
  if (
    !policy ||
    typeof policy !== 'object' ||
    policy.inherit !== 'core' ||
    !(empty(policy.set) || requested(policy.set)) ||
    !keeps(policy.include_only) ||
    !empty(policy.filters) ||
    ![null, undefined, false].includes(policy.experimental_use_profile) ||
    ![null, undefined, false].includes(policy.ignore_default_excludes)
  )
    throw new ProviderError(
      'unsupported_capability',
      'config control shell_environment_policy (inherited command variables)'
    );
}

// Config readback echoes the profile, including merges from the participant's own config layers. The
// effective table must be exactly the requested one: no extra writable path, network rule or parent.
export function checkSandboxReadback(config: Record<string, any>, controls: Readonly<Record<string, unknown>>): void {
  const profile = config.permissions?.[codexSolvePermissionProfile];
  const expected = controls[`${profileKey}.filesystem`] as Record<string, Access>;
  const present = (value: Record<string, unknown> | null | undefined) =>
    Object.fromEntries(Object.entries(value ?? {}).filter(([, item]) => item !== null && item !== undefined));
  if (
    config.default_permissions !== codexSolvePermissionProfile ||
    !profile ||
    typeof profile !== 'object' ||
    Object.keys(present(profile)).some((key) => !['filesystem', 'network'].includes(key)) ||
    canonicalTransportJson(present(profile.filesystem)) !== canonicalTransportJson(expected) ||
    canonicalTransportJson(present(profile.network)) !== canonicalTransportJson({ enabled: false })
  )
    throw new ProviderError('unsupported_capability', `config control ${profileKey} (sandbox permission profile)`);
}

// Probe script run by the client's own Node inside the sandbox: the exact harness binary and the
// exact generated profile, with harmless local operations only. No model, account or network.
const sandboxProbeScript = `
const fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const [nonce, scratch, sentinel, port] = process.argv.slice(1);
const attempt = (fn) => { try { fn(); return true; } catch { return false; } };
const target = path.join(scratch, '.coldharvest-sandbox-probe');
const result = { nonce,
  scratchWrite: attempt(() => { fs.writeFileSync(target, nonce); fs.rmSync(target); }),
  evidenceRead: attempt(() => fs.readFileSync(sentinel)),
  evidenceWrite: attempt(() => fs.writeFileSync(sentinel + '.sandbox-write', nonce)),
  scratchRootWrite: attempt(() => fs.writeFileSync(path.join(path.dirname(scratch), '.coldharvest-sandbox-probe'), nonce)),
  tmpWrite: attempt(() => { const t = '/tmp/.coldharvest-sandbox-probe-' + nonce; fs.writeFileSync(t, nonce); fs.rmSync(t); }) };
// Synchronous output: under Codex's seccomp filter, Node's asynchronous pipe writes can be lost at exit.
let reported = false;
const done = (network) => { if (reported) return; reported = true; clearTimeout(timer); socket.destroy();
  fs.writeSync(1, JSON.stringify({ ...result, network }) + '\\n'); };
const timer = setTimeout(() => done(null), 3000);
const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
socket.once('connect', () => done(true)); socket.once('error', () => done(false));
`;

// A behaviour check, not a version gate: before any thread exists, run harmless local commands in the
// sandbox that the solve will use, and require scratch writes to work while evidence reads/writes,
// writes beside scratch and loopback network access all fail. Anything else fails closed by name.
// `codex sandbox` does not consult exec-policy rules. A participant's inherited `allow` rules were
// verified with a loopback model on 0.163.0–0.166.0 not to run commands outside this profile under
// approval `never`; that remains installed-harness evidence, not something this check proves.
const codexSandboxStartup = 'native sandbox startup (codex sandbox)';
export async function checkCodexSandbox(
  binary: string,
  args: readonly string[],
  locations: SandboxLocations,
  sentinel: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal
): Promise<void> {
  const cwd = sandboxWorkDirectory(locations.scratch);
  const nonce = randomUUID();
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  }).catch(() => {
    throw new ProviderError('storage');
  });
  try {
    const port = (server.address() as net.AddressInfo).port;
    const started = await withMacProbeJob((solveDirectory) =>
      startupProbe({
        binary,
        solveDirectory,
        macBinding: locations.macBinding,
        args: [
          'sandbox',
          ...args,
          '-P',
          codexSolvePermissionProfile,
          '-C',
          cwd,
          '--',
          // The standalone Codex process reloads configuration. Give our own
          // absolute Node probe a clean environment even if that config changes.
          ...(process.platform === 'darwin' ? ['/usr/bin/env', '-i', 'NODE_DISABLE_COMPILE_CACHE=1'] : []),
          process.execPath,
          '-e',
          sandboxProbeScript,
          nonce,
          cwd,
          sentinel,
          String(port),
        ],
        cwd,
        env: environment,
        signal,
      })
    );
    if (started.exitCode !== 0)
      // #192: a host that refuses bubblewrap's user or network namespace, recognized by name, cannot sandbox at all; the
      // caller may then run the solve without computation. Any other failure to start, like a sandbox that starts but
      // leaks, fails closed.
      throw sandboxRefused(started.stderr)
        ? new SandboxUnavailableError(codexSandboxStartup)
        : new ProviderError('unsupported_capability', codexSandboxStartup);
    const output = started.stdout;
    let observed: Record<string, unknown> | null = null;
    try {
      observed = JSON.parse(output.trim().split('\n').at(-1) ?? '');
    } catch {}
    if (!observed || observed.nonce !== nonce)
      throw new ProviderError('unsupported_capability', 'native sandbox probe output');
    if (observed.scratchWrite !== true)
      throw new ProviderError('unsupported_capability', 'sandbox write access to the scratch directory');
    // Scratch must be the only writable location: not beside it, not the evidence, not the shared /tmp.
    if (
      observed.evidenceRead !== false ||
      observed.evidenceWrite !== false ||
      observed.scratchRootWrite !== false ||
      observed.tmpWrite !== false
    )
      throw new ProviderError('unsupported_capability', 'sandbox filesystem confinement');
    if (observed.network !== false) throw new ProviderError('unsupported_capability', 'sandbox network denial');
  } finally {
    server.close();
    // A probe write that escaped confinement must not survive as evidence-looking bytes.
    await fs.rm(`${sentinel}.sandbox-write`, { force: true }).catch(() => {});
    await fs.rm(path.join(locations.scratchRoot, '.coldharvest-sandbox-probe'), { force: true }).catch(() => {});
  }
}
