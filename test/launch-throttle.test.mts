// #150 (go-v2.25): a refused request budget is waited out within bounds, with one plain message, never a tight loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { researchContractRevision, researchErrorStatus } from '@coldharvest/contracts/go-v2';
import { automaticRetryWords, TransportError, type HttpClient, type HttpReply } from '../src/http.ts';
import { LaunchService, LaunchServiceError, throttleLimits } from '../src/launch/service.ts';
import { throttleLine, waitWords } from '../src/launch/commands.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { FileServiceHolds, MAX_HOLD_MS } from '../src/launch/service-holds.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workflowFixture } from './helpers/launch-fixtures.mts';

const json = (status: number, value: unknown): HttpReply => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});
const refusal = (code: 'RATE_LIMITED' | 'FORBIDDEN', retryAfterSeconds: number | null) =>
  json(researchErrorStatus[code], {
    protocol: 'go-v2',
    requestId: randomUUID(),
    error: { code, message: 'Too many research requests. Retry later.', retryAfterSeconds, currentRevision: null },
  });
const receipt = 'r'.repeat(43);
const signal = new AbortController().signal;
function throttled(replies: (HttpReply | TransportError)[]) {
  const sent: { url: string; method: string; body: Uint8Array | null }[] = [];
  const waits: number[] = [];
  const told: number[] = [];
  const client: HttpClient = {
    async request(url, message) {
      sent.push({ url: url.href, method: message.method, body: message.body });
      const reply = replies.length > 1 ? replies.shift()! : replies[0]!;
      if (reply instanceof TransportError) throw reply;
      return reply;
    },
  };
  const service = new LaunchService(LOCAL_DEVELOPMENT, client, {
    throttled: (seconds) => void told.push(seconds),
    sleep: async (milliseconds) => void waits.push(milliseconds),
  });
  return { service, sent, waits, told };
}

test('a RATE_LIMITED reply is waited out as asked and the same request is sent again; the message comes once', async () => {
  const workflow = workflowFixture();
  const ok = json(200, { protocol: 'go-v2', workflow });
  const { service, sent, waits, told } = throttled([refusal('RATE_LIMITED', 7), refusal('RATE_LIMITED', 3), ok, ok]);
  const read = await service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal);
  assert.equal(read.workflow.id, workflow.id);
  assert.deepEqual(waits, [7000, 3000]);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map((request) => request.url)).size, 1);
  // Later throttling of the same command waits again, but says nothing more.
  await service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal);
  assert.deepEqual(told, [7]);
});

test('the wait and the number of tries are bounded; past them the refusal reaches the caller with its hint', async () => {
  const workflow = workflowFixture();
  const always = throttled([refusal('RATE_LIMITED', 20)]);
  await assert.rejects(
    always.service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal),
    (error: unknown) =>
      error instanceof LaunchServiceError && error.code === 'RATE_LIMITED' && error.retryAfterSeconds === 20
  );
  assert.equal(always.sent.length, throttleLimits.retries + 1);
  assert.deepEqual(always.waits, Array(throttleLimits.retries).fill(20_000));
  // A wait longer than the bound (a guest-install budget's hour) is not slept through: the caller is told at once.
  const long = throttled([refusal('RATE_LIMITED', throttleLimits.waitSeconds + 1)]);
  await assert.rejects(
    long.service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal),
    (error: unknown) =>
      error instanceof LaunchServiceError && error.retryAfterSeconds === throttleLimits.waitSeconds + 1
  );
  assert.deepEqual([long.sent.length, long.waits, long.told], [1, [], []]);
});

test('a FORBIDDEN with a retry hint (a refusal before the revision is known) is waited out; a plain one is not', async () => {
  const workflow = workflowFixture();
  const ok = json(200, { protocol: 'go-v2', workflow });
  const hinted = throttled([refusal('FORBIDDEN', 2), ok]);
  await hinted.service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal);
  assert.deepEqual([hinted.sent.length, hinted.waits], [2, [2000]]);
  // Past the bound it reaches the caller as RATE_LIMITED: a budget, not a refusal, so no journaled work settles on it.
  const exhausted = throttled([refusal('FORBIDDEN', 2)]);
  await assert.rejects(
    exhausted.service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal),
    (error: unknown) =>
      error instanceof LaunchServiceError && error.code === 'RATE_LIMITED' && error.retryAfterSeconds === 2
  );
  const plain = throttled([refusal('FORBIDDEN', null), ok]);
  await assert.rejects(
    plain.service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal),
    (error: unknown) => error instanceof LaunchServiceError && error.code === 'FORBIDDEN'
  );
  assert.deepEqual([plain.sent.length, plain.waits], [1, []]);
});

