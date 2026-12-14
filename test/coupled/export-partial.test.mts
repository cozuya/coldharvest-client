import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';
import { Workspace } from '../../src/persistence/workspace.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { digest } from '../../src/providers/storage.ts';

test('real Fastify/Mongo export: missing terminal response retains partial files and bounded command identities', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const { publishSyntheticNextPolicy } = await coupledServer();
      await publishSyntheticNextPolicy(f.store, 'synthetic-partial-export', { openai: true, anthropic: true });
      const { session, transfer } = await f.start('openai', false, 'subscription');
      const native = await nativeProfileFixture(f);
      const execution = new TaskExecution(transfer, native.factory);
      for (const kind of ['scout', 'novelty', 'solve_preparation']) {
        const task = (await session.refresh(f.signal)).tasks[0];
        assert.equal(task.kind, kind);
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        await execution.deliver(result.prepared, result.outcome, f.signal);
      }
      const command = 'SYNTHETIC {scratch}/proof.py ' + 'x'.repeat(9000);
      const publicCommand = command.replace('{scratch}', '<scratch>');
      const proof = Buffer.from('SYNTHETIC useful partial proof\r\n');
      native.scenario.roleModes = { solve: 'received_disconnect' };
      native.scenario.execCommands = [
        {
          write: 'partial.txt',
          writeBase64: proof.toString('base64'),
          arguments: { cmd: command },
          rawOutput: 'Chunk ID: synthetic\nProcess exited with code 0\nOutput:\npartial',
        },
      ];
      await native.save();
      const task = (await session.refresh(f.signal)).tasks[0];
      const result = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(result.outcome.state, 'unknown');
      assert(result.outcome.failure);
      await execution.deliver(result.prepared, result.outcome, f.signal);
      const after = await session.entry();
      const failure = after.operations.find(
        (value: any) => value.label === 'failure:' + result.prepared.request.executionId
      )!;
      assert.equal(failure.state, 'acknowledged');
      const inventory = await transfer.recover(f.signal);
      assert(!inventory.snapshots.some((value: any) => value.taskId === task.id));
      const logRef = (failure.body as any).computation.log;
      const log = JSON.parse((await transfer.store.read(inventory.files[logRef.id]!)).toString());
      assert.equal(log.commands[0].commandTruncated, true);
      assert.equal(log.commands[0].durationMs, null);
      assert.equal(log.commands[0].commandSha256, digest(publicCommand));
      const privateLog = JSON.parse(
        await fs.readFile(path.join(result.prepared.directory, 'computation.json'), 'utf8')
      );
      assert.notEqual(privateLog.commands[0].commandSha256, log.commands[0].commandSha256);
      const capture = log.files.find((file: any) => file.path === 'partial.txt')!;
      assert(capture);
      const workspace = await Workspace.create(session);
      await workspace.publish(transfer, inventory, f.signal);
      const relative = path.join('research', task.id, 'artifacts', capture.artifact.id);
      assert.deepEqual(await fs.readFile(path.join(workspace.root, relative)), proof);
      // Issue 28 B06: the unaccepted capture is also readable under its original name, with a status file
      // that says it is recovered evidence, not a result, and states capture completeness.
      assert(capture.provenance, 'modern logs carry provenance');
      const executionId = (failure.body as any).executionId;
      const recovered = path.join('research', task.id, 'recovered', executionId, capture.path);
      assert.deepEqual(await fs.readFile(path.join(workspace.root, recovered)), proof);
      const folder = path.join('research', task.id, 'recovered');
      const statuses = (await fs.readdir(path.join(workspace.root, folder))).filter(
        (name) => name.startsWith(`${executionId}-`) && name.endsWith('.status.txt')
      );
      assert.equal(statuses.length, 1);
      const statusName = path.join(folder, statuses[0]!);
      const status = await fs.readFile(path.join(workspace.root, statusName), 'utf8');
      for (const text of [
        'NOT an accepted result',
        'The service holds no accepted returned result for this execution',
        'they do not mean the provider finished',
        'Final capture does not certify which file bytes executed',
        'Final capture: ',
        `${recovered}: ${proof.length} bytes; SHA-256 ${capture.artifact.sha256}; research root`,
      ])
        assert(status.includes(text), text);
      const index = (await fs.readdir(path.join(workspace.root, '.ch/exports'))).filter((name) =>
        name.endsWith('.json')
      );
      const aliases = JSON.parse(
        await fs.readFile(path.join(workspace.root, '.ch/exports', index[0]!), 'utf8')
      ).aliases;
      assert(
        aliases.some(
          (alias: any) =>
            alias.kind === 'recovered_capture' && alias.physicalPath === recovered.split(path.sep).join('/')
        )
      );
      assert(!status.includes('artifacts/'), 'the immutable status lists no later-growing output records');
      // Publishing again into the same workspace is idempotent.
      await workspace.publish(transfer, await transfer.recover(f.signal), f.signal);
      assert.equal(await fs.readFile(path.join(workspace.root, statusName), 'utf8'), status);
      const summary = await fs.readFile(
        path.join(workspace.root, '.ch/commands', `${(failure.body as any).executionId}-${logRef.sha256}.txt`),
        'utf8'
      );
      assert(summary.includes('TRUNCATED display prefix'));
      assert(summary.includes('Duration: unknown'));
      assert(summary.includes(digest(publicCommand)));
      assert(summary.includes('Complete public command identity (host paths tokenized)'));
      assert(!summary.includes('Original command identity'));
      assert(!summary.includes(privateLog.commands[0].commandSha256));
      await fs.rm(workspace.root, { recursive: true });
      await f.restart();
      const fresh = new EvidenceTransfer(
        session,
        new EvidenceStore(path.join(f.scratch, 'reimport'), session.accountId, session.invocationId)
      );
      const rebuilt = await Workspace.create(session, true);
      await rebuilt.publish(fresh, await fresh.recover(f.signal), f.signal);
      assert.deepEqual(await fs.readFile(path.join(rebuilt.root, relative)), proof);
      assert.deepEqual(await fs.readFile(path.join(rebuilt.root, recovered)), proof);
      assert.equal(await fs.readFile(path.join(rebuilt.root, statusName), 'utf8'), status);
      assert.equal(
        (await native.audit()).filter((row: any) => row.kind === 'dispatch' && row.role === 'solve').length,
        1
      );
    },
    { next: true }
  );
});
