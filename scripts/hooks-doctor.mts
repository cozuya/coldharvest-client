// Read-only development-hook discovery; adapted from one-time-research-original c0bf3d31.
// It reports configuration and prerequisites only. It never attests harness trust, a real Stop,
// or an actual editor save.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { formatterRoot, isDevelopmentCheckout } from './format-scope.mts';
import { localBiome, biomeInvocation, driverTimeout, type LocalBiome } from './format.mts';

// Whether a development tool resolves and runs, as `<tool> --version` shows it.
export interface ExecutableReport {
  readonly installed: boolean;
  readonly path?: string | null;
  readonly version?: string | null;
  readonly runnable?: boolean;
  readonly error?: string;
}

// A Stop handler as .codex/hooks.json and .claude/settings.json declare it.
export interface HookHandler {
  readonly type?: string;
  readonly command?: string;
  readonly commandWindows?: string;
  readonly args?: readonly string[];
  readonly async?: boolean;
}

// The fields of a harness hook configuration this doctor reads.
interface HookSettings {
  readonly hooks?: { readonly Stop?: readonly { readonly hooks?: readonly HookHandler[] }[] };
}

export type HookConfigReport =
  | { readonly file: string; readonly parseable: true; readonly configured: boolean; readonly hook: HookHandler | null }
  | { readonly file: string; readonly parseable: false; readonly configured: false; readonly error: string };

export type EditorConfigReport =
  | { readonly parseable: true; readonly configured: boolean; readonly missing: readonly string[] }
  | { readonly parseable: false; readonly configured: false; readonly error: string };

// The Windows-side discovery object the PowerShell probe prints; the doctor passes it through unread.
export interface WindowsNativeProbe {
  readonly [field: string]: unknown;
  readonly status: 'PROBED';
}

export type WindowsProbeResult =
  | { readonly status: 'NOT_APPLICABLE' | 'NOT_REQUESTED' }
  | { readonly status: 'UNAVAILABLE'; readonly reason: string }
  | WindowsNativeProbe;

export type BiomeReport =
  | (LocalBiome & { readonly runnable: boolean; readonly binary_version: string | null; readonly error?: string })
  | { readonly runnable: false; readonly error: string };

export interface HookDoctorReport {
  readonly kind: 'CH_DEVELOPMENT_HOOK_DOCTOR';
  readonly platform: NodeJS.Platform;
  readonly node: string;
  readonly checkout: string;
  readonly development_checkout: boolean;
  readonly configuration_installed: boolean;
  readonly local_formatter_prerequisites: boolean;
  readonly configs: { readonly codex: HookConfigReport; readonly claude: HookConfigReport };
  readonly editor: EditorConfigReport;
  readonly biome: BiomeReport;
  readonly tools: Readonly<Record<string, ExecutableReport>>;
  readonly trust: { readonly codex: string; readonly claude: string };
  readonly windows_native: WindowsProbeResult;
  readonly macos: string;
  readonly real_stop_smoke: string;
  readonly real_editor_save: string;
}

// A small PATH lookup for the version probes below. OTR uses its larger win-command.mts helper;
// the doctor only needs to locate four fixed tool names and never runs an arbitrary command.
export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const key = Object.keys(env).find((k) => (platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const dirs = (key ? (env[key] ?? '') : '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const extensions = platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue; // A relative PATH entry depends on cwd; it is not a stable tool.
    for (const extension of extensions) {
      const candidate = path.join(dir, `${name}${extension}`);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Missing or non-executable PATH entries are not this tool.
      }
    }
  }
  return null;
}

function executable(name: string, root: string): ExecutableReport {
  try {
    const found = findExecutable(name);
    if (!found) return { installed: false };
    const options = { cwd: root, encoding: 'utf8' as const, timeout: 8000, maxBuffer: 64 * 1024 };
    // npm-style Windows shims are batch files; run them through cmd.exe with a fixed argument.
    const result =
      process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(found)
        ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${found}" --version`], {
            ...options,
            windowsVerbatimArguments: true,
          })
        : spawnSync(found, ['--version'], options);
    return {
      installed: true,
      path: found,
      version: result.stdout?.trim() || null,
      runnable: !result.error && !result.signal && result.status === 0,
    };
  } catch (error) {
    return { installed: false, error: (error as Error).message };
  }
}

