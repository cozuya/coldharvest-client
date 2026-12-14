import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { startGo } from '../../src/workflow/entry.ts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { ProviderError } from '../../src/providers/types.ts';
import { digest } from '../../src/providers/storage.ts';
import path from 'node:path';
import type { HttpClient } from '../../src/http.ts';
import { run } from '../helpers/go-v1-app.mts';
import { ready, exhausted } from '../helpers/resume-fixture.mts';

for (const role of ['novelty', 'solve_preparation'] as const)
  for (const interrupted of ['upload', 'acknowledgment'] as const)
    test(`real Fastify/Mongo: superseded ${role} input ${interrupted} stays private and does not block the replacement task`, {
      timeout: 180000,
    }, async (t) => {
      await withCoupled(t, async (f) => {
        const fixture = await researchFixture(f);
        const { account, journal, options } = await ready(f, fixture);
        let blockedArtifact: string | null = null,
          block = true;
        const http: HttpClient = {
          async request(url, message, signal) {
            const match = url.pathname.match(/^\/v1\/artifacts\/([^/]+)\/chunks\//);
            if (block && interrupted === 'acknowledgment') {
              if (url.pathname.endsWith('/pause')) throw new Error('SYNTHETIC dead worker before pause');
              const taskMatch = url.pathname.match(/^\/v1\/tasks\/([^/]+)\/inputs$/);
              if (taskMatch) {
                const { task } = await f.service.call(
                  'getTask',
                  { taskId: taskMatch[1] },
                  undefined,
                  account.receipt,
                  signal
                );
                if (task.kind === role) {
                  blockedArtifact = JSON.parse(Buffer.from(message.body!).toString()).artifact.id;
                  throw new Error('SYNTHETIC dead worker before input acknowledgment');
                }
              }
            }
            if (block && interrupted === 'upload' && match) {
              const { artifact } = await f.service.call(
                'getArtifact',
                { artifactId: match[1] },
                undefined,
                account.receipt,
                signal
              );
              const { task } = await f.service.call(
                'getTask',
                { taskId: artifact.taskId },
                undefined,
                account.receipt,
                signal
              );
              if (task.kind === role) {
                blockedArtifact = match[1]!;
                throw new Error('SYNTHETIC unavailable input upload');
              }
            }
            return f.http.request(url, message, signal);
          },
        };
        assert.equal(await run(['go'], fixture.context, { ...options, httpClient: http }), 1, fixture.output());
        assert(blockedArtifact);
        const before = (await journal.latest(account.accountId))!;
        const prepared = before.executions.find(
          (execution) => execution.state === 'intent' && execution.inputs?.length
        )!;
        assert(prepared);
        assert.equal(prepared.dispatch, null);
        assert.equal(fixture.calls.filter((call) => call.request.task.kind === role).length, 0);
        const input = prepared.inputs![0]!;
        const evidence = new EvidenceStore(
          path.join(path.dirname(journal.root), 'evidence'),
          account.accountId,
          before.invocationId
        );
        const bytes = await evidence.read(input);
        block = false;
        if (interrupted === 'acknowledgment') f.advance(120000);
        const boundary = f.exchanges.length;
        assert.equal(await run(['resume'], fixture.context, { ...options, httpClient: http }), 0, fixture.output());
        const after = (await journal.latest(account.accountId))!;
        assert.equal(after.workflow!.status, 'completed');
        assert(
          after.executions.find((execution) => execution.clientExecutionId === prepared.clientExecutionId)!
            .abandonedPreparation
        );
        assert.deepEqual(await evidence.read(input), bytes);
        assert(
          !f.exchanges
            .slice(boundary)
            .some((exchange: any) => exchange.path.startsWith(`/v1/artifacts/${blockedArtifact}/chunks/`))
        );
        assert.match(fixture.output(), /full bytes are not confirmed in the central archive/);
        assert.equal(after.workflow!.cycles.allowed, before.workflow!.cycles.allowed);
      });
    });
for (const changed of ['adapterVersion', 'controls'] as const)
  test(`real Fastify/Mongo: changed replacement ${changed} preserves bytes and recovers after compatibility is restored`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      let first = true;
      const fixture = await researchFixture(f, async (_request, research) => {
        if (first) {
          first = false;
          return exhausted();
        }
        return { research };
      });
      const { account, journal, options } = await ready(f, fixture);
      assert.equal(await run(['go'], fixture.context, options), 4, fixture.output());
      const original = (await journal.latest(account.accountId))!;
      const task = original.workflow!.tasks[0]!;
      assert.equal(original.executions[0]!.state, 'rejected_before_execution');
      assert(task.acceptedInput);
      const dispatches = () => f.exchanges.filter((exchange: any) => exchange.path.endsWith('/dispatch')).length;
      const initialDispatches = dispatches();
      const incompatible: typeof fixture.factory = (assigned, root) => {
        const executor = fixture.factory(assigned, root);
        return {
          ...executor,
          async prepare(request, signal) {
            const prepared = await executor.prepare(request, signal);
            const envelope = JSON.parse(prepared.input);
            if (changed === 'adapterVersion') envelope.adapterVersion += '-SYNTHETIC-UPGRADE';
            else envelope.controls = { disabledNativeIntegration: 'SYNTHETIC-CHANGED-CONFIG' };
            const input = canonicalTransportJson(envelope);
            const replacement = { ...prepared, input, inputSha256: digest(input) };
            await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(replacement), {
              mode: 0o600,
            });
            return replacement;
          },
        };
      };
      const preserved: { file: string; bytes: Buffer }[] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.equal(
          await run(['resume'], fixture.context, { ...options, executorFactory: incompatible }),
          4,
          fixture.output()
        );
        const entry = (await journal.latest(account.accountId))!;
        const preparation = entry.executions.at(-1)!;
        assert(preparation.abandonedPreparation);
        assert.equal(preparation.state, 'intent');
        assert.equal(preparation.dispatch, null);
        assert.equal(preparation.inputs!.length, 0, 'mismatched input must not become the durable replacement input');
        assert.equal(dispatches(), initialDispatches);
        assert.equal(fixture.calls.length, 1, 'only the original explicit provider rejection was called');
        assert.deepEqual(
          (await f.service.call('getTask', { taskId: task.id }, undefined, account.receipt, f.signal)).task
            .acceptedInput,
          task.acceptedInput
        );
        const file = path.join(
          path.dirname(journal.root),
          'evidence',
          account.accountId,
          entry.invocationId,
          'executions',
          preparation.clientExecutionId,
          'prepared.json'
        );
        const bytes = await fs.readFile(file);
        assert.notEqual(JSON.parse(bytes.toString()).inputSha256, task.acceptedInput.artifact.sha256);
        preserved.push({ file, bytes });
      }
      assert.notEqual(preserved[0]!.file, preserved[1]!.file);
      assert.match(fixture.output(), /Restore the original compatible provider configuration and client version/);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      const completed = (await journal.latest(account.accountId))!;
      assert.equal(completed.invocationId, original.invocationId);
      assert.equal(completed.workflow!.status, 'completed');
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'scout').length, 2);
      for (const retained of preserved) assert.deepEqual(await fs.readFile(retained.file), retained.bytes);
    });
  });
