import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, lstat, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  describeShortcut,
  ensureShortcut,
  firstCommand,
  firstRunShortcut,
  rememberShortcut,
  shortcutRecordFile,
  inferredGlobalPaths,
  ownsShortcut,
  removeShortcut,
  shortcutStatus,
} from '../scripts/shortcut.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ch-shortcut-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  await mkdir(binDir);
  const target = join(root, 'cli.js');
  await writeFile(target, '#!/usr/bin/env node\n', { mode: 0o755 });
  return { root, binDir, target, pathValue: binDir };
}

test('creates and removes only its own shortcut', async (t) => {
  const f = await fixture(t);
  assert.equal((await ensureShortcut(f)).status, 'ready');
  assert.equal(await ownsShortcut(join(f.binDir, 'ch'), f.target), true);
  assert.equal(await removeShortcut(f), true);
  assert.equal(await removeShortcut(f), false);
});
test('repeated install is idempotent', async (t) => {
  const f = await fixture(t);
  await ensureShortcut(f);
  assert.equal((await ensureShortcut(f)).status, 'ready');
});
test('does not overwrite another executable', async (t) => {
  const f = await fixture(t);
  const p = join(f.binDir, 'ch');
  await writeFile(p, 'another program', { mode: 0o755 });
  assert.equal((await ensureShortcut(f)).status, 'conflict');
  assert.equal(await readFile(p, 'utf8'), 'another program');
  assert.equal(await removeShortcut(f), false);
});
test('does not replace a dangling foreign symlink', async (t) => {
  const f = await fixture(t);
  await symlink(join(f.root, 'missing'), join(f.binDir, 'ch'));
  assert.equal((await ensureShortcut(f)).status, 'conflict');
});
test('detects a different ch earlier on PATH without executing it', async (t) => {
  const f = await fixture(t);
  const other = join(f.root, 'other');
  await mkdir(other);
  await writeFile(join(other, 'ch'), 'never execute this', { mode: 0o755 });
  const result = await ensureShortcut({ ...f, pathValue: `${other}${delimiter}${f.binDir}` });
  assert.equal(result.status, 'conflict');
  await assert.rejects(lstat(join(f.binDir, 'ch')), { code: 'ENOENT' });
});
test('standard global POSIX layout only', () => {
  assert.deepEqual(inferredGlobalPaths('/example/lib/node_modules/coldharvest', 'linux'), {
    binDir: '/example/bin',
    target: '/example/lib/node_modules/coldharvest/dist/cli.js',
  });
  assert.equal(inferredGlobalPaths('/home/me/coldharvest-client', 'linux'), null);
  assert.equal(inferredGlobalPaths('/example/lib/node_modules/coldharvest', 'win32'), null);
});
test('status distinguishes ready, absent, conflicting, shadowed and off-PATH shortcuts', async (t) => {
  const f = await fixture(t);
  assert.equal((await shortcutStatus(f)).status, 'absent');
  await ensureShortcut(f);
  assert.equal((await shortcutStatus(f)).status, 'ready');
  assert.equal((await shortcutStatus({ ...f, pathValue: '' })).status, 'not_on_path');
  const other = join(f.root, 'other');
  await mkdir(other);
  await writeFile(join(other, 'ch'), 'never execute this', { mode: 0o755 });
  const shadowed = await shortcutStatus({ ...f, pathValue: `${other}${delimiter}${f.binDir}` });
  assert.deepEqual([shadowed.status, shadowed.path], ['shadowed', join(other, 'ch')]);
  await removeShortcut(f);
  await writeFile(join(f.binDir, 'ch'), 'another program', { mode: 0o755 });
  assert.equal((await shortcutStatus(f)).status, 'conflict');
  assert.equal(await readFile(join(f.binDir, 'ch'), 'utf8'), 'another program');
});
test('shortcut messages name the canonical fallback and never print raw control characters', () => {
  for (const status of ['absent', 'conflict', 'shadowed', 'not_on_path', 'unavailable']) {
    const message = describeShortcut({ status, path: '/bin/\u001b[31mch', reason: 'EACCES' }, '/bin');
    assert.match(message, /coldharvest/, status);
    assert.equal(message.includes('\u001b'), false, status);
  }
  assert.match(describeShortcut({ status: 'ready', path: '/x/ch' }, '/x'), /is ready/);
  const offPath = describeShortcut({ status: 'not_on_path', path: '/x/ch' }, '/x');
  assert.match(offPath, /neither `ch` nor `coldharvest` can be found by name/);
  assert(offPath.includes('run "/x/coldharvest" directly'));
  assert.doesNotMatch(offPath, /Use `coldharvest`/);
});
test('a ch that is another path to the ColdHarvest CLI counts as ready for both status and install', async (t) => {
  const f = await fixture(t);
  const userBin = join(f.root, 'user-bin');
  await mkdir(userBin);
  await symlink(f.target, join(userBin, 'ch'));
  const pathValue = `${userBin}${delimiter}${f.binDir}`;
  const status = await shortcutStatus({ ...f, pathValue });
  assert.deepEqual([status.status, status.path], ['ready', join(userBin, 'ch')]);
  assert.equal((await ensureShortcut({ ...f, pathValue })).status, 'ready');
});
test('PATH lookup skips relative entries when the current directory no longer exists', async (t) => {
  const f = await fixture(t);
  await ensureShortcut(f);
  const original = process.cwd();
  const gone = join(f.root, 'gone');
  await mkdir(gone);
  process.chdir(gone);
  await rm(gone, { recursive: true });
  try {
    assert.equal(await firstCommand('ch', `${delimiter}relative${delimiter}${f.binDir}`), join(f.binDir, 'ch'));
  } finally {
    process.chdir(original);
  }
});

