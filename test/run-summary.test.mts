import test from 'node:test';
import assert from 'node:assert/strict';
import { EXIT } from '../src/exit-codes.ts';
import {
  finalSummary,
  restartedParts,
  runSummaryFormat,
  startedParts,
  workflowOutcome,
} from '../src/launch/run-summary.ts';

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

test('#179: a stop of a started attempt that exits as setup reports it open, with its target, stages and lanes', () => {
  const lane = { role: 'solve', state: 'dispatched', provider: 'openai', model: 'gpt-5.5', route: 'subscription' };
  const started = startedParts(
    {
      status: 'active',
      closeReason: null,
      tasks: [{ role: 'scout' }, { role: 'quick_screen' }, { role: 'solve' }, { role: 'solve' }],
    },
    { targetNo: 40, title: 'A synthetic target' },
    [lane]
  );
  // A sign-in that ended mid-attempt: exit 3, as setup, but the attempt started and stays open.
  const summary = finalSummary({ identity: 'account', ...started, next: 'ch login' }, EXIT.setup, 'ch login');
  assert.equal(summary.outcome, 'open');
  assert.deepEqual(summary.target, { id: 'CH-40', title: 'A synthetic target' });
  assert.deepEqual(summary.stages, ['scout', 'quick_screen', 'solve']);
  assert.deepEqual(summary.lanes, [lane]);
  assert.equal(summary.next, 'ch login');
  // A stop's own outcome, reported after, still decides (a decision only a person takes).
  assert.equal(
    finalSummary({ ...started, outcome: 'waiting_for_decision' }, EXIT.ok, 'ch login').outcome,
    'waiting_for_decision'
  );
  // An attempt a delivered receipt ended is reported as ended; a card that could not be read leaves no target.
  const ended = startedParts({ status: 'completed', closeReason: 'research_complete', tasks: [] }, null, []);
  assert.deepEqual([ended.outcome, ended.closeReason, ended.target], ['completed', 'research_complete', null]);
  // Without a started attempt a setup exit is still setup.
  assert.equal(finalSummary({}, EXIT.setup, 'ch login').outcome, 'needs_setup');
});

test('#179: a stop that cannot read the service takes the target card this machine already holds, and fetches nothing', async (t) => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { z } = await import('zod');
  const { transportBytesDigest } = await import('@coldharvest/contracts/go-v2');
  const { fixtureId } = await import('@coldharvest/contracts/go-v2/fixtures');
  const { EvidenceStore } = await import('../src/persistence/evidence.ts');
  const { LaunchTransfer } = await import('../src/launch/transfer.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-held-card-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new EvidenceStore(root, fixtureId(1), fixtureId(2));
  // A session that refuses every use: nothing may be fetched.
  const transfer = new LaunchTransfer(
    new Proxy(
      {},
      {
        get() {
          throw new Error('The service was asked.');
        },
      }
    ) as never,
    store
  );
  const card = Buffer.from(JSON.stringify({ targetNo: 40, title: 'A synthetic target' }));
  const schema = z.object({ targetNo: z.number(), title: z.string() });
  const ref = { id: fixtureId(3), byteLength: card.length, sha256: await transportBytesDigest(card) };
  assert.equal(await transfer.heldJson(ref, schema), null);
  await store.put(card);
  assert.deepEqual(await transfer.heldJson(ref, schema), { targetNo: 40, title: 'A synthetic target' });
  // Held bytes the schema refuses are no card.
  assert.equal(await transfer.heldJson(ref, z.object({ other: z.string() })), null);
});

test('0.1.25: a restarted go keeps what holds for the command, names the GOs it moved on from, and reports the last', () => {
  const first = {
    identity: 'account' as const,
    setupDefaults: ['Providers: Claude'],
    outcome: 'completed' as const,
    closeReason: 'known_result',
    headline: 'CH-7 is already settled: A source, Theorem 1. Nothing was solved.',
    target: { id: 'CH-7', title: 'Settled' },
    next: 'ch novelty CH-7',
    message: 'Earlier.',
  };
  const kept = restartedParts(first, [{ number: 7, reason: 'known_result' }]);
  assert.deepEqual(kept, {
    identity: 'account',
    setupDefaults: ['Providers: Claude'],
    restarts: 1,
    skipped: [{ number: 7, reason: 'known_result' }],
  });
  const last = finalSummary(
    { ...kept, outcome: 'completed', closeReason: 'research_complete', target: { id: 'CH-8', title: 'Solved' } },
    EXIT.ok,
    'ch login'
  );
  assert.equal(last.closeReason, 'research_complete');
  assert.equal(last.next, null, 'the settled GO named no next step for the command');
  assert.equal(last.message, undefined);
  assert.equal(last.restarts, 1);
  assert.deepEqual(last.skipped, [{ number: 7, reason: 'known_result' }]);
  // A go that moved on from nothing says nothing of restarts.
  assert.equal('restarts' in finalSummary({}, EXIT.ok, 'ch login'), false);
});
