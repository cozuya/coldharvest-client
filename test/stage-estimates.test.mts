// go-v2.53 (#162): how long each part usually takes, read once per command and said only when the service lists it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { StageEstimate } from '@coldharvest/contracts/go-v2';
import { overallEstimate, overallEstimateWords, runParts, stageEstimateReader } from '../src/launch/stage-estimates.ts';

const minute = 60_000;
const estimate = (
  part: string,
  medianMin: number,
  p80Min: number,
  configuration: StageEstimate['configuration'] = null
) =>
  ({
    part,
    configuration,
    samples: 12,
    censored: 1,
    medianMs: medianMin * minute,
    p80Ms: p80Min * minute,
  }) as StageEstimate;
const receipt = 'a'.repeat(43);

test('the estimates are read at most once, and a configuration’s own figure comes before the pooled one', async () => {
  const calls: unknown[][] = [];
  const service = {
    async call(...args: unknown[]) {
      calls.push(args);
      return {
        protocol: 'go-v2',
        estimates: [
          estimate('solve', 28, 50),
          estimate('solve', 53, 90, { provider: 'anthropic', model: 'claude-opus-5-5' }),
          estimate('verify', 0.5, 2),
        ],
      };
    },
  };
  const reader = stageEstimateReader(service as never, receipt, new AbortController().signal);
  assert.equal(await reader.line('solve'), 'This part takes on average 28 min, and on the slower end, 50 min.');
  assert.equal(
    await reader.line('solve', { provider: 'anthropic', model: 'claude-opus-5-5' }),
    'This part takes on average 53 min, and on the slower end, 1 h 30 min.'
  );
  assert.equal(
    await reader.line('solve', { provider: 'openai', model: 'gpt-6.3-astra' }),
    'This part takes on average 28 min, and on the slower end, 50 min.'
  );
  assert.equal(await reader.line('verify'), 'This part takes on average 30 s, and on the slower end, 2 min.');
  // A part the service does not list (too few samples) is not mentioned.
  assert.equal(await reader.line('publish'), null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], 'readStageEstimates');
});

test('a failed, slow or unauthenticated read leaves the command without estimates and does not stop it', async () => {
  const failing = { call: async () => Promise.reject(new Error('NOT_FOUND')) };
  assert.equal(await stageEstimateReader(failing as never, receipt, new AbortController().signal).line('solve'), null);
  let called = false;
  const unused = {
    call: async () => {
      called = true;
      return { protocol: 'go-v2', estimates: [] };
    },
  };
  assert.equal(await stageEstimateReader(unused as never, null, new AbortController().signal).line('solve'), null);
  assert.equal(called, false);
  // A service that never answers is given up on at the read's deadline.
  const hanging = {
    call: (...args: unknown[]) =>
      new Promise((_, reject) => {
        const signal = args[4] as AbortSignal;
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  };
  const before = Date.now();
  assert.equal(await stageEstimateReader(hanging as never, receipt, new AbortController().signal).line('solve'), null);
  assert.ok(Date.now() - before < 10_000);
});

test('the whole run’s range is the sum of its parts, and nothing when any part is missing', () => {
  const all = [
    estimate('scout', 15, 30),
    estimate('novelty', 1, 2),
    estimate('solve_preparation', 6, 18),
    estimate('solve', 28, 50),
    estimate('critique', 12, 16),
  ];
  const run = overallEstimate(
    all,
    runParts.map((part) => ({ part }))
  );
  assert.deepEqual(run, { medianMs: 47 * minute, p80Ms: 86 * minute });
  assert.equal(overallEstimateWords(run!), 'The whole run takes on average 47 min, and on the slower end, 1 h 26 min.');
  const go = overallEstimate(
    all,
    ['scout', ...runParts].map((part) => ({ part }))
  );
  assert.deepEqual(go, { medianMs: 62 * minute, p80Ms: 116 * minute });
  assert.equal(
    overallEstimate(
      all.slice(1),
      ['scout', ...runParts].map((part) => ({ part }))
    ),
    null
  );
  assert.equal(overallEstimate(all, []), null);
});
