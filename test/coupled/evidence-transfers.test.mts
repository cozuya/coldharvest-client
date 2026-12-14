import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { withCoupled } from '../helpers/coupled.mts';
import { LegacyCaptureFixture } from '../helpers/legacy-capture.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer, type TransferProgress } from '../../src/workflow/transfer.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { Journal, JournalError, type Invocation } from '../../src/persistence/journal.ts';
import { ServiceError } from '../../src/service/messages.ts';
import { syncResearch } from '../../src/workflow/sync.ts';

test('real Fastify/Mongo: lost continuation acknowledgment is replayed after restart and never licenses a second call', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    for (const acknowledgedBeforeCrash of [false, true]) {
      let { session, transfer, workflow } = await f.start();
      const shared = await researchFixtures();
      const research = { result: shared.outputs.find((value) => value.kind === 'scout')!, files: [] };
      let calls = 0;
      const factory = (_task: any, root: string) =>
        new LegacyCaptureFixture({
          root,

          response: async () => {
            calls++;
            const local = (await session.entry()).executions[0];
            const prepared = JSON.parse(await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8'));
            return streaming(sse(anthropicEvents(prepared.request, research, 'pause', 0)));
          },
        });
      f.loseNext((exchange: any) => exchange.path.endsWith('/continuation-inputs') && exchange.status === 200);
      const execution = new TaskExecution(transfer, factory);
      const result = await execution.execute(
        workflow.tasks[0].id,
        'SYNTHETIC continuation acknowledgment recovery.',
        f.signal
      );
      assert.equal(calls, 1);
      assert.notEqual(result.outcome.failure, null);
      const entry = await session.entry(),
        local = entry.executions[0];
      assert.equal(local.inputs[1].receipt, null);
      assert.equal(local.inputs[1].started, false);
      const before = await transfer.inputs(local.taskId, local.dispatch.executionId, f.signal);
      assert.equal(before.length, 2);
      const pending = entry.operations.find((value: any) => value.operation === 'registerContinuationInput');
      assert.equal(pending.state, 'pending');
      // Completion does not settle a lost continuation acknowledgment. Its exact replay
      // must still run after the known failure has already been accepted.
      await execution.deliver(result.prepared, result.outcome, f.signal);
      if (acknowledgedBeforeCrash) {
        // Crash after saving the operation response, before copying its input receipt.
        await session.mutate(pending.label, 'registerContinuationInput', pending.params, () => pending.body, f.signal);
        assert.equal((await session.entry()).executions[0].inputs[1].receipt, null);
      }
      await fs.rm(`${transfer.store.root}/executions`, { recursive: true });
      await f.restart();
      f.advance(300000);
      session = new ResearchSession(
        new Journal(session.journal.root),
        f.service,
        session.accountId,
        session.receipt,
        session.invocationId
      );
      transfer = new EvidenceTransfer(
        session,
        new EvidenceStore(`${f.scratch}/evidence`, session.accountId, session.invocationId)
      );
      // Expired live authority does not prevent replay of the exact retained receipt.
      const sync = new TaskExecution(transfer, () => {
        throw new Error('Transfer-only sync must never construct an executor.');
      });
      assert.deepEqual((await sync.sync(f.signal)).failures, []);
      assert.equal(calls, 1);
      const after = await session.entry();
      assert.deepEqual(after.executions[0].inputs[1].receipt, before[1]);
      assert.equal(after.executions[0].inputs[1].started, false);
      const attempts = f.exchanges.filter(
        (item: any) => item.path.endsWith('/continuation-inputs') && item.body?.idempotencyKey === pending.key
      );
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0].body, attempts[1].body);
      await assert.rejects(
        session.journal.update(session.accountId, session.invocationId, (value: any) => {
          value.executions[0].inputs[1].receipt = null;
        }),
        JournalError
      );
      const different = await transfer.store.put(Buffer.from('different exact private input'));
      const artifact = await transfer.upload(
        local.taskId,
        'conflicting-private-input',
        different,
        'private_input',
        async () => ({
          kind: 'continuation_input',
          executionId: local.dispatch.executionId,
          dispatchId: local.dispatch.dispatchId,
        }),
        f.signal
      );
      await assert.rejects(
        f.service.call(
          'registerContinuationInput',
          { taskId: local.taskId },
          { ...pending.body, artifact },
          session.receipt,
          f.signal
        ),
        (error: unknown) => error instanceof ServiceError && error.code === 'IDEMPOTENCY_CONFLICT'
      );
      const inventory = await transfer.recover(f.signal);
      const second = inventory.entries.find((item: any) => item.kind === 'input' && item.inputId === before[1].inputId);
      assert(second);
      assert.deepEqual(
        await transfer.store.read(inventory.files[second.artifact.id]),
        await transfer.store.read(local.inputs[1])
      );
      f.advance(300000);
    }
  });
});

