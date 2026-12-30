import { researchErrorStatus } from '@coldharvest/contracts/go-v2';
// The go-v2 service codec: only registry-valid requests leave, and a reply must answer the request (#50 B06).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { researchContractRevision, researchOperations, transportLimits } from '@coldharvest/contracts/go-v2';
import type { HttpClient, HttpReply } from '../src/http.ts';
import {
  decodeLaunchMessage,
  edgeWords,
  encodeLaunchMessage,
  launchMutation,
  LaunchService,
  LaunchServiceError,
  requireLaunchProfile,
  serviceWords,
} from '../src/launch/service.ts';
import { workflowFixture } from './helpers/launch-fixtures.mts';

const json = (status: number, value: unknown): HttpReply => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});
const code = (expected: string) => (error: unknown) => error instanceof LaunchServiceError && error.code === expected;
const receipt = 'r'.repeat(43);
const profile = LOCAL_DEVELOPMENT;
import { LOCAL_DEVELOPMENT, releaseProfile, releaseStateFolder } from '../src/profile.ts';
function service(
  reply: (request: { url: URL; method: string; headers: Record<string, string>; body: Uint8Array | null }) => HttpReply
) {
  const sent: { url: URL; method: string; headers: Record<string, string>; body: Uint8Array | null }[] = [];
  const client: HttpClient = {
    async request(url, message) {
      const request = { url, method: message.method, headers: { ...message.headers }, body: message.body };
      sent.push(request);
      return reply(request);
    },
  };
  return { service: new LaunchService(profile, client), sent };
}
const signal = new AbortController().signal;

