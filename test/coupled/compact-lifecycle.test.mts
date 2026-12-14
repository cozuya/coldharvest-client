// Issue 28 B07: the paired go-v1.6 lifecycle through real client/server boundaries (Fastify + isolated Mongo,
// staged local-models.v5 policy) with synthetic native harnesses. No provider, model or network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { researchCompactFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';
import { Workspace } from '../../src/persistence/workspace.ts';
import { abandonUnknownTasks } from '../../src/workflow/abandon.ts';

const report = Buffer.from('SYNTHETIC complete compact report\r\n'.repeat(30_000));
const data = Buffer.from([0, 255, 13, 10, 128, 7]);

async function prepare(f: any) {
  const { publishSyntheticNextPolicy } = await coupledServer();
  await publishSyntheticNextPolicy(f.store, 'synthetic-compact-lifecycle', { openai: true, anthropic: true }, 'v9');
  const { session, transfer } = await f.start('openai', true, 'subscription');
  const native = await nativeProfileFixture(f);
  const execution = new TaskExecution(transfer, native.factory);
  for (const kind of ['scout', 'novelty', 'solve_preparation']) {
    const task = (await session.refresh(f.signal)).tasks[0];
    assert.equal(task.kind, kind);
    const result = await execution.execute(task.id, taskUserInput(task), f.signal);
    await execution.deliver(result.prepared, result.outcome, f.signal);
  }
  const workflow = await session.refresh(f.signal);
  assert.equal(workflow.plan.contractRevision, 'go-v1.10');
  const solves = workflow.tasks.filter((task: any) => task.kind === 'solve');
  assert.deepEqual(solves.map((task: any) => task.model.provider).sort(), ['anthropic', 'openai']);
  for (const task of solves) {
    assert.equal(task.profile.format, 'execution-profile-v7');
    assert.equal(task.profile.limits.deadlineMs, 24_000_000);
    // go-v1.8 (#46 Amendment 1): 2,048 live files, 4,096 salvage, 2 GiB retained; go-v1.10 (#48): 400 commands.
    assert.deepEqual(
      [
        task.profile.computation.limits.maxFiles,
        task.profile.computation.limits.salvageFiles,
        task.profile.computation.limits.maxCommands,
      ],
      [2048, 4096, 400]
    );
  }
  const compact = await researchCompactFixtures();
  // Configure one solve lane; other roles keep the fixture's ordinary outputs.
  const lane = async (task: any, options: Record<string, unknown> = {}) => {
    const manifest = {
      ...compact.manifest,
      result: {
        ...compact.manifest.result,
        problemVersionId: task.problemVersionId,
        resultKind: 'partial_progress',
        claim: `SYNTHETIC bounded lemma (${task.model.provider}).`,
        scope: { coverage: 'partial', description: 'SYNTHETIC subcase only.', assumptions: [] },
      },
      files: [{ path: 'report.md' }, { path: 'data.bin' }],
    };
    const commands = [
      { write: 'report.md', writeBase64: report.toString('base64') },
      { write: 'data.bin', writeBase64: data.toString('base64') },
      { write: 'notes.txt', writeText: 'SYNTHETIC unselected working notes\n' },
    ];
    // The fixture regenerates each request's legacy answer; solve-only options override it after that.
    native.scenario.roleOptions = {
      solve: {
        mode: 'success',
        research: manifest,
        execCommands: task.model.provider === 'openai' ? commands : undefined,
        bashCommands: task.model.provider === 'anthropic' ? commands : undefined,
        ...options,
      },
    };
    await native.save();
    return manifest;
  };
  const solveCalls = async () =>
    (await native.audit()).filter((row: any) => row.kind === 'dispatch' && row.role === 'solve').length;
  return { session, transfer, native, execution, solves, lane, solveCalls };
}
const byProvider = (solves: any[], provider: string) => solves.find((task: any) => task.model.provider === provider);
// Export folders use the service's execution ID, recorded in the acknowledged receipt body.
const serviceExecution = async (session: any, kind: 'complete' | 'failure', local: string) =>
  ((await session.entry()).operations.find((op: any) => op.label === `${kind}:${local}`)!.body as any).executionId;

