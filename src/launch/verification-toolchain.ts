import {
  macVerificationSpaceAvailable,
  checkMacVerificationVolume,
  reclaimMacVerificationOverlays,
} from './verification-macos.ts';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { publishImmutable, syncDirectory } from '../persistence/atomic-file.ts';
import { acquirePathLock, PathLockBusy } from '../persistence/path-lock.ts';
import { NativeProcess } from '../providers/process.ts';
import {
  verificationDependencies,
  verificationLeanPinFor,
  verificationToolchainFile,
  type VerificationLeanPin,
  verificationMathlibPin,
  verificationPinFiles,
  verificationPinFilesFor,
} from './verification-pins.ts';

const messages = {
  unsupported: 'The pinned Lean installer supports Linux x86_64 (including WSL) and Apple silicon macOS.',
  clone: 'The Lean cache needs an APFS volume with file cloning support on macOS.',
  space: 'The macOS verification volumes need at least 6 GiB free.',
  installSpace:
    'A fresh macOS Lean install needs at least 21 GiB free for the toolchain, downloads and scratch reserve.',
  unsafe: 'The Lean install directory must be a private directory owned by this user.',
  busy: 'Another command is installing the pinned Lean toolchain.',
  download: 'The pinned Lean archive could not be downloaded.',
  checksum: 'The Lean archive did not match its pinned checksum and size.',
  changed: 'The installed Lean, Mathlib, or project pins differ from the accepted toolchain.',
  incomplete: 'Mathlib returned an incomplete cache for the pinned dependency set.',
  command: 'The toolchain install command did not complete successfully.',
} as const;
export class VerificationToolchainError extends Error {
  readonly reason: keyof typeof messages;
  constructor(reason: keyof typeof messages, detail?: string) {
    super(detail ? `${messages[reason]} ${detail}` : messages[reason]);
    this.reason = reason;
  }
}
export interface VerificationToolchain {
  readonly directory: string;
  readonly bin: string;
  readonly packages: string;
  readonly pin?: VerificationLeanPin;
  readonly evidence: {
    lean: string;
    mathlib: string;
    manifestSha256: string;
    toolchainSha256: string;
  };
}
export interface VerificationInstallPlan {
  readonly lean: string;
  readonly mathlib: string;
  readonly directory: string;
  readonly installedGiB: number;
}
type InstallerOptions = {
  root: string;
  confirm: (plan: VerificationInstallPlan) => Promise<boolean>;
  signal: AbortSignal;
};
const assetKeyOf = (pin: VerificationLeanPin) =>
  `lean-${pin.version}-${pin.platform}-${pin.arch}-${pin.asset.sha256.slice(0, 12)}`;
const projectFolder = 'cache-project';
const cacheReceipt = 'INSTALLATION-SHA256';
const stageMarker = 'installation.in-progress';
const installIdleMs = 3 * 60_000;
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function verificationToolchainRoot(env: Readonly<NodeJS.ProcessEnv>): string {
  const home = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : homedir();
  const data =
    env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
  return path.join(data, 'coldharvest', 'lean-toolchains');
}
export function assertVerificationPlatform(platform: string, arch: string): VerificationLeanPin {
  const pin = verificationLeanPinFor(platform, arch);
  if (!pin) throw new VerificationToolchainError('unsupported');
  return pin;
}