test('uploads are retried with the same bytes, and an interrupt during the wait stops the command', async () => {
  const artifactId = randomUUID(),
    body = Buffer.from('synthetic chunk'),
    sha256 = createHash('sha256').update(body).digest('hex');
  const accepted = json(200, {
    protocol: 'go-v2',
    artifact: {
      id: artifactId,
      sha256,
      byteLength: body.byteLength,
      availability: 'centrally_available',
      receivedBytes: body.byteLength,
      mediaType: 'application/octet-stream',
    },
  });
  const upload = throttled([refusal('RATE_LIMITED', 1), accepted]);
  const request = {
    params: { artifactId, offset: '0' },
    headers: { sha256 },
    body,
    authority: {
      kind: 'dispatch' as const,
      executionId: randomUUID(),
      dispatchId: randomUUID(),
      clientExecutionId: randomUUID(),
    },
  };
  await upload.service.putChunk(request as never, receipt, signal);
  assert.equal(upload.sent.length, 2);
  assert.deepEqual(upload.sent[0]!.body, upload.sent[1]!.body);
  // #156 (H7): a chunk whose connection failed before any reply is sent again, with the same bytes, a bounded number
  // of times; the service answers a repeated identical chunk with the artifact as stored.
  const dropped = throttled([
    new TransportError('disconnected', 'ECONNRESET'),
    new TransportError('refused', 'ECONNREFUSED'),
    accepted,
  ]);
  await dropped.service.putChunk(request as never, receipt, signal);
  assert.equal(dropped.sent.length, 3);
  // go-v2.73: sent compressed, so each resend is the same compressed body, of the same chunk.
  for (const sent of dropped.sent) assert.deepEqual(sent.body, dropped.sent[0]!.body);
  assert(gunzipSync(dropped.sent[0]!.body!).equals(body));
  assert.deepEqual(dropped.waits, [250, 1000]);
  // A reply whose body broke off is not resent (verification chunks are never resent here: verify retries within
  // its own two-minute window).
  const truncated = throttled([new TransportError('disconnected', null, true), accepted]);
  await assert.rejects(truncated.service.putChunk(request as never, receipt, signal), /disconnected/);
  assert.equal(truncated.sent.length, 1);
  // The throttle limits are counted once for the chunk, across resends.
  const mixed = throttled([
    refusal('RATE_LIMITED', 1),
    new TransportError('disconnected', 'ECONNRESET'),
    refusal('RATE_LIMITED', 1),
    new TransportError('disconnected', 'ECONNRESET'),
    refusal('RATE_LIMITED', 1),
    new TransportError('disconnected', 'ECONNRESET'),
    refusal('RATE_LIMITED', 1),
    accepted,
  ]);
  await assert.rejects(mixed.service.putChunk(request as never, receipt, signal), LaunchServiceError);
  // Three throttle waits and three resend waits; the fourth refusal is the answer.
  assert.deepEqual(mixed.waits, [1000, 250, 1000, 1000, 1000, 4000]);
  assert.equal(mixed.sent.length, 7);
  const lost = throttled([new TransportError('disconnected', 'ECONNRESET')]);
  // #156 (H8): the failure that ends a resent chunk counts its resends, so the command does not say no retry was made.
  await assert.rejects(lost.service.putChunk(request as never, receipt, signal), (error: unknown) => {
    assert.ok(error instanceof TransportError);
    assert.deepEqual([error.failure, error.code, error.resends], ['disconnected', 'ECONNRESET', 3]);
    assert.equal(automaticRetryWords(error), 'An upload was sent again 3 times; no further automatic retry was made.');
    return true;
  });
  assert.equal(lost.sent.length, 4);
  const resentOnce = throttled([new TransportError('refused', 'ECONNREFUSED'), new TransportError('timeout')]);
  await assert.rejects(resentOnce.service.putChunk(request as never, receipt, signal), (error: unknown) => {
    assert.ok(error instanceof TransportError);
    assert.deepEqual([error.failure, error.resends], ['timeout', 1]);
    assert.equal(automaticRetryWords(error), 'An upload was sent again once; no further automatic retry was made.');
    return true;
  });
  // A throttle wait is a resend too, and a resend that got reply headers before its body broke off is still counted.
  const throttledThenSlow = throttled([refusal('RATE_LIMITED', 1), new TransportError('timeout')]);
  await assert.rejects(throttledThenSlow.service.putChunk(request as never, receipt, signal), (error: unknown) => {
    assert.ok(error instanceof TransportError);
    assert.deepEqual([error.failure, error.resends], ['timeout', 1]);
    return true;
  });
  const partial = throttled([
    new TransportError('disconnected', 'ECONNRESET'),
    new TransportError('disconnected', null, true),
  ]);
  await assert.rejects(partial.service.putChunk(request as never, receipt, signal), (error: unknown) => {
    assert.ok(error instanceof TransportError);
    assert.deepEqual([error.failure, error.afterReply, error.resends], ['disconnected', true, 1]);
    assert.equal(automaticRetryWords(error), 'An upload was sent again once; no further automatic retry was made.');
    return true;
  });
  // A timeout may have been processed slowly and is the caller's to settle; a JSON call is never resent this way.
  const slow = throttled([new TransportError('timeout')]);
  await assert.rejects(slow.service.putChunk(request as never, receipt, signal), (error: unknown) => {
    assert.ok(error instanceof TransportError && error.failure === 'timeout' && error.resends === 0);
    assert.equal(automaticRetryWords(error), 'No automatic retry was made.');
    return true;
  });
  assert.equal(slow.sent.length, 1);
  const call = throttled([new TransportError('disconnected', 'ECONNRESET')]);
  await assert.rejects(call.service.call('getWorkflow', { workflowId: randomUUID() }, undefined, receipt, signal));
  assert.equal(call.sent.length, 1);
  // The real wait honors the command's interrupt.
  const controller = new AbortController();
  const client: HttpClient = { request: async () => refusal('RATE_LIMITED', 30) };
  const service = new LaunchService(LOCAL_DEVELOPMENT, client);
  const pending = service.call('getWorkflow', { workflowId: randomUUID() }, undefined, receipt, controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, { name: 'AbortError' });
});

