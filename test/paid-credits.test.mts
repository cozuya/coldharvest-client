// 0.1.34: Codex goes on with an account's paid credits once its plan's limit is reached; `ch` lets it only after a yes.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import { CodexCredits } from '../src/providers/paid-credits.ts';
import { SubscriptionExecutor } from '../src/providers/subscription.ts';
import { creditsCommand } from '../src/launch/commands.ts';
import { launchSettlement } from '../src/launch/engine.ts';
import { launchOutput, nativeFixture } from './helpers/launch-native.mts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;
const resets = 1_893_456_000;
const resetsAt = new Date(resets * 1000).toISOString();
const limits = (
  usedPercent: number,
  credits: object | null = { hasCredits: true, unlimited: false, balance: '12' }
) => ({
  limitId: 'codex',
  primary: { usedPercent, windowDurationMins: 300, resetsAt: resets },
  secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: resets + 86_400 },
  credits,
});
const none = { hasCredits: false, unlimited: false, balance: null };

/** One Codex step against a harness that states these limits; what was held, and whether a turn was sent. */
async function step(scenario: Record<string, unknown>, allowed = false) {
  const f = await nativeFixture(roots, 'openai');
  Object.assign(f.scenario, {
    research: { ...launchOutput('novelty'), targetVersionId: fixtureId(2) },
    ...scenario,
  });
  await f.setScenario();
  const held: (string | null)[] = [];
  const unread: boolean[] = [];
  const executor = new SubscriptionExecutor({
    ...f.options,
    paidCredits: {
      allowed,
      hold: (at, unknown = false) => {
        held.push(at);
        unread.push(unknown);
      },
    },
  });
  const outcome = await executor.dispatchLaunch(await executor.prepareLaunch(f.request, signal()), signal());
  const audit = await f.audit();
  return {
    outcome,
    held,
    unread,
    turns: audit.filter((row) => row.kind === 'dispatch').length,
    reads: audit.filter((row) => row.method === 'account/rateLimits/read').length,
  };
}

test('a Codex step at the plan’s limit does not start on paid credits without a yes', async () => {
  const { outcome, held, turns } = await step({ limits: { rateLimits: limits(100) } });
  assert.equal(outcome.failure, 'allowance_exhausted');
  assert.equal(outcome.launch?.usageResetsAt, resetsAt);
  assert.deepEqual(held, [resetsAt]);
  assert.equal(turns, 0);
  // It pauses the run as any other usage limit does.
  assert.equal(launchSettlement(outcome).cause, 'capacity_exhausted');
});

test('a limit reached while a Codex step runs stops it before the next request is paid with credits', async () => {
  const { outcome, held, turns } = await step({
    limits: { rateLimits: limits(97) },
    // The update leaves the credits out, as Codex may: what the account said before the turn still holds.
    limitUpdates: [limits(99), limits(100, null)],
  });
  assert.equal(outcome.failure, 'allowance_exhausted');
  assert.equal(outcome.launch?.usageResetsAt, resetsAt);
  assert.deepEqual(held, [resetsAt]);
  assert.equal(turns, 1);
});

test('a yes, an account without credits and a Codex that cannot say its limits all let the step run', async () => {
  for (const [scenario, allowed, reads] of [
    [{ limits: { rateLimits: limits(100) }, limitUpdates: [limits(100)] }, true, 0],
    [{ limits: { rateLimits: limits(100, none) }, limitUpdates: [limits(100, null)] }, false, 1],
    [{ limitUpdates: [limits(60)] }, false, 1],
  ] as const) {
    const run = await step(scenario, allowed);
    assert.equal(run.outcome.state, 'returned', run.outcome.detail ?? run.outcome.failure ?? '');
    assert.deepEqual(run.held, []);
    assert.equal(run.reads, reads);
  }
});

test('a Codex that fails to say what is left is asked again, then held; it never starts unanswered', async () => {
  const failed = await step({ limits: { rateLimits: limits(20) }, limitsErrors: 9 });
  assert.equal(failed.outcome.failure, 'allowance_exhausted');
  assert.deepEqual([failed.held, failed.unread, failed.turns, failed.reads], [[null], [true], 0, 3]);
  const second = await step({ limits: { rateLimits: limits(20) }, limitsErrors: 1 });
  assert.equal(second.outcome.state, 'returned', second.outcome.failure ?? '');
  assert.deepEqual([second.held, second.turns, second.reads], [[], 1, 2]);
});

test('Codex’s own word on included usage outranks the percentages, and another model’s limit counts for nothing', () => {
  const credits = () => new CodexCredits('gpt-6.2-sol');
  assert.equal(credits().before({ ordinaryUsageAllowed: true, rateLimits: limits(100) }), null);
  assert.deepEqual(credits().before({ ordinaryUsageAllowed: false, rateLimits: limits(80) }), { resetsAt: null });
  assert.equal(credits().before(null), null);
  // A reply that states no window says nothing of what is left, unless the account has no credits to spend.
  const silent = { primary: null, secondary: null };
  for (const reply of [{}, { rateLimits: silent }, { rateLimits: { ...silent, credits: { hasCredits: true } } }])
    assert.deepEqual(credits().before(reply), { resetsAt: null, unread: true });
  assert.equal(credits().before({ rateLimits: { ...silent, credits: none } }), null);
  assert.equal(credits().before({ ordinaryUsageAllowed: true, rateLimits: silent }), null);
  const other = { ...limits(100), limitId: 'codex_other', normalModelSlug: 'gpt-6.2-astra' };
  assert.equal(credits().during({ rateLimits: other }), null);
  assert.deepEqual(credits().during({ rateLimits: { ...other, normalModelSlug: 'gpt-6.2-sol' } }), { resetsAt });
  assert.equal(credits().during({ rateLimits: { ...limits(100), credits: none } }), null);
  assert.equal(credits().during({}), null);
});

test('a yes goes on with what was held: the paused run in its slot, or the saved check, never a new one', () => {
  const run = { kind: 'run', target: 7, fresh: true } as const;
  assert.deepEqual(creditsCommand({ command: run, slot: 2 }), { kind: 'resume', now: true, slot: 2 });
  assert.deepEqual(creditsCommand({ command: run, slot: 1 }), { kind: 'resume', now: true });
  const verify = { kind: 'verify', selector: 'abc', yes: false } as const;
  // A redo held before its first step leaves the passed check the latest: without `--again` it would be refused.
  assert.deepEqual(creditsCommand({ command: { ...verify, again: true }, slot: 1 }), { ...verify, again: true });
  assert.deepEqual(creditsCommand({ command: { kind: 'publish' }, slot: 1 }), { kind: 'publish' });
});