test('real Fastify/Mongo: chunk/finalization loss and input sequence/hash conflicts preserve exact bytes', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer: original, workflow } = await f.start();
    const progress: TransferProgress[] = [];
    const transfer = new EvidenceTransfer(session, original.store, async (event) => {
      progress.push(event);
    });
    const taskId = workflow.tasks[0].id;
    const bytes = Buffer.alloc(4 * 1024 * 1024 + 123, 0x61),
      retained = await transfer.store.put(bytes);
    f.loseNext((item: any) => item.method === 'PUT' && item.status === 200);
    await assert.rejects(
      transfer.upload(taskId, 'large-private', retained, 'private_input', () => session.authority(f.signal), f.signal)
    );
    assert.equal((await session.entry()).uploads[0].acknowledgedBytes, 0);
    assert(
      progress.every((event) => event.bytes === 0 && !event.complete),
      'lost chunk reply grants no reported acknowledgment'
    );
    f.loseNext((item: any) => item.path.endsWith('/finalize') && item.status === 200);
    await assert.rejects(
      transfer.upload(taskId, 'large-private', retained, 'private_input', () => session.authority(f.signal), f.signal)
    );
    assert(progress.some((event) => event.bytes === bytes.length && !event.complete));
    assert(!progress.some((event) => event.complete), 'lost finalize reply is not reported as retained');
    const artifact = await transfer.upload(
      taskId,
      'large-private',
      retained,
      'private_input',
      () => session.authority(f.signal),
      f.signal
    );
    assert.equal(
      f.exchanges.filter((item: any) => item.method === 'PUT' && item.path.endsWith('/chunks/0')).length,
      1,
      'lost chunk ack reconciled by offset'
    );
    assert(!(await session.entry()).operations.some((item: any) => item.state === 'pending'));
    assert(progress.some((event) => event.complete && event.bytes === bytes.length));
    assert.deepEqual(await transfer.store.read(await transfer.download(artifact, f.signal)), bytes);
    const download = new EvidenceTransfer(
      session,
      new EvidenceStore(`${f.scratch}/download-progress`, session.accountId, session.invocationId),
      async (event) => {
        progress.push(event);
      }
    );
    assert.deepEqual(await download.store.read(await download.download(artifact, f.signal)), bytes);
    const reads = progress.filter((event) => event.direction === 'download');
    assert(reads.some((event) => event.bytes === bytes.length && !event.complete));
    assert.equal(reads.at(-1)?.complete, true, 'only the digest-verified stored file is complete');
    const input = await session.mutate(
      'fixture-input',
      'registerInput',
      { taskId },
      async (key: string) => {
        const control = await session.authority(f.signal),
          task = await session.currentTask(taskId, f.signal);
        return {
          ...session.mutation(key),
          workflowRevision: control.workflowRevision,
          lease: control.lease,
          taskRevision: task.revision,
          artifact,
        };
      },
      f.signal
    );
    const dispatch = await session.mutate(
      'fixture-dispatch',
      'dispatch',
      { taskId },
      async (key: string) => {
        const control = await session.authority(f.signal),
          task = await session.currentTask(taskId, f.signal);
        return {
          ...session.mutation(key),
          workflowRevision: control.workflowRevision,
          lease: control.lease,
          taskRevision: task.revision,
          inputId: input.input.inputId,
          clientExecutionId: f.mutation().idempotencyKey,
        };
      },
      f.signal
    );
    const authority = {
      kind: 'continuation_input' as const,
      executionId: dispatch.dispatch.executionId,
      dispatchId: dispatch.dispatch.dispatchId,
    };
    const next = await transfer.upload(
      taskId,
      'continuation-one',
      await transfer.store.put(Buffer.from('SYNTHETIC next private envelope')),
      'private_input',
      async () => authority,
      f.signal
    );
    const control = await session.authority(f.signal),
      task = await session.currentTask(taskId, f.signal);
    const body = {
      ...f.mutation(),
      workflowRevision: control.workflowRevision,
      lease: control.lease,
      taskRevision: task.revision,
      executionId: authority.executionId,
      dispatchId: authority.dispatchId,
      sequence: 2,
      artifact: next,
    };
    await assert.rejects(
      f.service.call('registerContinuationInput', { taskId }, body, session.receipt, f.signal),
      (error: unknown) => error instanceof ServiceError && error.code === 'INVALID_TRANSITION'
    );
    const accepted = await f.service.call(
      'registerContinuationInput',
      { taskId },
      { ...body, ...f.mutation(), sequence: 1 },
      session.receipt,
      f.signal
    );
    assert.equal(accepted.effect, 'retention_only');
    await assert.rejects(
      f.service.call(
        'registerContinuationInput',
        { taskId },
        { ...body, ...f.mutation(), sequence: 1, artifact },
        session.receipt,
        f.signal
      ),
      (error: unknown) => error instanceof ServiceError && error.code === 'CONTENT_CONFLICT'
    );
    assert.deepEqual(
      (await transfer.inputs(taskId, authority.executionId, f.signal)).map((item: any) => item.sequence),
      [0, 1]
    );
  });
});

