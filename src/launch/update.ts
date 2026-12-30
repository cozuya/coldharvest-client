// 0.1.34 (owner 2026-12-29): `ch update` and the once-a-day "Update now?". Nothing here runs by itself: a newer
// version is fetched only after the person types `update` or answers Yes. Which release is newest reaches the question
// through a header on replies the command asked for anyway (`x-coldharvest-release`), never through a request of its own.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { CliContext } from '../context.ts';
import { EXIT } from '../exit-codes.ts';
import { acquirePathLock, livePathLocks, PathLockBusy } from '../persistence/path-lock.ts';
import { readPrivateBytes } from '../providers/storage.ts';
import { absoluteSearchPath, resolveExecutable, shown, terminalRunner, type HarnessRunner } from './harness-setup.ts';
import { newerRelease, releasePattern } from './release-number.ts';
import { verificationToolchainRoot } from './verification-toolchain.ts';

/** #167: where the standalone archives are; one installed from there is updated from there, not by npm. */
export const RELEASES = 'https://github.com/cozuya/coldharvest-client/releases';

// ---- What this machine remembers about updates ----

const noticeFile = 'update-notice.json';
export interface UpdateNotice {
  /** The newest release a reply named, when it is newer than the copy that read it. */
  readonly release: string | null;
  /** The local day "Update now?" was last asked, `YYYY-MM-DD`. */
  readonly askedOn: string | null;
}
/** The machine's own calendar day: "No" is quiet until the next one. */
export const localDay = (now: Date) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');

/** A missing, damaged or unreadable file remembers nothing: at worst the question is asked once more. */
export async function readUpdateNotice(state: string): Promise<UpdateNotice> {
  try {
    const value = JSON.parse((await readPrivateBytes(state, noticeFile, 1024)).toString()) as Partial<UpdateNotice>;
    return {
      release: typeof value.release === 'string' && releasePattern.test(value.release) ? value.release : null,
      askedOn: typeof value.askedOn === 'string' && /^\d{4,}-\d\d-\d\d$/.test(value.askedOn) ? value.askedOn : null,
    };
  } catch {
    return { release: null, askedOn: null };
  }
}
/** False when it could not be saved: a question that cannot be remembered is not asked. */
export async function writeUpdateNotice(state: string, notice: UpdateNotice): Promise<boolean> {
  const target = path.join(state, noticeFile);
  const staged = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(state, { recursive: true, mode: 0o700 });
    await fs.writeFile(staged, JSON.stringify(notice) + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(staged, target);
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(staged, { force: true }).catch(() => {});
  }
}

const commandLocks = (state: string) => path.join(state, 'command-locks');
const updateLocks = (state: string) => path.join(state, 'update-locks');
/**
 * Says that a command is running here, until the returned function is called: from its first question to its last line,
 * whatever locks its work takes. Null while an update is under way: the command must not start then. Each side takes
 * its own lock before it looks for the other's, so one of them always sees the other. Nothing is written before the
 * state folder exists, and a command that cannot say so goes on: its work still holds the locks `workOpenHere` knows.
 */
export async function registerCommand(state: string): Promise<(() => Promise<void>) | null> {
  const nothing = async () => {};
  if (!(await fs.stat(state).catch(() => null))?.isDirectory()) return nothing;
  // Named by the process, so what a killed command left behind is taken over, not added to.
  const release = await acquirePathLock(commandLocks(state), path.join(commandLocks(state), String(process.pid))).catch(
    () => nothing
  );
  if (!(await livePathLocks(updateLocks(state))).length) return release;
  await release();
  return null;
}
export const updateUnderWay =
  'ColdHarvest is being updated in another terminal. Run this again when the update has finished.';

