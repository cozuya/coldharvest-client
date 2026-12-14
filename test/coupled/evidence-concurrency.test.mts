import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { withCoupled } from '../helpers/coupled.mts';
import { LegacyCaptureFixture } from '../helpers/legacy-capture.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { Journal, JournalError } from '../../src/persistence/journal.ts';

test('real Fastify/Mongo: continuation envelope survives journal failure before input registration', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const shared = await researchFixtures();
    let calls = 0,
      failed = false;
    const update = session.journal.update.bind(session.journal);
    session.journal.update = (account: string, invocation: string, change: (value: any) => void) =>
      update(account, invocation, (value: any) => {
        change(value);
        if (!failed && value.executions[0]?.inputs?.length === 2) {
          failed = true;
          throw new JournalError('busy');
        }
      });
    const execution = new TaskExecution(
      transfer,
      (_task, root) =>
        new LegacyCaptureFixture({
          root,

          response: async () => {
            calls++;
            const local = (await session.entry()).executions[0];
            const prepared = JSON.parse(await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8'));
            return streaming(
              sse(
                anthropicEvents(
                  prepared.request,
                  { result: shared.outputs.find((value) => value.kind === 'scout')!, files: [] },
                  'pause',
                  0
                )
              )
            );
          },
        })
    );
    const result = await execution.execute(workflow.tasks[0].id, 'Synthetic continuation journal recovery.', f.signal);
    session.journal.update = update;
    assert(failed);
    assert(result.outcome.failure);
    const envelope = await fs.readFile(`${result.prepared.directory}/submission-1.json`);
    const local = (await session.entry()).executions[0];
    assert.equal(local.inputs.length, 1);
    const sync = new TaskExecution(transfer, () => {
      throw new Error('No executor in sync');
    });
    assert.deepEqual((await sync.sync(f.signal)).failures, []);
    const inventory = await transfer.recover(f.signal);
    const matches = [];
    for (const item of inventory.entries)
      if (item.kind !== 'snapshot') {
        if ((await transfer.store.read(inventory.files[item.artifact.id])).equals(envelope)) matches.push(item);
      }
    assert.equal(matches.length, 1);
    assert.equal(matches[0].purpose, 'private_input');
    assert.equal((await transfer.inputs(local.taskId, local.dispatch.executionId, f.signal)).length, 1);
    assert.deepEqual((await sync.sync(f.signal)).failures, []);
    assert.equal(calls, 1);
  });
});

test('real Fastify/Mongo: concurrent original and replay acknowledgments preserve the first durable receipt', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const peer = new ResearchSession(
      new Journal(session.journal.root),
      f.service,
      session.accountId,
      session.receipt,
      session.invocationId
    );
    const file = await transfer.store.put(Buffer.from('Synthetic concurrent acknowledgment evidence.'));
    const authority = await session.authority(f.signal);
    const call = f.service.call.bind(f.service);
    for (const order of [
      [0, 1],
      [1, 0],
    ] as const) {
      const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const wire: any[] = [];
      let count = 0;
      f.service.call = async (operation: string, ...args: any[]) => {
        const index = count++;
        const response = await call(operation, ...args);
        assert.equal(operation, 'registerArtifact');
        assert(index < 2);
        wire[index] = response;
        arrived[index]!.resolve();
        await release[index]!.promise;
        return response;
      };
      const label = `concurrent-ack:${order.join('-')}`;
      const register = (owner: ResearchSession) =>
        owner.mutate(
          label,
          'registerArtifact',
          {},
          (key) => ({
            ...owner.mutation(key),
            workflowId: workflow.id,
            taskId: workflow.tasks[0].id,
            authority,
            purpose: 'private_input',
            sha256: file.sha256,
            byteLength: file.byteLength,
            mediaType: 'application/octet-stream',
          }),
          f.signal
        );
      const first = register(session);
      const settleFirst = first.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await arrived[0]!.promise;
      const second = register(peer);
      const settleSecond = second.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      const pending = [settleFirst, settleSecond];
      try {
        await arrived[1]!.promise;
        assert.equal(wire[0].replayed, false);
        assert.equal(wire[1].replayed, true);
        assert.equal(wire[0].idempotencyKey, wire[1].idempotencyKey);
        release[order[0]]!.resolve();
        const saved = await pending[order[0]]!;
        assert('value' in saved);
        release[order[1]]!.resolve();
        const replay = await pending[order[1]]!;
        assert('value' in replay);
        assert.deepEqual(replay.value, saved.value);
        const records = (await session.entry()).operations!.filter((item: any) => item.label === label);
        assert.equal(records.length, 1);
        assert.equal(records[0]!.state, 'acknowledged');
        assert.deepEqual(records[0]!.response, saved.value);
      } finally {
        release.forEach((gate) => gate.resolve());
        await Promise.all(pending);
        f.service.call = call;
      }
    }
  });
});