test('only the build profile’s own endpoint is served, with no origin option', () => {
  requireLaunchProfile(profile);
  assert.throws(
    () => requireLaunchProfile({ ...profile, backendOrigin: 'http://127.0.0.1:3031' } as never),
    code('AUTH_REQUIRED')
  );
  assert.throws(
    () => new LaunchService({ label: 'PRODUCTION', backendOrigin: profile.backendOrigin } as never),
    code('AUTH_REQUIRED')
  );
  // A release profile is a bare https origin; a hand-made one with plain http or a path is refused.
  for (const backendOrigin of ['http://coldharvest.example', 'https://coldharvest.example/v2'])
    assert.throws(
      () => new LaunchService({ kind: 'release', label: null, backendOrigin } as never),
      code('AUTH_REQUIRED')
    );
  for (const operation of Object.values(researchOperations)) assert.match(operation.path, /^\/v2\//);
});

test('c#160: a release build serves its compiled origin and no other valid one', () => {
  const built = releaseProfile('https://coldharvest.example');
  requireLaunchProfile(releaseProfile('https://coldharvest.example'), built);
  for (const other of [LOCAL_DEVELOPMENT, releaseProfile('https://rehearsal.coldharvest.example')])
    assert.throws(() => requireLaunchProfile(other, built), code('AUTH_REQUIRED'));
  // The development build (tests and rehearsals) may stand in for a release.
  requireLaunchProfile(built, LOCAL_DEVELOPMENT);
});

test('a release build sends /v2 to its https origin, with no browser Origin, and never the development login', async () => {
  const release = releaseProfile('https://coldharvest.example');
  const sent: { url: URL; headers: Record<string, string> }[] = [];
  const s = new LaunchService(release, {
    async request(url, message) {
      sent.push({ url, headers: { ...message.headers } });
      return json(200, {});
    },
  });
  await s.call('registries', {}, undefined, receipt, signal).catch(() => {});
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url.origin, 'https://coldharvest.example');
  assert.match(sent[0]!.url.pathname, /^\/v2\//);
  assert.ok(!Object.keys(sent[0]!.headers).some((name) => name.toLowerCase() === 'origin'));
  await assert.rejects(
    s.call('devLogin', {}, { idempotencyKey: randomUUID() } as never, null, signal),
    code('DEV_MODE_UNAVAILABLE')
  );
  assert.equal(sent.length, 1, 'the development login never leaves a release build');
});

test('a request the registry does not allow never leaves the client', async () => {
  const { service: s, sent } = service(() => json(500, {}));
  const workflowId = randomUUID();
  await assert.rejects(s.call('getWorkflow', { workflowId: 'x' }, undefined, receipt, signal), code('INVALID_REQUEST'));
  await assert.rejects(s.call('getWorkflow', { workflowId }, undefined, 'short', signal), code('AUTH_REQUIRED'));
  await assert.rejects(
    s.call('getWorkflow', { workflowId }, undefined, receipt, signal, { extra: '1' }),
    code('INVALID_REQUEST')
  );
  await assert.rejects(
    s.call('pause', { workflowId }, { ...launchMutation(randomUUID()), reason: 'x' } as never, receipt, signal),
    code('INVALID_REQUEST')
  );
  assert.throws(
    () => encodeLaunchMessage('startTarget', {}, { text: 'x'.repeat(transportLimits.jsonBytes) }),
    code('INVALID_REQUEST')
  );
  assert.equal(sent.length, 0);
  const message = encodeLaunchMessage('getTargetHistory', { targetRef: 'target-1' }, undefined, { cursor: 'abc' });
  assert.equal(message.pathname, '/v2/catalog/targets/target-1/history?cursor=abc');
  assert.equal(message.body, null);
});

test('#110: a telemetry acknowledgment must name the execution it was sent for', () => {
  const executionId = randomUUID();
  const body = {
    ...launchMutation(randomUUID()),
    dispatchId: randomUUID(),
    clientExecutionId: randomUUID(),
    part: {
      kind: 'execution' as const,
      execution: {
        harness: { name: 'codex' as const, version: null },
        rawStreams: [],
        responses: { observed: 0, omitted: 0, completeness: 'unavailable' as const, reasons: [] },
        toolCalls: { observed: 0, omitted: 0, completeness: 'unavailable' as const, reasons: [] },
        retrieval: {
          searches: 0,
          fetches: 0,
          failedSearches: 0,
          failedFetches: 0,
          completeness: 'unavailable' as const,
        },
        elapsedMs: null,
      },
    },
  };
  const message = encodeLaunchMessage('recordTelemetry', { executionId }, body);
  const ack = (id: string) =>
    json(researchOperations.recordTelemetry.successStatus, {
      protocol: 'go-v2',
      idempotencyKey: body.idempotencyKey,
      replayed: false,
      executionId: id,
      stored: 1,
    });
  assert.equal(decodeLaunchMessage(message, ack(executionId)).stored, 1);
  assert.throws(() => decodeLaunchMessage(message, ack(randomUUID())), code('INVALID_RESPONSE'));
});

test('a reply is validated, mapped to its code, and bound to the request it answers', async () => {
  const workflow = workflowFixture();
  const message = encodeLaunchMessage('getWorkflow', { workflowId: workflow.id }, undefined);
  assert.deepEqual(decodeLaunchMessage(message, json(200, { protocol: 'go-v2', workflow })).workflow.id, workflow.id);
  // Another workflow, another protocol, another shape, or a non-JSON body is never a success.
  for (const reply of [
    json(200, { protocol: 'go-v2', workflow: workflowFixture() }),
    json(200, { protocol: 'go-v1', workflow }),
    json(200, { protocol: 'go-v2', workflow: { ...workflow, extra: 1 } }),
    { ...json(200, { protocol: 'go-v2', workflow }), mediaType: 'text/html' },
    { ...json(200, {}), body: Buffer.from('<html>') },
  ])
    assert.throws(() => decodeLaunchMessage(message, reply), code('INVALID_RESPONSE'));
  const failure = (status: number, errorCode: string, currentRevision: number | null = null) =>
    json(status, {
      protocol: 'go-v2',
      error: {
        code: errorCode,
        message: 'Private text that is never shown.',
        retryAfterSeconds: null,
        currentRevision,
      },
      requestId: '11111111-1111-4111-8111-111111111111',
    });
  const conflict = (() => {
    try {
      decodeLaunchMessage(message, failure(409, 'REVISION_CONFLICT', 7));
    } catch (error) {
      return error as LaunchServiceError;
    }
    return assert.fail('expected a refusal');
  })();
  assert.deepEqual(
    [conflict.code, conflict.currentRevision, conflict.operation, conflict.requestId, conflict.message],
    [
      'REVISION_CONFLICT',
      7,
      'getWorkflow',
      '11111111-1111-4111-8111-111111111111',
      'ColdHarvest service: REVISION_CONFLICT.',
    ]
  );
  assert.throws(() => decodeLaunchMessage(message, failure(401, 'AUTH_EXPIRED')), code('AUTH_EXPIRED'));
  // A code under the wrong status is not trusted.
  assert.throws(() => decodeLaunchMessage(message, failure(500, 'AUTH_EXPIRED')), code('INVALID_RESPONSE'));
  // A mutation's reply echoes its key and its invocation.
  const key = randomUUID(),
    lease = { workerId: workflow.lease!.workerId, generation: 1 };
  const pause = encodeLaunchMessage(
    'pause',
    { workflowId: workflow.id },
    { ...launchMutation(key), workflowRevision: 1, lease, reason: 'participant_interrupted' }
  );
  const reply = { protocol: 'go-v2', idempotencyKey: key, replayed: false, workflow };
  assert.equal(decodeLaunchMessage(pause, json(200, reply)).workflow.id, workflow.id);
  assert.throws(
    () => decodeLaunchMessage(pause, json(200, { ...reply, idempotencyKey: randomUUID() })),
    code('INVALID_RESPONSE')
  );
});

test('a snapshot acknowledgment is bound to the manifest that was sent', () => {
  const manifest = { id: randomUUID(), sha256: 'b'.repeat(64), byteLength: 20 },
    key = randomUUID();
  const message = encodeLaunchMessage(
    'finalizeSnapshot',
    {},
    {
      ...launchMutation(key),
      authority: {
        kind: 'dispatch',
        executionId: randomUUID(),
        dispatchId: randomUUID(),
        clientExecutionId: randomUUID(),
      },
      runId: randomUUID(),
      executionId: randomUUID(),
      captureId: randomUUID(),
      manifest,
    }
  );
  const reply = { protocol: 'go-v2', snapshotId: randomUUID(), manifestSha256: manifest.sha256 };
  assert.equal(decodeLaunchMessage(message, json(200, reply)).manifestSha256, manifest.sha256);
  assert.throws(
    () => decodeLaunchMessage(message, json(200, { ...reply, manifestSha256: 'c'.repeat(64) })),
    code('INVALID_RESPONSE')
  );
});

test('authentication and content headers follow the operation', async () => {
  const workflow = workflowFixture();
  const { service: s, sent } = service(() => json(200, { protocol: 'go-v2', workflow }));
  await s.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal);
  assert.deepEqual(
    [sent[0]!.url.href, sent[0]!.method, sent[0]!.headers.authorization, sent[0]!.headers['content-type']],
    [`http://127.0.0.1:3030/v2/workflows/${workflow.id}`, 'GET', `Bearer ${receipt}`, undefined]
  );
  assert.equal('x-ch-protocol' in sent[0]!.headers, false);
});

