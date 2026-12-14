import { acquirePathLock } from '../persistence/path-lock.ts';
import { publishImmutable, settlePublishedFile } from '../persistence/atomic-file.ts';
import { macGrantSettled } from '../providers/scratch-space.ts';
import { readPrivate } from '../providers/storage.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { withMacProbeJob } from '../providers/codex-sandbox.ts';
import type { MacSolveBinding, ProcessOptions } from '../providers/process.ts';
import { verificationDependencies, verificationMacMemory } from './verification-pins.ts';
import type { VerificationToolchain } from './verification-toolchain.ts';

const systemPaths = ['/System/Library', '/usr/lib', '/usr/bin', '/usr/share', '/bin', '/dev/null', '/dev/urandom'];
// dyld and the system component loader probe these directories before opening
// system frameworks. Allow the directory metadata, never the contents.
const systemMetadata = [
  '/Library',
  '/etc',
  '/System/Cryptexes/App',
  '/System/Cryptexes/OS',
  '/System/Volumes/Data',
  '/System/Volumes/Preboot',
];

export function macVerificationProfile(reads: readonly string[], writes: readonly string[]) {
  const rule = (op: string, paths: readonly string[]) =>
    '(allow ' + op + ' ' + paths.map((entry) => '(subpath ' + JSON.stringify(entry) + ')').join(' ') + ')';
  const ancestors = new Set<string>(systemMetadata);
  for (const entry of [...reads, ...writes, ...systemPaths]) {
    let parent = path.dirname(entry);
    while (!ancestors.has(parent)) {
      ancestors.add(parent);
      if (parent === '/') break;
      parent = path.dirname(parent);
    }
  }
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork sysctl-read)',
    '(allow file-read-metadata ' + [...ancestors].map((dir) => '(literal ' + JSON.stringify(dir) + ')').join(' ') + ')',
    '(allow signal (target self))',
    '(deny file-link)',
    '(deny file-write-flags)',
    '(allow file-read-data (literal "/"))', // dyld reads the root directory, not its descendants.
    rule('file-read*', [...reads, ...systemPaths]),
    rule('file-write*', [...writes, '/dev/null']),
  ].join('\n');
}

const execute = promisify(execFile);
const cloneTree = `import ctypes, errno, os, sys
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
if lib.clonefile(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 0) != 0:
    code = ctypes.get_errno()
    if code in (errno.ENOTSUP, errno.EXDEV, errno.ENOSYS):
        sys.exit(42)
    raise OSError(code, os.strerror(code))
`;

const overlayPrefix = '.verify-packages-';
const overlayMarker = 'verification-overlay.json';
const grantName = 'verification.grant';
const jobRecord = 'verification-job.json';
const macDiskLimits = { minFreeBytes: 4 * 1024 ** 3, maxGrowthBytes: 2 * 1024 ** 3 };
type PrivateDirectoryIdentity = { path: string; dev: number; ino: number };
type VerificationJobRecord = {
  grant: string;
  dev: number;
  ino: number;
  recovery: string;
  scratch?: PrivateDirectoryIdentity;
};
export type MacVerificationBinding = MacSolveBinding & {
  recoveryDirectory?: string;
  verificationScratch?: PrivateDirectoryIdentity;
};

export async function macVerificationSpaceAvailable(directory: string, neededGiB = 6) {
  const { bavail, bsize } = await fs.statfs(directory, { bigint: true });
  return bavail * bsize >= BigInt(neededGiB) * 1024n ** 3n;
}

async function revokeGrant(grant: string) {
  await fs.unlink(grant).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return macGrantSettled(grant);
}