async function directoryInfo(directory: string) {
  return fs.lstat(directory).catch((error) => {
    if (absent(error)) return null;
    throw error;
  });
}
async function privateDirectory(directory: string) {
  const info = await directoryInfo(directory);
  if (
    info &&
    (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
  )
    throw new VerificationToolchainError('unsafe');
  return info !== null;
}
async function exactFile(file: string, signal: AbortSignal) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
      throw new VerificationToolchainError('changed');
    const digest = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) digest.update(chunk);
    return digest.digest('hex');
  } finally {
    await handle.close();
  }
}
async function assertFile(file: string, sha256: string, signal: AbortSignal) {
  if ((await exactFile(file, signal)) !== sha256) throw new VerificationToolchainError('changed');
}
export async function checkVerificationPinFiles(
  leanPath: string,
  signal: AbortSignal,
  pin?: VerificationLeanPin
): Promise<void> {
  for (const [name, bytes] of Object.entries(verificationPinFilesFor(pin))) {
    const file = path.join(leanPath, name);
    const info = await fs.lstat(file).catch((error) => {
      if (absent(error)) return null;
      throw error;
    });
    if (!info) continue;
    if (!info.isFile() || info.size !== bytes.length || (await exactFile(file, signal)) !== hash(bytes))
      throw new VerificationToolchainError('changed', 'Workspace pin ' + name + ' differs.');
  }
}

export async function writeVerificationPinFiles(leanPath: string, pin?: VerificationLeanPin): Promise<void> {
  const info = await directoryInfo(leanPath);
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new VerificationToolchainError('unsafe');
  for (const [name, bytes] of Object.entries(verificationPinFilesFor(pin)))
    await publishImmutable(leanPath, name, bytes);
}
export const verificationNetworkEnvironmentKeys = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'all_proxy',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const;

function toolEnvironment(
  home: string,
  temporary: string,
  bin: string,
  source: Readonly<NodeJS.ProcessEnv> = process.env
) {
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: temporary,
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const name of verificationNetworkEnvironmentKeys) if (source[name]) env[name] = source[name];
  return env;
}
async function runTool(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeoutMs: number,
  input: { archive?: string; idle?: boolean } = {}
) {
  const child = new NativeProcess({
    binary: '/bin/sh',
    args: ['-c', 'umask 022\nexec "$@"', 'ch-toolchain', binary, ...args],
    cwd,
    env,
    signal,
    timeoutMs,
    idleTimeout: input.idle ?? false,
    maxBytes: 8 * 1024 * 1024,
    keepStderr: true,
  });
  if (input.archive) {
    const piping = pipeline(createReadStream(input.archive), createZstdDecompress(), child.child.stdin, {
      signal,
    }).catch((error) => {
      child.stop('transport');
      return error;
    });
    const [failure] = await Promise.all([piping, child.done]);
    if (failure) {
      signal.throwIfAborted();
      throw new VerificationToolchainError('command', 'Could not extract the pinned archive.');
    }
  } else {
    child.end();
    await child.done;
  }
  signal.throwIfAborted();
  if (!child.localProcessStopped || child.failure || child.exitCode !== 0)
    throw new VerificationToolchainError('command', `${path.basename(binary)} ${args[0] ?? ''} failed.`.trim());
  return child.stdout.trim();
}

async function downloadArchive(
  destination: string,
  pin: VerificationLeanPin,
  signal: AbortSignal,
  localArchive?: string
) {
  const stall = new AbortController();
  const timer = setTimeout(() => stall.abort(), installIdleMs);
  try {
    return await writeArchive(
      destination,
      pin,
      signal,
      AbortSignal.any([signal, stall.signal]),
      () => timer.refresh(),
      localArchive
    );
  } finally {
    clearTimeout(timer);
  }
}
async function writeArchive(
  destination: string,
  pin: VerificationLeanPin,
  signal: AbortSignal,
  deadline: AbortSignal,
  progress: () => void,
  localArchive?: string
) {
  let source;
  if (localArchive) source = createReadStream(localArchive);
  else {
    try {
      const response = await fetch(pin.asset.url, { signal: deadline, redirect: 'follow' });
      progress();
      if (!response.ok || !response.body || new URL(response.url).protocol !== 'https:') {
        await response.body?.cancel();
        throw new VerificationToolchainError('download');
      }
      source = response.body;
    } catch (error) {
      signal.throwIfAborted();
      throw new VerificationToolchainError('download');
    }
  }
  const digest = createHash('sha256');
  let size = 0;
  try {
    await pipeline(
      source,
      async function* (pieces: AsyncIterable<Uint8Array>) {
        for await (const bytes of pieces) {
          progress();
          size += bytes.byteLength;
          if (size > pin.asset.byteLength) throw new VerificationToolchainError('checksum');
          digest.update(bytes);
          yield bytes;
        }
      },
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
      { signal: deadline }
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof VerificationToolchainError) throw error;
    throw new VerificationToolchainError('download');
  }
  if (size !== pin.asset.byteLength || digest.digest('hex') !== pin.asset.sha256)
    throw new VerificationToolchainError('checksum');
}