test('0.1.25: the first command adds ch once per bin directory, never over another, and remembers a removal', async (t) => {
  const f = await fixture(t);
  const env = { PATH: f.binDir, XDG_CONFIG_HOME: join(f.root, 'config') };
  const paths = { binDir: f.binDir, target: f.target };
  assert.equal(
    await firstRunShortcut({ paths, env }),
    'Added the short name `ch` for `coldharvest`. `coldharvest alias remove` takes it away.'
  );
  assert.equal(await ownsShortcut(join(f.binDir, 'ch'), f.target), true);
  assert.equal((await stat(shortcutRecordFile(env))).mode & 0o077, 0);
  assert.equal(await firstRunShortcut({ paths, env }), null, 'said once');
  // `alias remove` remembers the bin directory: a later first command does not add it again.
  assert.equal(await removeShortcut(f), true);
  await rememberShortcut(f.binDir, shortcutRecordFile(env));
  assert.equal(await firstRunShortcut({ paths, env }), null);
  assert.equal(await lstat(join(f.binDir, 'ch')).catch(() => null), null);
  // Another program's ch is never touched, and nothing is said.
  const g = await fixture(t);
  await writeFile(join(g.binDir, 'ch'), '#!/bin/sh\necho foreign\n', { mode: 0o755 });
  const other = { PATH: g.binDir, XDG_CONFIG_HOME: join(g.root, 'config') };
  assert.equal(await firstRunShortcut({ paths: { binDir: g.binDir, target: g.target }, env: other }), null);
  assert.equal(await readFile(join(g.binDir, 'ch'), 'utf8'), '#!/bin/sh\necho foreign\n');
  // A checkout or project-local install is not a global one: nothing is done.
  const checkout = await fixture(t);
  const env3 = { PATH: checkout.binDir, XDG_CONFIG_HOME: join(checkout.root, 'config') };
  assert.equal(await firstRunShortcut({ env: env3 }), null);
  assert.equal(await lstat(shortcutRecordFile(env3)).catch(() => null), null);
});

test('0.1.25: an unreadable shortcut record (a pipe) never holds a command up', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const env = { PATH: f.binDir, XDG_CONFIG_HOME: join(f.root, 'config') };
  await mkdir(dirname(shortcutRecordFile(env)), { recursive: true });
  const made = spawnSync('mkfifo', [shortcutRecordFile(env)]);
  if (made.status !== 0) return t.skip('mkfifo is unavailable');
  assert.equal(
    await firstRunShortcut({ paths: { binDir: f.binDir, target: f.target }, env }),
    'Added the short name `ch` for `coldharvest`. `coldharvest alias remove` takes it away.'
  );
});
