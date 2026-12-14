import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { researchReliabilityFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { canonicalTransportJson, runtimeCapabilityInput } from '@coldharvest/contracts/go-v1';
import {
  probeRuntimeCapabilities,
  prepareRuntimeCapabilities,
  restoreRuntimeUser,
} from '../src/providers/runtime-capabilities.ts';
import { digest, privateInputTexts } from '../src/providers/storage.ts';
import type { ExecutionRequest } from '../src/providers/types.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-python-'));
  roots.push(root);
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin, { mode: 0o700 });
  const profile = await researchReliabilityFixtures();
  const request: ExecutionRequest = {
    executionId: randomUUID(),
    task: structuredClone(profile.solving.tasks[0]!),
    system: 'SYNTHETIC exact private instruction',
    user: 'SYNTHETIC exact task context',
  };
  return { root, bin, request };
}
const signal = () => new AbortController().signal;

test('bounded executable probes report python3-only and absent Python without inheriting startup secrets', async () => {
  const f = await fixture();
  await fs.writeFile(
    path.join(f.bin, 'python3'),
    `#!${process.execPath}\nif(process.argv.slice(2).join(' ') !== '--version' || process.env.OPENAI_API_KEY || process.env.PYTHONSTARTUP) process.exit(2); process.stdout.write('Python 3.13.0\\n');`,
    { mode: 0o700 }
  );
  const env = { PATH: f.bin, OPENAI_API_KEY: 'synthetic-secret', PYTHONSTARTUP: 'synthetic-startup' };
  const found = await probeRuntimeCapabilities(f.root, env, signal());
  assert.deepEqual(found.pythonCommands, ['python3']);
  assert.equal(found.preferredPython, 'python3');
  assert.equal(found.provenance, 'client_probe');
  assert.equal(env.PYTHONSTARTUP, 'synthetic-startup');
  const absent = await probeRuntimeCapabilities(f.root, { PATH: '' }, signal());
  assert.deepEqual(absent.pythonCommands, []);
  assert.equal(absent.preferredPython, null);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(probeRuntimeCapabilities(f.root, env, controller.signal), { name: 'AbortError' });
});

test('preparation reuses one observed timestamp and acknowledged retries restore exact user bytes without reprobe', async () => {
  const f = await fixture();
  const prepared = await prepareRuntimeCapabilities(f.request, f.root, { PATH: '' }, signal());
  const probe = await fs.readFile(path.join(f.root, 'runtime-capabilities.json'));
  assert.equal(prepared.request.system, f.request.system);
  assert(privateInputTexts(prepared.request).includes(f.request.user));
  assert(privateInputTexts(prepared.request).includes(prepared.request.user));
  assert.equal(prepared.request.user, f.request.user + '\n\n' + runtimeCapabilityInput(prepared.runtimeCapabilities!));
  assert.deepEqual(await prepareRuntimeCapabilities(f.request, f.root, { PATH: f.bin }, signal()), prepared);
  assert.deepEqual(await fs.readFile(path.join(f.root, 'runtime-capabilities.json')), probe);
  const input = canonicalTransportJson({
    adapter: f.request.task.model.provider === 'openai' ? 'codex-app-server' : 'claude-print',
    model: f.request.task.model.modelId,
    effort: f.request.task.model.effort,
    profile: f.request.task.profile,
    system: f.request.system,
    user: prepared.request.user,
  });
  const retry = {
    ...f.request,
    executionId: randomUUID(),
    task: {
      ...f.request.task,
      state: 'ready',
      acceptedInput: {
        inputId: randomUUID(),
        acceptedAt: '2026-11-01T12:00:00.000Z',
        artifact: { id: randomUUID(), sha256: digest(input), byteLength: Buffer.byteLength(input) },
      },
    },
  } as ExecutionRequest;
  const restored = restoreRuntimeUser(retry, input);
  const newRoot = path.join(f.root, 'retry');
  await fs.mkdir(newRoot, { mode: 0o700 });
  const recovered = await prepareRuntimeCapabilities(restored, newRoot, { PATH: f.bin }, signal());
  assert.equal(recovered.request.user, prepared.request.user);
  assert.deepEqual(recovered.runtimeCapabilities, prepared.runtimeCapabilities);
  assert.deepEqual(await fs.readdir(newRoot), [], 'acknowledged preparation never probes or writes a new observation');
  for (const change of [{ system: 'changed' }, { user: 'changed' }, { profile: null }])
    assert.throws(() => restoreRuntimeUser(retry, canonicalTransportJson({ ...JSON.parse(input), ...change })), {
      kind: 'unsupported_capability',
    });
  const oldInput = canonicalTransportJson({ ...JSON.parse(input), user: f.request.user });
  const old = await prepareRuntimeCapabilities(restoreRuntimeUser(retry, oldInput), newRoot, { PATH: f.bin }, signal());
  assert.equal(old.request.user, f.request.user);
  assert.equal(old.runtimeCapabilities, undefined);
  assert.deepEqual(await fs.readdir(newRoot), []);
});

test('failed or noisy interpreter probes never advertise an interpreter', { timeout: 10_000 }, async () => {
  const f = await fixture();
  await fs.writeFile(
    path.join(f.bin, 'python3'),
    `#!${process.execPath}\nprocess.stdout.write('Python 3.13.0');process.exitCode=1;`,
    { mode: 0o700 }
  );
  await fs.writeFile(path.join(f.bin, 'python'), `#!${process.execPath}\nprocess.stdout.write('x'.repeat(8192));`, {
    mode: 0o700,
  });
  assert.deepEqual((await probeRuntimeCapabilities(f.root, { PATH: f.bin }, signal())).pythonCommands, []);
});
