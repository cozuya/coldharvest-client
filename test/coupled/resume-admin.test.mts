import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { run } from '../helpers/go-v1-app.mts';
import { ready, exhausted } from '../helpers/resume-fixture.mts';

test('real Fastify/Mongo: lost start acknowledgment and server restart retain exact invocation', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const { account, journal, options } = await ready(f, fixture);
    f.loseNext((exchange: any) => exchange.path === '/v1/target-requests');
    assert.equal(await run(['go'], fixture.context, options), 1);
    const entry = (await journal.latest(account.accountId))!;
    assert.equal(entry.workflow, null);
    assert.equal(fixture.calls.length, 0);
    await f.restart();
    // The live worker lease prevents another process from sharing its authority.
    assert.equal(await run(['resume'], fixture.context, options), 4);
    assert.equal(fixture.calls.length, 0);
    f.advance(120000);
    assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
    assert.equal((await journal.latest(account.accountId))!.invocationId, entry.invocationId);
    const accepted = (await options.accounts.active())!;
    assert.equal(accepted.intent, null, 'acknowledged settings must not remain pending after a lost start reply');
    assert.deepEqual(accepted.settings, (await journal.latest(account.accountId))!.workflow!.plan.settings);
    const starts = f.exchanges.filter((exchange: any) => exchange.path === '/v1/target-requests');
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[0].body, starts[1].body);
  });
});

test('real Fastify/Mongo: five admin cycles count duplicate and rejected screens without solves', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    let cycle = 0;
    const fixture = await researchFixture(f, async (_request, research) => {
      assert.equal(research.result.kind, 'quick_screen');
      cycle++;
      if (research.result.kind === 'quick_screen' && cycle === 4) research.result.verdict = 'rejected';
      if (research.result.kind === 'quick_screen' && cycle === 5) research.result.verdict = 'deferred';
      if (research.result.kind === 'quick_screen' && research.result.candidate && cycle >= 4) {
        research.result.candidate.canonicalSourceIds = [`fixture:question-${cycle}`];
        research.result.candidate.title = `Synthetic distinct question ${cycle}`;
        research.result.candidate.aliases = [];
        research.result.candidate.questionLocator = `Question ${cycle}`;
        research.result.candidate.statement += ` Distinct case ${cycle}.`;
      }
      return { research };
    });
    const { account, journal, options } = await ready(f, fixture, true);
    assert.equal(await run(['seed', '5'], fixture.context, options), 0, fixture.output());
    const entry = (await journal.latest(account.accountId))!;
    assert.equal(fixture.calls.length, 5);
    assert(
      fixture.calls.every(
        (value) => value.request.task.kind === 'quick_screen' && value.request.task.model.provider === 'anthropic'
      )
    );
    assert.equal(entry.workflow!.cycles.consumed, 5);
    assert.equal(entry.workflow!.cycles.allowed, 5);
    assert.equal(
      Object.values(entry.workflow!.collection!).reduce((a, b) => a + b, 0),
      5
    );
    assert.deepEqual(entry.workflow!.collection, { saved: 1, duplicate: 2, rejected: 1, deferred: 1 });
    assert.equal(entry.workflow!.runId, null);
    assert.equal(entry.workspace, null);
    assert.match(fixture.output(), /Collection cycle 5\/5/);
    assert.equal(await run(['resume'], fixture.context, options), 0);
    assert.equal(fixture.calls.length, 5);
  });
});
test('real Fastify/Mongo: admin resume preserves consumed cycles and non-admin cannot forge capability', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    let calls = 0;
    const fixture = await researchFixture(f, async (_request, research) =>
      ++calls === 3 ? exhausted() : { research }
    );
    const { account, journal, options } = await ready(f, fixture);
    assert.equal(await run(['seed', '5'], fixture.context, options), 4, fixture.output());
    const before = (await journal.latest(account.accountId))!;
    assert.equal(before.workflow!.cycles.consumed, 3);
    assert.equal(
      Object.values(before.workflow!.collection!).reduce((a, b) => a + b, 0),
      2
    );
    assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
    const after = (await journal.latest(account.accountId))!;
    assert.equal(after.invocationId, before.invocationId);
    assert.equal(after.workflow!.cycles.consumed, 5);
    assert.equal(
      Object.values(after.workflow!.collection!).reduce((a, b) => a + b, 0),
      5
    );
    assert.equal(calls, 6);
  });
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const { accounts, options } = await ready(f, fixture);
      const state = JSON.parse(await fs.readFile(accounts.location, 'utf8'));
      state.accounts[0].capabilities.adminScout = true;
      await fs.writeFile(accounts.location, JSON.stringify(state), { mode: 0o600 });
      assert.equal(await run(['seed', '5'], fixture.context, options), 4, fixture.output());
      assert.match(fixture.output(), /did not authorize this admin/);
      assert.equal(fixture.calls.length, 0);
      assert(
        f.exchanges.some((exchange: any) => exchange.path === '/v1/admin/scout-collections' && exchange.status === 403)
      );
    },
    { adminScout: false }
  );
});
