import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT } from '../../scripts/build.mts';
import { createSharedMongo, removeSharedMongo, type SharedMongo } from '../helpers/coupled-mongo.mts';
import { coupledServer } from '../helpers/coupled-server.mts';

let directory: string;
let mongo: SharedMongo;
let client: any;
let sentinel: any;
const children = new Map<ChildProcess, Promise<number | null>>();
// Run this file directly. The process owning Docker must survive terminal signals;
// a node --test file worker is terminated before its after hook can clean up.
if (process.env.NODE_TEST_CONTEXT) throw new Error('Run the lifecycle harness with pnpm test:coupled:harness.');
const controller = new AbortController();
const stop = () => controller.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.once('exit', () => {
  if (controller.signal.aborted) process.exitCode = 130;
});
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-harness-check-'));
  mongo = await createSharedMongo(directory, controller.signal);
  const { db } = await coupledServer();
  const target = db.localDatabaseTarget({ mongoPort: mongo.port, testInstance: mongo.token.slice(0, 12) });
  client = db.createTargetClient(target);
  sentinel = client.db(target.structured).collection('sentinel');
  await sentinel.insertOne({ _id: 'preserve', value: 'unrelated fixture' });
});
after(async () => {
  // Give owned runners their normal SIGTERM cleanup before removing the sentinel fixture.
  await Promise.all(
    [...children].map(async ([child, done]) => {
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      };
      kill('SIGTERM');
      const timer = setTimeout(() => kill('SIGKILL'), 15000);
      try {
        await done;
      } finally {
        clearTimeout(timer);
        kill('SIGKILL');
      }
    })
  );
  await client?.close();
  if (!mongo && directory) {
    try {
      mongo = JSON.parse(await fs.readFile(path.join(directory, 'mongo.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (mongo) await removeSharedMongo(mongo);
  if (directory) await fs.rm(directory, { recursive: true, force: true });
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
});
function launch(mode: string, runner: boolean | 'harness' = false) {
  const marker = path.join(directory, `${mode}.json`);
  const profile = path.join(directory, `${mode}-profile`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COLDHARVEST_TEST_RUN: directory,
    CH_TEST_LIFECYCLE_MODE: mode,
    CH_TEST_LIFECYCLE_MARKER: marker,
  };
  delete env.CH_TEST_HARNESS_INTERRUPT;
  if (runner === 'harness') env.CH_TEST_HARNESS_INTERRUPT = marker;
  if (runner) delete (env as NodeJS.ProcessEnv).COLDHARVEST_TEST_RUN;
  delete (env as NodeJS.ProcessEnv).NODE_TEST_CONTEXT;
  delete (env as NodeJS.ProcessEnv).NODE_TEST_WORKER_ID;
  const args =
    runner === 'harness'
      ? ['test/harness/coupled.test.mts']
      : runner
        ? ['scripts/test-coupled.mts', '--workers', '1', '--profile', profile, 'test/harness/lifecycle-fixture.mts']
        : ['--test', '--test-concurrency=1', 'test/harness/lifecycle-fixture.mts'];
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  child.stdout.on('data', (bytes) => {
    output += bytes;
  });
  child.stderr.on('data', (bytes) => {
    output += bytes;
  });
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      children.delete(child);
      resolve(code);
    });
  });
  children.set(child, done);
  return { child, done, marker, profile, output: () => output };
}
async function assertCaseClean(marker: string) {
  const receipt = JSON.parse(await fs.readFile(marker, 'utf8'));
  const names = (await client.db('admin').admin().listDatabases()).databases.map((entry: any) => entry.name);
  assert(
    receipt.databases.every((name: string) => !names.includes(name)),
    'both case databases were dropped'
  );
  await assert.rejects(fs.access(receipt.scratch), { code: 'ENOENT' });
  assert.equal((await sentinel.findOne({ _id: 'preserve' })).value, 'unrelated fixture');
  return receipt;
}

