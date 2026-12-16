// #134: setup checks the native harness of each enabled provider and offers a guided install that returns to
// `ch`. Nothing is installed without the participant's confirmation, never with sudo or --force, and an
// already-installed harness is left alone unless it is older than the oldest supported version.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type HarnessProvider = 'openai' | 'anthropic';

/**
 * The supported harnesses. Below `minimum` setup offers an upgrade to it (#134 design): Claude Code 2.1.314, which
 * the docs already require for computation solves (shell-snapshot gap), and Codex 0.177.1: the frontier OpenAI model
 * `gpt-6.3-astra` needs it on a ChatGPT account (0.174.0 refuses it, 2026-12-11), and on it the sandbox self-check
 * and a live route check pass. This is only an offer, not a version gate: an older harness the participant keeps still runs, subject
 * to the client's behaviour checks, and there is no maximum. `install` is the version setup installs.
 */
export const harnesses = {
  openai: {
    name: 'Codex',
    binary: 'codex',
    package: '@openai/codex',
    minimum: '0.177.1',
    install: '0.177.1',
    signIn: ['login'],
  },
  anthropic: {
    name: 'Claude Code',
    binary: 'claude',
    package: '@anthropic-ai/claude-code',
    minimum: '2.1.314',
    install: '2.1.314',
    // Claude Code signs in from its own interactive session (`/login`).
    signIn: [],
  },
} as const satisfies Record<
  HarnessProvider,
  { name: string; binary: string; package: string; minimum: string; install: string; signIn: readonly string[] }
>;

/** What `--version` found: no executable on PATH, an unreadable version, or a version. */
export type HarnessStatus = { installed: false } | { installed: true; version: string | null };

/**
 * Whether `version` is older than `minimum`, comparing the leading numeric dotted parts (an optional `v` prefix
 * is ignored). A label with no orderable number (`nightly`) is never called older: it is left alone, as an
 * unreadable version is.
 */
export function olderThan(version: string, minimum: string): boolean {
  const parts = (value: string) => /^v?(\d+(?:\.\d+)*)/.exec(value.trim())?.[1]?.split('.').map(Number) ?? null;
  const a = parts(version),
    b = parts(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0,
      y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

export const installArgv = (provider: HarnessProvider): string[] => [
  'npm',
  'install',
  '--global',
  `${harnesses[provider].package}@${harnesses[provider].install}`,
];
export const signInArgv = (provider: HarnessProvider): string[] => [
  harnesses[provider].binary,
  ...harnesses[provider].signIn,
];
export const shown = (argv: readonly string[]) => argv.join(' ');

/** The prompts setup asks around a harness; a terminal always has them. */
export interface HarnessPrompts {
  /** Install the harness with `command`? Never preselected. */
  install(provider: HarnessProvider, found: HarnessStatus, command: string): Promise<boolean>;
  /** After a failed install or sign-in: retry it, or set this provider aside for this setup. */
  afterFailure(provider: HarnessProvider, command: string, step: 'install' | 'sign-in'): Promise<'retry' | 'skip'>;
  /** Hand the terminal to the harness's own sign-in (`command`) now? */
  signIn(provider: HarnessProvider, command: string): Promise<boolean>;
}

/** Runs one command in the foreground with the participant's terminal; resolves with its exit status. */
export type HarnessRunner = (
  argv: readonly string[],
  signal: AbortSignal
) => Promise<{ code: number | null; error: string | null }>;

/**
 * The search path the harness probe and every install or sign-in use: only its absolute entries, and none that is
 * a package's `node_modules/.bin`. A relative or empty entry would resolve against whatever directory a process
 * runs in, and `npx` (and package scripts) put the project's and the package's own `node_modules/.bin` first, so
 * the program setup checked and the one it then hands the terminal (and a sign-in) to could differ, or be a
 * project-local file. Setup only manages a participant-installed harness.
 */
export const absoluteSearchPath = (env: Readonly<NodeJS.ProcessEnv>) =>
  (env.PATH ?? '')
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry) && !packageBin(entry))
    .join(path.delimiter);
const spelledPackageBin = (entry: string) => {
  const parts = path.normalize(entry).split(path.sep).filter(Boolean);
  return parts.some((part, i) => part === '.bin' && parts[i - 1] === 'node_modules');
};
/** c#153: a package bin by its spelling, or by where it leads (an entry that links into one). */
const packageBin = (entry: string) => {
  if (spelledPackageBin(entry)) return true;
  try {
    return spelledPackageBin(fs.realpathSync(entry));
  } catch {
    return false; // Not there: nothing on it can be found or run.
  }
};

/** The first executable file named `name` on the absolute search path, or null. */
export function resolveExecutable(name: string, env: Readonly<NodeJS.ProcessEnv>): string | null {
  for (const directory of absoluteSearchPath(env).split(path.delimiter)) {
    if (!directory) continue;
    const file = path.join(directory, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // Not here.
    }
  }
  return null;
}

/**
 * No shell: the command runs as shown, on the participant's terminal and environment, resolved on the absolute
 * search path the probe used and started in setup's private probe directory (`cwd`), never the invocation
 * directory.
 */
/**
 * Runs an install or sign-in in the participant's terminal. `output: 'stderr'` (#192, `go --json`) sends the child's
 * standard output to stderr, so stdout keeps only the command's summary.
 */