test('real Fastify/Mongo: an unuploaded initial input needs a new owner lease before archival without dispatch', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    let calls = 0;
    const execution = new TaskExecution(
      transfer,
      (_task, root) =>
        new LegacyCaptureFixture({
          root,

          response: async () => {
            calls++;
            throw new Error('Unsent input must not make a provider call.');
          },
        })
    );
    const upload = transfer.upload.bind(transfer);
    transfer.upload = async () => {
      throw new Error('Synthetic interruption before upload intent.');
    };
    await assert.rejects(execution.execute(workflow.tasks[0].id, 'Exact synthetic unsent input.', f.signal));
    transfer.upload = upload;
    const local = (await session.entry()).executions[0];
    assert.equal(local.inputs.length, 1);
    assert.equal(local.dispatch, null);
    assert.equal((await session.entry()).uploads.length, 0);
    f.advance(300000);
    const blocked = await syncResearch(session.journal, f.service, session.accountId, session.receipt, f.signal);
    assert.equal(blocked.failures.length, 1);
    assert(blocked.failures[0]!.error instanceof ServiceError);
    assert.equal(blocked.failures[0]!.error.code, 'LEASE_LOST');
    const retained = await transfer.store.read(local.inputs[0]);
    const owner = new ResearchSession(
      session.journal,
      f.service,
      session.accountId,
      session.receipt,
      session.invocationId,
      randomUUID()
    );
    const expired = await owner.refresh(f.signal);
    await owner.mutate(
      'recover-unsent-input',
      'resume',
      { workflowId: expired.id },
      (key) => ({ ...owner.mutation(key), workflowRevision: expired.revision, workerId: owner.workerId! }),
      f.signal
    );
    await session.journal.update(session.accountId, session.invocationId, (entry: Invocation) => {
      entry.workerId = owner.workerId!;
    });
    const call = f.service.call.bind(f.service);
    f.service.call = (operation: string, ...args: any[]) =>
      operation === 'latestWorkflow' ? Promise.resolve({ workflow: expired }) : call(operation, ...args);
    try {
      // Resume acquired after sync's observed projection and recorded its worker ID.
      // A stale read must not let sync borrow that live owner's new lease.
      const raced = await syncResearch(session.journal, f.service, session.accountId, session.receipt, f.signal);
      assert.equal(raced.failures.length, 1);
      assert(raced.failures[0]!.error instanceof ServiceError);
      assert.equal(raced.failures[0]!.error.code, 'LEASE_LOST');
      assert.equal((await session.entry()).uploads.length, 0);
    } finally {
      f.service.call = call;
    }
    // As in resume, only the newly granted owner can archive an undispatched input.
    const recovery = new TaskExecution(new EvidenceTransfer(owner, transfer.store), () => {
      throw new Error('Archival must not construct a provider.');
    });
    const result = await recovery.sync(f.signal);
    assert.equal(result.failures.length, 0);
    assert.deepEqual(await transfer.store.read(local.inputs[0]), retained);
    const inventory = await transfer.recover(f.signal);
    assert(
      inventory.entries.some(
        (item: any) => item.purpose === 'private_input' && item.artifact.sha256 === local.inputs[0].sha256
      )
    );
    assert.equal(calls, 0);
    assert.equal(f.exchanges.filter((item: any) => item.path.endsWith('/dispatch')).length, 0);
    assert.equal((await session.entry()).executions[0].inputs[0].started, false);
    f.advance(300000);
    assert.deepEqual(
      (await syncResearch(session.journal, f.service, session.accountId, session.receipt, f.signal)).failures,
      []
    );
  });
});

