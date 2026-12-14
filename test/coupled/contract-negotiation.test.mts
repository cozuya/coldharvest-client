import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requiredContractRevision, researchProtocolVersion } from '@coldharvest/contracts/go-v1';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { ready } from '../helpers/resume-fixture.mts';
import { run } from '../helpers/go-v1-app.mts';
import { newInvocation } from '../../src/persistence/journal.ts';
import { settingsIntent } from '../../src/workflow/readiness.ts';
import path from 'node:path';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';

// Provider work and its acknowledgments; reads, evidence and transfers are not negotiated.
const providerWork = /\/(resume|heartbeat|continue-search|inputs|continuation-inputs|dispatch|complete|failure)$/;

test('real Fastify/Mongo: a go-v1.10 start under a go-v1.3 profiled policy is refused before any task', {
  timeout: 120000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const { account, journal, options } = await ready(f, fixture);
      assert.notEqual(await run(['go'], fixture.context, options), 0, fixture.output());
      const start = f.exchanges.filter((exchange: any) => exchange.path === '/v1/target-requests');
      assert.equal(start.length, 1);
      assert.equal(start[0].body.client.contractRevision, 'go-v1.10');
      assert.notEqual(start[0].status, 200);
      const latest = (await journal.latest(account.accountId))!;
      assert.equal(latest.startRejected, true);
      assert.equal(latest.workflow, null);
      assert.match(fixture.output(), /The new start was rejected; it authorized no new workflow/);
      assert.equal((await f.service.call('latestWorkflow', {}, undefined, account.receipt, f.signal)).workflow, null);
      assert(!f.exchanges.some((exchange: any) => providerWork.test(exchange.path)));
      assert.equal(fixture.calls.length, 0);
    },
    { profiles: true }
  );
});

test('real Fastify/Mongo: an existing go-v1.3 profiled invocation is never resumed or redispatched and stays readable', {
  timeout: 120000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const { accounts, journal, options } = await ready(f, fixture);
      const account = (await accounts.active())!;
      // Exactly what a go-v1.3 client journaled and sent before this upgrade (compare invocation 10).
      const entry = newInvocation({ kind: 'go', path: null }, f.scratch);
      entry.startRequest = {
        protocol: researchProtocolVersion,
        idempotencyKey: entry.startKey,
        invocationId: entry.invocationId,
        workerId: entry.workerId,
        client: { name: 'coldharvest', version: 'go-v1.3-client', contractRevision: 'go-v1.3' },
        settings: settingsIntent(account),
      };
      await journal.create(account.accountId, entry);
      const { workflow } = await f.service.call('startGo', {}, entry.startRequest, account.receipt, f.signal);
      assert.equal(requiredContractRevision(workflow.plan), 'go-v1.3');
      await journal.update(account.accountId, entry.invocationId, (value) => {
        value.workflow = workflow;
      });
      await accounts.accepted(account.accountId, entry.startRequest.settings, workflow.plan.settings);
      // Retained evidence from the older client can finish transfer after a crash without
      // granting the upgraded client a provider-work lease under the older contract.
      const session = new ResearchSession(journal, f.service, account.accountId, account.receipt!, entry.invocationId);
      const transfer = new EvidenceTransfer(
        session,
        new EvidenceStore(path.join(path.dirname(journal.root), 'evidence'), account.accountId, entry.invocationId)
      );
      const bytes = Buffer.from('SYNTHETIC retained older-contract research');
      const retained = await transfer.store.put(bytes);
      f.loseNext((exchange: any) => exchange.path.endsWith('/finalize') && exchange.status === 200);
      await assert.rejects(
        transfer.upload(
          workflow.tasks[0]!.id,
          'older-evidence',
          retained,
          'private_input',
          () => session.authority(f.signal),
          f.signal
        )
      );
      const before = f.exchanges.length;
      // While the old worker's lease is live, resume defers to it; after expiry it refuses the old contract.
      assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
      assert.match(fixture.output(), /still has a live worker lease/);
      assert.doesNotMatch(fixture.output(), /older research contract/);
      f.advance(120000);
      for (let attempt = 0; attempt < 2; attempt++)
        assert.equal(await run(['resume'], fixture.context, options), 4, fixture.output());
      assert.equal(fixture.output().match(/started under an older research contract/g)?.length, 2, fixture.output());
      assert(!f.exchanges.slice(before).some((exchange: any) => providerWork.test(exchange.path)));
      assert.equal(fixture.calls.length, 0);
      const read = (await f.service.call('latestWorkflow', {}, undefined, account.receipt, f.signal)).workflow!;
      assert.equal(read.id, workflow.id);
      assert.deepEqual(
        read.tasks.map((task: any) => [task.id, task.state, task.execution]),
        workflow.tasks.map((task: any) => [task.id, task.state, task.execution])
      );
      assert.equal((await journal.latest(account.accountId))!.invocationId, entry.invocationId);
      assert.equal(await run(['sync'], fixture.context, options), 0, fixture.output());
      const upload = (await session.entry()).uploads.find((value) => value.label === 'older-evidence')!;
      assert.equal(upload.finalized, true);
      assert.deepEqual(await transfer.store.read(await transfer.download(upload.artifact!, f.signal)), bytes);
      assert(!f.exchanges.slice(before).some((exchange: any) => providerWork.test(exchange.path)));
      assert.equal(fixture.calls.length, 0);
    },
    { profiles: true }
  );
});

