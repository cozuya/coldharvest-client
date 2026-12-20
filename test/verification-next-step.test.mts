import assert from 'node:assert/strict';
import test from 'node:test';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import { verifiedNextStep } from '../src/launch/verification-delivery.ts';

// Only what the step reads.
const entry = (noveltyCheck: unknown[]) =>
  ({ solves: [], eligibleResultId: null, verified: null, noveltyCheck }) as unknown as NoveltyIndexEntry;

test('a passed check suggests the novelty check only when the service holds none for the attempt', () => {
  assert.equal(verifiedNextStep(entry([])), 'novelty');
  // The owner's CH-220193: a novelty check that found no earlier record is not suggested again; neither is one that
  // found one.
  for (const verdict of ['no_prior_found', 'prior_found', 'inconclusive'])
    assert.equal(verifiedNextStep(entry([{ id: 'n1', verdict }])), null, verdict);
});

test('#192 W8f: a passed check of a supplied formalization leads on as a drafted one does', () => {
  const supplied = { ...entry([]), verified: [{ status: 'passed', formalizer: null }] } as unknown as NoveltyIndexEntry;
  assert.equal(verifiedNextStep(supplied), 'novelty');
});

test('#179 (owner decision): a passed check never suggests publishing, which is for administrators', () => {
  // An entry publish could take (an eligible passed result with a clear novelty check) suggests nothing further.
  const publishable = {
    ...entry([{ id: 'n1', verdict: 'no_prior_found' }]),
    eligibleResultId: 'r1',
    verified: [{ status: 'passed', formalizer: 'openai' }],
  } as unknown as NoveltyIndexEntry;
  assert.equal(verifiedNextStep(publishable), null);
});
