// go-v2.1 service, journal, session and transfer against the real server (#50 B06).
import { stageEstimateReader } from '../../src/launch/stage-estimates.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  canonicalTransportJson,
  executionProfileSchema,
  jsonArtifactBytes,
  researchContractRevision,
  transportDigest,
  transportLimits,
} from '@coldharvest/contracts/go-v2';
import { withLaunchCoupled } from '../helpers/launch-coupled.mts';
import { launchMutation, LaunchService, LaunchServiceError, throttleLimits } from '../../src/launch/service.ts';
import { modelAccessBody } from '../../src/launch/model-access.ts';
import { LaunchJournalError } from '../../src/launch/journal.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';

const instructionsSchema = z.looseObject({
  instructions: z.string().min(1),
  budget: z.string().min(1),
  grammar: z.looseObject({ instructions: z.string(), schema: z.unknown() }),
  submit: z.looseObject({ instructions: z.string(), tool: z.looseObject({ name: z.literal('submit') }) }),
});

test('real Fastify/Mongo: login, session, registries and a go start speak go-v2.83 and bind every reply', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    assert.equal(researchContractRevision, 'go-v2.83');
    assert.equal(f.account.kind, 'local_development');
    const session = await f.service.call('session', {}, undefined, f.account.receipt, f.signal);
    assert.ok(Date.parse(session.validUntil) > Date.now());
    const registries = await f.service.call('registries', {}, undefined, f.account.receipt, f.signal);
    assert.ok(registries.providers.length >= 2);
    // A request the registry does not allow never leaves the client.
    await assert.rejects(
      f.service.call('getWorkflow', { workflowId: 'not-a-uuid' }, undefined, f.account.receipt, f.signal),
      (error) => error instanceof LaunchServiceError && error.code === 'INVALID_REQUEST'
    );
    assert.equal(f.exchanges.at(-1)!.path, '/v2/registries');
    await assert.rejects(
      f.service.call('session', {}, undefined, null, f.signal),
      (error) => error instanceof LaunchServiceError && error.code === 'AUTH_REQUIRED'
    );
    // go-v2.53 (#162): the stage estimates read; a fresh service has too few samples to list any part.
    const stages = await f.service.call('readStageEstimates', {}, undefined, f.account.receipt, f.signal);
    assert.equal(f.exchanges.at(-1)!.path, '/v2/estimates/stages');
    assert.deepEqual(stages.estimates, []);
    assert.equal(await stageEstimateReader(f.service, f.account.receipt, f.signal).line('solve'), null);
    const { session: s, transfer, workflow } = await f.start('go');
    assert.equal(workflow.command, 'go');
    assert.equal(workflow.phase, 'searching');
    assert.equal(workflow.lease?.workerId, (await s.entry()).workerId);
    assert.equal(workflow.ranked, null);
    assert.deepEqual(workflow.calls.dispatches, 0);
    const header = workflow.tasks[0]!;
    assert.equal(header.role, 'scout');
    const task = await s.task(header.id, f.signal);
    assert.equal(task.attempt, 1);
    assert.equal(task.state, 'awaiting_input');
    assert.equal(await transportDigest(executionProfileSchema.parse(task.profile)), header.profileSha256);
    // The acknowledged instructions carry the role text, the budget and the submit tool (go-v2.1).
    const instructions = await transfer.json(task.instructions, instructionsSchema, f.signal);
    assert.match(instructions.budget, /wall-clock/);
    assert.match(instructions.grammar.instructions, /one standard ColdHarvest solve/);
    assert.match(JSON.stringify(instructions.grammar.schema), /"menuNotes"/);
    assert.match(instructions.instructions, /ranked|candidate/i);
    // Content that does not match the expected schema is an invalid response; a transport failure is not.
    await assert.rejects(
      transfer.json(task.instructions, z.strictObject({ other: z.string() }), f.signal),
      (error) => error instanceof LaunchServiceError && error.code === 'INVALID_RESPONSE'
    );
    const plan = (await s.entry()).workflow!.plan;
    f.failBefore((e) => /\/content$/.test(e.path));
    await assert.rejects(transfer.json(plan, z.unknown(), f.signal), /Synthetic interruption/);
    f.failBefore(null);
    assert.ok(await transfer.json(plan, z.looseObject({ contractRevision: z.literal('go-v2.83') }), f.signal));
    // A second read comes from the private store, not the server.
    const reads = f.exchanges.length;
    await transfer.json(task.instructions, instructionsSchema, f.signal);
    assert.equal(f.exchanges.length, reads);
    const released = await s.control('pause:handover', 'pause', { reason: 'participant_interrupted' }, f.signal);
    // The session acts as the worker it was built with. A later resume records another worker in the shared
    // journal and takes the lease; this session then loses its authority instead of inheriting that lease.
    const successor = randomUUID();
    const resumed = await f.service.call(
      'resume',
      { workflowId: workflow.id },
      {
        ...launchMutation(randomUUID()),
        client: { name: 'coldharvest', version: '0.0.0-coupled-fixture', contractRevision: researchContractRevision },
        workflowRevision: released.workflow.revision,
        workerId: successor,
        takeover: false,
      },
      f.account.receipt,
      f.signal
    );
    assert.equal(resumed.workflow.lease?.workerId, successor);
    await s.journal.update(s.accountId, s.invocationId, (entry) => {
      entry.workerId = successor;
    });
    await assert.rejects(
      s.authority(f.signal),
      (error) => error instanceof LaunchServiceError && error.code === 'LEASE_LOST'
    );
    // A server refusal arrives as its code and request ID, never as text.
    const refused = await f.service
      .call('getTask', { taskId: randomUUID() }, undefined, f.account.receipt, f.signal)
      .catch((error) => error);
    assert.ok(refused instanceof LaunchServiceError);
    assert.equal(refused.code, 'NOT_FOUND');
    assert.equal(refused.operation, 'getTask');
    assert.match(refused.requestId!, /^[0-9a-f-]{36}$/);
    assert.equal(refused.message, 'ColdHarvest service: NOT_FOUND.');
  });
});

