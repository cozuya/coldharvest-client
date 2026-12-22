// #193 (go-v2.69): the solve-only route's rule, the refusals this machine keeps, and the lines that name them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { continuedParts, finalSummary } from '../src/launch/run-summary.ts';
import {
  declinedEarlier,
  declinedLine,
  declinedRunLine,
  declinedSkipMs,
  fallbackCheckLine,
  fallbackFailedLine,
  fallbackHelp,
  fallbackLine,
  fallbackQuestion,
  laneDeclinedLine,
  namesSolveOnly,
  ordinaryModelName,
  ordinaryRoutes,
  solveOnlyLane,
  solveOnlyModel,
  solveOnlyRoutes,
  solveOnlyUnofferedLine,
  solveRefusalLimit,
  stepDeclinedLine,
  withSolveRefusal,
} from '../src/launch/solve-only.ts';

const probedAt = '2026-12-21T12:00:00.000Z';
const access = (model: string, value: 'available' | 'unavailable' = 'available') => ({
  provider: 'anthropic',
  mode: 'subscription',
  model,
  access: value,
  probedAt,
});
const claude = { provider: 'anthropic', mode: 'subscription' };

test('#193: only a start whose one route is a Claude subscription, on a plan with Opus 5.6, names it for the solve', () => {
  const opus = [access(solveOnlyModel)];
  assert.deepEqual(solveOnlyRoutes([claude], opus, 'go-v2.70'), [{ ...claude, solveModel: solveOnlyModel }]);
  assert.deepEqual(solveOnlyRoutes([claude], opus, 'go-v2.69'), [{ ...claude, solveModel: solveOnlyModel }]);
  // An older session, no probe, a probe that found it unavailable, or only Mythos: the ordinary route.
  assert.deepEqual(solveOnlyRoutes([claude], opus, 'go-v2.68'), [claude]);
  assert.deepEqual(solveOnlyRoutes([claude], opus, undefined), [claude]);
  assert.deepEqual(solveOnlyRoutes([claude], undefined, 'go-v2.70'), [claude]);
  assert.deepEqual(solveOnlyRoutes([claude], [access(solveOnlyModel, 'unavailable')], 'go-v2.70'), [claude]);
  assert.deepEqual(solveOnlyRoutes([claude], [access('claude-mythos-5-2')], 'go-v2.70'), [claude]);
  // An API-key route or a Codex route alone never names it.
  const key = { provider: 'anthropic', mode: 'api_key' };
  const codex = { provider: 'openai', mode: 'subscription' };
  assert.deepEqual(solveOnlyRoutes([key], opus, 'go-v2.71'), [key]);
  assert.deepEqual(solveOnlyRoutes([codex], opus, 'go-v2.71'), [codex]);
  // go-v2.71: beside Codex (either access mode), the Claude subscription lane runs Opus 5.6 for its solve. Before it, a
  // start with both providers runs Opus 5.6 nowhere; nor does Claude by API key beside Codex.
  const lanes = [
    { ...codex, mode: 'api_key' },
    { ...claude, solveModel: solveOnlyModel },
  ];
  assert.deepEqual(solveOnlyRoutes([{ ...codex, mode: 'api_key' }, claude], opus, 'go-v2.71'), lanes);
  assert.deepEqual(solveOnlyRoutes([claude, codex], opus, 'go-v2.71'), [
    { ...claude, solveModel: solveOnlyModel },
    codex,
  ]);
  assert.deepEqual(solveOnlyRoutes([claude, codex], opus, 'go-v2.70'), [claude, codex]);
  assert.deepEqual(solveOnlyRoutes([key, codex], opus, 'go-v2.71'), [key, codex]);
  assert.deepEqual(solveOnlyRoutes([claude, codex], undefined, 'go-v2.71'), [claude, codex]);
  assert.equal(solveOnlyLane(lanes), true);
  assert.equal(solveOnlyLane([{ ...claude, solveModel: solveOnlyModel }]), false);
  assert.equal(solveOnlyLane([claude, codex]), false);
  assert.equal(namesSolveOnly(solveOnlyRoutes([claude], opus, 'go-v2.70')), true);
  assert.equal(namesSolveOnly([claude]), false);
  assert.equal(namesSolveOnly(undefined), false);
  assert.deepEqual(ordinaryRoutes([{ ...claude, solveModel: solveOnlyModel }]), [claude]);
});