for (const encoding of ['JSON', 'UTF-8'] as const)
  test(`real Fastify/Mongo: interrupted ${encoding} preparation preserves its claim and retries in a fresh undispatched directory`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const fixture = await researchFixture(f);
      const { accounts, account, journal, options } = await ready(f, fixture);
      const entry = await startGo(
        accounts,
        journal,
        f.service,
        (await accounts.active())!,
        fixture.context.version,
        f.scratch,
        null,
        f.signal
      );
      const session = new ResearchSession(
        journal,
        f.service,
        account.accountId,
        account.receipt!,
        entry.invocationId,
        entry.workerId
      );
      const evidence = new EvidenceStore(
        path.join(path.dirname(journal.root), 'evidence'),
        account.accountId,
        entry.invocationId
      );
      let abandoned = '';
      const partial =
        encoding === 'JSON'
          ? Buffer.from('{"partial":')
          : Buffer.concat([Buffer.from('{"partial":"'), Buffer.from([0xc3])]);
      const execution = new TaskExecution(new EvidenceTransfer(session, evidence), (task, root) => {
        const normal = fixture.factory(task, root);
        return {
          ...normal,
          async prepare(request) {
            abandoned = path.join(root, request.executionId);
            await fs.mkdir(abandoned, { mode: 0o700 });
            await fs.writeFile(path.join(abandoned, 'preparation.lock'), 'SYNTHETIC interrupted claim', {
              mode: 0o600,
            });
            await fs.writeFile(path.join(abandoned, 'request.pending.json'), '{"partial":', { mode: 0o600 });
            await fs.writeFile(path.join(abandoned, 'prepared.json'), partial, { mode: 0o600 });
            throw new ProviderError('storage');
          },
        };
      });
      await assert.rejects(
        execution.execute(entry.workflow!.tasks[0]!.id, 'SYNTHETIC unsubmitted input', f.signal),
        ProviderError
      );
      f.advance(120000);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      assert.equal(await fs.readFile(path.join(abandoned, 'request.pending.json'), 'utf8'), '{"partial":');
      assert.deepEqual(await fs.readFile(path.join(abandoned, 'prepared.json')), partial);
      assert.match(fixture.output(), /1 superseded or interrupted preparations/);
      const latest = (await journal.latest(account.accountId))!;
      assert(latest.executions[0]!.abandonedPreparation);
      assert.equal(latest.executions[0]!.dispatch, null);
      assert(fixture.calls.every((value) => value.directory !== abandoned));
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'scout').length, 1);
    });
  });
