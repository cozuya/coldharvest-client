// #49 streamed evidence (#50 B08), the measurement: the memory a delivery needs does not grow with the
// capture. It writes and reads a 2 GiB capture, so it is not part of `pnpm test`: run it with
// `pnpm test:scale` (a scratch directory with 3 GiB free; set TMPDIR when the default one is a small tmpfs).
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const scratch: string[] = [];
const temporary = async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-capture-'));
  scratch.push(directory);
  return directory;
};
afterEach(async () => {
  for (const directory of scratch.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});
const MiB = 1024 * 1024;
const HEAP = ['--max-old-space-size=64', '--max-semi-space-size=8'];
// #50 B00: peak memory for a 16 MiB capture and for a 2 GiB one may differ by at most 64 MiB. The large
// capture is 511 files of 4 MiB: the most a snapshot holds (2 GiB with its computation log). Each is
// measured in a process of its own, as its peak resident size.
test('delivery memory does not grow with the capture: 16 MiB against 2 GiB', { timeout: 900000 }, async (t) => {
  interface Measured {
    maxRssBytes: number;
    files: number;
    deliveredBytes: number;
    largestBatchBytes: number;
    seconds: number;
  }
  const run = async (count: number): Promise<Measured> => {
    const directory = await temporary();
    const started = performance.now();
    const script = path.join(import.meta.dirname, '..', 'helpers', 'capture-fixture.mts');
    const child = async (flags: string[], ...args: string[]) =>
      (await promisify(execFile)(process.execPath, [...flags, script, ...args], { maxBuffer: MiB })).stdout;
    const binding = JSON.parse(await child([], 'write', directory, String(count), String(4 * MiB)));
    // The delivery runs under a fixed, small JavaScript heap. A delivery that needed memory in proportion
    // to its capture could not finish there; and garbage that is merely waiting for a collection (each
    // file is some megabytes of short-lived text) is not counted as need.
    const stdout = await child(HEAP, 'deliver', directory, binding.recordSha256);
    await fs.rm(directory, { recursive: true, force: true });
    return { ...JSON.parse(stdout), seconds: (performance.now() - started) / 1000 };
  };
  const small = await run(4);
  const large = await run(511);
  t.diagnostic(
    `capture memory: 16 MiB peak ${(small.maxRssBytes / MiB).toFixed(0)} MiB, 2 GiB peak ${(large.maxRssBytes / MiB).toFixed(0)} MiB ` +
      `(${large.seconds.toFixed(0)} s), largest group ${(large.largestBatchBytes / MiB).toFixed(0)} MiB`
  );
  assert.deepEqual([small.files, large.files], [4 + 1, 511 + 1]);
  assert.deepEqual([small.deliveredBytes > 16 * MiB, large.deliveredBytes > 2044 * MiB], [true, true]);
  assert.ok(large.maxRssBytes - small.maxRssBytes <= 64 * MiB);
});
