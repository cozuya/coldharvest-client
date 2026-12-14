import { profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { allocatedScratchBytes } from '../src/providers/computation.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, link, stat, truncate } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reserveScratchSpace, ScratchAdmissionError } from '../src/providers/scratch-space.ts';
import { crossingLines } from '../src/launch/history.ts';

const noCopy = { directory: 'scratch', capture: 0, runtimeCopy: 0 };
const sample = (bytes: number) => ({ bytes, files: 1, complete: true, bounded: false });
test('a roomy scratch volume keeps the pinned limit and two local lanes share scarce space', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-scratch-space-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  let available = 1000;
  const inspect = async () => ({ device: '42', available });
  const lane = (pinned: number) =>
    reserveScratchSpace(registry, { research: 'scratch', runtime: 'same-device' }, pinned, noCopy, inspect, 100);
  const roomy = await lane(80);
  assert.equal(await roomy.check(sample(80)), undefined);
  await roomy.release();
  available = 140;
  const [first, second] = await Promise.all([lane(80), lane(80)]);
  for (const active of [first, second]) {
    assert.equal(await active.check(sample(20)), undefined);
    assert.deepEqual(await active.check(sample(21)), {
      reason: 'volume_allowance',
      root: 'combined',
      observed: 21,
      bound: 20,
    });
  }
  await assert.rejects(lane(80), ScratchAdmissionError);
  available = 99;
  const stop = await first.check(sample(1));
  assert.deepEqual(stop, { reason: 'host_reserve', root: 'combined', observed: 99, bound: 100 });
  assert.match(
    crossingLines([], profileFixture('solve', 'subscription'), undefined, stop)[0]!,
    /99 B free.*host reserve of 100 B/
  );
  assert.equal(await first.check(sample(1), true), undefined);
  await Promise.all([first.release(), second.release()]);
  available = 140;
  const old = await lane(2);
  assert.equal(await old.check(sample(2)), undefined);
  await old.release();
});

test('runtime and research roots on different volumes use their respective free-space readings', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-scratch-mounts-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  const space = await reserveScratchSpace(
    registry,
    { research: 'work', runtime: 'tmp' },
    80,
    { ...noCopy, directory: 'work' },
    async (dir) => ({ device: dir, available: dir === 'work' ? 1000 : 110 }),
    100
  );
  const observed = {
    ...sample(80),
    diagnostics: {
      files: 2,
      bytes: 80,
      roots: [
        { root: 'research' as const, files: 1, bytes: 74 },
        { root: 'runtime' as const, files: 1, bytes: 6 },
      ],
      types: [],
      directories: [],
      samples: [],
    },
  };
  assert.deepEqual(await space.check(observed), { reason: 'volume_allowance', root: 'runtime', bound: 5, observed: 6 });
  await space.release();
});

test('admission deducts only the unconsumed part of a live reservation', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ch-active-grant-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  // MiB-sized units for a small fixture. Its free-space readings already exclude the first writer.
  let free = 20;
  const inspect = async () => ({ device: '7', available: free, exclusiveBlocks: true });
  let written = 7;
  const occupied = async (dirs: readonly string[]) => (dirs.includes('first') ? written : 0);
  const first = await reserveScratchSpace(directory, { research: 'first' }, 8, noCopy, inspect, 1, occupied);
  free = 13;
  written = 0; // A separate writer used these blocks. The new lane must protect the first one's full grant.
  const external = await reserveScratchSpace(directory, { research: 'external' }, 8, noCopy, inspect, 1, occupied);
  assert.equal((await external.check(sample(5)))?.bound, 4);
  await external.release();
  await first.release();
  free = 20;
  const resumedFirst = await reserveScratchSpace(directory, { research: 'first' }, 8, noCopy, inspect, 1, occupied);
  free = 13;
  written = 7;
  const second = await reserveScratchSpace(directory, { research: 'second' }, 8, noCopy, inspect, 1, occupied);
  assert.equal(await second.check(sample(6)), undefined);
  assert.equal((await second.check(sample(7)))?.bound, 6);
  free = 20; // Deleting the seven units cannot create a third eight-unit grant.
  written = 0;
  const third = await reserveScratchSpace(directory, { research: 'third' }, 8, noCopy, inspect, 1, occupied);
  assert.equal((await third.check(sample(6)))?.bound, 5);
  await resumedFirst.release();
  free = 9; // The retired lane also left permanent evidence.
  await assert.rejects(
    reserveScratchSpace(directory, { research: 'fourth' }, 8, noCopy, inspect, 1, occupied),
    ScratchAdmissionError
  );
  await Promise.all([third.release(), second.release()]);
});

test('concurrent grants back both capture and retirement on their evidence device', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-evidence-space-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  let free = 18;
  const inspect = async (dir: string) => ({ device: dir, available: dir === 'scratch' ? 100 : free });
  const evidence = { directory: 'evidence', capture: 2, runtimeCopy: 2 };
  const lane = () =>
    reserveScratchSpace(registry, { research: 'scratch', runtime: 'scratch' }, 8, evidence, inspect, 1);
  const lanes = await Promise.all([lane(), lane(), lane(), lane()]);
  await assert.rejects(lane(), (e) => e instanceof ScratchAdmissionError && e.stop.root === 'evidence');
  free = 4;
  assert.equal((await lanes[0]!.check(sample(1)))?.reason, 'evidence_reserve');
  await Promise.all(lanes.map((l) => l.release()));
  free = 18;
  const same = () =>
    reserveScratchSpace(registry, { research: 'evidence' }, 8, { ...evidence, runtimeCopy: 0 }, inspect, 1);
  const first = await same();
  const second = await same();
  assert.equal((await second.check(sample(6)))?.bound, 5);
  await Promise.all([first.release(), second.release()]);
});

