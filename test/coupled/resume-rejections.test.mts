import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { login } from '../../src/workflow/entry.ts';
import { run } from '../helpers/go-v1-app.mts';
import { ready, acknowledgeSettingsWithoutResearch } from '../helpers/resume-fixture.mts';

for (const rejection of ['SETUP_REQUIRED', 'FUNDED_MODE_UNAVAILABLE'] as const)
  for (const lost of [false, true])
    test(`real Fastify/Mongo: ${rejection} start rejection ${lost ? 'lost reply stops safely' : 'receipt restores earlier recovery'}`, {
      timeout: 180000,
    }, async (t) => {
      await withCoupled(t, async (f) => {
        const fixture = await researchFixture(f);
        const { account, journal, options } = await ready(f, fixture);
        assert.equal(await run(['go'], fixture.context, options), 0, fixture.output());
        const accepted = (await journal.latest(account.accountId))!;
        const calls = fixture.calls.length;
        await f.db.collectionOf(f.store, 'participants').updateOne(
          { _id: account.accountId },
          {
            $set: {
              cliModes: {
                openai: 'disabled',
                anthropic: rejection === 'SETUP_REQUIRED' ? 'disabled' : 'credits',
                google: 'disabled',
              },
              defaultProvider: rejection === 'SETUP_REQUIRED' ? null : 'anthropic',
            },
            $inc: { settingsRevision: 1 },
          }
        );
        if (lost) f.loseNext((exchange: any) => exchange.path === '/v1/target-requests' && exchange.status === 409);
        assert.equal(await run(['go'], fixture.context, options), lost ? 1 : 4, fixture.output());
        const rejected = (await journal.latest(account.accountId))!;
        assert.equal(Boolean(rejected.startRejected), !lost);
        assert.equal(await run(['resume'], fixture.context, options), lost ? 4 : 0, fixture.output());
        assert.equal(
          (await journal.latest(account.accountId))!.invocationId,
          lost ? rejected.invocationId : accepted.invocationId
        );
        assert.equal(
          (await journal.load(account.accountId)).invocations.find(
            (entry) => entry.invocationId === rejected.invocationId
          )!.startRejected,
          lost ? undefined : true
        );
        assert.equal(fixture.calls.length, calls);
      });
    });

for (const rejection of ['FORBIDDEN', 'SETTINGS_CONFLICT'] as const)
  test(`real Fastify/Mongo: lost ${rejection} start reply remains unconfirmed without replay`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const fixture = await researchFixture(f);
        const { account, accounts, journal, options } = await ready(f, fixture);
        assert.equal(await run(['go'], fixture.context, options), 0, fixture.output());
        const accepted = (await journal.latest(account.accountId))!;
        const callCount = fixture.calls.length;
        if (rejection === 'SETTINGS_CONFLICT') {
          const state = JSON.parse(await fs.readFile(accounts.location, 'utf8'));
          state.accounts[0].intent = {
            baseRevision: accepted.startRequest!.settings.baseRevision,
            change: state.accounts[0].settings.preferences,
          };
          await fs.writeFile(accounts.location, JSON.stringify(state), { mode: 0o600 });
        }
        const status = rejection === 'FORBIDDEN' ? 403 : 409;
        f.loseNext(
          (exchange: any) =>
            exchange.status === status &&
            exchange.path === (rejection === 'FORBIDDEN' ? '/v1/admin/scout-collections' : '/v1/target-requests')
        );
        assert.equal(
          await run(rejection === 'FORBIDDEN' ? ['seed', '1'] : ['go'], fixture.context, options),
          1,
          fixture.output()
        );
        const rejected = (await journal.latest(account.accountId))!;
        assert.equal(rejected.workflow, null);
        assert(!rejected.startRejected);
        assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
        const retained = (await journal.load(account.accountId)).invocations.find(
          (value) => value.invocationId === rejected.invocationId
        )!;
        assert.equal(retained.startRejected, undefined);
        assert.equal(retained.workflow, null);
        assert.equal((await journal.latest(account.accountId))!.invocationId, rejected.invocationId);
        const starts = f.exchanges.filter((exchange: any) => exchange.body?.invocationId === rejected.invocationId);
        assert.equal(starts.length, 1);
        assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
        assert.equal(
          f.exchanges.filter((exchange: any) => exchange.body?.invocationId === rejected.invocationId).length,
          1
        );
        assert.equal(fixture.calls.length, callCount);
      },
      { adminScout: false }
    );
  });

for (const code of ['POLICY_UNAVAILABLE', 'AUTH_EXPIRED', 'AUTH_REVOKED'] as const)
  test(`real Fastify/Mongo: definitive ${code} start rejection permits earlier recovery after repair`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const fixture = await researchFixture(f);
      const setup = await ready(f, fixture);
      const { account, accounts, journal, options } = setup;
      await acknowledgeSettingsWithoutResearch(f, fixture, setup);
      const accepted = (await journal.latest(account.accountId))!;
      const selectors = f.db.collectionOf(f.store, 'local_policy_selectors');
      const selector = await selectors.findOne({ _id: 'models' });
      if (code === 'POLICY_UNAVAILABLE') await selectors.deleteOne({ _id: 'models' });
      else
        await f.db
          .collectionOf(f.store, 'local_sessions')
          .updateMany(
            { ownerParticipantId: account.accountId },
            { $set: code === 'AUTH_REVOKED' ? { revokedAt: new Date() } : { expiresAt: new Date(0) } }
          );
      assert.equal(
        await run(['go'], fixture.context, options),
        code === 'POLICY_UNAVAILABLE' ? 4 : 3,
        fixture.output()
      );
      const rejected = (await journal.latest(account.accountId))!;
      assert(rejected.startRejected, code);
      assert.equal(rejected.workflow, null);
      assert.equal(fixture.calls.length, 0);
      if (code === 'POLICY_UNAVAILABLE') await selectors.insertOne(selector);
      else await login(accounts, f.service, fixture.context.version, f.signal);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      const resumed = (await journal.latest(account.accountId))!;
      assert.equal(resumed.invocationId, accepted.invocationId);
      assert.equal(resumed.workflow!.status, 'completed');
      assert.equal(
        f.exchanges.filter((exchange: any) => exchange.body?.invocationId === rejected.invocationId).length,
        1
      );
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'scout').length, 1);
    });
  });
