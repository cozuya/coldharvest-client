import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { researchProfileFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { prepareScreenSmoke } from '../scripts/prepare-screen-smoke.mts';
import { digest, validateRequest } from '../src/providers/storage.ts';

test('offline smoke preparation binds real-format staging receipts and refuses changed files/routes/reuse', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-smoke-preparation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { profile } = await researchProfileFixtures('openai', 'subscription');
  const promptPolicy = { id: randomUUID(), sha256: '' };
  const prompt = JSON.stringify({
    format: 'coldharvest.prior-resolution.v1',
    instructions: 'SYNTHETIC_PRIVATE_SCREEN_INSTRUCTIONS',
    knownPartialResults: [],
  });
  promptPolicy.sha256 = digest(prompt);
  const models = JSON.stringify({
    format: 'coldharvest.local-models.v2',
    revision: 'synthetic-staged',
    noveltyPrompt: promptPolicy,
    providers: {
      openai: {
        subscription: {
          model: {
            modelId: profile.model.modelId,
            effort: profile.model.effort,
            capabilities: profile.model.capabilities,
          },
          limits: profile.limits,
          thinking: profile.thinking,
        },
        api_key: null,
      },
      anthropic: { subscription: null, api_key: null },
    },
  });
  const input = {
    modelsFile: path.join(root, 'models.json'),
    noveltyFile: path.join(root, 'novelty.json'),
    modelPolicy: { id: randomUUID(), sha256: digest(models) },
    promptPolicy,
  };
  const receiptFile = path.join(root, 'policies.json'),
    output = path.join(root, 'request.json');
  for (const [file, body] of [
    [input.modelsFile, models],
    [input.noveltyFile, prompt],
    [receiptFile, JSON.stringify(input)],
  ])
    await fs.writeFile(file!, body!, { mode: 0o600 });
  const receipt = await prepareScreenSmoke(receiptFile, output);
  assert.equal(receipt.inferenceRequests, 0);
  assert.equal(receipt.standalone, true);
  const request = validateRequest(JSON.parse(await fs.readFile(output, 'utf8')));
  assert.deepEqual(request.task.profile!.modelPolicy, input.modelPolicy);
  assert.deepEqual(request.task.profile!.promptPolicy, promptPolicy);
  assert.equal(request.task.profile!.revision, 'synthetic-staged:novelty');
  assert(request.system.startsWith('SYNTHETIC_PRIVATE_SCREEN_INSTRUCTIONS'));
  assert(!request.system.includes('Problem 17'));
  assert.equal((await fs.stat(output)).mode & 0o777, 0o600);
  await assert.rejects(prepareScreenSmoke(receiptFile, output));
  await fs.appendFile(input.modelsFile, '\n');
  await assert.rejects(prepareScreenSmoke(receiptFile, path.join(root, 'tampered.json')), /staging receipts/);
  const changed = JSON.parse(models);
  changed.providers.anthropic.subscription = changed.providers.openai.subscription;
  const content = JSON.stringify(changed);
  input.modelPolicy.sha256 = digest(content);
  await fs.writeFile(input.modelsFile, content, { mode: 0o600 });
  await fs.writeFile(receiptFile, JSON.stringify(input), { mode: 0o600 });
  await assert.rejects(prepareScreenSmoke(receiptFile, path.join(root, 'dual.json')), /OpenAI-only/);
});
