// #46 Amendment 1 (B09F-1): the go-v1.8 native computation file budget on the client. Gate FB2 (live accounting at
// 2,048, directory-heavy traversal), the client half of FB5 (capture at 4,096 and the aggregate byte bound) and FB6
// (a live overrun stays an overrun whatever the final capture holds). Synthetic files only.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { constants } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  budgetObservationV2Schema,
  fileBudgetAdvice,
  fileBudgetReserves,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import { researchNextFixtures, researchSelectedFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import {
  ComputationRecorder,
  fileBudgetCleanupMs,
  fileBudgetTraversalEntries,
  legacyTraversalEntries,
  observeScratch,
  retainScratch,
  traversalEntries,
} from '../src/providers/computation.ts';
import { BudgetStatus } from '../src/providers/budget-status.ts';
import { EvidenceStore } from '../src/persistence/evidence.ts';
import { archiveUnknownComputation } from '../src/workflow/computation-recovery.ts';
import { uploadPrivateComputation } from '../src/workflow/computation-evidence.ts';
import { retireRuntime } from '../src/providers/claude-sandbox.ts';
import { fileBudgetLine, verifyFileBudgetGuidance } from '../src/workflow/file-budget-guidance.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const temporary = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-file-budget-'));
  roots.push(root);
  return root;
};

const selected = await researchSelectedFixtures();
const v5 = selected.operations.restartTarget.response.workflow.plan.roleProfiles!.find(
  (profile) => profile.role === 'solve' && 'computation' in profile && profile.computation
)! as Extract<ExecutionProfile, { format: 'execution-profile-v5' }>;
const v5Limits = v5.computation!.limits;
const legacyLimits: { scratchBytes: number; maxFiles: number; maxFileBytes: number; salvageFiles?: number } = {
  scratchBytes: v5Limits.scratchBytes,
  maxFiles: 256,
  maxFileBytes: v5Limits.maxFileBytes,
};

async function emptyFiles(directory: string, count: number, perDirectory = Number.POSITIVE_INFINITY) {
  await fs.mkdir(directory, { recursive: true });
  for (let index = 0; index < count; index++) {
    const parent =
      perDirectory === Number.POSITIVE_INFINITY
        ? directory
        : path.join(directory, `d${String(Math.floor(index / perDirectory)).padStart(5, '0')}`);
    if (perDirectory !== Number.POSITIVE_INFINITY && index % perDirectory === 0) await fs.mkdir(parent);
    await fs.writeFile(path.join(parent, `f${String(index).padStart(5, '0')}`), '');
  }
}

test('FB2: the v5 live limit is 2,048; 2,049 is an overrun; earlier profiles keep their bounds', async () => {
  assert.deepEqual(
    [v5Limits.maxFiles, v5Limits.salvageFiles, v5Limits.retainedBytes],
    [2048, 4096, 2 * 1024 * 1024 * 1024]
  );
  const scratch = path.join(await temporary(), 'scratch');
  await emptyFiles(scratch, 2048);
  const at = await observeScratch(scratch, v5Limits);
  assert.deepEqual([at.files, at.complete, at.bounded], [2048, true, false]);
  const recorder = new ComputationRecorder(v5);
  recorder.observe(at);
  assert.equal(recorder.budget, null, 'exactly the live limit is representable');
  await fs.writeFile(path.join(scratch, 'one-more'), '');
  const over = await observeScratch(scratch, v5Limits);
  assert.deepEqual([over.files, over.complete], [2049, false]);
  recorder.observe(over);
  assert.equal(recorder.budget, 'files', 'the 2,049th file stops the attempt');
  // The same tree is far above an earlier profile's limit: it is still stopped at its own 257th file.
  const legacy = await observeScratch(scratch, legacyLimits);
  assert.deepEqual([legacy.files, legacy.complete], [257, false]);
});

test('FB2: directory-heavy trees are walked to the v5 traversal bound; legacy keeps 4,096 visited entries', async () => {
  assert.deepEqual([traversalEntries(v5Limits), traversalEntries(legacyLimits)], [8192, 4096]);
  assert.deepEqual([fileBudgetTraversalEntries, legacyTraversalEntries], [8192, 4096]);
  // 2,000 files, each in its own directory: 4,000 visited entries, under the live limit.
  const scratch = path.join(await temporary(), 'scratch');
  await emptyFiles(scratch, 2000, 1);
  const v5Walk = await observeScratch(scratch, v5Limits);
  assert.deepEqual([v5Walk.files, v5Walk.complete, v5Walk.bounded], [2000, true, false]);
  // 2,100 one-file directories visit 4,200 entries: past the legacy bound, inside the v5 one.
  await emptyFiles(path.join(scratch, 'more'), 100, 1);
  const larger = await observeScratch(scratch, { ...v5Limits, maxFiles: 2048 });
  // The v5 walk reaches the 2,049th file (the live overrun), not a traversal bound.
  assert.deepEqual([larger.files, larger.complete, larger.bounded], [2049, false, false]);
  const legacy = await observeScratch(scratch, { ...legacyLimits, maxFiles: 4096 });
  assert.equal(legacy.bounded, true, 'the legacy walk is bounded by visited entries, directories included');
});

