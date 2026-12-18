// V2 (CH-119): a computing session and its sandbox commands share one memory limit, and the proof scratch's own
// compile command says plainly when that limit stopped Lean.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import {
  memoryScopeAvailable,
  memoryScopeFailure,
  memoryScopeNotice,
  memoryScoped,
  memoryScopedFor,
  memoryWords,
  sessionMemoryBytes,
  untilAborted,
  userManagerAddresses,
} from '../src/providers/memory-scope.ts';
import { NativeProcess } from '../src/providers/process.ts';
import { seedVerificationScratch } from '../src/launch/verification-scratch.ts';

const gib = 1024 ** 3;

test('V2: the session limit is about 8 GiB, or half of physical memory where that is lower', () => {
  assert.equal(sessionMemoryBytes(23.5 * gib), 8 * gib);
  assert.equal(sessionMemoryBytes(12 * gib), 6 * gib);
  assert.equal(sessionMemoryBytes(16 * gib), 8 * gib);
  assert.equal(memoryWords(8 * gib), '8 GiB');
  assert.equal(memoryWords(sessionMemoryBytes(11.8 * gib)), '5.9 GiB');
  assert.deepEqual(memoryScoped(['/bin/true'], 1024), [
    '/usr/bin/systemd-run',
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    '--expand-environment=no',
    '--property=MemoryMax=1024',
    '--property=MemorySwapMax=0',
    '--property=OOMPolicy=continue',
    '--',
    '/bin/true',
  ]);
  // systemd 253 keeps the OOM policy without the expansion option; older managers take neither.
  assert.deepEqual(memoryScoped(['/bin/true'], 1024, 'v253').slice(5), [
    '--property=MemoryMax=1024',
    '--property=MemorySwapMax=0',
    '--property=OOMPolicy=continue',
    '--',
    '/bin/true',
  ]);
  assert.deepEqual(memoryScoped(['/bin/true'], 1024, 'legacy').slice(5), [
    '--property=MemoryMax=1024',
    '--property=MemorySwapMax=0',
    '--',
    '/bin/true',
  ]);
});