test('go-v2.79: every signed-in request names this client’s revision; the last one a reply served it under decides', async () => {
  const workflow = workflowFixture();
  let served: string | undefined;
  let status = 200;
  const bytes = Buffer.from('content');
  const artifact = {
    id: randomUUID(),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.byteLength,
    availability: 'upload_pending',
    receivedBytes: bytes.byteLength,
    mediaType: 'text/plain',
  };
  const { service: s, sent } = service(({ url }) => ({
    ...(url.pathname.includes('/artifacts/') || url.pathname.includes('/content')
      ? json(200, { protocol: 'go-v2', artifact })
      : json(status, status === 200 ? { protocol: 'go-v2', workflow } : {})),
    servedContractHeader: served ?? null,
  }));
  const read = (as = receipt) => s.call('getWorkflow', { workflowId: workflow.id }, undefined, as, signal);
  const account = { receipt, sessionRevision: 'go-v2.74' };
  // Until a reply names one (or from an older service, always), the sign-in's own revision holds.
  assert.equal(s.revisionFor(account), 'go-v2.74');
  await read();
  assert.equal(s.revisionFor(account), 'go-v2.74');
  assert.equal(s.revisionFor({ receipt, sessionRevision: undefined }), undefined);
  served = researchContractRevision;
  await read();
  assert.equal(s.revisionFor(account), researchContractRevision);
  // It is this receipt's alone: another sign-in in the same process is not served by it.
  assert.equal(s.revisionFor({ receipt: 'z'.repeat(43), sessionRevision: 'go-v2.74' }), 'go-v2.74');
  // A refusal names it too; an answer that names none (the site's own 503) or one unknown here changes nothing.
  status = 403;
  served = 'go-v2.76';
  await assert.rejects(read());
  assert.equal(s.revisionFor(account), 'go-v2.76');
  status = 503;
  for (served of [undefined, 'go-v9.9', 'garbage']) {
    await assert.rejects(read());
    assert.equal(s.revisionFor(account), 'go-v2.76', String(served));
  }
  // Uploads and content reads are signed-in requests as well.
  served = 'go-v2.77';
  const sha256 = artifact.sha256;
  await s.putVerificationChunk(
    { params: { checkId: randomUUID(), artifactId: artifact.id, offset: '0' }, headers: { sha256 }, body: bytes },
    receipt,
    signal
  );
  assert.equal(s.revisionFor(account), 'go-v2.77');
  served = 'go-v2.78';
  await s
    .getContent({ params: { artifactId: artifact.id }, query: { offset: '0', bytes: '7' } } as never, receipt, signal)
    .catch(() => undefined);
  assert.equal(s.revisionFor(account), 'go-v2.78');
  assert.ok(sent.length >= 8);
  for (const { headers } of sent) assert.equal(headers['x-coldharvest-client-contract'], researchContractRevision);
  // A sign-in is not a signed-in request: it carries neither the receipt nor the revision header.
  const login = service(() => ({ ...json(500, {}), servedContractHeader: 'go-v2.79' }));
  await assert.rejects(
    login.service.call(
      'devLogin',
      {},
      {
        ...launchMutation(randomUUID()),
        client: { name: 'coldharvest', version: '0.0.0', contractRevision: researchContractRevision },
      },
      null,
      signal
    )
  );
  assert.equal('x-coldharvest-client-contract' in login.sent[0]!.headers, false);
});