test('real Fastify/Mongo: concurrent recovery sessions atomically reuse mutation and upload intents', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const peer = new ResearchSession(
      new Journal(session.journal.root),
      f.service,
      session.accountId,
      session.receipt,
      session.invocationId
    );
    const peerTransfer = new EvidenceTransfer(peer, transfer.store);
    const file = await transfer.store.put(Buffer.from('Synthetic concurrent private artifact.'));
    const control = await session.authority(f.signal);
    const readyA = Promise.withResolvers<void>(),
      readyB = Promise.withResolvers<void>();
    const gateA = Promise.withResolvers<void>(),
      gateB = Promise.withResolvers<void>();
    const register = (owner: ResearchSession, ready: typeof readyA, gate: typeof gateA) =>
      owner.mutate(
        'concurrent-register-fixture',
        'registerArtifact',
        {},
        async (key) => {
          ready.resolve();
          await gate.promise;
          return {
            ...owner.mutation(key),
            workflowId: workflow.id,
            taskId: workflow.tasks[0].id,
            authority: control,
            purpose: 'private_input',
            sha256: file.sha256,
            byteLength: file.byteLength,
            mediaType: 'application/octet-stream',
          };
        },
        f.signal
      );
    const first = register(session, readyA, gateA),
      second = register(peer, readyB, gateB);
    await Promise.all([readyA.promise, readyB.promise]);
    gateA.resolve();
    const a = await first;
    gateB.resolve();
    const b = await second;
    assert.deepEqual(a, b);
    assert.equal(
      (await session.entry()).operations.filter((operation: any) => operation.label === 'concurrent-register-fixture')
        .length,
      1
    );
    const uploadReadyA = Promise.withResolvers<void>(),
      uploadReadyB = Promise.withResolvers<void>();
    const uploadGateA = Promise.withResolvers<void>(),
      uploadGateB = Promise.withResolvers<void>();
    const live = await session.authority(f.signal);
    const upload = (owner: EvidenceTransfer, ready: typeof uploadReadyA, gate: typeof uploadGateA) =>
      owner.upload(
        workflow.tasks[0].id,
        'concurrent-upload-fixture',
        file,
        'private_input',
        async () => {
          ready.resolve();
          await gate.promise;
          return live;
        },
        f.signal
      );
    const u1 = upload(transfer, uploadReadyA, uploadGateA),
      u2 = upload(peerTransfer, uploadReadyB, uploadGateB);
    await Promise.all([uploadReadyA.promise, uploadReadyB.promise]);
    uploadGateA.resolve();
    const uploaded = await u1;
    uploadGateB.resolve();
    assert.deepEqual(await u2, uploaded);
    const entries = (await session.entry()).uploads.filter((item: any) => item.label === 'concurrent-upload-fixture');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].finalized, true);
    await assert.rejects(
      session.journal.update(session.accountId, session.invocationId, (entry: any) => {
        entry.uploads.find((item: any) => item.id === entries[0].id).authority.workflowRevision++;
      }),
      JournalError
    );
  });
});