export function hookConfig(root: string, product: string): HookConfigReport {
  const file = product === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as HookSettings;
    const handlers = (config.hooks?.Stop ?? []).flatMap((group) => group.hooks ?? []);
    const hook = handlers.find(
      (h) =>
        h.type === 'command' &&
        (h.command?.includes('format-on-agent-stop.mts') ||
          h.args?.some((arg) => arg.includes('format-on-agent-stop.mts')))
    );
    const configured = Boolean(
      hook &&
        (product === 'codex'
          ? hook.command && hook.commandWindows && !hook.async
          : hook.command === 'node' &&
            hook.args?.includes('${CLAUDE_PROJECT_DIR}/scripts/format-on-agent-stop.mts') &&
            !hook.async)
    );
    return { file, parseable: true, configured, hook: hook ?? null };
  } catch (error) {
    return { file, parseable: false, configured: false, error: (error as Error).message };
  }
}

// The committed workspace editor settings that make Biome the save formatter for source/config files.
export const EDITOR_LANGUAGES = ['javascript', 'typescript', 'json', 'jsonc'];

export function editorConfig(root: string): EditorConfigReport {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(root, '.vscode/settings.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const extensions = JSON.parse(fs.readFileSync(path.join(root, '.vscode/extensions.json'), 'utf8')) as {
      readonly recommendations?: unknown;
    };
    const missing: string[] = [];
    if (settings['editor.formatOnSave'] !== true) missing.push('editor.formatOnSave');
    for (const language of EDITOR_LANGUAGES) {
      const scoped = settings[`[${language}]`] as Record<string, unknown> | undefined;
      if (scoped?.['editor.defaultFormatter'] !== 'biomejs.biome')
        missing.push(`[${language}].editor.defaultFormatter`);
    }
    if (!Array.isArray(extensions.recommendations) || !extensions.recommendations.includes('biomejs.biome'))
      missing.push('extensions.recommendations');
    return { parseable: true, configured: missing.length === 0, missing };
  } catch (error) {
    return { parseable: false, configured: false, error: (error as Error).message };
  }
}

export function probeWindows(root: string): WindowsProbeResult {
  if (process.platform !== 'linux' || !/microsoft/i.test(os.release())) return { status: 'NOT_APPLICABLE' };
  const mapping = spawnSync('wslpath', ['-w', root], { encoding: 'utf8', timeout: 5000 });
  if (mapping.status !== 0) return { status: 'UNAVAILABLE', reason: 'wslpath could not map this checkout.' };
  const windowsRoot = mapping.stdout.trim();
  // Encode the complete script as UTF-16LE. Paths and shell-sensitive characters never become
  // PowerShell source, and Windows interop never has to transport nested shell quoting.
  const encodedRoot = Buffer.from(windowsRoot, 'utf8').toString('base64');
  const source = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rootPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedRoot}'))