/** Whether another ColdHarvest command is working on this machine: any command, or a run, check or publish. */
export async function workOpenHere(state: string, env: Readonly<NodeJS.ProcessEnv>): Promise<boolean> {
  const verification = path.join(state, 'verification');
  const accounts = await fs.readdir(verification).catch(() => [] as string[]);
  const roots = [
    commandLocks(state),
    // Commands of versions before 0.1.34 hold only the locks of their work.
    path.join(state, 'attempt-locks'),
    path.join(state, 'results-locks'),
    verification,
    ...accounts.map((account) => path.join(verification, account)),
    // One Lean check runs at a time on a computer, whatever its account; its toolchain install holds a lock there too.
    verificationToolchainRoot(env),
    ...(await lockFolders(path.join(state, 'novelty-checks'), 3)),
    ...(await lockFolders(path.join(state, 'publication'), 3)),
  ];
  for (const root of new Set(roots)) if ((await livePathLocks(root)).length) return true;
  return false;
}
/** `directory` and the folders below it, `depth` levels down; links are not followed. */
async function lockFolders(directory: string, depth: number): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const below = depth
    ? await Promise.all(
        entries
          .filter((entry) => entry.isDirectory() && !entry.name.endsWith('.lock.d'))
          .map((entry) => lockFolders(path.join(directory, entry.name), depth - 1))
      )
    : [];
  return [directory, ...below.flat()];
}

// ---- How this copy was installed ----

export type Installation =
  | { readonly kind: 'checkout' }
  | { readonly kind: 'npx' }
  /** `modules`: the `node_modules` this package is in. */
  | { readonly kind: 'npm'; readonly modules: string }
  /** `directory`: the archive's own folder (`coldharvest-<version>-<target>`). */
  | { readonly kind: 'archive'; readonly directory: string }
  | { readonly kind: 'other' };

export function installation(
  context: Pick<CliContext, 'profile' | 'standalone' | 'commandName'>,
  cliPath: string = fileURLToPath(new URL('../cli.js', import.meta.url))
): Installation {
  if (context.profile.kind !== 'release') return { kind: 'checkout' };
  if (context.standalone) return { kind: 'archive', directory: path.dirname(path.dirname(path.dirname(cliPath))) };
  if (context.commandName.startsWith('npx ')) return { kind: 'npx' };
  const modules = path.dirname(path.dirname(path.dirname(cliPath)));
  // pnpm, Yarn and Bun keep global packages in folders of their own, which npm would not update.
  return path.basename(modules) === 'node_modules' && !/[\\/]\.?(?:pnpm|yarn|bun)[\\/]/.test(modules)
    ? { kind: 'npm', modules }
    : { kind: 'other' };
}

// ---- Updating ----

export interface UpdateHost {
  /** Runs a command quietly and returns what it printed. */
  read(argv: readonly string[], signal: AbortSignal): Promise<{ code: number | null; stdout: string }>;
  /** Runs a command on the person's terminal. */
  run: HarnessRunner;
  fetch: typeof fetch;
  readonly target: string;
}
const quiet =
  (env: Readonly<NodeJS.ProcessEnv>, cwd: string): UpdateHost['read'] =>
  (argv, signal) =>
    new Promise((resolve) => {
      const file = path.isAbsolute(argv[0]!) ? argv[0]! : resolveExecutable(argv[0]!, env);
      if (!file) return resolve({ code: null, stdout: '' });
      const child = spawn(file, argv.slice(1), {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...env, PATH: absoluteSearchPath(env) },
        cwd,
        signal,
        timeout: 60_000,
      });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        if (stdout.length < 65_536) stdout += text;
      });
      child.once('error', () => resolve({ code: null, stdout: '' }));
      child.once('close', (code) => resolve({ code, stdout }));
    });
export const updateHost = (env: Readonly<NodeJS.ProcessEnv>, cwd: string = os.homedir()): UpdateHost => ({
  read: quiet(env, cwd),
  run: terminalRunner(env, cwd),
  fetch,
  target: `${process.platform}-${process.arch}`,
});

export interface UpdateUi {
  line(text: string): Promise<void>;
  request<T>(label: string, success: string, work: () => Promise<T>): Promise<T>;
}
export interface UpdateOptions {
  readonly context: Pick<CliContext, 'profile' | 'standalone' | 'commandName' | 'version' | 'env'>;
  readonly state: string;
  readonly ui: UpdateUi;
  readonly signal: AbortSignal;
  readonly host?: UpdateHost;
  readonly cliPath?: string;
}
/** What stopped an update, in words for the person; nothing was changed unless it says so. */
class UpdateStopped extends Error {}