async function waitForMarker(run: ReturnType<typeof launch>) {
  const deadline = performance.now() + 30000;
  while (true) {
    controller.signal.throwIfAborted();
    try {
      return JSON.parse(await fs.readFile(run.marker, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      assert(
        run.child.exitCode === null && run.child.signalCode === null && performance.now() < deadline,
        run.output()
      );
      await delay(50);
    }
  }
}

if (process.env.CH_TEST_HARNESS_INTERRUPT) {
  test('active harness interruption fixture', { signal: controller.signal }, async () => {
    const run = launch('cancel-harness');
    const receipt = await waitForMarker(run);
    await fs.writeFile(process.env.CH_TEST_HARNESS_INTERRUPT!, JSON.stringify({ directory, mongo, ...receipt }));
    await run.done;
  });
} else {
  test('concurrent fixture processes isolate database pairs, HTTP ports, scratch and clocks', {
    signal: controller.signal,
    timeout: 30000,
  }, async () => {
    const one = launch('one'),
      two = launch('two');
    assert.equal(await one.done, 0, one.output());
    assert.equal(await two.done, 0, two.output());
    const a = await assertCaseClean(one.marker),
      b = await assertCaseClean(two.marker);
    assert.notEqual(a.databases[0], b.databases[0]);
    assert.notEqual(a.scratch, b.scratch);
    assert.notEqual(a.port, b.port);
    assert(a.clock - b.clock > 3500000, 'one worker’s virtual clock cannot advance another worker');
  });
  for (const mode of ['fail', 'timeout'])
    test(`case ${mode} drains work and removes only its owned resources`, {
      timeout: 30000,
      signal: controller.signal,
    }, async () => {
      const run = launch(mode);
      assert.equal(await run.done, 1, run.output());
      assert.match(run.output(), mode === 'fail' ? /Intentional fixture failure/ : /timed out/);
      await assertCaseClean(run.marker);
    });

  test('SIGTERM cleans an active runner without touching another fixture', {
    timeout: 40000,
    signal: controller.signal,
  }, async () => {
    const run = launch('cancel', true);
    await waitForMarker(run);
    run.child.kill('SIGTERM');
    assert.equal(await run.done, 130, run.output());
    const report = JSON.parse(await fs.readFile(path.join(run.profile, 'run.json'), 'utf8'));
    assert.equal(report.cleaned, true);
    assert.equal(report.cancelled, true);
    const { runCommand } = await coupledServer();
    assert.equal(await runCommand('docker', ['ps', '-aq', '--filter', `name=^/${report.container}$`]), '');
    assert.equal(
      await runCommand('docker', [
        'volume',
        'ls',
        '--format',
        '{{.Name}}',
        '--filter',
        `name=^${report.container}-data$`,
      ]),
      ''
    );
    const receipt = JSON.parse(await fs.readFile(run.marker, 'utf8'));
    await assert.rejects(fs.access(receipt.scratch), { code: 'ENOENT' });
    assert.equal((await sentinel.findOne({ _id: 'preserve' })).value, 'unrelated fixture');
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    test(`${signal} cleans the harness owner and its active fixture`, {
      timeout: 40000,
      signal: controller.signal,
    }, async () => {
      const run = launch(`harness-${signal}`, 'harness');
      const receipt = await waitForMarker(run);
      run.child.kill(signal);
      assert.equal(await run.done, 130, run.output());
      const { runCommand } = await coupledServer();
      assert.equal(await runCommand('docker', ['ps', '-aq', '--filter', `name=^/${receipt.mongo.container}$`]), '');
      assert.equal(
        await runCommand('docker', [
          'volume',
          'ls',
          '--format',
          '{{.Name}}',
          '--filter',
          `name=^${receipt.mongo.volume}$`,
        ]),
        ''
      );
      await assert.rejects(fs.access(receipt.directory), { code: 'ENOENT' });
      await assert.rejects(fs.access(receipt.scratch), { code: 'ENOENT' });
      assert.equal((await sentinel.findOne({ _id: 'preserve' })).value, 'unrelated fixture');
    });
}
