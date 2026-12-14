import { supportsNativeComputation } from '../src/providers/computation-platform.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  researchFixtures,
  researchNextFixtures,
  researchProfileFixtures,
  fixtureId,
} from '@coldharvest/contracts/go-v1/fixtures';
import {
  computationLogSchema,
  executionObservationSchema,
  executionProfileV2Schema,
  legacyProfileObservationSchema,
  profileObservationSchema,
  requiredContractRevision,
  researchOperations,
  taskSchema,
  workflowSchema,
} from '@coldharvest/contracts/go-v1';
import { clientCapabilities, supportsPlan } from '../src/service/profiles.ts';
import { encodeMessage, decodeMessage } from '../src/service/messages.ts';
import { ProfileBudget, requireNativeProfile } from '../src/providers/profile-budget.ts';
import { ProviderError } from '../src/providers/types.ts';
import { TaskExecution, solveInputMatches } from '../src/workflow/execution.ts';
import { Accounts } from '../src/persistence/accounts.ts';
import { Journal, newInvocation } from '../src/persistence/journal.ts';
import { PrivateStoreError } from '../src/persistence/private-store.ts';
import type { EvidenceTransfer } from '../src/workflow/transfer.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const temporary = async (prefix: string) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
};
const reply = (value: unknown) => ({
  status: 200,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});
const capability = (error: unknown, detail?: string) =>
  error instanceof ProviderError &&
  error.kind === 'unsupported_capability' &&
  (detail === undefined || error.detail === detail);

test('the client advertises go-v1.10 and preserves go-v1.4–v1.9; go-v1.3 profiled plans never run', async () => {
  const next = await researchNextFixtures('on');
  const profiled = await researchProfileFixtures();
  assert.equal(clientCapabilities('0.0.0-dev.0').contractRevision, 'go-v1.10');
  assert.equal(requiredContractRevision(next.plan), 'go-v1.4');
  assert.equal(supportsPlan(next.plan), true);
  assert.equal(requiredContractRevision(profiled.workflow.plan), 'go-v1.3');
  assert.equal(supportsPlan(profiled.workflow.plan), false);
  assert.equal(requiredContractRevision(profiled.legacy.workflow.plan), null);
  assert.equal(supportsPlan(profiled.legacy.workflow.plan), true);
  // New starts and takeovers carry the advertised revision on the wire.
  const start = next.legacy.operations.startGo;
  const body = { ...start.body, client: clientCapabilities('0.0.0-dev.0') };
  assert.equal(JSON.parse(encodeMessage('startGo', start.params, body).body!).client.contractRevision, 'go-v1.10');
  const resume = next.legacy.operations.resume;
  const resumed = { ...resume.body, client: clientCapabilities('0.0.0-dev.0', 'go-v1.4') };
  assert.equal(JSON.parse(encodeMessage('resume', resume.params, resumed).body!).client.contractRevision, 'go-v1.4');
});

for (const seed of ['on', 'off', 'unset'] as const)
  test(`go-v1.4 shapes with seed ${seed} decode and encode through the pinned registry unchanged`, async () => {
    const next = await researchNextFixtures(seed);
    assert.deepEqual(workflowSchema.parse(next.solving), next.solving);
    assert.deepEqual(workflowSchema.parse(next.completed), next.completed);
    assert.deepEqual(next.completed.closure, {
      contributingProviders: ['openai'],
      failedProviders: [],
      abandonedProviders: ['anthropic'],
    });
    for (const task of next.solving.tasks) assert.deepEqual(taskSchema.parse(task), task);
    assert.deepEqual(computationLogSchema.parse(next.log), next.log);
    assert.deepEqual(executionObservationSchema.parse(next.observation), next.observation);
    // The plan pins only on/off/unset and a policy reference, never seed text.
    assert.equal(next.plan.solveInput!.seed.preference, seed);
    assert.equal(next.plan.solveInput!.seed.policy === null, seed !== 'on');
    const latest = researchOperations.latestWorkflow;
    for (const workflow of [next.solving, next.completed]) {
      const request = encodeMessage('latestWorkflow', {}, undefined);
      const response = { protocol: 'go-v1', workflow };
      assert(latest.response.safeParse(response).success);
      assert.deepEqual(decodeMessage(request, reply(response)), response);
    }
    const taskId = next.solving.tasks[0]!.id;
    for (const [name, body] of [
      ['complete', next.complete],
      ['failure', next.uncalledFailure],
      ['abandon', next.abandon],
    ] as const) {
      const wire = JSON.parse(encodeMessage(name, { taskId }, body).body!);
      assert.deepEqual(wire, body, name);
    }
    assert.deepEqual(JSON.parse(encodeMessage('complete', { taskId }, next.complete).body!).computation, {
      log: next.logRef,
    });
    // A seed answer is on or off; never-answered cannot be sent as a change.
    const intent = { ...next.legacy.operations.startGo.body, settings: next.settingsIntent };
    assert.equal(
      JSON.parse(encodeMessage('startGo', {}, intent).body!).settings.change.solverSeed,
      next.settingsIntent.change!.solverSeed
    );
    const unset = {
      ...intent,
      settings: { ...next.settingsIntent, change: { ...next.settingsIntent.change!, solverSeed: 'unset' } },
    };
    assert.throws(() => encodeMessage('startGo', {}, unset));
  });

