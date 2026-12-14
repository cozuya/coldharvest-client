import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { CONTRIBUTION_VERSION, BYOK_VERSION } from '../../src/workflow/readiness.ts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import path from 'node:path';
import { run } from '../helpers/go-v1-app.mts';
import { ready } from '../helpers/resume-fixture.mts';

for (const provider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo: ${provider} cancellation after the started journal write recovers an unsent solve`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const fixture = await researchFixture(f);
      const { account, accounts, journal, options } = await ready(f, fixture);
      if (provider === 'openai')
        await accounts.setup(
          (await accounts.active())!,
          { modes: { openai: 'api_key', anthropic: 'disabled' }, defaultProvider: 'openai' },
          { openai: 'sk-SYNTHETIC-ROUND-abcdef012345', anthropic: null },
          { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION }
        );
      const cancel = new AbortController();
      let interruptedId = '';
      const factory: typeof fixture.factory = (task, root) => {
        const executor = fixture.factory(task, root);
        return {
          ...executor,
          async dispatch(prepared, signal, events, sink) {
            if (task.kind === 'solve' && !interruptedId) {
              const stored = (await journal.latest(account.accountId))!.executions.find(
                (value) => value.clientExecutionId === prepared.request.executionId
              )!;
              assert.equal(stored.state, 'started');
              assert.equal(stored.inputs![0]!.started, true);
              assert(stored.inputs![0]!.receipt, 'private input was acknowledged before the started flag');
              interruptedId = prepared.request.executionId;
              cancel.abort();
            }
            return executor.dispatch(prepared, signal, events, sink);
          },
        };
      };
      assert.equal(
        await run(['go'], fixture.context, {
          ...options,
          executorFactory: factory,
          signal: AbortSignal.any([f.signal, cancel.signal]),
        }),
        130,
        fixture.output()
      );
      assert(interruptedId);
      const before = (await journal.latest(account.accountId))!;
      const interrupted = before.executions.find((value) => value.clientExecutionId === interruptedId)!;
      assert.equal(interrupted.state, 'rejected_before_execution');
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'solve').length, 0);
      const receiptPath = path.join(
        path.dirname(journal.root),
        'evidence',
        account.accountId,
        before.invocationId,
        'executions',
        interruptedId,
        'outcome.json'
      );
      const receipt = await fs.readFile(receiptPath);
      const outcome = JSON.parse(receipt.toString()).outcome;
      assert.equal(outcome.failure, 'cancelled');
      assert.deepEqual(
        [outcome.identity.effectiveModel, outcome.identity.effectiveEffort, outcome.identity.requestId],
        [null, null, null]
      );
      // This old plan precedes execution profiles; no newer observation is manufactured.
      assert.equal(outcome.profile, undefined);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      const after = (await journal.latest(account.accountId))!;
      assert.equal(after.invocationId, before.invocationId);
      assert.equal(after.workflow!.status, 'completed');
      const solves = fixture.calls.filter((value) => value.request.task.kind === 'solve');
      assert.equal(solves.length, 1);
      assert.equal(solves[0]!.request.task.id, interrupted.taskId);
      assert.notEqual(solves[0]!.request.executionId, interruptedId);
      assert.deepEqual(await fs.readFile(receiptPath), receipt);
      const calls = fixture.calls.length;
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      assert.equal(fixture.calls.length, calls);
    });
  });

for (const boundary of ['lost acknowledgment', 'after acknowledgment'] as const)
  test(`real Fastify/Mongo: pre-dispatch rejection interrupted ${boundary} settles before replacement`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const fixture = await researchFixture(f);
      const { account, journal, options } = await ready(f, fixture);
      f.loseNext((exchange: any) => exchange.path.endsWith('/dispatch'));
      assert.equal(await run(['go'], fixture.context, options), 1, fixture.output());
      const original = (await journal.latest(account.accountId))!;
      const id = original.executions[0]!.clientExecutionId;
      const session = new ResearchSession(
        journal,
        f.service,
        account.accountId,
        account.receipt!,
        original.invocationId
      );
      const execution = new TaskExecution(
        new EvidenceTransfer(
          session,
          new EvidenceStore(path.join(path.dirname(journal.root), 'evidence'), account.accountId, original.invocationId)
        ),
        fixture.factory
      );
      if (boundary === 'lost acknowledgment')
        f.loseNext(
          (exchange: any) =>
            exchange.path.endsWith('/failure') && exchange.body?.observation?.adapter === 'client-pre-dispatch'
        );
      else {
        const mutate = session.mutate.bind(session);
        session.mutate = async (...args) => {
          const response = await mutate(...args);
          if (args[0] === `failure:${id}`) throw new Error('SYNTHETIC crash after durable acknowledgment');
          return response;
        };
      }
      await assert.rejects(execution.reconcile(f.signal));
      const interrupted = await session.entry();
      assert.equal(interrupted.executions[0]!.state, 'authorized');
      assert.equal(
        interrupted.operations!.find((operation) => operation.label === `failure:${id}`)!.state,
        boundary === 'lost acknowledgment' ? 'pending' : 'acknowledged'
      );
      const current = await session.refresh(f.signal);
      assert(!current.tasks.some((task) => task.execution?.executionId === id));
      assert.equal(fixture.calls.length, 0);
      // Reconcile settles an already acknowledged failure; transfer-only sync also
      // settles it when that sync is the operation that recovers the lost reply.
      if (boundary === 'after acknowledgment') await execution.reconcile(f.signal);
      const synced = await execution.sync(f.signal);
      assert.deepEqual(synced.failures, []);
      assert.equal((await session.entry()).executions[0]!.state, 'rejected_before_execution');
      assert.equal(fixture.calls.length, 0);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      const calls = fixture.calls.length;
      assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'scout').length, 1);
      assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
      assert.equal(fixture.calls.length, calls);
      const settled = (await journal.latest(account.accountId))!.executions[0]!;
      assert.equal(settled.clientExecutionId, id);
      assert(!settled.inputs!.some((input) => input.started));
    });
  });

test('real Fastify/Mongo: lost dispatch acknowledgment reconciles an uncalled execution before resuming', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const fixture = await researchFixture(f);
    const { account, journal, options } = await ready(f, fixture);
    f.loseNext((exchange: any) => exchange.path.endsWith('/dispatch'));
    assert.equal(await run(['go'], fixture.context, options), 1, fixture.output());
    const original = (await journal.latest(account.accountId))!;
    assert.equal(original.executions[0]!.dispatch, null);
    assert.equal(fixture.calls.length, 0);
    assert.equal(await run(['resume'], fixture.context, options), 0, fixture.output());
    const latest = (await journal.latest(account.accountId))!;
    assert.equal(latest.invocationId, original.invocationId);
    assert.equal(latest.executions[0]!.state, 'rejected_before_execution');
    assert(latest.executions[0]!.dispatch);
    assert.equal(fixture.calls.filter((value) => value.request.task.kind === 'scout').length, 1);
    assert(f.exchanges.some((exchange: any) => exchange.body?.observation?.adapter === 'client-pre-dispatch'));
    const noCall = latest.executions[0]!;
    assert(!noCall.inputs!.some((input) => input.started));
  });
});