test('real Fastify/Mongo go-v1.10: two compact partial results settle without critique or another solve', {
  timeout: 240_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const outcomes = [];
      for (const task of p.solves) {
        const manifest = await p.lane(task);
        const result = await p.execution.execute(task.id, taskUserInput(task), f.signal);
        assert.equal(result.outcome.failure, null, `${task.model.provider}: ${result.outcome.detail ?? ''}`);
        assert.equal(result.outcome.state, 'returned');
        assert.deepEqual(result.outcome.research, manifest);
        // The bound native terminal and settled local process are part of the accepted receipt.
        const control = result.outcome.profile!.control!;
        assert.equal(control.localProcess, 'stopped');
        assert(control.terminal && ['completed', 'success'].includes(control.terminal.status));
        await p.execution.deliver(result.prepared, result.outcome, f.signal);
        outcomes.push(result);
      }
      const workflow = await p.session.refresh(f.signal);
      assert(!workflow.tasks.some((task: any) => task.kind === 'critique'), 'partial progress is never critiqued');
      assert.equal(await p.solveCalls(), 2, 'exactly one solve per participating provider');
      const inventory = await p.transfer.recover(f.signal);
      const workspace = await Workspace.create(p.session);
      await workspace.publish(p.transfer, inventory, f.signal);
      for (const result of outcomes) {
        const task = result.prepared.request.task;
        const snapshot = inventory.snapshots.find((value: any) => value.taskId === task.id)!;
        assert.deepEqual(
          snapshot.manifest.entries.map((entry: any) => entry.relativePath).sort(),
          ['data.bin', 'report.md', 'result.json'],
          'only the selected files (plus the application result record) enter the accepted snapshot'
        );
        const location = path.join(workspace.root, 'research', task.id, 'snapshots', snapshot.snapshotId);
        assert.deepEqual(await fs.readFile(path.join(location, 'report.md')), report);
        assert.deepEqual(await fs.readFile(path.join(location, 'data.bin')), data);
        const prefix = task.model.provider === 'anthropic' ? 'scratch' : '';
        const executionId = await serviceExecution(p.session, 'complete', result.prepared.request.executionId);
        assert.equal(
          await fs.readFile(
            path.join(workspace.root, 'research', task.id, 'captured', executionId, prefix, 'notes.txt'),
            'utf8'
          ),
          'SYNTHETIC unselected working notes\n',
          'unselected captures stay readable, outside the result'
        );
      }
    },
    { v9: true }
  );
});

test('real Fastify/Mongo go-v1.10: one returned result and one settled output-limit failure, no retry', {
  timeout: 240_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const openai = byProvider(p.solves, 'openai'),
        anthropic = byProvider(p.solves, 'anthropic');
      await p.lane(openai);
      const returned = await p.execution.execute(openai.id, taskUserInput(openai), f.signal);
      assert.equal(returned.outcome.state, 'returned');
      await p.execution.deliver(returned.prepared, returned.outcome, f.signal);
      await p.lane(anthropic, {
        terminalStatus: 'error_during_execution',
        terminalError: { message: 'Incomplete response returned, reason: max_output_tokens' },
      });
      const failed = await p.execution.execute(anthropic.id, taskUserInput(anthropic), f.signal);
      assert.equal(failed.outcome.state, 'interrupted', 'a bound failed terminal settles the attempt');
      assert.equal(failed.outcome.failure, 'output_limit');
      await p.execution.deliver(failed.prepared, failed.outcome, f.signal).catch(() => undefined);
      const entry = await p.session.entry();
      const ack = entry.operations.find((op: any) => op.label === `failure:${failed.prepared.request.executionId}`)!;
      assert.equal(ack.state, 'acknowledged');
      assert.equal((ack.body as any).executionStatus, 'interrupted');
      const workflow = await p.session.refresh(f.signal);
      // The settled interrupted receipt stops the lane; it is not left as unknown work.
      assert.equal(workflow.tasks.find((task: any) => task.id === anthropic.id).state, 'stopped');
      assert.equal(await p.solveCalls(), 2, 'the failed lane is not retried');
      // The failed lane's saved report remains readable as recovered, unaccepted evidence.
      const workspace = await Workspace.create(p.session);
      await workspace.publish(p.transfer, await p.transfer.recover(f.signal), f.signal);
      assert.deepEqual(
        await fs.readFile(
          path.join(
            workspace.root,
            'research',
            anthropic.id,
            'recovered',
            await serviceExecution(p.session, 'failure', failed.prepared.request.executionId),
            'scratch',
            'report.md'
          )
        ),
        report
      );
    },
    { v9: true }
  );
});