function locations(directory: string, pin: VerificationLeanPin): VerificationToolchain {
  return {
    directory,
    pin,
    bin: path.join(directory, pin.directory, 'bin'),
    packages: path.join(directory, projectFolder, '.lake', 'packages'),
    evidence: {
      lean: `v${pin.version}`,
      mathlib: verificationMathlibPin.revision,
      manifestSha256: hash(verificationPinFiles['lake-manifest.json']),
      toolchainSha256: hash(verificationToolchainFile(hash(verificationPinFiles['lakefile.toml']), pin)),
    },
  };
}
async function checkBinaries(directory: string, pin: VerificationLeanPin, signal: AbortSignal) {
  const lean = path.join(directory, pin.directory);
  for (const [file, sha256] of Object.entries(pin.files)) {
    const full = path.join(lean, file);
    if ((await fs.realpath(full)) !== full) throw new VerificationToolchainError('changed');
    await assertFile(full, sha256, signal);
    if (file.startsWith('bin/')) await fs.access(full, constants.X_OK);
  }
}
async function checkMathlib(packages: string, signal: AbortSignal, cacheSha256: string) {
  for (const dependency of verificationDependencies) {
    const directory = path.join(packages, dependency.name);
    if ((await fs.realpath(directory)) !== directory) throw new VerificationToolchainError('changed');
    const head = path.join(directory, '.git', 'HEAD');
    if ((await fs.realpath(head)) !== head) throw new VerificationToolchainError('changed');
    await assertFile(head, hash(Buffer.from(`${dependency.rev}\n`)), signal);
  }
  await assertFile(path.join(packages, verificationMathlibPin.cacheFile), cacheSha256, signal);
}
/** Digest the acquired tree's bytes and paths. GNU tar preserves link targets and sorts entries. */
export async function hashVerificationTree(
  directory: string,
  signal: AbortSignal,
  excludedPaths: readonly string[] = []
) {
  signal.throwIfAborted();
  if (process.platform === 'darwin') {
    // BSD tar lacks GNU tar's deterministic ordering options. This inventory is
    // host-local and binds entry names, permission bits, bytes and symlink targets.
    const digest = createHash('sha256');
    const excluded = new Set(excludedPaths);
    const visit = async (relative: string): Promise<void> => {
      signal.throwIfAborted();
      if (excluded.has(relative)) return;
      const full = path.join(directory, relative);
      const info = await fs.lstat(full);
      if (info.isDirectory()) {
        digest.update(JSON.stringify([relative, 'directory', info.mode]) + '\n');
        for (const entry of (await fs.readdir(full)).sort()) await visit(path.join(relative, entry));
      } else if (info.isSymbolicLink()) {
        digest.update(JSON.stringify([relative, 'link', await fs.readlink(full)]) + '\n');
      } else if (info.isFile()) {
        digest.update(JSON.stringify([relative, 'file', info.mode, await exactFile(full, signal)]) + '\n');
      } else throw new VerificationToolchainError('changed');
    };
    await visit('');
    return digest.digest('hex');
  }
  return hashVerificationTar(directory, signal, excludedPaths);
}

