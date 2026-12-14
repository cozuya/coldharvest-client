import { profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
// Issue 28 B04: runtime overhead, bounded computational output and file diagnostics.
// Overhead counts are the offline measurements recorded in docs/compact-recovery.md (Node 24.12.0,
// npm 11.6.2, Codex 0.166.0): one unsuppressed `npm --version` writes 72 compile-cache files into
// TMPDIR, and the Codex Linux sandbox leaves one lock file there. These fixtures reproduce those
// entries; they do not run a native harness or a model.
import { afterEach, test } from 'node:test';
import { crossingLines } from '../src/launch/history.ts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { researchCompactFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { canonicalTransportJson, fileDiagnosticsSchema } from '@coldharvest/contracts/go-v1';
import {
  ComputationRecorder,
  InventoryDiagnostics,
  observeScratch,
  retainScratch,
  type ComputationRoots,
} from '../src/providers/computation.ts';
import { MissingComputationRecordError, readComputationEvidence } from '../src/workflow/computation-evidence.ts';

const scratch: string[] = [];
const temporary = async () => {
  const p = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-layout-'));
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
const limitsOf = async () => {
  const f = await researchCompactFixtures();
  assert(f.profile.format === 'execution-profile-v4' && f.profile.computation);
  return { profile: f.profile, limits: f.profile.computation.limits };
};
const write = async (file: string, content: string | Buffer = '') => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};
// Measured runtime entries (see header). Directories are not counted; their files are.
const compileCacheFiles = 72;
async function runtimeOverhead(tmp: string, suppressed: boolean) {
  await write(path.join(tmp, 'codex-bwrap-synthetic-mount-targets-1000', 'lock'));
  if (!suppressed)
    for (let i = 0; i < compileCacheFiles; i++)
      await write(path.join(tmp, 'node-compile-cache', 'v24.12.0-x64-cf738c9d-1000', `${i.toString(16)}.cache`), 'c');
}

// The observed workload: 48 completed p37 chunks, 240 p41 chunks, 24 workers still running when stopped.
const completed = 48 + 240;
const workers = 24;
const record = (id: number) =>
  JSON.stringify({
    chunkId: id,
    phase: id < 48 ? 'p37' : 'p41',
    parameters: { synthetic: true, range: [id * 1000, id * 1000 + 999] },
    coverage: { from: id * 1000, to: id * 1000 + 999, complete: true },
    restart: { next: id + workers },
  });
async function sources(research: string) {
  for (let i = 0; i < 9; i++) await write(path.join(research, i < 6 ? `src/s${i}.py` : `cert/c${i}.txt`), 'SYNTHETIC');
}
// One file per chunk, plus one temporary per active worker.
async function accumulating(research: string, chunks = completed) {
  await sources(research);
  for (let id = 0; id < chunks; id++) await write(path.join(research, 'chunks', `chunk-${id}.json`), record(id));
  for (let w = 0; w < workers; w++) await write(path.join(research, 'work', `worker-${w}.partial`), '{"chunkId":');
}
// The guided layout: one append-only JSON Lines log per worker; an in-flight record is cut off by the stop.
async function consolidated(research: string, chunks = completed) {
  await sources(research);
  for (let w = 0; w < workers; w++) {
    const lines = [];
    for (let id = w; id < chunks; id += workers) lines.push(record(id) + '\n');
    lines.push(record(chunks + w).slice(0, 37)); // interrupted, no trailing newline
    await write(path.join(research, 'chunks', `worker-${String(w).padStart(2, '0')}.jsonl`), lines.join(''));
  }
}

test('diagnostics count every entry by root and type, group parents and keep bounded safe samples', async () => {
  const root = await temporary();
  const research = path.join(root, 'scratch'),
    runtime = path.join(root, 'runtime');
  for (let i = 0; i < 40; i++) await write(path.join(research, 'chunks', `c-${String(i).padStart(2, '0')}`), 'xy');
  for (let i = 0; i < 20; i++) await write(path.join(research, `d${String(i).padStart(2, '0')}`, 'f'), 'z');
  await write(path.join(research, 'notes.md'), 'abc');
  await fs.symlink('notes.md', path.join(research, 'link'));
  await runtimeOverhead(runtime, false);
  let others = 0;
  if (process.platform === 'linux') {
    execFileSync('mkfifo', [path.join(runtime, 'pipe')]);
    others = 1;
    // An unrepresentable name still counts; it is never published as a directory or sample path.
    await fs.writeFile(Buffer.concat([Buffer.from(research + '/'), Buffer.from([0xff])]), 'qqqq');
  }
  const bytesNamed = process.platform === 'linux' ? 4 : 0;
  const roots: ComputationRoots = [
    { directory: research, prefix: 'scratch', kind: 'research' },
    { directory: runtime, prefix: 'runtime', kind: 'runtime' },
  ];
  const observed = await observeScratch(roots, { scratchBytes: 1 << 30, maxFiles: 4096 });
  const diagnostics = fileDiagnosticsSchema.parse({
    observedAt: new Date().toISOString(),
    phase: 'live',
    complete: observed.complete,
    ...observed.diagnostics,
  });
  const researchFiles = 40 + 20 + 2 + (bytesNamed ? 1 : 0),
    runtimeFiles = compileCacheFiles + 1 + others;
  assert.equal(diagnostics.files, observed.files);
  assert.equal(diagnostics.files, researchFiles + runtimeFiles);
  assert.equal(diagnostics.bytes, observed.bytes);
  assert.deepEqual(diagnostics.roots, [
    { root: 'research', files: researchFiles, bytes: 80 + 20 + 3 + bytesNamed },
    { root: 'runtime', files: runtimeFiles, bytes: compileCacheFiles },
  ]);
  assert.deepEqual(diagnostics.types, [
    { type: 'regular', files: researchFiles - 1 + compileCacheFiles + 1, bytes: observed.bytes },
    { type: 'symlink', files: 1, bytes: 0 },
    ...(others ? [{ type: 'other' as const, files: 1, bytes: 0 }] : []),
  ]);
  // Largest parents first, root-relative paths with the root named separately; at most 16 groups.
  assert.equal(diagnostics.directories.length, 16);
  assert.deepEqual(diagnostics.directories.slice(0, 3), [
    { root: 'runtime', path: 'node-compile-cache/v24.12.0-x64-cf738c9d-1000', files: 72, bytes: 72 },
    { root: 'research', path: 'chunks', files: 40, bytes: 80 },
    { root: 'research', path: null, files: 2, bytes: 3 },
  ]);
  assert.equal(diagnostics.samples.length, 16);
  assert(diagnostics.samples.some((s) => s.path.startsWith('node-compile-cache/')));
  assert(diagnostics.samples.some((s) => s.path.startsWith('chunks/')));
  assert(diagnostics.samples.every((s) => !s.path.includes('�') && !path.isAbsolute(s.path)));
  assert(!diagnostics.directories.some((d) => d.path?.includes(root)));
  // The final capture describes the same counted entries.
  const retained = await retainScratch(
    roots,
    path.join(root, 'kept'),
    { maxFiles: 256, maxFileBytes: 1 << 20 },
    undefined,
    true
  );
  assert.deepEqual(retained.diagnostics, observed.diagnostics);
  assert.equal(retained.diagnostics.files, retained.capture.enumeratedFiles);
  // An empty inventory has no groups or samples.
  assert.deepEqual(new InventoryDiagnostics(research).counts().directories, []);
});

for (const shape of ['codex', 'claude'] as const)
  test(`the 48+240 chunk, 24-worker workload with measured ${shape} overhead fits only in the bounded layout`, async () => {
    const { profile, limits } = await limitsOf();
    assert.equal(limits.maxFiles, 256);
    const results: Record<string, { files: number; budget: string | null; retained: number }> = {};
    for (const layout of ['accumulating', 'consolidated'] as const)
      for (const suppressed of [false, true]) {
        const root = await temporary();
        const research = path.join(root, 'scratch');
        // Codex: TMPDIR is scratch/tmp inside the single counted tree. Claude: a separate counted runtime root.
        const runtime = shape === 'codex' ? path.join(research, 'tmp') : path.join(root, 'runtime');
        await fs.mkdir(runtime, { recursive: true });
        await runtimeOverhead(runtime, suppressed);
        await (layout === 'accumulating' ? accumulating : consolidated)(research);
        const roots: ComputationRoots =
          shape === 'codex'
            ? research
            : [
                { directory: research, prefix: 'scratch', kind: 'research' },
                { directory: runtime, prefix: 'runtime', kind: 'runtime' },
              ];
        const recorder = new ComputationRecorder(profile);
        const observed = await observeScratch(roots, limits);
        recorder.observe(observed);
        const execution = path.join(root, 'execution');
        const retained = await retainScratch(roots, path.join(execution, 'computation/files'), limits, undefined, true);
        recorder.finish(
          retained.scratchBytes,
          retained.producedFiles,
          { scratchBytes: retained.observedScratchBytes, producedFiles: retained.observedProducedFiles },
          retained.capture,
          retained.diagnostics
        );
        const key = `${layout}${suppressed ? '+suppressed' : ''}`;
        results[key] = { files: retained.producedFiles!, budget: recorder.budget, retained: retained.files.length };
        const stored = recorder.toRecord(retained.files, retained.omittedFiles, retained.incomplete);
        const evidence = (await readComputationEvidence(execution, await persist(execution, stored)))!;
        assert.equal(evidence.missing, false, key);
        assert.equal(evidence.record.fileDiagnostics!.finalCapture!.files, retained.producedFiles);
        if (layout === 'accumulating') {
          // A file per chunk crosses the limit with or without the overhead: suppression alone is not the fix.
          assert.equal(recorder.budget, 'files', key);
          const overrun = stored.fileDiagnostics!.liveOverrun!;
          assert(overrun.files > limits.maxFiles && !overrun.complete, key);
          assert.equal(overrun.directories[0]!.path, 'chunks', 'the accumulating directory is the top contributor');
          assert(overrun.samples.some((s) => s.path.startsWith('chunks/chunk-')));
          assert.equal(retained.files.length, 256);
          if (shape === 'claude')
            assert(
              retained.files.every((f) => f.root === 'research'),
              'retention favors research over runtime files'
            );
        } else {
          assert.equal(recorder.budget, null, key);
          assert.equal(stored.fileDiagnostics!.liveOverrun, null);
          assert.equal(retained.files.length, retained.producedFiles);
          // Every completed chunk survives with its parameters, coverage and restart point; each worker's
          // cut-off record is detectable and resumes from its last complete record.
          const ids = new Set<number>();
          let interrupted = 0;
          for (const file of evidence.files.filter((f) => f.path.endsWith('.jsonl'))) {
            const text = file.bytes.toString('utf8');
            const lines = text.split('\n');
            const tail = lines.pop()!;
            assert.throws(() => JSON.parse(tail));
            interrupted++;
            const parsed = lines.map((line) => JSON.parse(line));
            for (const value of parsed) {
              assert(value.parameters && value.coverage.complete && Number.isInteger(value.restart.next));
              ids.add(value.chunkId);
            }
            const resume = parsed.at(-1)!.restart.next;
            assert.equal(
              resume,
              Number(/"chunkId":(\d+)/.exec(tail)![1]),
              'the interrupted record is the restart point'
            );
          }
          assert.equal(ids.size, completed);
          assert.equal(interrupted, workers);
        }
      }
    // Measured overhead: 72 compile-cache files without suppression, 1 sandbox lock with it.
    const research = 9 + workers;
    assert.deepEqual(results.consolidated, {
      files: research + 1 + compileCacheFiles,
      budget: null,
      retained: research + 73,
    });
    assert.deepEqual(results['consolidated+suppressed'], { files: research + 1, budget: null, retained: research + 1 });
    assert.equal(results.accumulating!.files, 9 + completed + workers + 1 + compileCacheFiles);
    assert.equal(results['accumulating+suppressed']!.files, 9 + completed + workers + 1);
  });

test('bounded layout growth is independent of chunk count; runaway tiny files and cache names still stop', async () => {
  const { profile, limits } = await limitsOf();
  const counts = [];
  for (const chunks of [completed, completed * 4]) {
    const root = await temporary();
    await consolidated(root, chunks);
    counts.push((await observeScratch(root, limits)).files);
  }
  assert.deepEqual(counts, [9 + workers, 9 + workers]);
  // No cache-looking name is exempt: 257 compile-cache entries in a runtime root exceed the bound.
  const root = await temporary();
  const research = path.join(root, 'scratch'),
    runtime = path.join(root, 'runtime');
  await fs.mkdir(research);
  for (let i = 0; i <= limits.maxFiles; i++) await write(path.join(runtime, 'node-compile-cache', 'v', `${i}`));
  const recorder = new ComputationRecorder(profile);
  recorder.observe(
    await observeScratch(
      [
        { directory: research, prefix: 'scratch', kind: 'research' },
        { directory: runtime, prefix: 'runtime', kind: 'runtime' },
      ],
      limits
    )
  );
  assert.equal(recorder.budget, 'files');
});

test('recorded diagnostics bind the live peak and final capture; contradictions are not evidence', async (t) => {
  const { profile, limits } = await limitsOf();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-03T10:00:00Z') });
  const root = await temporary();
  const work = path.join(root, 'work');
  for (let i = 0; i < 3; i++) await write(path.join(work, 'chunks', `w${i}.jsonl`), 'x\n');
  const recorder = new ComputationRecorder(profile);
  recorder.observe(await observeScratch(work, limits));
  // A wall-clock rollback before capture still orders the capture after the peak it follows.
  t.mock.timers.setTime(Date.parse('2026-11-03T09:00:00Z'));
  const retained = await retainScratch(work, path.join(root, 'execution/computation/files'), limits, undefined, true);
  recorder.finish(
    retained.scratchBytes,
    retained.producedFiles,
    { scratchBytes: retained.observedScratchBytes, producedFiles: retained.observedProducedFiles },
    retained.capture,
    retained.diagnostics
  );
  const record = recorder.toRecord(retained.files, retained.omittedFiles, retained.incomplete);
  const { livePeak, liveOverrun, finalCapture } = record.fileDiagnostics!;
  assert.equal(livePeak!.observedAt, record.fileAccounting!.livePeak!.observedAt);
  assert.equal(finalCapture!.observedAt, record.fileAccounting!.capture.capturedAt);
  assert.equal(finalCapture!.observedAt, livePeak!.observedAt);
  assert.equal(liveOverrun, null);
  const directory = path.join(root, 'execution');
  assert.equal((await readComputationEvidence(directory, await persist(directory, record)))!.missing, false);
  const tampered = [
    { ...record, fileDiagnostics: { ...record.fileDiagnostics!, livePeak: { ...livePeak!, files: 9 } } },
    { ...record, fileDiagnostics: { ...record.fileDiagnostics!, finalCapture: { ...finalCapture!, phase: 'live' } } },
    { ...record, fileDiagnostics: { ...record.fileDiagnostics!, finalCapture: { ...finalCapture!, files: 1 } } },
    { ...record, fileDiagnostics: { livePeak, finalCapture } },
    {
      ...record,
      fileDiagnostics: {
        ...record.fileDiagnostics!,
        liveOverrun: { ...livePeak!, samples: [...livePeak!.samples, ...livePeak!.samples] },
      },
    },
    (({ fileAccounting: _accounting, ...legacy }) => ({ ...legacy, format: 'coldharvest-computation-record-v1' }))(
      record
    ),
  ];
  for (const bad of tampered)
    await assert.rejects(
      readComputationEvidence(directory, await persist(directory, bad)),
      MissingComputationRecordError
    );
  // Records written before B04 carry no diagnostics and remain valid evidence.
  const { fileDiagnostics: _diagnostics, ...earlier } = record;
  assert.equal((await readComputationEvidence(directory, await persist(directory, earlier)))!.missing, false);
});

test('scratch crossings render the largest final file even when too large to retain', async () => {
  const root = await temporary();
  const workspace = path.join(root, 'scratch');
  await write(path.join(workspace, 'proof/control.txt'), 'x'.repeat(2049));
  await write(path.join(workspace, 'small.txt'), 'abc');
  const limits = { maxFiles: 4, maxFileBytes: 16 };
  const captured = await retainScratch(workspace, path.join(root, 'held'), limits);
  assert.equal(captured.omittedFiles.sizeLimit, 1);
  const crossing = { limit: 'scratchBytes' as const, observed: captured.scratchBytes!, value: 1024, warned: false };
  assert.deepEqual(crossingLines([crossing], profileFixture('solve', 'subscription'), captured.largestFile), [
    'scratch usage 2 KiB (2,052 bytes) exceeded the hard limit of 1 KiB (1,024 bytes).',
    'largest file at final capture (workspace): "proof/control.txt", 2 KiB (2,049 bytes).',
  ]);
  const missing = await retainScratch(
    [
      { directory: workspace, prefix: 'scratch' },
      { directory: path.join(root, 'missing'), prefix: 'runtime' },
    ],
    path.join(root, 'held2'),
    limits
  );
  assert(missing.incomplete);
  assert.equal(missing.largestFile, undefined);
  assert.equal(crossingLines([crossing], profileFixture('solve', 'subscription'), missing.largestFile).length, 1);
  const calls = { ...crossing, limit: 'toolCalls' as const, value: 2, observed: 3 };
  assert.deepEqual(crossingLines([calls], profileFixture('solve', 'subscription')), [
    'observed toolCalls 3 (guidance 2).',
  ]);
  assert.deepEqual(crossingLines([calls], profileFixture('solve', 'api_key')), [
    'observed toolCalls 3 (hard limit 2).',
  ]);
});
