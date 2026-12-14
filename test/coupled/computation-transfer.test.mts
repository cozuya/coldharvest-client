import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { withCoupled } from '../helpers/coupled.mts';
import { ProviderError } from '../../src/providers/types.ts';
import { LegacyCaptureFixture } from '../helpers/legacy-capture.mts';
import { digest } from '../../src/providers/storage.ts';
import type { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { MissingEvidenceError, TaskExecution } from '../../src/workflow/execution.ts';
import { anthropicEvents, sse, streaming } from '../fixtures/api-provider.mts';
import { stagingPrefix } from '../../src/persistence/atomic-file.ts';
import { JournalError } from '../../src/persistence/journal.ts';
import { randomUUID } from 'node:crypto';

// This manually attached private record tests real-service transfer recovery, not native execution
// or server go-v1.4 orchestration qualification (which requires the later coupled server pin).
for (const gap of [
  'record',
  'file',
  'file-original',
  'transient-cache',
  'transient-read',
  'transient-cache-read',
  'gap-restored',
  'private-echo',
  'encoded-host',
  'encoded-command-host',
  'file-echo-loss',
  'cached-file',
  'cached-record',
  'remote-file',
  'remote-finalization-gap',
  'receiptless',
  'receiptless-corrupt',
  'receiptless-unrecorded',
  'receiptless-torn',
  'capture-incomplete',
  'unrepresentable-command',
] as const)
  test('real Fastify/Mongo: computation ' + gap + ' preserves receipts and private evidence', {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const { session, transfer, workflow } = await f.start();
      const shared = await researchFixtures();
      const research = { result: shared.outputs.find((value) => value.kind === 'scout')!, files: [] };
      let providerCalls = 0;
      const execution = new TaskExecution(transfer, (_task, root) => {
        const adapter = new LegacyCaptureFixture({
          root,

          response: async () => {
            providerCalls++;
            const local = (await session.entry()).executions[0];
            const prepared = JSON.parse(
              await fs.readFile(path.join(root, local.clientExecutionId, 'prepared.json'), 'utf8')
            );
            return streaming(sse(anthropicEvents(prepared.request, research)));
          },
        });
        if (gap.startsWith('receiptless')) {
          const original = adapter.dispatch.bind(adapter);
          adapter.dispatch = async (...args: Parameters<LegacyCaptureFixture['dispatch']>) => {
            await original(...args);
            if (gap === 'receiptless-corrupt') await fs.writeFile(path.join(args[0].directory, 'outcome.json'), '{');
            else await fs.rm(path.join(args[0].directory, 'outcome.json'));
            throw new ProviderError('storage');
          };
        }
        return adapter;
      });
      let returned;
      if (gap.startsWith('receiptless')) {
        await assert.rejects(execution.execute(workflow.tasks[0].id, 'Synthetic transfer recovery.', f.signal), {
          kind: 'storage',
        });
        const local = (await session.entry()).executions[0];
        const prepared = JSON.parse(
          await fs.readFile(
            path.join(transfer.store.root, 'executions', local.clientExecutionId, 'prepared.json'),
            'utf8'
          )
        );
        returned = { prepared, outcome: { failure: null } as any };
      } else returned = await execution.execute(workflow.tasks[0].id, 'Synthetic transfer recovery.', f.signal);
      assert.equal(returned.outcome.failure, null);
      const directory = returned.prepared.directory;
      const id = returned.prepared.request.executionId;
      const hostScratch = '/synthetic-host/home/owner/state/scratch/' + id;
      const useful =
        gap === 'encoded-host'
          ? hostScratch.replaceAll('/', '\\/')
          : gap === 'file-echo-loss'
            ? `Echo: ${returned.prepared.request.system} (end)`
            : gap === 'gap-restored'
              ? `written in ${hostScratch}/useful.txt`
              : 'useful';
      const persistentGap = ['record', 'file', 'file-echo-loss'].includes(gap);
      const record = {
        format: 'coldharvest-computation-record-v1',
        hostPaths: ['gap-restored', 'encoded-host', 'encoded-command-host'].includes(gap)
          ? [{ value: hostScratch, token: '<scratch>' }]
          : [],
        ...(gap === 'encoded-command-host' ? { encodedHostPath: true } : {}),
        commands:
          gap === 'unrepresentable-command'
            ? [
                {
                  sequence: 1,
                  command: '',
                  commandTruncated: false,
                  commandBytes: 0,
                  commandSha256: digest(''),
                  cwd: null,
                  exitCode: null,
                  durationMs: null,
                  output: 'invalid tool arguments',
                  truncated: false,
                },
              ]
            : [],
        omittedCommands: 0,
        files: [
          { path: 'useful.txt', sha256: digest(useful), byteLength: Buffer.byteLength(useful) },
          { path: 'lost.txt', sha256: digest('lost'), byteLength: 4 },
        ],
        omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
        ...(gap === 'capture-incomplete' ? { captureIncomplete: true } : {}),
        ...(gap === 'unrepresentable-command' ? { unrepresentableCommands: true } : {}),
        privateEcho: [
          'private-echo',
          'file-original',
          'transient-cache',
          'transient-read',
          'transient-cache-read',
          'cached-file',
          'cached-record',
          'remote-file',
          'remote-finalization-gap',
        ].includes(gap),
      };
      const text = canonicalTransportJson(record);
      await fs.mkdir(path.join(directory, 'computation/files'), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(directory, 'computation/files/useful.txt'), useful);
      if (gap !== 'file' && gap !== 'file-original' && gap !== 'gap-restored')
        await fs.writeFile(path.join(directory, 'computation/files/lost.txt'), 'lost');
      if (gap === 'file-original') {
        // The retained copy was lost, but the produced original survives; its bound digest admits it.
        const scratch = path.join(transfer.store.root, 'scratch', id);
        await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(scratch, 'lost.txt'), 'lost');
        await fs.writeFile(
          path.join(directory, 'sandbox.json'),
          JSON.stringify({ executionId: id, scratch, runtime: null }),
          { mode: 0o600 }
        );
      }
      if (gap !== 'record') await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
      const outcome = { ...returned.outcome, computation: { recordSha256: digest(text) } };
      if (gap === 'encoded-host' || gap === 'encoded-command-host') {
        let firstUploads: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          await execution.deliver(returned.prepared, outcome, f.signal);
          const entry = await session.entry();
          const complete = entry.operations.find((op: any) => op.label === 'complete:' + id)!;
          assert.equal(complete.state, 'acknowledged');
          assert.equal((complete.body as any).computation, undefined);
          assert(!entry.operations.some((op: any) => op.label === 'failure:' + id));
          assert.notEqual(entry.executions[0].withheldOutput, true);
          assert.equal(entry.uploads.find((u: any) => u.label === 'output:' + id)!.purpose, 'research_output');
          const privateFiles = entry.uploads.filter((u: any) => u.label.startsWith('computation-private:' + id + ':'));
          assert.equal(privateFiles.length, 3);
          assert(privateFiles.every((u: any) => u.purpose === 'private_input' && u.finalized));
          if (attempt === 0) firstUploads = entry.uploads;
          else assert.deepEqual(entry.uploads, firstUploads);
        }
        const recovered = await transfer.recover(f.signal);
        assert(Object.values(recovered.files).some((file: any) => file.sha256 === digest(useful)));
        assert.equal(providerCalls, 1);
        return;
      }
      if (gap === 'unrepresentable-command') {
        outcome.failure = 'storage';
        for (let attempt = 0; attempt < 2; attempt++)
          await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), MissingEvidenceError);
        const entry = await session.entry();
        const failure = entry.operations.find((operation: any) => operation.label === 'failure:' + id);
        assert.equal(failure?.state, 'acknowledged');
        assert.equal((failure!.body as any).reason, 'local_storage');
        assert.equal((failure!.body as any).partialOutput, null);
        assert.equal(entry.executions[0].missingComputation, true);
        const uploads = entry.uploads.filter((upload: any) =>
          upload.label.startsWith('computation-private:' + id + ':')
        );
        assert.equal(uploads.length, 3);
        assert(uploads.every((upload: any) => upload.purpose === 'private_input' && upload.finalized));
        const output = entry.uploads.find((upload: any) => upload.label === 'output:' + id)!;
        assert.equal(output.purpose, 'private_input');
        assert(output.finalized);
        const recovered = await transfer.recover(f.signal);
        assert(Object.values(recovered.files).some((file: any) => file.sha256 === digest(useful)));
        const derivative = await transfer.store.find(output.artifact!.sha256, output.artifact!.byteLength);
        assert(derivative);
        assert.deepEqual(JSON.parse((await transfer.store.read(derivative)).toString()).research, research);
        assert.equal(providerCalls, 1);
        return;
      }
      if (gap === 'gap-restored') {
        // The gap privately archives the derivative, then the terminal receipt is lost before sending.
        const originalMutate = session.mutate.bind(session);
        session.mutate = (async (...args: Parameters<typeof session.mutate>) => {
          if (args[0] === 'failure:' + id) throw new Error('synthetic lost failure receipt');
          return originalMutate(...args);
        }) as typeof session.mutate;
        try {
          await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), /lost failure receipt/);
        } finally {
          session.mutate = originalMutate;
        }
        const interrupted = await session.entry();
        assert.equal(
          interrupted.uploads.find((upload: any) => upload.label === 'output:' + id)!.purpose,
          'private_input'
        );
        assert.notEqual(interrupted.executions[0].withheldOutput, true);
        // Restored hash-bound evidence completes the result through a public successor derivative. This
        // transfer-test server pin refuses go-v1.4 computation evidence on its non-computation scout task
        // (CONTENT_CONFLICT); its real acceptance is C09 qualification. The client's complete request is kept.
        await fs.writeFile(path.join(directory, 'computation/files/lost.txt'), 'lost');
        await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), { code: 'CONTENT_CONFLICT' });
        const entry = await session.entry();
        const complete = entry.operations.find((operation: any) => operation.label === 'complete:' + id)!;
        assert.equal(complete.state, 'rejected');
        assert((complete.body as any).computation.log);
        assert(!entry.operations.some((operation: any) => operation.label === 'failure:' + id));
        assert.notEqual(entry.executions[0].withheldOutput, true);
        const successor = entry.uploads.find((upload: any) => upload.label === 'output:' + id + ':public')!;
        assert.equal(successor.purpose, 'research_output');
        assert.deepEqual((complete.body as any).fullOutput, successor.artifact);
        // The exact record and the original whose public form changed are archived privately.
        const archive = entry.uploads.filter((upload: any) =>
          upload.label.startsWith('computation-private:' + id + ':')
        );
        assert(archive.every((upload: any) => upload.purpose === 'private_input' && upload.finalized));
        assert(archive.some((upload: any) => upload.sha256 === digest(text)));
        assert(archive.some((upload: any) => upload.sha256 === digest(useful)));
        assert(!archive.some((upload: any) => upload.sha256 === digest('lost')));
        const published = entry.uploads.filter((upload: any) => upload.label.startsWith('computation:' + id + ':'));
        assert(published.every((upload: any) => upload.purpose === 'research_output' && upload.finalized));
        const tokenized = `written in <scratch>${'/'.repeat(Buffer.byteLength(hostScratch) - 9)}/useful.txt`;
        assert(published.some((upload: any) => upload.sha256 === digest(tokenized)));
        assert(!published.some((upload: any) => upload.sha256 === digest(useful)));
        assert.equal(providerCalls, 1);
        return;
      }
      if (gap === 'capture-incomplete') {
        const scratch = path.join(transfer.store.root, 'scratch', id);
        await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(scratch, 'missed-checkpoint.txt'), 'surviving failed capture');
        await fs.writeFile(
          path.join(directory, 'sandbox.json'),
          JSON.stringify({ executionId: id, scratch, runtime: null }),
          { mode: 0o600 }
        );
        await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), MissingEvidenceError);
        const failed = await session.entry();
        assert(
          failed.operations.some(
            (operation: any) => operation.label === 'failure:' + id && operation.state === 'acknowledged'
          )
        );
        assert.equal(failed.executions[0].missingComputation, true);
        const recovery = new TaskExecution(transfer, () => {
          throw new Error('must not redispatch');
        });
        let uploadCount = 0;
        for (let attempt = 0; attempt < 2; attempt++) {
          const synced = await recovery.sync(f.signal);
          assert.equal(synced.delivered, 0);
          assert(synced.failures.some((failure) => failure.error instanceof MissingEvidenceError));
          const entry = await session.entry();
          assert.equal(entry.executions[0].missingComputation, true);
          assert(!entry.operations.some((operation: any) => operation.label === 'complete:' + id));
          const uploads = entry.uploads.filter((upload: any) =>
            upload.label.startsWith('computation-private:' + id + ':')
          );
          assert(uploads.every((upload: any) => upload.purpose === 'private_input' && upload.finalized));
          if (attempt === 0) uploadCount = uploads.length;
          else assert.equal(uploads.length, uploadCount);
        }
        const recovered = await transfer.recover(f.signal);
        assert(Object.values(recovered.files).some((file: any) => file.sha256 === digest('surviving failed capture')));
        assert.equal(providerCalls, 1);
        return;
      }
      if (gap.startsWith('receiptless')) {
        if (gap !== 'receiptless' && gap !== 'receiptless-corrupt') {
          if (gap === 'receiptless-unrecorded') await fs.rm(path.join(directory, 'computation.json'));
          else await fs.writeFile(path.join(directory, 'computation.json'), '{');
          const scratch = path.join(transfer.store.root, 'scratch', id);
          await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
          await fs.writeFile(path.join(scratch, 'checkpoint.txt'), 'crashed scratch evidence');
          await fs.writeFile(
            path.join(directory, 'sandbox.json'),
            JSON.stringify({ executionId: id, scratch, runtime: null }),
            { mode: 0o600 }
          );
          if (gap === 'receiptless-unrecorded')
            await fs.link(
              path.join(directory, 'computation/files/useful.txt'),
              path.join(directory, 'computation/files', stagingPrefix('useful.txt') + randomUUID() + '.tmp')
            );
        }
        const recovery = new TaskExecution(transfer, () => {
          throw new Error('must not redispatch');
        });
        let firstUploads: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          const synced = await recovery.sync(f.signal);
          assert.equal(synced.delivered, 0);
          assert(
            synced.failures.some((failure) =>
              gap === 'receiptless-corrupt'
                ? failure.error instanceof MissingEvidenceError
                : failure.error instanceof ProviderError && failure.error.kind === 'unknown'
            )
          );
          const uploads = (await session.entry()).uploads;
          if (attempt === 0) firstUploads = uploads;
          else assert.deepEqual(uploads, firstUploads, 'recovery must reuse the original upload bindings');
        }
        const entry = await session.entry();
        assert.equal(providerCalls, 1);
        assert.equal(entry.executions[0].state, 'started');
        assert.equal(entry.executions[0].computation, undefined);
        assert(
          !entry.operations.some((op: any) => ['complete:', 'failure:'].some((prefix) => op.label === prefix + id))
        );
        const uploads = entry.uploads.filter((u: any) => u.label.startsWith(`computation-private:${id}:`));
        if (gap === 'receiptless-corrupt') {
          assert(uploads.length >= 3);
          assert(entry.uploads.some((u: any) => u.label.startsWith(`capture:${id}:`) && u.finalized));
          assert.equal(await fs.readFile(path.join(directory, 'outcome.json'), 'utf8'), '{');
        } else assert.equal(uploads.length, gap === 'receiptless' ? 3 : gap === 'receiptless-unrecorded' ? 4 : 5);
        assert(uploads.every((u: any) => u.purpose === 'private_input' && u.finalized));
        const archived = await transfer.recover(f.signal);
        assert(Object.values(archived.files).some((file: any) => file.sha256 === digest(useful)));
        return;
      }
      if (gap === 'cached-record') {
        const originalUpload = transfer.upload.bind(transfer);
        transfer.upload = async (...args: Parameters<EvidenceTransfer['upload']>) => {
          if (args[1].startsWith('computation-private:') && args[1].endsWith(':record'))
            throw new Error('synthetic before record registration');
          return originalUpload(...args);
        };
        await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), /before record registration/);
        transfer.upload = originalUpload;
        await fs.rm(path.join(directory, 'computation.json'));
      }
      if (gap === 'file-echo-loss') {
        const originalUpload = transfer.upload.bind(transfer);
        transfer.upload = async (...args: Parameters<EvidenceTransfer['upload']>) => {
          if (args[1].startsWith('computation-private:')) throw new Error('synthetic interrupted transfer');
          return originalUpload(...args);
        };
        await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), /synthetic interrupted transfer/);
        transfer.upload = originalUpload;
        assert.equal((await session.entry()).executions[0].withheldOutput, true);
        await fs.rm(path.join(directory, 'computation/files/useful.txt'));
      }
      if (gap === 'remote-finalization-gap') {
        const originalUpdate = session.journal.update.bind(session.journal);
        let interrupted = false;
        session.journal.update = async (account: string, invocation: string, change: (entry: any) => void) =>
          originalUpdate(account, invocation, (entry: any) => {
            change(entry);
            if (entry.uploads.some((upload: any) => upload.sha256 === digest(useful) && upload.finalized)) {
              interrupted = true;
              throw new Error('synthetic lost finalization record');
            }
          });
        try {
          await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), { reason: 'storage' });
          assert(interrupted);
        } finally {
          session.journal.update = originalUpdate;
        }
        await fs.rm(path.join(directory, 'computation/files/useful.txt'));
        await fs.rm(path.join(transfer.store.root, 'blobs', digest(useful)));
      }
      if (gap === 'transient-cache') {
        // A full disk or I/O error while caching is not a damaged entry: delivery stops and is retried
        // without a failure receipt or a recorded gap, and the retry archives everything.
        const originalPut = transfer.store.put.bind(transfer.store);
        let failed = false;
        transfer.store.put = async (bytes: Uint8Array) => {
          if (!failed && Buffer.from(bytes).toString() === useful) {
            failed = true;
            throw new JournalError('storage');
          }
          return originalPut(bytes);
        };
        try {
          await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), { reason: 'storage' });
        } finally {
          transfer.store.put = originalPut;
        }
        assert(failed);
        const interrupted = await session.entry();
        assert(!interrupted.operations.some((operation: any) => operation.label === 'failure:' + id));
        assert.notEqual(interrupted.executions[0].missingComputation, true);
      }
      if (gap === 'transient-read') {
        // Descriptor exhaustion while reading an intact record is retried, never reported as a gap.
        const originalOpen = filesystem.open;
        let failed = false;
        filesystem.open = (async (...args: Parameters<typeof filesystem.open>) => {
          if (!failed && String(args[0]) === path.join(directory, 'computation.json')) {
            failed = true;
            throw Object.assign(new Error('synthetic descriptor exhaustion'), { code: 'EMFILE' });
          }
          return originalOpen(...args);
        }) as typeof filesystem.open;
        syncBuiltinESMExports();
        try {
          await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), { code: 'EMFILE' });
        } finally {
          filesystem.open = originalOpen;
          syncBuiltinESMExports();
        }
        assert(failed);
        const interrupted = await session.entry();
        assert(!interrupted.operations.some((operation: any) => operation.label === 'failure:' + id));
        assert.notEqual(interrupted.executions[0].missingComputation, true);
      }
      if (gap === 'transient-cache-read') {
        // The retained copy is lost and the only surviving copy is cached: a transient error reading it
        // is retried, never reported as missing evidence.
        await execution.deliver(returned.prepared, outcome, f.signal);
        await fs.rm(path.join(directory, 'computation/files/useful.txt'));
        const originalOpen = filesystem.open;
        let failed = false;
        filesystem.open = (async (...args: Parameters<typeof filesystem.open>) => {
          if (!failed && String(args[0]) === path.join(transfer.store.root, 'blobs', digest(useful))) {
            failed = true;
            throw Object.assign(new Error('synthetic descriptor exhaustion'), { code: 'EMFILE' });
          }
          return originalOpen(...args);
        }) as typeof filesystem.open;
        syncBuiltinESMExports();
        try {
          await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), { code: 'EMFILE' });
        } finally {
          filesystem.open = originalOpen;
          syncBuiltinESMExports();
        }
        assert(failed);
        assert.notEqual((await session.entry()).executions[0].missingComputation, true);
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt === 1 && ['cached-file', 'remote-file'].includes(gap)) {
          await fs.rm(path.join(directory, 'computation/files/useful.txt'));
          if (gap !== 'cached-file') await fs.rm(path.join(transfer.store.root, 'blobs', digest(useful)));
        }
        const delivery = execution.deliver(returned.prepared, outcome, f.signal);
        if (persistentGap) await assert.rejects(delivery, MissingEvidenceError);
        else await delivery;
      }
      const entry = await session.entry();
      assert(
        entry.operations.some(
          (operation: any) => operation.label === 'failure:' + id && operation.state === 'acknowledged'
        )
      );
      assert(!entry.operations.some((operation: any) => operation.label === 'complete:' + id));
      const uploads = entry.uploads.filter((upload: any) => upload.label.startsWith('computation-private:' + id + ':'));
      assert.equal(uploads.length, gap === 'record' ? 0 : persistentGap ? 2 : 3);
      assert(uploads.every((upload: any) => upload.purpose === 'private_input' && upload.finalized));
      const recovered = await transfer.recover(f.signal);
      if (!['record', 'file-echo-loss'].includes(gap)) {
        let found = false;
        for (const retained of Object.values(recovered.files))
          if ((await transfer.store.read(retained as any)).toString() === useful) found = true;
        assert(found, 'server-backed recovery includes useful withheld computation bytes');
      }
      if (persistentGap) {
        const stillMissing = await execution.sync(f.signal);
        assert(stillMissing.failures.some((failure) => failure.error instanceof MissingEvidenceError));
        const missing = (await session.entry()).executions[0];
        assert.equal(missing.missingComputation, true);
        assert.equal(missing.missingCapture, false);
        if (gap === 'record') {
          const archived = await transfer.recover(f.signal);
          assert(
            Object.values(archived.files).some((file: any) => file.sha256 === digest(useful)),
            'survivors archive even with the bound record missing'
          );
        }
        // Restored evidence is archived privately, without changing an acknowledged execution result.
        await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
        await fs.writeFile(path.join(directory, 'computation/files/useful.txt'), useful);
        await fs.writeFile(path.join(directory, 'computation/files/lost.txt'), 'lost');
        const restored = await execution.sync(f.signal);
        assert.equal(restored.failures.length, 0);
        assert.equal(restored.delivered, 0);
        assert.equal((await session.entry()).executions[0].missingComputation, false);
        const final = (await session.entry()).uploads.filter((u: any) =>
          u.label.startsWith('computation-private:' + id + ':')
        );
        assert.equal(final.filter((upload: any) => !upload.label.includes(':recovery:')).length, 3);
        assert(final.every((u: any) => u.purpose === 'private_input' && u.finalized));
      } else {
        assert.equal(entry.executions[0].missingComputation, false);
        const failure = entry.operations.find((op: any) => op.label === 'failure:' + id);
        assert.equal((failure!.body as any).reason, 'provider_failure');
      }
    });
  });