test('real Fastify/Mongo go-v1.10: genuinely unknown work stays protected until explicit abandonment', {
  timeout: 240_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const openai = byProvider(p.solves, 'openai'),
        anthropic = byProvider(p.solves, 'anthropic');
      await p.lane(openai);
      const returned = await p.execution.execute(openai.id, taskUserInput(openai), f.signal);
      await p.execution.deliver(returned.prepared, returned.outcome, f.signal);
      await p.lane(anthropic, { omitTerminal: true });
      const unknown = await p.execution.execute(anthropic.id, taskUserInput(anthropic), f.signal);
      assert.equal(unknown.outcome.state, 'unknown', 'no bound terminal: the provider outcome is uncertain');
      await p.execution.deliver(unknown.prepared, unknown.outcome, f.signal).catch(() => undefined);
      assert.equal(
        (await p.session.refresh(f.signal)).tasks.find((task: any) => task.id === anthropic.id).state,
        'unknown'
      );
      // Recovery never redispatches unknown work.
      const sync = new TaskExecution(p.transfer, () => {
        throw new Error('sync cannot construct a provider');
      });
      await sync.sync(f.signal);
      assert.equal(await p.solveCalls(), 2);
      // Declining keeps it protected; an explicit confirmation abandons only that execution.
      assert.equal((await abandonUnknownTasks(p.session, async () => false, f.signal)).abandoned, false);
      assert.equal(
        (await p.session.refresh(f.signal)).tasks.find((task: any) => task.id === anthropic.id).state,
        'unknown'
      );
      const done = await abandonUnknownTasks(p.session, async () => true, f.signal);
      assert.equal(done.abandoned, true);
      assert.notEqual(done.workflow.tasks.find((task: any) => task.id === anthropic.id)!.state, 'unknown');
      assert.equal(await p.solveCalls(), 2, 'abandonment grants no new solve opportunity');
    },
    { v9: true }
  );
});

test('real Fastify/Mongo go-v1.10: an over-limit lane keeps its live peak after a smaller final capture and a lost ACK', {
  timeout: 240_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const anthropic = byProvider(p.solves, 'anthropic')!;
      // Live inventory reaches 2,049 entries (28 research + 1 + 2,020 runtime); teardown leaves 104.
      await p.lane(anthropic, {
        mode: 'cleanup_hang',
        bashCommands: [{ write: 'partial.txt', writeText: 'SYNTHETIC_PARTIAL_CLAUDE\r\n' }],
        fillScratch: { files: 28, runtimeFiles: 2048 + 1 - 29 },
      });
      const over = await p.execution.execute(anthropic.id, taskUserInput(anthropic), f.signal);
      assert.equal(over.outcome.failure, 'computation_budget');
      const computation = over.outcome.profile!.computation!;
      assert(computation.fileAccounting!.livePeak!.files > 2048, 'the live overrun is preserved');
      assert(computation.fileAccounting!.capture.enumeratedFiles < 2048, 'the final capture is smaller');
      assert.equal(over.outcome.profile!.control!.localStop, 'computation_budget');
      // The failure ACK is lost once; replay after restart is idempotent and dispatches nothing.
      f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
      await assert.rejects(p.execution.deliver(over.prepared, over.outcome, f.signal), /Synthetic lost response/);
      await f.restart();
      const sync = new TaskExecution(p.transfer, () => {
        throw new Error('sync cannot construct a provider');
      });
      await sync.sync(f.signal);
      const entry = await p.session.entry();
      const ack = entry.operations.find((op: any) => op.label === `failure:${over.prepared.request.executionId}`)!;
      assert.equal(ack.state, 'acknowledged');
      assert.equal(await p.solveCalls(), 1, 'only the over-limit lane ran; nothing was redispatched');
    },
    { v9: true }
  );
});

