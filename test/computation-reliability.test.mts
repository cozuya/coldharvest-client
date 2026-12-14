import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { researchReliabilityFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { canonicalTransportJson, fileAccountingSchema, computationLogSchema } from '@coldharvest/contracts/go-v1';
import { ComputationRecorder, observeScratch, retainScratch } from '../src/providers/computation.ts';
import {
  readComputationEvidence,
  publicComputation,
  MissingComputationRecordError,
  uploadComputationLog,
} from '../src/workflow/computation-evidence.ts';
import { profileObservation } from '../src/ui/profile-observation.ts';
import type { ExecutionOutcome } from '../src/providers/types.ts';

const scratch: string[] = [];
const temporary = async () => {
  const p = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-reliability-'));
  scratch.push(p);
  return p;
};
afterEach(async () => {
  for (const p of scratch.splice(0)) await fs.rm(p, { recursive: true, force: true });
});
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const persist = async (directory: string, value: unknown) => {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const text = canonicalTransportJson(value);
  await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
  return { recordSha256: hash(text) };
};

for (const count of [256, 257])
  test(`updated recorder budgets ${count} empty/tiny files across chosen research/runtime roots`, async () => {
    const f = await researchReliabilityFixtures(),
      root = await temporary();
    const work = path.join(root, 'work'),
      runtime = path.join(root, 'runtime'),
      directory = path.join(root, 'execution');
    await fs.mkdir(work);
    await fs.mkdir(runtime);
    for (let i = 0; i < count; i++) await fs.writeFile(path.join(i < 75 ? runtime : work, `f-${i}`), i % 2 ? '' : 'x');
    const roots = [
      { directory: work, prefix: 'work', kind: 'research' as const },
      { directory: runtime, prefix: 'runtime', kind: 'runtime' as const },
    ];
    const recorder = new ComputationRecorder(f.profile);
    recorder.observe(await observeScratch(roots, f.profile.computation!.limits));
    assert.equal(recorder.budget, count === 257 ? 'files' : null);
    const retained = await retainScratch(
      roots,
      path.join(directory, 'computation/files'),
      recorder.limits,
      undefined,
      true
    );
    recorder.finish(
      retained.scratchBytes,
      retained.producedFiles,
      { scratchBytes: retained.observedScratchBytes, producedFiles: retained.observedProducedFiles },
      retained.capture
    );
    const record = recorder.toRecord(retained.files, retained.omittedFiles, retained.incomplete);
    assert.equal(record.format, 'coldharvest-computation-record-v2');
    assert.equal(record.files.length, 256);
    assert.equal(record.files.filter((x) => x.root === 'runtime').length, count === 257 ? 74 : 75);
    assert.equal(record.omittedFiles.fileLimit, count - 256);
    assert.equal(record.fileAccounting!.capture.enumeratedFiles, count);
    assert.deepEqual(recorder.counters().fileAccounting, record.fileAccounting);
    fileAccountingSchema.parse(record.fileAccounting);
    const evidence = (await readComputationEvidence(directory, await persist(directory, record)))!;
    assert.equal(evidence.missing, false);
    const shown = publicComputation(evidence)!;
    assert.equal(shown.files.length, 256);
    assert(shown.files.every((x) => x.provenance!.execution === 'unverified'));
    assert(
      shown.files.every((x) => x.provenance!.original.sha256 === createHash('sha256').update(x.bytes).digest('hex'))
    );
    const uploaded = new Map<string, { id: string; sha256: string; byteLength: number; bytes: Buffer }>();
    const transfer = {
      store: { put: async (bytes: Buffer) => ({ sha256: hash(bytes), byteLength: bytes.length, bytes }) },
      upload: async (_task: string, label: string, retained: any) => {
        if (!uploaded.has(label)) uploaded.set(label, { id: randomUUID(), ...retained });
        const { bytes: _bytes, ...ref } = uploaded.get(label)!;
        return ref;
      },
    };
    const prepared = {
      request: { executionId: randomUUID(), task: { id: randomUUID(), model: { provider: 'anthropic' } } },
    };
    const authority = { kind: 'issued_dispatch', executionId: randomUUID(), dispatchId: randomUUID() } as const;
    const upload = () =>
      uploadComputationLog(transfer as any, prepared as any, evidence, authority, new AbortController().signal);
    const first = await upload();
    assert.deepEqual(await upload(), first, 'replay keeps the same log reference');
    const logBytes = uploaded.get(`computation:${prepared.request.executionId}:log`)!.bytes;
    const log = computationLogSchema.parse(JSON.parse(logBytes.toString()));
    assert.equal(log.format, 'computation-log-v2');
    assert.deepEqual(log.fileAccounting, record.fileAccounting);
    assert.equal(log.files.length, 256);
    assert.equal(log.omittedFiles.fileLimit, count - 256);
    assert.equal(uploaded.size, 257);
    assert.equal(first!.log.sha256, hash(canonicalTransportJson(log)));
  });

test('a live257/final104 cleanup preserves the overrun, final inventory, original bytes and truthful limit display', async () => {
  const f = await researchReliabilityFixtures(),
    root = await temporary(),
    work = path.join(root, 'work');
  await fs.mkdir(work);
  const recorder = new ComputationRecorder(f.profile);
  recorder.observe({ bytes: 257, files: 257, complete: false, bounded: false });
  for (let i = 0; i < 104; i++) await fs.writeFile(path.join(work, `f-${i}`), 'SYNTHETIC\r\n');
  const retained = await retainScratch(
    work,
    path.join(root, 'execution/computation/files'),
    recorder.limits,
    undefined,
    true
  );
  recorder.finish(
    retained.scratchBytes,
    retained.producedFiles,
    { scratchBytes: retained.observedScratchBytes, producedFiles: retained.observedProducedFiles },
    retained.capture
  );
  assert.equal(recorder.counters().producedFiles, 257);
  assert.equal(recorder.counters().fileAccounting!.capture.totalFiles, 104);
  const outcome = {
    profile: {
      ...f.observation.profile,
      computation: { ...f.observation.profile!.computation!, ...recorder.counters() },
    },
  } as ExecutionOutcome;
  const message = profileObservation(outcome, f.profile)!;
  assert.match(message, /pinned bound 256; observed 257/);
  assert.match(message, /final capture 104 enumerated \(complete\)/);
});

test('capture attributes research omissions to exact root-relative paths while charging runtime omissions', async () => {
  const root = await temporary();
  const research = path.join(root, 'work');
  const runtime = path.join(root, 'runtime');
  const main = path.join(research, 'Main.lean');
  await fs.mkdir(path.join(research, '.git'), { recursive: true });
  await fs.mkdir(runtime);
  await fs.writeFile(main, 'module\n');
  await fs.writeFile(path.join(research, '.git', 'HEAD'), 'ref: refs/heads/synthetic\n');
  await fs.writeFile(path.join(research, 'Large.lean'), 'x'.repeat(17));
  await fs.symlink(main, path.join(runtime, 'Ignored.lean'));
  const omissions: [string, string][] = [];
  const retained = await retainScratch(
    [
      { directory: research, kind: 'research', prefix: 'scratch' },
      { directory: runtime, kind: 'runtime', prefix: 'runtime' },
    ],
    path.join(root, 'execution/computation/files'),
    { maxFiles: 3, maxFileBytes: 16 },
    undefined,
    true,
    (reason, relativePath) => omissions.push([reason, relativePath])
  );
  assert.deepEqual(omissions.sort(), [
    ['sizeLimit', 'Large.lean'],
    ['unsafePath', '.git/HEAD'],
  ]);
  assert.deepEqual(retained.omittedFiles, { unsafePath: 2, fileLimit: 0, sizeLimit: 1 });
  assert.equal(retained.capture.totalFiles, 4);
  assert.deepEqual(
    retained.files.map(({ path: name }) => name),
    ['scratch/Main.lean']
  );
});

test('new incomplete traversal retains explicit gaps without inventing omitted files; legacy malformed oversized records fail early', async () => {
  const f = await researchReliabilityFixtures(),
    root = await temporary(),
    work = path.join(root, 'work');
  await fs.mkdir(work);
  const controller = new AbortController();
  controller.abort();
  const retained = await retainScratch(
    work,
    path.join(root, 'execution/computation/files'),
    f.profile.computation!.limits,
    controller.signal,
    true
  );
  assert.deepEqual(retained.omittedFiles, { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  assert.equal(retained.capture.gaps, 1);
  assert.equal(retained.capture.totalFiles, null);
  const recorder = new ComputationRecorder(f.profile);
  recorder.finish(null, null, { scratchBytes: 0, producedFiles: 0 }, retained.capture);
  const record = recorder.toRecord([], retained.omittedFiles, true),
    directory = path.join(root, 'execution');
  assert.equal((await readComputationEvidence(directory, await persist(directory, record)))!.missing, false);
  const bad = {
    ...record,
    fileAccounting: { ...record.fileAccounting!, capture: { ...record.fileAccounting!.capture, enumeratedFiles: 1 } },
  };
  await assert.rejects(
    readComputationEvidence(directory, await persist(directory, bad)),
    MissingComputationRecordError
  );
  const { fileAccounting: _accounting, ...legacyRecord } = record;
  const legacy = {
    ...legacyRecord,
    format: 'coldharvest-computation-record-v1',
    files: Array.from({ length: 129 }, (_, i) => ({ path: `f-${i}`, sha256: 'a'.repeat(64), byteLength: 0 })),
  };
  await assert.rejects(
    readComputationEvidence(directory, await persist(directory, legacy)),
    MissingComputationRecordError
  );
});

test('wall-clock rollback keeps the live time and an ordered client capture', async (t) => {
  const f = await researchReliabilityFixtures();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-02T10:00:00Z') });
  const recorder = new ComputationRecorder(f.profile);
  recorder.observe({ bytes: 0, files: 1, complete: true, bounded: false });
  t.mock.timers.setTime(Date.parse('2026-11-02T09:59:00Z'));
  recorder.finish(null, null);
  const accounting = fileAccountingSchema.parse(recorder.counters().fileAccounting);
  assert.equal(accounting.livePeak!.observedAt, '2026-11-02T10:00:00.000Z');
  assert.equal(accounting.capture.capturedAt, accounting.livePeak!.observedAt);
  assert.equal(accounting.capture.complete, false);
  assert.equal(accounting.capture.totalFiles, null);
  const record = recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }, true);
  const directory = await temporary();
  const evidence = (await readComputationEvidence(directory, await persist(directory, record)))!;
  assert.equal(evidence.missing, false, 'partial log remains uploadable');
  assert.equal(evidence.record.captureIncomplete, true, 'survivor recovery still required');
});

test('go-v2: a command over its wall time is a hard stop even past the bounded command log', async () => {
  const { commandAllowanceNativeComputationLimits } = await import('@coldharvest/contracts/go-v2');
  const limits = { ...commandAllowanceNativeComputationLimits, maxCommands: 1, commandWallMs: 1000 };
  const recorder = new ComputationRecorder({
    format: 'execution-profile-v7',
    computation: { kind: 'sandboxed_execution', mode: 'native_sandbox', network: 'denied', limits },
  } as unknown as ConstructorParameters<typeof ComputationRecorder>[0]);
  // Fill the retained log (512 records), then run one more command that overruns its wall time.
  for (let i = 0; i < 513; i++) recorder.start(`call-${i}`, 'synthetic', null);
  assert.equal(recorder.budget, 'commands');
  assert.equal(recorder.hardBudget, null);
  recorder.record('call-512', '', { finished: true, exitCode: 0, durationMs: 1001 });
  assert.equal(recorder.hardBudget, 'command_wall_time');
});

test('go-v2: a live inventory keeps measuring bytes past the observed file count', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-observe-files-'));
  try {
    for (let i = 0; i < 6; i++) await fs.writeFile(path.join(root, `file-${i}`), 'synthetic');
    const limits = { scratchBytes: 1000, maxFiles: 2 };
    const stopped = await observeScratch(root, limits);
    assert.deepEqual([stopped.complete, stopped.files], [false, 3]);
    const observed = await observeScratch(root, limits, undefined, true);
    assert.deepEqual([observed.complete, observed.files, observed.bytes], [true, 6, 54]);
    // The scratch size is still hard.
    assert.equal((await observeScratch(root, { scratchBytes: 20, maxFiles: 2 }, undefined, true)).complete, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
