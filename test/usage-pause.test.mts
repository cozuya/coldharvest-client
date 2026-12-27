// U1c: a usage-limit stop's local reset time and the participant's words for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeUsageReset, codexUsageReset } from '../src/providers/types.ts';
import {
  journaledUsageStops,
  knownUsageReset,
  sharedUsageReset,
  pendingUsageReset,
  remaining,
  usageStopLine,
  usageWaitLine,
} from '../src/launch/usage-pause.ts';

const utc = 'UTC';
test('#164: the usage stops a journal recorded are each provider’s latest dispatch that stopped at its limit', () => {
  const run = (provider: string, mode: string, usageStop?: { resetsAt: string | null }, dispatch = true) =>
    ({ provider, mode, dispatch: dispatch ? {} : null, ...(usageStop ? { usageStop } : {}) }) as never;
  assert.deepEqual(
    journaledUsageStops([
      run('anthropic', 'subscription', { resetsAt: '2026-12-09T12:00:00.000Z' }),
      run('openai', 'api_key', { resetsAt: null }),
      // A later dispatch that ran supersedes an earlier stop; an undispatched call is not a dispatch.
      run('google', 'subscription', { resetsAt: null }),
      run('google', 'subscription'),
      run('anthropic', 'subscription', undefined, false),
    ]),
    [
      { provider: 'anthropic', mode: 'subscription', resetsAt: '2026-12-09T12:00:00.000Z' },
      { provider: 'openai', mode: 'api_key', resetsAt: null },
    ]
  );
  assert.deepEqual(journaledUsageStops([]), []);
});
const at = (iso: string) => Date.parse(iso) / 1000;

test("U1c: a stop's line names the provider, the reset when it was stated", () => {
  assert.equal(
    usageStopLine({ provider: 'anthropic', mode: 'subscription', resetsAt: '2026-12-09T14:30:00.000Z' }, utc),
    'Anthropic usage limit · resets Wed, Dec 9, 2:30 PM local time'
  );
  assert.equal(
    usageStopLine({ provider: 'openai', mode: 'subscription', resetsAt: null }, utc),
    'OpenAI usage limit · reset time unknown. Wait for the limit to reset.'
  );
  assert.equal(
    usageStopLine({ provider: 'openai', mode: 'api_key', resetsAt: '2026-12-09T14:30:00.000Z' }, utc),
    'OpenAI API credit ran out. Add credit before continuing.'
  );
});

test('U1c: a wait is said in days, hours and minutes', () => {
  assert.equal(remaining(0), 'under 1 min');
  assert.equal(remaining(59_000), '1 min');
  assert.equal(remaining(12 * 60_000), '12 min');
  assert.equal(remaining((6 * 60 + 40) * 60_000), '6 h 40 min');
  assert.equal(remaining(3 * 3600_000), '3 h');
  assert.equal(remaining((2 * 1440 + 3 * 60) * 60_000), '2 d 3 h');
});