// #46 Amendment 1 (FB5/FB6): a live overrun whose salvage capture reaches the 4,096-entry capacity is transferred and
// retained as failure evidence with explicit omissions; it never becomes a result and nothing is redispatched.
test('real Fastify/Mongo go-v1.10: an overrun retains a 4,096-entry salvage capture with explicit omissions', {
  timeout: 600_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const anthropic = byProvider(p.solves, 'anthropic')!;
      await p.lane(anthropic, {
        mode: 'cleanup_hang',
        bashCommands: [{ write: 'partial.txt', writeText: 'SYNTHETIC_PARTIAL_CLAUDE\r\n' }],
        fillScratch: { files: 4100, runtimeFiles: 0 },
      });
      const over = await p.execution.execute(anthropic.id, taskUserInput(anthropic), f.signal);
      assert.equal(over.outcome.failure, 'computation_budget');
      const accounting = over.outcome.profile!.computation!.fileAccounting!;
      assert(accounting.livePeak!.files > 2048, 'the live overrun is preserved');
      assert(accounting.capture.enumeratedFiles > 4096, 'the final capture saw more than the salvage capacity');
      const started = Date.now();
      await p.execution.deliver(over.prepared, over.outcome, f.signal);
      t.diagnostic(`salvage transfer and receipt: ${Date.now() - started} ms`);
      const entry = await p.session.entry();
      const ack = entry.operations.find((op: any) => op.label === `failure:${over.prepared.request.executionId}`)!;
      assert.equal(ack.state, 'acknowledged');
      // The receipt names the uploaded v3 log: 4,096 retained entries, the excess as explicit omissions.
      const logRef = (ack.body as any).computation.log;
      const log = JSON.parse(
        Buffer.from(await p.transfer.store.read(await p.transfer.download(logRef, f.signal))).toString('utf8')
      );
      assert.equal(log.format, 'computation-log-v4');
      assert.equal(log.files.length, 4096);
      // Thousands of identical empty files share one uploaded artifact; each keeps its own path.
      assert.equal(new Set(log.files.map((file: any) => file.artifact.id)).size <= 3, true);
      assert.equal(new Set(log.files.map((file: any) => file.path)).size, 4096);
      assert(log.omittedFiles.fileLimit >= 1);
      assert.equal(
        log.fileAccounting.capture.enumeratedFiles,
        log.files.length + log.omittedFiles.unsafePath + log.omittedFiles.fileLimit + log.omittedFiles.sizeLimit
      );
      const solve = (await p.session.refresh(f.signal)).tasks.find((task: any) => task.id === anthropic.id);
      assert.notEqual(solve.state, 'returned', 'an over-limit execution is never a successful result');
      assert.equal(await p.solveCalls(), 1, 'nothing was redispatched');
    },
    { v9: true }
  );
});

// #46 Amendment 1 (FB2): the Codex runtime counts the same live budget; its 2,049th file stops the lane.
test('real Fastify/Mongo go-v1.10: a Codex lane past 2,048 live files stops and settles as a failure', {
  timeout: 240_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const openai = byProvider(p.solves, 'openai')!;
      await p.lane(openai, {
        mode: 'exec_hang',
        execCommands: [{ write: 'partial.txt', writeText: 'SYNTHETIC_PARTIAL_CODEX\n' }],
        fillScratch: { files: 2049, runtimeFiles: 0 },
      });
      const over = await p.execution.execute(openai.id, taskUserInput(openai), f.signal);
      assert.equal(over.outcome.failure, 'computation_budget');
      const accounting = over.outcome.profile!.computation!.fileAccounting!;
      assert(accounting.livePeak!.files > 2048, 'the live overrun is measured');
      await p.execution.deliver(over.prepared, over.outcome, f.signal);
      const entry = await p.session.entry();
      const ack = entry.operations.find((op: any) => op.label === `failure:${over.prepared.request.executionId}`)!;
      assert.equal(ack.state, 'acknowledged');
      const solve = (await p.session.refresh(f.signal)).tasks.find((task: any) => task.id === openai.id);
      assert.notEqual(solve.state, 'returned');
      assert.equal(await p.solveCalls(), 1);
    },
    { v9: true }
  );
});

