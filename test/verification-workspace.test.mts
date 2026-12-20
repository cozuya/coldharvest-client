import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import { verificationSha256 } from '../src/launch/verification-snapshot.ts';
import {
  checkedEvidenceUnusable,
  checkedEvidenceWorkspace,
  verificationWorkspace,
  VerificationWorkspaceError,
  verificationWorkspaceMessage,
} from '../src/launch/verification-workspace.ts';

test('verification locates the owned results path and creates lean only when requested', async (t) => {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-workspace-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const resultsPath = path.join(home, 'results');
  const attemptId = fixtureId(20);
  const entry = { attemptId, resultsPath };
  await assert.rejects(verificationWorkspace({ ...entry, resultsPath: null }), { reason: 'missing' });
  await assert.rejects(verificationWorkspace(entry), { reason: 'missing', message: 'The results folder is missing.' });
  await fs.mkdir(path.join(resultsPath, '.ch'), { recursive: true });
  const manifest = path.join(resultsPath, '.ch', 'results.json');
  await assert.rejects(verificationWorkspace(entry), { reason: 'foreign' });
  await fs.writeFile(
    manifest,
    JSON.stringify({
      format: 'coldharvest-results-folder-v1',
      workflowId: attemptId,
      runId: fixtureId(21),
      files: [],
    })
  );
  const planned = await verificationWorkspace(entry);
  assert.equal(planned.resultsPath, await fs.realpath(resultsPath));
  assert.equal(planned.leanPath, path.join(planned.resultsPath, 'lean'));
  await assert.rejects(fs.lstat(planned.leanPath), { code: 'ENOENT' });
  await assert.rejects(verificationWorkspace({ ...entry, attemptId: fixtureId(22) }, true), { reason: 'foreign' });
  assert.deepEqual(await verificationWorkspace(entry, true), planned);
  assert.equal((await fs.stat(planned.leanPath)).mode & 0o077, 0);
  await fs.writeFile(path.join(planned.leanPath, 'Main.lean'), 'theorem example : True := by trivial\n');
  assert.deepEqual(await verificationWorkspace(entry, true), planned);
  assert.equal(
    await fs.readFile(path.join(planned.leanPath, 'Main.lean'), 'utf8'),
    'theorem example : True := by trivial\n'
  );
});

test('verification refuses links for the results directory, ownership record and Lean workspace', async (t) => {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-foreign-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const resultsPath = path.join(home, 'results');
  const outside = path.join(home, 'unrelated');
  const attemptId = fixtureId(20);
  const entry = { attemptId, resultsPath };
  await fs.mkdir(path.join(resultsPath, '.ch'), { recursive: true });
  await fs.mkdir(outside);
  const alias = path.join(home, 'alias');
  await fs.symlink(resultsPath, alias);
  await assert.rejects(verificationWorkspace({ ...entry, resultsPath: alias }, true), { reason: 'unsafe' });
  const body = JSON.stringify({
    format: 'coldharvest-results-folder-v1',
    workflowId: attemptId,
    runId: fixtureId(21),
    files: [],
  });
  const planted = path.join(outside, 'record.json');
  await fs.writeFile(planted, body);
  const actual = path.join(resultsPath, '.ch', 'results.json');
  await fs.symlink(planted, actual);
  await assert.rejects(verificationWorkspace(entry, true), { reason: 'foreign' });
  await fs.unlink(actual);
  await fs.writeFile(actual, body);
  await fs.symlink(outside, path.join(resultsPath, 'lean'));
  await assert.rejects(verificationWorkspace(entry, true), { reason: 'unsafe' });
  assert.deepEqual(await fs.readdir(outside), ['record.json']);
});

test('a workspace refusal never defaults to another attempt or writes through a foreign record', () => {
  const restore = `npx coldharvest sync --path /results --attempt ${fixtureId(20)}`;
  assert.equal(
    verificationWorkspaceMessage('missing', restore),
    `The results folder is missing. Run ${restore} first.`
  );
  for (const reason of ['foreign', 'unsafe'] as const)
    assert.doesNotMatch(verificationWorkspaceMessage(reason, restore), /sync/);
  assert.equal(new VerificationWorkspaceError('missing').message, 'The results folder is missing.');
});

