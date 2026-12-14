// #41 B05: `ch run <problem>` through the real CLI, Fastify and isolated Mongo with synthetic BYOK providers.
// Each run is a new attempt under one catalog problem; nothing is searched, substituted or re-injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { researchFixture } from '../helpers/research.mts';
import { ready } from '../helpers/resume-fixture.mts';
import { run } from '../helpers/go-v1-app.mts';
import { Accounts, accountFile } from '../../src/persistence/accounts.ts';
import { Journal, journalRoot } from '../../src/persistence/journal.ts';
import { login } from '../../src/workflow/entry.ts';
import { CONTRIBUTION_VERSION, BYOK_VERSION } from '../../src/workflow/readiness.ts';

async function catalogProblem(f: any, problemNo: number, catalogState = 'active') {
  const server: any = await coupledServer();
  const owner = await f.db.collectionOf(f.store, 'participants').findOne({});
  const { problem, version: v1 } = server.problemWithVersion(owner, {
    problemNo,
    title: `SYNTHETIC selected ${problemNo}`,
  });
  const v2 = server.exactVersion(v1);
  problem.currentVersionId = v2._id;
  problem.catalogState = catalogState;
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
  return { problem, v2 };
}

for (const both of [false, true])
  test(`real Fastify/Mongo: run adds isolated attempts under one problem (${both ? 'dual' : 'single'} vendor)`, {
    timeout: 300000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        let attempt = 1;
        const fixture = await researchFixture(f, async (request, research) => {
          if (research.result.kind === 'solve')
            research.result.publicSummary = `SYNTHETIC-ATTEMPT-${attempt}-PRIVATE-OUTPUT ${request.task.model.provider}`;
          return { research };
        });
        const { account, journal, options } = await ready(f, fixture, both);
        const target = await catalogProblem(f, 4100 + Number(both));
        const exit = await run(['run', String(target.problem.problemNo)], fixture.context, options);
        assert.equal(exit, 0, fixture.output());
        assert.match(fixture.output(), /Problem CH-41\d\d: SYNTHETIC selected/);
        const first = (await journal.latest(account.accountId))!;
        assert.equal(first.command, 'run');
        assert.equal(first.workflow!.selected!.admission, 'admitted');
        assert.equal(first.workflow!.status, 'completed');
        const firstCalls = fixture.calls.length;
        assert.deepEqual(
          [...new Set(fixture.calls.map((call) => call.request.task.kind))].sort(),
          ['novelty', 'solve', 'solve_preparation'].sort(),
          'a selected attempt never scouts'
        );
        assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'solve').length, both ? 2 : 1);

        // A second explicit run is a new attempt with fresh contexts and disjoint identities.
        attempt = 2;
        assert.equal(await run(['run', target.problem._id], fixture.context, options), 0, fixture.output());
        const second = (await journal.latest(account.accountId))!;
        assert.notEqual(second.invocationId, first.invocationId);
        assert.notEqual(second.workflow!.runId, first.workflow!.runId);
        assert.equal(second.workflow!.selected!.problem!.problemId, target.problem._id);
        for (const call of fixture.calls.slice(firstCalls))
          assert.equal(
            JSON.stringify(call.request).includes('SYNTHETIC-ATTEMPT-1-PRIVATE-OUTPUT'),
            false,
            'no earlier attempt output reaches a new attempt'
          );
        const ids = (entry: any) => entry.executions.map((value: any) => value.clientExecutionId);
        assert.equal(
          ids(second).some((id: string) => ids(first).includes(id)),
          false
        );
        const history = await f.service.call(
          'getProblemHistory',
          { problemRef: String(target.problem.problemNo) },
          undefined,
          account.receipt,
          f.signal
        );
        assert.deepEqual(
          new Set(history.attempts.map((value: any) => value.runId)),
          new Set([first.workflow!.runId, second.workflow!.runId])
        );
      },
      { v9: true }
    );
  });