// #46 Amendment 1 (FB3): past the finalize reserve (1,792 of 2,048) the status advises stop, and the report written in
// the remaining reserve completes normally without passing the hard limit.
test('real Fastify/Mongo go-v1.10: the reserves advise stop past 1,792 and the report still completes in the reserve', {
  timeout: 240_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      // The Codex fixture reads the status path from its command environment as Codex does.
      const lane = byProvider(p.solves, 'openai')!;
      const manifest = await p.lane(lane, {
        execCommands: [
          {
            write: 'records-0001.jsonl',
            writeText: '{"case":"SYNTHETIC-0001","coverage":"full"}\n',
            fill: { files: 1800 },
          },
          // Wait for a live inventory to record the status the model would see.
          { write: 'notes.txt', writeText: 'SYNTHETIC notes\n', delay: 7000 },
          { write: 'report.md', writeBase64: report.toString('base64') },
          { write: 'data.bin', writeBase64: data.toString('base64') },
        ],
      });
      const result = await p.execution.execute(lane.id, taskUserInput(lane), f.signal);
      assert.equal(result.outcome.failure, null, result.outcome.detail ?? '');
      assert.deepEqual(result.outcome.research, manifest);
      const samples = result.outcome.profile!.control!.budget;
      // go-v1.10: v3 samples also state the command allowance, the observed starts and the command reserves.
      assert(samples.every((sample: any) => sample.format === 'task-budget-v3'));
      assert(
        samples.every(
          (sample: any) =>
            sample.commandLimit === 400 &&
            sample.commandReserves.checkpointAt === 300 &&
            sample.commandReserves.finalizeAt === 360 &&
            sample.observedCommands !== null &&
            sample.observedCommands <= result.outcome.profile!.computation!.commands!
        )
      );
      // The receipt states the aggregate provider-request ledger of its native harness beside the control evidence.
      assert.equal(
        result.outcome.profile!.usageLedger?.harness,
        lane.model.provider === 'openai' ? 'codex' : 'claude_code'
      );
      const stop: any = samples.find((sample: any) => sample.observedFiles !== null && sample.observedFiles >= 1792);
      assert(stop, 'a sample observed the tree past the finalize reserve');
      assert.equal(stop.advice, 'stop');
      assert.deepEqual(stop.reserves, { checkpointAt: 1536, finalizeAt: 1792 });
      // Each recorded sample is a delivered status-file write (the coupled audit keeps metadata only; the status file
      // contents are covered by the unit tests).
      assert.equal(stop.delivery, 'status_file');
      assert(
        result.outcome.profile!.computation!.fileAccounting!.livePeak!.files <= 2048,
        'the hard limit was not passed'
      );
      await p.execution.deliver(result.prepared, result.outcome, f.signal);
      const settled = (await p.session.refresh(f.signal)).tasks.find((task: any) => task.id === lane.id);
      assert.equal(settled.state, 'returned');
    },
    { v9: true }
  );
});

// #46 Amendment 1 (FB4): substantial evidence in bounded chunks. Thousands of case records across many sequential
// batches go into two reused ledgers and ~3 MiB certificate shards (one truncated, explicit UNKNOWN coverage), so
// bookkeeping stays a handful of files and every byte is retained exactly.
test('real Fastify/Mongo go-v1.10: thousands of records in reused ledgers and bounded shards are retained exactly', {
  timeout: 300_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const anthropic = byProvider(p.solves, 'anthropic')!;
      const record = (index: number, coverage = 'full') =>
        `{"case":"SYNTHETIC-${String(index).padStart(5, '0')}","coverage":"${coverage}","inputSha256":"${'a'.repeat(64)}","producer":0,"checker":0}\n`;
      const batches = 40,
        perBatch = 100;
      let ledger = '';
      const commands: any[] = [];
      for (let batch = 0; batch < batches; batch++) {
        for (let index = 0; index < perBatch; index++)
          ledger += record(batch * perBatch + index, batch === batches - 1 && index === 0 ? 'UNKNOWN' : 'full');
        // The same two ledgers are rewritten each batch (append semantics), never a new file per batch.
        commands.push({ write: 'ledger-cases.jsonl', writeText: ledger });
        commands.push({
          write: 'ledger-batches.jsonl',
          writeText: `{"batches":${batch + 1},"restart":"resume at ${batch + 1}"}\n`,
        });
      }
      const shard = Buffer.alloc(3 * 1024 * 1024, 67);
      const truncated = Buffer.concat([Buffer.alloc(1024 * 1024, 68), Buffer.from('{"case":"SYNTHETIC-TRUNC')]);
      commands.push({ write: 'certificate-0001.bin', writeBase64: shard.toString('base64') });
      commands.push({ write: 'certificate-0002.bin', writeBase64: truncated.toString('base64') });
      commands.push({ write: 'report.md', writeBase64: report.toString('base64') });
      commands.push({ write: 'data.bin', writeBase64: data.toString('base64') });
      await p.lane(anthropic, { bashCommands: commands });
      const result = await p.execution.execute(anthropic.id, taskUserInput(anthropic), f.signal);
      assert.equal(result.outcome.failure, null, result.outcome.detail ?? '');
      const accounting = result.outcome.profile!.computation!.fileAccounting!;
      assert(accounting.capture.enumeratedFiles < 20, `bookkeeping stays small: ${accounting.capture.enumeratedFiles}`);
      await p.execution.deliver(result.prepared, result.outcome, f.signal);
      const inventory = await p.transfer.recover(f.signal);
      const workspace = await Workspace.create(p.session);
      await workspace.publish(p.transfer, inventory, f.signal);
      const executionId = await serviceExecution(p.session, 'complete', result.prepared.request.executionId);
      const captured = path.join(workspace.root, 'research', anthropic.id, 'captured', executionId, 'scratch');
      const kept = await fs.readFile(path.join(captured, 'ledger-cases.jsonl'), 'utf8');
      assert.equal(kept.split('\n').filter(Boolean).length, batches * perBatch, 'every case record is preserved');
      assert.match(kept, /"coverage":"UNKNOWN"/);
      assert.deepEqual(await fs.readFile(path.join(captured, 'certificate-0001.bin')), shard);
      assert.deepEqual(await fs.readFile(path.join(captured, 'certificate-0002.bin')), truncated);
    },
    { v9: true }
  );
});

