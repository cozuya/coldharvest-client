import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  researchFixtures,
  researchSelectedFixtures,
  researchDefiniteFailureFixtures,
  researchReliabilityFixtures,
  researchCompactFixtures,
  fixtureId,
} from '@coldharvest/contracts/go-v1/fixtures';
import {
  researchOperations,
  researchContractRevision,
  transportLimits,
  failureRequestSchema,
  computationLogSchema,
  executionProfileV2Schema,
  canonicalTransportJson,
  compactSolveSchema,
  invocationPlanSchema,
  executionObservationSchema,
} from '@coldharvest/contracts/go-v1';
import { outputSchema } from '../src/providers/types.ts';
import { clientCapabilities, supportsPlan } from '../src/service/profiles.ts';
import { researchContractRevision as launchContractRevision } from '@coldharvest/contracts/go-v2';
import { CONTRACT_SOURCE, LEGACY_CONTRACT_SOURCE } from '../src/service/contracts.ts';
import { encodeMessage, decodeMessage, ServiceError, type JsonOperation } from '../src/service/messages.ts';
import type { HttpReply } from '../src/http.ts';
import { encodeBinary, decodeBinary, type BinaryRequest } from '../src/service/binary.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reply = (value: unknown, status = 200): HttpReply => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});

test('the vendored contract reproduces the accepted backend receipt exactly', () => {
  const bytes = fs.readFileSync(path.join(root, CONTRACT_SOURCE.artifact));
  assert.equal(bytes.length, CONTRACT_SOURCE.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), CONTRACT_SOURCE.sha256);
  assert.equal(launchContractRevision, CONTRACT_SOURCE.revision);
  // The current package ships the frozen go-v1 module of the last go-v1 artifact.
  assert.equal(researchContractRevision, LEGACY_CONTRACT_SOURCE.revision);
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'vendor/contracts-source.json'), 'utf8'));
  assert.equal(receipt.revision, CONTRACT_SOURCE.revision);
  assert.equal(receipt.sourceCommit, CONTRACT_SOURCE.commit);
  assert.equal(receipt.sourceTree, CONTRACT_SOURCE.tree);
  assert.equal(receipt.inputDigest, CONTRACT_SOURCE.inputDigest);
  assert.equal(receipt.artifactSha256, CONTRACT_SOURCE.sha256);
  assert.equal(receipt.artifactBytes, CONTRACT_SOURCE.bytes);
  assert.equal(receipt.toolchain.platform, 'linux');
  for (const [revision, sha256] of [
    ['go-v1.2', 'ab9b9d42eba8ba369a8d331433126126cc6da0c7cce2310292df4606a126356d'],
    ['go-v1.3', '1a1a1cd1522e68478e4092077b9a4adb714e0bf5979c7e74e4f28b47573ce3a7'],
    ['go-v1.4', 'fbc87e6edec5e7b982312c75aa0bd8a43a93b23801c8a5f067b01c7f52441e7d'],
    ['go-v1.5', '11ba82571e6d70a26e490d6afe336e937c3a2c1980fca627dc12dab3c82149b2'],
    ['go-v1.6', '7509d18baa24c53b6ea9308fbc8f143724a13c705f83d0b6df5b33ac2c15d0bc'],
    ['go-v1.7', '26e994dd0b4c18fb5516888c61e7d6869bdc3973c531d421b9994f1834bd8aba'],
    [LEGACY_CONTRACT_SOURCE.revision, LEGACY_CONTRACT_SOURCE.sha256],
    ['go-v2.28', 'cf631084bc1e8af72e5763eeef63b9ea852177deafdad40da40ad629405edeef'],
    ['go-v2.29', '43a6ea62fbb33b2dbfcd9f77d96e32272cb577e65ba5f625ee3135ac89f3e9c2'],
    ['go-v2.22', '43d756fb9274bdb7f956ca0a85da31134771b64ff726549d6f1a81e39f3b9ecb'],
    ['go-v2.21', '1d090e73954c5812124afdaa07fa1281a337960052aa939c19b731a1a50e053d'],
    ['go-v2.9', '46f29018422a1f0ca0fa70ba8c0c1ddec7fb2c887a77d533feefdb6ff092da78'],
    ['go-v2.10', 'fb448fa31b3dc00cb904927da0fcd3691182fd8ca7cde3cd25d899f4139f397a'],
    ['go-v2.11', '73c7357ae29821440592fcbc5af46da5b9eb14110f8c685518959de7ef7d3f75'],
    ['go-v2.12', 'e4d6d3bf598ac3283839675077e5b40211824c301b167d14af7fbc8320db310d'],
    ['go-v2.13', '95810e3daac20d77c6e35aa3e52859754cf0b06a0d999a606de789437a597346'],
    ['go-v2.6', '785cb9aae2de8f65dfc95d40f7e92c5fddcdec5f11233148d711592719c0e333'],
    ['go-v2.7', '161d1f766aac2ce5e166a1a3fa0ddfd5f502b3d189cdd02b1f2212211f3c2a2c'],
    ['go-v2.5', '384c75e0276addac347a688bb4e01fbcd124f33afc5338867f46067f1ae904a6'],
    ['go-v2.4', '8a1bf3c644ea7f944091d6eb4b0517823fa805fdb3e834e2878675279b2fc718'],
    ['go-v2.3', 'a7aba5c0d98892cd40a291cb9bdbff16a5963e1b0c95935eaf4436d6a298e83b'],
    ['go-v2.2', '1b1af65c4d84f2e2db08369badbdbfac5a1755ecf01f1af785ed376d289ff391'],
    ['go-v2.1', 'bbafd00c2b4c2fbdff143f4caff5ed6468f8b1c7546e496fb2ad17bf2913443a'],
  ]) {
    const legacy = fs.readFileSync(path.join(root, `vendor/coldharvest-contracts-${revision}.tgz`));
    const legacyReceipt = JSON.parse(
      fs.readFileSync(path.join(root, `vendor/contracts-source-${revision}.json`), 'utf8')
    );
    assert.equal(createHash('sha256').update(legacy).digest('hex'), sha256);
    assert.equal(legacyReceipt.revision, revision);
    assert.equal(legacyReceipt.artifactSha256, sha256);
  }
});

