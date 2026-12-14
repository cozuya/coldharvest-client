import { exhausted } from '../helpers/resume-fixture.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { researchGo, ResearchInterrupted } from '../../src/workflow/go.ts';
import { withLease } from '../../src/workflow/lease.ts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { selectTarget, taskUserInput } from '../../src/workflow/selection.ts';
import { initialRound } from '../../src/workflow/round.ts';
import { ServiceError } from '../../src/service/messages.ts';
import { setTimeout as delay } from 'node:timers/promises';

test('real Fastify/Mongo: command lease renews and cancels work after a lost heartbeat response', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session } = await f.start();
    await withLease(
      session,
      f.signal,
      async (signal) => {
        while (f.exchanges.filter((value: any) => value.path.endsWith('/heartbeat')).length < 10)
          await delay(10, undefined, { signal });
      },
      50
    );
    const count = f.exchanges.filter((value: any) => value.path.endsWith('/heartbeat')).length;
    await delay(100);
    assert.equal(f.exchanges.filter((value: any) => value.path.endsWith('/heartbeat')).length, count);
    f.loseNext((value: any) => value.path.endsWith('/heartbeat') && value.status === 200);
    let cancelled = false;
    await assert.rejects(
      withLease(
        session,
        f.signal,
        async (signal) => {
          try {
            await delay(10000, undefined, { signal });
          } finally {
            cancelled = signal.aborted;
          }
        },
        50
      )
    );
    assert(cancelled);
    assert.equal(f.exchanges.filter((value: any) => value.path.endsWith('/heartbeat')).length, count + 1);
    assert.equal(
      ((await session.entry()).operations ?? []).filter((value: any) => value.operation === 'heartbeat').length,
      0
    );
    cancelled = false;
    await assert.rejects(
      withLease(
        session,
        f.signal,
        async (signal) => {
          const control = await session.authority(f.signal);
          await f.service.call(
            'pause',
            { workflowId: (await session.entry()).workflow!.id },
            {
              ...f.mutation(),
              workflowRevision: control.workflowRevision,
              lease: control.lease,
              reason: 'participant_interrupted',
            },
            session.receipt,
            f.signal
          );
          try {
            await delay(10000, undefined, { signal });
          } finally {
            cancelled = signal.aborted;
          }
        },
        50
      )
    );
    assert(cancelled, 'an externally paused workflow cancels running work');
  });
});

test('real Fastify/Mongo: heartbeat cannot change authority during a multi-chunk private input upload', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const original = f.http.request.bind(f.http);
    let chunks = 0;
    f.http.request = async (url: URL, message: any, signal: AbortSignal) => {
      if (message.method === 'PUT') {
        chunks++;
        const heartbeats = f.exchanges.filter((value: any) => value.path.endsWith('/heartbeat')).length;
        await delay(150, undefined, { signal });
        assert.equal(f.exchanges.filter((value: any) => value.path.endsWith('/heartbeat')).length, heartbeats);
      }
      return original(url, message, signal);
    };
    const bytes = Buffer.alloc(4 * 1024 * 1024 + 17, 'a');
    await withLease(
      session,
      f.signal,
      async (signal) => {
        const ref = await transfer.upload(
          workflow.tasks[0].id,
          'overlapping-renewal-input',
          await transfer.store.put(bytes),
          'private_input',
          () => session.authority(signal),
          signal
        );
        assert.equal(ref.byteLength, bytes.length);
        while (!f.exchanges.some((value: any) => value.path.endsWith('/heartbeat')))
          await delay(10, undefined, { signal });
      },
      20
    );
    assert.equal(chunks, 2);
    assert(f.exchanges.filter((value: any) => value.method === 'PUT').every((value: any) => value.status === 200));
    assert.equal((await session.entry()).uploads[0].finalized, true);
  });
});