test('a solve input is accepted only when every assembled component matches its declared bytes', async () => {
  for (const seed of ['on', 'off'] as const) {
    const next = await researchNextFixtures(seed);
    const bytes = Uint8Array.from(next.instructionsBytes);
    assert.equal(solveInputMatches(next.solveInput, bytes), true);
    const components = next.solveInput.components;
    for (const component of components) {
      const changed = Uint8Array.from(bytes);
      changed[component.offset] = changed[component.offset]! ^ 1;
      assert.equal(solveInputMatches(next.solveInput, changed), false, component.kind);
    }
    const separator = Uint8Array.from(bytes);
    separator[components[1]!.offset - 1] = 0x20;
    assert.equal(solveInputMatches(next.solveInput, separator), false);
    const extended = new Uint8Array(bytes.length + 1);
    extended.set(bytes);
    assert.equal(solveInputMatches(next.solveInput, extended), false);
    assert.equal(solveInputMatches(next.solveInput, bytes.subarray(0, bytes.length - 1)), false);
  }
});

test('computation profiles: native solves pass the adapter shape check on Linux; other roles stop by name', async () => {
  const next = await researchNextFixtures('on');
  const solve = executionProfileV2Schema.parse(next.solveProfile);
  assert.equal(solve.role, 'solve');
  assert.notEqual(solve.computation, null);
  const anthropic = { ...solve, model: { ...solve.model, provider: 'anthropic' as const, modelId: 'claude-opus-5-5' } };
  for (const profile of [solve, anthropic])
    if (supportsNativeComputation()) requireNativeProfile(profile);
    else
      assert.throws(
        () => requireNativeProfile(profile),
        (error) => capability(error, 'native sandbox computation requires Linux, WSL2, or Apple silicon macOS')
      );
  assert.throws(
    () => requireNativeProfile({ ...solve, role: 'critique' }),
    (error) => capability(error, 'sandboxed computation outside a native solve')
  );
  for (const profile of next.profiles.filter((p) => !('computation' in p) || p.computation === null))
    requireNativeProfile(profile);
  requireNativeProfile({ ...solve, computation: null });
  const legacy = await researchProfileFixtures('openai', 'subscription');
  requireNativeProfile(legacy.profile);
});

test('a go-v1.3 profiled plan stops before any adapter check; a go-v1.4 computation plan passes them', async () => {
  const profiled = await researchProfileFixtures();
  const next = await researchNextFixtures('on');
  for (const [workflow, task, detail] of [
    [profiled.workflow, profiled.task, 'research contract revision of this invocation'],
    // On Linux both adapters accept the computation plan and work proceeds to the task's instructions.
    [
      next.solving,
      next.solving.tasks[0]!,
      supportsNativeComputation() ? null : 'native sandbox computation requires Linux, WSL2, or Apple silicon macOS',
    ],
  ] as const) {
    let checked = 0,
      prepared = 0;
    const transfer = {
      session: {
        currentTask: async () => task,
        entry: async () => ({ workflow, executions: [] }),
        journal: { update: async () => undefined },
      },
      store: { root: await temporary('ch-next-contract-'), initialize: async () => undefined },
    } as unknown as EvidenceTransfer;
    const execution = new TaskExecution(
      transfer,
      () =>
        ({
          checkProfiles: async (profiles: readonly (typeof next.profiles)[number][]) => {
            checked++;
            for (const profile of profiles) requireNativeProfile(profile);
          },
          prepare: async () => {
            prepared++;
            throw new Error('Unexpected preparation');
          },
        }) as never
    );
    await assert.rejects(execution.execute(task.id, 'SYNTHETIC_USER', new AbortController().signal), (error) =>
      detail === null ? !(error instanceof ProviderError) : capability(error, detail)
    );
    assert.equal(prepared, 0);
    // The go-v1.3 plan is refused before any adapter check; go-v1.4 passes them (this fake has no transfer).
    assert.equal(checked > 0, workflow === next.solving);
  }
});

test('go-v1.3 observations keep their frozen shape; go-v1.4 observations state provider submission', async () => {
  const legacy = await researchProfileFixtures('openai', 'subscription');
  const next = await researchNextFixtures('on');
  const old = new ProfileBudget(legacy.profile);
  old.stopped(null);
  const frozen = old.snapshot('provider_default');
  assert.equal('providerSubmission' in frozen, false);
  assert.equal('computation' in frozen, false);
  assert(legacyProfileObservationSchema.safeParse(frozen).success);
  const current = new ProfileBudget(next.profiles[0]!);
  current.stopped(null);
  const observation = current.snapshot('provider_default');
  assert.equal(observation.providerSubmission, 'not_submitted');
  assert.equal('computation' in observation, false);
  assert(profileObservationSchema.safeParse(observation).success);
});