test('client message encoding/decoding uses all shared JSON operation fixtures', async () => {
  const legacy = await researchFixtures();
  const selected = await researchSelectedFixtures();
  const settled = await researchDefiniteFailureFixtures();
  // go-v1.7 selected-attempt operations and go-v1.10 (#54) closure ship their own fixtures; together they cover every
  // operation.
  const fixtures = {
    ...legacy,
    operations: { ...legacy.operations, ...selected.operations, ...settled.operations },
    rejected: [...legacy.rejected, ...selected.rejected, ...settled.rejected],
  };
  for (const [name, fixture] of Object.entries(fixtures.operations)) {
    if (name === 'getContent' || name === 'putChunk') continue;
    const data = fixture as { params: unknown; body?: unknown; query?: unknown; response: unknown };
    const encoded = encodeMessage(name as JsonOperation, data.params, data.body, data.query ?? {});
    assert.equal(encoded.method, researchOperations[name as JsonOperation].method);
    assert.equal(encoded.pathname.includes(':'), false);
    assert.deepEqual(decodeMessage(encoded, reply(data.response)), data.response, name);
  }
  for (const rejected of fixtures.rejected) {
    if (rejected.operation === 'getContent' || rejected.operation === 'putChunk') continue;
    const fixture = fixtures.operations[rejected.operation];
    assert.throws(
      () => encodeMessage(rejected.operation as JsonOperation, fixture.params, rejected.body),
      ServiceError,
      rejected.name
    );
  }
});

test('binary operations use the shared fixtures and reject corrupt chunks, wrong resources and oversized ranges', async () => {
  const { operations } = await researchFixtures();
  const put = operations.putChunk as unknown as BinaryRequest<'putChunk'> & { response: unknown };
  const get = operations.getContent as unknown as BinaryRequest<'getContent'> & { response: Uint8Array };
  const encoded = await encodeBinary('putChunk', put);
  assert.equal(encoded.method, 'PUT');
  assert.equal(encoded.headers['content-type'], 'application/octet-stream');
  assert.deepEqual(decodeBinary('putChunk', put, reply(put.response)), put.response);
  assert.equal((await encodeBinary('getContent', get)).method, 'GET');
  const received = { status: 200, mediaType: 'application/octet-stream', requestIdHeader: null, body: get.response };
  assert.deepEqual(decodeBinary('getContent', get, received), get.response);
  await assert.rejects(encodeBinary('putChunk', { ...put, body: Buffer.from('corrupted') }), ServiceError);
  assert.throws(
    () =>
      decodeBinary('putChunk', { ...put, params: { ...put.params, artifactId: fixtureId(1999) } }, reply(put.response)),
    ServiceError
  );
  assert.throws(
    () => decodeBinary('getContent', get, { ...received, body: Buffer.alloc(Number(get.query.length) + 1) }),
    ServiceError
  );
});