for (const reason of ['billing', 'policy'] as const)
  test(`real Fastify/Mongo: acknowledged ${reason} pause completes slow archive recovery under heartbeat monitoring`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const { session, transfer } = await f.start();
      const fixture = await researchFixture(f, async (request, research) => {
        if (request.task.kind === 'solve') {
          if (reason === 'billing') return exhausted(402);
          await f.db.collectionOf(f.store, 'local_policy_selectors').deleteOne({ _id: 'critique' });
          if (research.result.kind === 'solve') {
            research.result.resultKind = 'candidate_proof';
            research.result.claim = 'SYNTHETIC candidate requiring unavailable critique policy.';
            research.result.scope = { coverage: 'full', description: 'SYNTHETIC claim.', assumptions: [] };
          }
        }
        return { research };
      });
      const execution = new TaskExecution(transfer, fixture.factory);
      const original = f.http.request.bind(f.http);
      let delayed = 0;
      f.http.request = async (url: URL, message: any, signal: AbortSignal) => {
        if (url.pathname.endsWith('/evidence') && (await session.entry()).workflow!.status === 'paused') {
          delayed++;
          await delay(150, undefined, { signal });
        }
        return original(url, message, signal);
      };
      const selected = await selectTarget(execution, fixture.view, f.signal, async (workspace) =>
        withLease(session, f.signal, (signal) => initialRound(execution, workspace, fixture.view, signal), 20)
      );
      assert.equal(selected.state, 'selected');
      if (selected.state !== 'selected') throw new Error('Expected target');
      assert.equal(selected.value.workflow.status, 'paused');
      assert.equal(
        selected.value.workflow.pauseReason,
        reason === 'billing' ? 'billing_exhausted' : 'unsupported_capability'
      );
      assert(delayed > 0);
      assert(f.exchanges.some((value: any) => value.path.endsWith('/heartbeat')));
      await fixture.view.handoff(selected.value);
      assert.match(
        fixture.output(),
        new RegExp(
          `Initial round is paused \\(${reason === 'billing' ? 'billing exhausted' : 'unsupported capability'}\\)`
        )
      );
      assert.match(fixture.output(), /Central archive:/);
    });
  });

for (const cancel of [false, true])
  test(`real Fastify/Mongo: ${cancel ? 'cancelling' : 'stopping'} search at its limit releases the lease without resetting cycles`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const { session } = await f.start();
      const fixture = await researchFixture(f, async (_request, research) => {
        assert.equal(research.result.kind, 'scout');
        if (research.result.kind === 'scout')
          research.result.outcome = { kind: 'no_target', reason: 'SYNTHETIC no eligible target.' };
        return { research };
      });
      if (cancel)
        fixture.view.continueSearch = async () => {
          throw new DOMException('Synthetic prompt cancellation', 'AbortError');
        };
      if (cancel)
        await assert.rejects(researchGo(session, fixture.factory, fixture.view, f.signal), ResearchInterrupted);
      else {
        const result = await researchGo(session, fixture.factory, fixture.view, f.signal);
        assert.equal(result.workflow.status, 'awaiting_search_continue');
        assert.equal(result.workflow.lease, null);
      }
      const ended = await session.refresh(f.signal);
      assert.deepEqual(ended.cycles, { allowed: 3, consumed: 3 });
      assert.equal(ended.lease, null);
      assert.equal(fixture.calls.length, 3);
      if (!cancel) {
        await f.service.call(
          'resume',
          { workflowId: ended.id },
          {
            ...f.mutation(),
            workflowRevision: ended.revision,
            workerId: (await session.entry()).workerId,
          },
          session.receipt,
          f.signal
        );
        const again = await researchGo(session, fixture.factory, fixture.view, f.signal);
        assert.equal(again.workflow.lease, null, 'a new lease generation needs its own release receipt');
        assert.deepEqual(again.workflow.cycles, ended.cycles);
        assert.equal(fixture.calls.length, 3);
      }
      const next = await f.start();
      assert.notEqual(next.workflow.id, ended.id);
      assert.deepEqual((await session.refresh(f.signal)).cycles, ended.cycles);
      assert.equal((await session.entry()).invocationId, session.invocationId);
    });
  });

test('real Fastify/Mongo: reservation loss returned by heartbeat cancels before the next renewal interval', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start();
    const fixture = await researchFixture(f);
    const execution = new TaskExecution(transfer, fixture.factory);
    const scout = await execution.execute(workflow.tasks[0].id, taskUserInput(workflow.tasks[0]), f.signal);
    const next = await execution.deliver(scout.prepared, scout.outcome, f.signal);
    assert.equal(next.phase, 'novelty');
    const original = f.http.request.bind(f.http);
    const completed = Promise.withResolvers<void>();
    f.http.request = async (url: URL, message: any, signal: AbortSignal) => {
      const heartbeat = url.pathname.endsWith('/heartbeat');
      if (heartbeat) {
        await f.db
          .collectionOf(f.store, 'target_reservations')
          .updateOne({ _id: next.selection!.reservationId }, { $set: { expiresAt: new Date(0) } });
      }
      const reply = await original(url, message, signal);
      if (heartbeat) {
        assert.equal(reply.status, 200);
        assert.equal(JSON.parse(Buffer.from(reply.body).toString()).workflow.pauseReason, 'reservation_lost');
        completed.resolve();
      }
      return reply;
    };
    await assert.rejects(
      withLease(
        session,
        f.signal,
        async (signal) => {
          await completed.promise;
          await delay(300);
          assert(signal.aborted, 'known authority loss must not wait for the next 1000 ms tick');
          signal.throwIfAborted();
        },
        1000
      ),
      (error) => error instanceof ServiceError && error.code === 'LEASE_LOST'
    );
    assert.equal(f.exchanges.filter((value: any) => value.path.endsWith('/heartbeat')).length, 1);
  });
});