test('go-v2.83: a check’s start names this client only to a service that said it takes the field', async () => {
  let served: string | undefined;
  const sent: Record<string, unknown>[] = [];
  const client: HttpClient = {
    async request(_url, message) {
      sent.push(JSON.parse(Buffer.from(message.body ?? '{}').toString()));
      return { ...json(500, {}), servedContractHeader: served ?? null };
    },
  };
  const body = {
    ...launchMutation(randomUUID()),
    attemptId: randomUUID(),
    resultRevisionId: randomUUID(),
    routes: [{ provider: 'openai' as const, mode: 'subscription' as const }],
  };
  const start = async (options: { version?: string }, replies: string | undefined) => {
    const s = new LaunchService(profile, client, options);
    served = replies;
    // The first request's reply names the revision; the start after it is what this looks at.
    await assert.rejects(s.call('startVerificationCheck', {}, body, receipt, signal));
    sent.length = 0;
    await assert.rejects(s.call('startVerificationCheck', {}, body, receipt, signal));
    return sent[0]!;
  };
  assert.deepEqual(await start({ version: '0.1.34' }, researchContractRevision), {
    ...body,
    client: { name: 'coldharvest', version: '0.1.34', contractRevision: researchContractRevision },
  });
  for (const [version, replies] of [
    ['0.1.34', 'go-v2.82'],
    ['0.1.34', undefined],
    [undefined, researchContractRevision],
  ] as const)
    assert.deepEqual(await start(version === undefined ? {} : { version }, replies), body);
});

test('go-v2.73: every chunk travels compressed under its own digest, unless that would pass the size of a request', async () => {
  const authority = {
    kind: 'dispatch' as const,
    executionId: randomUUID(),
    dispatchId: randomUUID(),
    clientExecutionId: randomUUID(),
  };
  const text = Buffer.from(JSON.stringify({ command: 'cat /etc/passwd; ls ../../' }).repeat(200));
  for (const [body, packed] of [
    [text, true],
    [Buffer.from('cat /etc/passwd'), true],
    [randomBytes(transportLimits.chunkBytes), false],
  ] as const) {
    const id = randomUUID(),
      sha256 = createHash('sha256').update(body).digest('hex');
    const artifact = {
      id,
      sha256,
      byteLength: body.byteLength,
      availability: 'upload_pending',
      receivedBytes: body.byteLength,
      mediaType: 'text/plain',
    };
    const { service: s, sent } = service(() => json(200, { protocol: 'go-v2', artifact }));
    await s.putChunk(
      { params: { artifactId: id, offset: '0' }, headers: { sha256 }, authority, body },
      receipt,
      signal
    );
    await s.putVerificationChunk(
      { params: { checkId: randomUUID(), artifactId: id, offset: '0' }, headers: { sha256 }, body },
      receipt,
      signal
    );
    assert.equal(sent.length, 2);
    for (const { headers, body: wire } of sent) {
      assert.equal(headers['x-coldharvest-sha256'], sha256, 'the digest is of the chunk, not of what was sent');
      assert.equal(headers['x-coldharvest-encoding'], packed ? 'gzip' : undefined);
      assert.ok((packed ? gunzipSync(wire!) : Buffer.from(wire!)).equals(body));
      if (packed) assert.equal(Buffer.from(wire!).includes('/etc/passwd'), false);
    }
  }
});