test('real Fastify/Mongo: an upload survives lost replies at every step and resumes at the acknowledged chunk', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start('go');
    const bytes = randomBytes(transportLimits.chunkBytes + 1234);
    const request = {
      label: 'input:scout',
      taskId: workflow.tasks[0]!.id,
      purpose: 'input' as const,
      scope: 'lease' as const,
      mediaType: 'application/octet-stream',
      source: { bytes },
    };
    const count = (suffix: RegExp, method = 'POST') =>
      f.exchanges.filter((e) => e.method === method && suffix.test(e.path) && e.status === 200).length;
    f.loseNext((e) => e.path === '/v2/artifacts' && e.status === 200);
    await assert.rejects(transfer.upload(request, f.signal), /Synthetic lost response/);
    // The registration was journaled before it was sent; the retry replays it and gets the same artifact.
    f.loseNext((e) => e.method === 'PUT' && /\/chunks\/0$/.test(e.path));
    await assert.rejects(transfer.upload(request, f.signal), /Synthetic lost response/);
    assert.equal(count(/^\/v2\/artifacts$/), 2);
    const registered = f.exchanges.filter((e) => e.path === '/v2/artifacts');
    assert.equal(registered[0]!.body.idempotencyKey, registered[1]!.body.idempotencyKey);
    f.loseNext((e) => /\/finalize$/.test(e.path) && e.status === 200);
    await assert.rejects(transfer.upload(request, f.signal), /Synthetic lost response/);
    const ref = await transfer.upload(request, f.signal);
    assert.equal(ref.byteLength, bytes.byteLength);
    assert.equal(count(/\/chunks\/0$/, 'PUT'), 2, 'the unacknowledged first chunk was sent again');
    assert.equal(count(new RegExp(`/chunks/${transportLimits.chunkBytes}$`), 'PUT'), 1);
    const upload = (await session.entry()).uploads[0]!;
    assert.deepEqual(
      [upload.finalized, upload.acknowledgedBytes, upload.artifact?.id],
      [true, bytes.byteLength, ref.id]
    );
    // Finished work is not repeated.
    const before = f.exchanges.length;
    assert.deepEqual(await transfer.upload(request, f.signal), ref);
    assert.equal(f.exchanges.length, before);
    // The same label never means other bytes.
    await assert.rejects(
      transfer.upload({ ...request, source: { bytes: randomBytes(10) } }, f.signal),
      (error) => error instanceof LaunchJournalError && error.reason === 'conflict'
    );
    const artifact = await f.service.call(
      'getArtifact',
      { artifactId: ref.id },
      undefined,
      f.account.receipt,
      f.signal
    );
    assert.equal(artifact.artifact.availability, 'centrally_available');
    // A fresh store fetches the bytes in chunks and checks them against the reference.
    const other = await f.start('go').catch((error) => error);
    assert.ok(other instanceof LaunchServiceError && other.code === 'WORKFLOW_ACTIVE');
    assert.equal(canonicalTransportJson(ref), canonicalTransportJson(upload.artifact));
  });
});

