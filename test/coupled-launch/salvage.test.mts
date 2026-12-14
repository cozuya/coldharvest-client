// #49 (#50 B08): a capture of thousands of distinct files is uploaded with the journal written per batch,
// not per file, against the real server. The files are synthetic; no provider is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { transportDigest, transportLimits } from '@coldharvest/contracts/go-v2';
import { withLaunchCoupled, type LaunchFixture } from '../helpers/launch-coupled.mts';
import { launchMutation } from '../../src/launch/service.ts';
import type { DispatchProof, UploadRequest } from '../../src/launch/transfer.ts';

/** A started `go` whose first task is dispatched: its dispatch owns the uploads below. */
async function dispatched(f: LaunchFixture) {
  const { session, transfer, workflow } = await f.start('go');
  let task = await session.task(workflow.tasks[0]!.id, f.signal);
  const input = await transfer.uploadJson(
    { label: `input:${task.id}`, taskId: task.id, purpose: 'input', scope: 'lease', value: { synthetic: 'input' } },
    f.signal
  );
  const leased = async () => {
    const authority = await session.authority(f.signal);
    return { workflowRevision: authority.workflowRevision, lease: authority.lease, taskRevision: task.revision };
  };
  const registered = await session.mutate(
    `input:${task.id}`,
    'registerInput',
    { taskId: task.id },
    async (key) => ({ ...launchMutation(key), ...(await leased()), artifact: input }),
    f.signal
  );
  task = registered.task;
  const clientExecutionId = randomUUID();
  const receipt = await session.mutate(
    `dispatch:${task.id}`,
    'dispatch',
    { taskId: task.id },
    async (key) => ({
      ...launchMutation(key),
      ...(await leased()),
      inputId: registered.inputId,
      clientExecutionId,
      profileSha256: workflow.tasks[0]!.profileSha256,
    }),
    f.signal
  );
  const proof: DispatchProof = {
    kind: 'dispatch',
    executionId: receipt.execution.executionId,
    dispatchId: receipt.execution.dispatchId,
    clientExecutionId,
  };
  const file = (label: string, bytes: Buffer, relativePath: string | null = null): UploadRequest => ({
    label,
    taskId: task.id,
    purpose: 'research_output',
    scope: proof,
    mediaType: 'application/octet-stream',
    relativePath,
    source: { bytes },
  });
  return { session, transfer, task, proof, file };
}
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const requests = (f: LaunchFixture, method: string, pattern: RegExp) =>
  f.exchanges.filter((exchange) => exchange.method === method && pattern.test(exchange.path)).length;