test('FB5: final capture retains up to 4,096 salvage files; more are explicit fileLimit omissions', async () => {
  const root = await temporary();
  const scratch = path.join(root, 'scratch');
  await emptyFiles(scratch, 4100, 512);
  const started = Date.now();
  const retained = await retainScratch(scratch, path.join(root, 'retained'), v5Limits, undefined, true);
  const elapsed = Date.now() - started;
  assert.equal(retained.incomplete, false, `capture complete in ${elapsed} ms`);
  assert.equal(retained.files.length, 4096);
  assert.deepEqual(retained.omittedFiles, { unsafePath: 0, fileLimit: 4, sizeLimit: 0 });
  assert.deepEqual([retained.capture.totalFiles, retained.capture.enumeratedFiles], [4100, 4100]);
  assert(elapsed < 120_000, `salvage capture took ${elapsed} ms`);
  assert.equal(fileBudgetCleanupMs, 600_000, 'a loaded host gets several times the idle capture time');
  // An earlier profile retains only its own limit from the same tree.
  const legacy = await retainScratch(
    scratch,
    path.join(root, 'legacy'),
    { ...legacyLimits, maxFiles: 256 },
    undefined,
    true
  );
  assert.equal(legacy.files.length, 256);
});

test('FB5: aggregate retained bytes are bounded; overflow is a sizeLimit omission, never a silent drop', async () => {
  const root = await temporary();
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch);
  for (let index = 0; index < 10; index++)
    await fs.writeFile(path.join(scratch, `record-${index}.jsonl`), Buffer.alloc(1000, 65));
  const limits = { ...v5Limits, retainedBytes: 3500 };
  const retained = await retainScratch(scratch, path.join(root, 'retained'), limits, undefined, true);
  assert.equal(retained.files.length, 3);
  assert.equal(
    retained.files.reduce((total, file) => total + file.byteLength, 0),
    3000
  );
  assert.deepEqual(retained.omittedFiles, { unsafePath: 0, fileLimit: 0, sizeLimit: 7 });
  assert.equal(retained.capture.enumeratedFiles, 10);
});

test('FB6: a live overrun followed by a smaller final inventory stays an overrun in a v3 record', async () => {
  const root = await temporary();
  const scratch = path.join(root, 'scratch');
  await emptyFiles(scratch, 2100);
  const recorder = new ComputationRecorder(v5);
  recorder.observe(await observeScratch(scratch, v5Limits));
  assert.equal(recorder.budget, 'files');
  // Cleanup removes most files before the final capture: it never erases the live overrun.
  for (let index = 100; index < 2100; index++) await fs.rm(path.join(scratch, `f${String(index).padStart(5, '0')}`));
  const retained = await retainScratch(scratch, path.join(root, 'retained'), v5Limits, undefined, true);
  recorder.finish(
    retained.scratchBytes,
    retained.producedFiles,
    { scratchBytes: retained.observedScratchBytes, producedFiles: retained.observedProducedFiles },
    retained.capture,
    retained.diagnostics
  );
  assert.equal(recorder.budget, 'files');
  assert(recorder.counters().producedFiles! >= 2049, 'the live peak is the lower bound');
  const record = recorder.toRecord(retained.files, retained.omittedFiles);
  assert.equal(record.format, 'coldharvest-computation-record-v3');
  assert.equal(record.fileAccounting!.livePeak!.files, 2049);
  assert.equal(record.fileAccounting!.capture.enumeratedFiles, 100);
  assert.equal(record.files.length, 100);
});