// #46 Amendment 1 (FB7): one lane's limit stop never erases the other lane's result, and a lost acknowledgment, a
// restart and repeated sync never repeat inference, reissue a solve or discard surviving work.
test('real Fastify/Mongo go-v1.10: a limit stop keeps the other lane result across lost ACK, restart and syncs', {
  timeout: 300_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const openai = byProvider(p.solves, 'openai')!;
      const anthropic = byProvider(p.solves, 'anthropic')!;
      await p.lane(openai);
      const good = await p.execution.execute(openai.id, taskUserInput(openai), f.signal);
      assert.equal(good.outcome.failure, null, good.outcome.detail ?? '');
      await p.execution.deliver(good.prepared, good.outcome, f.signal);
      await p.lane(anthropic, {
        mode: 'cleanup_hang',
        bashCommands: [{ write: 'partial.txt', writeText: 'SYNTHETIC_PARTIAL_CLAUDE\r\n' }],
        fillScratch: { files: 28, runtimeFiles: 2048 + 1 - 29 },
      });
      const over = await p.execution.execute(anthropic.id, taskUserInput(anthropic), f.signal);
      assert.equal(over.outcome.failure, 'computation_budget');
      f.loseNext((row: any) => row.path.endsWith('/failure') && row.status === 200);
      await assert.rejects(p.execution.deliver(over.prepared, over.outcome, f.signal), /Synthetic lost response/);
      await f.restart();
      const sync = new TaskExecution(p.transfer, () => {
        throw new Error('sync cannot construct a provider');
      });
      for (let round = 0; round < 3; round++) await sync.sync(f.signal);
      const workflow = await p.session.refresh(f.signal);
      const solves = workflow.tasks.filter((task: any) => task.kind === 'solve');
      assert.equal(solves.length, 2, 'no solve was reissued');
      assert.equal(solves.find((task: any) => task.id === openai.id).state, 'returned', 'the other lane result stays');
      assert.notEqual(solves.find((task: any) => task.id === anthropic.id).state, 'returned');
      assert(
        workflow.results.some((value: any) => value.taskId === openai.id),
        'the returned result is retained'
      );
      assert.equal(await p.solveCalls(), 2, 'no inference was repeated');
      const entry = await p.session.entry();
      assert.equal(
        entry.operations.find((op: any) => op.label === `failure:${over.prepared.request.executionId}`)!.state,
        'acknowledged'
      );
    },
    { v9: true }
  );
});