test('a batch registers each file once, survives lost replies and shares its records with the single-file path', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, file } = await dispatched(f);
    const before = (await session.entry()).uploads.length;
    // 600 files over three registration requests: distinct content, an empty file, two files with the same
    // bytes, and one of more than a chunk (which takes the single-file path, chunk by chunk).
    const contents = Array.from({ length: 600 }, (_, index) => Buffer.from(`synthetic file ${index}\n`));
    contents[7] = Buffer.alloc(0);
    contents[9] = contents[8]!;
    contents[300] = Buffer.alloc(transportLimits.chunkBytes + 5, 3);
    const batch = contents.map((bytes, index) => file(`file:${index}`, bytes, `out/${index}.txt`));
    // One file was already delivered by the single-file path; another began there and lost its
    // registration reply, so its own journaled request is the one that must be replayed.
    const alone = await transfer.upload(batch[5]!, f.signal);
    f.loseNext((e) => e.method === 'POST' && /\/v2\/artifacts$/.test(e.path) && e.status === 200);
    await assert.rejects(transfer.upload(batch[6]!, f.signal), /Synthetic lost response/);
    // The batch loses the reply to its second registration request and, later, to one finalization.
    let registrations = 0;
    f.loseNext((e) => /\/artifact-batches$/.test(e.path) && e.status === 200 && ++registrations === 2);
    await assert.rejects(transfer.uploadMany(batch, f.signal), /Synthetic lost response/);
    // A file of that unanswered batch, asked for alone: the batch's own request is replayed, and the file is
    // not registered a second time (the count of the service's uploads below would show it).
    const replayed = await transfer.upload(batch[400]!, f.signal);
    assert.equal((await session.entry()).operations.filter((v) => v.label === 'register:file:400').length, 0);
    let finalizations = 0;
    f.loseNext((e) => /\/finalize$/.test(e.path) && e.status === 200 && ++finalizations === 40);
    await assert.rejects(transfer.uploadMany(batch, f.signal), /Synthetic lost response/);
    const refs = await transfer.uploadMany(batch, f.signal);

    assert.deepEqual(
      refs.map((ref) => [ref.sha256, ref.byteLength]),
      contents.map((bytes) => [sha256(bytes), bytes.byteLength])
    );
    assert.deepEqual([refs[5], refs[400]], [alone, replayed]);
    assert.equal(new Set(refs.map((ref) => ref.id)).size, 600);
    // Every file was registered exactly once, whichever path and however many replies were lost: the
    // service holds one upload per label, all finalized, and each artifact's bytes.
    const uploads = await f
      .collection('uploads')
      .find({ executionId: { $ne: null } })
      .toArray();
    assert.equal(uploads.length, 600);
    assert.equal(
      uploads.every((upload: { finalizedAt: Date | null }) => upload.finalizedAt !== null),
      true
    );
    assert.equal(
      await f
        .collection('artifacts')
        .countDocuments({ _id: { $in: refs.map((ref) => ref.id) }, availability: 'centrally_available' }),
      600
    );
    assert.ok((await transfer.download(refs[300]!, f.signal)).equals(contents[300]!));
    assert.ok((await transfer.download(refs[599]!, f.signal)).equals(contents[599]!));
    // The journal: one record per file, all finalized, and three batch registrations beside the two
    // single-file ones (and the large file's). Only the four files that took the single-file path have a
    // journaled finalization.
    const entry = await session.entry();
    const mine = entry.uploads.slice(before);
    assert.deepEqual([mine.length, mine.every((upload) => upload.finalized)], [600, true]);
    const count = (operation: string) => entry.operations.filter((value) => value.operation === operation).length;
    assert.deepEqual(
      [count('registerArtifactBatch'), entry.operations.filter((v) => /^register:file:/.test(v.label)).length],
      [3, 3]
    );
    assert.equal(entry.operations.filter((v) => /^finalize:file:/.test(v.label)).length, 4);
    // Asked again, nothing is sent.
    const sent = f.exchanges.length;
    assert.deepEqual(await transfer.uploadMany(batch, f.signal), refs);
    assert.equal(f.exchanges.length, sent);
    // The same label with other bytes is refused, and nothing of that batch is registered.
    await assert.rejects(
      transfer.uploadMany([file('file:new', Buffer.from('new')), file('file:1', Buffer.from('other'))], f.signal),
      (error) => (error as { reason?: string }).reason === 'conflict'
    );
    assert.equal(await f.collection('uploads').countDocuments({ executionId: { $ne: null } }), 600);
    // Paths as long as the contract allows, in characters of three bytes: 200 such entries do not fit one
    // request, so they are registered by two.
    // (A path part holds at most 255 bytes: eleven parts of 85 such characters.)
    const long = (index: number) => `${Array.from({ length: 11 }, () => 'あ'.repeat(85)).join('/')}/${index}.txt`;
    const sentBatches = requests(f, 'POST', /\/artifact-batches$/);
    const wide = await transfer.uploadMany(
      Array.from({ length: 200 }, (_, index) => file(`wide:${index}`, Buffer.from(`wide ${index}`), long(index))),
      f.signal
    );
    assert.equal(new Set(wide.map((ref) => ref.id)).size, 200);
    assert.equal(requests(f, 'POST', /\/artifact-batches$/) - sentBatches, 2);
    assert.equal(
      await f.collection('uploads').countDocuments({ executionId: { $ne: null }, finalizedAt: { $ne: null } }),
      800
    );
    // The two paths at the same time, on the same files: which request registers a file is decided under
    // the journal's lock, so each file is still registered once, and both callers hold the same artifact.
    for (let round = 0; round < 5; round++) {
      const racing = Array.from({ length: 3 }, (_, index) =>
        file(`race:${round}:${index}`, Buffer.from(`race ${round} ${index}`))
      );
      const [first, last, many] = await Promise.all([
        transfer.upload(racing[0]!, f.signal),
        transfer.upload(racing[2]!, f.signal),
        transfer.uploadMany(racing, f.signal),
      ]);
      assert.deepEqual([many[0], many[2]], [first, last]);
    }
    assert.equal(
      await f.collection('uploads').countDocuments({ executionId: { $ne: null }, finalizedAt: { $ne: null } }),
      815
    );
    assert.equal(await f.collection('uploads').countDocuments({ executionId: { $ne: null } }), 815);
  });
});

// The bound is stated for the development host named in the diagnostic. What is left per file is the
// service's work: one chunk and one finalization, each a durable transaction (about 16 ms for the
// finalization, which the service orders per workflow). #50 B00 planned 60 seconds; that needs one
// finalization request for many files, which the go-v2.1 contract does not have.
const SCALE_FILES = 5000;
// Measured: about 141 s with this file alone, 179 s with the whole launch suite running beside it.
const SCALE_SECONDS = 300;
test('5,000 distinct small files are delivered within the stated bound', { timeout: 480000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, file } = await dispatched(f);
    const count = SCALE_FILES;
    const batch: UploadRequest[] = [];
    for (let index = 0; index < count; index++)
      batch.push(
        file(
          `file:${await transportDigest(`path-${index}`)}`,
          Buffer.from(`distinct ${index} ${'x'.repeat(index % 400)}`)
        )
      );
    const journal = (await session.entry()).operations.length;
    const started = performance.now();
    const refs = await transfer.uploadMany(batch, f.signal);
    const seconds = (performance.now() - started) / 1000;
    t.diagnostic(
      `salvage scale: ${count} files in ${seconds.toFixed(1)} s on ${os.cpus()[0]?.model ?? 'unknown CPU'} x${os.cpus().length}, ${os.platform()} ${os.release()}, Node ${process.version}; ` +
        `${requests(f, 'POST', /\/artifact-batches$/)} registration requests, ${(await session.entry()).operations.length - journal} journaled requests`
    );
    assert.equal(new Set(refs.map((ref) => ref.id)).size, count);
    assert.equal(
      await f.collection('uploads').countDocuments({ executionId: { $ne: null }, finalizedAt: { $ne: null } }),
      count
    );
    // Twenty registration requests, each journaled once; nothing else is journaled per file.
    assert.equal((await session.entry()).operations.length - journal, Math.ceil(count / 256));
    assert.ok(seconds < SCALE_SECONDS, `${seconds.toFixed(1)} s`);
  });
});