/** The refusal while work is open, for `update` and before the question is asked. */
export const updateWhileOpen = (name: string) =>
  `Another ColdHarvest command is still working on this computer. Let it finish, or pause it with Ctrl+C, then run ${name} update.`;

/** What an update came to: `current` had nothing to do, and `unlinked` left the person's own command on the old copy. */
type Outcome = 'updated' | 'current' | 'unlinked';

export async function updateColdHarvest(options: UpdateOptions): Promise<number> {
  const outcome = await runUpdate(options);
  return typeof outcome === 'number' ? outcome : EXIT.ok;
}
async function runUpdate(options: UpdateOptions): Promise<Outcome | number> {
  const { context, ui, signal } = options;
  const name = context.commandName;
  const found = installation(context, options.cliPath);
  if (found.kind === 'checkout') {
    await ui.line('This is a build from a checkout. Update the checkout, then run pnpm install:local in it.');
    return EXIT.setup;
  }
  if (found.kind === 'npx') {
    await ui.line(
      'Nothing is installed to update: npx runs the version you name. For the newest, run npx coldharvest@latest.'
    );
    return EXIT.ok;
  }
  if (found.kind === 'other') {
    await ui.line(
      `This copy of ColdHarvest ${context.version} was not installed by npm or from a release archive. Update it with the tool that installed it.`
    );
    return EXIT.setup;
  }
  const host = options.host ?? updateHost(context.env);
  let release: () => Promise<void>;
  try {
    // Held to the end: a command started meanwhile stops before it does anything (`registerCommand`).
    release = await acquirePathLock(updateLocks(options.state), path.join(updateLocks(options.state), 'update'));
  } catch (error) {
    await ui.line(
      error instanceof PathLockBusy
        ? 'ColdHarvest is already being updated in another terminal.'
        : `ColdHarvest could not write to ${options.state}, so it cannot tell other commands to wait. Nothing was changed.`
    );
    return EXIT.setup;
  }
  try {
    if (await workOpenHere(options.state, context.env)) throw new UpdateStopped(updateWhileOpen(name));
    return found.kind === 'npm'
      ? await updateNpm(options, host, found.modules)
      : await updateArchive(options, host, found.directory);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof UpdateStopped)) throw error;
    await ui.line(error.message);
    return EXIT.setup;
  } finally {
    await release();
  }
}

const current = (name: string, version: string) => `${name} ${version} is the newest version.`;
const updated = (version: string) =>
  `ColdHarvest is now ${version}. Your sign-in, settings and saved research are unchanged.`;