test('pong and malformed messages cannot be accepted as research, and raw error text never leaks', async () => {
  const { operations } = await researchFixtures();
  const fixture = operations.startGo;
  const message = encodeMessage('startGo', fixture.params, fixture.body);
  for (const value of [{ kind: 'pong' }, {}, { ...fixture.response, idempotencyKey: fixtureId(999) }])
    assert.throws(
      () => decodeMessage(message, reply(value)),
      (e) => e instanceof ServiceError && e.code === 'INVALID_RESPONSE'
    );
  const error = {
    protocol: 'go-v1',
    requestId: fixtureId(1000),
    error: {
      code: 'PROTOCOL_UNSUPPORTED',
      message: 'private prompt or credential must never echo',
      retryAfterSeconds: null,
      currentRevision: null,
    },
  };
  assert.throws(
    () => decodeMessage(message, reply(error, 409)),
    (e) => {
      assert(e instanceof ServiceError);
      assert.equal(e.code, 'PROTOCOL_UNSUPPORTED');
      assert.equal(e.requestId, fixtureId(1000));
      assert.doesNotMatch(e.message, /private prompt|credential/);
      return true;
    }
  );
  assert.throws(
    () => decodeMessage(message, reply(error, 503)),
    (e) => e instanceof ServiceError && e.code === 'INVALID_RESPONSE'
  );
  assert.throws(() => decodeMessage(message, { ...reply(null), body: new Uint8Array([0xff]) }), ServiceError);
  assert.throws(() => decodeMessage(message, { ...reply(null), mediaType: 'text/html' }), ServiceError);
  assert.throws(
    () => decodeMessage(message, { ...reply(null), body: new Uint8Array(transportLimits.jsonBytes + 1) }),
    (e) => e instanceof ServiceError && e.code === 'MESSAGE_TOO_LARGE'
  );
  assert.throws(() => encodeMessage('startGo', {}, {}), ServiceError);
  assert.throws(() => encodeMessage('latestWorkflow', {}, undefined, { endpoint: 'evil' }), ServiceError);
});

test('resource receipts cannot substitute another workflow, snapshot, upload or dispatch', async () => {
  const { operations } = await researchFixtures();
  for (const [name, mutate] of [
    [
      'getEvidence',
      (v: any) => {
        v.workflowId = fixtureId(999);
      },
    ],
    [
      'getSnapshot',
      (v: any) => {
        v.snapshotId = fixtureId(999);
      },
    ],
    [
      'registerArtifact',
      (v: any) => {
        v.artifact.workflowId = fixtureId(999);
      },
    ],
    [
      'finalizeSnapshot',
      (v: any) => {
        v.taskId = fixtureId(999);
      },
    ],
    [
      'registerArtifact',
      (v: any) => {
        v.artifact.sha256 = 'f'.repeat(64);
      },
    ],
    [
      'finalizeArtifact',
      (v: any) => {
        v.artifact.sha256 = 'f'.repeat(64);
      },
    ],
    [
      'finalizeArtifact',
      (v: any) => {
        v.artifact.state = 'uploading';
        v.artifact.finalizedAt = null;
      },
    ],
    [
      'finalizeSnapshot',
      (v: any) => {
        v.manifest.manifestSha256 = 'f'.repeat(64);
      },
    ],
    [
      'dispatch',
      (v: any) => {
        v.dispatch.clientExecutionId = fixtureId(999);
      },
    ],
  ] as const) {
    const data = operations[name];
    const changed = structuredClone(data.response);
    mutate(changed);
    // These are individually valid shared DTOs; the request/response binding rejects them.
    assert(researchOperations[name].response.safeParse(changed).success, name);
    assert.throws(
      () => decodeMessage(encodeMessage(name, data.params, 'body' in data ? data.body : undefined), reply(changed)),
      (e) => e instanceof ServiceError && e.code === 'INVALID_RESPONSE',
      name
    );
  }
});

