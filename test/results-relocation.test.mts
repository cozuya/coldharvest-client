import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import filesystem, * as fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { relocationDestination, sameResultsFolder } from '../src/launch/results.ts';

test('#106: relocation adopts only a missing, empty, interrupted-first-write or own folder', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ch-relocation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const own = randomUUID();
  const at = (name: string) => path.join(root, name);
  assert.equal(await relocationDestination(at('missing'), own), 'ready');

  await fs.mkdir(at('empty'));
  await fs.writeFile(path.join(at('empty'), '.DS_Store'), 'Finder metadata');
  assert.equal(await relocationDestination(at('empty'), own), 'ready');

  // A first write stopped before its record: only staged record files under `.ch/`.
  await fs.mkdir(path.join(at('stopped'), '.ch'), { recursive: true });
  await fs.writeFile(path.join(at('stopped'), '.ch', `.results.${randomUUID()}.tmp`), '{');
  assert.equal(await relocationDestination(at('stopped'), own), 'ready');
  await fs.writeFile(path.join(at('stopped'), '.ch', 'other'), '');
  assert.equal(await relocationDestination(at('stopped'), own), 'occupied');

  const record = (workflowId: string) =>
    JSON.stringify({ format: 'coldharvest-results-folder-v1', workflowId, runId: randomUUID(), files: [] });
  await fs.mkdir(path.join(at('owned'), '.ch'), { recursive: true });
  await fs.writeFile(path.join(at('owned'), '.ch', 'results.json'), record(own));
  assert.equal(await relocationDestination(at('owned'), own), 'ready');
  assert.equal(await relocationDestination(at('owned'), randomUUID()), 'occupied');

  // Unlike a rebuild, a Lean tree is content: an unrelated one is never adopted.
  await fs.mkdir(path.join(at('lean-only'), 'lean'), { recursive: true });
  assert.equal(await relocationDestination(at('lean-only'), own), 'occupied');

  await fs.writeFile(at('file'), '');
  assert.equal(await relocationDestination(at('file'), own), 'unusable');
  await fs.symlink(at('empty'), at('link'));
  assert.equal(await relocationDestination(at('link'), own), 'unusable');
});

test('missing results folder spellings agree with the volume and never follow leaf symlinks', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ch-names-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const at = (leaf: string) => path.join(root, leaf);
  await fs.symlink(root, at('alias'), 'dir');
  await fs.mkdir(at('other'));
  for (const [first, second] of [
    ['Results', 'results'],
    ['Café', 'Cafe\u0301'],
    ['Straße', 'STRASSE'],
  ] as const) {
    const given = at(first);
    const recorded = at('alias/' + second);
    await fs.mkdir(given);
    const same = await fs.lstat(recorded).then(
      () => true,
      (error) => {
        assert.equal(error.code, 'ENOENT');
        return false;
      }
    );
    assert.equal(await sameResultsFolder(given, recorded), same);
    await fs.rmdir(given);
    assert.equal(await sameResultsFolder(given, recorded), same);
    assert.equal(await sameResultsFolder(given, at('alias/' + first)), true);
    assert.equal(await sameResultsFolder(given, at('other/' + first)), false);
  }
  assert.deepEqual((await fs.readdir(root)).sort(), ['alias', 'other']);
  await fs.symlink(at('other'), at('linked'), 'dir');
  assert.equal(await sameResultsFolder(at('linked'), at('other')), false);
});

test('a missing results folder respects a case- and normalization-insensitive lookup and cleans up on error', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ch-fold-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const given = path.join(root, 'résultats');
  const recorded = path.join(root, 'RE\u0301SULTATS');
  const lstat = filesystem.lstat;
  let unreadable = false;
  // Emulate an insensitive lookup only inside the probe. The two actual destinations stay absent.
  const stub = t.mock.method(filesystem, 'lstat', async (...args: Parameters<typeof lstat>) => {
    const file = String(args[0]);
    const dir = path.dirname(file);
    if (path.dirname(dir) === root && path.basename(file) === path.basename(recorded)) {
      if (unreadable) throw Object.assign(new Error('Unreadable directory.'), { code: 'EACCES' });
      args[0] = path.join(dir, path.basename(given));
    }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await sameResultsFolder(given, recorded), true);
    unreadable = true;
    await assert.rejects(sameResultsFolder(given, recorded), { code: 'EACCES' });
    assert.deepEqual(await fs.readdir(root), []);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});