test('pending archive recovery keeps retained files batched under their original dispatch', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, file } = await dispatched(f);
    const files = Array.from({ length: 256 }, (_, index) =>
      file(`pending:${index}`, Buffer.from(`retained-${index}`), `out/${index}.txt`)
    );
    f.failBefore((exchange) => exchange.method === 'PUT');
    await assert.rejects(transfer.uploadMany(files, f.signal), /Synthetic interruption/);
    f.failBefore(null);
    const pending = (await session.entry()).uploads.filter((upload) => !upload.finalized);
    assert.equal(pending.length, 256);
    const update = t.mock.method(session.journal, 'update', session.journal.update.bind(session.journal));
    await transfer.resumePending(f.signal);
    assert(update.mock.callCount() < 80, `recovery made ${update.mock.callCount()} journal writes`);
    assert.equal(await f.collection('uploads').countDocuments({ executionId: { $ne: null } }), 256);
    assert.equal(await f.collection('uploads').countDocuments({ executionId: { $ne: null }, finalizedAt: null }), 0);
    assert((await session.entry()).uploads.every((upload) => upload.finalized));
    assert.equal(requests(f, 'POST', /\/artifact-batches$/), 1, 'the retained registration is not duplicated');
  });
});

for (const damage of ['missing', 'truncated', 'changed'] as const)
  test(`pending archive recovery isolates a ${damage} retained blob and delivers healthy files`, {
    timeout: 240000,
  }, async (t) => {
    await withLaunchCoupled(t, async (f) => {
      const { session, transfer, file } = await dispatched(f);
      const files = Array.from({ length: 4 }, (_, index) => file(`damaged:${index}`, Buffer.from(`retained-${index}`)));
      f.failBefore((exchange) => exchange.method === 'PUT');
      await assert.rejects(transfer.uploadMany(files, f.signal), /Synthetic interruption/);
      f.failBefore(null);
      const damaged = (await session.entry()).uploads.find((upload) => upload.label === 'damaged:0')!;
      const original = await fs.readFile(path.join(transfer.store.root, damaged.file));
      if (damage === 'missing') await fs.unlink(path.join(transfer.store.root, damaged.file));
      else
        await fs.writeFile(
          path.join(transfer.store.root, damaged.file),
          damage === 'truncated' ? original.subarray(0, 1) : Buffer.alloc(original.length, 120),
          { mode: 0o600 }
        );
      const failed = await transfer.resumePending(f.signal);
      assert.deepEqual(
        failed.map(({ label }) => label),
        ['damaged:0']
      );
      assert.equal(
        await f.collection('uploads').countDocuments({ executionId: { $ne: null }, finalizedAt: { $ne: null } }),
        3
      );
      assert.equal((await session.entry()).uploads.find((upload) => upload.id === damaged.id)!.finalized, false);
      await fs.writeFile(path.join(transfer.store.root, damaged.file), original, { mode: 0o600 });
      assert.deepEqual(await transfer.resumePending(f.signal), []);
      assert.equal(await f.collection('uploads').countDocuments({ executionId: { $ne: null }, finalizedAt: null }), 0);
    });
  });

test('pending archive recovery reconciles a lost batch finalize reply without its local blob', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, file } = await dispatched(f);
    const files = [
      file('lost-batch:0', Buffer.from('first retained file')),
      file('lost-batch:1', Buffer.from('second retained file')),
    ];
    f.loseNext((exchange) => exchange.path.endsWith('/finalize') && exchange.status === 200);
    await assert.rejects(transfer.uploadMany(files, f.signal), /Synthetic lost response/);
    const first = (await session.entry()).uploads.find((upload) => upload.label === 'lost-batch:0')!;
    assert.deepEqual([first.acknowledgedBytes, first.finalized], [0, false]);
    await fs.unlink(path.join(transfer.store.root, first.file));
    const puts = requests(f, 'PUT', /\/chunks\//);
    assert.deepEqual(await transfer.resumePending(f.signal), []);
    assert.equal(requests(f, 'PUT', /\/chunks\//), puts, 'centrally held bytes are not uploaded again');
    assert((await session.entry()).uploads.every((upload) => upload.finalized));
    assert.equal(await f.collection('uploads').countDocuments({ executionId: { $ne: null }, finalizedAt: null }), 0);
  });
});