test('U1c: resume waits only on a subscription reset still ahead, for an attempt paused at its usage limit', () => {
  const now = Date.parse('2026-12-09T10:00:00.000Z');
  const paused = { status: 'paused', pauseReason: 'usage_exhausted' } as const;
  const execution = (provider: string, mode: string, resetsAt: string | null, dispatch = true) =>
    ({ provider, mode, dispatch: dispatch ? {} : null, usageStop: { resetsAt } }) as never;
  const executions = [
    execution('anthropic', 'subscription', '2026-12-09T12:00:00.000Z'),
    execution('openai', 'subscription', '2026-12-09T13:00:00.000Z'),
  ];
  assert.deepEqual(pendingUsageReset(paused, executions, now), {
    provider: 'openai',
    resetsAt: '2026-12-09T13:00:00.000Z',
  });
  // A later dispatch of the provider (after its reset) supersedes its stop.
  assert.deepEqual(
    pendingUsageReset(
      paused,
      [...executions, { provider: 'openai', mode: 'subscription', dispatch: {} } as never],
      now
    ),
    { provider: 'anthropic', resetsAt: '2026-12-09T12:00:00.000Z' }
  );
  for (const [workflow, list] of [
    [{ status: 'paused', pauseReason: 'participant_interrupted' }, executions],
    [{ status: 'active', pauseReason: null }, executions],
    [paused, [execution('anthropic', 'subscription', null)]],
    [paused, [execution('anthropic', 'api_key', '2026-12-09T12:00:00.000Z')]],
    [paused, [execution('anthropic', 'subscription', '2026-12-09T09:00:00.000Z')]],
  ] as const)
    assert.equal(pendingUsageReset(workflow as never, list as never, now), null);
  // U1b: a reset still ahead is known whatever the attempt is paused for, before an unknown call is continued.
  assert.deepEqual(knownUsageReset(executions, now), { provider: 'openai', resetsAt: '2026-12-09T13:00:00.000Z' });
  assert.equal(knownUsageReset(executions, Date.parse('2026-12-09T14:00:00.000Z')), null);
  assert.equal(
    usageWaitLine({ provider: 'anthropic', resetsAt: '2026-12-09T12:00:00.000Z' }, 'ch', now, utc),
    'Anthropic usage limit · resets Wed, Dec 9, 12:00 PM local time (in 2 h). Nothing started. Use ch resume --now to try sooner.'
  );
});

test("U1c: the reset is read from each provider's own rate-limit report", () => {
  assert.equal(
    claudeUsageReset({ status: 'rejected', resetsAt: at('2026-12-09T12:00:00Z') }),
    '2026-12-09T12:00:00.000Z'
  );
  assert.equal(
    claudeUsageReset({
      status: 'allowed',
      unifiedWindows: {
        five_hour: { status: 'rejected', resetsAt: at('2026-12-09T12:00:00Z') },
        seven_day: { status: 'rejected', resetsAt: at('2026-12-12T00:00:00Z') },
        other: { status: 'allowed', resetsAt: at('2026-12-20T00:00:00Z') },
      },
    }),
    '2026-12-12T00:00:00.000Z'
  );
  for (const info of [
    null,
    'x',
    { status: 'allowed', resetsAt: 1 },
    { status: 'rejected' },
    { status: 'rejected', resetsAt: -1 },
  ])
    assert.equal(claudeUsageReset(info), null);
  assert.equal(
    codexUsageReset({
      rateLimits: {
        primary: { usedPercent: 100, resetsAt: at('2026-12-09T12:00:00Z') },
        secondary: { usedPercent: 40, resetsAt: at('2026-12-15T00:00:00Z') },
      },
    }),
    '2026-12-09T12:00:00.000Z'
  );
  for (const params of [null, {}, { rateLimits: { primary: { usedPercent: 99, resetsAt: 1 } } }])
    assert.equal(codexUsageReset(params), null);
});

import { workflowFixture } from './helpers/launch-fixtures.mts';

test('a batch waits only for a shared subscription still paused at its limit', () => {
  const now = Date.parse('2026-12-09T10:00:00Z');
  const workflow = workflowFixture({
    status: 'paused',
    pauseReason: 'usage_exhausted',
    lease: null,
    recovery: 'acquire_lease',
  });
  const stop = (provider: string, hour: number) =>
    ({ provider, mode: 'subscription', dispatch: {}, usageStop: { resetsAt: `2026-12-09T${hour}:00:00Z` } }) as never;
  const entry = {
    invocationId: workflow.invocationId,
    workflow,
    executions: [stop('anthropic', 12), stop('openai', 13)],
  };
  const reset = (mode: string) => sharedUsageReset([{ provider: 'anthropic', mode }], [{ workflow }], [entry], now);
  assert.deepEqual(reset('subscription'), { provider: 'anthropic', resetsAt: '2026-12-09T12:00:00Z' });
  assert.equal(reset('api_key'), null);
  entry.workflow = { ...workflow, revision: 2, pauseReason: 'participant_interrupted' };
  assert.equal(reset('subscription'), null);
  entry.workflow = { ...workflow, revision: 3 };
  assert.ok(reset('subscription'));
});
