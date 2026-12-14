import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { withCoupled } from '../helpers/coupled.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { TaskExecution, MissingEvidenceError } from '../../src/workflow/execution.ts';
import { digest } from '../../src/providers/storage.ts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { taskUserInput } from '../../src/workflow/selection.ts';
import { ProviderError } from '../../src/providers/types.ts';
import { profileBinding } from '../../src/service/profiles.ts';
import type { ExecutorFactory } from '../../src/workflow/execution.ts';

for (const provider of ['openai', 'anthropic'] as const) {
  test(`real Fastify/Mongo profiles: ${provider} checks the cheap screen before spending on scout`, {
    timeout: 60000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start(provider, false, 'subscription');
        const native = await nativeProfileFixture(f);
        if (provider === 'openai')
          native.scenario.catalog = native.scenario.catalog.filter((p: any) => p.model !== 'gpt-6-luna');
        // Versions are not gated; an unusable harness is detected by behaviour before scout.
        else native.scenario.versionOutput = 'unrecognized harness';
        await native.save();
        const task = started.workflow.tasks[0];
        assert.equal(task.kind, 'scout');
        await assert.rejects(
          new TaskExecution(started.transfer, native.factory).execute(task.id, taskUserInput(task), f.signal),
          (e) => e instanceof ProviderError && e.kind === 'unsupported_capability'
        );
        assert(
          !(await native.audit()).some(
            (row) => row.kind === 'dispatch' || ['thread/start', 'turn/start'].includes(row.method)
          )
        );
        assert(!f.exchanges.some((row: any) => row.path.endsWith('/dispatch') || row.path.endsWith('/inputs')));
      },
      { next: true }
    );
  });
  test(`real Fastify/Mongo profiles: ${provider} scout to cheap screen to frontier preparation binds every acknowledgment`, {
    timeout: 120000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start(provider, false, 'subscription');
        const native = await nativeProfileFixture(f);
        let execution = new TaskExecution(started.transfer, native.factory);
        if (provider === 'openai') {
          native.scenario.mode = 'direct_duplicate';
          native.scenario.directCommands = [
            { search_query: [{ q: 'synthetic source' }] },
            { open: [{ ref_id: 'turn0search0' }] },
            { click: [{ ref_id: 'turn0search0', id: 1 }] },
            { screenshot: [{ ref_id: 'turn0search0', pageno: 0 }] },
          ];
          await native.save();
        }
        for (const role of ['scout', 'novelty', 'solve_preparation']) {
          const task = (await started.session.refresh(f.signal)).tasks[0];
          assert.equal(task.kind, role);
          const screen = role === 'novelty';
          assert.equal(
            task.model.modelId,
            screen ? (provider === 'openai' ? 'gpt-6-luna' : 'claude-haiku-5-5') : `synthetic-${provider}`
          );
          assert.equal(task.model.effort, screen ? 'low' : 'high');
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(result.outcome.failure, null);
          if (provider === 'openai') {
            assert.equal(result.outcome.profile!.retrieval.searchCalls, 1);
            assert.equal(result.outcome.profile!.retrieval.fetchCalls, 3);
          }
          assert.deepEqual(result.outcome.profile!.requested, {
            modelId: task.model.modelId,
            effort: task.model.effort,
            thinking: 'provider_default',
          });
          const operations = f.exchanges.filter(
            (row: any) =>
              row.path.startsWith(`/v1/tasks/${task.id}/`) &&
              ['/inputs', '/dispatch'].some((suffix) => row.path.endsWith(suffix))
          );
          assert.equal(operations.length, 2);
          assert(operations.every((row: any) => row.body.profileSha256 === profileBinding(task).profileSha256));
          if (screen) {
            f.loseNext((row: any) => row.path.endsWith('/complete') && row.status === 200);
            await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal));
            await f.restart();
            const before = (await native.audit()).filter((row) => row.kind === 'dispatch').length;
            execution = new TaskExecution(started.transfer, () => {
              throw new Error('Sync cannot run metadata probes or research');
            });
            assert.deepEqual((await execution.sync(f.signal)).failures, []);
            assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, before);
            execution = new TaskExecution(started.transfer, native.factory);
          } else await execution.deliver(result.prepared, result.outcome, f.signal);
        }
        assert.equal((await started.session.refresh(f.signal)).phase, 'solving');
        assert.deepEqual(
          (await native.audit()).filter((row) => row.kind === 'dispatch').map((row) => row.role),
          ['scout', 'novelty', 'solve_preparation']
        );
      },
      { next: true }
    );
  });
}

