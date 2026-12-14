// #49 streamed evidence (#50 B08): a solve's capture is delivered without ever being held whole. The
// outcome is the one the whole-capture form decides (same public bytes, same withholding, same gaps), and
// the memory a delivery needs does not grow with the capture.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SolveCaptureError,
  citedEvidencePaths,
  computationLogPath,
  computationLogFits,
  critiqueBounds,
  critiqueFileRank,
  critiqueFiles,
  encodedBytes,
} from '../src/launch/solve.ts';
import { canonicalTransportJson, snapshotManifestSchema, transportLimits } from '@coldharvest/contracts/go-v2';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import type { ContentRef } from '../src/launch/transfer.ts';
import {
  planPublicComputation,
  publicComputation,
  readComputationEvidence,
  readComputationRecord,
} from '../src/workflow/computation-evidence.ts';
import { ScratchAdmissionError } from '../src/providers/scratch-space.ts';
import { isScratchRunFile } from '../src/launch/scratch-files.ts';
import { deliver, discardingTransfer, hostPath, writeCapture, type CaptureFile } from './helpers/capture-fixture.mts';

const scratch: string[] = [];
const temporary = async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-capture-'));
  scratch.push(directory);
  return directory;
};
afterEach(async () => {
  for (const directory of scratch.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const MiB = 1024 * 1024;
const files = (count: number, size = 64): CaptureFile[] =>
  Array.from({ length: count }, (_, index) => ({
    path: `out/part-${index}.txt`,
    bytes: Buffer.from(`synthetic ${index} ${'x'.repeat(size)}`),
  }));

/** Whether the volume holding a directory treats names differing only in case as one. */
async function foldsCase(directory: string) {
  const probe = path.join(directory, 'case-probe');
  await fs.writeFile(probe, '');
  try {
    return await fs
      .access(path.join(directory, 'CASE-PROBE'))
      .then(() => true)
      .catch(() => false);
  } finally {
    await fs.rm(probe);
  }
}
test('the grouped delivery publishes exactly what the whole-capture form does', async () => {
  const directory = await temporary();
  // 700 files (three groups by count), one that names the host (tokenized in what is published), one
  // runtime file, and two whose paths would collide in a snapshot.
  const produced = files(700);
  produced[3] = { path: 'out/log.txt', bytes: Buffer.from(`wrote ${hostPath}/work/result.txt\n`) };
  produced[4] = { path: 'spool/run.lock', bytes: Buffer.from('lock'), root: 'runtime' };
  produced[5] = { path: 'Data', bytes: Buffer.from('a file') };
  produced[6] = { path: 'data/x.txt', bytes: Buffer.from('under a directory') };
  // A host that folds case (macOS's default volume) cannot hold both, so its executor could never produce them:
  // there the pair does not collide, and the collision is covered where names keep their case.
  const folds = await foldsCase(directory);
  if (folds) produced[5] = { path: 'Data.txt', bytes: Buffer.from('a file') };
  const binding = await writeCapture(directory, produced);
  const whole = publicComputation((await readComputationEvidence(directory, binding))!, 'openai')!;
  const { transfer, seen, keep } = discardingTransfer();
  keep();
  const capture = await deliver(directory, binding, transfer);
  // Every file's published bytes are those of the whole-capture form, under the same labels.
  const delivered = [...seen.kept].filter(([label]) => label.startsWith('file:')).map(([, bytes]) => sha256(bytes));
  assert.deepEqual(delivered.sort(), whole.files.map((file) => sha256(file.bytes)).sort());
  assert.equal(delivered.length, 700);
  const log = JSON.parse([...seen.kept].find(([label]) => label.endsWith(':log'))![1].toString());
  assert.deepEqual(
    log.files.map((file: { path: string; provenance: unknown }) => [file.path, file.provenance]),
    whole.files.map((file) => [file.shownPath, file.provenance])
  );
  assert.equal(log.files[3].provenance.transformation, 'host_path_redaction');
  assert.equal(log.commands.length, 1);
  // The snapshot holds the research files once per path, the log, and no runtime file.
  assert.equal(capture.producedPaths.includes('spool/run.lock'), false);
  assert.deepEqual(
    [capture.producedPaths.includes(produced[5].path), capture.producedPaths.includes('data/x.txt')],
    [true, folds]
  );
  assert.equal(capture.producedPaths.length, 700 - (folds ? 1 : 2) + 1);
  // The files went in three groups (256 at most each), before the one command output.
  assert.deepEqual(seen.batches, [256, 256, 188, 1]);
});

test('a group is closed by its bytes as well as its count', async () => {
  const directory = await temporary();
  // Seven files of 3 MiB: a group closes once it holds 8 MiB, so they go as 3, 3 and 1.
  const produced = Array.from({ length: 7 }, (_, index) => ({
    path: `out/large-${index}.bin`,
    bytes: Buffer.alloc(3 * MiB, 65 + index),
  }));
  const { transfer, seen } = discardingTransfer();
  await deliver(directory, await writeCapture(directory, produced), transfer);
  assert.deepEqual([seen.batches, seen.largestBatchBytes], [[3, 3, 1, 1], 9 * MiB]);
});

test('a file that leaves the capture between the two passes is a gap, and every other file is delivered', async () => {
  const directory = await temporary();
  const binding = await writeCapture(directory, files(700));
  const { transfer, seen, beforeBatch } = discardingTransfer();
  // While the first group is on its way, a file of the second group is removed and one of the third changes.
  beforeBatch(async (batch) => {
    if (batch !== 0) return;
    await fs.rm(path.join(directory, 'computation', 'files', 'out', 'part-300.txt'));
    await fs.writeFile(path.join(directory, 'computation', 'files', 'out', 'part-600.txt'), 'changed');
  });
  await assert.rejects(deliver(directory, binding, transfer), (error) => {
    assert.ok(error instanceof SolveCaptureError && error.reason === 'capture_missing');
    assert.equal(error.evidenceArtifactIds.length, 698);
    return true;
  });
  // The 698 surviving files, and nothing else: no command output, log or snapshot manifest.
  assert.deepEqual([seen.uploads, seen.labels.every((label) => label.startsWith('file:'))], [698, true]);
});

test('a file that withholds the log, wherever it is, keeps every file unpublished', async () => {
  for (const at of [0, 350, 699]) {
    const directory = await temporary();
    const produced = files(700);
    // The host path in a JSON-escaped spelling cannot be tokenized: nothing of the capture is published.
    produced[at] = {
      path: `out/part-${at}.txt`,
      bytes: Buffer.from(JSON.stringify(hostPath).replace('/s', '\\u002fs')),
    };
    const binding = await writeCapture(directory, produced);
    assert.equal(publicComputation((await readComputationEvidence(directory, binding))!, 'openai'), null);
    const { transfer, seen } = discardingTransfer();
    await assert.rejects(
      deliver(directory, binding, transfer),
      (error) => error instanceof SolveCaptureError && error.reason === 'capture_withheld'
    );
    assert.equal(seen.uploads, 0);
  }
});

test('a gap delivers the surviving files as evidence and no log or snapshot', async () => {
  const directory = await temporary();
  const binding = await writeCapture(directory, files(300));
  await fs.rm(path.join(directory, 'computation', 'files', 'out', 'part-7.txt'));
  await fs.writeFile(path.join(directory, 'computation', 'files', 'out', 'part-8.txt'), 'changed since the receipt');
  const { transfer, seen } = discardingTransfer();
  await assert.rejects(deliver(directory, binding, transfer), (error) => {
    assert.ok(error instanceof SolveCaptureError && error.reason === 'capture_missing');
    assert.equal(error.evidenceArtifactIds.length, 298);
    return true;
  });
  assert.deepEqual([seen.uploads, seen.labels.every((label) => label.startsWith('file:'))], [298, true]);
  // A gap in a capture that would be withheld delivers nothing.
  const other = await temporary();
  const produced = files(10);
  produced[2] = { path: 'out/part-2.txt', bytes: Buffer.from(JSON.stringify(hostPath).replace('/s', '\\u002fs')) };
  const second = await writeCapture(other, produced);
  await fs.rm(path.join(other, 'computation', 'files', 'out', 'part-9.txt'));
  const quiet = discardingTransfer();
  await assert.rejects(
    deliver(other, second, quiet.transfer),
    (error) => error instanceof SolveCaptureError && error.reason === 'capture_missing'
  );
  assert.equal(quiet.seen.uploads, 0);
  // A changed record is a gap with nothing delivered.
  await assert.rejects(
    deliver(other, { recordSha256: 'a'.repeat(64) }, quiet.transfer),
    (error) => error instanceof SolveCaptureError && error.reason === 'capture_missing'
  );
});

test('a file keeps its alias whichever other files are present', async () => {
  const directory = await temporary();
  // Paths that name the host are shown under an alias. The alias comes from the record, so a file that
  // leaves the capture between two deliveries of one execution renames nothing already delivered.
  const produced: CaptureFile[] = [
    { path: 'out/plain.txt', bytes: Buffer.from('plain') },
    { path: `a${hostPath}/one.txt`, bytes: Buffer.from('one') },
    { path: 'file-003', bytes: Buffer.from('a name an alias would take') },
    { path: `b${hostPath}/two.txt`, bytes: Buffer.from('two') },
  ];
  const binding = await writeCapture(directory, produced);
  const record = (await readComputationRecord(directory, binding))!;
  const all = produced.map((file) => file.path);
  const names = (present: string[]) => planPublicComputation(record, present, 'openai')!.shownPaths;
  assert.deepEqual(names(all), ['out/plain.txt', 'file-002', 'file-003', 'file-004']);
  assert.deepEqual(names([all[0]!, all[3]!]), ['out/plain.txt', 'file-004']);
  assert.deepEqual(names([all[3]!]), ['file-004']);
  // The whole-capture form names them alike, complete or with a gap.
  const whole = async () =>
    publicComputation((await readComputationEvidence(directory, binding))!, 'openai')!.files.map((f) => f.shownPath);
  assert.deepEqual(await whole(), names(all));
  await fs.rm(path.join(directory, 'computation', 'files', 'a', ...hostPath.split('/').filter(Boolean), 'one.txt'));
  assert.deepEqual(await whole(), ['out/plain.txt', 'file-003', 'file-004']);
});

for (const count of [transportLimits.snapshotEntries - 1, transportLimits.snapshotEntries])
  test(`a ${count}-file capture keeps every research file and its separately retained computation log`, async () => {
    const directory = await temporary();
    const { transfer, seen, keep } = discardingTransfer();
    keep();
    let log: ContentRef | undefined;
    const retained = new Map<string, Buffer>();
    const uploadMany = transfer.uploadMany.bind(transfer);
    transfer.uploadMany = async (requests, signal) => {
      const refs = await uploadMany(requests, signal);
      refs.forEach((ref, index) => {
        const source = requests[index]!.source;
        if ('bytes' in source) retained.set(ref.id, Buffer.from(source.bytes));
      });
      return refs;
    };
    transfer.download = async (ref) => retained.get(ref.id)!;
    transfer.json = async (ref, schema) => schema.parse(JSON.parse(retained.get(ref.id)!.toString()));
    const upload = transfer.upload.bind(transfer);
    transfer.upload = async (request, signal) => {
      const ref = await upload(request, signal);
      if (request.purpose === 'computation_log') log = ref;
      if ('bytes' in request.source) retained.set(ref.id, Buffer.from(request.source.bytes));
      return ref;
    };
    const capture = await deliver(directory, await writeCapture(directory, files(count, 1)), transfer);
    const manifest = snapshotManifestSchema.parse(
      JSON.parse([...seen.kept].find(([label]) => label.startsWith('manifest:'))![1].toString())
    );
    assert.equal(manifest.entries.filter((entry) => entry.relativePath !== computationLogPath).length, count);
    assert.equal(
      manifest.entries.some((entry) => entry.relativePath === computationLogPath),
      count < transportLimits.snapshotEntries
    );
    assert.equal(capture.producedPaths.length, Math.min(count + 1, transportLimits.snapshotEntries));
    assert(log && capture.evidenceArtifactIds.includes(log.id));
    assert.equal(
      JSON.parse([...seen.kept].find(([label]) => label.endsWith(':log'))![1].toString()).files.length,
      count
    );
    const review = await critiqueFiles(transfer, manifest, new AbortController().signal, critiqueBounds.encodedBytes);
    if (count === transportLimits.snapshotEntries) {
      assert.equal(JSON.parse(retained.get(log!.id)!.toString()).commands.length, 1);
      assert.deepEqual([review.commands, review.omittedCommands, review.commandEvidenceUnavailable], [[], null, true]);
    } else {
      assert.deepEqual(
        [review.commands.length, review.omittedCommands, review.commandEvidenceUnavailable],
        [1, 0, undefined]
      );
    }
  });

test('the log fits the exact byte boundary, and stays separate when research already fills it', () => {
  // These are transport metadata refs, not forged responses for a smaller on-disk capture. The real
  // large-I/O measurement stays in test:scale; count-boundary capture delivery is exercised above.
  const research = { id: fixtureId(1), sha256: 'a'.repeat(64), byteLength: transportLimits.snapshotBytes - 10 };
  const log = { id: fixtureId(2), sha256: 'b'.repeat(64), byteLength: 10 };
  const entries = [{ relativePath: 'out/large.bin', artifact: research }];
  assert.equal(snapshotManifestSchema.safeParse({ entries }).success, true);
  assert.equal(computationLogFits(entries, log), true);
  const full = [
    { relativePath: 'out/large.bin', artifact: { ...research, byteLength: transportLimits.snapshotBytes } },
  ];
  assert.equal(snapshotManifestSchema.safeParse({ entries: full }).success, true);
  assert.equal(computationLogFits(full, log), false);
  assert.equal(full.length, 1, 'testing log capacity never drops or mutates a research entry');
});

for (const collision of [
  computationLogPath,
  '.COLDHARVEST/COMPUTATION-LOG.JSON',
  '.coldharvest',
  `${computationLogPath}/child`,
])
  for (const content of [
    'ordinary file',
    JSON.stringify({
      format: 'computation-log-v1',
      mode: 'native_sandbox',
      commands: [],
      omittedCommands: 0,
      files: [],
      omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
    }),
  ])
    test(`captured ${collision} cannot replace trusted command metadata (${content.startsWith('{') ? 'log-shaped' : 'text'})`, async () => {
      const directory = await temporary();
      const { transfer, seen, keep } = discardingTransfer();
      keep();
      const retained = new Map<string, Buffer>();
      const many = transfer.uploadMany.bind(transfer);
      transfer.uploadMany = async (requests, signal) => {
        const refs = await many(requests, signal);
        refs.forEach((ref, index) => {
          const source = requests[index]!.source;
          if ('bytes' in source) retained.set(ref.id, Buffer.from(source.bytes));
        });
        return refs;
      };
      const single = transfer.upload.bind(transfer);
      transfer.upload = async (request, signal) => {
        const ref = await single(request, signal);
        if ('bytes' in request.source) retained.set(ref.id, Buffer.from(request.source.bytes));
        return ref;
      };
      transfer.download = async (ref) => retained.get(ref.id)!;
      transfer.json = async (ref, schema) => schema.parse(JSON.parse(retained.get(ref.id)!.toString()));
      const capture = await deliver(
        directory,
        await writeCapture(directory, [
          { path: collision, bytes: Buffer.from(content) },
          { path: 'out/result.txt', bytes: Buffer.from('synthetic result') },
        ]),
        transfer
      );
      const manifest = snapshotManifestSchema.parse(
        JSON.parse([...seen.kept].find(([label]) => label.startsWith('manifest:'))![1].toString())
      );
      assert.deepEqual(capture.producedPaths, ['out/result.txt', computationLogPath]);
      const genuine = manifest.entries.find((entry) => entry.relativePath === computationLogPath)!;
      assert(capture.evidenceArtifactIds.includes(genuine.artifact.id));
      const log = JSON.parse(retained.get(genuine.artifact.id)!.toString());
      const preserved = log.files.find((file: { path: string }) => file.path === collision);
      assert(preserved, 'colliding file remains in the authoritative log');
      assert.equal(retained.get(preserved.artifact.id)!.toString(), content);
      const review = await critiqueFiles(transfer, manifest, new AbortController().signal, critiqueBounds.encodedBytes);
      assert.deepEqual(
        review.commands.map((command) => command.command),
        ['python3 run.py']
      );
      assert.equal(review.omittedCommands, 0);
      assert.equal(review.commandEvidenceUnavailable, undefined);
      // #156 K4-4: with room for the other files and the command but not for bulk data as well, the command is
      // given and the bulk file (`out/`) is the one left out.
      const bulk = (path: string, bytes: number) => critiqueFileRank(path, bytes, false) === 3;
      const kept = review.files
        .filter((file) => !bulk(file.path, Buffer.byteLength(file.text)))
        .reduce((sum, file) => sum + encodedBytes(file), 0);
      const tight = await critiqueFiles(
        transfer,
        manifest,
        new AbortController().signal,
        kept + encodedBytes(review.commands[0])
      );
      assert.deepEqual(
        tight.commands.map((command) => command.command),
        ['python3 run.py']
      );
      assert(!tight.files.some((file) => file.path === 'out/result.txt'));
      assert(tight.omitted.length === 0 || tight.omitted.every((entry) => entry.path === 'out/result.txt'));
    });

test('delivery claims the public byte group before storing it and can retry the retained solve', async () => {
  const directory = await temporary();
  const binding = await writeCapture(directory, [{ path: 'evidence.bin', bytes: Buffer.alloc(1024, 1) }]);
  const { transfer, seen, beforeBatch } = discardingTransfer();
  Object.assign(transfer.store, { blobDirectory: async () => directory });
  const full = new ScratchAdmissionError({ reason: 'evidence_reserve', root: 'evidence', observed: 12, bound: 16 });
  await assert.rejects(
    deliver(directory, binding, transfer, 'openai', async () => {
      throw full;
    }),
    /let another solve finish, then resume\./
  );
  assert.equal(seen.uploads, 0);
  let held = 0;
  beforeBatch(async () => {
    assert.ok(held > 0);
  });
  const result = await deliver(directory, binding, transfer, 'openai', async (root, bytes) => {
    assert.equal(root, directory);
    assert.equal(held, 0);
    held = bytes;
    return {
      release: async () => {
        held = 0;
      },
    };
  });
  assert.ok(result.snapshotId);
  assert.ok(result.producedPaths.includes('evidence.bin'));
  assert.equal(held, 0);
});

test('a computation-free solve delivers its manifest without a scratch reservation', async () => {
  const directory = await temporary();
  const { transfer } = discardingTransfer();
  const result = await deliver(directory, null, transfer, 'openai', async () => {
    throw Error('unexpected disk reservation');
  });
  assert.ok(result.snapshotId);
  assert.deepEqual(result.producedPaths, []);
});

test('#148 P1: sandbox scratch and empty files stay out of the snapshot; produced paths are what it holds', async () => {
  const directory = await temporary();
  const binding = await writeCapture(directory, [
    { path: 'tmp/codex-bwrap-synthetic-mount-targets-1000/lock', bytes: Buffer.alloc(0) },
    { path: 'src/__pycache__/check.cpython-314.pyc', bytes: Buffer.from('bytecode') },
    { path: 'logs/run.jsonl', bytes: Buffer.alloc(0) },
    { path: 'src/check.py', bytes: Buffer.from('print("checked")\n') },
  ]);
  const { transfer, seen, keep } = discardingTransfer();
  keep();
  const capture = await deliver(directory, binding, transfer);
  assert.deepEqual(capture.producedPaths, ['src/check.py', computationLogPath]);
  // The log still accounts for every enumerated file (the contract's capture accounting); only the snapshot,
  // which the server lists and evidence paths are checked against, leaves the scratch out.
  const log = JSON.parse([...seen.kept].find(([label]) => label.endsWith(':log'))![1].toString());
  assert.equal(log.files.length, 4);
  const manifest = JSON.parse([...seen.kept].find(([label]) => label.startsWith('manifest:'))![1].toString());
  assert.deepEqual(
    manifest.entries.map((entry: { relativePath: string }) => entry.relativePath),
    ['src/check.py', computationLogPath]
  );
});

test('#148 P1: a cited scratch file stays research, and scratch is told by its own path, not its alias', async () => {
  const directory = await temporary();
  const binding = await writeCapture(directory, [
    { path: 'tmp/results.csv', bytes: Buffer.from('n,count\n1,2\n') },
    { path: 'witness.txt', bytes: Buffer.alloc(0) },
    // A host-bearing name is published under an alias (file-003); it is still scratch under tmp/.
    { path: `tmp${hostPath}/cache.bin`, bytes: Buffer.from('cache') },
    { path: 'src/check.py', bytes: Buffer.from('print(1)\n') },
  ]);
  const { transfer } = discardingTransfer();
  const capture = await deliver(directory, binding, transfer, 'openai', undefined, {
    cited: citedEvidencePaths({
      result: { findings: [{ evidencePaths: ['tmp/results.csv'] }], standingRecordResult: null },
    }),
  });
  assert.deepEqual(capture.producedPaths.sort(), [computationLogPath, 'src/check.py', 'tmp/results.csv'].sort());
  assert.deepEqual(
    [
      ...citedEvidencePaths({
        findings: [{ evidencePaths: ['a.txt'] }],
        standingRecordResult: { evidencePaths: ['b'] },
      }),
    ],
    ['b', 'a.txt']
  );
  // A compact solve's handed-off files are research too.
  assert.deepEqual(
    [...citedEvidencePaths({ files: [{ path: 'tmp/report.csv' }], result: { findings: [] } })],
    ['tmp/report.csv']
  );
});

test('#148 P1: a manifest an earlier build journaled is delivered again unchanged', async () => {
  const directory = await temporary();
  const binding = await writeCapture(directory, [
    { path: 'tmp/codex-bwrap-synthetic-mount-targets-1000/lock', bytes: Buffer.alloc(0) },
    { path: 'src/check.py', bytes: Buffer.from('print(1)\n') },
  ]);
  const clientExecutionId = randomUUID();
  const artifact = (bytes: number) => ({ id: randomUUID(), sha256: 'a'.repeat(64), byteLength: bytes });
  const earlier = snapshotManifestSchema.parse({
    entries: [
      { relativePath: 'src/check.py', artifact: artifact(9) },
      { relativePath: 'tmp/codex-bwrap-synthetic-mount-targets-1000/lock', artifact: artifact(0) },
    ],
  });
  const bytes = Buffer.from(canonicalTransportJson(earlier));
  const { transfer, seen, keep, journal } = discardingTransfer();
  journal(`manifest:${clientExecutionId}`, bytes);
  keep();
  const capture = await deliver(directory, binding, transfer, 'openai', undefined, { clientExecutionId });
  assert.deepEqual(seen.kept.get(`manifest:${clientExecutionId}`), bytes);
  assert.deepEqual(capture.producedPaths, ['src/check.py', 'tmp/codex-bwrap-synthetic-mount-targets-1000/lock']);
});

test('#148 P1: the scratch rule is the server’s', () => {
  for (const [file, bytes] of [
    ['tmp/codex-bwrap-synthetic-mount-targets-1000/lock', 0],
    ['tmp/xcrun_db', 1099],
    ['.tmp/session', 12],
    ['src/__pycache__/gen.cpython-314.pyc', 900],
    ['work/.pytest_cache/v/cache/nodeids', 40],
    ['proof/.lake/build/lib/Main.olean', 5000],
    ['scripts/node_modules/x/index.js', 10],
    ['.git/HEAD', 21],
    ['work/lock', 3],
    ['data/.DS_Store', 6148],
    ['logs/run.pid', 5],
    ['notes.md.swp', 4096],
    ['notes.md~', 10],
    ['legacy.pyo', 10],
    ['proof/base.fail.txt', 0],
  ] as const)
    assert.equal(isScratchRunFile(file, bytes), true, file);
  for (const [file, bytes] of [
    ['.coldharvest/computation-log.json', 812],
    ['work/tmp/table.csv', 100],
    ['proof/Main.lean', 400],
    ['Cargo.lock', 300],
    ['lake-manifest.json', 200],
    ['template/lockstep.md', 10],
    ['tmp', 4],
  ] as const)
    assert.equal(isScratchRunFile(file, bytes), false, file);
});
