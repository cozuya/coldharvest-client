import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { apiProfileFixture } from '../helpers/api-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';

for (const provider of ['openai', 'anthropic'] as const) {
  test(`real Fastify/Mongo API profiles: ${provider} scout, cheap screen and frontier preparation with lost result ACK`, {
    timeout: 120000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start(provider, false, 'api_key');
        const api = await apiProfileFixture(f);
        let execution = new TaskExecution(started.transfer, api.factory);
        for (const role of ['scout', 'novelty', 'solve_preparation']) {
          const task = (await started.session.refresh(f.signal)).tasks[0];
          assert.equal(task.kind, role);
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(result.outcome.failure, null);
          assert.deepEqual(api.calls.at(-1)!.request.task.profile, task.profile);
          if (role === 'novelty') {
            f.loseNext((row: any) => row.path.endsWith('/complete') && row.status === 200);
            await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal));
            await f.restart();
            execution = new TaskExecution(started.transfer, () => {
              throw new Error('Recovery cannot probe or dispatch');
            });
            assert.deepEqual((await execution.sync(f.signal)).failures, []);
            assert.equal(api.calls.length, 2);
            execution = new TaskExecution(started.transfer, api.factory);
          } else await execution.deliver(result.prepared, result.outcome, f.signal);
        }
        assert.equal((await started.session.refresh(f.signal)).phase, 'solving');
        assert.equal(api.calls.length, 3);
      },
      { next: true }
    );
  });
  for (const mode of ['output', 'retrieval', 'missing_usage'] as const)
    test(`real Fastify/Mongo API profiles: ${provider} ${mode} failure transfers and survives restart`, {
      timeout: 90000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const started = await f.start(provider, false, 'api_key');
          const api = await apiProfileFixture(f);
          const execution = new TaskExecution(started.transfer, api.factory);
          const scout = started.workflow.tasks[0];
          const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
          const task = (await execution.deliver(first.prepared, first.outcome, f.signal)).tasks[0]!;
          assert.equal(task.kind, 'novelty');
          if (mode === 'output') api.scenario.outputTokens = 4097;
          if (mode === 'retrieval') api.scenario.toolCalls = 17;
          if (mode === 'missing_usage') api.scenario.missingUsage = true;
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(
            result.outcome.failure,
            mode === 'output' ? 'output_budget' : mode === 'retrieval' ? 'tool_limit' : 'unsupported_capability'
          );
          f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
          await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal));
          assert.equal(f.exchanges.findLast((row: any) => row.path.endsWith('/failure')).status, 200);
          await f.restart();
          const recovered = new TaskExecution(started.transfer, () => {
            throw new Error('No redispatch');
          });
          assert.deepEqual((await recovered.sync(f.signal)).failures, []);
          assert.equal(api.calls.length, 2);
          assert.equal((await started.session.refresh(f.signal)).status, 'paused');
        },
        { next: true }
      );
    });
}

test('real Fastify/Mongo API profiles: terminal rollback with overrun stops after lost failure ACK', {
  timeout: 90000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const started = await f.start('openai', false, 'api_key');
      const api = await apiProfileFixture(f);
      const execution = new TaskExecution(started.transfer, api.factory);
      const scout = started.workflow.tasks[0];
      const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
      const task = (await execution.deliver(first.prepared, first.outcome, f.signal)).tasks[0]!;
      assert.equal(task.kind, 'novelty');
      api.scenario.outputTokens = 4097;
      api.scenario.transform = (events) => {
        for (const event of events) if (event.type === 'response.completed') event.response.model = 'replacement-model';
        return events;
      };
      const result = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(result.outcome.failure, 'model_rollback');
      assert.equal(result.outcome.profile!.termination, 'output_budget');
      assert.equal(result.outcome.reportedUsage!.outputTokens, 4097);
      assert(result.outcome.research);
      f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
      await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal));
      const failure = f.exchanges.findLast((row: any) => row.path.endsWith('/failure'));
      assert.equal(failure.body.reason, 'model_rollback');
      assert.equal(failure.body.observation.profile.termination, 'output_budget');
      assert.equal(failure.body.observation.usage.outputTokens, 4097);
      assert.equal(failure.status, 200);
      await f.restart();
      const recovered = new TaskExecution(started.transfer, () => {
        throw new Error('No redispatch after rollback');
      });
      assert.deepEqual((await recovered.sync(f.signal)).failures, []);
      assert.equal(api.calls.length, 2);
      const workflow = await started.session.refresh(f.signal);
      assert.equal(workflow.status, 'stopped');
      assert.equal(workflow.pauseReason, 'model_rollback');
    },
    { next: true }
  );
});

for (const lost of [false, true])
  test(`real Fastify/Mongo API profiles: Anthropic exact continuation with lost ACK=${lost}`, {
    timeout: 90000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start('anthropic', false, 'api_key');
        const api = await apiProfileFixture(f);
        const execution = new TaskExecution(started.transfer, api.factory);
        const scout = started.workflow.tasks[0];
        const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
        const task = (await execution.deliver(first.prepared, first.outcome, f.signal)).tasks[0]!;
        api.scenario.pause = true;
        api.scenario.outputTokens = 2000;
        if (lost) f.loseNext((row: any) => row.path.endsWith('/continuation-inputs') && row.status === 200);
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        assert.equal(result.outcome.failure, lost ? 'storage' : null);
        assert.equal(result.outcome.responseTerminal, lost ? undefined : true);
        assert.equal(result.outcome.profile?.providerSubmission, 'submitted');
        assert.equal(api.calls.length, lost ? 2 : 3);
        if (!lost) {
          assert.equal(api.calls.at(-1)!.sequence, 1);
          assert.equal(api.calls.at(-1)!.body.messages.at(-1).role, 'assistant');
          assert.equal(result.outcome.reportedUsage!.outputTokens, 4000);
        }
        await f.restart();
        const recovered = new TaskExecution(started.transfer, () => {
          throw new Error('No second HTTP after recovery');
        });
        assert.deepEqual((await recovered.sync(f.signal)).failures, []);
        assert.equal(api.calls.length, lost ? 2 : 3);
      },
      { next: true }
    );
  });

test('real Fastify/Mongo API profiles: final-only tool cutoff retains useful research without a scientific assessment', {
  timeout: 90000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const started = await f.start('openai', false, 'api_key');
      const api = await apiProfileFixture(f);
      const execution = new TaskExecution(started.transfer, api.factory);
      const scout = started.workflow.tasks[0];
      const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
      const task = (await execution.deliver(first.prepared, first.outcome, f.signal)).tasks[0]!;
      api.scenario.finalOnly = true;
      api.scenario.toolCalls = 17;
      const result = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(result.outcome.failure, 'tool_limit');
      assert.equal(result.outcome.research!.result.kind, 'novelty');
      await execution.deliver(result.prepared, result.outcome, f.signal);
      const failure = f.exchanges.findLast((row: any) => row.path.endsWith('/failure'));
      assert.equal(failure.status, 200);
      assert(failure.body.partialOutput);
      assert.equal(await f.db.collectionOf(f.store, 'assessments').countDocuments({ 'payload.kind': 'novelty' }), 0);
      assert.equal((await started.session.refresh(f.signal)).status, 'paused');
      await f.restart();
      const recovered = new TaskExecution(started.transfer, () => {
        throw new Error('No redispatch');
      });
      assert.deepEqual((await recovered.sync(f.signal)).failures, []);
      assert.equal(api.calls.length, 2);
    },
    { next: true }
  );
});
