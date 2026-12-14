import { supportsNativeComputation } from '../src/providers/computation-platform.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { researchProfileFixtures, researchNextFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { nextReadiness, readinessProfiles } from '../scripts/next-readiness.mts';
import { digest } from '../src/providers/storage.ts';
import { nativeProfileFixture } from './helpers/native-profiles.mts';

async function fixture(t: { after: (fn: () => Promise<void>) => void }, apiOnly = false) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-next-readiness-'));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const native = await nativeProfileFixture({ scratch });
  native.scenario.catalog.push({
    model: 'synthetic-model-only',
    inputModalities: ['text'],
    supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
  });
  await native.save();
  const base: any = { format: 'coldharvest.local-models.v1', providers: {} };
  const policy: any = { format: 'coldharvest.local-models.v3', providers: {}, solve: { computation: {} } };
  for (const provider of ['openai', 'anthropic'] as const) {
    policy.providers[provider] = {};
    for (const mode of ['subscription', 'api_key'] as const) {
      const fixture = await researchProfileFixtures(provider, mode);
      const screen = fixture.workflow.plan.roleProfiles!.find((p) => p.role === 'novelty')!;
      const { provider: _provider, mode: _mode, ...model } = screen.model;
      policy.providers[provider][mode] =
        apiOnly && mode === 'subscription' ? null : { model, thinking: screen.thinking, limits: screen.limits };
      const { provider: _p, mode: _m, ...frontier } = fixture.workflow.plan.models[0]!;
      base.providers[provider] = frontier;
    }
    policy.solve.computation[provider] = { subscription: null };
  }
  const ref = (sha256: string) => ({ id: '00000000-0000-4000-8000-000000000001', sha256 });
  const input = path.join(scratch, 'policies.json');
  const save = async () => {
    const baseBytes = JSON.stringify(base);
    policy.baseModelPolicy = ref(digest(baseBytes));
    const modelBytes = JSON.stringify(policy);
    await fs.writeFile(path.join(scratch, 'base.json'), baseBytes, { mode: 0o600 });
    await fs.writeFile(path.join(scratch, 'models.json'), modelBytes, { mode: 0o600 });
    await fs.writeFile(
      input,
      JSON.stringify({
        modelsFile: path.join(scratch, 'models.json'),
        baseModelsFile: path.join(scratch, 'base.json'),
        modelPolicy: ref(digest(modelBytes)),
      }),
      { mode: 0o600 }
    );
  };
  await save();
  const state = path.join(scratch, 'readiness');
  const run = () =>
    nextReadiness(input, state, new AbortController().signal, {
      env: { PATH: process.env.PATH, HOME: scratch },
      binaries: { codex: path.join(native.bin, 'codex'), claude: path.join(native.bin, 'claude') },
    });
  return { scratch, native, base, policy, input, save, state, run };
}

test('next readiness covers every role/route without a thread, turn or provider request', async (t) => {
  const f = await fixture(t);
  const receipt = await f.run();
  assert.equal(receipt.checked.length, 20);
  assert.equal(receipt.checked.filter((r) => r.scope === 'native-metadata').length, 10);
  assert.equal(receipt.checked.filter((r) => r.scope === 'configuration-only').length, 10);
  assert.equal(receipt.checked.filter((r) => r.modelAvailability === 'catalog-confirmed').length, 5);
  assert.equal(receipt.inferenceRequests, 0);
  assert.equal(receipt.liveQualified, false);
  assert(receipt.checked.every((r) => /^[a-f0-9]{64}$/.test(r.controlsSha256)));
  const events = await f.native.audit();
  assert(events.some((e) => e.method === 'model/list'));
  assert(!events.some((e) => e.kind === 'dispatch' || ['thread/start', 'turn/start'].includes(e.method)));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.state, 'readiness.json'), 'utf8')), receipt);
  await assert.rejects(f.run(), { code: 'EEXIST' });
  assert.equal((await f.native.audit()).length, events.length);
});

test('API-only readiness validates controls without authentication or native launches', async (t) => {
  const f = await fixture(t, true);
  const receipt = await f.run();
  assert.equal(receipt.checked.length, 10);
  assert(receipt.checked.every((r) => r.version === null && r.modelAvailability === 'unverified'));
  assert.deepEqual(receipt.disabled, ['openai/subscription', 'anthropic/subscription']);
  assert.deepEqual(await f.native.audit(), []);
});