async function hashVerificationTar(
  directory: string,
  signal: AbortSignal,
  excludedPaths: readonly string[],
  mode?: string
) {
  const archive = spawn(
    'tar',
    [
      '--create',
      '--file=-',
      '--sort=name',
      '--format=gnu',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '--anchored',
      ...(mode ? ['--mode=' + mode] : []),
      ...excludedPaths.map((relativePath) => `--exclude=./${relativePath}`),
      '--directory',
      directory,
      '.',
    ],
    { env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'], signal }
  );
  const digest = createHash('sha256');
  const consume = async () => {
    for await (const chunk of archive.stdout) digest.update(chunk);
  };
  const finished = new Promise<void>((resolve, reject) => {
    archive.once('error', reject);
    archive.once('close', (code) => (code === 0 ? resolve() : reject(new VerificationToolchainError('changed'))));
  });
  await Promise.all([finished, consume()]);
  signal.throwIfAborted();
  return digest.digest('hex');
}
/**
 * Linux GNU tar v1 bound mode bits, but a legacy receipt did not record the build's umask.
 * Recover mode-only matches for conventional Lake build permissions while hashing every byte
 * and path. Never change the rebuilt tree or apply this to installation inventories.
 */
export async function matchesLegacyLinuxCompiledTree(
  directory: string,
  expected: string,
  signal: AbortSignal
): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const profiles = [
    { directory: 0o700, file: 0o600, archiveMode: 'go=' },
    { directory: 0o755, file: 0o644, archiveMode: 'go=rX' },
    { directory: 0o775, file: 0o664, archiveMode: 'g=rwX,o=rX' },
  ];
  const rootMode = (await fs.lstat(directory)).mode & 0o7777;
  const actual = profiles.find((profile) => profile.directory === rootMode);
  async function checkModes(root: string, profile: (typeof profiles)[number]): Promise<boolean> {
    signal.throwIfAborted();
    const info = await fs.lstat(root);
    const mode = info.mode & 0o7777;
    if (info.isFile()) return mode === profile.file;
    if (!info.isDirectory() || mode !== profile.directory) return false;
    for (const entry of await fs.readdir(root)) {
      if (!(await checkModes(path.join(root, entry), profile))) return false;
    }
    return true;
  }
  // The root mode selects the rebuild's one supported profile. Compare the other legacy
  // profiles only when every entry agrees, so this cannot admit unusual modes or links.
  if (!actual || !(await checkModes(directory, actual))) return false;
  for (const profile of profiles) {
    if (profile === actual) continue;
    if ((await hashVerificationTar(directory, signal, [], profile.archiveMode)) === expected) return true;
  }
  return false;
}

