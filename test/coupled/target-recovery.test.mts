// #46 B09 (#48 B07, #54 B05: now go-v1.10): `ch target` recovery through the real CLI, Fastify and isolated Mongo with synthetic API-key
// providers and the v9 policy. Retained unknown calls and journaled withdrawals are compatibility evidence;
// the old Restart path is no longer installed.
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { researchProtocolVersion } from '@coldharvest/contracts/go-v1';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { run } from '../helpers/go-v1-app.mts';
import { Accounts, accountFile } from '../../src/persistence/accounts.ts';
import { Journal, journalRoot } from '../../src/persistence/journal.ts';
import { login } from '../../src/workflow/entry.ts';
import { CONTRIBUTION_VERSION, BYOK_VERSION } from '../../src/workflow/readiness.ts';
import { PromptCancelled } from '../../src/ui/local.ts';
import type { TargetDecision, TargetPrompts, TargetRecoveryChoice } from '../../src/workflow/target.ts';

const description =
  'SYNTHETIC: the class B question (Question B) at https://example.invalid/conjectures, full statement.';
const key = 'sk-SYNTHETIC-ROUND-abcdef012345';

/** OpenAI API key as the default provider (the joint-cap resolver and screen), Anthropic API key second. */
async function openaiKeys(f: any, fixture: Awaited<ReturnType<typeof researchFixture>>) {
  const accounts = new Accounts(accountFile(fixture.context.env));
  const account = await login(accounts, f.service, fixture.context.version, f.signal);
  await accounts.setup(
    account,
    { modes: { openai: 'api_key', anthropic: 'api_key' }, defaultProvider: 'openai' },
    { openai: key, anthropic: key },
    { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION }
  );
  return {
    account,
    journal: new Journal(journalRoot(fixture.context.env)),
    options: { accounts, httpClient: f.http, executorFactory: fixture.factory, signal: f.signal },
  };
}

function scripted(
  timeline: string[],
  texts: string[],
  decisions: TargetDecision[],
  recoveries: TargetRecoveryChoice[] = [],
  beforeRecovery?: () => Promise<void>
) {
  const offered: { state: string; options: readonly TargetRecoveryChoice[] }[] = [];
  const prompts: TargetPrompts = {
    async text() {
      const next = texts.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push('text');
      return next;
    },
    async decision(proposal) {
      const next = decisions.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push(`decision:${next}:${proposal.outcome}`);
      return next;
    },
    async recovery(state, options) {
      offered.push({ state, options });
      await beforeRecovery?.();
      const next = recoveries.shift();
      if (next === undefined) throw new PromptCancelled();
      timeline.push(`recovery:${next}:${state}`);
      return next;
    },
  };
  return { prompts, offered };
}

test('real Fastify/Mongo: an uncertain resolver call is never repeated; resume offers Withdraw or Later only', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const timeline: string[] = [];
      const fixture = await researchFixture(f, async (request, research) => {
        timeline.push(request.task.kind);
        if (request.task.kind === 'target_resolution')
          return new Response(JSON.stringify({ error: { type: 'server_error', message: 'SYNTHETIC outage' } }), {
            status: 500,
          });
        return { research };
      });
      const { account, journal, options } = await openaiKeys(f, fixture);
      // The failing command itself offers recovery; Later leaves the target paused and calls nothing.
      const first = scripted(timeline, [description], [], ['later']);
      const exit = await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts });
      assert.equal(exit, 4, 'a paused target exits as resumable, as before');
      assert.deepEqual(first.offered, [{ state: 'unknown', options: ['withdraw', 'later'] }]);
      // The server-issued joint-cap OpenAI API-key resolver: effort low, reasoning inside one provider cap. Checked
      // here, not in the outage callback, whose thrown assertion would look like the outage itself.
      const resolver = fixture.calls.find((call) => call.request.task.kind === 'target_resolution')!.request.task;
      assert.equal(resolver.model.effort, 'low');
      assert.equal(resolver.profile!.limits.maxReasoningTokens, null);
      assert.equal(resolver.profile!.limits.tokenEnforcement, 'provider_cap');
      const paused = (await journal.latest(account.accountId))!;
      assert.equal(paused.workflow!.status, 'paused');
      assert.equal(paused.workflow!.tasks[0]!.state, 'unknown');
      f.advance(120000);
      // Withdraw ends the target without repeating the uncertain call.
      const withdraw = scripted(timeline, [], [], ['withdraw']);
      assert.equal(
        await run(['resume'], fixture.context, { ...options, targetPrompts: withdraw.prompts }),
        0,
        fixture.output()
      );
      assert.deepEqual(timeline, ['text', 'target_resolution', 'recovery:later:unknown', 'recovery:withdraw:unknown']);
      const withdrawals = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-withdrawal'));
      assert.equal(withdrawals.length, 1);
      assert.equal(withdrawals[0].status, 200);
      assert.equal(f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-restart')).length, 0);
      const after = (await journal.latest(account.accountId))!;
      assert.equal(after.workflow!.selected!.admission, 'withdrawn');
      assert.equal(after.workflow!.selected!.problem, null);
      assert.equal(fixture.calls.length, 1, 'the uncertain resolver call is the only provider call');
    },
    { v9: true }
  );
});

/** Journals a recovery request exactly as a command would before its send was cut off (never received). */
async function journalWithdrawal(journal: Journal, accountId: string) {
  const entry = (await journal.latest(accountId))!;
  const workflow = entry.workflow!;
  const task = workflow.tasks[0]!;
  const key = randomUUID();
  const body = {
    protocol: researchProtocolVersion,
    idempotencyKey: key,
    workflowRevision: workflow.revision,
    lease: null,
    taskId: task.id,
  };
  await journal.update(accountId, entry.invocationId, (value) => {
    (value.operations ??= []).push({
      key,
      label: `withdraw-target:${task.id}`,
      operation: 'withdrawTarget',
      params: { workflowId: workflow.id },
      body,
      state: 'pending',
      response: null,
    } as any);
  });
  return key;
}

test('real Fastify/Mongo: a journaled Withdraw is replayed by resume without a terminal', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f, async (request, research) => {
        if (request.task.kind === 'target_resolution')
          return new Response(JSON.stringify({ error: { type: 'server_error', message: 'SYNTHETIC outage' } }), {
            status: 500,
          });
        return { research };
      });
      const { account, journal, options } = await openaiKeys(f, fixture);
      const timeline: string[] = [];
      const first = scripted(timeline, [description], [], ['later']);
      assert.equal(await run(['target'], fixture.context, { ...options, targetPrompts: first.prompts }), 4);
      const key = await journalWithdrawal(journal, account.accountId);
      f.advance(120000);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      const withdrawals = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/target-withdrawal'));
      assert.equal(withdrawals.length, 1);
      assert.equal(withdrawals[0].body.idempotencyKey, key, 'the exact journaled request is replayed');
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.selected!.admission, 'withdrawn');
      assert.equal(fixture.calls.length, 1, 'the uncertain call is never repeated');
    },
    { v9: true }
  );
});