test('go-v2.73: a 403 page from in front of the service is said as that, never as the service’s own refusal', async () => {
  const page = (status: number): HttpReply => ({
    status,
    body: Buffer.from('<!DOCTYPE html><title>Blocked</title>'),
    mediaType: 'text/html',
    requestIdHeader: null,
  });
  const body = Buffer.from('synthetic'),
    sha256 = createHash('sha256').update(body).digest('hex');
  const chunk = {
    params: { artifactId: randomUUID(), offset: '0' },
    headers: { sha256 },
    authority: {
      kind: 'dispatch' as const,
      executionId: randomUUID(),
      dispatchId: randomUUID(),
      clientExecutionId: randomUUID(),
    },
    body,
  };
  for (const [status, said] of [
    [403, /^The site answered HTTP 403 before ColdHarvest did .*, so this (upload|request) never reached it\.$/u],
    [
      502,
      /^The site answered HTTP 502 in place of ColdHarvest's reply .*, so it isn't known whether this (upload|request) reached it\.$/u,
    ],
  ] as const) {
    const { service: s } = service(() => page(status));
    for (const attempt of [
      () => s.putChunk(chunk, receipt, signal),
      () => s.call('getWorkflow', { workflowId: randomUUID() }, undefined, receipt, signal),
    ])
      await assert.rejects(attempt, (error: unknown) => {
        assert.ok(error instanceof LaunchServiceError);
        assert.equal(error.code, 'INVALID_RESPONSE');
        // 0.1.26: what answered is said from its status (`edgeWords`), never as the service's own words.
        assert.match(edgeWords(error) ?? '', said);
        assert.equal(serviceWords(error), null);
        return true;
      });
  }
});

test('0.1.26: a web page in place of the service’s reply keeps its status, and says the request never reached it', async () => {
  const page = (status: number, mediaType: string | null = 'text/html'): HttpReply => ({
    status,
    body: Buffer.from('<html><body>Forbidden</body></html>'),
    mediaType,
    requestIdHeader: null,
  });
  const artifactId = randomUUID(),
    body = Buffer.from('synthetic chunk'),
    sha256 = createHash('sha256').update(body).digest('hex');
  const authority = {
    kind: 'dispatch' as const,
    executionId: randomUUID(),
    dispatchId: randomUUID(),
    clientExecutionId: randomUUID(),
  };
  const chunk = { params: { artifactId, offset: '0' }, headers: { sha256 }, authority, body };
  // An edge's 403 to a chunk: the code stays INVALID_RESPONSE, sent once (a reply is not resent).
  let { service: s, sent } = service(() => page(403));
  const refused = await s.putChunk(chunk, receipt, signal).then(
    () => assert.fail('the chunk was accepted'),
    (error: unknown) => error as LaunchServiceError
  );
  assert.deepEqual(
    [refused.code, refused.edgeStatus, refused.operation, sent.length],
    ['INVALID_RESPONSE', 403, 'putChunk', 1]
  );
  assert.equal(
    edgeWords(refused),
    "The site answered HTTP 403 before ColdHarvest did (a web page, not the service's reply), so this upload never reached it."
  );
  // A proof file's chunk is an upload too.
  assert.match(
    edgeWords(
      new LaunchServiceError('INVALID_RESPONSE', null, 'putVerificationChunk', null, undefined, null, null, null, 413)
    )!,
    /HTTP 413 before ColdHarvest did .*, so this upload never reached it\.$/u
  );
  // Any other request in the same words, a reply with no media type too. A gateway's 5xx may come after the request
  // reached the service: it isn't known whether it did.
  const workflow = workflowFixture();
  for (const [status, mediaType, words] of [
    [429, null, "before ColdHarvest did (a web page, not the service's reply), so this request never reached it."],
    [
      502,
      'text/html',
      "in place of ColdHarvest's reply (a web page), so it isn't known whether this request reached it.",
    ],
  ] as const) {
    ({ service: s } = service(() => page(status, mediaType)));
    const error = await s.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal).then(
      () => assert.fail('the reply was read'),
      (failure: unknown) => failure as LaunchServiceError
    );
    assert.deepEqual([error.code, error.edgeStatus], ['INVALID_RESPONSE', status]);
    assert.equal(edgeWords(error), `The site answered HTTP ${status} ${words}`);
  }
  // A success status with a page, or the service's own error envelope, is not an edge's: nothing is said of one.
  ({ service: s } = service(() => page(200)));
  const unread = await s.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal).then(
    () => assert.fail('the reply was read'),
    (failure: unknown) => failure as LaunchServiceError
  );
  assert.deepEqual([unread.code, unread.edgeStatus, edgeWords(unread)], ['INVALID_RESPONSE', null, null]);
  ({ service: s } = service(() =>
    json(researchErrorStatus.FORBIDDEN, {
      protocol: 'go-v2',
      error: { code: 'FORBIDDEN', message: 'Forbidden.', retryAfterSeconds: null, currentRevision: null },
      requestId: '11111111-1111-4111-8111-111111111111',
    })
  ));
  const own = await s.call('getWorkflow', { workflowId: workflow.id }, undefined, receipt, signal).then(
    () => assert.fail('the reply was read'),
    (failure: unknown) => failure as LaunchServiceError
  );
  assert.deepEqual([own.code, own.edgeStatus, edgeWords(own)], ['FORBIDDEN', null, null]);
});