async function updateNpm({ context, ui, signal }: UpdateOptions, host: UpdateHost, modules: string): Promise<Outcome> {
  const root = (await host.read(['npm', 'root', '--global'], signal)).stdout.trim();
  signal.throwIfAborted();
  const same =
    path.isAbsolute(root) &&
    (await fs.realpath(root).catch(() => null)) === (await fs.realpath(modules).catch(() => modules));
  if (!same)
    throw new UpdateStopped(
      root
        ? `This copy is in ${modules}, but the npm on your PATH installs into ${root}, so it would not update this one. Use the npm that installed it: npm install --global coldharvest@latest`
        : 'npm was not found on your PATH. With the npm that installed ColdHarvest, run: npm install --global coldharvest@latest'
    );
  const newest = await ui.request('Looking up the newest version on npm…', 'Looked up.', async () =>
    (await host.read(['npm', 'view', 'coldharvest@latest', 'version'], signal)).stdout.trim()
  );
  signal.throwIfAborted();
  if (!releasePattern.test(newest))
    throw new UpdateStopped('npm could not say which version is newest. Nothing was changed. Try again in a moment.');
  if (!newerRelease(newest, context.version)) {
    await ui.line(current(context.commandName, context.version));
    return 'current';
  }
  const command = ['npm', 'install', '--global', `coldharvest@${newest}`];
  await ui.line(`Updating ColdHarvest from ${context.version} to ${newest}. This runs: ${shown(command)}`);
  const back = ['npm', 'install', '--global', `coldharvest@${context.version}`];
  // Ctrl+C can stop npm half way: what gets a working copy back is said before the command ends.
  const goOn = async () => {
    if (signal.aborted) await ui.line(`Interrupted. If ColdHarvest no longer starts, run: ${shown(back)}`);
    signal.throwIfAborted();
  };
  const result = await host.run(command, signal);
  await goOn();
  const cli = path.join(modules, 'coldharvest', 'dist', 'cli.js');
  const starting = async () => {
    const version = await startedVersion(host, [process.execPath, cli], signal);
    await goOn();
    return version;
  };
  let version = await starting();
  if (result.code !== 0 || version !== newest) {
    // npm replaces the old version in place, so a new one that does not start leaves nothing that does.
    if (version === null) {
      await ui.line(`ColdHarvest ${newest} does not start here. Putting ${context.version} back: ${shown(back)}`);
      await host.run(back, signal);
      await goOn();
      version = await starting();
    }
    throw new UpdateStopped(
      `The update did not finish (${result.error ?? 'the new version did not start'}). ` +
        (version
          ? `ColdHarvest here is ${version}. `
          : `ColdHarvest does not start now. To go back, run: ${shown(back)}. `) +
        `To try the update yourself, run: ${shown(command)}. ` +
        'If npm may not write to its global folder, set your own with `npm config set prefix ~/.npm-global` and add its bin folder to PATH; never use sudo.'
    );
  }
  await ui.line(updated(newest));
  return 'updated';
}
/** The version a copy names when it is started, or null when it does not start or ends with an error. */
async function startedVersion(host: UpdateHost, argv: readonly string[], signal: AbortSignal): Promise<string | null> {
  const { code, stdout } = await host.read([...argv, '--version'], signal);
  return code === 0 ? stdout.trim() || null : null;
}

// ---- Release archives ----