/** Hold this directory's lock throughout every phase that can launch Lean. */
export async function lockMacVerification(directory: string): Promise<(() => Promise<void>) | null> {
  const release = await acquirePathLock(directory, path.join(directory, jobRecord)).catch(() => null);
  if (!release) return null;
  try {
    const text = await settlePublishedFile(directory, jobRecord)
      .then(() => readPrivate(directory, jobRecord, 8192))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    if (text === null) return release;
    const { grant, dev, ino, recovery, scratch } = JSON.parse(text) as VerificationJobRecord;
    if (
      typeof grant === 'string' &&
      path.isAbsolute(grant) &&
      path.basename(grant) === grantName &&
      path.normalize(grant) === grant &&
      Number.isInteger(dev) &&
      Number.isInteger(ino) &&
      /^\.verification-grant-[0-9a-f-]{36}$/u.test(recovery)
    ) {
      const parent = path.dirname(grant);
      const current = await fs.lstat(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      // The independent binding is published before launch, so a relocated
      // package overlay cannot hide a running coalition.
      if (
        (!current || ((await samePrivateDirectory(parent, { dev, ino })) && (await revokeGrant(grant)))) &&
        (await macGrantSettled(path.join(directory, recovery)))
      ) {
        if (
          scratch &&
          path.basename(scratch.path).startsWith('lean-check-') &&
          (await samePrivateDirectory(scratch.path, scratch))
        )
          await removeVerificationScratch(scratch.path);
        await fs.unlink(path.join(directory, jobRecord));
        return release;
      }
    }
  } catch {
    // An unreadable previous binding is also an unconfirmed job.
  }
  await release();
  return null;
}

async function removeOverlay(directory: string, identity: { dev: number; ino: number }) {
  if (!(await samePrivateDirectory(directory, identity))) return;
  const packages = path.join(directory, 'packages');
  await removeVerificationScratch(packages);
  // The ownership marker must survive if the package tree still needs cleanup.
  const removed = await fs.lstat(packages).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  );
  if (removed && (await samePrivateDirectory(directory, identity))) await removeVerificationScratch(directory);
}

function cloneVerificationTree(source: string, destination: string, signal: AbortSignal, timeout: number) {
  return execute('/usr/bin/python3', ['-I', '-c', cloneTree, source, destination], {
    signal,
    timeout,
    env: { PATH: '/usr/bin:/bin' },
  });
}

export async function checkMacVerificationVolume(root: string, signal: AbortSignal) {
  await execute('/usr/bin/xcode-select', ['-p'], { signal, timeout: 10_000, env: { PATH: '/usr/bin:/bin' } });
  const directory = await fs.realpath(await fs.mkdtemp(path.join(root, '.verification-volume-')));
  const identity = await fs.lstat(directory);
  try {
    const source = path.join(directory, 'source');
    await fs.mkdir(source, { mode: 0o700 });
    await fs.writeFile(path.join(source, 'fixture'), 'verification clone probe', { mode: 0o600 });
    await cloneVerificationTree(source, path.join(directory, 'clone'), signal, 10_000);
  } finally {
    if (await samePrivateDirectory(directory, identity)) await fs.rm(directory, { recursive: true, force: true });
  }
}

export async function reclaimMacVerificationOverlays(root: string, signal: AbortSignal) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    signal.throwIfAborted();
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(overlayPrefix) ||
      !/^[A-Za-z0-9]{6}$/.test(entry.name.slice(overlayPrefix.length))
    )
      continue;
    const directory = path.join(root, entry.name);
    const marker = path.join(directory, overlayMarker);
    if (!(await fs.lstat(marker).catch(() => null))?.isFile()) continue;
    const release = await acquirePathLock(root, directory).catch(() => null);
    if (!release) continue;
    try {
      if (!(await fs.lstat(marker).catch(() => null))?.isFile()) continue;
      const identity = JSON.parse(await fs.readFile(marker, 'utf8')) as { dev: number; ino: number };
      if (!(await samePrivateDirectory(directory, identity))) continue;
      const grant = path.join(directory, grantName);
      // Revoke before reading the binding, so a late launchd start cannot
      // authorize a job after the abandoned directory was examined.
      if (await revokeGrant(grant)) await removeOverlay(directory, identity);
    } catch {
      // Unreadable metadata or an unconfirmed job leaves private evidence in place.
    } finally {
      await release();
    }
  }
}