for (const endpoint of ['/inputs', '/dispatch']) {
  test(`real Fastify/Mongo profiles: lost ${endpoint} ACK replays exact profile before the only provider call`, {
    timeout: 90000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start('openai', false, 'subscription');
        const native = await nativeProfileFixture(f);
        const task = started.workflow.tasks[0];
        f.loseNext((row: any) => row.path.endsWith(endpoint) && row.status === 200);
        await assert.rejects(
          new TaskExecution(started.transfer, native.factory).execute(task.id, taskUserInput(task), f.signal)
        );
        assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 0);
        const local = (await started.session.entry()).executions[0];
        const original = await fs.readFile(
          path.join(started.transfer.store.root, 'executions', local.clientExecutionId, 'prepared.json')
        );
        const pending = (await started.session.entry()).operations.findLast((row: any) => row.state === 'pending');
        await f.restart();
        const result = await new TaskExecution(started.transfer, native.factory).execute(
          task.id,
          taskUserInput(task),
          f.signal
        );
        assert.equal(result.outcome.failure, null);
        assert.deepEqual(await fs.readFile(path.join(result.prepared.directory, 'prepared.json')), original);
        const replay = f.exchanges.filter((row: any) => row.body?.idempotencyKey === pending.key);
        assert.equal(replay.length, 2);
        assert.equal(canonicalTransportJson(replay[0].body), canonicalTransportJson(replay[1].body));
        assert.equal(replay[0].body.profileSha256, profileBinding(task).profileSha256);
        assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
      },
      { next: true }
    );
  });
}

for (const provider of ['openai', 'anthropic'] as const) {
  for (const budget of ['output', 'retrieval'] as const) {
    test(`real Fastify/Mongo profiles: ${provider} ${budget} cutoff is a retained failure, including lost ACK`, {
      timeout: 90000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const started = await f.start(provider, false, 'subscription');
          const native = await nativeProfileFixture(f);
          const execution = new TaskExecution(started.transfer, native.factory);
          const scout = started.workflow.tasks[0];
          const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
          assert.equal(first.outcome.failure, null);
          const next = await execution.deliver(first.prepared, first.outcome, f.signal);
          const task = next.tasks[0]!;
          assert.equal(task.kind, 'novelty');
          if (budget === 'output') {
            native.scenario.usageTotals = [{ outputTokens: 4097, reasoningOutputTokens: 0 }];
            native.scenario.modelUsage = { [task.model.modelId]: { outputTokens: 4097, thinkingTokens: 0 } };
          } else native.scenario.actions = Array(17).fill('search');
          await native.save();
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(result.outcome.failure, budget === 'output' ? 'output_budget' : 'tool_limit');
          assert.notEqual(result.outcome.state, 'rejected_before_execution');
          f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
          await assert.rejects(execution.deliver(result.prepared, result.outcome, f.signal));
          const sent = f.exchanges.findLast((row: any) => row.path.endsWith('/failure'));
          assert.equal(sent.status, 200);
          assert.notEqual(sent.body.executionStatus, 'rejected_before_execution');
          assert.equal(
            sent.body.observation.profile.termination,
            budget === 'output' ? 'output_budget' : 'tool_budget'
          );
          assert.equal(sent.body.observation.profile.profileSha256, profileBinding(task).profileSha256);
          assert.equal(sent.body.observation.usage.outputTokens, budget === 'output' ? 4097 : null);
          await f.restart();
          const recovered = new TaskExecution(started.transfer, () => {
            throw new Error('Recovery cannot probe or retry a native call');
          });
          assert.deepEqual((await recovered.sync(f.signal)).failures, []);
          assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 2);
          const final = await started.session.refresh(f.signal);
          assert.equal(final.status, 'paused');
          assert.equal(final.recovery, 'reconcile_dispatch');
          assert(
            !(await started.session.entry()).operations.some(
              (op: any) => op.label === `complete:${result.prepared.request.executionId}`
            )
          );
        },
        { next: true }
      );
    });
  }
}