test('the throttle message and the wait are plain words', () => {
  assert.equal(waitWords(1), '1 second');
  assert.equal(waitWords(45), '45 seconds');
  assert.equal(waitWords(3600), 'about 60 minutes');
  assert.equal(
    throttleLine(12),
    'The ColdHarvest service asked this client to slow down; waiting 12 seconds before trying again.'
  );
});

test('C6: a sign-in refusal that outlasts the command is held, so a rerun inside its window sends nothing', async (t) => {
  const workflow = workflowFixture();
  const ok = json(200, { protocol: 'go-v2', workflow });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-holds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holdsDir = path.join(dir, 'state', 'service-holds');
  let clock = 1_000_000;
  const sent: string[] = [];
  const replies: HttpReply[] = [];
  const client: HttpClient = {
    async request(url) {
      sent.push(url.pathname);
      return replies.shift()!;
    },
  };
  // Each command constructs its own service over the same state.
  const command = () =>
    new LaunchService(LOCAL_DEVELOPMENT, client, {
      holds: new FileServiceHolds(holdsDir),
      now: () => clock,
      sleep: async () => undefined,
    });
  const body = {
    protocol: 'go-v2' as const,
    client: { name: 'coldharvest' as const, version: '0.1.0', contractRevision: researchContractRevision },
  };
  // A guest receipt may ride along: the sign-in budget is still the address's, not the guest's.
  const authorize = (service: LaunchService) => service.call('accountAuthorization', {}, body, receipt, signal);
  replies.push(refusal('RATE_LIMITED', 3552));
  await assert.rejects(authorize(command()), (error: unknown) => error instanceof LaunchServiceError);
  assert.equal(sent.length, 1);
  const [held] = fs.readdirSync(holdsDir);
  assert.equal(fs.statSync(path.join(holdsDir, held!)).mode & 0o777, 0o600);
  // A minute later: refused here, with the service's words and the time that remains, and no request.
  clock += 60_000;
  await assert.rejects(
    authorize(command()),
    (error: unknown) =>
      error instanceof LaunchServiceError &&
      error.code === 'RATE_LIMITED' &&
      error.operation === 'accountAuthorization' &&
      error.requestId === null &&
      error.retryAfterSeconds === 3492 &&
      error.serverMessage === 'Too many research requests. Retry later.'
  );
  assert.equal(sent.length, 1);
  // Research with the same receipt is another budget: it is sent.
  replies.push(ok);
  await command().call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal);
  assert.equal(sent.length, 2);
  // A research refusal past this command's own wait is not kept: the next command asks the service again.
  replies.push(refusal('RATE_LIMITED', 3552), ok);
  await assert.rejects(command().call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal));
  await command().call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal);
  assert.equal(sent.length, 4);
  assert.deepEqual(fs.readdirSync(holdsDir), [held]);
  // Once the window has passed the sign-in is sent again.
  clock += 3492_000;
  replies.push(ok);
  await assert.rejects(
    authorize(command()),
    (error: unknown) => error instanceof LaunchServiceError && error.requestId === null && error.code !== 'RATE_LIMITED'
  );
  assert.equal(sent.length, 5);
});