export async function withMacVerificationJob<T>(
  project: string,
  driver: string | null,
  toolchain: VerificationToolchain,
  capture: string,
  args: string[],
  writableBuild: boolean,
  memoryLimitBytes: number,
  macBinding: MacVerificationBinding,
  signal: AbortSignal,
  run: (
    launch: Pick<ProcessOptions, 'binary' | 'args' | 'cwd' | 'env' | 'solveDirectory' | 'macMemory' | 'macBinding'>,
    publicDiagnostics: (text: string) => string
  ) => Promise<T>
): Promise<T> {
  const packages = path.join(project, '.lake', 'packages');
  const temporary = path.join(capture, 'runtime');
  const home = path.join(temporary, 'home');
  const runtime = path.dirname(toolchain.bin);
  const localArgs = args.map((arg) =>
    arg.startsWith('/lean/') ? path.join(runtime, arg.slice('/lean/'.length)) : arg === '/audit.lean' ? driver! : arg
  );
  if (args[0] === '/usr/bin/bash') {
    localArgs[0] = '/bin/bash';
    localArgs[2] = localArgs[2]!
      .replace('/lean/bin/leanexport', '"$CH_LEANEXPORT"')
      .replaceAll('/tmp/export-errors', '"$TMPDIR"/export-errors')
      .replace('/usr/bin/sha256sum', '/usr/bin/shasum -a 256');
  }
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const reads = [project, temporary, runtime, toolchain.packages, ...(driver ? [driver] : [])];
  const writes = [temporary, ...(writableBuild ? [path.join(project, '.lake')] : [])];
  // Keep the overlay on the cache's volume so clonefile can use APFS even
  // when the selected project is elsewhere. Never copy the full cache as a fallback.
  let overlay: { directory: string; dev: number; ino: number } | undefined;
  let releaseOverlay: (() => Promise<void>) | undefined;
  let recorded = false;
  try {
    let packageTree = toolchain.packages;
    let gitPath = '';
    if (writableBuild) {
      // The /usr/bin/git shim tries to load Xcode tooling. Resolve the selected
      // executable before confinement and grant reads to just that executable.
      const git = await execute('/usr/bin/xcrun', ['--find', 'git'], {
        signal,
        timeout: 10_000,
        env: { PATH: '/usr/bin:/bin' },
      });
      const executable = await fs.realpath(git.stdout.trim());
      reads.push(executable);
      gitPath = path.dirname(executable) + ':';

      const directory = await fs.realpath(
        await fs.mkdtemp(path.join(path.dirname(toolchain.directory), overlayPrefix))
      );
      const identity = await fs.lstat(directory);
      overlay = { directory, dev: identity.dev, ino: identity.ino };
      releaseOverlay = await acquirePathLock(path.dirname(directory), directory);
      await fs.writeFile(
        path.join(directory, overlayMarker),
        JSON.stringify({ dev: identity.dev, ino: identity.ino }),
        {
          flag: 'wx',
          mode: 0o600,
        }
      );
      packageTree = path.join(directory, 'packages');
      await cloneVerificationTree(toolchain.packages, packageTree, signal, 3 * 60_000);
      reads.push(packageTree);
      writes.push(packageTree);
      // Create the package link before untrusted work. Neither the runner nor
      // later read-only stages delete anything through the writable .lake path.
      await fs.rmdir(packages);
      await fs.symlink(packageTree, packages);
    }
    macBinding.scratchGrant = path.join(overlay?.directory ?? capture, grantName);
    await fs.writeFile(macBinding.scratchGrant, '', { flag: 'wx', mode: 0o600 });
    if (macBinding.recoveryDirectory) {
      const { dev, ino } = await fs.lstat(path.dirname(macBinding.scratchGrant));
      const recovery = '.verification-grant-' + randomUUID();
      macBinding.recoveryGrant = path.join(macBinding.recoveryDirectory, recovery);
      await publishImmutable(
        macBinding.recoveryDirectory,
        jobRecord,
        Buffer.from(
          JSON.stringify({
            grant: macBinding.scratchGrant,
            dev,
            ino,
            recovery,
            ...(macBinding.verificationScratch && { scratch: macBinding.verificationScratch }),
          } satisfies VerificationJobRecord)
        )
      );
      recorded = true;
    }
    const publicDiagnostics = (text: string) =>
      redactMacVerificationPaths(text, [
        [project, '/work'],
        [capture, '/tmp'],
        [runtime, '/lean'],
        [toolchain.packages, '/work/.lake/packages'],
        [packageTree, '/work/.lake/packages'],
        ...(driver ? ([[driver, '/audit.lean']] as const) : []),
      ]);
    return await withMacProbeJob((solveDirectory) =>
      run(
        {
          binary: '/usr/bin/sandbox-exec',
          args: ['-p', macVerificationProfile(reads, writes), ...localArgs],
          cwd: project,
          solveDirectory,
          macBinding,
          macMemory: {
            ...verificationMacMemory,
            maxBytes: Math.min(memoryLimitBytes, verificationMacMemory.maxBytes),
            disk: { ...macDiskLimits, directories: [capture, project, ...(overlay ? [overlay.directory] : [])] },
          },
          env: {
            PATH: toolchain.bin + ':' + gitPath + '/usr/bin:/bin',
            HOME: home,
            TMPDIR: temporary,
            LANG: 'C',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
            LEAN_NUM_THREADS: '2',
            CH_LEANEXPORT: path.join(toolchain.bin, 'leanexport'),
            LEAN_STACK_SIZE_KB: '262144',
            ...(writableBuild
              ? {}
              : {
                  LEAN_PATH: [
                    ...verificationDependencies.map(({ name }) =>
                      path.join(toolchain.packages, name, '.lake/build/lib/lean')
                    ),
                    path.join(project, '.lake/build/lib/lean'),
                  ].join(':'),
                }),
          },
        },
        publicDiagnostics
      )
    );
  } finally {
    try {
      if (recorded && macBinding.recoveryDirectory && !macBinding.unconfirmed)
        await fs.unlink(path.join(macBinding.recoveryDirectory, jobRecord)).catch(() => {});
      if (overlay && !macBinding.unconfirmed) await removeOverlay(overlay.directory, overlay);
    } finally {
      await releaseOverlay?.();
    }
  }
}

