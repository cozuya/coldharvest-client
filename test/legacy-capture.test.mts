import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { LegacyCaptureFixture } from './helpers/legacy-capture.mts';
import { anthropicEvents, openaiEvents, sse, streaming } from './fixtures/api-provider.mts';
import type { ExecutionRequest, ReturnedResearch } from '../src/providers/types.ts';

// #135: the synthetic archive fixture accepts research only from a capture that ended and named its model.
async function capture(
  t: { after(fn: () => unknown): void },
  provider: 'openai' | 'anthropic',
  change: (frames: any[], call: number) => any[],
  mode = 'success'
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-legacy-capture-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const shared = await researchFixtures();
  const output = structuredClone(shared.outputs.find((value) => value.kind === shared.task.kind)!);
  // The shared go-v1 task is used as supplied: it omits its profile, which go-v1 allows.
  const task = structuredClone(shared.task) as unknown as ExecutionRequest['task'];
  task.model.provider = provider;
  if ('problemVersionId' in output) task.problemVersionId = output.problemVersionId as string;
  const request = {
    executionId: shared.task.id,
    task,
    system: 'Synthetic system',
    user: 'Synthetic user',
  } as ExecutionRequest;
  const research = { result: output, files: [] } as unknown as ReturnedResearch;
  let calls = 0;
  const events = (call: number) =>
    provider === 'openai'
      ? openaiEvents(request, research, mode)
      : anthropicEvents(request, research, call ? 'success' : mode, call);
  const fixture = new LegacyCaptureFixture({
    root,
    response: async ({ submitted }) => {
      submitted();
      const call = calls++;
      return streaming(sse(change(events(call), call)));
    },
  });
  const prepared = await fixture.prepare(request, AbortSignal.timeout(10000));
  return Object.assign(await fixture.dispatch(prepared, AbortSignal.timeout(10000)), { calls });
}

for (const [name, change, failure] of [
  ['a complete capture naming the pinned model', (frames: any[]) => frames, null],
  [
    'a capture without its terminal frame',
    (frames: any[]) => frames.filter((f) => f.type !== 'response.completed'),
    'transport',
  ],
  [
    'a complete capture that never names the serving model',
    (frames: any[]) =>
      frames.map((frame) => (frame.response ? { ...frame, response: { ...frame.response, model: undefined } } : frame)),
    'model_rollback',
  ],
] as const)
  test(`#135: ${name} ${failure ? `fails as ${failure}, its research kept as evidence` : 'returns its research'}`, async (t) => {
    const outcome = await capture(t, 'openai', change);
    assert.equal(outcome.failure, failure);
    assert.equal(outcome.state, failure ? 'unknown' : 'returned');
    assert.ok(outcome.research, 'the captured answer is kept');
  });

test('#135: an Anthropic capture that opens with a ping still reads its model from message_start', async (t) => {
  const outcome = await capture(t, 'anthropic', (frames) => [{ type: 'ping' }, ...frames]);
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
  assert.equal(outcome.identity.effectiveModel, 'synthetic-model-only');
  assert.equal(outcome.identity.requestId, 'msg_fixture_0');
});

test('#135: a paused Anthropic response is continued only after it ended', async (t) => {
  const continued = await capture(t, 'anthropic', (frames) => frames, 'pause');
  assert.equal(continued.failure, null);
  assert.equal(continued.calls, 2);
  const cut = await capture(
    t,
    'anthropic',
    (frames, call) => (call ? frames : frames.filter((f) => f.type !== 'message_stop')),
    'pause'
  );
  assert.equal(cut.failure, 'transport');
  assert.equal(cut.calls, 1, 'an unfinished paused response sends no continuation');
});