test('private input acceptance and dispatch bind the exact submitted input and task copy', async () => {
  const { operations } = await researchFixtures();
  const registration = operations.registerInput;
  const inputCases = [
    (v: any) => {
      v.input.artifact = { ...v.input.artifact, sha256: 'f'.repeat(64) };
      v.task.acceptedInput = structuredClone(v.input);
    },
    (v: any) => {
      v.task.acceptedInput = { ...v.task.acceptedInput, inputId: fixtureId(990) };
    },
  ];
  for (const mutate of inputCases) {
    const changed = structuredClone(registration.response);
    mutate(changed);
    assert(researchOperations.registerInput.response.safeParse(changed).success);
    assert.throws(
      () => decodeMessage(encodeMessage('registerInput', registration.params, registration.body), reply(changed)),
      ServiceError
    );
  }
  const dispatch = operations.dispatch;
  for (const mutate of [
    (v: any) => {
      v.dispatch = { ...v.dispatch, inputId: fixtureId(991) };
    },
    (v: any) => {
      v.dispatch.inputId = fixtureId(991);
      v.task.execution = structuredClone(v.dispatch);
      v.task.acceptedInput.inputId = fixtureId(991);
    },
    (v: any) => {
      v.task.execution = { ...v.task.execution, dispatchId: fixtureId(992) };
    },
  ]) {
    const changed = structuredClone(dispatch.response);
    mutate(changed);
    assert(researchOperations.dispatch.response.safeParse(changed).success);
    assert.throws(
      () => decodeMessage(encodeMessage('dispatch', dispatch.params, dispatch.body), reply(changed)),
      ServiceError
    );
  }
});

test('evidence replies cover the requested cursor and explicit fixed watermark', async () => {
  const { operations } = await researchFixtures();
  const data = operations.getEvidence;
  for (const query of [
    { after: '32', through: '64' },
    { after: '0', through: '32' },
  ]) {
    const message = encodeMessage('getEvidence', data.params, undefined, query);
    assert.throws(() => decodeMessage(message, reply(data.response)), ServiceError);
  }
  const empty = { ...data.response, after: 32, through: 32, entries: [], nextAfter: null };
  assert(researchOperations.getEvidence.response.safeParse(empty).success);
  assert.throws(
    () =>
      decodeMessage(encodeMessage('getEvidence', data.params, undefined, { after: '0', through: '32' }), reply(empty)),
    ServiceError
  );
  assert.deepEqual(
    decodeMessage(encodeMessage('getEvidence', data.params, undefined, { after: '32', through: '32' }), reply(empty)),
    empty
  );
  assert.deepEqual(
    decodeMessage(encodeMessage('getEvidence', data.params, undefined), reply(data.response)),
    data.response
  );
});

test('collection receipt cannot expand or reduce the exact requested count', async () => {
  const { operations } = await researchFixtures();
  const data = operations.startCollection;
  const message = encodeMessage('startCollection', data.params, { ...data.body, count: 5 });
  for (const allowed of [1, 100]) {
    const changed = structuredClone(data.response);
    changed.workflow.cycles.allowed = allowed;
    assert(researchOperations.startCollection.response.safeParse(changed).success);
    assert.throws(() => decodeMessage(message, reply(changed)), ServiceError);
  }
});

test('the go-v1.5 package decodes new workflows and the client supports both pinned solve revisions', async () => {
  const f = await researchReliabilityFixtures();
  assert.equal(f.profile.computation!.limits.maxFiles, 256);
  for (const workflow of [f.solving, f.completed, f.legacy.solving, f.legacy.completed]) {
    const value = { protocol: 'go-v1', workflow };
    assert.deepEqual(
      decodeMessage(encodeMessage('getWorkflow', { workflowId: workflow.id }, undefined), reply(value)),
      value
    );
  }
  assert.equal(clientCapabilities('test').contractRevision, 'go-v1.10');
  assert.equal(supportsPlan(f.legacy.plan), true);
  assert.equal(supportsPlan(f.plan), true);
  const query = encodeMessage('getWorkflow', { workflowId: f.solving.id }, undefined, { includeNoveltyStanding: '1' });
  assert.equal(query.query.includeNoveltyStanding, '1');
});

