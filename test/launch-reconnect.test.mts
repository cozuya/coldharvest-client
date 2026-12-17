// #164: a command whose lease lapsed asks the service again, with back-off, until it answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransportError } from '../src/http.ts';
import { awaitService, outage } from '../src/launch/reconnect.ts';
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
  // Maintenance under way is said with its window, not waited out as an outage.
  const maintenance = new LaunchServiceError('IN_MAINTENANCE');
  assert.deepEqual(
    await awaitService(
      async () => {
        throw maintenance;
      },
      signal,
      fast
    ),
    { kind: 'refused', error: maintenance }
  );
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
  // #179: nor is a request the service will not take as sent, or a setup the account lacks, waited out.
  for (const code of ['SETUP_REQUIRED', 'INVALID_REQUEST', 'BAD_REQUEST', 'CAPABILITY_UNAVAILABLE'] as const) {
    asked = 0;
    const lasting = new LaunchServiceError(code);
    assert.deepEqual(
      await awaitService(
        async () => {
          asked++;
          throw lasting;
        },
        signal,
        fast
      ),
      { kind: 'refused', error: lasting }
    );
    assert.equal(asked, 1, code);
  }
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

test('#164: an outage is no answer, or the service saying it is away for now; a refused certificate is not', () => {
  for (const failure of ['refused', 'timeout', 'disconnected', 'network', 'broken_body'] as const)
    assert.equal(outage(new TransportError(failure, 'ECONNRESET')), true, failure);
  // Behind the website, an API that is restarting, deployed or in maintenance is a 503 MONGO_UNAVAILABLE.
  for (const code of ['MONGO_UNAVAILABLE', 'STORAGE_UNAVAILABLE'] as const)
    assert.equal(outage(new LaunchServiceError(code, null, undefined, null, undefined, 5)), true, code);
  // Sending again changes none of these: they are reported as they are.
  for (const code of ['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER'])
    assert.equal(outage(new TransportError('network', code)), false, code);
  for (const code of ['INTERNAL_ERROR', 'INVALID_RESPONSE', 'RATE_LIMITED', 'NOT_FOUND', 'FORBIDDEN'] as const)
    assert.equal(outage(new LaunchServiceError(code)), false, code);
  assert.equal(outage(new TypeError('defect')), false);
});

test('#164: a refused certificate ends the wait at once; the service’s own retry time is waited out', async () => {
  const certificate = new TransportError('network', 'CERT_HAS_EXPIRED');
  let asked = 0;
  assert.deepEqual(
    await awaitService(
      async () => {
        asked++;
        throw certificate;
      },
      new AbortController().signal,
      fast
    ),
    { kind: 'refused', error: certificate }
  );
  assert.equal(asked, 1);
  // A dropped TLS connection is no answer, and is asked again.
  const dropped = [new TransportError('network', 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC')];
  assert.deepEqual(
    await awaitService(
      async () => {
        const failure = dropped.shift();
        if (failure) throw failure;
      },
      new AbortController().signal,
      fast
    ),
    { kind: 'restored' }
  );
  // A 503 naming a retry time: the next ask waits that long, however short the back-off.
  const asks: number[] = [];
  const back = await awaitService(
    async () => {
      asks.push(Date.now());
      if (asks.length === 1) throw new LaunchServiceError('MONGO_UNAVAILABLE', null, undefined, null, undefined, 0.3);
    },
    new AbortController().signal,
    fast
  );
  assert.deepEqual(back, { kind: 'restored' });
  assert.ok(asks[1]! - asks[0]! >= 290, String(asks[1]! - asks[0]!));
});

test('#164: after a 503 the first ask waits for the service’s retry time, or a back-off that grows per reconnection', async () => {
  const signal = new AbortController().signal;
  const firstAsk = async (after: { error: unknown; round: number; stalled?: boolean }, options = fast) => {
    const started = Date.now();
    let at = 0;
    await awaitService(
      async () => {
        at = Date.now();
      },
      signal,
      { ...options, after }
    );
    return at - started;
  };
  // The service's own retry time.
  const said = new LaunchServiceError('MONGO_UNAVAILABLE', null, undefined, null, undefined, 0.3);
  assert.ok((await firstAsk({ error: said, round: 1 })) >= 290);
  // No retry time: a floor that doubles with each reconnection of this command, up to the longest wait.
  const unsaid = new LaunchServiceError('STORAGE_UNAVAILABLE');
  const slow = { firstDelayMs: 50, maxDelayMs: 150 };
  assert.ok((await firstAsk({ error: unsaid, round: 1 }, slow)) >= 45);
  assert.ok((await firstAsk({ error: unsaid, round: 2 }, slow)) >= 95);
  const capped = await firstAsk({ error: unsaid, round: 6 }, slow);
  assert.ok(capped >= 145 && capped < 1000, String(capped));
  // No answer at all: the service is asked at once, as before.
  assert.ok((await firstAsk({ error: new TransportError('refused'), round: 3 }, slow)) < 40);
  // Unless the drive that took the attempt back wrote nothing (reads answer, writes keep failing): it backs off too.
  assert.ok((await firstAsk({ error: new TransportError('disconnected'), round: 2, stalled: true }, slow)) >= 95);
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