test('task-budget-v2: v5 samples state the reserves and advice is at least what they require', async () => {
  const root = await temporary();
  const status = await BudgetStatus.create(v5, root);
  try {
    const at = async (files: number, complete = true) => (await status.write(1000, { files, complete }, true))!;
    for (const [files, advice] of [
      [1535, 'continue'],
      [1536, 'checkpoint'],
      [1791, 'checkpoint'],
      [1792, 'stop'],
    ] as const) {
      const sample = await at(files);
      assert.equal(budgetObservationV2Schema.safeParse(sample).success, true);
      assert.equal(sample.format, 'task-budget-v2');
      assert.deepEqual((sample as any).reserves, fileBudgetReserves(2048));
      assert.equal(sample.advice, advice, String(files));
    }
    // An incomplete inventory promises no headroom; its lower bound still raises the advice.
    const partial = await at(1800, false);
    assert.deepEqual([partial.availableFiles, partial.advice], [null, fileBudgetAdvice(2048, 1800)]);
    const file = JSON.parse(await fs.readFile(status.file, 'utf8'));
    assert.equal(file.format, 'coldharvest-budget-status-v2');
    assert.deepEqual(file.reserves, { checkpointAt: 1536, finalizeAt: 1792 });
    // One execution reports one status format.
    assert(status.samples().every((sample) => sample.format === 'task-budget-v2'));
  } finally {
    await status.close();
  }
});

test('a failed deferred directory sync is a capture gap that keeps every retained file', async () => {
  const root = await temporary();
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(path.join(scratch, 'sub'), { recursive: true });
  for (let index = 0; index < 3; index++) await fs.writeFile(path.join(scratch, 'sub', `r${index}.txt`), `r${index}`);
  const destination = path.join(root, 'retained');
  const original = filesystem.open;
  filesystem.open = (async (file: any, flags: any, mode?: any) => {
    if (path.resolve(String(file)) === path.resolve(destination) && flags === constants.O_RDONLY) {
      const error = Object.assign(new Error('synthetic EIO'), { code: 'EIO' });
      throw error;
    }
    return original(file, flags, mode);
  }) as typeof filesystem.open;
  syncBuiltinESMExports();
  try {
    const retained = await retainScratch(scratch, destination, v5Limits, undefined, true);
    assert.equal(retained.files.length, 3, 'files already retained are kept');
    assert.equal(retained.incomplete, true);
    assert(retained.capture.gaps >= 1);
  } finally {
    filesystem.open = original;
    syncBuiltinESMExports();
  }
});

test('receiptless recovery keeps the salvage byte allowance even when the live scratch limit is lower', {
  skip: process.platform !== 'linux' && 'native recovery is Linux-only',
}, async () => {
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  await store.initialize();
  const id = randomUUID(),
    directory = path.join(store.root, 'executions', id);
  const scratch = path.join(store.root, 'scratch', id);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  for (const name of ['a.bin', 'b.bin']) await fs.writeFile(path.join(scratch, name), Buffer.alloc(2000, 66));
  const task = structuredClone((await researchNextFixtures('on')).solving.tasks[0]) as any;
  // A valid v5 policy may pin a lower live scratch allowance than its salvage allowance.
  task.profile = {
    ...v5,
    computation: { ...v5.computation, limits: { ...v5Limits, scratchBytes: 2500, retainedBytes: 8000 } },
  };
  const uploads = new Map<string, Buffer>();
  const transfer = {
    store,
    session: { entry: async () => ({ uploads: [] }) },
    upload: async (_task: string, label: string, value: any) => {
      uploads.set(label, Buffer.from(await store.read(value)));
      return { id: randomUUID(), sha256: value.sha256, byteLength: value.byteLength };
    },
  } as any;
  const prepared = { directory, request: { executionId: id, task } } as any;
  const authority = { kind: 'continuation_input', executionId: randomUUID(), dispatchId: randomUUID() } as const;
  await archiveUnknownComputation(transfer, prepared, authority, new AbortController().signal, true);
  const recovered = [...uploads.values()].filter((bytes) => bytes.length === 2000);
  assert.equal(recovered.length, 2, 'both surviving files fit the 8,000-byte salvage allowance');
});

test('a v3 private archive stores identical bytes once; earlier records keep one upload per file', async () => {
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  await store.initialize();
  const files = [
    { path: 'locks/a.lock', bytes: Buffer.alloc(0) },
    { path: 'locks/b.lock', bytes: Buffer.alloc(0) },
    { path: 'report.md', bytes: Buffer.from('SYNTHETIC report') },
  ];
  const run = async (format: string, roots: Record<string, string> = {}) => {
    const labels: string[] = [];
    const transfer = {
      store,
      upload: async (_task: string, label: string, value: any) => {
        labels.push(label);
        return { id: randomUUID(), sha256: value.sha256, byteLength: value.byteLength };
      },
    } as any;
    const prepared = { request: { executionId: randomUUID(), task: { id: randomUUID() } } } as any;
    const recorded = files.map((file) => ({ path: file.path, root: roots[file.path] ?? 'research' }));
    const evidence = { record: { format, files: recorded, commands: [] } as any, files, missing: false };
    const authority = { kind: 'issued_dispatch', executionId: randomUUID(), dispatchId: randomUUID() } as any;
    await uploadPrivateComputation(transfer, prepared, evidence, authority, new AbortController().signal);
    return labels.filter((label) => label.includes(':file:')).length;
  };
  assert.equal(await run('coldharvest-computation-record-v3'), 2);
  assert.equal(await run('coldharvest-computation-record-v2'), 3);
  // Identical bytes from different roots are never merged (export classifies artifacts by root).
  assert.equal(await run('coldharvest-computation-record-v3', { 'locks/b.lock': 'runtime' }), 3);
});

