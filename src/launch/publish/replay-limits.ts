import { execFile } from 'node:child_process';
import { totalmem } from 'node:os';
import { mkdtemp, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const mib = 1024 ** 2;
const memoryLimit = Math.min(12 * 1024, Math.floor(totalmem() / (2 * mib))) * mib;
/** #179 W8o: verify's build of a proof is held to the memory the publication build of the same project has. */
export const verificationBuildMemoryBytes = memoryLimit;
// The task controller counts Lake, every compiler process, and their runtime threads.
// The CH-40 package could exhaust 32 tasks even with one Lean worker per process. #179 W8o: Lean also starts about one
// thread per kernel check still pending in a module, whatever LEAN_NUM_THREADS says: CH-55352's proof attempt 4 has
// modules with 64 and 63 `decide +kernel` theorems, whose Lean processes reached 73 and 71 threads, so its reader
// build lost both modules to "failed to create thread" at 64 tasks (verify's build, without this ceiling, peaked at
// 122 with two Lean workers). Memory, not this ceiling, is the build's real limit; the ceiling only stops a runaway.
export const publicationTaskLimit = 1024;
// This quota covers project Lake outputs. Dependency overlays and /tmp consume separate cgroup-bounded memory.
export const publicationScratchBytes = 2 * 1024 ** 3;
// The reader shares its mount with directory metadata and a bounded 4 MiB result capture.
export const publicationBuildBytes = publicationScratchBytes - 8 * mib;

// Check the effective cgroup before starting Bubblewrap. A manager that accepts the
// properties without an active controller cannot authorize the authored script.
const publicationLimitPrelude = [
  'set -euo pipefail',
  // Compiled-tree fingerprints cover file modes. A transient service and a caller's
  // scope can inherit different masks, so set the same private mask in both builds.
  'umask 077',
  'IFS=: read -r hierarchy controllers group < /proc/self/cgroup',
  'test "$hierarchy:$controllers" = "0:"',
  'limits="/sys/fs/cgroup$group"',
  'test "$(cat "$limits/memory.max")" = "$1"',
  'test "$(cat "$limits/memory.swap.max")" = 0',
  'test "$(cat "$limits/pids.max")" = "$2"',
  'shift 2',
];
export const publicationLimitCheck = [...publicationLimitPrelude, 'exec "$@"'].join('\n');

const auditLimitCheck = [
  ...publicationLimitPrelude,
  'observation=$1',
  'shift',
  'counter() {',
  '  local field value',
  '  count=',
  '  while read -r field value; do',
  '    if [[ "$field" == "$1" ]]; then count=$value; return; fi',
  '  done < "$limits/$2"',
  '}',
  'sample() {',
  '  counter oom memory.events || :',
  '  local oom=$count',
  '  counter oom_kill memory.events || :',
  '  local oom_kill=$count',
  '  counter max pids.events || :',
  '  printf "%s %s %s\\n" "$oom" "$oom_kill" "$count"',
  '}',
  'sample > "$observation" || :',
  'status=0',
  '"$@" || status=$?',
  'sample >> "$observation" || :',
  'exit "$status"',
].join('\n');

export async function publicationBuildMount() {
  const supplied = process.env.PUBLICATION_BUILD_TMPFS;
  if (supplied) return { mount: path.resolve(supplied), unit: undefined, close: async () => {} };
  const runtime = '/run/user/' + process.getuid!();
  const mount = await mkdtemp(path.join(runtime, 'coldharvest-build-'));
  const unit = path.basename(mount) + '.service';
  return {
    mount,
    unit,
    async close() {
      // systemd-run's client can exit first when the caller cancels. Stop its unique service before cleanup.
      await execute('/usr/bin/systemctl', ['--user', 'stop', unit], {
        env: { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: runtime },
        timeout: 15_000,
      }).catch((error: { stderr?: string }) => {
        if (!/not loaded|not found/i.test(error.stderr ?? '')) throw error;
      });
      await rmdir(mount);
    },
  };
}

const userManagerEnvironment = () => ({
  PATH: '/usr/bin:/bin',
  LANG: 'C',
  XDG_RUNTIME_DIR: '/run/user/' + process.getuid?.(),
});

type PublicationAuditScope = {
  unit: string;
  counterFile: string;
};

async function auditScopeCommand(command: string, ...args: string[]) {
  return execute('/usr/bin/systemctl', ['--user', command, ...args], {
    env: userManagerEnvironment(),
    timeout: 5_000,
    maxBuffer: 16_384,
  });
}

export async function publicationAuditResult(unit: string): Promise<string | null> {
  try {
    const { stdout } = await auditScopeCommand('show', '-p', 'Result', '-p', 'ActiveState', '-p', 'LoadState', unit);
    if (/^LoadState=not-found$/mu.test(stdout)) return null;
    const active = /^ActiveState=(.*)$/mu.exec(stdout)?.[1];
    const result = /^Result=(.+)$/mu.exec(stdout)?.[1] ?? null;
    if (active === 'failed' || active === 'inactive') return result;
    return active === 'deactivating' && result !== 'success' ? result : null;
  } catch {
    // A successful collected unit, or a manager that became unavailable, may leave no result.
    return null;
  }
}

export async function closePublicationAuditScope(unit: string): Promise<boolean> {
  try {
    await auditScopeCommand('stop', unit);
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    if (!/not loaded|not found|could not be found/i.test(stderr)) return false;
  }
  // Stopping settles any running processes. Resetting only clears the failed unit record.
  await auditScopeCommand('reset-failed', unit).catch(() => undefined);
  return true;
}

export function publicationReplayScope(
  sandboxArgs: readonly string[],
  build?: {
    mount: string;
    unit: string | undefined;
    project: string;
    packages: string;
    timeoutMs: number;
    umask?: number;
  },
  audit?: PublicationAuditScope
) {
  const command =
    build === undefined
      ? []
      : [
          // Verification's compiled-tree digest includes file modes. Reproduce that build inside the same private quota mount.
          ...(build.umask === undefined
            ? []
            : ['/usr/bin/bash', '-c', 'umask "$1"; shift; exec "$@"', 'verification-build', build.umask.toString(8)]),
          '/usr/bin/python3',
          '-I',
          fileURLToPath(new URL('./retain-build.py', import.meta.url)),
          build.mount,
          String(publicationScratchBytes),
          String(publicationScratchBytes - publicationBuildBytes),
          build.project,
          build.packages,
        ];
  const executable = [
    '/usr/bin/bash',
    '-c',
    audit ? auditLimitCheck : publicationLimitCheck,
    'publication-replay',
    String(memoryLimit),
    String(publicationTaskLimit),
    ...(audit ? [audit.counterFile] : []),
    ...command,
    '/usr/bin/bwrap',
    ...sandboxArgs,
  ];
  return {
    binary: '/usr/bin/systemd-run',
    args: [
      '--user',
      ...(audit
        ? ['--scope', '--unit=' + audit.unit]
        : build?.unit
          ? [
              '--unit=' + build.unit,
              '--wait',
              '--pipe',
              '--service-type=exec',
              // #179 W8o: 30 seconds past the build's own timeout, so the client's timer stops it, not systemd.
              '--property=RuntimeMaxSec=' + (Math.ceil(build.timeoutMs / 1000) + 30),
              '--property=TemporaryFileSystem=' + build.mount + ':size=' + publicationScratchBytes + ',mode=0700',
            ]
          : ['--scope']),
      '--quiet',
      // Keep a failed audit unit until the client, outside the audited cgroup, can read its result.
      ...(audit ? [] : ['--collect']),
      '--property=MemoryMax=' + memoryLimit,
      '--property=MemorySwapMax=0',
      '--property=TasksMax=' + publicationTaskLimit,
      '--',
      ...executable,
    ],
    env: userManagerEnvironment(),
  };
}

export const verificationPackageOverlay = (packages: string, destination: string) => [
  '--overlay-src',
  packages,
  '--tmp-overlay',
  destination,
];

export async function checkPublicationReplayLimits(packages: string, signal: AbortSignal) {
  const { binary, args, env } = publicationReplayScope([
    '--unshare-all',
    '--unshare-user',
    '--disable-userns',
    '--die-with-parent',
    '--new-session',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/tmp/packages',
    ...verificationPackageOverlay(packages, '/tmp/packages'),
    '--',
    '/usr/bin/test',
    '-d',
    '/tmp/packages',
  ]);
  try {
    await execute(binary, args, { env, signal, timeout: 10_000, maxBuffer: 16 * 1024 });
  } catch {
    signal.throwIfAborted();
    throw new Error(
      'Publication replay needs Bubblewrap with package overlay support and a systemd user session with cgroup v2 memory and task limits.'
    );
  }
}
