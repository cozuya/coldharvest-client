import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transportLimits } from '@coldharvest/contracts/go-v1';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { critiqueInput } from '../../src/workflow/round.ts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';

test('real Fastify/Mongo snapshot: 256 long capture paths retain all bytes with an explicit bounded selection', {
  timeout: 300000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const { publishSyntheticNextPolicy } = await coupledServer();
      await publishSyntheticNextPolicy(f.store, 'synthetic-long-capture', { openai: true, anthropic: true });
      const { session, transfer } = await f.start('openai', false, 'subscription');
      const native = await nativeProfileFixture(f);
      const execution = new TaskExecution(transfer, native.factory);
      for (const kind of ['scout', 'novelty', 'solve_preparation']) {
        const task = (await session.refresh(f.signal)).tasks[0];
        assert.equal(task.kind, kind);
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        await execution.deliver(result.prepared, result.outcome, f.signal);
      }
      native.scenario.execCommands = [
        { fill: { files: 256, longPaths: true }, arguments: { cmd: 'SYNTHETIC write 256 long-path files' } },
      ];
      await native.save();
      const task = (await session.refresh(f.signal)).tasks[0];
      const result = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(result.outcome.failure, null);
      f.loseNext((row: any) => row.path.endsWith('/snapshots') && row.status === 200);
      await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal), /Synthetic lost response/);
      const pending = (await session.entry()).operations.find(
        (value: any) => value.label === 'snapshot:' + result.prepared.request.executionId
      )!;
      const body = structuredClone(pending.body);
      assert(Buffer.byteLength(JSON.stringify((body as any).manifest)) <= transportLimits.manifestBytes);
      await f.restart();
      assert.deepEqual(
        (
          await new TaskExecution(transfer, () => {
            throw new Error('Recovery must not create a provider');
          }).sync(f.signal)
        ).failures,
        []
      );
      const after = await session.entry();
      assert.deepEqual(after.operations.find((value: any) => value.label === pending.label)!.body, body);
      const inventory = await transfer.recover(f.signal);
      const snapshot = inventory.snapshots.find((value: any) => value.taskId === task.id)!;
      assert(snapshot);
      const metadata = snapshot.manifest.entries.find((entry: any) =>
        entry.relativePath.startsWith('snapshot-selection')
      )!;
      assert(metadata);
      assert.equal(metadata.provenance, undefined);
      const selection = JSON.parse((await transfer.store.read(inventory.files[metadata.artifact.id]!)).toString());
      assert(selection.omitted.length > 0);
      assert(snapshot.manifest.entries.some((entry: any) => entry.relativePath === 'result.json'));
      const all = [...snapshot.manifest.entries.filter((entry: any) => entry !== metadata), ...selection.omitted];
      const captured = all.filter((entry: any) => entry.provenance?.origin === 'final_capture');
      assert.equal(captured.length, 256);
      for (const entry of captured)
        assert.equal((await transfer.store.read(inventory.files[entry.artifact.id]!)).length, 0);
      const workflow = await session.refresh(f.signal);
      const critique = workflow.tasks.find((value: any) => value.kind === 'critique')!;
      assert(critique);
      const input = JSON.parse(await critiqueInput(execution, workflow, critique, f.signal));
      const files = input.evidence.filter(
        (item: any) => item.source === 'computation' && item.label.startsWith('files/')
      );
      assert.equal(files.length, 256, 'the full computation inventory survives bounded snapshot selection');
      assert(files.every((item: any) => item.text === ''));
      assert.deepEqual(input.omittedEvidence, []);
      assert.equal(
        (await native.audit()).filter((row: any) => row.kind === 'dispatch' && row.role === 'solve').length,
        1
      );
    },
    { next: true }
  );
});