test('the original-package synthetic pending 129/104 failure retains every original field and byte identity', () => {
  // Generated with the immutable go-v1.4 S01 package, never with current schemas or owner research.
  const fixture = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/go-v1.4-pending-failure.json'), 'utf8'));
  assert.equal(fixture.synthetic, true);
  assert.equal(fixture.sourceCommit, 'bbc7a11130f68fa4ed5f5c59f5f9c250b5cbfd4c');
  assert.equal(fixture.artifactSha256, 'fbc87e6edec5e7b982312c75aa0bd8a43a93b23801c8a5f067b01c7f52441e7d');
  const before = JSON.stringify(fixture);
  const request = failureRequestSchema.parse(fixture.request);
  const log = computationLogSchema.parse(fixture.log);
  assert.deepEqual(request, fixture.request);
  assert.deepEqual(log, fixture.log);
  assert.equal(executionProfileV2Schema.parse(fixture.profile).computation!.limits.maxFiles, 128);
  assert.equal(request.observation.profile!.computation!.producedFiles, 129);
  assert.equal(log.files.length, 104);
  assert.equal(log.files.filter((file) => file.path.startsWith('runtime/cache/')).length, 75);
  assert.deepEqual(log.omittedFiles, { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  const bytes = Buffer.from(canonicalTransportJson(log));
  assert.equal(bytes.length, request.computation!.log.byteLength);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), request.computation!.log.sha256);
  assert.equal(JSON.stringify(fixture), before);
});

test('the contract pin preserves the supported go-v1.4 provider retrieval grammar', () => {
  for (const role of ['scout', 'quick_screen', 'novelty'] as const) {
    const schema = outputSchema(role) as any;
    // Issue 46 B03: novelty is per-verdict anyOf branches; each keeps the go-v1.4 retrieval fields.
    for (const branch of schema.properties.result.anyOf ?? [schema.properties.result]) {
      const retrieval = branch.properties.retrieval;
      assert.deepEqual([...retrieval.required].sort(), ['checkScope', 'checkedAt', 'sources', 'unresolvedLeads']);
      assert.equal('materialLeads' in retrieval.properties, false);
    }
  }
});

test('terminal acknowledgment diagnostics keep the failing operation and never label reads as receipts', async () => {
  const { receiptStatus } = await import('../src/ui/receipt-status.ts');
  const { operations } = await researchFixtures();
  for (const name of ['failure', 'complete', 'getTask'] as const) {
    const data = operations[name];
    const message = encodeMessage(name, data.params, 'body' in data ? data.body : undefined);
    assert.throws(
      () =>
        decodeMessage(
          message,
          reply(
            {
              protocol: 'go-v1',
              requestId: fixtureId(901),
              error: {
                code: 'CONTENT_CONFLICT',
                message: 'PRIVATE_REMOTE_TEXT',
                currentRevision: null,
                retryAfterSeconds: null,
              },
            },
            409
          )
        ),
      (error: unknown) => {
        assert(error instanceof ServiceError);
        assert.equal(error.operation, name);
        const status = receiptStatus(error);
        assert.equal(status === null, name === 'getTask');
        assert(!status?.includes('PRIVATE_REMOTE_TEXT'));
        if (status) assert.match(status, /acknowledgment was rejected/);
        return true;
      }
    );
  }
});

test('oversized and non-JSON replies preserve operation-specific diagnostics', async () => {
  const { operations } = await researchFixtures();
  for (const name of ['failure', 'getTask'] as const) {
    const data = operations[name];
    const message = encodeMessage(name, data.params, 'body' in data ? data.body : undefined);
    for (const response of [
      { ...reply({}), body: Buffer.alloc(message.maxResponseBytes + 1) },
      { ...reply({}), mediaType: 'text/html' },
    ])
      assert.throws(
        () => decodeMessage(message, response),
        (error: unknown) => {
          assert(error instanceof ServiceError);
          assert.equal(error.operation, name);
          return true;
        }
      );
  }
});

test('the new immutable interface decodes compact evidence while execution stays deliberately staged', async () => {
  const f = await researchCompactFixtures();
  assert.equal(researchContractRevision, 'go-v1.10');
  assert.deepEqual(compactSolveSchema.parse(f.manifest), f.manifest);
  assert.deepEqual(invocationPlanSchema.parse(f.plan), f.plan);
  assert.deepEqual(executionObservationSchema.parse(f.legacy.observation), f.legacy.observation);
  assert.equal(supportsPlan(f.legacy.plan), true);
  // Issue 28 B07: every new native control is implemented, so go-v1.6 plans are advertised and accepted.
  assert.equal(clientCapabilities('test').contractRevision, 'go-v1.10');
  assert.equal(supportsPlan(f.plan), true);
});
