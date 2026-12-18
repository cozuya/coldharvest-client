// V2 (CH-119): one command of a native session could exhaust the machine's memory (a proof session's own
// leanchecker reached 23 GB on a 23 GB WSL VM, and the kernel killed it twice). On Linux a computing session runs
// in a systemd user scope whose memory limit covers the harness and every sandbox command it starts. Inside the
// scope the kernel stops the largest process (the command, not the harness) when the limit is reached, and that
// command ends with status 137. Swap is not allowed to stand in for the limit. The scope's OOM policy is `continue`:
// the default (`stop`) would end the whole session, harness included, after one command's OOM kill.
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { totalmem } from 'node:os';
import path from 'node:path';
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
// The marker says the scope started, so a limit that did not take effect is told apart from a scope that never ran.
const probe = [
  'set -eu',
  'IFS=: read -r hierarchy controllers group < /proc/self/cgroup',
  'test "$hierarchy:$controllers" = "0:"',
  'echo memory-probe-scoped',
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

/** #179 W8o: why a Linux session runs without its memory limit, in fixed words for the run output. */
export type MemoryScopeFailure = 'address' | 'timeout' | 'start' | 'limit';
const failureWords: Record<MemoryScopeFailure, string> = {
  address: 'no systemd user manager could be reached from this login',
  timeout: 'the systemd user manager did not answer within 10 seconds',
  start: 'systemd could not start a memory-limited scope',
  limit: 'the scope started without an active memory limit',
};
/** "runs without its 8 GiB memory limit: …", said once when a computing session starts unscoped. */
export function memoryScopeNotice(failure: MemoryScopeFailure, limit = sessionMemoryBytes()) {
  return (
    'runs without its ' +
    memoryWords(limit) +
    ' memory limit: ' +
    failureWords[failure] +
    '. Its commands can use all of this machine’s memory.'
  );
}

type ManagerAddress = { runtime: string | undefined; bus: string | undefined; given: boolean };
const userManagerRoot = '/run/user';

/**
 * #179 W8o: where to reach the user manager. The environment's own address comes first. A login that sets neither
 * variable still has the manager at its standard address, `/run/user/<uid>`: the owner's verify over Tailscale SSH
 * (which skips PAM and logind, so its processes get no runtime directory or bus address) ran its proof sessions
 * unscoped, and one model command reached 17.5 GB. That address is used only when it is a directory, not a link,
 * owned by this user, with a bus socket of this user's in it; the probe then confirms the manager answers.
 */
export async function userManagerAddresses(
  env: Readonly<NodeJS.ProcessEnv>,
  runUser = userManagerRoot,
  uid = process.getuid?.()
): Promise<ManagerAddress[]> {
  const addresses: ManagerAddress[] = [];
  if (env.XDG_RUNTIME_DIR || env.DBUS_SESSION_BUS_ADDRESS)
    addresses.push({ runtime: env.XDG_RUNTIME_DIR, bus: env.DBUS_SESSION_BUS_ADDRESS, given: true });
  if (uid === undefined) return addresses;
  const runtime = path.join(runUser, String(uid));
  const socket = path.join(runtime, 'bus');
  if (env.XDG_RUNTIME_DIR === runtime && env.DBUS_SESSION_BUS_ADDRESS === 'unix:path=' + socket) return addresses;
  const [directory, bus] = await Promise.all([lstat(runtime).catch(() => null), lstat(socket).catch(() => null)]);
  if (directory?.isDirectory() && directory.uid === uid && bus?.isSocket() && bus.uid === uid)
    addresses.push({ runtime, bus: 'unix:path=' + socket, given: false });
  return addresses;
}

const scopeKey = (env: Readonly<NodeJS.ProcessEnv>, runUser: string) =>
  runUser + '\0' + (env.XDG_RUNTIME_DIR ?? '') + '\0' + (env.DBUS_SESSION_BUS_ADDRESS ?? '');
const probes = new Map<string, Promise<ManagerAddress | null>>();
const found = new Map<string, ManagerAddress>();
const failures = new Map<string, MemoryScopeFailure>();
// #179 W8o: a manager that did not answer is not asked again at that address for 10 minutes, so a kernel replay's
// module-by-module commands do not each wait for it. Every session meanwhile still says it runs without its limit.
const unansweredFor = 10 * 60_000;
const unanswered = new Map<string, number>();
const addressKey = (address: ManagerAddress) => (address.runtime ?? '') + '\0' + (address.bus ?? '');

/**
 * Whether this machine can hold a session to a memory limit: Linux with a systemd user manager whose cgroup v2
 * memory controller is delegated. A manager found is kept for the rest of the process for that environment, and the
 * scoped command is started at the same address (`memoryScopedFor`). #179 W8o: a failed probe is not kept, so the
 * next session asks again, except at an address whose manager did not answer in the last 10 minutes; its reason is
 * kept for the run output (`memoryScopeFailure`). Elsewhere a session runs without this limit (macOS proof sessions
 * have their own job memory limit).
 */
export function memoryScopeAvailable(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  runUser = userManagerRoot,
  probeTimeoutMs = 10_000
): Promise<boolean> {
  if (process.platform !== 'linux') return Promise.resolve(false);
  const key = scopeKey(env, runUser);
  const limit = sessionMemoryBytes();
  const attempt = (address: ManagerAddress, as: ScopeForm): Promise<true | MemoryScopeFailure> => {
    const [binary, ...args] = memoryScoped(['/bin/sh', '-c', probe, 'memory-probe', String(limit)], limit, as);
    return execute(binary!, args, {
      env: {
        PATH: '/usr/bin:/bin',
        LANG: 'C',
        ...(address.runtime && { XDG_RUNTIME_DIR: address.runtime }),
        ...(address.bus && { DBUS_SESSION_BUS_ADDRESS: address.bus }),
      },
      timeout: probeTimeoutMs,
    }).then(
      () => true as const,
      (error: { killed?: boolean; stdout?: unknown }) =>
        error.killed ? 'timeout' : String(error.stdout ?? '').includes('memory-probe-scoped') ? 'limit' : 'start'
    );
  };
  let known = probes.get(key);
  if (!known) {
    known = (async () => {
      const addresses = await userManagerAddresses(env, runUser);
      let failure: MemoryScopeFailure = addresses.length ? 'start' : 'address';
      for (const address of addresses) {
        const at = addressKey(address);
        if ((unanswered.get(at) ?? 0) > Date.now()) {
          if (failure !== 'limit') failure = 'timeout';
          continue;
        }
        for (const as of ['current', 'v253', 'legacy'] as const) {
          const result = await attempt(address, as);
          if (result === true) {
            form = as;
            found.set(key, address);
            failures.delete(key);
            unanswered.delete(at);
            return address;
          }
          // A limit that did not take effect is the most telling answer, then a manager that did not answer.
          if (result === 'limit' || (result === 'timeout' && failure !== 'limit')) failure = result;
          // A manager that did not answer is not asked again in another form.
          if (result === 'timeout') {
            unanswered.set(at, Date.now() + unansweredFor);
            break;
          }
        }
      }
      failures.set(key, failure);
      return null;
    })();
    probes.set(key, known);
    void known.then((address) => {
      if (!address) probes.delete(key);
    });
  }
  return known.then(Boolean);
}

/** Why the last probe for this environment found no memory limit, or null when it found one or none has run. */
export function memoryScopeFailure(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  runUser = userManagerRoot
): MemoryScopeFailure | null {
  return process.platform === 'linux' ? (failures.get(scopeKey(env, runUser)) ?? null) : null;
}

const addressVariables = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;
/**
 * The command in a memory scope, started at the address the probe found for this environment. #179 W8o: a manager
 * reached at its standard address is given that address for `systemd-run` alone; the command itself gets back exactly
 * the two variables its environment had.
 */
export function memoryScopedFor(
  command: readonly string[],
  maxBytes: number,
  env: Readonly<NodeJS.ProcessEnv>
): string[] {
  const address = found.get(scopeKey(env, userManagerRoot));
  if (!address || address.given) return memoryScoped(command, maxBytes);
  const restore = [
    '/usr/bin/env',
    ...addressVariables.flatMap((name) => ['-u', name]),
    ...addressVariables.flatMap((name) => (env[name] ? [name + '=' + env[name]] : [])),
  ];
  return [
    '/usr/bin/env',
    'XDG_RUNTIME_DIR=' + address.runtime,
    'DBUS_SESSION_BUS_ADDRESS=' + address.bus,
    ...memoryScoped([...restore, ...command], maxBytes),
  ];
}
