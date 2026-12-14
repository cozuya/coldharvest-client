// c#160: a release build keeps its own home run index inside the shared private `~/.coldharvest.locks`, and before a
// Codex solve also moves a development build's older plain `~/.coldharvest` there, so no solve can read either.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  protectRunIndexHome,
  runIndexLayoutFor,
  runIndexLockDirFor,
  runIndexNameFor,
  runIndexReadPath,
} from '../src/persistence/run-index-file.ts';
import { LOCAL_DEVELOPMENT, releaseProfile } from '../src/profile.ts';

const release = releaseProfile('https://coldharvest.example');

test('a release build moves its own and a legacy development plain index behind links into the shared denied folder', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const own = path.join(home, runIndexNameFor(release));
  const legacy = path.join(home, '.coldharvest');
  await fs.writeFile(own, '{"release":true}\n', { mode: 0o600 });
  await fs.writeFile(legacy, '{"development":true}\n', { mode: 0o600 });
  await protectRunIndexHome(home, release);
  const releaseData = path.join(runIndexLockDirFor(release), 'index.jsonl');
  const developmentData = path.join(runIndexLockDirFor(LOCAL_DEVELOPMENT), 'index.jsonl');
  assert.deepEqual([await fs.readlink(own), await fs.readlink(legacy)], [releaseData, developmentData]);
  // Each keeps its own rows; none is carried into the other.
  assert.equal(await fs.readFile(path.join(home, releaseData), 'utf8'), '{"release":true}\n');
  assert.equal(await fs.readFile(path.join(home, developmentData), 'utf8'), '{"development":true}\n');
  for (const directory of ['.coldharvest.locks', runIndexLockDirFor(release)])
    assert.equal((await fs.stat(path.join(home, directory))).mode & 0o777, 0o700, directory);
  // Again: nothing to move.
  await protectRunIndexHome(home, release);
  assert.equal(await fs.readlink(own), releaseData);
});

test('a linked shared index folder is refused before anything is made through it', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const elsewhere = path.join(home, 'elsewhere');
  await fs.mkdir(elsewhere, { mode: 0o700 });
  await fs.symlink(elsewhere, path.join(home, '.coldharvest.locks'));
  await assert.rejects(protectRunIndexHome(home, release));
  assert.deepEqual(await fs.readdir(elsewhere), []);
});

test('a run index home that does not exist yet is made (a fresh gate directory), private folders and all', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'gate', 'index');
  for (const profile of [LOCAL_DEVELOPMENT, release]) {
    await protectRunIndexHome(home, profile);
    assert.equal((await fs.stat(path.join(home, runIndexLockDirFor(profile)))).mode & 0o777, 0o700);
  }
});

test('detached index data is not read through a linked origin folder', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const other = releaseProfile('https://other.example');
  await protectRunIndexHome(home, other);
  await fs.writeFile(path.join(home, runIndexLockDirFor(other), 'index.jsonl'), '{"other":true}\n', { mode: 0o600 });
  // This origin's folder is a link to another origin's; its home link is missing.
  await fs.symlink(path.basename(runIndexLockDirFor(other)), path.join(home, runIndexLockDirFor(release)));
  const file = path.join(home, runIndexNameFor(release));
  await assert.rejects(runIndexReadPath(file, true, runIndexLayoutFor(release)));
  // With no folder at all, detached data is simply absent.
  await fs.unlink(path.join(home, runIndexLockDirFor(release)));
  assert.equal(
    await runIndexReadPath(file, true, runIndexLayoutFor(release)),
    path.join(home, runIndexLockDirFor(release), 'index.jsonl')
  );
});

test("#156: any other release origin's plain index is moved behind its link too, by every build", async (t) => {
  const other = releaseProfile('https://third.example');
  for (const profile of [LOCAL_DEVELOPMENT, release]) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const plain = path.join(home, runIndexNameFor(other));
    await fs.writeFile(plain, '{"third":true}\n', { mode: 0o600 });
    // Not an index name: left alone.
    await fs.writeFile(path.join(home, '.coldharvest-release-notes'), 'mine\n');
    await protectRunIndexHome(home, profile);
    const data = path.join(runIndexLockDirFor(other), 'index.jsonl');
    assert.equal(await fs.readlink(plain), data);
    assert.equal(await fs.readFile(path.join(home, data), 'utf8'), '{"third":true}\n');
    assert.equal(await fs.readFile(path.join(home, '.coldharvest-release-notes'), 'utf8'), 'mine\n');
  }
});

test("#156: another origin's plain index never replaces data already in its folder; both are kept", async (t) => {
  const other = releaseProfile('https://fourth.example');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-run-index-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  // A write of that origin's that published its data but not yet its link.
  await protectRunIndexHome(home, other);
  const folder = path.join(home, runIndexLockDirFor(other));
  const plain = path.join(home, runIndexNameFor(other));
  await fs.rm(plain, { force: true });
  await fs.writeFile(path.join(folder, 'index.jsonl'), '{"newer":true}\n', { mode: 0o600 });
  await fs.writeFile(plain, '{"older":true}\n', { mode: 0o600 });
  await protectRunIndexHome(home, release);
  assert.equal(await fs.readlink(plain), path.join(runIndexLockDirFor(other), 'index.jsonl'));
  assert.equal(await fs.readFile(path.join(folder, 'index.jsonl'), 'utf8'), '{"newer":true}\n');
  const kept = (await fs.readdir(folder)).filter((name) => name.startsWith('index.plain-'));
  assert.equal(kept.length, 1);
  assert.equal(await fs.readFile(path.join(folder, kept[0]!), 'utf8'), '{"older":true}\n');
});
