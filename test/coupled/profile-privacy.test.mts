import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { withCoupled } from '../helpers/coupled.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';

for (const provider of ['openai', 'anthropic'] as const)
  test(`${provider} profile failure quarantines private effort metadata, including older receipt replay`, {
    timeout: 90000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start(provider, false, 'subscription');
        const native = await nativeProfileFixture(f);
        native.scenario.mode = 'effort_echo';
        await native.save();
        const task = started.workflow.tasks[0];
        const execution = new TaskExecution(started.transfer, native.factory);
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        assert.equal(result.outcome.failure, 'model_rollback');
        assert.equal(result.outcome.identity.effectiveEffort, result.prepared.request.system);
        assert.equal(result.outcome.profile!.effective.effort, null);
        assert(
          (await fs.readFile(path.join(result.prepared.directory, 'stdout.ndjson'), 'utf8')).includes(
            result.prepared.request.system
          )
        );
        // A previously written receipt may still have the old public field. Delivery must
        // sanitize it too, without altering the retained private identity or provider result.
        result.outcome.profile!.effective.effort = result.prepared.request.system;
        const olderOutcome = {
          ...result.outcome,
          identity: {
            ...result.outcome.identity,
            requestId: result.prepared.request.system,
            sessionId: result.prepared.request.system,
            effectiveModel: result.prepared.request.system,
          },
        };
        await execution.deliver(result.prepared, olderOutcome, f.signal);
        const failure = f.exchanges.findLast((row: any) => row.path.endsWith('/failure'));
        assert.equal(failure.status, 200);
        assert(!JSON.stringify(failure.body).includes(result.prepared.request.system));
        assert.equal(failure.body.observation.profile.effective.effort, null);
        assert.equal(failure.body.observation.observedModelId, null);
        assert.equal(failure.body.observation.providerRequestId, null);
        assert.equal(failure.body.observation.providerSessionId, null);
        const inventory = await started.transfer.recover(f.signal);
        for (const item of inventory.entries) {
          if (item.kind !== 'snapshot' && item.purpose === 'research_output')
            assert(
              !(await started.transfer.store.read(inventory.files[item.artifact.id]!))
                .toString()
                .includes(result.prepared.request.system)
            );
        }
        const outputUpload = (await started.session.entry()).uploads.find(
          (item: any) => item.label === `output:${result.prepared.request.executionId}`
        );
        assert.equal(outputUpload.purpose, 'private_input');
        assert.equal((await started.session.refresh(f.signal)).status, 'stopped');
      },
      { next: true }
    );
  });

for (const provider of ['openai', 'anthropic'] as const)
  for (const profiles of [false, true])
    test(`${provider} replacement model evidence survives lost failure ACK profiles=${profiles}`, {
      timeout: 90000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const started = await f.start(provider, false, 'subscription');
          const native = await nativeProfileFixture(f);
          native.scenario.mode = 'rollback';
          await native.save();
          const task = started.workflow.tasks[0];
          const execution = new TaskExecution(started.transfer, native.factory);
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(result.outcome.failure, 'model_rollback');
          assert.equal(result.outcome.identity.effectiveModel, 'replacement-model');
          f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
          await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal));
          const failure = f.exchanges.findLast((row: any) => row.path.endsWith('/failure'));
          assert.equal(failure.status, 200);
          assert.equal(failure.body.observation.observedModelId, 'replacement-model');
          const calls = (await native.audit()).filter((row) => row.kind === 'dispatch').length;
          await f.restart();
          await new TaskExecution(started.transfer, () => {
            throw new Error('Recovery cannot call providers');
          }).sync(f.signal);
          const retained = await f.db
            .collectionOf(f.store, 'local_dispatches')
            .findOne({ _id: failure.body.executionId });
          assert.equal(retained.observation.observedModelId, 'replacement-model');
          assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, calls);
          assert.equal((await started.session.refresh(f.signal)).status, 'stopped');
        },
        { next: profiles }
      );
    });
