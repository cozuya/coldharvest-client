import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairSeedStop } from '../src/launch/verification-delivery.ts';

// #156 (V 1, 9): verify's rerun and publication's lineage check share one rule for which check can seed a repair.
test('#156: only a source-audit stop, or a cap stop after one, can seed a proof repair', () => {
  const forbidden = { sourceAudit: 'forbidden' };
  const audit = 'Forbidden Lean source mechanism: set_option at Proof.lean:3';
  assert.equal(repairSeedStop({ status: 'failed', cause: audit, checker: forbidden }), 'audit');
  assert.equal(
    repairSeedStop({
      status: 'failed',
      cause: 'Proof.lean: Lean source syntax could not be safely audited.',
      checker: forbidden,
    }),
    'audit'
  );
  assert.equal(
    repairSeedStop({ status: 'incomplete', cause: 'The cap cannot admit another proof round.', checker: forbidden }),
    'cap'
  );
  // A tree-shape refusal records `forbidden` too, but its cause is not the audit's.
  for (const cause of ['Lean source paths collide by case.', 'A Lean source is a link.', null])
    assert.equal(repairSeedStop({ status: 'failed', cause, checker: forbidden }), null, String(cause));
  // A cap cause only counts on an incomplete check; a passed or audit-clean check never seeds.
  assert.equal(
    repairSeedStop({ status: 'failed', cause: 'The cap cannot admit another proof round.', checker: forbidden }),
    null
  );
  assert.equal(repairSeedStop({ status: 'passed', cause: audit, checker: forbidden }), null);
  assert.equal(repairSeedStop({ status: 'failed', cause: audit, checker: { sourceAudit: 'clean' } }), null);
  assert.equal(repairSeedStop({ status: 'failed', cause: audit, checker: null }), null);
});
