import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import type { HttpClient } from '../../src/http.ts';
import { run } from '../helpers/go-v1-app.mts';
import { resumeResearch, ResumeError } from '../../src/workflow/resume.ts';
import { ready, acknowledgeSettingsWithoutResearch, pause } from '../helpers/resume-fixture.mts';

test('real Fastify/Mongo: an unreceived newer start cannot allocate or fall back during resume', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const setup = await ready(f, fixture);
    const { account, journal, options } = setup;
    // Establish acknowledged settings before losing the next start response.
    await acknowledgeSettingsWithoutResearch(f, fixture, setup);
    f.loseNext((exchange: any) => exchange.path === '/v1/target-requests' && exchange.status === 200);
    assert.equal(await run(['go'], fixture.context, options), 1, fixture.output());
    const earlier = (await journal.latest(account.accountId))!;
    assert.equal(earlier.workflow, null);
    f.failBeforeNext((pathname: string) => pathname === '/v1/target-requests');
    assert.equal(await run(['go'], fixture.context, options), 1, fixture.output());
    const newer = (await journal.latest(account.accountId))!;
    assert.equal(newer.workflow, null);
    const calls = fixture.calls.length;
    f.advance(120000);
    assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
    const latest = (await journal.latest(account.accountId))!;
    assert.equal(latest.invocationId, newer.invocationId);
    assert.notEqual(latest.invocationId, earlier.invocationId);
    assert.equal(fixture.calls.length, calls);
    assert.equal(
      (await f.service.call('latestWorkflow', {}, undefined, account.receipt, f.signal)).workflow.invocationId,
      earlier.invocationId
    );
    assert.equal(f.exchanges.filter((exchange: any) => exchange.body?.invocationId === newer.invocationId).length, 0);
    f.advance(120000);
    assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
    assert.equal((await journal.latest(account.accountId))!.invocationId, newer.invocationId);
    assert.equal((await journal.latest(account.accountId))!.workflow, null);
    assert.equal(fixture.calls.length, calls);
    assert.match(fixture.output(), /pending start has no confirmed workflow/);
  });
});

test('real Fastify/Mongo: an intervening remote start cannot be superseded by uncertain-start recovery', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const setup = await ready(f, fixture);
    const { account, journal, options } = setup;
    await acknowledgeSettingsWithoutResearch(f, fixture, setup);
    f.failBeforeNext((pathname: string) => pathname === '/v1/target-requests');
    assert.equal(await run(['go'], fixture.context, options), 1, fixture.output());
    const pending = (await journal.latest(account.accountId))!;
    assert.equal(pending.startRequest!.settings.change, null, 'no settings CAS can protect this unused start key');
    let remoteId: string | null = null;
    const http: HttpClient = {
      async request(url, message, signal) {
        const response = await f.http.request(url, message, signal);
        if (url.pathname === '/v1/workflows/latest' && !remoteId) {
          const remote = await f.start();
          remoteId = remote.workflow.invocationId;
          await pause(f, remote.session);
        }
        return response; // Deliberately return the older latest projection after the new start commits.
      },
    };
    assert.equal(await run(['resume'], fixture.context, { ...options, httpClient: http }), 4, fixture.output());
    assert(remoteId);
    assert.equal(
      (await f.service.call('latestWorkflow', {}, undefined, account.receipt, f.signal)).workflow.invocationId,
      remoteId
    );
    assert.equal(f.exchanges.filter((exchange: any) => exchange.body?.invocationId === pending.invocationId).length, 0);
    assert.deepEqual(await journal.latest(account.accountId), pending);
    assert.equal(fixture.calls.length, 0);
  });
});

for (const kind of ['go', 'seed'] as const)
  test(`real Fastify/Mongo: resume retries latest selection when a concurrent ${kind} retains a newer intent`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const fixture = await researchFixture(f);
      const setup = await ready(f, fixture);
      const { account, accounts, journal, options } = setup;
      await acknowledgeSettingsWithoutResearch(f, fixture, setup);
      const select = journal.selectLatest.bind(journal);
      let newer: string | null = null;
      let conflicts = 0;
      journal.selectLatest = async (...args) => {
        if (!newer) {
          f.failBeforeNext(
            (pathname: string) => pathname === (kind === 'go' ? '/v1/target-requests' : '/v1/admin/scout-collections')
          );
          assert.equal(
            await run(kind === 'go' ? ['go'] : ['seed', '1'], fixture.context, options),
            1,
            fixture.output()
          );
          newer = (await journal.latest(account.accountId))!.invocationId;
        }
        const selected = await select(...args);
        if (!selected) conflicts++;
        return selected;
      };
      await assert.rejects(
        resumeResearch(
          journal,
          f.service,
          accounts,
          (await accounts.active())!,
          fixture.factory,
          fixture.view,
          f.signal
        ),
        (error: unknown) => error instanceof ResumeError && /no confirmed workflow/.test(error.message)
      );
      assert.equal(conflicts, 1);
      assert.equal((await journal.latest(account.accountId))!.invocationId, newer);
      f.advance(120000);
      await assert.rejects(
        resumeResearch(
          journal,
          f.service,
          accounts,
          (await accounts.active())!,
          fixture.factory,
          fixture.view,
          f.signal
        ),
        ResumeError
      );
      assert.equal((await journal.latest(account.accountId))!.invocationId, newer);
      assert.equal(f.exchanges.filter((exchange: any) => exchange.body?.invocationId === newer).length, 0);
      assert.equal(fixture.calls.length, 0);
    });
  });
