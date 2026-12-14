import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { runtimeCapabilityInput } from '@coldharvest/contracts/go-v1';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';
import { ProviderError } from '../../src/providers/types.ts';
import { digest } from '../../src/providers/storage.ts';

for (const provider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo runtime: ${provider} acknowledged capabilities survive pre-execution rejection and retry`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const { publishSyntheticNextPolicy } = await coupledServer();
        await publishSyntheticNextPolicy(f.store, 'synthetic-runtime-retry', { openai: true, anthropic: true });
        const { session, transfer } = await f.start(provider, false, 'subscription');
        const native = await nativeProfileFixture(f);
        const probes = path.join(native.bin, 'python-probes.ndjson');
        for (const command of ['python3', 'python']) {
          const success = provider === 'openai' && command === 'python3';
          await fs.writeFile(
            path.join(native.bin, command),
            `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(probes)}, ${JSON.stringify(command + '\n')});\n${success ? "console.log('Python 3.12.0');" : 'process.exit(1);'}\n`,
            { mode: 0o700 }
          );
        }
        native.env.PATH = native.bin + path.delimiter + process.env.PATH;
        const execution = new TaskExecution(transfer, native.factory);
        for (const kind of ['scout', 'novelty', 'solve_preparation']) {
          const task = (await session.refresh(f.signal)).tasks[0];
          assert.equal(task.kind, kind);
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(result.prepared.runtimeCapabilities, undefined);
          await execution.deliver(result.prepared, result.outcome, f.signal);
        }
        await native.save();
        const task = (await session.refresh(f.signal)).tasks.find(
          (value: any) => value.kind === 'solve' && value.model.provider === provider
        )!;
        const baseUser = taskUserInput(task);
        const first = await execution.execute(task.id, baseUser, f.signal, async (event) => {
          if (event.kind === 'activity' && event.activity === 'starting') throw new ProviderError('storage');
        });
        assert.equal(first.outcome.state, 'rejected_before_execution');
        const capabilities = first.prepared.runtimeCapabilities!;
        assert.deepEqual(capabilities.pythonCommands, provider === 'openai' ? ['python3'] : []);
        assert.equal(capabilities.preferredPython, provider === 'openai' ? 'python3' : null);
        assert.equal(first.prepared.request.user, baseUser + '\n\n' + runtimeCapabilityInput(capabilities));
        assert.equal(JSON.parse(first.prepared.input).user, first.prepared.request.user);
        const input = (await session.entry()).operations.find(
          (op: any) => op.label === `input:${first.prepared.request.executionId}:0`
        )!;
        assert.deepEqual((input.body as any).runtimeCapabilities, capabilities);
        assert.equal((input.body as any).artifact.sha256, digest(first.prepared.input));
        await execution.deliver(first.prepared, first.outcome, f.signal);
        const observed = await fs.readFile(probes, 'utf8');
        assert.equal(observed, 'python3\npython\n');
        native.scenario[provider === 'openai' ? 'execCommands' : 'bashCommands'] = [
          { write: 'argument.txt', writeText: 'SYNTHETIC retained proof' },
        ];
        await native.save();
        // Replace both probe implementations. An acknowledged retry must not execute either one.
        for (const command of ['python3', 'python'])
          await fs.writeFile(
            path.join(native.bin, command),
            `#!${process.execPath}\nthrow new Error('Unexpected reprobe');\n`
          );
        await f.restart();
        const paused = await session.refresh(f.signal);
        const workerId = (await session.entry()).workerId;
        await session.mutate(
          'fixture-runtime-resume',
          'resume',
          { workflowId: paused.id },
          (key: string) => ({
            ...session.mutation(key),
            workflowRevision: paused.revision,
            workerId,
            client: { name: 'coldharvest', version: 'synthetic-runtime-fixture', contractRevision: 'go-v1.5' },
          }),
          f.signal
        );
        const retry = await execution.execute(task.id, baseUser, f.signal);
        assert.equal(retry.outcome.failure, null);
        assert.notEqual(retry.prepared.request.executionId, first.prepared.request.executionId);
        assert.equal(retry.prepared.input, first.prepared.input);
        assert.deepEqual(retry.prepared.runtimeCapabilities, capabilities);
        assert.equal(await fs.readFile(probes, 'utf8'), observed);
        await execution.deliver(retry.prepared, retry.outcome, f.signal);
        const after = await session.entry();
        assert.equal(after.executions.filter((value: any) => value.taskId === task.id).length, 2);
        assert.equal(
          (await native.audit()).filter((row: any) => row.kind === 'dispatch' && row.role === 'solve').length,
          1
        );
      },
      { next: true }
    );
  });