test('real Fastify/Mongo profiles: a provably uncalled dispatch retains its profile on pre-dispatch reconciliation', {
  timeout: 90000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const started = await f.start('openai', false, 'subscription');
      const native = await nativeProfileFixture(f);
      const task = started.workflow.tasks[0];
      f.loseNext((row: any) => row.path.endsWith('/dispatch') && row.status === 200);
      await assert.rejects(
        new TaskExecution(started.transfer, native.factory).execute(task.id, taskUserInput(task), f.signal)
      );
      // Reconciliation requires the explicitly owned worker, not only a journal's saved ID.
      const original = started.session;
      const owner = new ResearchSession(
        original.journal,
        f.service,
        original.accountId,
        original.receipt,
        original.invocationId,
        (await original.entry()).workerId
      );
      const reconcile = new TaskExecution(new EvidenceTransfer(owner, started.transfer.store), () => {
        throw new Error('Reconciliation cannot construct an executor');
      });
      f.loseNext((row: any) => row.body?.observation?.adapter === 'client-pre-dispatch' && row.status === 200);
      await assert.rejects(reconcile.reconcile(f.signal), /Synthetic lost response after server commit/);
      const sent = f.exchanges.findLast((row: any) => row.body?.observation?.adapter === 'client-pre-dispatch');
      assert.equal(sent.status, 200);
      assert.equal(sent.body.executionStatus, 'rejected_before_execution');
      assert.equal(sent.body.observation.profile.profileSha256, profileBinding(task).profileSha256);
      assert.equal(sent.body.observation.profile.toolCalls, 0);
      assert.equal(sent.body.observation.usage.outputTokens, null);
      await f.restart();
      assert.deepEqual((await reconcile.sync(f.signal)).failures, []);
      assert.equal((await started.session.entry()).executions[0].state, 'rejected_before_execution');
      assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 0);
      const paused = await owner.refresh(f.signal);
      assert.equal(paused.status, 'paused');
      await owner.mutate(
        'fixture-profile-resume',
        'resume',
        { workflowId: paused.id },
        (key) => ({
          ...owner.mutation(key),
          workflowRevision: paused.revision,
          workerId: owner.workerId!,
          client: { name: 'coldharvest', version: 'synthetic-profile-fixture', contractRevision: 'go-v1.5' },
        }),
        f.signal
      );
      const replacement = (await owner.refresh(f.signal)).tasks[0]!;
      assert.deepEqual(profileBinding(replacement), profileBinding(task));
      const retry = await new TaskExecution(started.transfer, native.factory).execute(
        replacement.id,
        taskUserInput(replacement),
        f.signal
      );
      assert.equal(retry.outcome.failure, null);
      assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    },
    { next: true }
  );
});

