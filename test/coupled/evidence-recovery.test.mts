import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { withCoupled } from '../helpers/coupled.mts';
import { LegacyCaptureFixture } from '../helpers/legacy-capture.mts';
import { TaskExecution, QuarantinedEvidenceError } from '../../src/workflow/execution.ts';
import { anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';
import { ProviderError, type ExecutionRequest } from '../../src/providers/types.ts';
import { writeExclusive } from '../../src/providers/storage.ts';
import { Workspace, WorkspaceError } from '../../src/persistence/workspace.ts';
import { syncResearch } from '../../src/workflow/sync.ts';

const longPath = Array.from({ length: 10 }, () => 'a'.repeat(90)).join('/') + '/research.txt';

test('real Fastify/Mongo: sync retains partial private capture when the external outcome is unknown', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const raw = 'event: synthetic_partial\ndata: {"research":"Useful partial research before a crash"}\n\n';
    let starts = 0;
    const execution = new TaskExecution(transfer, (_task, root) => {
      const byok = new LegacyCaptureFixture({
        root,

        response: async () => {
          throw new Error('No real provider request is allowed.');
        },
      });
      return {
        prepare: (...args) => byok.prepare(...args),
        cancel: (id) => byok.cancel(id),
        recoverKnown: (prepared) => byok.recoverKnown(prepared),
        async dispatch(prepared) {
          starts++;
          await writeExclusive(
            prepared.directory,
            'dispatch.json',
            canonicalTransportJson({ inputSha256: prepared.inputSha256, startedAt: new Date().toISOString() })
          );
          await writeExclusive(prepared.directory, 'response-0.sse', raw);
          throw new ProviderError('unknown');
        },
      };
    });
    await assert.rejects(
      execution.execute(workflow.tasks[0].id, 'SYNTHETIC unknown external outcome.', f.signal),
      ProviderError
    );
    const sync = new TaskExecution(transfer, () => {
      throw new Error('Sync must not construct an executor.');
    });
    assert(
      (await sync.sync(f.signal)).failures.some(
        ({ error }) => error instanceof ProviderError && error.kind === 'unknown'
      )
    );
    const inventory = await transfer.recover(f.signal);
    const found = [];
    for (const item of inventory.entries)
      if (item.kind === 'upload') {
        const content = await transfer.store.read(inventory.files[item.artifact.id]);
        if (content.toString() === raw) found.push(item);
      }
    assert.equal(found.length, 1);
    assert.equal(found[0].purpose, 'private_input');
    const id = (await session.entry()).executions[0].clientExecutionId;
    const pendingRaw = 'data: {"synthetic":"partial private bytes requiring credential-safe decoding"}';
    await writeExclusive(`${transfer.store.root}/executions/${id}`, 'response-1.pending.sse', pendingRaw);
    await fs.appendFile(`${transfer.store.root}/executions/${id}/response-0.sse`, 'Further useful bytes.');
    for (let attempt = 0; attempt < 2; attempt++) {
      const issues = (await sync.sync(f.signal)).failures;
      assert(issues.some(({ error }) => error instanceof ProviderError && error.kind === 'unknown'));
      assert(issues.some(({ error }) => error instanceof QuarantinedEvidenceError));
      assert.equal((await session.entry()).executions[0].quarantinedCapture, true);
    }
    const later = await transfer.recover(f.signal);
    for (const file of Object.values(later.files))
      assert.notEqual((await transfer.store.read(file)).toString(), pendingRaw);
    assert.equal(
      await fs.readFile(`${transfer.store.root}/executions/${id}/response-1.pending.sse`, 'utf8'),
      pendingRaw
    );
    assert(
      later.entries.length > inventory.entries.length,
      'later capture version is retained alongside the earlier bytes'
    );
    assert.equal(starts, 1);
    assert.equal((await session.entry()).executions[0].state, 'started');
  });
});

test('real Fastify/Mongo: lost initial input and dispatch receipts replay before the sole provider call', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await researchFixtures();
    for (const endpoint of ['/inputs', '/dispatch']) {
      const { session, transfer, workflow } = await f.start();
      let calls = 0;
      const factory = (_task: any, root: string) =>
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
                  'success',
                  0
                )
              )
            );
          },
        });
      f.loseNext((item: any) => item.path.endsWith(endpoint) && item.status === 200);
      await assert.rejects(
        new TaskExecution(transfer, factory).execute(
          workflow.tasks[0].id,
          'SYNTHETIC initial input recovery.',
          f.signal
        )
      );
      assert.equal(calls, 0);
      const local = (await session.entry()).executions[0];
      assert.equal(local.state, 'intent');
      const pending = (await session.entry()).operations.findLast((item: any) => item.state === 'pending');
      assert(pending);
      const synced = await new TaskExecution(transfer, () => {
        throw new Error('No provider in sync');
      }).sync(f.signal);
      assert(synced.failures.some(({ error }) => error instanceof ProviderError && error.kind === 'unknown'));
      assert.equal(calls, 0);
      await f.restart();
      const result = await new TaskExecution(transfer, factory).execute(
        workflow.tasks[0].id,
        'SYNTHETIC initial input recovery.',
        f.signal
      );
      assert.equal(result.outcome.failure, null);
      assert.equal(calls, 1);
      const requests = f.exchanges.filter((item: any) => item.body?.idempotencyKey === pending.key);
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0].body, requests[1].body);
      assert.equal(
        (await session.entry()).operations.find((item: any) => item.key === pending.key).state,
        'acknowledged'
      );
      await new TaskExecution(transfer, factory).execute(workflow.tasks[0].id, 'known outcome recovery', f.signal);
      assert.equal(calls, 1);
      f.advance(300000);
    }
  });
});