test('readiness rejects changed staged bytes and invalid API controls before any launch', async (t) => {
  const f = await fixture(t);
  await fs.appendFile(path.join(f.scratch, 'models.json'), ' ');
  await assert.rejects(f.run(), /Policy bytes do not match/);
  await f.save();
  f.policy.providers.anthropic.api_key.thinking = 'provider_default';
  await f.save();
  await assert.rejects(f.run(), { kind: 'unsupported_capability' });
  assert.deepEqual(await f.native.audit(), []);
  await assert.rejects(fs.access(f.state), { code: 'ENOENT' });
});

test('readiness records partial failure by role with observed harness version', async (t) => {
  const f = await fixture(t);
  f.native.scenario.catalog = f.native.scenario.catalog.filter((m: any) => m.model !== 'gpt-6-luna');
  await f.native.save();
  await assert.rejects(f.run(), { kind: 'unsupported_capability' });
  const failure = JSON.parse(await fs.readFile(path.join(f.state, 'readiness-failed.json'), 'utf8'));
  assert.equal(failure.checked.length, 1);
  assert.equal(failure.failed.role, 'novelty');
  assert.match(failure.failed.detail, /Codex.*0\.164\.0/);
  assert.equal(failure.inferenceRequests, 0);
  assert.equal(failure.liveQualified, false);
  assert(!(await f.native.audit()).some((e) => e.kind === 'dispatch'));
});

test('readiness takes computation only from the native solve policy', async (t) => {
  const f = await fixture(t);
  const next = await researchNextFixtures();
  const computation = next.solveProfile;
  assert.equal(computation.format, 'execution-profile-v2');
  if (computation.format !== 'execution-profile-v2') throw new Error('Expected v2 fixture');
  f.policy.solve.computation.openai.subscription = computation.computation;
  await f.save();
  if (!supportsNativeComputation()) {
    await assert.rejects(readinessProfiles(f.input), { kind: 'unsupported_capability' });
    assert.deepEqual(await f.native.audit(), []);
    return;
  }
  const prepared = await readinessProfiles(f.input);
  const enabled = prepared.profiles.filter((p) => p.format === 'execution-profile-v2' && p.computation);
  assert.equal(enabled.length, 1);
  assert.equal(enabled[0]!.role, 'solve');
  assert.equal(enabled[0]!.model.provider, 'openai');
  f.policy.solve.computation.anthropic.subscription = computation.computation;
  await f.save();
  const receipt = await f.run();
  assert.equal(receipt.checked.filter((r) => r.computation).length, 2);
  assert(
    !(await f.native.audit()).some((e) => e.kind === 'dispatch' || ['thread/start', 'turn/start'].includes(e.method))
  );
});

test('readiness preserves old 128-file policies and accepts new v4 256-file profiles', async (t) => {
  const f = await fixture(t);
  const next = await researchNextFixtures();
  assert.equal(next.solveProfile.format, 'execution-profile-v2');
  if (next.solveProfile.format !== 'execution-profile-v2') throw new Error('Expected v2');
  const computation = structuredClone(next.solveProfile.computation)!;
  f.policy.solve.computation.openai.subscription = computation;
  await f.save();
  if (!supportsNativeComputation()) {
    t.skip('native computation unavailable');
    return;
  }
  let prepared = await readinessProfiles(f.input);
  const solve = (profiles: typeof prepared.profiles) =>
    profiles.find((p) => p.role === 'solve' && p.model.provider === 'openai' && p.model.mode === 'subscription')!;
  assert.equal(solve(prepared.profiles).format, 'execution-profile-v2');
  assert.equal(computation.limits.maxFiles, 128);
  computation.limits.maxFiles = 256;
  await f.save();
  await assert.rejects(readinessProfiles(f.input));
  f.policy.format = 'coldharvest.local-models.v4';
  await f.save();
  prepared = await readinessProfiles(f.input);
  const updated = solve(prepared.profiles);
  assert.equal(updated.format, 'execution-profile-v3');
  assert.equal(updated.format === 'execution-profile-v3' && updated.computation?.limits.maxFiles, 256);
  // Issue 28 B05: the staged go-v1.6 policy maps to execution-profile-v4; only solves get 400 minutes.
  f.policy.format = 'coldharvest.local-models.v5';
  await f.save();
  prepared = await readinessProfiles(f.input);
  const compact = solve(prepared.profiles);
  assert.equal(compact.format, 'execution-profile-v4');
  assert.equal(compact.limits.deadlineMs, 24_000_000);
  for (const profile of prepared.profiles) {
    assert.equal(profile.format, 'execution-profile-v4');
    if (profile.role !== 'solve') assert(profile.limits.deadlineMs <= 5_400_000, profile.role);
  }
  assert.deepEqual(await f.native.audit(), []);
});
