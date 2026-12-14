import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  researchFixtures,
  researchProfileFixtures,
  researchDualProfileFixtures,
  fixtureId,
} from '@coldharvest/contracts/go-v1/fixtures';
import {
  canonicalTransportJson,
  executionObservationSchema,
  researchOperations,
  taskSchema,
  transportDigest,
  workflowSchema,
} from '@coldharvest/contracts/go-v1';
import { profileBinding } from '../src/service/profiles.ts';
import { encodeMessage, decodeMessage, ServiceError } from '../src/service/messages.ts';
import { validateRequest } from '../src/providers/storage.ts';
import { ProviderError } from '../src/providers/types.ts';
import { TaskExecution } from '../src/workflow/execution.ts';
import type { EvidenceTransfer } from '../src/workflow/transfer.ts';

const reply = (value: unknown) => ({
  status: 200,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});

for (const provider of ['openai', 'anthropic'] as const) {
  for (const mode of ['subscription', 'api_key'] as const) {
    test(`immutable profile contract round trips ${provider}/${mode} and binds original/continuation/dispatch`, async () => {
      const f = await researchProfileFixtures(provider, mode);
      assert.deepEqual(workflowSchema.parse(f.workflow), f.workflow);
      assert.deepEqual(taskSchema.parse(f.task), f.task);
      assert.deepEqual(executionObservationSchema.parse(f.observation), f.observation);
      assert.equal(await transportDigest(f.profile), f.profileSha256);
      assert.deepEqual(profileBinding(f.task), { profileSha256: f.profileSha256 });
      for (const [name, body] of [
        ['registerInput', f.input],
        ['registerContinuationInput', f.continuation],
        ['dispatch', f.dispatch],
      ] as const) {
        const encoded = encodeMessage(name, { taskId: f.task.id }, body);
        assert.equal(JSON.parse(encoded.body!).profileSha256, f.profileSha256);
      }
      const input = structuredClone(f.legacy.operations.registerInput.response);
      input.task = {
        ...input.task,
        profile: f.profile,
        model: f.profile.model,
        kind: f.profile.role,
        problemVersionId: f.task.problemVersionId,
      };
      const request = encodeMessage('registerInput', { taskId: f.task.id }, f.input);
      assert.deepEqual(decodeMessage(request, reply(input)), input);
      // The changed task is independently schema-valid, but it cannot replace the acknowledged profile.
      input.task.profile = { ...f.profile, revision: 'synthetic-replaced-profile' };
      assert(researchOperations.registerInput.response.safeParse(input).success);
      assert.throws(() => decodeMessage(request, reply(input)), ServiceError);
      const dispatch = structuredClone(f.legacy.operations.dispatch.response);
      dispatch.task = {
        ...dispatch.task,
        profile: f.profile,
        model: f.profile.model,
        kind: f.profile.role,
        problemVersionId: f.task.problemVersionId,
      };
      const dispatchRequest = encodeMessage('dispatch', { taskId: f.task.id }, f.dispatch);
      assert.deepEqual(decodeMessage(dispatchRequest, reply(dispatch)), dispatch);
      delete dispatch.task.profile;
      assert.throws(() => decodeMessage(dispatchRequest, reply(dispatch)), ServiceError);
    });

    test(`profile ${provider}/${mode} accepts only supported adapter controls and rejects a mismatched full plan`, async () => {
      const f = await researchProfileFixtures(provider, mode);
      const request = {
        executionId: fixtureId(900),
        task: f.task,
        system: 'SYNTHETIC_PRIVATE_SYSTEM',
        user: 'SYNTHETIC_USER',
      };
      assert.deepEqual(validateRequest(request), request);
      let constructed = 0;
      // Even an otherwise legacy-compatible scout must check the complete pinned plan before any provider.
      const transfer = {
        session: {
          currentTask: async () => f.legacy.task,
          entry: async () => ({ workflow: f.workflow, executions: [] }),
        },
      } as unknown as EvidenceTransfer;
      const execution = new TaskExecution(transfer, () => {
        constructed++;
        throw new Error('Unexpected provider construction');
      });
      await assert.rejects(
        execution.execute(f.legacy.task.id, 'SYNTHETIC_USER', new AbortController().signal),
        (error) => error instanceof ProviderError && error.kind === 'unsupported_capability'
      );
      assert.equal(constructed, 0);
    });
  }
}

test('legacy serialized requests, observations and profiles remain byte-equivalent without inserted defaults', async () => {
  const legacy = await researchFixtures();
  assert.deepEqual(profileBinding(legacy.task), {});
  assert.equal('profile' in taskSchema.parse(legacy.task), false);
  assert.equal('roleProfiles' in workflowSchema.parse(legacy.workflow).plan, false);
  assert.equal('profile' in executionObservationSchema.parse(legacy.observation), false);
  for (const name of [
    'startGo',
    'startCollection',
    'resume',
    'registerInput',
    'registerContinuationInput',
    'dispatch',
  ] as const) {
    const f = legacy.operations[name];
    const before = canonicalTransportJson(f.body);
    const wire = encodeMessage(name, f.params, f.body);
    assert.equal(canonicalTransportJson(JSON.parse(wire.body!)), before);
    assert.equal(await transportDigest(JSON.parse(wire.body!)), await transportDigest(f.body));
  }
  const f = legacy.operations.startGo;
  const current = { ...f.body, client: { ...f.body.client, contractRevision: 'go-v1.3' } };
  assert.equal(JSON.parse(encodeMessage('startGo', {}, current).body!).client.contractRevision, 'go-v1.3');
  const resume = legacy.operations.resume;
  assert.equal(
    JSON.parse(encodeMessage('resume', resume.params, { ...resume.body, client: current.client }).body!).client
      .contractRevision,
    'go-v1.3'
  );
});

test('dual-provider contract retains only the secondary solver and critique profiles', async () => {
  const f = await researchDualProfileFixtures();
  const workflow = workflowSchema.parse(f);
  assert.equal(workflow.plan.roleProfiles!.length, 7);
  assert.deepEqual(
    workflow.plan
      .roleProfiles!.filter((p) => p.model.provider === 'anthropic')
      .map((p) => p.role)
      .sort(),
    ['critique', 'solve']
  );
});
