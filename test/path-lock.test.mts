// #164: a path lock names the live process that holds it, and is taken over once that process has ended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquirePathLock, PathLockBusy } from '../src/persistence/path-lock.ts';

test('#164: a held path lock names its live holder; an ended holder’s lock is taken over', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-path-lock-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = path.join(root, 'attempt');
  const release = await acquirePathLock(root, destination);
  await assert.rejects(
    acquirePathLock(root, destination),
    (error) => error instanceof PathLockBusy && error.pid === process.pid
  );
  await release();
  // A lock left by a process that no longer runs: its marker names a PID that is not alive.
  const again = await acquirePathLock(root, destination);
  const [directory] = (await fs.readdir(root)).filter((name) => name.endsWith('.lock.d'));
  const [marker] = await fs.readdir(path.join(root, directory!));
  await fs.rename(path.join(root, directory!, marker!), path.join(root, directory!, `2147483646-${randomUUID()}`));
  const taken = await acquirePathLock(root, destination);
  await taken();
  await again().catch(() => {});
});