test('real Fastify/Mongo profiles: simultaneous pre-call capability/deadline failure is provably uncalled without sync redispatch', {
  timeout: 90000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const started = await f.start('openai', false, 'subscription');
      const native = await nativeProfileFixture(f);
      const now = Date.now;
      let offset = 0;
      t.mock.method(Date, 'now', () => now() + offset);
      const execution = new TaskExecution(started.transfer, (task, root) => {
        const executor = native.factory(task, root);
        const dispatch = executor.dispatch.bind(executor);
        executor.dispatch = async (prepared, signal, events) => {
          try {
            return await dispatch(prepared, signal, async (event, delivery) => {
              if (event.kind === 'activity' && event.activity === 'starting') {
                offset = 6_000_000;
                throw new ProviderError('unsupported_capability');
              }
              await events?.(event, delivery);
            });
          } finally {
            offset = 0;
          }
        };
        return executor;
      });
      const task = started.workflow.tasks[0];
      const result = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(result.outcome.failure, 'unsupported_capability');
      assert.equal(result.outcome.state, 'rejected_before_execution');
      assert.equal(result.outcome.profile!.providerSubmission, 'not_submitted');
      assert.equal(result.outcome.profile!.termination, 'unsupported_capability');
      assert(result.outcome.profile!.elapsedMs! > task.profile.limits.deadlineMs);
      await execution.deliver(result.prepared, result.outcome, f.signal);
      assert.equal(f.exchanges.findLast((row: any) => row.path.endsWith('/failure')).status, 200);
      assert.equal((await started.session.refresh(f.signal)).recovery, 'acquire_lease');
      assert(!(await native.audit()).some((row) => row.kind === 'dispatch' || row.method === 'turn/start'));
      await f.restart();
      const recovered = new TaskExecution(started.transfer, () => {
        throw new Error('No provider on recovery');
      });
      assert.deepEqual((await recovered.sync(f.signal)).failures, []);
    },
    { next: true }
  );
});

for (const mode of ['managed_approval_forced', 'managed_mcp_forced']) {
  test(`real Fastify/Mongo profiles: incompatible secondary Codex ${mode} stops before Anthropic scouting`, {
    timeout: 90000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start('anthropic', true, 'subscription');
        const native = await nativeProfileFixture(f);
        native.scenario.mode = mode;
        await native.save();
        const task = started.workflow.tasks[0];
        assert.equal(task.model.provider, 'anthropic');
        await assert.rejects(
          new TaskExecution(started.transfer, native.factory).execute(task.id, taskUserInput(task), f.signal),
          (error) => error instanceof ProviderError && error.kind === 'unsupported_capability'
        );
        assert(
          !(await native.audit()).some(
            (row) => row.kind === 'dispatch' || ['thread/start', 'turn/start'].includes(row.method)
          )
        );
        assert(!f.exchanges.some((row: any) => row.path.endsWith('/dispatch') || row.path.endsWith('/inputs')));
      },
      { next: true }
    );
  });
}

for (const change of ['swapped', 'removed'] as const)
  test(`real Fastify/Mongo profiles: a harness ${change} after preparation is recorded and reported precisely`, {
    timeout: 90000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const started = await f.start('openai', false, 'subscription');
        const native = await nativeProfileFixture(f);
        const task = started.workflow.tasks[0];
        const factory: ExecutorFactory = (assigned, root) => {
          const executor = native.factory(assigned, root);
          return {
            checkProfiles: executor.checkProfiles!.bind(executor),
            cancel: executor.cancel.bind(executor),
            recoverKnown: executor.recoverKnown.bind(executor),
            dispatch: executor.dispatch.bind(executor),
            async prepare(request, signal) {
              const prepared = await executor.prepare(request, signal);
              // Another project replaces or removes the global harness mid-invocation.
              if (change === 'swapped') {
                native.scenario.codexVersion = '0.163.0';
                await native.save();
              } else await fs.rename(path.join(native.bin, 'codex'), path.join(native.bin, 'codex.removed'));
              return prepared;
            },
          };
        };
        const execution = new TaskExecution(started.transfer, factory);
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        assert.equal(result.prepared.adapterVersion, '0.164.0');
        const local = (await started.session.entry()).executions.at(-1)!;
        if (change === 'swapped') {
          assert.equal(result.outcome.failure, null);
          assert.equal(result.outcome.harnessVersion, '0.163.0');
          assert.deepEqual(
            { version: local.harness?.version, preparedVersion: local.harness?.preparedVersion },
            { version: '0.163.0', preparedVersion: '0.164.0' }
          );
          assert.equal(local.harness?.path, await fs.realpath(path.join(native.bin, 'codex')));
        } else {
          assert.equal(result.outcome.state, 'rejected_before_execution');
          assert.equal(result.outcome.failure, 'missing_binary');
          assert.equal(local.harness, undefined);
        }
        await execution.deliver(result.prepared, result.outcome, f.signal);
        const sent = f.exchanges.findLast(
          (row: any) => row.path.startsWith(`/v1/tasks/${task.id}/`) && /\/(complete|failure)$/.test(row.path)
        ) as any;
        if (change === 'swapped') {
          assert(sent.path.endsWith('/complete'));
          assert.equal(sent.body.observation.adapterVersion, '0.163.0', 'the harness that actually ran');
        } else {
          assert(sent.path.endsWith('/failure'));
          assert.equal(sent.body.reason, 'unsupported_capability');
        }
        assert.equal(
          (await native.audit()).filter((row) => row.kind === 'dispatch').length,
          change === 'swapped' ? 1 : 0
        );
      },
      { next: true }
    );
  });