export const terminalRunner =
  (env: Readonly<NodeJS.ProcessEnv>, cwd: string, output: 'inherit' | 'stderr' = 'inherit'): HarnessRunner =>
  (argv, signal) =>
    new Promise((resolve) => {
      const file = resolveExecutable(argv[0]!, env);
      if (!file) {
        resolve({ code: null, error: `${argv[0]} was not found on PATH` });
        return;
      }
      const child = spawn(file, argv.slice(1), {
        stdio: output === 'stderr' ? ['inherit', 2, 'inherit'] : 'inherit',
        env: { ...env, PATH: absoluteSearchPath(env) },
        cwd,
        signal,
      });
      child.once('error', (error: NodeJS.ErrnoException) =>
        resolve({ code: null, error: error.code === 'ENOENT' ? `${argv[0]} was not found on PATH` : error.message })
      );
      child.once('exit', (code, cause) =>
        resolve({ code, error: code === 0 ? null : cause ? `stopped by ${cause}` : `exit status ${code}` })
      );
    });

export interface HarnessSetup {
  /** The environment the probe and runner search, to name an earlier copy on PATH. */
  env?: Readonly<NodeJS.ProcessEnv>;
  status(provider: HarnessProvider, signal: AbortSignal): Promise<HarnessStatus>;
  prompts: HarnessPrompts;
  run: HarnessRunner;
  line(text: string): Promise<void>;
}

/**
 * Checks each enabled provider's harness and offers to install a missing or too old one. Returns the providers
 * setup keeps: a provider whose harness the participant set aside, or declined to install while it is missing, is
 * left out of this setup. An unreadable version is not offered an install: the route check reports it.
 */
export async function checkHarnesses<T extends { provider: HarnessProvider; mode: string }>(
  providers: readonly T[],
  setup: HarnessSetup,
  signal: AbortSignal
): Promise<T[]> {
  // One decision per harness: a provider listed with two access modes is checked and asked about once, and is
  // offered the harness sign-in when either of its modes is a subscription.
  const decided = new Map<HarnessProvider, boolean>();
  for (const { provider } of providers) {
    if (decided.has(provider)) continue;
    const subscription = providers.some((choice) => choice.provider === provider && choice.mode === 'subscription');
    decided.set(provider, await checkHarness(provider, subscription, setup, signal));
  }
  return providers.filter((choice) => decided.get(choice.provider));
}

async function checkHarness(
  provider: HarnessProvider,
  subscription: boolean,
  setup: HarnessSetup,
  signal: AbortSignal
): Promise<boolean> {
  const harness = harnesses[provider];
  const command = shown(installArgv(provider));
  const setAside = async (step: 'install' | 'sign-in' = 'install') => {
    // The command has a line of its own, so it is copied whole and never wraps mid-command after a long preamble.
    await setup.line(
      step === 'install'
        ? `${harness.name} is set aside for this setup. Install it with this command, then run setup again:`
        : `${harness.name} is set aside for this setup. Sign in with this command${provider === 'anthropic' ? ' (then /login inside it)' : ''}, then run setup again:`
    );
    await setup.line(step === 'install' ? command : shown(signInArgv(provider)));
    return false;
  };
  let found = await setup.status(provider, signal);
  const needed = (status: HarnessStatus) =>
    !status.installed || (status.version !== null && olderThan(status.version, harness.minimum));
  if (!needed(found)) return true;
  await setup.line(
    found.installed
      ? `${harness.name} ${found.version} is older than the supported version, ${harness.minimum}.`
      : `${harness.name} isn't installed or isn't on PATH.`
  );
  if (!(await setup.prompts.install(provider, found, command))) {
    // Declining an upgrade keeps the installed harness; declining an install leaves nothing to run.
    return found.installed ? true : setAside();
  }
  for (;;) {
    const result = await setup.run(installArgv(provider), signal);
    signal.throwIfAborted();
    found = await setup.status(provider, signal);
    if (result.code === 0 && !needed(found)) break;
    if (result.code === 0 && found.installed) {
      // The install finished, but an older copy earlier on the search path still answers: installing again
      // cannot change that. It is kept, as when the upgrade is declined.
      const earlier = resolveExecutable(harness.binary, setup.env ?? {});
      await setup.line(
        `${harness.name} ${harness.install} was installed, but an older copy earlier on PATH${earlier ? ` (${earlier})` : ''} is still used. Remove it or put the npm global bin first to use the new one.`
      );
      return true;
    }
    await setup.line(
      `The install did not finish (${result.error ?? `${harness.name} is still not usable`}). To install it yourself, run: ${command}` +
        ' (if the global npm directory is not writable, set a user prefix with `npm config set prefix ~/.npm-global` and add its bin to PATH; never use sudo).'
    );
    // Setting the provider aside is honoured even when an older harness is still installed.
    if ((await setup.prompts.afterFailure(provider, command, 'install')) === 'skip') return setAside();
  }
  await setup.line(`${harness.name}${found.installed && found.version ? ` ${found.version}` : ''} is installed.`);
  if (!subscription) return true;
  const signInCommand = shown(signInArgv(provider));
  if (!(await setup.prompts.signIn(provider, signInCommand))) return true;
  for (;;) {
    const result = await setup.run(signInArgv(provider), signal);
    signal.throwIfAborted();
    if (result.code === 0) return true;
    await setup.line(
      `${harness.name} sign-in did not finish (${result.error}). To sign in yourself, run: ${signInCommand}`
    );
    if ((await setup.prompts.afterFailure(provider, signInCommand, 'sign-in')) === 'skip') return setAside('sign-in');
  }
}