for (const scenario of ['missing-local', 'missing-remote', 'readable-public', 'readable-private'] as const)
  test('real Fastify/Mongo: corrupt computation cache reports a gap with ' + scenario, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const remote = scenario === 'missing-remote';
      const readable = scenario.startsWith('readable');
      const { session, transfer, workflow } = await f.start();
      const shared = await researchFixtures();
      let providerCalls = 0;
      const execution = new TaskExecution(
        transfer,
        (_task, root) =>
          new LegacyCaptureFixture({
            root,

            response: async () => {
              providerCalls++;
              const local = (await session.entry()).executions[0];
              const prepared = JSON.parse(
                await fs.readFile(path.join(root, local.clientExecutionId, 'prepared.json'), 'utf8')
              );
              return streaming(
                sse(
                  anthropicEvents(prepared.request, {
                    result: shared.outputs.find((value) => value.kind === 'scout')!,
                    files: [],
                  })
                )
              );
            },
          })
      );
      const returned = await execution.execute(workflow.tasks[0].id, 'Synthetic cache recovery.', f.signal);
      const id = returned.prepared.request.executionId;
      const directory = returned.prepared.directory;
      const expected = Buffer.from('kept');
      const cached = await transfer.store.put(expected);
      if (remote) {
        const dispatch = (await session.entry()).executions[0].dispatch!;
        await transfer.upload(
          workflow.tasks[0].id,
          'preexisting-computation-copy',
          cached,
          'private_input',
          async () => ({
            kind: 'continuation_input',
            executionId: dispatch.executionId,
            dispatchId: dispatch.dispatchId,
          }),
          f.signal
        );
      }
      const cachePath = path.join(transfer.store.root, cached.file);
      await fs.writeFile(cachePath, 'bent');
      const record = {
        format: 'coldharvest-computation-record-v1',
        hostPaths: [],
        commands: [],
        omittedCommands: 0,
        files: [
          { path: 'missing.txt', sha256: cached.sha256, byteLength: 4 },
          ...(readable ? [{ path: 'other.txt', sha256: digest('other evidence'), byteLength: 14 }] : []),
        ],
        ...(scenario === 'readable-private' ? { privateEcho: true } : {}),
        omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
      };
      if (readable) {
        await fs.mkdir(path.join(directory, 'computation/files'), { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(directory, 'computation/files/missing.txt'), expected);
        await fs.writeFile(path.join(directory, 'computation/files/other.txt'), 'other evidence');
      }
      const text = canonicalTransportJson(record);
      await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
      const outcome = { ...returned.outcome, computation: { recordSha256: digest(text) } };
      await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), MissingEvidenceError);
      const before = await session.entry();
      const failure = before.operations.find((op: any) => op.label === 'failure:' + id)!;
      assert.equal(failure.state, 'acknowledged');
      assert.equal((failure.body as any).reason, 'local_storage');
      assert.equal(before.executions[0].missingComputation, true);
      for (let attempt = 0; attempt < 2; attempt++) {
        const synced = await execution.sync(f.signal);
        assert.equal(synced.delivered, 0);
        assert(synced.failures.some((value) => value.error instanceof MissingEvidenceError));
        assert.equal(await fs.readFile(cachePath, 'utf8'), 'bent', 'damaged bytes stay untouched');
      }
      assert.equal((await session.entry()).uploads.length, before.uploads.length);
      assert.equal(providerCalls, 1);
      if (readable) {
        const archived = await transfer.recover(f.signal);
        assert(Object.values(archived.files).some((file: any) => file.sha256 === digest('other evidence')));
        assert.equal(await fs.readFile(path.join(directory, 'computation/files/missing.txt'), 'utf8'), 'kept');
      }
      // Explicit fixture repair preserves the damaged copy; sync itself never replaces it.
      await fs.rename(cachePath, cachePath + '.damaged');
      await transfer.store.put(expected);
      const restored = await execution.sync(f.signal);
      assert.equal(restored.failures.length, 0);
      assert.equal(restored.delivered, 0);
      assert.equal((await session.entry()).executions[0].missingComputation, false);
      assert.equal(await fs.readFile(cachePath + '.damaged', 'utf8'), 'bent');
      const archived = await transfer.recover(f.signal);
      assert(Object.values(archived.files).some((file: any) => file.sha256 === cached.sha256));
    });
  });