test('an intent omitting the seed answer keeps the stored answer and is not a settings conflict', async () => {
  const root = await temporary('ch-next-accounts-');
  const accounts = new Accounts(path.join(root, 'accounts.json'));
  const shared = await researchFixtures();
  const attempt = await accounts.loginAttempt('0.0.0-dev.0');
  const stored = {
    revision: 1,
    preferences: {
      modes: { openai: 'subscription', anthropic: 'subscription' },
      defaultProvider: 'openai',
      solverSeed: 'unset',
    },
  } as const;
  const account = await accounts.loggedIn(
    researchOperations.devLogin.response.parse({
      ...shared.operations.devLogin.response,
      idempotencyKey: attempt.idempotencyKey,
      expiresAt: '2100-01-01T00:00:00.000Z',
      settings: stored,
    })
  );
  const unchanged = { modes: stored.preferences.modes, defaultProvider: 'openai' } as const;
  const approved = { contribution: null, byok: null };
  // Re-choosing the stored providers is no change, even though the setup choice carries no seed answer.
  await accounts.setup(account, unchanged, account.keys, approved);
  assert.equal((await accounts.active())!.intent, null);
  const changed = { modes: { openai: 'subscription', anthropic: 'disabled' }, defaultProvider: 'openai' } as const;
  await accounts.setup((await accounts.active())!, changed, account.keys, approved);
  const intent = (await accounts.active())!.intent!;
  assert.equal('solverSeed' in intent.change!, false);
  await accounts.accepted(account.accountId, intent, {
    revision: 2,
    preferences: { ...changed, solverSeed: 'unset' },
  });
  assert.equal((await accounts.active())!.intent, null);
  assert.equal((await accounts.active())!.settings.preferences.solverSeed, 'unset');
  // A different stored answer than the one sent is still a conflict.
  await assert.rejects(
    accounts.accepted(
      account.accountId,
      { baseRevision: 2, change: { ...changed, solverSeed: 'on' } },
      { revision: 3, preferences: { ...changed, solverSeed: 'off' } }
    ),
    PrivateStoreError
  );
});

test('a cache from before go-v1.4 matches a same-revision server copy that first reports the seed answer', async () => {
  const root = await temporary('ch-next-upgrade-');
  const accounts = new Accounts(path.join(root, 'accounts.json'));
  const shared = await researchFixtures();
  const preferences = {
    modes: { openai: 'subscription', anthropic: 'subscription' },
    defaultProvider: 'openai',
  } as const;
  const login = async (settings: unknown) => {
    const attempt = await accounts.loginAttempt('0.0.0-dev.0');
    return accounts.loggedIn(
      researchOperations.devLogin.response.parse({
        ...shared.operations.devLogin.response,
        idempotencyKey: attempt.idempotencyKey,
        expiresAt: '2100-01-01T00:00:00.000Z',
        settings,
      })
    );
  };
  // Cached by a go-v1.3 client: no seed field.
  const account = await login({ revision: 1, preferences });
  assert.equal('solverSeed' in account.settings.preferences, false);
  const reported = { revision: 1, preferences: { ...preferences, solverSeed: 'unset' } } as const;
  await accounts.accepted(account.accountId, { baseRevision: 1, change: null }, reported);
  assert.deepEqual((await accounts.active())!.settings, reported);
  // A later login against either server shape at the same revision is not a conflict.
  assert.deepEqual((await login({ revision: 1, preferences })).settings, { revision: 1, preferences });
  assert.deepEqual((await login(reported)).settings, reported);
  // A real same-revision divergence still is.
  const diverged = { revision: 1, preferences: { ...preferences, defaultProvider: 'anthropic' as const } };
  await assert.rejects(login(diverged), PrivateStoreError);
  await assert.rejects(
    accounts.accepted(
      account.accountId,
      { baseRevision: 1, change: null },
      { ...diverged, preferences: { ...diverged.preferences, solverSeed: 'off' } }
    ),
    PrivateStoreError
  );
});

test('journals retain go-v1.4 workflows and still restore go-v1.3 profiled and legacy workflows', async () => {
  const root = await temporary('ch-next-journal-');
  const next = await researchNextFixtures('on');
  const profiled = await researchProfileFixtures();
  const journal = new Journal(path.join(root, 'state'));
  const workflows = [profiled.legacy.workflow, profiled.workflow, next.solving, next.completed];
  // Each fixture reuses one invocation identity, so each workflow is retained under its own account.
  for (const [index, workflow] of workflows.entries()) {
    const entry = newInvocation({ kind: 'go', path: null }, root);
    entry.invocationId = workflow.invocationId;
    entry.workflow = workflow;
    await journal.create(fixtureId(900 + index), entry);
  }
  const reopened = new Journal(path.join(root, 'state'));
  const restored = await Promise.all(
    workflows.map(async (_, index) => (await reopened.load(fixtureId(900 + index))).invocations[0]!)
  );
  assert.deepEqual(
    restored.map((entry) => entry.workflow),
    workflows
  );
  assert.deepEqual(
    restored.map((entry) => supportsPlan(entry.workflow!.plan)),
    [true, false, true, true]
  );
});
