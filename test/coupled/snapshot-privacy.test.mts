import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';

test('real Fastify/Mongo snapshot: a native captured private echo stays archived without a public snapshot', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const { publishSyntheticNextPolicy } = await coupledServer();
      await publishSyntheticNextPolicy(f.store, 'synthetic-snapshot-privacy', { openai: true, anthropic: true });
      const { session, transfer } = await f.start('openai', false, 'subscription');
      const native = await nativeProfileFixture(f);
      const execution = new TaskExecution(transfer, native.factory);
      for (const kind of ['scout', 'novelty', 'solve_preparation']) {
        const task = (await session.refresh(f.signal)).tasks[0];
        assert.equal(task.kind, kind);
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        await execution.deliver(result.prepared, result.outcome, f.signal);
      }
      let secret = '';
      const echo = new TaskExecution(transfer, (task, root) => {
        const adapter = native.factory(task, root);
        const dispatch = adapter.dispatch.bind(adapter);
        adapter.dispatch = async (...args: Parameters<typeof adapter.dispatch>) => {
          secret = args[0].request.system;
          native.scenario.execCommands = [
            { write: 'argument.txt', writeText: secret },
            { write: 'useful.txt', writeText: 'SYNTHETIC useful partial research\r\n' },
          ];
          await native.save();
          return dispatch(...args);
        };
        return adapter;
      });
      const task = (await session.refresh(f.signal)).tasks[0];
      assert.equal(task.kind, 'solve');
      const result = await echo.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(result.outcome.failure, null);
      f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
      await assert.rejects(echo.deliver(result.prepared, result.outcome, f.signal), /Synthetic lost response/);
      await f.restart();
      await new TaskExecution(transfer, () => {
        throw new Error('Private recovery cannot redispatch');
      }).sync(f.signal);
      const entry = await session.entry();
      const local = entry.executions.find((e: any) => e.taskId === task.id)!;
      assert.equal(local.withheldOutput, true);
      assert(
        entry.operations.some(
          (o: any) => o.label === 'failure:' + local.clientExecutionId && o.state === 'acknowledged'
        )
      );
      const inventory = await transfer.recover(f.signal);
      assert(!inventory.snapshots.some((s: any) => s.taskId === task.id));
      let retainedSecret = false,
        retainedPartial = false;
      for (const item of inventory.entries) {
        if (item.kind === 'snapshot' || item.taskId !== task.id) continue;
        const bytes = await transfer.store.read(inventory.files[item.artifact.id]!);
        if (item.purpose === 'research_output') assert(!bytes.includes(Buffer.from(secret)));
        else {
          retainedSecret ||= bytes.includes(Buffer.from(secret));
          retainedPartial ||= bytes.equals(Buffer.from('SYNTHETIC useful partial research\r\n'));
        }
      }
      assert(retainedSecret);
      assert(retainedPartial);
      assert.equal(
        (await native.audit()).filter((row: any) => row.kind === 'dispatch' && row.role === 'solve').length,
        1
      );
    },
    { next: true }
  );
});