test('real Fastify/Mongo: a later invocation reads shared instructions through its own exact task binding', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const first = await f.start();
    f.advance(300000);
    const second = await f.start();
    assert.notEqual(first.workflow.id, second.workflow.id);
    const task = second.workflow.tasks[0];
    assert.equal(first.workflow.tasks[0].instructions.id, task.instructions.id);
    const file = await second.transfer.download(task.instructions, f.signal, task.id);
    assert.match((await second.transfer.store.read(file)).toString(), /SYNTHETIC private scouting/);
    await second.transfer.recover(f.signal);
  });
});

test('real Fastify/Mongo: Anthropic continuation is acknowledged privately before each call and never redispatched', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const shared = await researchFixtures();
    const research = {
      result: shared.outputs.find((value) => value.kind === 'scout')!,
      files: [{ path: 'research.txt', text: 'Complete synthetic research retained across restart.' }],
    };
    const key = 'sk-SYNTHETIC-COUPLED-ONLY-abcdef012345';
    const calls: any[] = [];
    let preparedRequest: ExecutionRequest;
    const factory = (_task: any, root: string) => {
      const executor = new LegacyCaptureFixture({
        root,

        response: async ({ body }) => {
          const sequence = calls.length;
          const local = (await session.entry()).executions[0];
          preparedRequest = JSON.parse(
            await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8')
          ).request;

          const inputs = await transfer.inputs(local.taskId, local.dispatch.executionId, f.signal);
          assert.equal(inputs.length, sequence + 1, 'server ack precedes actual external call');
          assert.equal(local.inputs[sequence].started, true, 'durable start precedes external call');
          const retained = await transfer.download(inputs[sequence].artifact, f.signal);
          const envelope = JSON.parse((await transfer.store.read(retained)).toString());
          assert.deepEqual(envelope.body, body);
          assert(!canonicalTransportJson(envelope).includes(key));
          calls.push(body);
          return streaming(
            sse(anthropicEvents(preparedRequest, research, sequence === 0 ? 'pause' : 'success', sequence))
          );
        },
      });
      return executor;
    };
    const execution = new TaskExecution(transfer, factory);
    const result = await execution.execute(
      workflow.tasks[0].id,
      'SYNTHETIC exact local request. Return complete structured research.',
      f.signal
    );
    assert.equal(calls.length, 2);
    assert.equal(result.outcome.failure, null);
    assert.equal(result.outcome.state, 'returned');
    const before = await session.currentTask(workflow.tasks[0].id, f.signal);
    assert.equal(before.acceptedInput.inputId, (await session.entry()).executions[0].inputs[0].receipt.inputId);
    await f.restart();
    await execution.deliver(result.prepared, result.outcome, f.signal);
    const again = await new TaskExecution(transfer, factory).execute(
      workflow.tasks[0].id,
      'ignored on known recovery',
      f.signal
    );
    await execution.deliver(again.prepared, again.outcome, f.signal);
    assert.equal(calls.length, 2);
    assert.equal(f.exchanges.filter((item: any) => item.path.endsWith('/dispatch')).length, 1);
    const recovered = await transfer.recover(f.signal);
    assert(recovered.entries.some((entry: any) => entry.kind === 'input'));
    assert(recovered.entries.some((entry: any) => entry.kind === 'full_output'));
    for (const entry of recovered.entries.filter(
      (entry: any) => entry.kind === 'upload' && entry.purpose === 'research_output'
    )) {
      const bytes = await transfer.store.read(recovered.files[entry.artifact.id]);
      assert(!bytes.includes(Buffer.from(result.prepared.request.system)));
      assert(!bytes.includes(Buffer.from(key)));
    }
  });
});

