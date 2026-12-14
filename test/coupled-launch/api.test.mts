// Native API-key execution with a real isolated service and synthetic CLI processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { completionRecordSchema } from '@coldharvest/contracts/go-v2';
import { checkPublicationNativeAccess } from '../../src/launch/publish/author.ts';
import { runLaunchTask } from '../../src/launch/task.ts';
import { withLaunchCoupled } from '../helpers/launch-coupled.mts';
import { providerNatives, roleScenario } from '../helpers/launch-native.mts';

for (const provider of ['openai', 'anthropic'] as const) {
  test(provider + ': native API-key scout submits evidence to the isolated service', async (t) => {
    const key = 'sk-SYNTHETIC-NATIVE-' + (provider === 'openai' ? 'codex' : 'claude');
    await withLaunchCoupled(
      t,
      async (f) => {
        const { session, transfer, workflow } = await f.start('go');
        const header = workflow.tasks.find((t) => t.role === 'scout')!;
        const task = await session.task(header.id, f.signal);
        assert.equal(task.profile.harness, 'native_cli');
        const native = await providerNatives(
          f.scratch,
          (t) => ({ ...(t.profile.role === 'scout' ? roleScenario(t) : {}), nativeApiKey: true }),
          (p) => (p === provider ? key : null)
        );
        const executionsRoot = path.join(f.scratch, 'executions');
        const { lanes } = await f.service.call('listVerificationLanes', {}, undefined, f.account.receipt, f.signal);
        const verify = lanes.find((lane) => lane.statement.profile.model.provider === provider);
        assert.equal(verify?.proof.profile.harness, 'native_cli');
        assert.equal(verify?.proof.profile.model.mode, 'api_key');
        assert.ok(verify?.proof.profile.computation);
        const { lane: author } = await f.service.call(
          'readPublicationLane',
          {},
          undefined,
          f.account.receipt,
          f.signal,
          { provider }
        );
        assert.equal(author.profile.model.mode, 'api_key');
        assert.equal(author.profile.harness, 'native_cli');
        await checkPublicationNativeAccess(
          author,
          (task) => native.executor(task, path.join(f.scratch, 'author-readiness')),
          f.signal
        );
        const result = await runLaunchTask(
          {
            session,
            transfer,
            executionsRoot,
            executor: native.executor(task, executionsRoot),
            scope: f.signal,
            interrupt: f.signal,
          },
          header.id
        );
        assert.equal(result?.delivered, 'complete');
        const entry = await session.entry();
        const execution = entry.executions.find((e) => e.taskId === task.id)!;
        const upload = entry.uploads.find((u) => u.label === 'record:' + execution.clientExecutionId + ':complete')!;
        const record = await transfer.json(upload.artifact!, completionRecordSchema, f.signal);
        assert.equal(record.observation.adapter, 'native-cli');
        assert.equal(record.observation.actualCost.amountMicrousd, null);
        assert(!JSON.stringify([entry, record, await native.audits()]).includes(key));
        for (const upload of entry.uploads) {
          if (upload.artifact) assert(!(await transfer.download(upload.artifact, f.signal)).includes(key));
        }
      },
      {
        formalize: true,
        publish: true,
        routes: [
          { provider, mode: 'api_key' },
          { provider: provider === 'openai' ? 'anthropic' : 'openai', mode: 'subscription' },
        ],
      }
    );
  });
}