// #48 B08 (client #32 requirements 5 and 6): compact summaries with full evidence. Each bounded batch prints only a
// compact summary (job and case IDs, completed and remaining coverage, failures and UNKNOWN cases, the checker verdict,
// exit status and exact artifact references with hashes). Every case record, certificate, the failed branch and the
// restart information stay in files that are retained byte for byte. A lost acknowledgment, a restart and repeated
// sync neither redispatch the solve nor change the usage it states.
test('real Fastify/Mongo go-v1.10: compact batch summaries keep every case, certificate and failed branch retained', {
  timeout: 300_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const p = await prepare(f);
      const openai = byProvider(p.solves, 'openai')!;
      const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
      const batches = 3,
        perBatch = 100,
        total = batches * perBatch;
      const id = (index: number) => `SYNTHETIC-${String(index).padStart(4, '0')}`;
      const files = new Map<string, Buffer>();
      const summaries: string[] = [];
      const commands: any[] = [];
      for (let batch = 1; batch <= batches; batch++) {
        const first = (batch - 1) * perBatch + 1,
          last = batch * perBatch;
        const failed = batch === 2 ? [id(first + 41)] : [];
        const unknown = batch === 3 ? [id(first + 76)] : [];
        let records = '';
        for (let index = first; index <= last; index++) {
          const status = failed.includes(id(index)) ? 'failed' : unknown.includes(id(index)) ? 'UNKNOWN' : 'verified';
          records += `{"case":"${id(index)}","status":"${status}","producer":"${'p'.repeat(48)}","checker":"${'c'.repeat(48)}"}\n`;
        }
        const casesFile = `cases-batch-${batch}.jsonl`;
        const certificate = `certificate-batch-${batch}.bin`;
        files.set(casesFile, Buffer.from(records));
        files.set(certificate, Buffer.alloc(256 * 1024, 64 + batch));
        if (failed.length)
          files.set(
            `failed-branch-batch-${batch}.log`,
            Buffer.from(`SYNTHETIC checker trace for ${failed[0]}\n`.repeat(2000))
          );
        const restart = `{"job":"SYNTHETIC-JOB","nextBatch":${batch + 1},"remaining":"${batch === batches ? 'none' : `${id(last + 1)}-${id(total)}`}"}\n`;
        const artifacts = [...files].filter(
          ([name]) =>
            name.endsWith(`batch-${batch}.jsonl`) ||
            name.endsWith(`batch-${batch}.bin`) ||
            name.endsWith(`batch-${batch}.log`)
        );
        const summary = `${JSON.stringify({
          job: 'SYNTHETIC-JOB',
          batch,
          cases: `${id(first)}-${id(last)}`,
          completed: last,
          remaining: total - last,
          failures: failed,
          unknown,
          checker: `accepted ${perBatch - failed.length - unknown.length}/${perBatch}`,
          exit: failed.length ? 1 : 0,
          artifacts: artifacts.map(([name, bytes]) => ({ path: name, sha256: sha256(bytes), bytes: bytes.length })),
        })}\n`;
        summaries.push(summary);
        // The emulator writes one file per call; the batch's summary is the output of its last call.
        for (const [index, [name, bytes]] of artifacts.entries())
          commands.push({
            write: name,
            writeBase64: bytes.toString('base64'),
            ...(index === artifacts.length - 1 ? { output: summary, exitCode: failed.length ? 1 : 0 } : { output: '' }),
          });
        commands.push({ write: 'restart.json', writeText: restart, output: '' });
      }
      commands.push({ write: 'report.md', writeBase64: report.toString('base64'), output: '' });
      commands.push({ write: 'data.bin', writeBase64: data.toString('base64'), output: '' });
      // Two synthetic provider responses with usage, so the receipt and the private ledger state a nonzero count.
      const usage = (input: number) => ({
        inputTokens: input,
        cachedInputTokens: input - 500,
        cacheWriteInputTokens: 500,
        outputTokens: 40,
        reasoningOutputTokens: 10,
        totalTokens: input + 40,
      });
      await p.lane(openai, {
        execCommands: commands,
        rawResponses: [
          { id: 'resp_parity_1', usage: usage(20_000) },
          { id: 'resp_parity_2', usage: usage(21_000) },
        ],
      });
      const result = await p.execution.execute(openai.id, taskUserInput(openai), f.signal);
      assert.equal(result.outcome.failure, null, result.outcome.detail ?? '');
      // Recovery: the completion acknowledgment is lost, the client restarts and syncs repeatedly.
      f.loseNext((row: any) => row.path.endsWith('/complete') && row.status === 200);
      await assert.rejects(p.execution.deliver(result.prepared, result.outcome, f.signal), /Synthetic lost response/);
      await f.restart();
      const sync = new TaskExecution(p.transfer, () => {
        throw new Error('sync cannot construct a provider');
      });
      for (let round = 0; round < 3; round++) await sync.sync(f.signal);
      assert.equal(await p.solveCalls(), 1, 'no inference was repeated');
      const solve = (await p.session.refresh(f.signal)).tasks.find((task: any) => task.id === openai.id);
      assert.equal(solve.state, 'returned');
      // The receipt states the same usage as the private ledger, once.
      const privateLedger = JSON.parse(
        await fs.readFile(path.join(result.prepared.directory, 'usage-ledger.json'), 'utf8')
      );
      assert.equal(privateLedger.responses.length, 2);
      assert.equal(result.outcome.profile!.usageLedger!.responses, 2);
      assert.equal(result.outcome.profile!.usageLedger!.totals.output, 80);
      // What the model saw: each command output is at most a compact summary, never a ledger or shard.
      const entry = await p.session.entry();
      const ack = entry.operations.find((op: any) => op.label === `complete:${result.prepared.request.executionId}`)!;
      assert.equal(ack.state, 'acknowledged');
      // The acknowledged receipt, replayed after the lost acknowledgment, states the same usage once.
      assert.deepEqual((ack.body as any).observation.profile.usageLedger, result.outcome.profile!.usageLedger);
      const log = JSON.parse(
        Buffer.from(
          await p.transfer.store.read(await p.transfer.download((ack.body as any).computation.log, f.signal))
        ).toString('utf8')
      );
      assert.equal(log.format, 'computation-log-v4');
      // Each command's returned output is its own uploaded artifact; the nonempty ones are exactly the summaries.
      const outputs: string[] = [];
      for (const command of log.commands)
        if (command.output.combined.byteLength > 0)
          outputs.push(
            Buffer.from(
              await p.transfer.store.read(await p.transfer.download(command.output.combined, f.signal))
            ).toString('utf8')
          );
      assert.deepEqual(outputs, summaries, 'the retained command outputs are exactly the compact summaries');
      assert(
        log.commands.every((command: any) => !command.truncated),
        'nothing the model saw was truncated'
      );
      assert.deepEqual(
        log.commands.filter((command: any) => command.exitCode === 1).length,
        1,
        'the failed batch keeps its exit status'
      );
      // What is retained: every referenced artifact, byte for byte, under the hash its summary named.
      const inventory = await p.transfer.recover(f.signal);
      const workspace = await Workspace.create(p.session);
      await workspace.publish(p.transfer, inventory, f.signal);
      const executionId = await serviceExecution(p.session, 'complete', result.prepared.request.executionId);
      // A Codex lane's research files sit directly in the captured execution folder (Claude Code's under scratch/).
      const captured = path.join(workspace.root, 'research', openai.id, 'captured', executionId);
      for (const summary of summaries)
        for (const artifact of JSON.parse(summary).artifacts) {
          const kept = await fs.readFile(path.join(captured, artifact.path));
          assert.equal(sha256(kept), artifact.sha256, artifact.path);
          assert.equal(kept.length, artifact.bytes, artifact.path);
        }
      let cases = '';
      for (let batch = 1; batch <= batches; batch++)
        cases += await fs.readFile(path.join(captured, `cases-batch-${batch}.jsonl`), 'utf8');
      const kept = cases
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        kept.map((record) => record.case),
        Array.from({ length: total }, (_, index) => id(index + 1)),
        'every logical case is retained, in order'
      );
      assert.deepEqual(
        kept.filter((record) => record.status !== 'verified').map((record) => [record.case, record.status]),
        [
          [id(142), 'failed'],
          [id(277), 'UNKNOWN'],
        ]
      );
      assert.deepEqual(
        await fs.readFile(path.join(captured, 'failed-branch-batch-2.log')),
        files.get('failed-branch-batch-2.log')
      );
      assert.match(await fs.readFile(path.join(captured, 'restart.json'), 'utf8'), /"nextBatch":4,"remaining":"none"/);
    },
    { v9: true }
  );
});
