import test from 'node:test';
import assert from 'node:assert/strict';
import { EXIT } from '../src/exit-codes.ts';
import { finalSummary, runSummaryFormat, workflowOutcome } from '../src/launch/run-summary.ts';

test('#192: a summary with nothing reported says only how the command exited', () => {
  assert.deepEqual(finalSummary({}, EXIT.setup, 'ch login'), {
    format: runSummaryFormat,
    outcome: 'needs_setup',
    exitCode: EXIT.setup,
    identity: null,
    target: null,
    headline: null,
    closeReason: null,
    stages: [],
    lanes: [],
    results: [],
    targetUrl: null,
    resultsFolder: null,
    next: null,
  });
  assert.equal(finalSummary({}, EXIT.ok, 'ch login').outcome, 'ended');
  assert.equal(finalSummary({}, EXIT.interrupted, 'ch login').outcome, 'interrupted');
  assert.equal(finalSummary({}, EXIT.internal, 'ch login').outcome, 'failed');
});

test('#192: a stop for a person carries everything it was given, and a guest is told how to keep its research', () => {
  const terms = {
    url: 'https://coldharvest.io/terms',
    version: 'v',
    contributionPolicy: 'c',
    public: 'Everything is public.',
  };
  const stop = finalSummary(
    { outcome: 'needs_terms', action: 'ask_human', message: 'Ask them.', terms, next: null },
    EXIT.setup,
    'ch login'
  );
  assert.deepEqual(
    [stop.outcome, stop.action, stop.message, stop.terms, stop.next],
    ['needs_terms', 'ask_human', 'Ask them.', terms, null]
  );
  const providers = [{ provider: 'anthropic', label: 'Anthropic' }];
  const choice = finalSummary(
    {
      outcome: 'needs_provider',
      action: 'ask_human',
      identity: 'guest',
      providers,
      choose: 'ch go --yes --json --provider <provider>',
    },
    EXIT.setup,
    'ch login'
  );
  assert.deepEqual(
    [choice.providers, choice.choose, choice.keepCredit?.command],
    [providers, 'ch go --yes --json --provider <provider>', 'ch login']
  );
  // go-v2.63: a run that used only some of the providers this machine is set up to use says which, beside the rest.
  const subset = finalSummary(
    { outcome: 'completed', providerSubset: { used: ['openai'], savedNotUsed: ['anthropic'] } },
    EXIT.ok,
    'ch login'
  );
  assert.deepEqual(subset.providerSubset, { used: ['openai'], savedNotUsed: ['anthropic'] });
  assert.equal('providerSubset' in finalSummary({ outcome: 'completed' }, EXIT.ok, 'ch login'), false);
  const refused = finalSummary(
    { outcome: 'refused', refusal: { code: 'NONINTERACTIVE_CLOSED', message: 'Closed.' } },
    EXIT.setup,
    'ch login'
  );
  assert.deepEqual(refused.refusal, { code: 'NONINTERACTIVE_CLOSED', message: 'Closed.' });
  assert.equal(refused.keepCredit, undefined);
});

test('#192: an attempt’s status names its outcome', () => {
  assert.deepEqual(
    ['completed', 'closed', 'awaiting_confirmation', 'awaiting_search_continue', 'running', 'paused'].map(
      workflowOutcome
    ),
    ['completed', 'closed', 'waiting_for_decision', 'waiting_for_decision', 'open', 'open']
  );
});
