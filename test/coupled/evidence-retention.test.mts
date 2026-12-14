import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { withCoupled } from '../helpers/coupled.mts';
import { LegacyCaptureFixture } from '../helpers/legacy-capture.mts';
import { TaskExecution, QuarantinedEvidenceError, MissingEvidenceError } from '../../src/workflow/execution.ts';
import { anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';
import { ProviderError } from '../../src/providers/types.ts';
import { writeExclusive } from '../../src/providers/storage.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { Journal } from '../../src/persistence/journal.ts';
import { ServiceError } from '../../src/service/messages.ts';
import { syncResearch, SyncRecoveryError } from '../../src/workflow/sync.ts';

test('real Fastify/Mongo: expiry-only workflow projections retain their revision and remain readable', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, workflow } = await f.start();
    f.advance(300000);
    const projected = await session.refresh(f.signal);
    assert.equal(projected.revision, workflow.revision);
    assert.equal(projected.recovery, 'acquire_lease');
    assert.equal((await session.entry()).workflow!.recovery, 'acquire_lease');
  });
});

test('real Fastify/Mongo: malformed raw evidence stays private while its known failure is acknowledged', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    let calls = 0;
    const raw = 'event: broken\ndata: NOT JSON\n\n: substantive partial tail\n\n';
    const execution = new TaskExecution(
      transfer,
      (_task, root) =>
        new LegacyCaptureFixture({
          root,

          response: async () => {
            calls++;
            return streaming(raw, 65536);
          },
        })
    );
    const result = await execution.execute(workflow.tasks[0].id, 'Synthetic malformed response.', f.signal);
    assert.equal(result.outcome.failure, 'invalid_output');
    for (let attempt = 0; attempt < 2; attempt++) {
      const synced = await new TaskExecution(transfer, () => {
        throw new Error('No provider during sync');
      }).sync(f.signal);
      assert(synced.failures.some(({ error }) => error instanceof QuarantinedEvidenceError));
    }
    const local = (await session.entry()).executions[0];
    assert(
      (await session.entry()).operations.some(
        (operation: any) =>
          operation.label === `failure:${local.clientExecutionId}` && operation.state === 'acknowledged'
      )
    );
    assert.equal(await fs.readFile(`${result.prepared.directory}/response-0.pending.sse`, 'utf8'), raw);
    const inventory = await transfer.recover(f.signal);
    for (const file of Object.values(inventory.files))
      assert.notEqual((await transfer.store.read(file)).toString(), raw);
    const originalCall = f.service.call.bind(f.service);
    f.service.call = (operation: string, ...args: any[]) => {
      if (operation === 'getEvidence') throw new ServiceError('INVALID_RESPONSE');
      return originalCall(operation, ...args);
    };
    try {
      await assert.rejects(
        syncResearch(session.journal, f.service, session.accountId, session.receipt, f.signal),
        (error: unknown) =>
          error instanceof SyncRecoveryError &&
          error.cause instanceof ServiceError &&
          error.failures.some((failure) => failure.error instanceof QuarantinedEvidenceError)
      );
    } finally {
      f.service.call = originalCall;
    }
    assert.equal(calls, 1);
  });
});

