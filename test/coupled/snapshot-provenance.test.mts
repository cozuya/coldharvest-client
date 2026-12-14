import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { Workspace } from '../../src/persistence/workspace.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';
import { transportDigest } from '@coldharvest/contracts/go-v1';
import { digest } from '../../src/providers/storage.ts';

for (const provider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo snapshot: ${provider} captured bytes survive conflict, mutation, lost ACK and export reconstruction`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const { publishSyntheticNextPolicy } = await coupledServer();
        await publishSyntheticNextPolicy(f.store, 'synthetic-snapshot-capture', { openai: true, anthropic: true });
        const { session, transfer } = await f.start(provider, false, 'subscription');
        const native = await nativeProfileFixture(f);
        const execution = new TaskExecution(transfer, native.factory);
        for (const kind of ['scout', 'novelty', 'solve_preparation']) {
          const task = (await session.refresh(f.signal)).tasks[0];
          assert.equal(task.kind, kind);
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          await execution.deliver(result.prepared, result.outcome, f.signal);
        }
        const proof = Buffer.from('SYNTHETIC retained proof\r\n');
        const binary = Buffer.from([0, 255, 13, 10, 128]);
        native.scenario[provider === 'openai' ? 'execCommands' : 'bashCommands'] = [
          { write: 'argument.txt', writeBase64: proof.toString('base64') },
          { write: 'binary.bin', writeBase64: binary.toString('base64') },
          { write: 'result.json', writeText: 'SYNTHETIC captured file occupies the metadata name' },
        ];
        if (provider === 'anthropic') native.scenario.bashCommands.push({ runtimeWrite: 'cache.bin' });
        await native.save();
        const task = (await session.refresh(f.signal)).tasks.find(
          (task: any) => task.kind === 'solve' && task.model.provider === provider
        )!;
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        assert.equal(result.outcome.failure, null);
        const record = JSON.parse(await fs.readFile(path.join(result.prepared.directory, 'computation.json'), 'utf8'));
        assert.equal(record.files.length, provider === 'anthropic' ? 4 : 3, 'all fixture files were actually captured');
        const id = result.prepared.request.executionId;
        let oldArtifact: { id: string } | undefined;
        if (provider === 'anthropic') {
          const dispatch = (await session.entry()).executions.find((value: any) => value.clientExecutionId === id)!
            .dispatch!;
          oldArtifact = await transfer.upload(
            task.id,
            `snapshot-file:${id}:${await transportDigest('argument.txt')}`,
            await transfer.store.put(proof),
            'research_output',
            async () => ({
              kind: 'issued_dispatch',
              executionId: dispatch.executionId,
              dispatchId: dispatch.dispatchId,
            }),
            f.signal
          );
        }
        // The real capture already happened. A later edit cannot replace the retained original.
        const sandbox = JSON.parse(await fs.readFile(path.join(result.prepared.directory, 'sandbox.json'), 'utf8'));
        await fs.writeFile(path.join(sandbox.scratch, 'argument.txt'), 'SYNTHETIC later edit');
        f.loseNext((row: any) => row.path.endsWith('/snapshots') && row.status === 200);
        await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal), /Synthetic lost response/);
        const pending = (await session.entry()).operations.find((op: any) => op.label === 'snapshot:' + id)!;
        assert.equal(pending.state, 'pending');
        const savedBody = structuredClone(pending.body);
        await f.restart();
        const sync = new TaskExecution(transfer, () => {
          throw new Error('Snapshot recovery cannot create a provider');
        });
        assert.deepEqual((await sync.sync(f.signal)).failures, []);
        const after = await session.entry();
        const acknowledged = after.operations.find((op: any) => op.label === pending.label)!;
        assert.equal(acknowledged.state, 'acknowledged');
        assert.deepEqual(acknowledged.body, savedBody);
        const complete = after.operations.find((op: any) => op.label === 'complete:' + id)!;
        assert.equal(complete.state, 'acknowledged');
        const inventory = await transfer.recover(f.signal);
        const snapshot = inventory.snapshots.find((s: any) => s.taskId === task.id)!;
        assert(snapshot);
        const metadata = snapshot.manifest.entries.find((entry: any) => entry.relativePath === 'result-1.json')!;
        assert.equal(metadata.provenance?.origin, 'model_returned');
        assert.equal(
          JSON.parse((await transfer.store.read(inventory.files[metadata.artifact.id]!)).toString()).kind,
          'solve'
        );
        assert.equal(
          snapshot.manifest.entries.find((entry: any) => entry.relativePath === 'result.json')!.provenance?.origin,
          'final_capture'
        );
        for (const [name, bytes] of [
          ['argument.txt', proof],
          ['binary.bin', binary],
        ] as const) {
          const entry = snapshot.manifest.entries.find((e: any) => e.relativePath === name)!;
          assert.equal(entry.provenance?.origin, 'final_capture');
          assert.equal(entry.provenance?.execution, 'unverified');
          assert.equal(entry.artifact.sha256, digest(bytes));
          assert.deepEqual(await transfer.store.read(inventory.files[entry.artifact.id]!), bytes);
          assert.deepEqual((entry.provenance as any).computationLog, (complete.body as any).computation.log);
        }
        const full = after.uploads.find((u: any) => u.label === 'output:' + id)!;
        assert(
          (await transfer.store.read(full)).includes(Buffer.from('SYNTHETIC_RESULT_' + provider)),
          'the conflicting model copy remains in the full returned answer'
        );
        await session.refresh(f.signal);
        const workspace = await Workspace.create(session);
        await workspace.publish(transfer, inventory, f.signal);
        const logRef = (complete.body as any).computation.log;
        const log = JSON.parse((await transfer.store.read(inventory.files[logRef.id]!)).toString());
        for (const capture of log.files.filter((file: any) => file.provenance?.root === 'research')) {
          assert(
            snapshot.manifest.entries.some(
              (entry: any) =>
                entry.artifact.id ===
                (oldArtifact && capture.path === 'scratch/argument.txt' ? oldArtifact.id : capture.artifact.id)
            ),
            'snapshot reuses its exact computation artifact'
          );
        }
        assert(
          after.uploads.filter((upload: any) => upload.label.startsWith('snapshot-file:' + id)).length ===
            (oldArtifact ? 1 : 0),
          'new capture bytes are not uploaded twice'
        );
        const indexes = await fs.readdir(path.join(workspace.root, '.ch/exports'));
        const aliases = JSON.parse(
          await fs.readFile(
            path.join(workspace.root, '.ch/exports', indexes.find((name) => name.endsWith('.json'))!),
            'utf8'
          )
        );
        if (provider === 'anthropic') {
          const runtime = log.files.find((file: any) => file.provenance?.root === 'runtime');
          assert(runtime);
          assert.deepEqual(
            await fs.readFile(path.join(workspace.root, 'runtime', task.id, 'artifacts', runtime.artifact.id)),
            Buffer.from('runtime evidence\n')
          );
          assert(JSON.stringify(aliases).includes(runtime.artifact.id));
          // Issue 28 B06: a capture outside the accepted snapshot is readable as retained, not as the result.
          const executionId = (complete.body as any).executionId;
          assert.deepEqual(
            await fs.readFile(path.join(workspace.root, 'runtime', task.id, 'captured', executionId, runtime.path)),
            Buffer.from('runtime evidence\n')
          );
          const statusFiles = async (top: string) =>
            (await fs.readdir(path.join(workspace.root, top, task.id, 'captured'))).filter(
              (name) => name.startsWith(`${executionId}-`) && name.endsWith('.status.txt')
            );
          const [name] = await statusFiles('research');
          assert.deepEqual(await statusFiles('runtime'), [name], 'the runtime folder has the same status beside it');
          const status = await fs.readFile(path.join(workspace.root, 'research', task.id, 'captured', name!), 'utf8');
          assert(status.startsWith('ColdHarvest retained capture outside the accepted result.'));
          assert(status.includes('they are not part of that result'));
          assert(!status.includes('NOT an accepted result'));
        }
        // Accepted selections are never duplicated as recovered evidence or as unselected captures, even when
        // the snapshot reuses an earlier upload under a different artifact ID for the same bytes.
        await assert.rejects(fs.access(path.join(workspace.root, 'research', task.id, 'recovered')));
        const accepted = (complete.body as any).executionId;
        for (const name of ['argument.txt', 'binary.bin'])
          await assert.rejects(
            fs.access(
              path.join(
                workspace.root,
                'research',
                task.id,
                'captured',
                accepted,
                provider === 'anthropic' ? 'scratch' : '',
                name
              )
            )
          );
        assert(
          (await fs.readdir(path.join(workspace.root, '.ch/commands'))).some((name) =>
            name.startsWith((complete.body as any).executionId)
          )
        );
        const location = path.join('research', task.id, 'snapshots', snapshot.snapshotId);
        assert.deepEqual(await fs.readFile(path.join(workspace.root, location, 'argument.txt')), proof);
        assert.deepEqual(await fs.readFile(path.join(workspace.root, location, 'binary.bin')), binary);
        await fs.rm(workspace.root, { recursive: true });
        const freshStore = new EvidenceStore(path.join(f.scratch, 'reimport'), session.accountId, session.invocationId);
        const freshTransfer = new EvidenceTransfer(session, freshStore);
        const imported = await freshTransfer.recover(f.signal);
        assert.deepEqual(imported.snapshots, inventory.snapshots, 'all provenance and manifest identities roundtrip');
        const rebuilt = await Workspace.create(session, true);
        await rebuilt.publish(freshTransfer, imported, f.signal);
        assert.deepEqual(await fs.readFile(path.join(rebuilt.root, location, 'argument.txt')), proof);
        assert.deepEqual(await fs.readFile(path.join(rebuilt.root, location, 'binary.bin')), binary);
        assert.equal(
          (await native.audit()).filter((row: any) => row.kind === 'dispatch' && row.role === 'solve').length,
          1
        );
      },
      { next: true }
    );
  });