test('an inaccessible recycled pid cannot keep a stale grant alive', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-recycled-grant-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  const lane = () =>
    reserveScratchSpace(registry, { research: 'scratch' }, 8, noCopy, async () => ({ device: 'd', available: 3 }), 1);
  const first = await lane();
  const file = path.join(registry, 'account.json');
  const ledger = JSON.parse(await readFile(file, 'utf8'));
  ledger.grants[0].owner = 'previous boot:0';
  await writeFile(file, JSON.stringify(ledger));
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, signal: number | string) => {
    if (signal === 0 && pid === process.pid) throw Object.assign(new Error(), { code: 'EPERM' });
    return kill(pid, signal as NodeJS.Signals);
  });
  const second = await lane();
  assert.equal(JSON.parse(await readFile(file, 'utf8')).grants.length, 1);
  await Promise.all([first.release(), second.release()]);
});

test('occupancy credit keeps measured blocks across an incomplete walk and excludes shared and sparse bytes', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ch-allocated-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'file');
  await writeFile(file, Buffer.alloc(8192));
  const shared = path.join(directory, 'linked');
  await writeFile(shared, Buffer.alloc(4096));
  await link(shared, shared + '-again');
  const sparse = path.join(directory, 'sparse');
  await writeFile(sparse, '');
  await truncate(sparse, 2 ** 20);
  const info = await stat(file);
  const hole = await stat(sparse);
  const expected = Math.min(info.size, info.blocks * 512) + Math.min(hole.size, hole.blocks * 512);
  assert.equal(await allocatedScratchBytes([directory, path.join(directory, 'vanished')], String(info.dev)), expected);
});

test('delivery protects blob and staging volumes while a second solve is admitted', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-delivery-volume-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  const inspect = async (root: string) => ({ device: root === 'stage' ? 'stage' : 'blobs', available: 16 });
  const grant = await reserveScratchSpace(
    registry,
    {},
    0,
    { directory: 'blobs', capture: 10, runtimeCopy: 0, staging: { directory: 'stage', bytes: 6 } },
    inspect,
    2
  );
  const peer = await reserveScratchSpace(
    registry,
    { research: 'scratch' },
    8,
    { directory: 'blobs', capture: 2, runtimeCopy: 0 },
    inspect,
    2
  );
  assert.equal(peer.workspaceAllowance, 2);
  await assert.rejects(
    reserveScratchSpace(registry, {}, 0, { directory: 'stage', capture: 9, runtimeCopy: 0 }, inspect, 2),
    ScratchAdmissionError
  );
  await Promise.all([peer.release(), grant.release()]);
});

test('shared extents cannot contribute occupancy credit on an unknown filesystem', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-shared-extents-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  let free = 20;
  const inspect = async () => ({ device: 'cow', available: free, exclusiveBlocks: false });
  const occupied = async () => {
    throw Error('shared block counts cannot establish exclusive usage');
  };
  const first = await reserveScratchSpace(registry, { research: 'one' }, 8, noCopy, inspect, 1, occupied);
  free = 13;
  const second = await reserveScratchSpace(registry, { research: 'two' }, 8, noCopy, inspect, 1, occupied);
  assert.equal(second.workspaceAllowance, 4);
  await Promise.all([first.release(), second.release()]);
});

test('after a solve departs its delivery can use headroom backed by a running peer’s exclusive blocks', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-completed-peer-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  let free = 30;
  const inspect = async () => ({ device: 'disk', available: free, exclusiveBlocks: true });
  const occupied = async (dirs: readonly string[]) => (dirs.includes('running') ? 8 : 0);
  const admission = (name: string) =>
    reserveScratchSpace(registry, { research: name }, 8, { ...noCopy, capture: 4 }, inspect, 1, occupied);
  const finished = await admission('finished');
  const running = await admission('running');
  free = 12; // Both workspaces used eight units, and the finished lane retained two capture units.
  await finished.release();
  const upload = (bytes: number) =>
    reserveScratchSpace(registry, {}, 0, { ...noCopy, capture: bytes }, inspect, 1, occupied);
  const delivery = await upload(2);
  await delivery.release();
  free = 10; // Delivered bytes and completed scratch remain on disk across successive writes.
  await assert.rejects(upload(6), ScratchAdmissionError);
  const next = await upload(5);
  await next.release();
  await running.release();
});

test('two volumes sharing free space reserve one allowance and both are monitored', async (t) => {
  const registry = await mkdtemp(path.join(os.tmpdir(), 'ch-shared-pool-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  let runtimeFree = 140;
  let scratchDevice = 'state';
  const inspect = async (dir: string) => ({
    device: dir === 'scratch' ? scratchDevice : dir === 'evidence' ? 'state' : dir,
    pool: 'shared',
    available: dir === 'runtime' ? runtimeFree : 200,
  });
  const lane = () =>
    reserveScratchSpace(
      registry,
      { research: 'scratch', runtime: 'runtime' },
      80,
      { ...noCopy, directory: 'evidence' },
      inspect,
      100
    );
  const first = await lane();
  const second = await lane();
  assert.equal(first.sharedRuntime, true);
  assert.equal(first.workspaceAllowance, 20);
  assert.equal(second.runtimeAllowance, 20);
  await assert.rejects(lane(), ScratchAdmissionError);
  scratchDevice = 'remounted';
  await assert.rejects(first.check(sample(0)), /Scratch volume changed/);
  scratchDevice = 'state';
  runtimeFree = 99;
  assert.deepEqual(await first.check(sample(0)), { reason: 'host_reserve', root: 'runtime', observed: 99, bound: 100 });
  await Promise.all([first.release(), second.release()]);
});
