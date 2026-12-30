// Process boundary for the CLI. Command handlers receive this context instead of reading process
// globals, so tests can supply captured streams, a fixed invocation directory, and an environment.
import { readFileSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import type { BuildProfile } from './profile.ts';
import { terminalShowsVerbatim } from './text.ts';

export interface OutputStream {
  write(text: string): unknown;
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
}

/** `npx <spec>`: the package spec npx was given, when it is not the published `coldharvest` (c#160). */
export type CommandName = 'ch' | 'coldharvest' | 'npx coldharvest' | `npx ${string}`;

/** The `_npx/<key>` folder of npm's npx cache an entry runs from, or null. */
const npxCacheEntry = (argv1: string) => /^(.*[\\/]_npx[\\/][^\\/]+)[\\/]node_modules[\\/]/.exec(argv1)?.[1] ?? null;
/**
 * c#160: npm itself is running a package. npm names itself in its user agent unless the participant customized that,
 * and always in `npm_execpath` (its `npm-cli.js`, also under `npx`). Another package manager's exec is neither.
 */
const npmExec = (env: Readonly<NodeJS.ProcessEnv>) =>
  env.npm_command === 'exec' &&
  ((env.npm_config_user_agent ?? '').startsWith('npm/') ||
    /^np[mx]-cli\.js$/.test(path.basename(env.npm_execpath ?? '')));

/**
 * #157: whether this run was launched through npx (or `npm exec`): its entry is in npm's `_npx` cache
 * (`_npx/<key>/node_modules/…`), or it runs from a `node_modules` package while npm says it is executing one (npm's
 * variables alone are inherited by anything an npx-started program runs). Typing `coldharvest` alone may then run
 * nothing, so instructions say `npx coldharvest` (or `npx <spec>`: see `npxCommand`).
 */
export function launchedByNpx(argv1: string | undefined, env: Readonly<NodeJS.ProcessEnv>): boolean {
  if (!argv1) return false;
  if (npxCacheEntry(argv1)) return true;
  return argv1.split(/[\\/]/).includes('node_modules') && npmExec(env);
}

/** A word a POSIX shell (or, on Windows, cmd/PowerShell) passes through as written. */
const shellWord = (value: string) =>
  /^[\w@%+=:,./~-]+$/.test(value)
    ? value
    : process.platform === 'win32'
      ? `"${value}"`
      : `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * c#160: the npx command that runs this ColdHarvest again. From npx's cache, its record of what it installed says
 * where `coldharvest` came from: a local package file (`npx ./coldharvest-<version>.tgz`, named `file:<absolute path>`,
 * so it works from any folder), a git host shorthand (as given), or the registry (`npx coldharvest`). A web or git
 * address, and anything unreadable or unsafe to print, is `npx coldharvest`.
 */
export function npxCommand(argv1: string): CommandName {
  const entry = npxCacheEntry(argv1);
  if (!entry) return 'npx coldharvest';
  try {
    const record = JSON.parse(readFileSync(path.join(entry, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, unknown>;
    };
    const spec = record.dependencies?.coldharvest;
    if (typeof spec !== 'string' || spec === '') return 'npx coldharvest';
    const local = spec.startsWith('file:');
    // npx runs a bare path to a package file as a program, so a local package is named `file:<absolute path>`.
    const location = local ? `file:${path.resolve(entry, spec.slice('file:'.length))}` : spec;
    // A version, range or tag is the registry's `coldharvest`; anything else is a location.
    if (!local && !/[:/\\]/.test(spec)) return 'npx coldharvest';
    // Only a local file or a git host shorthand (`github:owner/repo`) is shown: any other location (a web or git
    // address, however it is spelled) can carry an entitlement token in its user, path or query.
    if (!local && !/^(?:github|gitlab|bitbucket|gist):[\w.-]+(?:\/[\w.-]+)?(?:#[\w./-]+)?$/.test(spec))
      return 'npx coldharvest';
    // Never shown: a location the terminal would not show exactly as written (control, formatting, separator or
    // invisible characters).
    if (!terminalShowsVerbatim(location) || /\p{C}|[\u2028\u2029]|\p{Default_Ignorable_Code_Point}/u.test(location))
      return 'npx coldharvest';
    return `npx ${shellWord(location)}`;
  } catch {
    return 'npx coldharvest';
  }
}

export interface CliContext {
  // Captured once at startup, before any subprocess or directory change (GO-10P). Null when the
  // shell's current directory no longer exists; only commands that resolve a relative path need it.
  readonly invocationCwd: string | null;
  // The command to show in instructions: `ch` only when it is known to run ColdHarvest, `npx coldharvest` when this
  // run was launched through npx (#157).
  readonly commandName: CommandName;
  readonly version: string;
  // Compiled-in build profile (label and fixed backend origin); never chosen at run time.
  readonly profile: BuildProfile;
  // A standalone archive (#167): its own Node runs it, and npm cannot update it.
  readonly standalone?: boolean;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  /** 0.1.35: what OPENALEX_API_KEY held; `env` no longer has it. */
  readonly openAlexKey?: string;
  readonly stdin?: Readable & { readonly isTTY?: boolean };
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
}

// Instructions name `ch` only when typing `ch` would run this CLI. That needs a `ch` that resolves to
// this entry file beside the running command (the shortcut itself, or the owned link next to npm's
// `coldharvest`); without one, `ch` cannot be ours and PATH is not probed at all. With one, the
// first `ch` on PATH must be this CLI, which rules out an off-PATH or shadowed shortcut. Nothing is
// executed; anything unexpected falls back to the canonical name.
export async function usableCommandName(
  argv1: string | undefined,
  pathValue: string | undefined,
  cliPath: string = fileURLToPath(new URL('./cli.js', import.meta.url)),
  env: Readonly<NodeJS.ProcessEnv> = {}
): Promise<CommandName> {
  if (launchedByNpx(argv1, env)) return npxCommand(argv1!);
  try {
    if (!argv1 || !path.isAbsolute(argv1)) return 'coldharvest';
    const target = await realpath(cliPath);
    const beside = path.basename(argv1) === 'ch' ? argv1 : path.join(path.dirname(argv1), 'ch');
    if ((await realpath(beside).catch(() => null)) !== target) return 'coldharvest';
    const { firstCommand } = (await import(new URL('../scripts/shortcut.mjs', import.meta.url).href)) as {
      firstCommand(name: string, pathValue?: string): Promise<string | null>;
    };
    const first = await firstCommand('ch', pathValue ?? '');
    return first !== null && (await realpath(first)) === target ? 'ch' : 'coldharvest';
  } catch {
    return 'coldharvest';
  }
}

/**
 * #167: whether this ColdHarvest runs from a standalone archive, whose launcher runs `runtime/node` beside the package
 * (`lib/`). Read from where the files are, not from the environment, which every process this one starts inherits.
 */
export function standaloneInstall(
  execPath: string = process.execPath,
  cliPath: string = fileURLToPath(new URL('./cli.js', import.meta.url))
): boolean {
  try {
    const archive = path.dirname(path.dirname(path.dirname(cliPath)));
    return realpathSync(execPath) === realpathSync(path.join(archive, 'runtime', 'node'));
  } catch {
    return false;
  }
}

export function packageVersion(): string {
  const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    readonly version?: unknown;
  };
  if (typeof metadata.version !== 'string') throw new Error('The ColdHarvest package version is unavailable.');
  return metadata.version;
}

function currentDirectory(): string | null {
  try {
    return process.cwd();
  } catch {
    return null; // e.g. ENOENT after the directory was removed
  }
}

export async function processContext(
  profile: BuildProfile,
  { probeCommandName = true }: { probeCommandName?: boolean } = {}
): Promise<CliContext> {
  // Taken out of the environment at once, so no program this client starts (a harness, git, npm) is ever given it.
  const openAlexKey = process.env.OPENALEX_API_KEY;
  delete process.env.OPENALEX_API_KEY;
  return {
    ...(openAlexKey !== undefined && { openAlexKey }),
    invocationCwd: currentDirectory(),
    commandName: probeCommandName
      ? await usableCommandName(process.argv[1], process.env.PATH, undefined, process.env)
      : launchedByNpx(process.argv[1], process.env)
        ? npxCommand(process.argv[1]!)
        : 'coldharvest',
    version: packageVersion(),
    profile,
    standalone: standaloneInstall(),
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  };
}