test('a chunk carries its digest and authority; content replies are bounded by the request', async () => {
  const artifactId = randomUUID(),
    body = Buffer.from('synthetic chunk'),
    sha256 = createHash('sha256').update(body).digest('hex');
  const authority = {
    kind: 'dispatch' as const,
    executionId: randomUUID(),
    dispatchId: randomUUID(),
    clientExecutionId: randomUUID(),
  };
  const artifact = {
    id: artifactId,
    sha256,
    byteLength: body.byteLength,
    availability: 'upload_pending',
    receivedBytes: body.byteLength,
    mediaType: 'application/octet-stream',
  };
  let { service: s, sent } = service(() => json(200, { protocol: 'go-v2', artifact }));
  const request = { params: { artifactId, offset: '0' }, headers: { sha256 }, authority, body };
  assert.equal((await s.putChunk(request, receipt, signal)).artifact.receivedBytes, body.byteLength);
  assert.equal(sent[0]!.method, 'PUT');
  assert.equal(sent[0]!.headers['x-coldharvest-sha256'], sha256);
  assert.match(sent[0]!.headers['x-coldharvest-authority']!, /^[A-Za-z0-9_-]+$/);
  assert.equal(sent[0]!.headers['content-type'], 'application/octet-stream');
  await assert.rejects(
    s.putChunk({ ...request, headers: { sha256: 'a'.repeat(64) } }, receipt, signal),
    code('INVALID_REQUEST'),
    'a digest that is not the body never leaves'
  );
  await assert.rejects(s.putChunk({ ...request, body: Buffer.alloc(0) }, receipt, signal), code('INVALID_REQUEST'));
  assert.equal(sent.length, 1);
  // A reply for another artifact, or one that acknowledges less than was sent, is invalid.
  for (const wrong of [
    { ...artifact, id: randomUUID() },
    { ...artifact, receivedBytes: 1 },
  ]) {
    ({ service: s } = service(() => json(200, { protocol: 'go-v2', artifact: wrong })));
    await assert.rejects(s.putChunk(request, receipt, signal), code('INVALID_RESPONSE'));
  }
  const bytes = (value: Uint8Array): HttpReply => ({
    status: 200,
    body: value,
    mediaType: 'application/octet-stream',
    requestIdHeader: null,
  });
  ({ service: s, sent } = service(() => bytes(body)));
  const content = await s.getContent(
    { params: { artifactId }, query: { offset: '0', bytes: String(body.byteLength) } },
    receipt,
    signal
  );
  assert.deepEqual(Buffer.from(content), body);
  assert.equal(sent[0]!.url.search, `?offset=0&bytes=${body.byteLength}`);
  ({ service: s } = service(() => bytes(Buffer.concat([body, body]))));
  await assert.rejects(
    s.getContent({ params: { artifactId }, query: { offset: '0', bytes: String(body.byteLength) } }, receipt, signal),
    code('INVALID_RESPONSE')
  );
  await assert.rejects(
    s.getContent({ params: { artifactId }, query: { offset: '0', bytes: '0' } }, receipt, signal),
    code('INVALID_REQUEST')
  );
});