test('a v5 Claude runtime with more than 4,096 entries is copied and removed; earlier profiles stop at 4,096', async () => {
  const build = async () => {
    const root = await temporary();
    const runtime = path.join(root, 'runtime');
    const evidence = path.join(root, 'evidence');
    await fs.mkdir(evidence, { mode: 0o700 });
    // 2,100 one-file directories: 4,200 entries, well under the 2,048-file live limit's traversal (8,192).
    await emptyFiles(runtime, 2100, 1);
    return { runtime, evidence };
  };
  const v5Tree = await build();
  await retireRuntime(v5Tree.runtime, v5Tree.evidence, undefined, {
    entries: traversalEntries(v5Limits),
    deadlineMs: fileBudgetCleanupMs,
  });
  await assert.rejects(fs.stat(v5Tree.runtime), { code: 'ENOENT' }, 'the runtime is removed after a complete copy');
  assert.equal((await fs.stat(path.join(v5Tree.evidence, 'runtime'))).isDirectory(), true);
  const legacyTree = await build();
  await assert.rejects(retireRuntime(legacyTree.runtime, legacyTree.evidence));
  assert.equal((await fs.stat(legacyTree.runtime)).isDirectory(), true, 'an over-bound legacy runtime is kept');
});

test('a v5 computation solve runs only with the server file-budget guidance in its exact input', () => {
  const capability = (spec: unknown) => Buffer.from(`Capabilities:\n${JSON.stringify(spec)}`);
  const input = (spec: unknown) => {
    const harness = Buffer.from('SYNTHETIC harness');
    const part = capability(spec);
    const bytes = Buffer.concat([harness, Buffer.from('\n\n'), part]);
    const solveInput = {
      format: 'solve-input-v1',
      components: [
        { kind: 'harness', offset: 0, byteLength: harness.length, sha256: 'a'.repeat(64) },
        { kind: 'capability', offset: harness.length + 2, byteLength: part.length, sha256: 'b'.repeat(64) },
      ],
    } as any;
    return { solveInput, bytes };
  };
  const good = {
    computation: v5.computation,
    fileBudget: { reserves: fileBudgetReserves(2048), instructions: ['SYNTHETIC guidance line.'] },
  };
  const task = { kind: 'solve' as const, profile: v5 };
  const ok = input(good);
  const verified = verifyFileBudgetGuidance({ ...task, solveInput: ok.solveInput }, ok.bytes);
  assert.deepEqual(verified, {
    maxFiles: 2048,
    salvageFiles: 4096,
    retainedBytes: 2 * 1024 ** 3,
    reserves: { checkpointAt: 1536, finalizeAt: 1792 },
    instructions: 1,
    commands: null,
  });
  for (const spec of [
    { computation: v5.computation },
    { ...good, fileBudget: { ...good.fileBudget, reserves: { checkpointAt: 1600, finalizeAt: 1792 } } },
    { ...good, fileBudget: { ...good.fileBudget, instructions: [] } },
  ]) {
    const bad = input(spec);
    assert.throws(() => verifyFileBudgetGuidance({ ...task, solveInput: bad.solveInput }, bad.bytes), {
      code: 'INVALID_RESPONSE',
    });
  }
  // Every other task is untouched.
  const v4 = selected.targetPlan.roleProfiles!.find((profile) => profile.role === 'solve')!;
  assert.equal(verifyFileBudgetGuidance({ kind: 'solve', profile: v4 }, Buffer.alloc(0)), null);
  assert.equal(fileBudgetLine({ kind: 'solve', profile: v4 }), null);
  const line = fileBudgetLine(task)!;
  assert.match(line, /2,048 live files .*checkpoint at 1,536, stop at 1,792.*4,096 files and 2 GiB/);
  // Shown before execution: it describes the check and never claims it already passed.
  assert.match(line, /checked in the solve input, and a solve without it is refused/);
  assert.doesNotMatch(line, /verified/);
});