$rows = @(foreach ($toolName in @('node', 'codex', 'claude', 'git')) {
  $found = Get-Command $toolName -ErrorAction SilentlyContinue
  if ($found) {
    $version = (& $found.Source --version 2>&1 | Out-String).Trim()
    [pscustomobject]@{ name = $toolName; path = $found.Source; version = $version; runnable = ($LASTEXITCODE -eq 0) }
  } else { [pscustomobject]@{ name = $toolName; path = $null; version = $null; runnable = $false } }
})
$codexConfig = Get-Content -LiteralPath (Join-Path $rootPath '.codex/hooks.json') -Raw | ConvertFrom-Json
$command = @($codexConfig.hooks.Stop | ForEach-Object { $_.hooks } | Where-Object { $_.commandWindows -like '*format-on-agent-stop.mts*' })[0].commandWindows
$tokens = $null; $parseErrors = $null
$null = [System.Management.Automation.Language.Parser]::ParseInput($command, [ref]$tokens, [ref]$parseErrors)
$claudeConfig = Get-Content -LiteralPath (Join-Path $rootPath '.claude/settings.json') -Raw | ConvertFrom-Json
$claudeHook = @($claudeConfig.hooks.Stop | ForEach-Object { $_.hooks } | Where-Object { $_.command -eq 'node' })[0]
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
$syntaxOkay = $false
if ($nodeCommand) { $null = & $nodeCommand.Source --check (Join-Path $rootPath 'scripts/format-on-agent-stop.mts') 2>&1; $syntaxOkay = $LASTEXITCODE -eq 0 }
$nativeCheckout = [pscustomobject]@{ status = 'UNAVAILABLE'; reason = 'Windows Node is missing.' }
if ($nodeCommand) {
  Set-Location -LiteralPath $rootPath
  $ErrorActionPreference = 'Continue'
  $nativeOutput = (& $nodeCommand.Source (Join-Path $rootPath 'scripts/hooks-doctor.mts') --local-only 2>&1 | Out-String).Trim()
  $ErrorActionPreference = 'Stop'
  try {
    $nativeReport = $nativeOutput | ConvertFrom-Json
    $nativeCheckout = [pscustomobject]@{ status = 'INSPECTED'; checkout = $nativeReport.checkout; local_formatter_prerequisites = $nativeReport.local_formatter_prerequisites; biome = $nativeReport.biome }
  } catch { $nativeCheckout = [pscustomobject]@{ status = 'UNAVAILABLE'; reason = $nativeOutput.Substring(0, [Math]::Min(1500, $nativeOutput.Length)) } }
}
[pscustomobject]@{
  status = 'PROBED'; checkout = $rootPath; same_physical_checkout = $true; tools = $rows
  codex_command_windows_parseable = ($command -and $parseErrors.Count -eq 0)
  claude_exec_form_configured = ($claudeHook.command -eq 'node' -and @($claudeHook.args).Count -gt 0)
  shared_script_syntax_pass = $syntaxOkay
  checkout_prerequisites = $nativeCheckout
  harness_session_checkout = 'NOT_OBSERVED; other clones must pull the repository change.'
  real_stop_smoke = 'NOT_ATTESTED by doctor; follow docs/formatting.md.'
} | ConvertTo-Json -Depth 5
`;
  const result = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    {
      encoding: 'utf8',
      timeout: 40000,
      maxBuffer: 128 * 1024,
    }
  );
  if (result.error || result.signal || result.status !== 0)
    return {
      status: 'UNAVAILABLE',
      reason: result.error?.message || result.signal || result.stderr?.trim().slice(0, 1500) || `exit ${result.status}`,
    };
  try {
    return JSON.parse(result.stdout.replace(/^\uFEFF/, '')) as WindowsNativeProbe;
  } catch {
    return { status: 'UNAVAILABLE', reason: 'Windows discovery did not return valid JSON.' };
  }
}

export function doctor({ windows = true }: { windows?: boolean } = {}): HookDoctorReport {
  const root = formatterRoot();
  if (!root) throw new Error('Run hooks:doctor in a ColdHarvest client Git checkout.');
  const development = isDevelopmentCheckout(root);
  const codex = hookConfig(root, 'codex'),
    claude = hookConfig(root, 'claude');
  let biome: BiomeReport;
  try {
    const installed = localBiome(root);
    const invocation = biomeInvocation(installed, ['--version'], 8000);
    const result = spawnSync(invocation.file, invocation.args, {
      cwd: root,
      encoding: 'utf8',
      timeout: driverTimeout(8000),
      env: invocation.env,
    });
    biome = {
      ...installed,
      runnable: result.status === 0,
      binary_version: result.stdout?.trim() || null,
      ...(result.status !== 0
        ? { error: 'Install dependencies for this OS with pnpm install --frozen-lockfile.' }
        : {}),
    };
  } catch (error) {
    biome = { runnable: false, error: (error as Error).message };
  }
  const tools = Object.fromEntries(
    ['node', 'git', 'codex', 'claude'].map((name): [string, ExecutableReport] => [name, executable(name, root)])
  );
  const prerequisites = Boolean(
    development &&
      codex.configured &&
      claude.configured &&
      tools.node?.runnable &&
      tools.git?.runnable &&
      biome.runnable
  );
  return {
    kind: 'CH_DEVELOPMENT_HOOK_DOCTOR',
    platform: process.platform,
    node: process.version,
    checkout: root,
    development_checkout: development,
    configuration_installed: codex.configured && claude.configured,
    local_formatter_prerequisites: prerequisites,
    configs: { codex, claude },
    editor: editorConfig(root),
    biome,
    tools,
    trust: {
      codex:
        'NOT_ATTESTED. In a fresh interactive Codex session, review/trust this Stop definition via /hooks; changed definitions need renewed trust. The hooks feature must be enabled.',
      claude: 'NOT_ATTESTED. Trust this checkout in interactive Claude Code; project hooks must be enabled.',
    },
    windows_native: windows ? probeWindows(root) : { status: 'NOT_REQUESTED' },
    macos:
      process.platform === 'darwin'
        ? 'LOCAL_HOST; perform the real Stop smoke in docs/formatting.md.'
        : 'NOT_EXECUTED; portable Node launcher, manual smoke in docs/formatting.md.',
    real_stop_smoke: 'NOT_ATTESTED by doctor. Configuration/prerequisites do not prove harness dispatch or trust.',
    real_editor_save:
      'NOT_ATTESTED by doctor. Workspace settings do not prove the editor extension formatted a save; see docs/formatting.md.',
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = doctor({ windows: !process.argv.includes('--local-only') });
    console.log(JSON.stringify(report, null, 2));
    if (!report.local_formatter_prerequisites) process.exitCode = 1;
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
