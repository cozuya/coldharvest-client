// go-v2.1 lease renewal against the real server: heartbeat grace (#57 R3d), loss, expiry of the session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withLaunchCoupled, launchClientIdentity, type LaunchFixture } from '../helpers/launch-coupled.mts';
import { withLaunchLease, type LeaseScope } from '../../src/launch/lease.ts';
import { launchMutation, LaunchServiceError } from '../../src/launch/service.ts';

const until = async (condition: () => boolean | Promise<boolean>, label: string) => {
  for (let i = 0; i < 1000; i++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${label}.`);
};
const heartbeats = (f: LaunchFixture) =>
  f.exchanges.filter((e) => /\/heartbeat$/.test(e.path) && e.status === 200).length;
const options = { intervalMs: 20, backoffMs: 5 };

test('real Fastify/Mongo: renewal keeps the lease, and failed heartbeats are retried inside the lease window', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, workflow } = await f.start('go');
    const granted = Date.parse(workflow.lease!.expiresAt);
    await withLaunchLease(
      session,
      f.signal,
      async (scope) => {
        await until(() => heartbeats(f) >= 2, 'two renewals');
        // Time passes; each renewal moves the expiry, so the lease outlives its first window.
        for (let i = 0; i < 4; i++) {
          f.advance(40000);
          const seen = heartbeats(f);
          await until(() => heartbeats(f) > seen, 'a renewal after time advanced');
        }
        const renewed = (await session.entry()).workflow!;
        assert.ok(Date.parse(renewed.lease!.expiresAt) > granted + 90000);
        assert.equal(scope.ended(), null);
        // R3d: the server becomes unreachable. Retries happen; nothing is cancelled.
        f.failBefore((e) => e.path.startsWith('/v2/workflows/'));
        await until(() => scope.retries() >= 3, 'three retried heartbeats');
        assert.equal(scope.ended(), null);
        assert.equal(scope.signal.aborted, false);
        f.failBefore(null);
        const seen = heartbeats(f);
        await until(() => heartbeats(f) > seen, 'a renewal after the server came back');
        assert.equal(scope.ended(), null);
        assert.equal((await session.entry()).workflow!.status, 'active');
      },
      options
    );
    const after = heartbeats(f);
    await delay(100);
    assert.equal(heartbeats(f), after, 'renewal stops with the command');
  });
});

test('real Fastify/Mongo: a renewal refused for a spent request budget is sent again, and the lease is kept', {
  timeout: 120000,
}, async (t) => {
  // Another command's full read of the account (verify on another machine: the account's budget is shared) has spent
  // the service's request budget, so the service refuses this solve's renewals before doing anything, naming the wait.
  await withLaunchCoupled(t, async (f) => {
    const { session } = await f.start('go');
    await withLaunchLease(
      session,
      f.signal,
      async (scope) => {
        await until(() => heartbeats(f) >= 1, 'a renewal');
        const before = Date.parse((await session.entry()).workflow!.lease!.expiresAt);
        // A short wait is waited out inside the request, and the renewal is sent again.
        let refused = f.refuseBefore((e) => /\/heartbeat$/.test(e.path), 1, 2);
        let seen = heartbeats(f);
        await until(() => refused() === 2 && heartbeats(f) > seen, 'a renewal after two refusals');
        assert.deepEqual([scope.ended(), scope.signal.aborted, scope.retries()], [null, false, 0]);
        // A wait longer than a request waits out is a failed renewal, retried inside the lease window like an outage.
        refused = f.refuseBefore((e) => /\/heartbeat$/.test(e.path), 120, 1);
        seen = heartbeats(f);
        await until(() => refused() === 1 && heartbeats(f) > seen, 'a renewal after a long refusal');
        assert.deepEqual([scope.ended(), scope.signal.aborted], [null, false]);
        assert.ok(scope.retries() >= 1);
        const renewed = (await session.entry()).workflow!;
        assert.equal(renewed.status, 'active');
        assert.ok(Date.parse(renewed.lease!.expiresAt) >= before);
      },
      options
    );
  });
});

test('real Fastify/Mongo: a lease with little time left is renewed before it closes', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session } = await f.start('go');
    f.advance(84000); // six seconds remain of the ninety granted
    await withLaunchLease(session, f.signal, async (scope) => {
      // With the default 15-second interval the first heartbeat would come too late.
      await until(() => heartbeats(f) >= 1, 'the first renewal');
      // The reply is counted when it arrives; the journal adopts its renewed lease a moment later.
      await until(
        async () => Date.parse((await session.entry()).workflow!.lease!.expiresAt) > Date.now() + 80000,
        'the renewed lease in the journal'
      );
      assert.equal(scope.ended(), null);
    });
  });
});

test('real Fastify/Mongo: a lease already known to be gone gives the work a closed scope from the start', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session } = await f.start('go');
    f.advance(91000);
    const sent = f.exchanges.length;
    await withLaunchLease(
      session,
      f.signal,
      async (scope) => {
        assert.deepEqual(scope.ended(), { reason: 'lease_lost' });
        assert.equal(scope.signal.aborted, true);
      },
      options
    );
    assert.equal(f.exchanges.length, sent, 'nothing is renewed');
  });
});

test('real Fastify/Mongo: server work is cancelled only on a reported loss, an expired session or a closed window', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const run = async (
      work: (scope: LeaseScope, started: Awaited<ReturnType<LaunchFixture['start']>>) => Promise<void>
    ) => {
      const started = await f.start('go');
      await withLaunchLease(started.session, f.signal, (scope) => work(scope, started), {
        ...options,
        ended: (end) => void endings.push(end),
      });
      return started;
    };
    // #164: each scope that closes for any reason but a release says so once, as it closes.
    const endings: unknown[] = [];
    const close = async (started: Awaited<ReturnType<LaunchFixture['start']>>) => {
      // Free the participant for the next case: take the workflow back and close its open attempt.
      const account = await f.login();
      const current = (await f.service.call('latestWorkflow', {}, undefined, account.receipt, f.signal)).workflow!;
      const task = current.tasks[0]!;
      await f.service.call(
        'closeAttempt',
        { workflowId: current.id },
        {
          ...launchMutation(randomUUID()),
          workflowRevision: current.revision,
          lease: current.lease ? { workerId: current.lease.workerId, generation: current.lease.generation } : null,
          taskId: task.id,
          executionId: null,
          dispatchId: null,
          confirmation: 'close_attempt_late_receipts_evidence_only',
          reason: 'Coupled test cleanup.',
        },
        account.receipt,
        f.signal
      );
      started.session.receipt = account.receipt;
    };
    // The window closes with no reply: unreachable.
    let started = await run(async (scope) => {
      f.failBefore((e) => e.path.startsWith('/v2/workflows/'));
      await until(() => scope.retries() >= 1, 'a retried heartbeat');
      f.advance(91000);
      await until(() => scope.ended() !== null, 'the window to close');
      assert.deepEqual(scope.ended(), { reason: 'unreachable' });
      assert.equal(scope.signal.aborted, true);
      f.failBefore(null);
    });
    await close(started);
    // A heartbeat that hangs does not hold the scope open: the window closes on its own clock.
    started = await run(async (scope, { session }) => {
      await until(() => heartbeats(f) >= 1, 'a renewal');
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const blocked = session.exclusive(() => held); // every later heartbeat waits behind this
      await delay(100); // a heartbeat already in flight settles before the clock moves
      f.advance(91000);
      await until(() => scope.ended() !== null, 'the window to close while the heartbeat waits');
      assert.deepEqual(scope.ended(), { reason: 'unreachable' });
      assert.equal(scope.signal.aborted, true);
      // The heartbeat that was waiting is not sent once the scope has ended.
      const sent = f.exchanges.length;
      release();
      await blocked;
      await delay(100);
      assert.equal(f.exchanges.length, sent);
    });
    await close(started);
    // Another worker takes the workflow over: the server reports the loss.
    started = await run(async (scope, { session, workflow }) => {
      await until(() => heartbeats(f) >= 1, 'a renewal');
      const current = await session.refresh(f.signal);
      await f.service.call(
        'resume',
        { workflowId: workflow.id },
        {
          ...launchMutation(randomUUID()),
          client: launchClientIdentity,
          workflowRevision: current.revision,
          workerId: randomUUID(),
          takeover: true,
        },
        f.account.receipt,
        f.signal
      );
      await until(() => scope.ended() !== null, 'the reported loss');
      assert.deepEqual(scope.ended(), { reason: 'lease_lost' });
      assert.ok(scope.signal.reason instanceof LaunchServiceError && scope.signal.reason.code === 'LEASE_LOST');
    });
    await close(started);
    // This worker's own pause releases the lease: renewal ends quietly and cancels nothing.
    started = await run(async (scope, { session }) => {
      await session.control('pause:1', 'pause', { reason: 'participant_interrupted' }, f.signal);
      await until(() => scope.ended() !== null, 'the release');
      assert.deepEqual(scope.ended(), { reason: 'released' });
      assert.equal(scope.signal.aborted, false);
    });
    await close(started);
    // The session expires: authentication, not a lost lease. Dispatched work stays deliverable after login.
    await run(async (scope) => {
      // Shorten the session in the disposable database; the lease itself is still running.
      await f.collection('sessions').updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
      f.advance(10);
      await until(() => scope.ended() !== null, 'the expired session');
      assert.deepEqual(scope.ended(), { reason: 'authentication', code: 'AUTH_EXPIRED' });
      assert.ok(scope.signal.reason instanceof LaunchServiceError && scope.signal.reason.code === 'AUTH_EXPIRED');
    });
    assert.deepEqual(endings, [
      { reason: 'unreachable' },
      { reason: 'unreachable' },
      { reason: 'lease_lost' },
      { reason: 'authentication', code: 'AUTH_EXPIRED' },
    ]);
  });
});