async function installationInventory(tool: VerificationToolchain, signal: AbortSignal) {
  const runtime = await hashVerificationTree(path.dirname(tool.bin), signal);
  // Git may refresh checkout stat data without changing HEAD or any installed file.
  const indexes = verificationDependencies.map(({ name }) => `${name}/.git/index`);
  const mathlib = await hashVerificationTree(tool.packages, signal, indexes);
  return Buffer.from(`lean ${runtime}\nmathlib ${mathlib}\n`);
}
async function checkInstalledPins(
  installed: VerificationToolchain,
  signal: AbortSignal,
  cacheSha256: string = verificationMathlibPin.cacheSha256
) {
  const project = path.join(installed.directory, projectFolder);
  for (const [name, bytes] of Object.entries(verificationPinFilesFor(installed.pin)))
    await assertFile(path.join(project, name), hash(bytes), signal);
  await checkBinaries(
    installed.directory,
    installed.pin ?? assertVerificationPlatform(process.platform, process.arch),
    signal
  );
  await checkMathlib(installed.packages, signal, cacheSha256);
}
/** Check the installed pins for receipt comparison. Executing Lean still requires the complete installation audit. */
export async function publicationPinsMatch(root: string, signal: AbortSignal): Promise<boolean> {
  try {
    const pin = assertVerificationPlatform(process.platform, process.arch);
    const directory = path.join(await fs.realpath(root), assetKeyOf(pin));
    if (!(await privateDirectory(directory))) return false;
    await checkInstalledPins(locations(directory, pin), signal);
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
async function installedToolchain(
  directory: string,
  pin: VerificationLeanPin,
  signal: AbortSignal,
  cacheSha256?: string
) {
  if (!(await privateDirectory(directory))) return null;
  const installed = locations(directory, pin);
  try {
    await checkInstalledPins(installed, signal, cacheSha256);
    const inventory = await installationInventory(installed, signal);
    await assertFile(path.join(directory, cacheReceipt), hash(inventory), signal);
  } catch (error) {
    signal.throwIfAborted();
    throw new VerificationToolchainError('changed');
  }
  return installed;
}
async function prepareMathlib(installed: VerificationToolchain, tempHome: string, tmp: string, signal: AbortSignal) {
  const project = path.join(installed.directory, projectFolder);
  const env = toolEnvironment(tempHome, tmp, installed.bin);
  await fs.mkdir(installed.packages, { recursive: true, mode: 0o700 });
  await writeVerificationPinFiles(project, installed.pin);
  for (const dependency of verificationDependencies) {
    const directory = path.join(installed.packages, dependency.name);
    await fs.mkdir(directory, { mode: 0o700 });
    await runTool('git', ['init', '--quiet'], directory, env, signal, 15_000);
    await runTool('git', ['remote', 'add', 'origin', dependency.url], directory, env, signal, 15_000);
    await runTool(
      'git',
      ['fetch', '--progress', '--no-tags', '--depth=1', 'origin', dependency.rev],
      directory,
      env,
      signal,
      installIdleMs,
      { idle: true }
    );
    await runTool('git', ['checkout', '--quiet', '--detach', dependency.rev], directory, env, signal, 90_000);
  }
  const output = await runTool(
    path.join(installed.bin, 'lake'),
    ['exe', 'cache', 'get'],
    project,
    env,
    signal,
    installIdleMs,
    { idle: true }
  );
  requireCompleteMathlibCache(output);
}
/** The pinned cache tool reports the actual number of unpacked entries for this fresh install. */
export function requireCompleteMathlibCache(output: string): void {
  const complete = /^Decompressed ([0-9]+) file\(s\)\r?$/m.exec(output);
  if (Number(complete?.[1]) !== verificationMathlibPin.cacheEntries) throw new VerificationToolchainError('incomplete');
}
async function clearAbandonedStages(root: string, assetKey: string, stagePrefix: string) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(stagePrefix) ||
      !/^[A-Za-z0-9]{6}$/.test(entry.name.slice(stagePrefix.length))
    )
      continue;
    const stage = path.join(root, entry.name);
    const marker = await fs.readFile(path.join(stage, stageMarker), 'utf8').catch(() => null);
    if (marker === assetKey) await fs.rm(stage, { recursive: true, force: true });
  }
}
type OfflineInstallerFixture = {
  pin: VerificationLeanPin;
  cacheSha256: string;
  prepareMathlib: typeof prepareMathlib;
};

async function prepareInstallationVolume(root: string, pin: VerificationLeanPin, signal: AbortSignal, fresh = false) {
  if (pin.platform !== 'darwin') return;
  await reclaimMacVerificationOverlays(root, signal);
  // Budget the installed dependency tree and still-compressed downloads at
  // their peak, with room for verification scratch once acquisition finishes.
  if (!(await macVerificationSpaceAvailable(root, fresh ? 21 : 6)))
    throw new VerificationToolchainError(fresh ? 'installSpace' : 'space');
  try {
    await checkMacVerificationVolume(root, signal);
  } catch (error) {
    signal.throwIfAborted();
    if ((error as { code?: unknown }).code === 42) throw new VerificationToolchainError('clone');
    throw new VerificationToolchainError(
      'command',
      'Check the macOS developer tools and write access to the Lean cache.'
    );
  }
}

