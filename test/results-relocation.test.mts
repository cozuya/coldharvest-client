import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { relocationDestination } from '../src/launch/results.ts';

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
