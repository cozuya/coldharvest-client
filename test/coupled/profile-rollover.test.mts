import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { apiProfileFixture } from '../helpers/api-profiles.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';

for (const profiles of [true, false])
  for (const mode of ['subscription', 'api_key'] as const)
    test(`policy rollover preserves ${profiles ? 'profiled' : 'legacy'} ${mode} inputs and no-call restart recovery`, {
      timeout: 90000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const started = await f.start('openai', false, mode);
          const native = mode === 'subscription' ? await nativeProfileFixture(f) : null;
          const api = mode === 'api_key' ? await apiProfileFixture(f) : null;
          const execution = new TaskExecution(started.transfer, native?.factory ?? api!.factory);
          const scout = started.workflow.tasks[0];
          const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
          assert.equal(first.outcome.failure, null);
          const next = await execution.deliver(first.prepared, first.outcome, f.signal);
          const task = next.tasks[0]!;
          const originalPlan = structuredClone(next.plan);
          await (await coupledServer()).publishSyntheticProfilePolicy(f.store, 'synthetic-rollover');
          await f.restart();
          const refreshed = await started.session.refresh(f.signal);
          assert.deepEqual(refreshed.plan, originalPlan);
          assert.deepEqual(refreshed.tasks[0], task);
          assert.equal(!!task.profile, profiles);
          const screen = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(screen.outcome.failure, null);
          assert.equal(!!screen.outcome.profile, profiles);
          f.loseNext((row: any) => row.path.endsWith('/complete') && row.status === 200);
          await assert.rejects(execution.deliver(screen.prepared, screen.outcome, f.signal));
          await f.restart();
          const recovered = new TaskExecution(started.transfer, () => {
            throw new Error('Recovery cannot probe or dispatch');
          });
          assert.deepEqual((await recovered.sync(f.signal)).failures, []);
          assert.deepEqual((await started.session.refresh(f.signal)).plan, originalPlan);
        },
        { next: profiles }
      );
    });
