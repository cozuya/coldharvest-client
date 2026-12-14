import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { SubscriptionExecutor } from '../../src/providers/subscription.ts';
import { Journal } from '../../src/persistence/journal.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';
import { withCoupled } from '../helpers/coupled.mts';

for (const provider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo: ${provider} native tool exhaustion reports and recovers without redispatch`, {
    timeout: 60000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const started = await f.start(provider, false, 'subscription');
      const bin = path.join(f.scratch, 'native');
      await fs.mkdir(bin, { mode: 0o700 });
      for (const name of ['codex', 'claude']) {
        await fs.copyFile(new URL('../fixtures/native-provider.mjs', import.meta.url), path.join(bin, name));
        await fs.chmod(path.join(bin, name), 0o700);
      }
      await fs.copyFile(
        new URL('../fixtures/research-output.mjs', import.meta.url),
        path.join(bin, 'research-output.mjs')
      );
      await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
      await fs.writeFile(
        path.join(bin, 'scenario.json'),
        JSON.stringify({
          mode: 'success',
          toolCalls: 101,
          outputs: (await researchFixtures()).outputs,
        })
      );
      const execution = new TaskExecution(
        started.transfer,
        (_task, root) =>
          new SubscriptionExecutor({
            root,
            env: { PATH: process.env.PATH, HOME: f.scratch },
            binaries: { codex: path.join(bin, 'codex'), claude: path.join(bin, 'claude') },
          })
      );
      const task = started.workflow.tasks[0]!;
      const found = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(found.outcome.failure, 'tool_limit');
      assert.equal(found.outcome.state, 'unknown');
      assert.equal(found.outcome.observedTools.length, 100);
      const capture = await fs.readFile(path.join(found.prepared.directory, 'stdout.ndjson'), 'utf8');
      assert(capture.includes(provider === 'openai' ? 'web-101' : 'search-101'), 'overflow remains in private capture');
      f.loseNext((exchange: any) => exchange.path.endsWith('/failure') && exchange.status === 200);
      await assert.rejects(execution.deliver(found.prepared, found.outcome, f.signal));
      const failure = f.exchanges.findLast((exchange: any) => exchange.path.endsWith('/failure'));
      assert.equal(failure.status, 200, 'the pinned server accepts the tool-limit failure');
      assert.equal(failure.body.reason, 'provider_failure');
      assert.equal(failure.body.executionStatus, 'unknown');
      assert.equal(failure.body.observation.observedTools.length, 100);
      await f.restart();
      const original = started.session;
      const session = new ResearchSession(
        new Journal(original.journal.root),
        f.service,
        original.accountId,
        original.receipt,
        original.invocationId
      );
      const recovered = new TaskExecution(new EvidenceTransfer(session, started.transfer.store), () => {
        throw new Error('Recovery cannot dispatch another provider call.');
      });
      const synced = await recovered.sync(f.signal);
      assert.deepEqual(synced.failures, []);
      const entry = await session.entry();
      assert.equal(entry.workflow!.status, 'paused');
      assert.equal(entry.workflow!.pauseReason, 'provider_failure');
      assert.equal(entry.workflow!.recovery, 'reconcile_dispatch');
      assert(
        entry.operations?.some(
          (value) => value.label === `failure:${found.prepared.request.executionId}` && value.state === 'acknowledged'
        )
      );
      assert(!entry.operations?.some((value) => value.label === `complete:${found.prepared.request.executionId}`));
      const audit = (await fs.readFile(path.join(bin, 'audit.ndjson'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(audit.filter((value) => value.kind === 'dispatch').length, 1);
    });
  });
