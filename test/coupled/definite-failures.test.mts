// #54 B05: go-v1.10 settled failures through the real CLI, Fastify and isolated Mongo with synthetic API-key
// providers. A delivered output rejected by a named contract check settles with its evidence, so the invocation is
// never stranded, and nothing is redispatched across a lost acknowledgment, a restart and repeated syncs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { researchFixture } from '../helpers/research.mts';
import { ready } from '../helpers/resume-fixture.mts';
import { run } from '../helpers/go-v1-app.mts';

/** The 2026-11-08 shape, synthetic: an abstract-only material lead marked as a different statement. */
function abstractOnlyLead(research: any) {
  const retrieval = research.result.retrieval;
  const source = retrieval.sources[0];
  retrieval.materialLeads = [
    {
      id: 'synthetic-lead',
      source: { url: source.url, title: source.title, locator: source.locator, role: source.role },
      access: 'abstract_only',
      disposition: 'different_statement',
      comparison: 'SYNTHETIC comparison read from the abstract only.',
    },
  ];
}

async function catalogProblem(f: any, problemNo: number) {
  const server: any = await coupledServer();
  const owner = await f.db.collectionOf(f.store, 'participants').findOne({});
  const { problem, version: v1 } = server.problemWithVersion(owner, {
    problemNo,
    title: `SYNTHETIC settled ${problemNo}`,
  });
  const v2 = server.exactVersion(v1);
  problem.currentVersionId = v2._id;
  await f.db.inTransaction(f.store, async (session: any) => {
    for (const [name, doc] of [
      ['problems', problem],
      ['problem_versions', v1],
      ['problem_versions', v2],
    ])
      await f.db.insertValidated(f.store, name, doc, session);
    await f.db.insertValidated(
      f.store,
      'assessments',
      server.assessment(
        { kind: 'problem_version', id: v2._id },
        { kind: 'difficulty', stars: 2, modelPolicyId: null, rationale: 'SYNTHETIC difficulty.' }
      ),
      session
    );
  });
  return problem;
}

test('real Fastify/Mongo go-v1.10: a run screen rejected by a contract check ends the attempt; no redispatch', {
  timeout: 300_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f, async (request, research) => {
        if (request.task.kind === 'novelty') abstractOnlyLead(research);
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      const problem = await catalogProblem(f, 5401);
      // The settled failure receipt's acknowledgment is lost once; the CLI stops without repeating the screen.
      f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
      assert.notEqual(await run(['run', String(problem.problemNo)], fixture.context, options), 0, fixture.output());
      const failures = f.exchanges.filter((row: any) => row.path.endsWith('/failure'));
      // The lost reply may be retried within the command: always the same journaled receipt.
      assert.ok(failures.length >= 1);
      assert.equal(new Set(failures.map((row: any) => row.body.idempotencyKey)).size, 1);
      assert.equal(failures[0].body.executionStatus, 'failed');
      assert.equal(failures[0].body.settlement.cause, 'output_contract');
      assert.match(failures[0].body.settlement.check, /full text and an exact-statement comparison/);
      assert.notEqual(failures[0].body.observation.providerRequestId, null);
      // After a server restart, resume replays the exact receipt; repeated syncs change nothing.
      await f.restart();
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      for (let round = 0; round < 3; round++) await run(['sync'], fixture.context, options);
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.plan.contractRevision, 'go-v1.10');
      assert.deepEqual(
        [entry.workflow!.status, entry.workflow!.selected!.admission, entry.workflow!.selected!.reason],
        ['completed', 'ended', 'screen_failed']
      );
      assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'novelty').length, 1, 'one screen');
      assert.equal(fixture.calls.filter((call) => call.request.task.kind !== 'novelty').length, 0, 'no solve');
      const replays = f.exchanges.filter((row: any) => row.path.endsWith('/failure'));
      assert.ok(replays.every((row: any) => row.body.idempotencyKey === failures[0].body.idempotencyKey));
    },
    { v9: true }
  );
});