async function install(
  options: InstallerOptions,
  localArchive?: string,
  fixture?: OfflineInstallerFixture
): Promise<VerificationToolchain | null> {
  const { signal } = options;
  const hostPin = assertVerificationPlatform(process.platform, process.arch);
  if (fixture && (fixture.pin.platform !== hostPin.platform || fixture.pin.arch !== hostPin.arch))
    throw new VerificationToolchainError('unsupported');
  const pin = fixture?.pin ?? hostPin;
  const assetKey = assetKeyOf(pin);
  const stagePrefix = `.${assetKey}.install-`;
  signal.throwIfAborted();
  if (!path.isAbsolute(options.root)) throw new VerificationToolchainError('unsafe');
  const rootExists = await privateDirectory(options.root);
  if (rootExists) {
    const root = await fs.realpath(options.root);
    const installed = await installedToolchain(path.join(root, assetKey), pin, signal, fixture?.cacheSha256);
    if (installed) {
      if (pin.platform === 'darwin') {
        // A crash after publishing the installation can leave its stage.
        // Reclaim it under the same lock that guards staging.
        const release = await acquirePathLock(root, installed.directory).catch(() => null);
        if (release) {
          try {
            await clearAbandonedStages(root, assetKey, stagePrefix);
          } finally {
            await release();
          }
        }
      }
      await prepareInstallationVolume(root, pin, signal);
      return installed;
    }
  }
  if (
    !(await options.confirm({
      lean: pin.version,
      mathlib: verificationMathlibPin.revision,
      directory: path.join(options.root, assetKey),
      installedGiB: 11,
    }))
  )
    return null;
  signal.throwIfAborted();
  await fs.mkdir(options.root, { recursive: true, mode: 0o700 });
  await privateDirectory(options.root);
  const root = await fs.realpath(options.root);
  const final = path.join(root, assetKey);
  const release = await acquirePathLock(root, final).catch((error) => {
    if (error instanceof PathLockBusy) throw new VerificationToolchainError('busy');
    throw error;
  });
  try {
    const existing = await installedToolchain(final, pin, signal, fixture?.cacheSha256);
    if (existing) {
      await prepareInstallationVolume(root, pin, signal);
      return existing;
    }
    await clearAbandonedStages(root, assetKey, stagePrefix);
    await prepareInstallationVolume(root, pin, signal, true);
    const stage = await fs.mkdtemp(path.join(root, stagePrefix));
    try {
      await fs.writeFile(path.join(stage, stageMarker), assetKey, { flag: 'wx', mode: 0o600 });
      const candidate = path.join(stage, 'ready');
      const home = path.join(stage, 'home');
      const tmp = path.join(stage, 'tmp');
      for (const directory of [candidate, home, tmp]) await fs.mkdir(directory, { mode: 0o700 });
      const archive = path.join(stage, 'lean.tar.zst');
      await downloadArchive(archive, pin, signal, localArchive);
      const tool = locations(candidate, pin);
      const env = toolEnvironment(home, tmp, '/usr/bin', {});
      await runTool(
        'tar',
        ['--extract', '--file=-', '--directory', candidate, '--no-same-owner', '--no-same-permissions'],
        candidate,
        env,
        signal,
        5 * 60_000,
        { archive }
      );
      await fs.unlink(archive);
      await checkBinaries(candidate, pin, signal);
      const lean = path.join(tool.bin, 'lean');
      if ((await runTool(lean, ['--githash'], candidate, env, signal, 15_000)) !== pin.commit)
        throw new VerificationToolchainError('changed');
      await (fixture?.prepareMathlib ?? prepareMathlib)(tool, home, tmp, signal);
      await checkInstalledPins(tool, signal, fixture?.cacheSha256);
      await publishImmutable(candidate, cacheReceipt, await installationInventory(tool, signal));
      signal.throwIfAborted();
      await fs.rename(candidate, final);
      await syncDirectory(root);
      return locations(final, pin);
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  } finally {
    await release();
  }
}

export function ensureVerificationToolchain(options: InstallerOptions) {
  return install(options);
}
/** Source-test helper. The CLI always uses the official host pins and dependency acquisition. */
export function installVerificationToolchainFromArchive(
  options: InstallerOptions,
  archive: string,
  fixture?: OfflineInstallerFixture
) {
  return install(options, archive, fixture);
}
