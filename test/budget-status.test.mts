// Issue 28 B05: the advisory, application-owned budget status surface and its recorded observations.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { researchCompactFixtures, researchReliabilityFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import {
  budgetObservationSchema,
  canonicalTransportJson,
  executionControlBytes,
  executionControlSchema,
} from '@coldharvest/contracts/go-v1';
import { BudgetStatus, budgetAdvice, budgetStatusRoot } from '../src/providers/budget-status.ts';
import { executionControl } from '../src/providers/native-control.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.chmod(root, 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});
const temporaryRoot = async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-status-'));
  roots.push(parent);
  return path.join(parent, 'coldharvest-status');
};
const solveProfile = async () => {
  const f = await researchCompactFixtures();
  return f.profiles.find((p) => p.role === 'solve' && p.model.provider === 'openai')!;
};

test('advice checkpoints early and stops near either hard limit; it never depends on the model', () => {
  const minute = 60_000,
    deadline = 24_000_000;
  assert.equal(budgetAdvice(deadline, deadline, 256, 256), 'continue');
  assert.equal(budgetAdvice(41 * minute, deadline, 256, 200), 'continue');
  assert.equal(budgetAdvice(40 * minute, deadline, 256, 200), 'checkpoint'); // 10% of 400 minutes
  assert.equal(budgetAdvice(10 * minute, deadline, 256, 200), 'stop');
  assert.equal(budgetAdvice(deadline, deadline, 256, 25), 'checkpoint');
  assert.equal(budgetAdvice(deadline, deadline, 256, 8), 'stop');
  // An incomplete inventory promises no headroom, so file advice cannot claim one.
  assert.equal(budgetAdvice(deadline, deadline, 256, null), 'continue');
  assert.equal(budgetAdvice(31 * minute, 5_400_000, null, null), 'continue');
  assert.equal(budgetAdvice(30 * minute, 5_400_000, null, null), 'checkpoint');
});

test('only go-v1.6 computed solves get a status surface', async () => {
  const compact = await researchCompactFixtures();
  const reliability = await researchReliabilityFixtures();
  assert.equal(BudgetStatus.applies(await solveProfile()), true);
  assert.equal(BudgetStatus.applies(compact.profiles.find((p) => p.role === 'critique')), false);
  assert.equal(BudgetStatus.applies({ ...(await solveProfile()), computation: null } as any), false);
  assert.equal(BudgetStatus.applies(reliability.profile), false, 'v3 plans keep their pinned behavior');
  assert.equal(BudgetStatus.applies(undefined), false);
  assert.match(budgetStatusRoot(), new RegExp(`/coldharvest-${process.getuid?.()}-status$`));
});

