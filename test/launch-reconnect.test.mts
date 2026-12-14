// #164: a command whose lease lapsed asks the service again, with back-off, until it answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransportError } from '../src/http.ts';
import { awaitService } from '../src/launch/reconnect.ts';
import { LaunchServiceError } from '../src/launch/service.ts';

const fast = { firstDelayMs: 1, maxDelayMs: 4 };

test('#164: the service is asked again until it answers; an outage or a busy database is only waited out', async () => {
  const failures: unknown[] = [
    new TransportError('refused'),
    new TransportError('disconnected'),
    new LaunchServiceError('MONGO_UNAVAILABLE'),
    new LaunchServiceError('RATE_LIMITED'),
  ];
  let asked = 0;
  const back = await awaitService(
    async () => {
      asked++;
      const failure = failures.shift();
      if (failure) throw failure;
    },
    new AbortController().signal,
    fast
  );
  assert.deepEqual(back, { kind: 'restored' });
  assert.equal(asked, 5);
});

test('#164: an ended sign-in or a lasting refusal ends the wait at once', async () => {
  const signal = new AbortController().signal;
  assert.deepEqual(
    await awaitService(
      async () => {
        throw new LaunchServiceError('AUTH_EXPIRED');
      },
      signal,
      fast
    ),
    { kind: 'authentication', code: 'AUTH_EXPIRED' }
  );
  let asked = 0;
  const refusal = new LaunchServiceError('PROTOCOL_UNSUPPORTED');
  assert.deepEqual(
    await awaitService(
      async () => {
        asked++;
        throw refusal;
      },
      signal,
      fast
    ),
    { kind: 'refused', error: refusal }
  );
  assert.equal(asked, 1);
  // A defect of this client is not taken for an outage.
  await assert.rejects(
    awaitService(
      async () => {
        throw new TypeError('defect');
      },
      signal,
      fast
    ),
    TypeError
  );
});

test('#164: the wait ends at its limit, and the participant’s interrupt ends it at once', async () => {
  // Each reading of the clock moves it on by 10 ms: the limit is reached after a bounded number of asks.
  let clock = 0;
  let asked = 0;
  const back = await awaitService(
    async () => {
      asked++;
      throw new TransportError('refused');
    },
    new AbortController().signal,
    { limitMs: 50, firstDelayMs: 1, maxDelayMs: 4, now: () => (clock += 10) }
  );
  assert.deepEqual(back, { kind: 'stopped' });
  assert.ok(asked > 1 && asked < 10, String(asked));
  const interrupt = new AbortController();
  const waiting = awaitService(
    async () => {
      throw new TransportError('refused');
    },
    interrupt.signal,
    { firstDelayMs: 60_000 }
  );
  interrupt.abort();
  await assert.rejects(waiting, (error: Error) => error.name === 'AbortError');
});

test('#164: an ask is bounded by what is left of the limit, and an answer after the limit does not count', async () => {
  // A probe that hangs is cut off at the limit.
  let started = Date.now();
  const hung = await awaitService(
    (signal) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new TransportError('timeout')), { once: true })
      ),
    new AbortController().signal,
    { limitMs: 200 }
  );
  assert.deepEqual(hung, { kind: 'stopped' });
  assert.ok(Date.now() - started < 5_000);
  // A probe that answers only after the limit has passed.
  let clock = 0;
  started = 0;
  const late = await awaitService(
    async () => {
      clock += 100;
    },
    new AbortController().signal,
    { limitMs: 50, now: () => clock }
  );
  assert.deepEqual(late, { kind: 'stopped' });
});