test('real Fastify/Mongo: a large file is sent and fetched in pieces and reuses a verified copy', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start('go');
    const bytes = randomBytes(2 * transportLimits.chunkBytes + 77),
      source = path.join(f.scratch, 'large-source.bin'),
      destination = path.join(f.scratch, 'large-copy.bin');
    await fs.writeFile(source, bytes);
    const request = {
      label: 'evidence:large',
      taskId: workflow.tasks[0]!.id,
      purpose: 'input' as const,
      scope: 'lease' as const,
      mediaType: 'application/octet-stream',
      source: { file: source },
    };
    f.loseNext((e) => e.method === 'PUT' && new RegExp(`/chunks/${transportLimits.chunkBytes}$`).test(e.path));
    await assert.rejects(transfer.upload(request, f.signal), /Synthetic lost response/);
    // The interrupted upload resumes from the retained copy: the scratch file may already be gone.
    await fs.rm(source);
    const ref = await transfer.upload(request, f.signal);
    const puts = f.exchanges.filter((e) => e.method === 'PUT').map((e) => Number(e.path.split('/').at(-1)));
    assert.deepEqual(puts, [0, transportLimits.chunkBytes, transportLimits.chunkBytes, 2 * transportLimits.chunkBytes]);
    assert.equal(ref.sha256, createHash('sha256').update(bytes).digest('hex'));
    // A finished upload costs nothing.
    const before = f.exchanges.length;
    assert.deepEqual(await transfer.upload(request, f.signal), ref);
    assert.equal(f.exchanges.length, before);
    const blob = path.join(transfer.store.root, 'blobs', ref.sha256);
    assert.deepEqual([(await fs.stat(blob)).size, (await fs.stat(blob)).nlink], [bytes.byteLength, 1]);
    assert.deepEqual(
      (await fs.readdir(path.dirname(blob))).filter((name) => name.endsWith('.tmp')),
      []
    );
    // The label is bound to its task, purpose, path and authority, for a finished file upload too.
    for (const other of [
      { purpose: 'research_output' as const },
      { taskId: null },
      { relativePath: 'other.bin' },
      {
        scope: {
          kind: 'dispatch' as const,
          executionId: randomUUID(),
          dispatchId: randomUUID(),
          clientExecutionId: randomUUID(),
        },
      },
    ])
      await assert.rejects(
        transfer.upload({ ...request, ...other }, f.signal),
        (error) => error instanceof LaunchJournalError && error.reason === 'conflict'
      );
    assert.equal(f.exchanges.length, before);
    // Too large to assemble in memory: refused before any request.
    const large = { ...ref, byteLength: jsonArtifactBytes + 1 };
    await assert.rejects(
      transfer.download(large, f.signal),
      (e) => e instanceof LaunchServiceError && e.code === 'INVALID_REQUEST'
    );
    await assert.rejects(
      transfer.json(large, z.unknown(), f.signal),
      (e) => e instanceof LaunchServiceError && e.code === 'INVALID_RESPONSE'
    );
    assert.equal(f.exchanges.length, before);
    await transfer.downloadFile(ref, destination, f.signal);
    assert.ok((await fs.readFile(destination)).equals(bytes));
    assert.equal(f.exchanges.length, before);
    // A damaged local copy must be ignored. The public bytes still arrive in three chunks.
    await fs.writeFile(blob, Buffer.alloc(bytes.length));
    await transfer.downloadFile(ref, destination, f.signal);
    assert.ok((await fs.readFile(destination)).equals(bytes));
    assert.equal(f.exchanges.filter((e) => e.method === 'GET' && /\/content$/.test(e.path)).length, 3);
    // A reference whose digest the bytes do not match leaves no file behind.
    const other = path.join(f.scratch, 'wrong.bin');
    await assert.rejects(
      transfer.downloadFile({ ...ref, sha256: 'a'.repeat(64) }, other, f.signal),
      (e) => e instanceof LaunchServiceError && e.code === 'INVALID_RESPONSE'
    );
    assert.deepEqual(
      (await fs.readdir(f.scratch)).filter((name) => name.startsWith('wrong.bin')),
      []
    );
    assert.equal((await session.entry()).uploads.length, 1);
  });
});