// A socket's path has to fit in 108 bytes, which a run's own temporary directory may not leave room for.
async function shortDirectory(t: test.TestContext) {
  const base = os.tmpdir().length < 60 ? os.tmpdir() : '/tmp';
  const directory = await fs.mkdtemp(path.join(base, 'ch-ms-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
async function listen(t: test.TestContext, socket: string) {
  // Stands in for a bus that refuses every client.
  const server = net.createServer((connection) => connection.destroy());
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

test('V2: an environment that cannot reach the user manager runs unscoped, whatever another environment found', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  await memoryScopeAvailable();
  const root = await shortDirectory(t);
  assert.equal(await memoryScopeAvailable({ PATH: '/usr/bin:/bin' }, root), false);
  // #179 W8o: and the run output says why.
  assert.equal(memoryScopeFailure({ PATH: '/usr/bin:/bin' }, root), 'address');
  assert.equal(
    memoryScopeNotice('address', 8 * gib),
    'runs without its 8 GiB memory limit: no systemd user manager could be reached from this login. Its commands can use all of this machine’s memory.'
  );
});

test('#179 W8o: a login without the manager’s address (Tailscale SSH) reaches it at /run/user/<uid> only when that is this user’s directory with a bus socket', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const root = await shortDirectory(t);
  const runtime = path.join(root, String(process.getuid!()));
  const socket = path.join(runtime, 'bus');
  const env = { PATH: '/usr/bin:/bin' };
  assert.deepEqual(await userManagerAddresses(env, root), []);
  assert.equal(await memoryScopeAvailable(env, root), false);
  assert.equal(memoryScopeFailure(env, root), 'address');
  await fs.mkdir(runtime, { mode: 0o700 });
  assert.deepEqual(await userManagerAddresses(env, root), []);
  await fs.writeFile(socket, '');
  assert.deepEqual(await userManagerAddresses(env, root), [], 'a regular file is not a bus');
  await fs.rm(socket);
  await listen(t, socket);
  const standard = { runtime, bus: 'unix:path=' + socket, given: false };
  assert.deepEqual(await userManagerAddresses(env, root), [standard]);
  // The environment's own address comes first, and the standard one stays as the fallback.
  assert.deepEqual(await userManagerAddresses({ ...env, XDG_RUNTIME_DIR: '/mnt/wslg/runtime-dir' }, root), [
    { runtime: '/mnt/wslg/runtime-dir', bus: undefined, given: true },
    standard,
  ]);
  assert.deepEqual(
    await userManagerAddresses({ ...env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: standard.bus }, root),
    [{ ...standard, given: true }]
  );
  // A stale bus beside the standard directory keeps the standard address as the fallback.
  assert.deepEqual(
    await userManagerAddresses(
      { ...env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/bus' },
      root
    ),
    [{ runtime, bus: 'unix:path=/nonexistent/bus', given: true }, standard]
  );
  // A failed probe is not kept: this one found the directory the first did not, and a bus that refuses it.
  assert.equal(await memoryScopeAvailable(env, root), false);
  assert.equal(memoryScopeFailure(env, root), 'start');
  // A link in the directory's place is not followed.
  const linked = await shortDirectory(t);
  await fs.mkdir(path.join(linked, 'real'), { mode: 0o700 });
  await listen(t, path.join(linked, 'real', 'bus'));
  await fs.symlink(path.join(linked, 'real'), path.join(linked, String(process.getuid!())));
  assert.deepEqual(await userManagerAddresses(env, linked), []);
});

test('#179 W8o: a manager that did not answer is not asked again at that address for 10 minutes, and each session still says why it is unscoped', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const root = await shortDirectory(t);
  const runtime = path.join(root, String(process.getuid!()));
  await fs.mkdir(path.join(runtime, 'systemd'), { recursive: true, mode: 0o700 });
  await listen(t, path.join(runtime, 'bus'));
  // Stands in for a user manager that accepts its clients and never answers: systemd-run reaches it at its private
  // socket.
  let connections = 0;
  const silent = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    connections++;
    silent.add(connection);
  });
  await new Promise<void>((resolve) => server.listen(path.join(runtime, 'systemd', 'private'), resolve));
  t.after(() => {
    for (const connection of silent) connection.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const env = { PATH: '/usr/bin:/bin' };
  assert.equal(await memoryScopeAvailable(env, root, 1_000), false);
  assert.equal(memoryScopeFailure(env, root), 'timeout');
  // Asked once, in one form: a manager that did not answer is not asked again in another.
  assert.equal(connections, 1);
  t.mock.timers.tick(9 * 60_000);
  assert.equal(await memoryScopeAvailable(env, root, 1_000), false);
  assert.equal(memoryScopeFailure(env, root), 'timeout');
  assert.equal(connections, 1);
  t.mock.timers.tick(60_001);
  assert.equal(await memoryScopeAvailable(env, root, 1_000), false);
  assert.equal(connections, 2);
});

test('#179 W8o: a session whose environment has no manager address runs scoped at /run/user/<uid>, and its command keeps the environment it had', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const env = { PATH: '/usr/bin:/bin', HOME: '/literal-home' };
  if (!(await memoryScopeAvailable(env))) return t.skip('no systemd user manager at /run/user/<uid>');
  const runtime = '/run/user/' + process.getuid!();
  const command = memoryScopedFor(['/bin/true'], 1024, env);
  assert.deepEqual(command.slice(0, 4), [
    '/usr/bin/env',
    'XDG_RUNTIME_DIR=' + runtime,
    'DBUS_SESSION_BUS_ADDRESS=unix:path=' + runtime + '/bus',
    '/usr/bin/systemd-run',
  ]);
  assert.deepEqual(command.slice(-6), [
    '/usr/bin/env',
    '-u',
    'XDG_RUNTIME_DIR',
    '-u',
    'DBUS_SESSION_BUS_ADDRESS',
    '/bin/true',
  ]);
  // An environment that carries its own address is scoped as before.
  assert.deepEqual(
    memoryScopedFor(['/bin/true'], 1024, { XDG_RUNTIME_DIR: runtime }),
    memoryScoped(['/bin/true'], 1024)
  );
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-memory-scope-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const limit = 128 * 1024 ** 2;
  const child = new NativeProcess({
    binary: '/bin/sh',
    args: [
      '-c',
      'echo "${XDG_RUNTIME_DIR-unset} ${DBUS_SESSION_BUS_ADDRESS-unset} ${HOME}"; IFS=: read -r h c g < /proc/self/cgroup; cat "/sys/fs/cgroup$g/memory.max"; /usr/bin/python3 -c "b = bytearray(512 * 1024 * 1024)"; echo "command $?"',
    ],
    cwd: directory,
    env,
    signal: t.signal,
    timeoutMs: 30_000,
    memoryLimitBytes: limit,
    keepStderr: true,
  });
  child.end();
  await child.done;
  assert.equal(child.exitCode, 0, child.stderr);
  assert.equal(child.stdout, 'unset unset /literal-home\n' + limit + '\ncommand 137\n');
});

test('V2: a cancellation stops waiting for the memory probe without settling it', async () => {
  let settle!: (value: boolean) => void;
  const probe = new Promise<boolean>((resolve) => (settle = resolve));
  const controller = new AbortController();
  const waiting = untilAborted(probe, controller.signal);
  controller.abort();
  assert.equal(await waiting, false);
  settle(true);
  assert.equal(await probe, true);
  assert.equal(await untilAborted(Promise.resolve(true), new AbortController().signal), true);
});

test('V2: a scoped native process that exceeds its limit is stopped with status 137; within it, it runs as before', async (t) => {
  if (!(await memoryScopeAvailable())) return t.skip('no systemd user manager with a delegated memory controller');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-memory-scope-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const run = async (megabytes: number) => {
    const child = new NativeProcess({
      binary: '/usr/bin/python3',
      args: ['-c', `b = bytearray(${megabytes} * 1024 * 1024); print(len(b))`],
      cwd: directory,
      env: { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
      signal: t.signal,
      timeoutMs: 30_000,
      memoryLimitBytes: 128 * 1024 ** 2,
      keepStderr: true,
    });
    child.end();
    await child.done;
    return child;
  };
  const small = await run(16);
  assert.equal(small.exitCode, 0, small.stderr);
  assert.equal(small.stdout.trim(), String(16 * 1024 * 1024));
  const large = await run(512);
  assert.ok(large.exitCode === 137 || large.exitSignal === 'SIGKILL', `${large.exitCode} ${large.exitSignal}`);
  // A session (here a shell standing in for the harness) outlives the one command the limit stopped, and sees 137.
  const session = new NativeProcess({
    binary: '/bin/sh',
    args: ['-c', '/usr/bin/python3 -c "b = bytearray(512 * 1024 * 1024)"; echo "command $?"; echo "${HOME}"'],
    cwd: directory,
    env: { PATH: '/usr/bin:/bin', HOME: '/literal-home', XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
    signal: t.signal,
    timeoutMs: 30_000,
    memoryLimitBytes: 128 * 1024 ** 2,
    keepStderr: true,
  });
  session.end();
  await session.done;
  assert.equal(session.exitCode, 0, session.stderr);
  assert.equal(session.stdout, 'command 137\n/literal-home\n');
});

test('V2: check-lean.sh says in words that Lean ran out of memory when the limit stopped it', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-check-lean-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(await fs.realpath(root), 'lean', 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(path.join(root, 'packages'));
  // The seeder resolves the executable (on macOS), so it exists before seeding.
  await fs.writeFile(path.join(bin, 'lean'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch);
  await seedVerificationScratch(scratch, { bin, packages: path.join(root, 'packages') } as never);
  await fs.writeFile(path.join(scratch, 'Main.lean'), 'module\n');
  for (const [behaviour, status] of [
    ['kill -9 $$', 137],
    ['exit 1', 1],
    ['exit 0', 0],
  ] as const) {
    await fs.writeFile(path.join(bin, 'lean'), '#!/bin/sh\n' + behaviour + '\n', { mode: 0o755 });
    const result = spawnSync('/bin/sh', ['check-lean.sh', 'Main.lean'], { cwd: scratch, encoding: 'utf8' });
    assert.equal(result.status, status, behaviour);
    assert.equal(/most likely for running out of memory/.test(result.stderr), status === 137, result.stderr);
  }
});