test('missing policy identifies the selected provider and mode and discards arbitrary server text', () => {
  const message = encodeLaunchMessage('session', {}, undefined);
  for (const [reason, expected] of [
    ['The active policy does not offer anthropic / api_key.', 'Anthropic API key is not offered by the active policy.'],
    [
      'The active policy does not offer openai / subscription.',
      'OpenAI subscription is not offered by the active policy.',
    ],
    ['private server text', undefined],
  ]) {
    const response = json(researchErrorStatus.POLICY_UNAVAILABLE, {
      protocol: 'go-v2',
      error: { code: 'POLICY_UNAVAILABLE', message: reason, retryAfterSeconds: null, currentRevision: null },
      requestId: '11111111-1111-4111-8111-111111111111',
    });
    assert.throws(
      () => decodeLaunchMessage(message, response),
      (e: unknown) => e instanceof LaunchServiceError && e.code === 'POLICY_UNAVAILABLE' && e.policyRoute === expected
    );
  }
});

test('guest claim uses both ordinary receipts and rejects an unrelated guest acknowledgment', async () => {
  const guestParticipantId = randomUUID(),
    participantId = randomUUID();
  const body = { ...launchMutation(randomUUID()), guestParticipantId, guestReceipt: 'g'.repeat(43) };
  const reply = { ...launchMutation(body.idempotencyKey), replayed: false, guestParticipantId, participantId };
  const fixture = service(() => json(200, reply));
  const response = await fixture.service.call('guestClaim', {}, body, receipt, signal);
  assert.deepEqual(response, reply);
  assert.equal(fixture.sent[0]!.headers.authorization, 'Bearer ' + receipt);
  assert.deepEqual(JSON.parse(Buffer.from(fixture.sent[0]!.body!).toString()), body);
  const message = encodeLaunchMessage('guestClaim', {}, body);
  assert.throws(
    () => decodeLaunchMessage(message, json(200, { ...reply, guestParticipantId: randomUUID() })),
    code('INVALID_RESPONSE')
  );
  assert.throws(
    () => decodeLaunchMessage(message, json(200, { ...reply, idempotencyKey: randomUUID() })),
    code('INVALID_RESPONSE')
  );
  await assert.rejects(fixture.service.call('guestClaim', {}, body, null, signal), code('AUTH_REQUIRED'));
});

test('C2: a refusal carries the service’s own sentence, shown safe for the terminal; its generic sentence is not', () => {
  const words = (message: string | null) =>
    serviceWords(new LaunchServiceError('RATE_LIMITED', null, undefined, null, undefined, 60, message));
  // The hosted rehearsal's new-guest budget: a stop is added where the sentence has none.
  assert.equal(
    words('Too many new guest installs from this address. Sign in, or retry later'),
    'Too many new guest installs from this address. Sign in, or retry later.'
  );
  // Terminal controls and line breaks never reach the terminal.
  const controlled = words('Paused\u001b[31m for\nmaintenance.\u0007')!;
  assert.doesNotMatch(controlled, /[\u0000-\u001f\u007f]/u);
  assert.match(controlled, /^Paused.* for maintenance\.$/u);
  // The service's generic sentence and an empty one leave this client's own words for the code.
  for (const message of [
    'Local research request failed (FORBIDDEN).',
    'Research request failed (RATE_LIMITED)',
    ' ',
    null,
  ])
    assert.equal(words(message), null, String(message));
  // A failure this client found itself carries no sentence; a decoded refusal keeps the one it was sent.
  assert.equal(serviceWords(new LaunchServiceError('INVALID_RESPONSE')), null);
});