test('the status file is written atomically, recorded only when delivered, bounded and removed', async () => {
  const root = await temporaryRoot();
  const profile = await solveProfile();
  const status = await BudgetStatus.create(profile, root);
  assert.equal((await fs.lstat(root)).mode & 0o777, 0o300, 'lanes cannot enumerate other lanes');
  assert.match(path.basename(path.dirname(status.file)), /^[0-9a-f]{32}$/);
  if (process.getuid?.() !== 0) await assert.rejects(fs.readdir(root), { code: 'EACCES' });
  // Not submitted yet: written for the solver, never recorded as an observation.
  assert(await status.write(0, null, false));
  let shown = JSON.parse(await fs.readFile(status.file, 'utf8'));
  assert.equal(shown.format, 'coldharvest-budget-status-v1');
  assert.deepEqual([shown.observedFiles, shown.inventoryComplete, shown.availableFiles], [null, false, null]);
  assert.equal(shown.deadlineMs, 24_000_000);
  assert.equal(shown.fileLimit, 256);
  assert.equal(shown.delivery, undefined, 'the model-visible file carries no receipt fields');
  assert.deepEqual(status.samples(), []);
  // 17 delivered observations: the selection keeps the first, each advice change and the latest.
  const elapsed = [0, 1000, 2000, 23_000_000, 23_100_000, 23_500_000];
  for (let i = 0; i < 17; i++) {
    const files = i < 8 ? 10 + i : 250;
    const at = elapsed[Math.min(i, elapsed.length - 1)]!;
    const observation = (await status.write(at, { files, complete: i !== 3 }, true))!;
    budgetObservationSchema.parse(observation);
    assert.equal(observation.delivery, 'status_file');
  }
  shown = JSON.parse(await fs.readFile(status.file, 'utf8'));
  assert.equal(shown.advice, 'stop');
  assert.equal(shown.availableFiles, 6);
  const samples = status.samples();
  assert(samples.length >= 2 && samples.length <= 16);
  assert.equal(samples[0]!.advice, 'continue');
  assert.equal(samples.at(-1)!.advice, 'stop');
  assert.equal(samples.at(-1)!.observedFiles, 250);
  assert(samples.every((s) => s.inventoryComplete || s.availableFiles === null));
  const control = executionControl(
    { executionId: '00000000-0000-4000-8000-000000000001' },
    { terminal: null, localProcess: 'stopped', localStop: 'none' },
    { termination: null } as any,
    samples
  );
  executionControlSchema.parse(control);
  assert(Buffer.byteLength(canonicalTransportJson(control)) <= executionControlBytes);
  await status.close();
  await assert.rejects(fs.access(path.dirname(status.file)));
  assert.equal(await status.write(1, { files: 1, complete: true }, true), null, 'a closed surface records nothing');
});

test('sixteen worst-case recorded observations fit the execution-control byte bound', async () => {
  const profile = await solveProfile();
  const root = await temporaryRoot();
  const status = await BudgetStatus.create(profile, root);
  // Alternate advice so every write is an advice change, the most the selection can retain.
  for (let i = 0; i < 40; i++)
    await status.write(i % 2 ? 23_999_999 : 0, { files: i % 2 ? 256 : 0, complete: true }, true);
  const samples = status.samples();
  assert.equal(samples.length, 16);
  const control = executionControl(
    { executionId: '00000000-0000-4000-8000-000000000002' },
    { terminal: null, localProcess: 'unknown', localStop: 'deadline' },
    { termination: null } as any,
    samples
  );
  executionControlSchema.parse(control);
  assert(Buffer.byteLength(canonicalTransportJson(control)) <= executionControlBytes);
  await status.close();
});

test('a failed status write is not recorded and the next write recovers', async () => {
  const root = await temporaryRoot();
  const status = await BudgetStatus.create(await solveProfile(), root);
  assert(await status.write(1000, { files: 3, complete: true }, true));
  const directory = path.dirname(status.file);
  await fs.rm(directory, { recursive: true });
  assert.equal(await status.write(2000, { files: 4, complete: true }, true), null);
  assert.equal(await status.write(3000, { files: 5, complete: true }, true), null);
  await fs.mkdir(directory, { mode: 0o700 });
  const recovered = (await status.write(4000, { files: 6, complete: true }, true))!;
  assert.equal(recovered.observedFiles, 6);
  assert.equal(JSON.parse(await fs.readFile(status.file, 'utf8')).observedFiles, 6);
  assert.deepEqual(
    status.samples().map((s) => s.observedFiles),
    [3, 6],
    'failed writes are never recorded'
  );
  await status.close();
});

test('a shorter operator cap drives advice and visible time; recorded samples keep the pinned deadline', async () => {
  const root = await temporaryRoot();
  const status = await BudgetStatus.create(await solveProfile(), root, 60_000);
  const recorded = (await status.write(1000, { files: 2, complete: true }, true))!;
  budgetObservationSchema.parse(recorded);
  assert.deepEqual([recorded.deadlineMs, recorded.remainingMs], [24_000_000, 23_999_000]);
  assert.equal(recorded.advice, 'stop', 'the hard stop actually scheduled is under ten minutes away');
  const shown = JSON.parse(await fs.readFile(status.file, 'utf8'));
  assert.deepEqual([shown.deadlineMs, shown.remainingMs, shown.advice], [60_000, 59_000, 'stop']);
  await status.close();
});