test('#193: a refusal kept here skips Opus 5.6 for the same model and target version, for 30 days only', () => {
  const now = Date.parse('2026-12-21T12:00:00.000Z');
  const entry = { model: solveOnlyModel, targetVersionId: 'version-1', targetNo: 7, refusedAt: probedAt };
  const kept = withSolveRefusal(undefined, entry, now);
  assert.deepEqual(declinedEarlier(kept, 'version-1', now), entry);
  assert.deepEqual(declinedEarlier(kept, 'version-1', now + declinedSkipMs - 1), entry);
  // After 30 days, for a new version of the problem, or with no version: Opus 5.6 is tried again.
  assert.equal(declinedEarlier(kept, 'version-1', now + declinedSkipMs), undefined);
  assert.equal(declinedEarlier(kept, 'version-2', now), undefined);
  assert.equal(declinedEarlier(kept, null, now), undefined);
  // Another model ID (a new Opus) is not skipped by this one's refusal.
  const other = withSolveRefusal(undefined, { ...entry, model: 'claude-opus-5-7' }, now);
  assert.equal(declinedEarlier(other, 'version-1', now), undefined);
  // A later refusal of the same version replaces the earlier one; expired ones go; at most the limit is kept.
  const later = { ...entry, refusedAt: '2026-12-22T12:00:00.000Z' };
  assert.deepEqual(withSolveRefusal(kept, later, now), [later]);
  const expired = withSolveRefusal(kept, { ...entry, targetVersionId: 'version-3' }, now + declinedSkipMs);
  assert.deepEqual(
    expired.map((value) => value.targetVersionId),
    ['version-3']
  );
  let many = kept;
  for (let i = 0; i < solveRefusalLimit + 5; i++)
    many = withSolveRefusal(many, { ...entry, targetVersionId: `version-${i + 10}` }, now);
  assert.equal(many.length, solveRefusalLimit);
  assert.equal(many.at(-1)?.targetVersionId, `version-${solveRefusalLimit + 14}`);
});

