import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { startGo } from '../../src/workflow/entry.ts';
import { CONTRIBUTION_VERSION } from '../../src/workflow/readiness.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { run } from '../helpers/go-v1-app.mts';
import { ready, pause } from '../helpers/resume-fixture.mts';

test('real Fastify/Mongo: seed checks the accepted server plan before using a retained unapproved API key', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const { account, accounts, journal, options } = await ready(f, fixture);
    await accounts.setup(
      (await accounts.active())!,
      {
        modes: { openai: 'disabled', anthropic: 'subscription' },
        defaultProvider: 'anthropic',
      },
      { openai: null, anthropic: 'sk-SYNTHETIC-ROUND-abcdef012345' },
      {
        contribution: CONTRIBUTION_VERSION,
        byok: null,
      }
    );
    await startGo(
      accounts,
      journal,
      f.service,
      (await accounts.active())!,
      fixture.context.version,
      f.scratch,
      null,
      f.signal
    );
    f.advance(120000);
    await f.start('anthropic');
    f.advance(120000);
    assert.equal(await run(['seed', '1'], fixture.context, options), 3, fixture.output());
    const latest = (await journal.latest(account.accountId))!;
    assert.equal(latest.command, 'seed');
    assert.equal(latest.workflow!.plan.settings.preferences.modes.anthropic, 'api_key');
    assert.equal(latest.workflow!.status, 'paused');
    assert.equal(latest.workflow!.pauseReason, 'unsupported_capability');
    assert.equal(latest.workflow!.lease, null);
    assert.equal(fixture.calls.length, 0);
    assert.equal((await accounts.active())!.settings.preferences.modes.anthropic, 'api_key');
    assert.equal((await accounts.active())!.disclosures.byok, null);
  });
});
for (const state of ['expired lease', 'paused'] as const)
  test(`real Fastify/Mongo: resume readiness gates ${state} acquisition against the pinned plan`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const fixture = await researchFixture(f);
      const { account, accounts, journal, options } = await ready(f, fixture);
      const entry = await startGo(
        accounts,
        journal,
        f.service,
        (await accounts.active())!,
        fixture.context.version,
        f.scratch,
        null,
        f.signal
      );
      const session = new ResearchSession(
        journal,
        f.service,
        account.accountId,
        account.receipt!,
        entry.invocationId,
        entry.workerId
      );
      if (state === 'paused') await pause(f, session);
      else f.advance(120000);
      const original = JSON.parse(await fs.readFile(accounts.location, 'utf8'));
      const boundary = f.exchanges.length;
      for (const missing of ['contribution', 'byok', 'key'] as const) {
        const changed = structuredClone(original);
        if (missing === 'key') changed.accounts[0].keys.anthropic = null;
        else changed.accounts[0].disclosures[missing] = 'outdated';
        // A newer local setup cannot weaken the already-authorized invocation's plan.
        changed.accounts[0].intent = {
          baseRevision: changed.accounts[0].settings.revision,
          change: { modes: { openai: 'subscription', anthropic: 'disabled' }, defaultProvider: 'openai' },
        };
        await fs.writeFile(accounts.location, JSON.stringify(changed), { mode: 0o600 });
        assert.equal(await run(['resume'], fixture.context, options), 3, fixture.output());
        assert.equal(fixture.calls.length, 0);
      }
      assert(!f.exchanges.slice(boundary).some((exchange: any) => exchange.path.endsWith('/resume')));
    });
  });

test('real Fastify/Mongo: lost accepted start followed by rejected go binds the authoritative original after lease expiry', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const { account, journal, options } = await ready(f, fixture);
    f.loseNext((exchange: any) => exchange.path === '/v1/target-requests');
    assert.equal(await run(['go'], fixture.context, options), 1);
    const first = (await journal.latest(account.accountId))!;
    assert.equal(first.workflow, null);
    assert.notEqual(await run(['go'], fixture.context, options), 0);
    const second = (await journal.latest(account.accountId))!;
    assert.notEqual(first.invocationId, second.invocationId);
    assert.equal(second.workflow, null);
    const beforeRecovery = await journal.load(account.accountId);
    assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
    assert.deepEqual(await journal.load(account.accountId), beforeRecovery, 'a live lease prevents journal writes');
    assert.equal(fixture.calls.length, 0);
    f.advance(120000);
    assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
    const starts = f.exchanges.filter((exchange: any) => exchange.path === '/v1/target-requests');
    assert.equal(starts.length, 3);
    assert.deepEqual(starts[0].body, starts[2].body);
    assert.equal(starts[1].body.invocationId, second.invocationId);
    const all = await journal.load(account.accountId);
    assert.equal(all.latest, first.invocationId);
    assert.deepEqual(
      all.invocations.find((value) => value.invocationId === second.invocationId),
      second
    );
  });
});

test('real Fastify/Mongo: a definitively rejected new start cannot replace the accepted latest on resume', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const { account, accounts, journal, options } = await ready(f, fixture);
    const first = await startGo(
      accounts,
      journal,
      f.service,
      (await accounts.active())!,
      fixture.context.version,
      f.scratch,
      null,
      f.signal
    );
    assert.equal(await run(['go'], fixture.context, options), 4, fixture.output());
    const rejected = (await journal.latest(account.accountId))!;
    assert(rejected.startRejected);
    assert.match(fixture.output(), /The new start was rejected; it authorized no new workflow/);
    assert.doesNotMatch(fixture.output(), /The invocation was retained\. Run/);
    assert.equal(await run(['sync'], fixture.context, options), 0, fixture.output());
    assert.doesNotMatch(fixture.output(), /start intent is retained; run/);
    f.advance(120000);
    assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
    assert.equal((await journal.latest(account.accountId))!.invocationId, first.invocationId);
    assert.equal(f.exchanges.filter((exchange: any) => exchange.path === '/v1/target-requests').length, 2);
    assert.equal(
      (await journal.load(account.accountId)).invocations.find((entry) => entry.invocationId === rejected.invocationId)!
        .startRejected,
      true
    );
  });
});