// These directories are outside the sandbox's writable roots. Verify the
// original identity after the job is confirmed stopped, before recursive cleanup.
export async function samePrivateDirectory(directory: string, identity: { dev: number; ino: number }) {
  const actual = await fs.lstat(directory).catch(() => null);
  return (
    actual?.isDirectory() &&
    actual.dev === identity.dev &&
    actual.ino === identity.ino &&
    (await fs.realpath(directory).catch(() => null)) === directory
  );
}

/** Call after confirmed teardown, from a directory that retained its private identity. */
export async function removeVerificationScratch(root: string) {
  const writable = async (directory: string): Promise<void> => {
    const info = await fs.lstat(directory).catch(() => null);
    if (!info?.isDirectory() || (await fs.realpath(directory).catch(() => null)) !== directory) return;
    await fs.chmod(directory, 0o700).catch(() => {});
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) if (entry.isDirectory()) await writable(path.join(directory, entry.name));
  };
  try {
    await fs.rm(root, { recursive: true, force: true });
  } catch {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

export function redactMacVerificationPaths(text: string, known: readonly (readonly [string, string])[]) {
  const spellings = known.flatMap(([absolute, replacement]) => [
    [absolute, replacement] as const,
    ...(absolute.startsWith('/private/') ? [[absolute.slice('/private'.length), replacement] as const] : []),
    ...(absolute.startsWith('/System/Volumes/Data/')
      ? [[absolute.slice('/System/Volumes/Data'.length), replacement] as const]
      : []),
    ['/System/Volumes/Data' + absolute, replacement] as const,
  ]);
  // Temporarily mark known paths so the fallback can catch any other
  // absolute host path without changing the virtual paths we export.
  const replacements = spellings.sort(([a], [b]) => b.length - a.length);
  for (const [index, [absolute]] of replacements.entries())
    text = text.replaceAll(absolute, '\u0000' + index + '\u0000');
  const hostPrefix = String.raw`(?:file:\/\/)?\/(?:(?:Users|Volumes|private|var|tmp|Applications|Library|opt|etc)\/|System\/Volumes\/|usr\/local\/)`;
  const quoted = new RegExp('(["\'`])' + hostPrefix + String.raw`[^\r\n]*?\1`, 'gu');
  const unquoted = new RegExp(
    `(?<![\\p{L}\\p{N}_.%/\\u0000-])(-I|-L|-F|-isystem|--sysroot=)?${hostPrefix}[^\\r\\n]+`,
    'gu'
  );
  text = text
    .replace(quoted, (_match, quote: string) => quote + '<host path>' + quote)
    .replace(unquoted, (_match, flag: string | undefined) => (flag ?? '') + '<host path>');
  return text.replace(/\u0000(\d+)\u0000/gu, (_match, index: string) => replacements[Number(index)]?.[1] ?? '');
}