// #46 B09: under the v7 (now v9) policy an OpenAI API-key screen runs the decision-(a) route through the Responses emulator:
// gpt-6-luna at effort low, one provider output cap for reasoning plus answer, never disabled-thinking claims.
test('real Fastify/Mongo: a go-v1.10 run screens with the joint-cap OpenAI API-key route, then solves', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const accounts = new Accounts(accountFile(fixture.context.env));
      const account = await login(accounts, f.service, fixture.context.version, f.signal);
      const key = 'sk-SYNTHETIC-ROUND-abcdef012345';
      await accounts.setup(
        account,
        { modes: { openai: 'api_key', anthropic: 'disabled' }, defaultProvider: 'openai' },
        { openai: key, anthropic: null },
        { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION }
      );
      const journal = new Journal(journalRoot(fixture.context.env));
      const options = { accounts, httpClient: f.http, executorFactory: fixture.factory, signal: f.signal };
      const target = await catalogProblem(f, 4150);
      assert.equal(await run(['run', String(target.problem.problemNo)], fixture.context, options), 0, fixture.output());
      const entry = (await journal.latest(account.accountId))!;
      assert.equal(entry.workflow!.plan.contractRevision, 'go-v1.10');
      assert.equal(entry.workflow!.status, 'completed');
      const screen = fixture.calls.find((call) => call.request.task.kind === 'novelty')!;
      assert.equal(screen.request.task.model.modelId, 'gpt-6-luna');
      assert.equal(screen.request.task.model.effort, 'low');
      assert.equal(screen.request.task.profile!.format, 'execution-profile-v7');
      assert.deepEqual(
        [screen.request.task.profile!.limits.maxOutputTokens, screen.request.task.profile!.limits.maxReasoningTokens],
        [8192, null]
      );
      // The screen receipt reports reasoning under the provider's default control, never disabled thinking.
      const receipt = f.exchanges.find(
        (exchange: any) => exchange.path.endsWith('/complete') && exchange.body.observation?.profile?.role === 'novelty'
      );
      assert.equal(receipt.status, 200);
      assert.equal(receipt.body.observation.profile.effective.thinking, 'provider_default');
      assert.equal(receipt.body.observation.profile.outputAccounting, 'includes_reasoning');
      assert(fixture.calls.some((call) => call.request.task.kind === 'solve'));
    },
    { v9: true }
  );
});

test('real Fastify/Mongo: invalid, unknown and refused runs never call a provider; a lost ACK replays its key', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const fixture = await researchFixture(f);
      const { account, journal, options } = await ready(f, fixture);
      const runs = () => f.exchanges.filter((exchange: any) => exchange.path === '/v1/selected-runs');
      assert.equal(await run(['run', 'not-a-problem'], fixture.context, options), 2, fixture.output());
      assert.equal(await run(['run', '987654'], fixture.context, options), 2, fixture.output());
      assert.match(fixture.output(), /No catalog problem "987654" is available/);
      assert.equal(runs().length, 0, 'the read-only preview stops before any start');
      assert.equal(await journal.latest(account.accountId), null);
      const resolved = await catalogProblem(f, 4200, 'prior_resolved');
      assert.equal(
        await run(['run', String(resolved.problem.problemNo)], fixture.context, options),
        0,
        fixture.output()
      );
      assert.match(
        fixture.output(),
        /was recorded but not started: the catalog records this problem as already resolved/
      );
      const refused = (await journal.latest(account.accountId))!;
      assert.equal(refused.workflow!.selected!.admission, 'refused');
      assert.equal(fixture.calls.length, 0);

      // The accepted start's reply is lost: resume replays the exact journaled request, never a new attempt.
      const target = await catalogProblem(f, 4201);
      f.loseNext((exchange: any) => exchange.path === '/v1/selected-runs' && exchange.status === 200);
      assert.equal(await run(['run', String(target.problem.problemNo)], fixture.context, options), 1, fixture.output());
      const pending = (await journal.latest(account.accountId))!;
      assert.equal(pending.workflow, null);
      // The interrupted command's worker lease must expire before another command may resume it.
      f.advance(120000);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      const recovered = (await journal.latest(account.accountId))!;
      assert.equal(recovered.invocationId, pending.invocationId);
      assert.equal(recovered.workflow!.status, 'completed');
      const keys = runs()
        .filter((exchange: any) => exchange.body?.invocationId === pending.invocationId)
        .map((exchange: any) => exchange.body.idempotencyKey);
      assert.equal(keys.length, 2);
      assert.equal(new Set(keys).size, 1, 'the same key and body were replayed');
      assert.equal(
        await f.db.collectionOf(f.store, 'local_workflows').countDocuments({ invocationId: pending.invocationId }),
        1
      );
      assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'novelty').length, 1);
      assert.equal(fixture.calls.filter((call) => call.request.task.kind === 'scout').length, 0);
    },
    { v9: true }
  );
});