test('real Fastify/Mongo: a growing capture drains its earlier interrupted upload before archiving the new version', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    let prepared: any;
    const execution = new TaskExecution(transfer, (_task, root) => {
      const byok = new LegacyCaptureFixture({
        root,

        response: async () => {
          throw new Error('No provider network');
        },
      });
      return {
        prepare: (...args) => byok.prepare(...args),
        cancel: (id) => byok.cancel(id),
        recoverKnown: (value) => byok.recoverKnown(value),
        async dispatch(value) {
          prepared = value;
          await writeExclusive(
            value.directory,
            'dispatch.json',
            canonicalTransportJson({ inputSha256: value.inputSha256, startedAt: new Date().toISOString() })
          );
          await writeExclusive(value.directory, 'response-0.sse', 'First useful partial capture.');
          throw new ProviderError('unknown');
        },
      };
    });
    await assert.rejects(execution.execute(workflow.tasks[0].id, 'Synthetic growing capture.', f.signal));
    f.loseNext((exchange: any) => exchange.method === 'PUT' && exchange.status === 200);
    const sync = new TaskExecution(transfer, () => {
      throw new Error('No provider');
    });
    assert((await sync.sync(f.signal)).failures.length > 0);
    const first = (await session.entry()).uploads.find((upload: any) => upload.label.includes('capture:'));
    assert(first && !first.finalized);
    await fs.appendFile(`${prepared.directory}/response-0.sse`, ' Later useful research.');
    await sync.sync(f.signal);
    const versions = (await session.entry()).uploads.filter((upload: any) => upload.label.includes('capture:'));
    assert.equal(versions.length, 2);
    assert(versions.every((upload: any) => upload.finalized));
    const old = await f.service.call(
      'getArtifact',
      { artifactId: first.artifact.id },
      undefined,
      session.receipt,
      f.signal
    );
    assert.equal(old.artifact.state, 'finalized');
    // A later capture is interrupted earlier: its upload exists, but no registration
    // operation does. Restart and expiry must preserve its intended dispatch authority.
    await fs.appendFile(`${prepared.directory}/response-0.sse`, ' Third partial version.');
    const mutate = session.mutate.bind(session);
    session.mutate = async (...args: any[]) => {
      if (args[1] === 'registerArtifact') throw new Error('Synthetic crash before registration intent.');
      return mutate(...args);
    };
    assert((await sync.sync(f.signal)).failures.length > 0);
    session.mutate = mutate;
    const orphan = (await session.entry()).uploads.find((upload: any) => !upload.finalized);
    assert(orphan);
    assert.equal(orphan.authority.kind, 'continuation_input');
    assert(
      !(await session.entry()).operations.some((operation: any) => operation.label === `upload:${orphan.id}:register`)
    );
    await fs.appendFile(`${prepared.directory}/response-0.sse`, ' Fourth and final partial version.');
    f.advance(300000);
    const restarted = new ResearchSession(
      new Journal(session.journal.root),
      f.service,
      session.accountId,
      session.receipt,
      session.invocationId
    );
    const restored = new EvidenceTransfer(
      restarted,
      new EvidenceStore(`${f.scratch}/evidence`, session.accountId, session.invocationId)
    );
    await new TaskExecution(restored, () => {
      throw new Error('No provider on restart');
    }).sync(f.signal);
    const all = (await restarted.entry()).uploads.filter((upload) => upload.label?.includes('capture:'));
    assert.equal(all.length, 4);
    assert(all.every((upload) => upload.finalized));
    const registration = (await restarted.entry()).operations?.find(
      (operation) => operation.label === `upload:${orphan.id}:register`
    );
    assert.equal((registration?.body as any).authority.kind, 'continuation_input');
  });
});

test('real Fastify/Mongo: literal and encoded file prompt echoes stay private and are acknowledged as failures', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await researchFixtures();
    for (const [encoding, prompt] of [
      ['literal', 'SYNTHETIC private prompt 27.'],
      ['literal', 'SYNTHETIC longer private prompt that must never appear in public research.'],
      ['json', 'SYNTHETIC "private" prompt\nwith multiple lines.'],
      ['nested', 'SYNTHETIC nested "private" prompt\nwith multiple lines.'],
    ] as const) {
      const { session, transfer, workflow } = await f.start();
      let calls = 0;
      let returnedText = '';
      const execution = new TaskExecution(
        transfer,
        (_task, root) =>
          new LegacyCaptureFixture({
            root,

            response: async () => {
              calls++;
              const local = (await session.entry()).executions[0];
              const prepared = JSON.parse(
                await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8')
              );
              const result: any = structuredClone(shared.outputs.find((value) => value.kind === 'scout'));
              const files = [];
              if (encoding === 'literal') result.outcome.candidate.title = prompt;
              else {
                returnedText = JSON.stringify({ system: prepared.request.system, user: prompt });
                if (encoding === 'nested') returnedText = JSON.stringify({ debug: returnedText });
                assert(!returnedText.includes(prompt));
                files.push({ path: 'debug.json', text: returnedText });
              }
              return streaming(sse(anthropicEvents(prepared.request, { result, files }, 'success', 0)));
            },
          })
      );
      const result = await execution.execute(workflow.tasks[0].id, prompt, f.signal);
      assert.equal(result.outcome.failure, null, 'the actual provider returned a structurally valid response');
      const sync = new TaskExecution(transfer, () => {
        throw new Error('No provider in sync');
      });
      assert.deepEqual((await sync.sync(f.signal)).failures, []);
      const entry = await session.entry(),
        id = entry.executions[0].clientExecutionId;
      const failure = entry.operations.find((operation: any) => operation.label === `failure:${id}`);
      assert.equal(failure.state, 'acknowledged');
      assert.equal(failure.body.partialOutput, null);
      assert(!entry.operations.some((operation: any) => operation.label === `complete:${id}`));
      const upload = entry.uploads.find((item: any) => item.label === `output:${id}`);
      assert.equal(upload.purpose, 'private_input');
      const inventory = await transfer.recover(f.signal);
      const content = await transfer.store.read(inventory.files[upload.artifact.id]);
      const retained = JSON.parse(content.toString()).research;
      if (encoding === 'literal') assert.equal(retained.result.outcome.candidate.title, prompt);
      else assert.equal(retained.files[0].text, returnedText);
      for (const item of inventory.entries)
        if (item.kind !== 'snapshot' && item.purpose === 'research_output')
          assert(!(await transfer.store.read(inventory.files[item.artifact.id])).toString().includes(prompt));
      assert.deepEqual((await sync.sync(f.signal)).failures, []);
      assert.equal(calls, 1);
      f.advance(300000);
    }
  });
});