test('real Fastify/Mongo: input registration and dispatch are exactly-once across a lost dispatch reply', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const { session, transfer, workflow } = await f.start('go');
    const header = workflow.tasks[0]!;
    let task = await session.task(header.id, f.signal);
    const input = await transfer.uploadJson(
      { label: `input:${task.id}`, taskId: task.id, purpose: 'input', scope: 'lease', value: { synthetic: 'input' } },
      f.signal
    );
    const registered = await session.mutate(
      `input:${task.id}`,
      'registerInput',
      { taskId: task.id },
      async (key) => {
        const authority = await session.authority(f.signal);
        return {
          ...launchMutation(key),
          workflowRevision: authority.workflowRevision,
          lease: authority.lease,
          taskRevision: task.revision,
          artifact: input,
        };
      },
      f.signal
    );
    assert.equal(registered.task.state, 'ready');
    task = registered.task;
    const clientExecutionId = randomUUID();
    const dispatch = () =>
      session.mutate(
        `dispatch:${task.id}`,
        'dispatch',
        { taskId: task.id },
        async (key) => {
          const authority = await session.authority(f.signal);
          return {
            ...launchMutation(key),
            workflowRevision: authority.workflowRevision,
            lease: authority.lease,
            taskRevision: task.revision,
            inputId: registered.inputId,
            clientExecutionId,
            profileSha256: header.profileSha256,
          };
        },
        f.signal
      );
    f.loseNext((e) => /\/dispatch$/.test(e.path) && e.status === 200);
    await assert.rejects(dispatch(), /Synthetic lost response/);
    const receipt = await dispatch();
    assert.equal(receipt.replayed, true);
    assert.equal(receipt.execution.clientExecutionId, clientExecutionId);
    assert.equal(await f.collection('dispatches').countDocuments(), 1);
    // The acknowledged receipt is journaled; a third call sends nothing.
    const before = f.exchanges.length;
    assert.deepEqual((await dispatch()).execution, receipt.execution);
    assert.equal(f.exchanges.length, before);
    // Dispatch authority uploads need no lease and bind the execution.
    const proof = {
      kind: 'dispatch' as const,
      executionId: receipt.execution.executionId,
      dispatchId: receipt.execution.dispatchId,
      clientExecutionId,
    };
    const evidence = await transfer.uploadJson(
      { label: 'evidence:1', taskId: task.id, purpose: 'provider_evidence', scope: proof, value: { frames: 0 } },
      f.signal
    );
    assert.equal((await f.collection('artifacts').findOne({ _id: evidence.id })).originExecutionId, proof.executionId);
    // Another dispatch can never continue or reuse this dispatch's upload.
    await assert.rejects(
      transfer.uploadJson(
        {
          label: 'evidence:1',
          taskId: task.id,
          purpose: 'provider_evidence',
          scope: { ...proof, executionId: randomUUID() },
          value: { frames: 0 },
        },
        f.signal
      ),
      (error) => error instanceof LaunchJournalError && error.reason === 'conflict'
    );
    // A refusal that can never succeed settles the journaled request; the next call builds a new one.
    const stale = () =>
      session.mutate(
        'pause:test',
        'pause',
        { workflowId: workflow.id },
        (key) => ({
          ...launchMutation(key),
          workflowRevision: 1,
          lease: { workerId: workflow.lease!.workerId, generation: workflow.lease!.generation },
          reason: 'participant_interrupted',
        }),
        f.signal
      );
    const conflict = await stale().catch((error) => error);
    assert.ok(conflict instanceof LaunchServiceError && conflict.code === 'REVISION_CONFLICT');
    assert.ok(conflict.currentRevision! > 1);
    const paused = await session.control('pause:test', 'pause', { reason: 'participant_interrupted' }, f.signal);
    assert.equal(paused.workflow.status, 'paused');
    const operations = (await session.entry()).operations.filter((o) => o.label === 'pause:test');
    assert.deepEqual(
      operations.map((o) => o.state),
      ['rejected', 'acknowledged']
    );
    assert.equal((await session.entry()).workflow!.revision, paused.workflow.revision);
    // The journal keeps one workflow projection; each acknowledged receipt keeps a reference to it.
    const acknowledged = operations[1]!.response as { workflow: Record<string, unknown> };
    assert.deepEqual(acknowledged.workflow, { id: workflow.id, revision: paused.workflow.revision });
    const replayed = await session.control('pause:test', 'pause', { reason: 'participant_interrupted' }, f.signal);
    assert.equal(replayed.workflow.status, 'paused');
    assert.equal(replayed.workflow.tasks.length, paused.workflow.tasks.length);
    // An unchanged projection is not written again.
    const file = path.join(session.journal.root, `${session.accountId}.json`),
      written = (await fs.stat(file)).mtimeMs;
    await session.refresh(f.signal);
    await session.adopt(replayed.workflow);
    assert.equal((await fs.stat(file)).mtimeMs, written);
  });
});