test('#193: the lines name the model the ordinary route runs, the target and the refusal category', () => {
  assert.equal(ordinaryModelName([access('claude-mythos-5-2')]), 'Mythos 5.2');
  assert.equal(ordinaryModelName([access('claude-mythos-5-2', 'unavailable')]), 'Fable 5.2');
  assert.equal(ordinaryModelName(undefined), 'Fable 5.2');
  assert.equal(
    fallbackLine(12, 'cryptanalysis', 'Mythos 5.2'),
    'Opus 5.6 declined CH-12 (cryptography-related math). Continuing on Mythos 5.2…'
  );
  assert.equal(fallbackLine(12, null, 'Fable 5.2'), 'Opus 5.6 declined CH-12. Continuing on Fable 5.2…');
  assert.equal(
    fallbackLine(null, 'some_other_label', 'Fable 5.2'),
    'Opus 5.6 declined this problem (some other label). Continuing on Fable 5.2…'
  );
  // A category is the provider's text: anything a terminal would act on is shown, not run.
  assert.doesNotMatch(fallbackLine(1, 'x\u001b[2J', 'Fable 5.2'), /\u001b/);
  const entry = { model: solveOnlyModel, targetVersionId: 'v', targetNo: 3, refusedAt: '2026-12-21T12:00:00.000Z' };
  assert.equal(declinedLine(entry, 4, 'Mythos 5.2'), 'Opus 5.6 declined CH-4 on Dec 21 · running on Mythos 5.2');
  assert.equal(declinedLine(entry, null, 'Mythos 5.2'), 'Opus 5.6 declined CH-3 on Dec 21 · running on Mythos 5.2');
  assert.equal(
    declinedRunLine('ch run CH-4', 'Mythos 5.2'),
    'Run ch run CH-4 to run it on Mythos 5.2, which uses about twice as much usage per token.'
  );
  assert.equal(
    fallbackFailedLine('changed', 4, 'ch run CH-4', 'Mythos 5.2'),
    'CH-4 did not continue on Mythos 5.2: CH-4 or its earlier work changed after Opus 5.6 declined it. Run ch run CH-4 to start it on Mythos 5.2.'
  );
  assert.match(
    fallbackFailedLine('not_admitted', 4, 'ch run CH-4', 'Fable 5.2'),
    /could not be admitted\. Run ch run CH-4/
  );
  assert.match(fallbackFailedLine('unavailable', 4, 'ch run CH-4', 'Fable 5.2'), /can no longer be continued\./);
  assert.equal(
    laneDeclinedLine(12, 'cryptanalysis', 'Astra 6.3'),
    'Opus 5.6 declined CH-12 (cryptography-related math) · Astra 6.3 continues'
  );
  assert.equal(laneDeclinedLine(null, null, 'Codex'), 'Opus 5.6 declined this problem · Codex continues');
  // The other lane has already ended: nothing is said to continue.
  assert.equal(laneDeclinedLine(12, 'cryptanalysis', null), 'Opus 5.6 declined CH-12 (cryptography-related math)');
  // `ch verify`: the step instead of the target, and the model its lane names.
  assert.equal(
    stepDeclinedLine(solveOnlyModel, 'the statement review', 'cryptanalysis', 'claude-fable-5-2'),
    'Opus 5.6 declined the statement review (cryptography-related math) · continuing on Fable 5.2'
  );
  assert.equal(
    stepDeclinedLine(solveOnlyModel, 'the proof', null, 'claude-mythos-5-2'),
    'Opus 5.6 declined the proof · continuing on Mythos 5.2'
  );
  assert.equal(
    solveOnlyUnofferedLine('Mythos 5.2'),
    "Opus 5.6 isn't offered for research right now, so this runs on Mythos 5.2."
  );
  assert.equal(
    fallbackQuestion('Mythos 5.2'),
    'If Opus 5.6 declines a problem, continue on Mythos 5.2 (or Fable 5.2)?'
  );
  assert.equal(fallbackQuestion('Fable 5.2'), 'If Opus 5.6 declines a problem, continue on Fable 5.2?');
  assert.match(fallbackHelp, /about twice as much usage per token/);
  assert.equal(
    fallbackCheckLine(true),
    'If Opus 5.6 declines a problem (when Claude is your only provider): continue on Mythos 5.2 or Fable 5.2 (change it with setup)'
  );
  assert.match(fallbackCheckLine(false), /stop and say so/);
});

test('#193: `go --json` keeps the declined run’s report beside the run that continued it', () => {
  const declined = continuedParts({
    identity: 'account',
    setupDefaults: ['a default'],
    outcome: 'completed',
    closeReason: 'provider_refusal',
    headline: 'Opus 5.6 declined CH-3 (cryptography-related math). Continuing on Mythos 5.2…',
    target: { id: 'CH-3', title: 'A problem' },
    stages: ['scout', 'quick_screen', 'solve'],
    lanes: [],
    results: [],
    next: null,
  });
  assert.equal(declined.identity, 'account');
  assert.deepEqual(declined.setupDefaults, ['a default']);
  assert.equal(declined.outcome, undefined);
  assert.equal(declined.declined?.closeReason, 'provider_refusal');
  assert.deepEqual(declined.declined?.target, { id: 'CH-3', title: 'A problem' });
  const summary = finalSummary(
    { ...declined, outcome: 'completed', closeReason: 'research_complete', target: { id: 'CH-3', title: 'A problem' } },
    0,
    'ch login'
  );
  assert.equal(summary.closeReason, 'research_complete');
  assert.equal(summary.declined?.headline, declined.declined?.headline);
  assert.equal('continuing' in summary, false);
  assert.equal(finalSummary({}, 0, 'ch login').declined, undefined);
  // go-v2.71: a run that went on after a lane was declined names that lane.
  const lane = { provider: 'anthropic', model: solveOnlyModel, category: 'cryptanalysis' };
  assert.deepEqual(finalSummary({ laneRefusals: [lane] }, 0, 'ch login').laneRefusals, [lane]);
  assert.equal('laneRefusals' in finalSummary({ laneRefusals: [] }, 0, 'ch login'), false);
});