for (const failure of ['refusal', 'fallback'] as const)
  for (const gap of ['missing', 'incomplete'] as const)
    test(`real Fastify/Mongo profiles: fatal ${failure} survives ${gap} computation evidence`, {
      timeout: 180000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const { publishSyntheticNextPolicy } = await coupledServer();
          await publishSyntheticNextPolicy(f.store, 'synthetic-fatal-gap', { openai: true, anthropic: true });
          const started = await f.start('anthropic', false, 'subscription');
          const native = await nativeProfileFixture(f);
          const execution = new TaskExecution(started.transfer, native.factory);
          for (const role of ['scout', 'novelty', 'solve_preparation']) {
            const task = (await started.session.refresh(f.signal)).tasks[0];
            assert.equal(task.kind, role);
            const result = await execution.execute(task.id, taskUserInput(task), f.signal);
            assert.equal(result.outcome.failure, null);
            await execution.deliver(result.prepared, result.outcome, f.signal);
          }
          native.scenario.mode = failure;
          await native.save();
          const task = (await started.session.refresh(f.signal)).tasks.find((task: any) => task.kind === 'solve')!;
          assert(task.profile.computation);
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(result.outcome.failure, failure === 'refusal' ? 'refusal' : 'model_rollback');
          const file = path.join(result.prepared.directory, 'computation.json');
          let outcome = result.outcome;
          if (gap === 'missing') await fs.rm(file);
          else {
            const record = JSON.parse(await fs.readFile(file, 'utf8'));
            record.captureIncomplete = true;
            // Keep this an incomplete (not contradictory) record: B04 diagnostics bind the original capture.
            delete record.fileDiagnostics;
            record.fileAccounting.capture = {
              ...record.fileAccounting.capture,
              complete: false,
              gaps: 1,
              totalFiles: null,
            };
            const text = canonicalTransportJson(record);
            await fs.writeFile(file, text);
            outcome = {
              ...outcome,
              computation: { recordSha256: digest(text) },
              profile: {
                ...outcome.profile!,
                computation: { ...outcome.profile!.computation!, fileAccounting: record.fileAccounting },
              },
            };
          }
          await assert.rejects(execution.deliver(result.prepared, outcome, f.signal), MissingEvidenceError);
          const entry = await started.session.entry();
          const operation = entry.operations.find(
            (op: any) => op.label === 'failure:' + result.prepared.request.executionId
          )!;
          assert.equal(operation.state, 'acknowledged');
          assert.equal((operation.body as any).reason, 'model_rollback');
          assert.equal(entry.executions.find((local: any) => local.taskId === task.id)!.missingComputation, true);
          const stopped = await started.session.refresh(f.signal);
          assert.equal(stopped.status, 'stopped');
          assert.equal(stopped.pauseReason, 'model_rollback');
          const calls = (await native.audit()).filter((row) => row.kind === 'dispatch').length;
          // Replaying the terminal receipt remains idempotent and cannot reopen provider work.
          await assert.rejects(execution.deliver(result.prepared, outcome, f.signal), MissingEvidenceError);
          assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, calls);
          assert.equal((await started.session.refresh(f.signal)).status, 'stopped');
        },
        { next: true }
      );
    });