test('C6: damaged, expired, implausible or non-private holds hold nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-holds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holds = new FileServiceHolds(path.join(dir, 'holds'));
  assert.equal(await holds.read('k', 0), null);
  await holds.write('k', { until: Date.now() + 60_000, message: null });
  const [file] = fs.readdirSync(path.join(dir, 'holds'));
  const full = path.join(dir, 'holds', file!);
  const until = JSON.parse(fs.readFileSync(full, 'utf8')).until;
  assert.deepEqual(await holds.read('k', Date.now()), { until, message: null });
  assert.equal(await holds.read('other', Date.now()), null);
  assert.equal(await holds.read('k', Date.now() + 61_000), null);
  fs.writeFileSync(full, '{not json');
  assert.equal(await holds.read('k', Date.now()), null);
  // Further away than any budget window the client trusts its clock with.
  fs.writeFileSync(full, JSON.stringify({ until: Date.now() + MAX_HOLD_MS + 60_000, message: null }));
  assert.equal(await holds.read('k', Date.now()), null);
  // Readable by others, or oversized: not trusted.
  fs.writeFileSync(full, JSON.stringify({ until: Date.now() + 60_000, message: null }));
  fs.chmodSync(full, 0o644);
  assert.equal(await holds.read('k', Date.now()), null);
  fs.chmodSync(full, 0o600);
  fs.writeFileSync(full, JSON.stringify({ until: Date.now() + 60_000, message: 'x'.repeat(5000) }));
  assert.equal(await holds.read('k', Date.now()), null);
});

test('go-v2.53: the optional stage-estimate read is sent once and says nothing when throttled', async () => {
  const workflow = workflowFixture();
  const { service, sent, waits, told } = throttled([
    refusal('RATE_LIMITED', 1),
    refusal('RATE_LIMITED', 3),
    json(200, { protocol: 'go-v2', workflow }),
  ]);
  await assert.rejects(
    service.call('readStageEstimates', {}, undefined, receipt, signal),
    (error: unknown) => error instanceof LaunchServiceError && error.code === 'RATE_LIMITED'
  );
  assert.equal(sent.length, 1);
  assert.deepEqual(waits, []);
  assert.deepEqual(told, []);
  // The command's one throttle message is still there for a request it needs.
  await service.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal);
  assert.deepEqual(told, [3]);
  assert.deepEqual(waits, [3000]);
});

test('a busy start replays exactly one invocation, even after a gateway lost its receipt', async () => {
  const workflow = workflowFixture();
  const body = {
    protocol: 'go-v2',
    idempotencyKey: randomUUID(),
    invocationId: workflow.invocationId,
    workerId: randomUUID(),
    client: { name: 'coldharvest', version: '0.1.32', contractRevision: researchContractRevision },
    settings: { baseRevision: 1, change: null },
    routes: [{ provider: 'openai', mode: 'subscription' }],
    scouting: null,
  } as const;
  const mongo = json(503, {
    protocol: 'go-v2',
    requestId: randomUUID(),
    error: {
      code: 'MONGO_UNAVAILABLE',
      message: 'Unavailable.',
      retryAfterSeconds: null,
      currentRevision: null,
    },
  });
  const gateway = { ...json(503, {}), mediaType: 'text/html' };
  const busy = { ...gateway, status: 429, retryAfterHeader: '5' };
  const ok = json(200, { protocol: 'go-v2', idempotencyKey: body.idempotencyKey, replayed: true, workflow });
  const setup = throttled([mongo, busy, gateway, ok]);
  const start = (service: LaunchService) =>
    service.call('startGo', {}, { ...body, routes: [...body.routes] }, receipt, signal);
  assert.deepEqual((await start(setup.service)).workflow, workflow);
  assert.deepEqual(setup.waits, [2000, 5000, 8000]);
  assert.equal(setup.sent.length, 4);
  for (const sent of setup.sent) assert.deepEqual(sent, setup.sent[0]);
  const unresolved = throttled([mongo, refusal('FORBIDDEN', null)]);
  await assert.rejects(start(unresolved.service), { code: 'MONGO_UNAVAILABLE' });
  assert.equal(unresolved.sent.length, 2);
  const exhausted = throttled([gateway]);
  await assert.rejects(start(exhausted.service), { edgeStatus: 503 });
  assert.equal(exhausted.sent.length, 4);
});