test('E2: a reply naming a newer contract is told once per service, and never decides anything', async () => {
  const { newerContract, LaunchService: Service } = await import('../src/launch/service.ts');
  const { outdatedLine, updateAdvice } = await import('../src/launch/commands.ts');
  const { researchContractRevision } = await import('@coldharvest/contracts/go-v2');
  const minor = Number(/^go-v2\.(\d+)$/.exec(researchContractRevision)![1]);
  assert.equal(newerContract(`go-v2.${minor + 1}`), true);
  for (const header of [null, '', researchContractRevision, `go-v2.${minor - 1}`, 'go-v3.1', 'go-v2.x', 'garbage'])
    assert.equal(newerContract(header), false, String(header));
  const told: (string | null)[] = [];
  const guestParticipantId = randomUUID(),
    participantId = randomUUID();
  const body = { ...launchMutation(randomUUID()), guestParticipantId, guestReceipt: 'g'.repeat(43) };
  const reply = { ...launchMutation(body.idempotencyKey), replayed: false, guestParticipantId, participantId };
  const answered = async (headers: Partial<HttpReply>, version = '0.1.34') => {
    const client: HttpClient = {
      async request() {
        return { ...json(200, reply), ...headers };
      },
    };
    told.length = 0;
    const svc = new Service(profile, client, { version, outdated: (release) => void told.push(release) });
    // The reply is used as it is; the line is told once, however many replies name the newer client.
    for (let i = 0; i < 2; i++) assert.deepEqual(await svc.call('guestClaim', {}, body, receipt, signal), reply);
    return [...told];
  };
  const contractHeader = `go-v2.${minor + 1}`;
  assert.deepEqual(await answered({ contractHeader }), [null]);
  // go-v2.83: a release number decides alone. It also names a release that kept the contract revision.
  assert.deepEqual(await answered({ contractHeader: researchContractRevision, releaseHeader: '0.1.35' }), ['0.1.35']);
  assert.deepEqual(await answered({ contractHeader, releaseHeader: '0.1.34' }), []);
  assert.deepEqual(await answered({ contractHeader, releaseHeader: '0.1.33' }), []);
  assert.deepEqual(await answered({ contractHeader, releaseHeader: 'garbage' }), [null]);
  assert.equal(outdatedLine({ kind: 'release' }, 'ch'), 'This ch is out of date: run ch update');
  assert.equal(
    outdatedLine({ kind: 'release' }, 'npx coldharvest'),
    'This npx coldharvest is out of date: run npx coldharvest@latest'
  );
  assert.equal(updateAdvice({ kind: 'release' }, 'ch'), 'run ch update');
  assert.equal(updateAdvice({ kind: 'development' } as never, 'ch'), 'rebuild this checkout from the latest main');
  assert.equal(
    outdatedLine({ kind: 'development' } as never, 'coldharvest'),
    'This coldharvest is out of date: run pnpm install:local in your checkout'
  );
});

test('c#160: each release origin keeps its own home run index; the development build keeps ~/.coldharvest', async () => {
  const { runIndexNameFor, runIndexName } = await import('../src/persistence/run-index-file.ts');
  assert.equal(runIndexNameFor(LOCAL_DEVELOPMENT), '.coldharvest');
  assert.equal(runIndexName, '.coldharvest');
  const one = runIndexNameFor(releaseProfile('https://coldharvest.example'));
  assert.match(one, /^\.coldharvest-release-coldharvest\.example-[0-9a-f]{12}$/);
  assert.notEqual(one, runIndexNameFor(releaseProfile('https://rehearsal.coldharvest.example')));
  assert.notEqual(one, '.coldharvest');
  // Every build's private data stays under the one folder solve sandboxes deny and publication refuses.
  const { runIndexLockDirFor, runIndexLockName } = await import('../src/persistence/run-index-file.ts');
  assert.equal(runIndexLockName, '.coldharvest.locks');
  assert.equal(runIndexLockDirFor(LOCAL_DEVELOPMENT), '.coldharvest.locks');
  const release = releaseProfile('https://coldharvest.example');
  assert.equal(path.dirname(runIndexLockDirFor(release)), '.coldharvest.locks');
  // A long host keeps the name short, with the origin's digest.
  const long = releaseProfile(`https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.example`);
  assert.ok(runIndexNameFor(long).length < 120 && path.basename(runIndexLockDirFor(long)).length < 120);
  assert.equal(runIndexNameFor(long).slice(-12), releaseStateFolder(long).slice(-12));
  const { scanPublicationPath } = await import('../src/launch/publish/privacy.ts');
  const inside = path.join('.coldharvest.locks', path.basename(runIndexLockDirFor(release)), 'index.jsonl');
  for (const name of [one, `${one}.locks`, '.coldharvest', '.coldharvest.locks', inside])
    assert.throws(() => scanPublicationPath(path.join('results', name)), /private material/, name);
});