test('real Fastify/Mongo profiles: acknowledged partial v2 capture still archives surviving scratch files on sync', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const { publishSyntheticNextPolicy } = await coupledServer();
      await publishSyntheticNextPolicy(f.store, 'synthetic-partial-recovery', { openai: true, anthropic: true });
      const started = await f.start('openai', false, 'subscription');
      const native = await nativeProfileFixture(f);
      const execution = new TaskExecution(started.transfer, native.factory);
      for (const role of ['scout', 'novelty', 'solve_preparation']) {
        const task = (await started.session.refresh(f.signal)).tasks[0];
        assert.equal(task.kind, role);
        const result = await execution.execute(task.id, taskUserInput(task), f.signal);
        await execution.deliver(result.prepared, result.outcome, f.signal);
      }
      native.scenario.execCommands = [{ write: 'survivor.txt', writeText: 'SYNTHETIC surviving research\r\n' }];
      await native.save();
      const task = (await started.session.refresh(f.signal)).tasks.find((task: any) => task.kind === 'solve')!;
      const result = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(result.outcome.failure, null);
      const recordFile = path.join(result.prepared.directory, 'computation.json');
      const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
      assert.equal(record.format, 'coldharvest-computation-record-v2');
      // Reproduce an interrupted final copy: the real native output survives in scratch,
      // while the bound partial record truthfully reports one enumerated but uncopied file.
      record.files = [];
      record.omittedFiles = { unsafePath: 1, fileLimit: 0, sizeLimit: 0 };
      // The modern completeness field must suffice even without the old convenience flag.
      delete record.captureIncomplete;
      // The rewritten accounting no longer matches the B04 final-capture diagnostics, which must bind
      // the capture they describe; simulate a partial record without diagnostics (still valid).
      delete record.fileDiagnostics;
      record.fileAccounting.capture = {
        ...record.fileAccounting.capture,
        complete: false,
        gaps: 1,
        totalFiles: null,
        enumeratedFiles: 1,
      };
      await fs.rm(path.join(result.prepared.directory, 'computation', 'files'), { recursive: true });
      const text = canonicalTransportJson(record);
      await fs.writeFile(recordFile, text);
      const outcome = {
        ...result.outcome,
        failure: 'storage' as const,
        computation: { recordSha256: digest(text) },
        profile: {
          ...result.outcome.profile!,
          computation: { ...result.outcome.profile!.computation!, fileAccounting: record.fileAccounting },
        },
      };
      await assert.rejects(execution.deliver(result.prepared, outcome, f.signal), MissingEvidenceError);
      const id = result.prepared.request.executionId;
      const entry = await started.session.entry();
      const ack = entry.operations.find((op: any) => op.label === `failure:${id}`)!;
      assert.equal(ack.state, 'acknowledged');
      assert((ack.body as any).computation, 'honest partial log is accepted');
      const calls = (await native.audit()).filter((row: any) => row.kind === 'dispatch').length;
      const sync = new TaskExecution(started.transfer, () => {
        throw new Error('sync cannot construct a provider');
      });
      await sync.sync(f.signal);
      const recovered = await started.session.entry();
      const survivors = recovered.uploads.filter((upload: any) =>
        upload.label.startsWith(`computation-private:${id}:recovery:`)
      );
      assert(survivors.length > 0);
      assert(
        await Promise.all(
          survivors.map(async (upload: any) =>
            (await started.transfer.store.read(upload)).equals(Buffer.from('SYNTHETIC surviving research\r\n'))
          )
        ).then((found) => found.some(Boolean))
      );
      assert.equal(recovered.executions.find((local: any) => local.clientExecutionId === id)!.missingComputation, true);
      assert.equal((await native.audit()).filter((row: any) => row.kind === 'dispatch').length, calls);
      assert.equal(
        await fs.readFile(recordFile, 'utf8'),
        text,
        'survivors do not rewrite the original partial capture'
      );
    },
    { next: true }
  );
});
