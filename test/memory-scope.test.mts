// V2 (CH-119): a computing session and its sandbox commands share one memory limit, and the proof scratch's own
// compile command says plainly when that limit stopped Lean.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  memoryScopeAvailable,
  memoryScoped,
  memoryWords,
  sessionMemoryBytes,
  untilAborted,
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

test('V2: an environment that cannot reach the user manager runs unscoped, whatever another environment found', async () => {
  await memoryScopeAvailable();
  assert.equal(await memoryScopeAvailable({ PATH: '/usr/bin:/bin' }), false);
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