test('real Fastify/Mongo: lost completion and failure replies replay after all executor and evidence cache loss', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const shared = await researchFixtures();
    for (const kind of ['complete', 'failure']) {
      const { session, transfer, workflow } = await f.start();
      let calls = 0;
      const execution = new TaskExecution(
        transfer,
        (_task, root) =>
          new LegacyCaptureFixture({
            root,

            response: async () => {
              calls++;
              const local = (await session.entry()).executions[0];
              const prepared = JSON.parse(
                await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8')
              );
              return streaming(
                sse(
                  anthropicEvents(
                    prepared.request,
                    {
                      result: shared.outputs.find((value) => value.kind === 'scout')!,
                      files: [],
                    },
                    kind === 'complete' ? 'success' : 'refusal',
                    0
                  )
                )
              );
            },
          })
      );
      const result = await execution.execute(workflow.tasks[0].id, 'Synthetic terminal response recovery.', f.signal);
      f.loseNext((item: any) => item.path.endsWith(`/${kind}`) && item.status === 200);
      await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal));
      const pending = (await session.entry()).operations.find((item: any) => item.operation === kind);
      assert.equal(pending.state, 'pending');
      await fs.rm(transfer.store.root, { recursive: true });
      await f.restart();
      f.advance(300000);
      const restarted = new Journal(session.journal.root);
      const synced = await syncResearch(restarted, f.service, session.accountId, session.receipt, f.signal);
      assert.deepEqual(synced.failures, []);
      assert.equal(synced.delivered, 1);
      const attempts = f.exchanges.filter((item: any) => item.body?.idempotencyKey === pending.key);
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0].body, attempts[1].body);
      const restored = (await restarted.load(session.accountId)).invocations.find(
        (item) => item.invocationId === session.invocationId
      )!;
      assert.equal(restored.operations!.find((item) => item.key === pending.key)!.state, 'acknowledged');
      assert.equal(
        (await syncResearch(restarted, f.service, session.accountId, session.receipt, f.signal)).delivered,
        0
      );
      assert.equal(calls, 1);
    }
  });
});

test('real Fastify/Mongo: missing terminal capture stays unresolved until restored without another provider call', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    for (const gap of ['missing', 'changed', 'legacy']) {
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
              const prepared = JSON.parse(
                await fs.readFile(`${root}/${local.clientExecutionId}/prepared.json`, 'utf8')
              );
              const output: any = structuredClone(
                shared.outputs.find((value) => value.kind === prepared.request.task.kind)
              );
              if ('problemVersionId' in output) output.problemVersionId = prepared.request.task.problemVersionId;
              return streaming(
                sse(
                  anthropicEvents(
                    prepared.request,
                    {
                      result: output,
                      files: [{ path: 'notes.txt', text: 'Useful returned research survives a missing capture.' }],
                    },
                    'success',
                    0
                  )
                )
              );
            },
          })
      );
      const result = await execution.execute(workflow.tasks[0].id, 'Synthetic missing evidence recovery.', f.signal);
      assert.equal(result.outcome.failure, null, gap);
      const file = `${result.prepared.directory}/response-0.sse`;
      const bytes = await fs.readFile(file);
      const receiptFile = `${result.prepared.directory}/outcome.json`;
      const receiptBytes = await fs.readFile(receiptFile);
      if (gap === 'missing') await fs.unlink(file);
      else if (gap === 'changed') await fs.writeFile(file, 'Changed synthetic retained bytes.');
      else {
        const legacy = JSON.parse(receiptBytes.toString());
        delete legacy.captures;
        delete legacy.capturesSha256;
        await fs.writeFile(receiptFile, JSON.stringify(legacy));
      }
      const sync = new TaskExecution(transfer, () => {
        throw new Error('No executor in sync');
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        assert((await sync.sync(f.signal)).failures.some(({ error }) => error instanceof MissingEvidenceError));
        const entry = await session.entry();
        assert.equal(entry.executions[0].missingCapture, true);
        assert(!entry.operations.some((item: any) => item.operation === 'complete'));
        assert(entry.uploads.some((item: any) => item.label.startsWith('output:') && item.finalized));
      }
      if (gap === 'missing') await writeExclusive(result.prepared.directory, 'response-0.sse', bytes.toString());
      else if (gap === 'changed') await fs.writeFile(file, bytes);
      else await fs.writeFile(receiptFile, receiptBytes);
      assert.deepEqual((await sync.sync(f.signal)).failures, []);
      assert.equal((await session.entry()).executions[0].missingCapture, false);
      assert(
        (await session.entry()).operations.some(
          (item: any) => item.operation === 'complete' && item.state === 'acknowledged'
        )
      );
      await fs.unlink(file);
      assert.deepEqual(
        (await sync.sync(f.signal)).failures,
        [],
        'centrally acknowledged captures survive local cache loss'
      );
      assert.equal(calls, 1);
      f.advance(300000);
    }
  });
});