test('real Fastify/Mongo (#150): a participant over its request budget is told RATE_LIMITED and the client waits within bounds', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      // Requests arrive through the website proxy from one client address, so loopback is not exempt.
      // The budget grows with an account's run slots; a guest has one, so its budget is the plain 600 a minute.
      const client = {
        name: 'coldharvest' as const,
        version: '0.0.0-dev.0',
        contractRevision: researchContractRevision,
      };
      const { receipt } = await f.service.call(
        'guestLogin',
        {},
        { ...launchMutation(randomUUID()), client },
        null,
        f.signal
      );
      // A service that never waits: the first refusal reaches it with the server's hint.
      const plain = new LaunchService(LOCAL_DEVELOPMENT, f.http, { sleep: async () => {}, throttled: () => {} });
      let refused: LaunchServiceError | undefined;
      let accepted = 0;
      while (accepted < 700 && !refused) {
        try {
          await plain.call('session', {}, undefined, receipt, f.signal);
          accepted++;
        } catch (error) {
          if (!(error instanceof LaunchServiceError)) throw error;
          refused = error;
        }
      }
      assert.ok(refused, 'the participant reached its budget');
      assert.ok(accepted > 500 && accepted <= 600, String(accepted));
      assert.equal(refused.code, 'RATE_LIMITED');
      assert.ok(refused.retryAfterSeconds! >= 1 && refused.retryAfterSeconds! <= 60, String(refused.retryAfterSeconds));
      const last = f.exchanges.at(-1)!;
      assert.deepEqual([last.path, last.status], ['/v2/session', 429]);
      // The client waits the hinted seconds, at most its bounded number of times, telling the participant once.
      const waits: number[] = [];
      const told: number[] = [];
      const patient = new LaunchService(LOCAL_DEVELOPMENT, f.http, {
        sleep: async (milliseconds) => void waits.push(milliseconds),
        throttled: (seconds) => void told.push(seconds),
      });
      const before = f.exchanges.length;
      await assert.rejects(
        patient.call('session', {}, undefined, receipt, f.signal),
        (error) => error instanceof LaunchServiceError && error.code === 'RATE_LIMITED'
      );
      assert.equal(f.exchanges.length - before, throttleLimits.retries + 1);
      assert.equal(waits.length, throttleLimits.retries);
      for (const wait of waits) assert.ok(wait >= 1000 && wait <= throttleLimits.waitSeconds * 1000, String(wait));
      assert.equal(told.length, 1);
    },
    { website: true, provenAddress: '203.0.113.7' }
  );
});

test('real Fastify/Mongo: go-v2.55 takes the plan’s model access on a start, and a malformed entry never leaves', {
  timeout: 120000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const stored = [
      {
        provider: 'anthropic',
        mode: 'subscription',
        model: 'claude-mythos-5-2',
        access: 'unavailable' as const,
        probedAt: new Date().toISOString(),
      },
    ];
    const body = modelAccessBody(stored, researchContractRevision);
    assert.deepEqual(
      body.modelAccess?.map(({ access }) => access),
      ['unavailable']
    );
    const { workflow } = await f.start('go', body);
    assert.equal(workflow.command, 'go');
    const sent = f.exchanges.filter(({ method, path }) => method === 'POST' && path === '/v2/target-requests').at(-1);
    assert.deepEqual(sent?.body.modelAccess, body.modelAccess);
    assert.ok(sent!.status < 300, String(sent!.status));
    // An access the contract does not know is refused before any request.
    const before = f.exchanges.length;
    await assert.rejects(
      f.service.call(
        'startGo',
        {},
        { ...sent!.body, modelAccess: [{ ...body.modelAccess![0]!, access: 'maybe' }] },
        f.account.receipt,
        f.signal
      ),
      (error) => error instanceof LaunchServiceError && error.code === 'INVALID_REQUEST'
    );
    assert.equal(f.exchanges.length, before);
  });
});