test("real Fastify/Mongo: a damaged registered computation upload is that execution's gap", {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const shared = await researchFixtures();
    let providerCalls = 0;
    const execution = new TaskExecution(
      transfer,
      (_task, root) =>
        new LegacyCaptureFixture({
          root,

          response: async () => {
            providerCalls++;
            const local = (await session.entry()).executions[0];
            const prepared = JSON.parse(
              await fs.readFile(path.join(root, local.clientExecutionId, 'prepared.json'), 'utf8')
            );
            return streaming(
              sse(
                anthropicEvents(prepared.request, {
                  result: shared.outputs.find((value) => value.kind === 'scout')!,
                  files: [],
                })
              )
            );
          },
        })
    );
    const returned = await execution.execute(workflow.tasks[0].id, 'Synthetic pending recovery.', f.signal);
    const id = returned.prepared.request.executionId;
    const directory = returned.prepared.directory;
    const useful = 'registered public evidence';
    const record = {
      format: 'coldharvest-computation-record-v1',
      hostPaths: [],
      commands: [],
      omittedCommands: 0,
      files: [{ path: 'useful.txt', sha256: digest(useful), byteLength: Buffer.byteLength(useful) }],
      omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
    };
    await fs.mkdir(path.join(directory, 'computation/files'), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, 'computation/files/useful.txt'), useful);
    const text = canonicalTransportJson(record);
    await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
    const outcome = { ...returned.outcome, computation: { recordSha256: digest(text) } };
    // The public file upload is registered with the server, then the client stops before finalizing.
    const originalUpdate = session.journal.update.bind(session.journal);
    let interrupted = false;
    session.journal.update = async (account: string, invocation: string, change: (entry: any) => void) =>
      originalUpdate(account, invocation, (entry: any) => {
        change(entry);
        if (
          !interrupted &&
          entry.uploads.some((upload: any) => upload.label.startsWith(`computation:${id}:file:`) && upload.artifact)
        ) {
          interrupted = true;
          throw new Error('synthetic stop after registration');
        }
      });
    try {
      await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), { reason: 'storage' });
    } finally {
      session.journal.update = originalUpdate;
    }
    assert(interrupted);
    const pending = (await session.entry()).uploads.find((upload: any) =>
      upload.label.startsWith(`computation:${id}:file:`)
    )!;
    assert.equal(pending.finalized, false);
    assert((await session.entry()).operations.some((op: any) => op.label === `upload:${pending.id}:register`));
    // Its local blob is then damaged: the registered upload can never be retried from this cache.
    const blob = path.join(transfer.store.root, 'blobs', digest(useful));
    await fs.writeFile(blob, 'bent');
    await assert.rejects(execution.deliver(returned.prepared, outcome, f.signal), MissingEvidenceError);
    const failed = await session.entry();
    const failure = failed.operations.find((op: any) => op.label === 'failure:' + id)!;
    assert.equal(failure.state, 'acknowledged');
    assert.equal((failure.body as any).reason, 'local_storage');
    for (let attempt = 0; attempt < 2; attempt++) {
      const synced = await execution.sync(f.signal);
      assert.equal(synced.delivered, 0);
      // resumeResearch downgrades only execution-scoped evidence errors of an acknowledged result;
      // nothing here is an unscoped (invocation-blocking) failure.
      assert(synced.failures.length > 0);
      assert(synced.failures.every((value) => value.executionId === id && value.error instanceof MissingEvidenceError));
      assert(synced.failures.some((value) => value.uploadId === pending.id));
      assert.equal(await fs.readFile(blob, 'utf8'), 'bent', 'damaged bytes stay untouched');
    }
    assert.equal((await session.entry()).uploads.find((upload: any) => upload.id === pending.id)!.finalized, false);
    const archived = await transfer.recover(f.signal);
    assert(Object.values(archived.files).some((file: any) => file.sha256 === digest(text)));
    assert.equal(providerCalls, 1);
  });
});
