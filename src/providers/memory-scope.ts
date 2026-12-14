// V2 (CH-119): one command of a native session could exhaust the machine's memory (a proof session's own
// leanchecker reached 23 GB on a 23 GB WSL VM, and the kernel killed it twice). On Linux a computing session runs
// in a systemd user scope whose memory limit covers the harness and every sandbox command it starts. Inside the
// scope the kernel stops the largest process (the command, not the harness) when the limit is reached, and that
// command ends with status 137. Swap is not allowed to stand in for the limit. The scope's OOM policy is `continue`:
// the default (`stop`) would end the whole session, harness included, after one command's OOM kill.
import { execFile } from 'node:child_process';
import { totalmem } from 'node:os';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const gib = 1024 ** 3;

/** About 8 GiB, or half of physical memory where that is lower. */
export function sessionMemoryBytes(physical = totalmem()) {
  return Math.min(8 * gib, Math.floor(physical / 2 / (1024 * 1024)) * 1024 * 1024);
}

/** Plain words for a limit: "8 GiB", "5.9 GiB". */
export function memoryWords(bytes: number) {
  const value = bytes / gib;
  return (Number.isInteger(value) ? String(value) : value.toFixed(1)) + ' GiB';
}

// systemd 253 added a scope OOM policy (older managers do not stop a scope on an OOM kill), and 254 added argument
// expansion for scopes and the option that turns it off. The probe settles which form this manager takes.
type ScopeForm = 'current' | 'v253' | 'legacy';
let form: ScopeForm = 'current';
/** The command, run in a transient user scope with this memory limit and no swap. */
export function memoryScoped(command: readonly string[], maxBytes: number, as: ScopeForm = form): string[] {
  return [
    '/usr/bin/systemd-run',
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    // The scope's command line is passed as given: no `${VAR}` expansion of a path that happens to contain one.
    ...(as === 'current' ? ['--expand-environment=no'] : []),
    '--property=MemoryMax=' + maxBytes,
    '--property=MemorySwapMax=0',
    ...(as === 'legacy' ? [] : ['--property=OOMPolicy=continue']),
    '--',
    ...command,
  ];
}

// The manager can accept the properties without an active memory controller; the probe reads the effective limit.
const probe = [
  'set -eu',
  'IFS=: read -r hierarchy controllers group < /proc/self/cgroup',
  'test "$hierarchy:$controllers" = "0:"',
  'test "$(cat "/sys/fs/cgroup$group/memory.max")" = "$1"',
  'test "$(cat "/sys/fs/cgroup$group/memory.swap.max")" = 0',
].join('\n');

/** The probe's answer, or false once the signal aborts (the caller then sees the abort and stops). */
export function untilAborted(probe: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => resolve(false);
    signal.addEventListener('abort', stop, { once: true });
    void probe.then((value) => {
      signal.removeEventListener('abort', stop);
      resolve(value);
    });
  });
}

const available = new Map<string, Promise<boolean>>();
/**
 * Whether this machine can hold a session to a memory limit: Linux with a systemd user manager whose cgroup v2
 * memory controller is delegated. Checked once per process for each user-manager address: the scoped command is
 * started with the same environment, so an environment that cannot reach the manager runs unscoped. Elsewhere a
 * session runs without this limit (macOS proof sessions have their own job memory limit).
 */
export function memoryScopeAvailable(env: Readonly<NodeJS.ProcessEnv> = process.env): Promise<boolean> {
  if (process.platform !== 'linux' || (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS))
    return Promise.resolve(false);
  const key = (env.XDG_RUNTIME_DIR ?? '') + '\0' + (env.DBUS_SESSION_BUS_ADDRESS ?? '');
  const limit = sessionMemoryBytes();
  const attempt = (as: ScopeForm) => {
    const [binary, ...args] = memoryScoped(['/bin/sh', '-c', probe, 'memory-probe', String(limit)], limit, as);
    return execute(binary!, args, {
      env: {
        PATH: '/usr/bin:/bin',
        LANG: 'C',
        ...(env.XDG_RUNTIME_DIR && { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR }),
        ...(env.DBUS_SESSION_BUS_ADDRESS && { DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS }),
      },
      timeout: 10_000,
    }).then(
      () => true,
      () => false
    );
  };
  let known = available.get(key);
  if (!known) {
    known = (async () => {
      for (const as of ['current', 'v253', 'legacy'] as const)
        if (await attempt(as)) {
          form = as;
          return true;
        }
      return false;
    })();
    available.set(key, known);
  }
  return known;
}