// #46 B09: a v6 (go-v1.7) model policy refuses a newer start before any task; a target an older go-v1.7 client
// started there resumes under go-v1.7, with its own pinned profiles, and ends normally. #48 B07: likewise a v7
// (go-v1.8) policy refuses the go-v1.10 client's start, and a go-v1.8 target resumes under go-v1.8.
for (const { policy, older, options: policyOptions } of [
  { policy: 'v6', older: 'go-v1.7', options: { target: true } },
  { policy: 'v7', older: 'go-v1.8', options: { v7: true } },
  // #54 B05: the v8 (go-v1.9) policy refuses the go-v1.10 start, and a go-v1.9 target resumes under go-v1.9.
  { policy: 'v8', older: 'go-v1.9', options: { v8: true } },
] as const)
  test(`real Fastify/Mongo: a go-v1.10 start is refused under ${policy}; a ${older} target resumes under its own revision`, {
    timeout: 300000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const timeline: string[] = [];
        const fixture = await researchFixture(f, async (request, research) => {
          timeline.push(request.task.kind);
          return { research };
        });
        const { accounts, journal, options } = await ready(f, fixture);
        const account = (await accounts.active())!;
        const prompts = (decisions: string[]) => ({
          async text() {
            throw new Error('never retyped');
          },
          async decision(proposal: any) {
            const next = decisions.shift();
            timeline.push(`decision:${next}:${proposal.outcome}`);
            return next as any;
          },
        });
        const text =
          'SYNTHETIC: the class C question (Question C) at https://example.invalid/conjectures, full statement.';
        // The go-v1.10 client's own start is refused by the older policy before anything is created.
        assert.notEqual(
          await run(['target'], fixture.context, {
            ...options,
            targetPrompts: { ...prompts([]), text: async () => text },
          }),
          0
        );
        const refused = f.exchanges.filter((exchange: any) => exchange.path === '/v1/target-resolutions');
        assert.equal(refused.length, 1);
        assert.equal(refused[0].body.client.contractRevision, 'go-v1.10');
        assert.notEqual(refused[0].status, 200);
        assert.match(fixture.output(), /The new start was rejected; it authorized no new workflow/);
        assert.equal(fixture.calls.length, 0);
        // Exactly what an older client journaled and sent before this upgrade.
        const entry = newInvocation({ kind: 'target' }, f.scratch);
        entry.startRequest = {
          protocol: researchProtocolVersion,
          idempotencyKey: entry.startKey,
          invocationId: entry.invocationId,
          workerId: entry.workerId,
          client: { name: 'coldharvest', version: `${older}-client`, contractRevision: older },
          settings: settingsIntent(account),
          text,
        };
        await journal.create(account.accountId, entry);
        const { workflow } = await f.service.call('startTarget', {}, entry.startRequest, account.receipt, f.signal);
        assert.equal(workflow.plan.contractRevision, older);
        await journal.update(account.accountId, entry.invocationId, (value) => {
          value.workflow = workflow;
        });
        await accounts.accepted(account.accountId, entry.startRequest.settings, workflow.plan.settings);
        f.advance(120000);
        const before = f.exchanges.length;
        assert.equal(
          await run(['resume'], fixture.context, { ...options, targetPrompts: prompts(['decline']) }),
          0,
          fixture.output()
        );
        const resumed = f.exchanges.slice(before).filter((exchange: any) => exchange.path.endsWith('/resume'));
        assert(resumed.length >= 1);
        for (const exchange of resumed) assert.equal(exchange.body.client.contractRevision, older);
        assert.deepEqual(timeline, ['target_resolution', 'decision:decline:resolved']);
        const latest = (await journal.latest(account.accountId))!;
        assert.equal(latest.workflow!.plan.contractRevision, older);
        assert.equal(latest.workflow!.selected!.admission, 'withdrawn');
      },
      policyOptions
    );
  });
