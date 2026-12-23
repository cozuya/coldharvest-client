import assert from 'node:assert/strict';
import test from 'node:test';
import {
  basisPays,
  goesOnUnasked,
  raiseStopQuestion,
  shownCause,
  stoppingPointQuestion,
  stopsAtLine,
} from '../src/launch/money-display.ts';
import { spendBasis } from '../src/launch/spend-label.ts';

const subscription = spendBasis(['subscription']);
const apiKey = spendBasis(['api_key']);
const mixed = spendBasis(['subscription', 'api_key']);

test('#179 W8l: only a basis that includes an API key pays money', () => {
  assert.equal(basisPays(subscription), false);
  assert.equal(basisPays(spendBasis([])), false);
  assert.equal(basisPays(apiKey), true);
  assert.equal(basisPays(mixed), true);
});

test('only a check on subscriptions goes on unasked, until its known spend reaches what was agreed to', () => {
  const agreed = 50_000_000;
  assert.deepEqual(
    [0, agreed - 1, agreed, agreed + 1].map((total) => goesOnUnasked(subscription, total, agreed)),
    [true, true, false, false]
  );
  for (const basis of [apiKey, mixed]) assert.equal(goesOnUnasked(basis, 0, agreed), false);
});

test('#179 W8l: an API key says where it stops and asks once to raise it', () => {
  // The stop bounds what a run admits; a session already running is measured when it ends.
  assert.equal(
    stopsAtLine(50_000_000, apiKey),
    'Stops at $50.00 of your API key. A session already running can go past it.'
  );
  assert.equal(
    stopsAtLine(50_000_000, mixed),
    'Stops at $50.00 of your API key (subscription use counts at API prices). A session already running can go past it.'
  );
  assert.equal(
    raiseStopQuestion(50_000_000, 57_000_000, 'start proof attempt 3'),
    'Raise the stop on your API key from $50.00 to $57.00 and start proof attempt 3?'
  );
  // A raise of less than a cent is said to the microdollar, never as $50.00 to $50.00.
  assert.equal(
    raiseStopQuestion(50_000_000, 50_000_001, 'start the statement review'),
    'Raise the stop on your API key from $50.000000 to $50.000001 and start the statement review?'
  );
  assert.equal(stoppingPointQuestion('start proof attempt 3'), 'Start proof attempt 3?');
});

test('#179 W8l: a recorded cap cause is said as its stopping point, with no amount on a subscription', () => {
  const causes = [
    'The cap cannot admit another proof round.',
    'The cap cannot admit the next verification phase.',
    'The remaining cap cannot cover the back-translation judge.',
    'Spend so far is only a minimum.',
    'The measured spend exceeds the cap.',
    'The statement exceeded its verification cap.',
    'The re-review exceeded its $1,250.00 cap.',
    'Paused here; run verify again to raise the cap and continue.',
    'Run verify again to reconsider the cap.',
  ];
  assert.deepEqual(
    causes.map((cause) => shownCause(cause, false)),
    [
      'Paused before the next proof attempt.',
      'Paused before the next phase.',
      'Paused before the back-translation judge.',
      'Paused before the next proof attempt.',
      'Paused after the last phase.',
      'Paused after the statement.',
      'Paused after the re-review.',
      'Paused here; run verify again to continue.',
      'Run verify again to continue.',
    ]
  );
  assert.deepEqual(
    causes.map((cause) => shownCause(cause, true)),
    [
      'Paused at the stop on your API key before the next proof attempt.',
      'Paused at the stop on your API key before the next phase.',
      'Paused at the stop on your API key before the back-translation judge.',
      'Paused before the next proof attempt.',
      'The spend passed the stop on your API key.',
      'The statement passed the stop on your API key.',
      'The re-review passed the stop on your API key.',
      'Paused here; run verify again to raise the stop and continue.',
      'Run verify again to reconsider the stop.',
    ]
  );
  for (const shown of causes.map((cause) => shownCause(cause, false))) assert.doesNotMatch(shown, /\$|cap/);
  // Anything else is said as recorded.
  assert.equal(shownCause('Lean rejected the proof.', false), 'Lean rejected the proof.');
});
