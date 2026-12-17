import assert from 'node:assert/strict';
import test from 'node:test';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import { verifiedNextStep } from '../src/launch/verification-delivery.ts';

// Only what the step reads: no solve eligible to publish, so publish is never the step here.
const entry = (noveltyCheck: unknown[]) =>
  ({ solves: [], eligibleResultId: null, verified: null, noveltyCheck }) as unknown as NoveltyIndexEntry;

test('a passed check suggests the novelty check only when the service holds none for the attempt', () => {
  assert.equal(verifiedNextStep(entry([]), false), 'novelty');
  assert.equal(verifiedNextStep(entry([]), true), 'novelty');
  // The owner's CH-220193: a novelty check that found no earlier record is not suggested again; neither is one that
  // found one.
  for (const verdict of ['no_prior_found', 'prior_found', 'inconclusive'])
    assert.equal(verifiedNextStep(entry([{ id: 'n1', verdict }]), false), null, verdict);
});

test('#192 W8f: a passed check of a supplied formalization leads on as a drafted one does', () => {
  const supplied = { ...entry([]), verified: [{ status: 'passed', formalizer: null }] } as unknown as NoveltyIndexEntry;
  assert.equal(verifiedNextStep(supplied, false), 'novelty');
  assert.equal(verifiedNextStep(supplied, true), 'novelty');
});