const archiveLimits = { sumsBytes: 16_384, archiveBytes: 512 * 1024 * 1024, idleMs: 60_000 } as const;
/** Downloads over https only, redirects included, within `limit` bytes; stalls end it. Returns the SHA-256. */
async function download(host: UpdateHost, url: string, file: string, limit: number, signal: AbortSignal) {
  const stall = new AbortController();
  const timer = setTimeout(() => stall.abort(), archiveLimits.idleMs);
  try {
    const both = AbortSignal.any([signal, stall.signal]);
    const response = await host.fetch(url, { signal: both, redirect: 'follow' });
    if (!response.ok || !response.body || !(response.url || url).startsWith('https://')) {
      await response.body?.cancel();
      return null;
    }
    const digest = createHash('sha256');
    let size = 0;
    await pipeline(
      response.body,
      async function* (pieces: AsyncIterable<Uint8Array>) {
        for await (const bytes of pieces) {
          timer.refresh();
          size += bytes.byteLength;
          if (size > limit) throw new Error('too large');
          digest.update(bytes);
          yield bytes;
        }
      },
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
      { signal: both }
    );
    return digest.digest('hex');
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function newestArchive(host: UpdateHost, signal: AbortSignal): Promise<string | null> {
  try {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(archiveLimits.idleMs)]);
    const response = await host.fetch(`${RELEASES}/latest`, { signal: bounded, redirect: 'manual' });
    await response.body?.cancel();
    const location = response.headers.get('location') ?? '';
    const version = location.startsWith(`${RELEASES}/tag/v`) ? location.slice(`${RELEASES}/tag/v`.length) : '';
    return releasePattern.test(version) ? version : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/**
 * The `coldharvest` and `ch` links that lead straight into `directory`: those on PATH, and in `~/.local/bin`, where the
 * install steps put them whether it is on PATH or not. A link to a link needs no change.
 */
async function linksInto(directory: string, env: Readonly<NodeJS.ProcessEnv>): Promise<string[]> {
  const links: string[] = [];
  const own = path.join(env.HOME || os.homedir(), '.local', 'bin');
  for (const entry of new Set([...absoluteSearchPath(env).split(path.delimiter).filter(Boolean), own]))
    for (const name of ['coldharvest', 'ch']) {
      const link = path.join(entry, name);
      const target = await fs.readlink(link).catch(() => null);
      if (target === null) continue;
      const full = path.resolve(await fs.realpath(entry).catch(() => entry), target);
      const parent = await fs.realpath(path.dirname(full)).catch(() => path.dirname(full));
      if (path.join(parent, path.basename(full)) === path.join(directory, 'bin', 'coldharvest')) links.push(link);
    }
  return links;
}
/** Replaces a link in one step, so there is never a moment without one. */
async function pointLink(link: string, target: string) {
  const staged = `${link}.${randomUUID()}.tmp`;
  try {
    await fs.symlink(target, staged);
    await fs.rename(staged, link);
  } finally {
    await fs.rm(staged, { force: true });
  }
}

async function updateArchive(
  { context, ui, signal }: UpdateOptions,
  host: UpdateHost,
  installed: string
): Promise<Outcome> {
  const newest = await ui.request('Looking up the newest version on GitHub…', 'Looked up.', () =>
    newestArchive(host, signal)
  );
  if (!newest)
    throw new UpdateStopped(
      `GitHub could not say which version is newest. Nothing was changed. Try again in a moment, or see ${RELEASES}/latest`
    );
  if (!newerRelease(newest, context.version)) {
    await ui.line(current(context.commandName, context.version));
    return 'current';
  }
  const old = await fs.realpath(installed);
  const parent = path.dirname(old);
  const folder = `coldharvest-${newest}-${host.target}`;
  const destination = path.join(parent, folder);
  const archive = `${folder}.tar.gz`;
  const from = `${RELEASES}/download/v${newest}`;
  await ui.line(
    `Updating ColdHarvest from ${context.version} to ${newest}. This downloads ${archive} from GitHub, checks it against the release's SHA256SUMS, unpacks it into ${parent} and points your coldharvest command at it. The old version stays in ${old}.`
  );
  const starts = async (binary: string) => (await startedVersion(host, [binary], signal)) === newest && !signal.aborted;
  let stage: string;
  let aside: string | null = null;
  try {
    stage = await fs.mkdtemp(path.join(parent, '.coldharvest-update-'));
  } catch {
    throw new UpdateStopped(`This account cannot write to ${parent}. Nothing was changed.`);
  }
  try {
    const sums = path.join(stage, 'SHA256SUMS');
    if (!(await download(host, `${from}/SHA256SUMS`, sums, archiveLimits.sumsBytes, signal)))
      throw new UpdateStopped('The release checksums could not be downloaded. Nothing was changed. Try again.');
    const expected = (await fs.readFile(sums, 'utf8'))
      .split('\n')
      .map((line) => /^([0-9a-f]{64}) [ *](\S+)$/.exec(line))
      .find((entry) => entry?.[2] === archive)?.[1];
    if (!expected)
      throw new UpdateStopped(
        `Release ${newest} has no archive for this computer (${host.target}) yet. Nothing was changed. Try again later.`
      );
    const file = path.join(stage, archive);
    const sum = await ui.request(`Downloading ${archive}…`, 'Downloaded.', () =>
      download(host, `${from}/${archive}`, file, archiveLimits.archiveBytes, signal)
    );
    if (!sum) throw new UpdateStopped('The archive could not be downloaded. Nothing was changed. Try again.');
    if (sum !== expected)
      throw new UpdateStopped(
        "The downloaded archive does not match the release's checksum, so it was deleted. Nothing was changed. Try again."
      );
    const unpacked = path.join(stage, 'unpacked');
    await fs.mkdir(unpacked);
    const { code } = await host.read(['tar', '-xzf', file, '-C', unpacked], signal);
    signal.throwIfAborted();
    if (code !== 0 || !(await starts(path.join(unpacked, folder, 'bin', 'coldharvest')))) {
      signal.throwIfAborted();
      throw new UpdateStopped(
        `ColdHarvest ${newest} did not start on this computer. You still have ${context.version}.`
      );
    }
    // Only what was checked just now is used. A folder already there (an update that stopped, a copy by hand) is moved
    // aside, never overwritten or deleted.
    if (await fs.lstat(destination).catch(() => null)) {
      aside = `${destination}.replaced-${Date.now()}`;
      await fs.rename(destination, aside);
    }
    await fs.rename(path.join(unpacked, folder), destination).catch(async (error) => {
      if (aside) await fs.rename(aside, destination).catch(() => {});
      throw error;
    });
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  signal.throwIfAborted();
  const binary = path.join(destination, 'bin', 'coldharvest');
  const links = await linksInto(old, context.env);
  const moved: string[] = [];
  try {
    for (const link of links) {
      await pointLink(link, binary);
      moved.push(link);
    }
    for (const link of links) if (!(await starts(link))) throw new Error('did not start');
  } catch {
    for (const link of moved) await pointLink(link, path.join(old, 'bin', 'coldharvest'));
    signal.throwIfAborted();
    throw new UpdateStopped(
      `Your coldharvest command could not be pointed at ${newest}, so it still runs ${context.version}. The new version is in ${destination}.`
    );
  }
  if (aside) await ui.line(`The ${folder} folder that was already there is now ${aside}; you can delete it.`);
  if (!links.length) {
    await ui.line(
      `ColdHarvest ${newest} is in ${destination}. No coldharvest link on your PATH or in ~/.local/bin leads to the old version, so run the new one as ${binary}, or link it yourself.`
    );
    return 'unlinked';
  }
  await ui.line(`${updated(newest)} The old version is still in ${old}; you can delete that folder.`);
  return 'updated';
}

// ---- "Update now?" ----

/**
 * Asks "Update now?" at most once a day, before a command starts, when a reply to an earlier command named a newer
 * release. Never while another command works here. Null: go on with the command; else the exit status to end with.
 */
export async function offerUpdate(
  options: UpdateOptions & {
    readonly ui: UpdateUi & {
      confirm(message: string, signal: AbortSignal, initial?: boolean): Promise<boolean | null>;
    };
    readonly now?: Date;
  }
): Promise<number | null> {
  const { context, state, ui, signal } = options;
  const kind = installation(context, options.cliPath).kind;
  if (kind !== 'npm' && kind !== 'archive') return null;
  const notice = await readUpdateNotice(state);
  const today = localDay(options.now ?? new Date());
  if (!newerRelease(notice.release, context.version) || notice.askedOn === today) return null;
  if (await workOpenHere(state, context.env)) return null;
  // Saved before the question, so closing the terminal on it counts as an answer too.
  if (!(await writeUpdateNotice(state, { ...notice, askedOn: today }))) return null;
  const answer = await ui.confirm(
    `ColdHarvest ${notice.release} is out; you have ${context.version}. Update now?`,
    signal,
    true
  );
  if (answer !== true) {
    if (answer === false) await ui.line(`Not updated. Run ${context.commandName} update when you want it.`);
    return null;
  }
  const outcome = await runUpdate(options);
  // The release a reply named may not be served yet: the command the person typed goes on.
  if (outcome === 'current') return null;
  if (outcome === 'updated') await ui.line('Now run your command again.');
  return typeof outcome === 'number' ? outcome : EXIT.ok;
}

/**
 * What a command says when a reply named a newer client. The release is remembered, so the next command can ask; on a
 * day the question was asked, the line is left out: its answer stands until the next day.
 */
export async function noteNewerRelease(state: string, release: string | null, now = new Date()): Promise<boolean> {
  const notice = await readUpdateNotice(state);
  if (release !== null && notice.release !== release) await writeUpdateNotice(state, { ...notice, release });
  return notice.askedOn !== localDay(now);
}