test('real Fastify/Mongo: public workspace rebuild survives cache loss and an unrelated unknown execution', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer } = await f.start('anthropic', true);
    const shared = await researchFixtures();
    const prompt = 'SYNTHETIC PRIVATE generated solve prompt, exact newlines\nDo not publish this input.';
    let calls = 0;
    const execution = new TaskExecution(
      transfer,
      (_task, root) =>
        new LegacyCaptureFixture({
          root,

          response: async () => {
            calls++;
            const local = (await session.entry()).executions.at(-1);
            const prepared = JSON.parse(await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8'));
            const task = prepared.request.task;
            const result: any = structuredClone(shared.outputs.find((output) => output.kind === task.kind));
            if ('problemVersionId' in result) result.problemVersionId = task.problemVersionId;
            if (task.kind === 'solve_preparation') result.preparedPrompt = prompt;
            if (task.kind === 'solve') result.snapshotId = null;
            const research = {
              result,
              files:
                task.kind === 'solve'
                  ? [
                      { path: 'proofs/work.txt', text: 'Useful incomplete proof with an explicit remaining gap.' },
                      { path: 'RESULT.JSON', text: 'A solver file must not collide with generated result metadata.' },
                      { path: longPath, text: 'A valid long research path remains supported.' },
                    ]
                  : [],
            };
            return streaming(sse(anthropicEvents(prepared.request, research, 'success', 0)));
          },
        })
    );
    await assert.rejects(
      Workspace.create(session),
      (error) => error instanceof WorkspaceError && error.reason === 'not_ready'
    );
    for (const kind of ['scout', 'novelty', 'solve_preparation', 'solve']) {
      const workflow = await session.refresh(f.signal);
      const task = workflow.tasks.find(
        (item: any) =>
          item.kind === kind && item.model.provider === 'anthropic' && ['ready', 'awaiting_input'].includes(item.state)
      );
      assert(task, `expected ${kind}`);
      const result = await execution.execute(task.id, `SYNTHETIC exact ${kind} input.`, f.signal);
      assert.equal(result.outcome.failure, null, kind);
      await execution.deliver(result.prepared, result.outcome, f.signal);
    }
    assert.equal(calls, 4);
    const pending = (await session.refresh(f.signal)).tasks.find(
      (item: any) => item.kind === 'solve' && item.model.provider === 'openai'
    );
    assert(pending);
    let unknownCalls = 0;
    const unknown = new TaskExecution(transfer, (_task, root) => {
      const byok = new LegacyCaptureFixture({
        root,

        response: async () => {
          throw new Error('No network');
        },
      });
      return {
        prepare: (...args) => byok.prepare(...args),
        cancel: (id) => byok.cancel(id),
        recoverKnown: (prepared) => byok.recoverKnown(prepared),
        async dispatch(prepared) {
          unknownCalls++;
          await writeExclusive(
            prepared.directory,
            'dispatch.json',
            canonicalTransportJson({ inputSha256: prepared.inputSha256, startedAt: new Date().toISOString() })
          );
          await writeExclusive(
            prepared.directory,
            'response-0.sse',
            'Useful private partial output from the unresolved execution.'
          );
          throw new ProviderError('unknown');
        },
      };
    });
    await assert.rejects(unknown.execute(pending.id, 'Independent synthetic second solve.', f.signal), ProviderError);
    // Recovery follows the interrupted owner's lease expiry, never a live takeover.
    f.advance(300000);
    const partial = await syncResearch(session.journal, f.service, session.accountId, session.receipt, f.signal);
    assert.equal(partial.failures.length, 1);
    assert(partial.files > 0);
    const workspace = await Workspace.create(session);
    const inventory = await transfer.recover(f.signal);
    const count = await workspace.publish(transfer, inventory);
    assert(count.files > 0);
    const tree = async (root: string) => {
      const result: Record<string, string> = {};
      for (const item of await fs.readdir(root, { recursive: true, withFileTypes: true }))
        if (item.isFile()) {
          const filename = `${item.parentPath}/${item.name}`;
          result[filename.slice(root.length + 1)] = (await fs.readFile(filename)).toString('base64');
        }
      return result;
    };
    const before = await tree(workspace.root);
    for (const content of Object.values(before)) assert(!Buffer.from(content, 'base64').includes(Buffer.from(prompt)));
    assert(Object.keys(before).some((name) => name.endsWith('/proofs/work.txt')));
    await fs.rm(workspace.root, { recursive: true });
    await fs.rm(transfer.store.root, { recursive: true });
    await assert.rejects(
      Workspace.open(workspace.root, session.accountId),
      (error) => error instanceof WorkspaceError && error.reason === 'missing'
    );
    const restored = await syncResearch(
      session.journal,
      f.service,
      session.accountId,
      session.receipt,
      f.signal,
      workspace.root
    );
    assert.equal(restored.files, count.files);
    assert.equal(restored.failures.length, 1, 'missing unknown executor cache must not prevent reconstruction');
    assert.deepEqual(await tree(restored.workspace!), before);
    assert.equal(calls, 4);
    assert.equal(unknownCalls, 1);
    const downloads = f.exchanges.filter((item: any) => item.method === 'GET' && item.path.endsWith('/content')).length;
    await syncResearch(session.journal, f.service, session.accountId, session.receipt, f.signal, workspace.root);
    assert.equal(
      f.exchanges.filter((item: any) => item.method === 'GET' && item.path.endsWith('/content')).length,
      downloads,
      'verified cache avoids repeated binary downloads'
    );
  });
});