test('a check’s evidence is found in the results folder, or in the private workspace of a check run without one', async (t) => {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'ch-evidence-workspace-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const attemptId = fixtureId(30);
  const checkId = fixtureId(31);
  const root = path.join(home, 'verification');
  const resultsPath = path.join(home, 'results');
  const entry = { attemptId, resultsPath };
  const evidence = async (lean: string) => {
    const directory = path.join(lean, 'evidence', checkId, 'evidence');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, 'verification.json'), '{}');
  };
  // Neither holds it (no verification state yet, no folder).
  assert.equal(await checkedEvidenceWorkspace(entry, checkId, root), null);
  // A check run without a results folder: its private workspace holds the evidence.
  const own = path.join(root, 'own', attemptId);
  await fs.mkdir(own, { recursive: true, mode: 0o700 });
  await evidence(path.join(own, 'lean'));
  const real = await fs.realpath(own);
  assert.deepEqual(await checkedEvidenceWorkspace(entry, checkId, root), {
    resultsPath: real,
    leanPath: path.join(real, 'lean'),
    ownFolder: false,
  });
  assert.deepEqual((await checkedEvidenceWorkspace({ attemptId, resultsPath: null }, checkId, root))?.ownFolder, false);
  // A results folder that came back without the evidence does not hide the private copy.
  await fs.mkdir(path.join(resultsPath, '.ch'), { recursive: true });
  await fs.writeFile(
    path.join(resultsPath, '.ch', 'results.json'),
    JSON.stringify({ format: 'coldharvest-results-folder-v1', workflowId: attemptId, runId: fixtureId(32), files: [] })
  );
  assert.equal((await checkedEvidenceWorkspace(entry, checkId, root))?.ownFolder, false);
  // The attempt's own results folder holding it comes first.
  await evidence(path.join(resultsPath, 'lean'));
  assert.deepEqual(await checkedEvidenceWorkspace(entry, checkId, root), {
    resultsPath: await fs.realpath(resultsPath),
    leanPath: path.join(await fs.realpath(resultsPath), 'lean'),
    ownFolder: true,
  });
  // Another check's evidence is not this one's.
  assert.equal(await checkedEvidenceWorkspace(entry, fixtureId(33), root), null);
});

test('a recheck is judged where publication finds the evidence: the results folder, else the private workspace', async (t) => {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'ch-evidence-recheck-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const attemptId = fixtureId(40);
  const checkId = fixtureId(41);
  const root = path.join(home, 'verification');
  const resultsPath = path.join(home, 'results');
  const entry = { attemptId, resultsPath };
  const bytes = Buffer.from('{"checked":true}');
  const manifest = { byteLength: bytes.byteLength, sha256: verificationSha256(bytes) };
  const unusable = () => checkedEvidenceUnusable(entry, checkId, manifest, [], root);
  // No folder and no private copy: nothing to recheck here, as before.
  assert.equal(await unusable(), false);
  // A check run without a results folder: its intact private evidence needs no recheck...
  const own = path.join(root, 'own', attemptId, 'lean', 'evidence', checkId, 'evidence');
  await fs.mkdir(own, { recursive: true, mode: 0o700 });
  await fs.chmod(path.join(root, 'own'), 0o700);
  await fs.chmod(path.join(root, 'own', attemptId), 0o700);
  await fs.writeFile(path.join(own, 'verification.json'), bytes, { mode: 0o600 });
  assert.equal(await unusable(), false);
  // ...even once the results folder is back without it (no paid recheck while publish can use the private copy).
  await fs.mkdir(path.join(resultsPath, '.ch'), { recursive: true });
  await fs.writeFile(
    path.join(resultsPath, '.ch', 'results.json'),
    JSON.stringify({ format: 'coldharvest-results-folder-v1', workflowId: attemptId, runId: fixtureId(42), files: [] })
  );
  assert.equal(await unusable(), false);
  // A damaged private copy is offered the recheck publication names.
  await fs.writeFile(path.join(own, 'verification.json'), '{"checked":false}', { mode: 0o600 });
  assert.equal(await unusable(), true);
  // A linked private workspace is not read.
  await fs.writeFile(path.join(own, 'verification.json'), bytes, { mode: 0o600 });
  const moved = path.join(home, 'elsewhere');
  await fs.rename(path.join(root, 'own'), moved);
  await fs.symlink(moved, path.join(root, 'own'));
  assert.equal(await checkedEvidenceWorkspace(entry, checkId, root), null);
});