test('real Fastify/Mongo: unaccepted continuation after lease expiry retains private input, raw capture and known outcome', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const shared = await researchFixtures();
    let calls = 0;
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
    f.failBeforeNext((pathname: string) => pathname.endsWith('/continuation-inputs'));
    const result = await execution.execute(
      workflow.tasks[0].id,
      'Synthetic rejected continuation acknowledgment.',
      f.signal
    );
    assert(result.outcome.failure);
    const local = (await session.entry()).executions[0];
    assert.equal((await transfer.inputs(local.taskId, local.dispatch.executionId, f.signal)).length, 1);
    assert.equal(local.inputs[1].receipt, null);
    await f.restart();
    f.advance(300000);
    const restarted = new ResearchSession(
      new Journal(session.journal.root),
      f.service,
      session.accountId,
      session.receipt,
      session.invocationId
    );
    const recovered = new EvidenceTransfer(
      restarted,
      new EvidenceStore(`${f.scratch}/evidence`, session.accountId, session.invocationId)
    );
    const sync = await new TaskExecution(recovered, () => {
      throw new Error('No executor during sync');
    }).sync(f.signal);
    assert(sync.failures.some(({ error }) => error instanceof ServiceError && error.code === 'LEASE_LOST'));
    assert.equal(sync.delivered, 1);
    const again = await new TaskExecution(recovered, () => {
      throw new Error('No executor during repeated sync');
    }).sync(f.signal);
    assert(again.failures.length > 0, 'terminal failure must not hide an unaccepted continuation');
    assert.equal(calls, 1);
    const after = await restarted.entry();
    assert.equal(after.executions[0]!.inputs![1]!.receipt, null);
    assert.equal(after.executions[0]!.inputs![1]!.started, false);
    const inventory = await recovered.recover(f.signal);
    assert(
      inventory.entries.some(
        (item) =>
          item.kind !== 'snapshot' &&
          item.purpose === 'private_input' &&
          item.artifact.sha256 === local.inputs[1].sha256
      )
    );
    const raw = await fs.readFile(`${transfer.store.root}/executions/${local.clientExecutionId}/response-0.sse`);
    const contents = await Promise.all(
      inventory.entries
        .filter((item) => item.kind !== 'snapshot')
        .map((item) => recovered.store.read(inventory.files[item.artifact.id]!))
    );
    assert(contents.some((bytes) => bytes.equals(raw)));
    assert(
      after.operations?.some(
        (operation) => operation.label === `failure:${local.clientExecutionId}` && operation.state === 'acknowledged'
      )
    );
  });
});
