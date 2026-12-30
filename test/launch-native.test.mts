import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { supportsNativeComputation } from '../src/providers/computation-platform.ts';
// go-v2 tasks on the native adapters (#57 R1, R2), against the synthetic native executables.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fixtureId, outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import {
  budgetInstructions,
  canonicalTransportJson,
  executionObservationSchema,
  executionProfileSchema,
  modelOutputGrammar,
  settlementSchema,
} from '@coldharvest/contracts/go-v2';
import { reconcilePreAttempt } from '../src/launch/checkpoint.ts';
import { refusedOutputFile } from '../src/launch/repair.ts';
import { launchObservation, launchSettlement, launchRequest } from '../src/launch/engine.ts';
import { acceptedPublicationSubmission, capturePublicationCall } from '../src/launch/publish/author.ts';
import { publicationManuscript } from './helpers/publication-announcement.mts';
import { ScratchAdmissionError } from '../src/providers/scratch-space.ts';
import { executionMayHaveStarted, executionScratchDirectory, loadLaunchPrepared } from '../src/providers/storage.ts';
import { NativeProcess } from '../src/providers/process.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { SubscriptionExecutor } from '../src/providers/subscription.ts';
import { launchRequestSchema, ProviderError, SandboxUnavailableError } from '../src/providers/types.ts';
import { diagnosticInstruction } from '../src/providers/diagnostic.ts';
import { ClaudePolicyCheck } from '../src/providers/claude-sandbox.ts';
import { claudeLaunchFlags } from '../src/providers/claude.ts';
import {
  answerFromPrompt,
  catalogResolution,
  launchInstructions,
  launchOutput,
  nativeFixture,
  computingFixture,
  roleScenario,
  unshownFieldKey,
  type Vendor,
} from './helpers/launch-native.mts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;
const novelty = (): Record<string, any> => ({ ...launchOutput('novelty'), targetVersionId: fixtureId(2) });

// The CH-40 captures contain these shapes in a completed Codex commentary item and a Claude assistant text
// block, respectively. The emulator supplies synthetic rating text and its normal provider framing.
for (const provider of ['openai', 'anthropic'] as const) {
  test(`${provider}: CH-40's early rating shape is observed and reconciles with the solve`, async () => {
    const f = await nativeFixture(roots, provider, 'solve');
    const rating = outputFixtures().solve.preAttempt!;
    const form = provider === 'openai' ? { pre_attempt: rating } : { checkpoint: 'pre_attempt', rating };
    const output = { ...outputFixtures().solve, targetVersionId: f.task.targetVersionId, snapshotId: null };
    Object.assign(f.scenario, {
      checkpoint: { text: `Initial confidence: ${JSON.stringify(form)}` },
      research: output,
      toolCalls: 0,
    });
    await f.setScenario();
    const active = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(active, signal());
    assert.equal(outcome.state, 'returned');
    assert.deepEqual(outcome.launch?.preAttempt, { rating, first: true });
    assert.deepEqual(reconcilePreAttempt(output, outcome.launch?.preAttempt ?? null).checkpoint, {
      kind: 'pre_attempt',
      rating,
    });
  });
}

for (const provider of ['anthropic', 'openai'] as Vendor[]) {
  test(`${provider}: a valid output is returned with its launch observations`, async () => {
    const f = await nativeFixture(roots, provider);
    f.scenario.research = novelty();
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    // The registered input carries the grammar and the corrections the model may spend.
    const input = JSON.parse(prepared.input);
    assert.deepEqual(input.outputSchema, f.request.task.launch.grammar);
    assert.deepEqual(input.launch, { outputRole: 'novelty', repairs: 2, requests: 128, submit: true });
    // The registered request records the `submit` server without any local path.
    assert(!prepared.input.includes(f.root) && !prepared.input.includes(process.execPath));
    assert.match(prepared.input, /<coldharvest>\/submit-server/);
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    assert.equal(outcome.failure, null);
    assert.deepEqual(outcome.research, { launch: 'launch-output-v1', role: 'novelty', output: novelty(), applied: [] });
    assert.equal(outcome.launch?.harnessRetries, 0);
    assert.equal(outcome.launch?.outputCaptured, true);
    assert.deepEqual(outcome.launch?.issues, []);
    assert.equal(outcome.profile?.profileSha256, f.request.task.launch.profileSha256);
    // The receipt is recovered unchanged by a later process, without native access.
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverLaunch(prepared), outcome);
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.equal(executionObservationSchema.safeParse(observation).success, true);
    assert.equal(observation.outputSource, 'final_envelope');
    assert.deepEqual(observation.crossings, []);
  });

  test(`${provider}: an accepted submission is the output, whatever the final envelope says (R6)`, async () => {
    const f = await nativeFixture(roots, provider);
    const submitted = novelty();
    // The final envelope repeats a different, also valid object; the tool's first accepted value is the output.
    const envelope = { ...novelty(), explanation: 'The final envelope, not the submission.' };
    f.scenario.research = envelope;
    f.scenario.submissions = [submitted];
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
    assert.deepEqual(outcome.research?.output, submitted);
    assert.deepEqual(outcome.launch?.submissions, { calls: 1, accepted: 1, rejected: 0 });
    assert.equal(outcome.launch?.submitted, true);
    assert.equal(outcome.launch?.harnessRetries, 0);
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.equal(executionObservationSchema.safeParse(observation).success, true);
    assert.deepEqual(observation.submissions, { calls: 1, accepted: 1, rejected: 0 });
    assert.equal(observation.outputSource, 'submit');
    // A submission is an output attempt, not a tool call.
    assert.equal(observation.toolCalls, observation.searchCalls + observation.fetchCalls);
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverLaunch(prepared), outcome);
  });

  test(`${provider}: a rejected submission is corrected in the same session and spends no repair (R6)`, async () => {
    const f = await nativeFixture(roots, provider);
    const invalid = { ...novelty(), verdict: 'not_a_verdict' };
    f.scenario.research = novelty();
    // Rejected, accepted, then one more call after acceptance: counted, never the output.
    f.scenario.submissions = [invalid, novelty(), { ...novelty(), explanation: 'A later submission.' }];
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
    assert.deepEqual(outcome.research?.output, novelty());
    assert.deepEqual(outcome.launch?.submissions, { calls: 3, accepted: 2, rejected: 1 });
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.deepEqual([observation.harnessRetries, observation.repairTurns, observation.requests], [0, 0, 1]);
    assert.equal(observation.outputSource, 'submit');
  });

  test(`${provider}: with no accepted submission the final envelope is the output (R6)`, async () => {
    const f = await nativeFixture(roots, provider);
    f.scenario.research = novelty();
    f.scenario.submissions = [{ ...novelty(), verdict: 'not_a_verdict' }];
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
    assert.deepEqual(outcome.research?.output, novelty());
    assert.deepEqual(outcome.launch?.submissions, { calls: 1, accepted: 0, rejected: 1 });
    assert.equal(outcome.launch?.submitted, false);
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.equal(observation.outputSource, 'final_envelope');
    assert.equal(executionObservationSchema.safeParse(observation).success, true);
  });

  test(`${provider}: a refused submission whose final envelope is also refused settles on the envelope's rules`, async () => {
    const f = await nativeFixture(roots, provider);
    const invalid = { ...novelty(), verdict: 'not_a_verdict' };
    f.scenario.research = invalid;
    if (provider === 'openai') f.scenario.finalText = JSON.stringify(invalid);
    else f.scenario.structuredAttempts = [1, 2, 3].map(() => ({ input: invalid, valid: false }));
    f.scenario.submissions = [invalid];
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.research, null);
    assert.equal(outcome.failure, 'invalid_output');
    assert.deepEqual(outcome.launch?.submissions, { calls: 1, accepted: 0, rejected: 1 });
    assert.equal(outcome.launch?.submitted, false);
    assert(outcome.launch!.issues.length > 0);
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.equal(observation.outputSource, null);
    assert.equal(executionObservationSchema.safeParse(observation).success, true);
  });

  test(`${provider}: an output sent as a JSON string succeeds by normalization with no extra turn`, async () => {
    const f = await nativeFixture(roots, provider);
    if (provider === 'openai') f.scenario.finalText = JSON.stringify(JSON.stringify(novelty()));
    f.scenario.research = provider === 'openai' ? novelty() : JSON.stringify(novelty());
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
    assert.equal(outcome.state, 'returned');
    assert.deepEqual(outcome.research?.output, novelty());
    assert.deepEqual(outcome.research?.applied, [{ kind: 'json_string', path: '(root)' }]);
    assert.equal(outcome.launch?.harnessRetries, 0);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });

  test(`${provider}: crossing every observed count still returns the answer`, async () => {
    const f = await nativeFixture(roots, provider, 'novelty', (profile) => {
      profile.limits = { ...profile.limits, jointTokens: 8, toolCalls: 3, searchCalls: 1, fetchCalls: 1, requests: 4 };
    });
    f.scenario.research = novelty();
    f.scenario.actions = ['search', 'fetch', 'search', 'fetch', 'search', 'fetch'];
    if (provider === 'anthropic')
      f.scenario.modelUsage = { [f.profile.model.modelId]: { inputTokens: 10, outputTokens: 4000, costUSD: 0.01 } };
    else
      f.scenario.usageTotals = [
        { inputTokens: 10, outputTokens: 4000, reasoningOutputTokens: 0, cachedInputTokens: 0 },
      ];
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.state, 'returned', JSON.stringify([outcome.failure, outcome.detail]));
    assert.equal(outcome.failure, null);
    assert.equal(outcome.profile?.termination, null);
    const observation = await launchObservation(f.task, prepared, outcome);
    const crossed = observation.crossings.map((crossing) => crossing.limit).sort();
    assert.deepEqual(crossed, ['fetchCalls', 'jointTokens', 'searchCalls', 'toolCalls']);
    // The observation counts the requests ColdHarvest issued (one); the harness's own model requests are
    // on the receipt and in the usage ledger.
    assert.equal(observation.requests, 1);
    assert.equal((await launchObservation(f.task, prepared, outcome, 3)).requests, 3);
    // #147: whether a notice is still read in a session this short depends on timing. The record says what the receipt says.
    const read: string[] =
      outcome.launch?.notices?.flatMap((n) => (n.kind === 'guidance' && n.read ? [n.limit] : [])) ?? [];
    for (const crossing of observation.crossings) {
      assert(crossing.observed > crossing.value);
      assert.equal(crossing.warned, read.includes(crossing.limit), crossing.limit);
    }
    assert.equal(observation.accounting.budgetObservation, 'output_budget');
  });
}

test('anthropic: a missing required field succeeds after one harness correction, which is counted', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  const missing = novelty() as Record<string, unknown>;
  delete missing.explanation;
  f.scenario.structuredAttempts = [
    { input: missing, valid: false },
    { input: novelty(), valid: true },
  ];
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.state, 'returned', JSON.stringify([outcome.failure, outcome.detail]));
  assert.deepEqual(outcome.research?.output, novelty());
  assert.equal(outcome.launch?.harnessRetries, 1);
  const observation = await launchObservation(f.task, prepared, outcome);
  assert.equal(observation.harnessRetries, 1);
  assert.equal(observation.repairTurns, 0);
});

test('anthropic: exhausted harness corrections settle as an output-contract failure, never a budget stop', async () => {
  const f = await nativeFixture(roots, 'anthropic', 'novelty', (profile) => {
    profile.limits = { ...profile.limits, jointTokens: 8 };
  });
  const missing = novelty() as Record<string, unknown>;
  delete missing.explanation;
  f.scenario.structuredAttempts = Array.from({ length: 5 }, () => ({ input: missing, valid: false }));
  f.scenario.modelUsage = { [f.profile.model.modelId]: { inputTokens: 10, outputTokens: 4000, costUSD: 0.01 } };
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  // The harness was configured for the two granted corrections: three invalid attempts end the session.
  assert.equal((await f.audit()).length > 0, true);
  assert.equal(outcome.state, 'interrupted');
  assert.equal(outcome.failure, 'invalid_output');
  assert.equal(outcome.launch?.terminalStatus, 'error_max_structured_output_retries');
  assert.equal(outcome.launch?.harnessRetries, 2);
  assert.deepEqual(outcome.launch?.issues, [{ path: 'explanation', rule: 'invalid_type' }]);
  assert.equal(outcome.detail, 'explanation: invalid_type');
  const settlement = launchSettlement(outcome);
  assert.equal(settlementSchema.safeParse(settlement).success, true);
  assert.deepEqual(
    { state: settlement.state, cause: settlement.cause, check: settlement.check, issues: settlement.validationIssues },
    {
      state: 'failed',
      cause: 'output_contract',
      check: 'field_shape',
      issues: [{ path: 'explanation', rule: 'invalid_type' }],
    }
  );
  const observation = await launchObservation(f.task, prepared, outcome);
  assert.equal(observation.harnessRetries, 2);
  assert.equal(observation.accounting.terminalFailure, 'error_max_structured_output_retries');
  assert.equal(observation.outputSource, null);
});

test('anthropic: an output the harness accepted but the contract refuses names the contract rule', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  const unsourced = novelty();
  unsourced.retrieval.sources = [];
  f.scenario.research = unsourced;
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.failure, 'invalid_output');
  assert.deepEqual(outcome.launch?.issues, [{ path: '(root)', rule: 'novelty_sources' }]);
  const settlement = launchSettlement(outcome);
  assert.equal(settlement.check, 'novelty_sources');
});

test('the wall clock still stops a go-v2 task, which settles as a confirmed local stop', async () => {
  const f = await nativeFixture(roots, 'anthropic', 'novelty', (profile) => {
    // Give the native supervisor time to launch the hanging fixture even with the suite's six workers.
    profile.limits = { ...profile.limits, deadlineMs: 1500 };
  });
  f.scenario.mode = 'hang';
  f.scenario.research = novelty();
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.failure, 'timeout');
  assert.equal(outcome.profile?.termination, 'task_timeout');
  // The client stopped its own process and saw it exit: a settled failure with exit evidence, not an
  // uncertain dispatch. Nothing was captured before the stop.
  const settlement = launchSettlement(outcome, {
    executionId: fixtureId(20),
    clientExecutionId: f.request.executionId,
    dispatchAuditSha256: 'a'.repeat(64),
    evidenceArtifactIds: [fixtureId(22)],
  });
  assert.equal(settlementSchema.safeParse(settlement).success, true);
  assert.deepEqual(
    [settlement.state, settlement.cause, settlement.localStop?.reason, settlement.localStop?.outputCaptured],
    ['failed', 'task_timeout', 'deadline', false]
  );
  assert.equal(settlement.settledAt, outcome.launch?.endedAt);
});

for (const provider of ['anthropic', 'openai'] as Vendor[])
  test(`${provider}: a screen deadline up to the go-v2 ceiling is prepared, and a stop before any output captured none`, async () => {
    const f = await nativeFixture(roots, provider, 'novelty', (profile) => {
      profile.limits = { ...profile.limits, deadlineMs: 10800000 };
    });
    f.scenario.mode = 'hang';
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const stopping = new AbortController();
    setTimeout(() => stopping.abort(), 1500);
    const outcome = await f.executor.dispatchLaunch(prepared, stopping.signal);
    assert.equal(outcome.failure, 'cancelled');
    assert.equal(outcome.launch?.outputCaptured, false);
  });

test('anthropic: the answer call is not a research tool call, and a stream fault is not a refused output', async () => {
  const exact = await nativeFixture(roots, 'anthropic', 'novelty', (profile) => {
    profile.limits = { ...profile.limits, toolCalls: 2, searchCalls: 2, fetchCalls: 2 };
  });
  exact.scenario.actions = ['search', 'fetch'];
  exact.scenario.structuredAttempts = [{ input: novelty(), valid: true }];
  await exact.setScenario();
  const prepared = await exact.executor.prepareLaunch(exact.request, signal());
  const outcome = await exact.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.state, 'returned');
  const observation = await launchObservation(exact.task, prepared, outcome);
  assert.equal(observation.toolCalls, 2);
  assert(!observation.crossings.some((crossing) => crossing.limit === 'toolCalls'));

  const broken = await nativeFixture(roots, 'anthropic');
  const missing = novelty();
  delete missing.explanation;
  broken.scenario.structuredAttempts = [{ input: missing, valid: false }];
  broken.scenario.malformedBeforeTerminal = true;
  await broken.setScenario();
  const faulted = await broken.executor.dispatchLaunch(
    await broken.executor.prepareLaunch(broken.request, signal()),
    signal()
  );
  assert.equal(faulted.failure, 'invalid_output');
  assert.deepEqual(faulted.launch?.issues, []);
  assert.deepEqual([launchSettlement(faulted).cause, launchSettlement(faulted).check], ['provider_failure', null]);
});

test('anthropic: an output the harness kept refusing but normalization accepts is retained on the receipt', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  // The model stringifies its answer every time; the harness refuses each attempt and gives up.
  f.scenario.structuredAttempts = Array.from({ length: 3 }, () => ({ input: JSON.stringify(novelty()), valid: false }));
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.deepEqual([outcome.state, outcome.failure], ['interrupted', 'invalid_output']);
  assert.equal(outcome.launch?.terminalStatus, 'error_max_structured_output_retries');
  assert.deepEqual(outcome.research?.output, novelty());
  assert.deepEqual(outcome.launch?.issues, []);
  const observation = await launchObservation(f.task, prepared, outcome);
  assert.deepEqual([observation.outputSource, observation.harnessRetries], ['final_envelope', 2]);
});

test('a receipt whose output needed many normalizations is recovered unchanged', async () => {
  const f = await nativeFixture(roots, 'openai');
  const value = novelty();
  value.retrieval.sources = Array.from({ length: 32 }, (_, i) =>
    JSON.stringify({ ...value.retrieval.sources[0], url: `https://example.com/synthetic-${i}` })
  );
  value.retrieval.materialLeads = [];
  f.scenario.research = value;
  f.scenario.finalText = JSON.stringify(JSON.stringify({ ...value, retrieval: JSON.stringify(value.retrieval) }));
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.state, 'returned', JSON.stringify([outcome.failure, outcome.detail]));
  assert.equal(outcome.research?.applied.length, 34);
  assert.deepEqual(await new SubscriptionExecutor(f.options).recoverLaunch(prepared), outcome);
});

test('anthropic: an answer kept from an unsuccessful session still needs its retrieval evidence', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.mode = 'no_retrieval';
  f.scenario.structuredAttempts = Array.from({ length: 3 }, () => ({ input: JSON.stringify(novelty()), valid: false }));
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.launch?.terminalStatus, 'error_max_structured_output_retries');
  assert.equal(outcome.research, null);
  assert.equal(outcome.failure, 'invalid_output');
});

test('openai: a final message that is not JSON is a refused output with a named issue', async () => {
  const f = await nativeFixture(roots, 'openai');
  f.scenario.research = novelty();
  f.scenario.finalText = 'SECRET prose instead of the object';
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.failure, 'invalid_output');
  assert.deepEqual(outcome.launch?.issues, [{ path: '(root)', rule: 'invalid_type' }]);
  const settlement = launchSettlement(outcome);
  assert.deepEqual(
    [settlement.state, settlement.cause, settlement.check],
    ['failed', 'output_contract', 'field_shape']
  );
  assert(!JSON.stringify(outcome.launch).includes('SECRET'));
});

test('openai: a context window exceeded after only input echoes is the input refused for its length (#156 K4-3)', async () => {
  const exceeded = {
    message: 'Codex ran out of room in the model context window.',
    codexErrorInfo: 'contextWindowExceeded',
  };
  const echoes = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'synthetic instructions' }] },
    { type: 'function_call_output', call_id: 'synthetic', output: 'synthetic' },
  ];
  for (const [inputEchoes, checkpoint, expected, unknownFrames] of [
    [echoes, undefined, 'input_too_large'],
    [[], undefined, 'input_too_large'],
    // Frames the adapter does not know are captured, never taken for the model's output.
    [echoes, undefined, 'input_too_large', true],
    // Once the model has produced something, the session ran out of room.
    [echoes, { text: 'synthetic commentary' }, 'output_limit'],
  ] as const) {
    const f = await nativeFixture(roots, 'openai');
    Object.assign(f.scenario, {
      mode: 'policy_rejection',
      errorBeforeTerminal: exceeded,
      inputEchoes,
      checkpoint,
      unknownFrames,
    });
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
    assert.equal(outcome.failure, expected, JSON.stringify(inputEchoes.length) + String(!!checkpoint));
  }
});

// #179 W8j: only an error that ends the exchange waits for the harness's own end. A refusal a role stops on is the
// client's policy: the harness is signalled at once, before it can continue past the refusal or retry the request.
// The exception is a refusal Codex says it will not retry, below.
for (const [provider, mode] of [
  ['anthropic', 'refusal'],
  ['anthropic', 'retry_refusal'],
  ['openai', 'retry_refusal'],
] as const)
  test(`${provider}: a ${mode} on a role that stops at a refusal signals the harness at once (#179 W8j)`, async () => {
    const f = await nativeFixture(roots, provider);
    f.request.task.launch!.outputRole = 'novelty_check';
    const marker = path.join(f.root, 'continued');
    Object.assign(f.scenario, { mode, refusalContinues: { afterMs: 1500, marker } });
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
    assert.equal(outcome.failure, 'refusal');
    // The process group has ended by the time dispatch returns: a harness left running would have marked it.
    await assert.rejects(fs.access(marker), { code: 'ENOENT' });
  });

// #179 W8j: an error frame that states a refusal, on a role that stops at one, is that policy's stop too: the
// harness is signalled at once and never writes the result it would have written a moment later.
for (const shape of ['assistant', 'error'] as const)
  test(`anthropic: a refusal stated in an ${shape} frame on a role that stops at one signals at once (#179 W8j)`, async () => {
    const f = await nativeFixture(roots, 'anthropic');
    f.request.task.launch!.outputRole = 'novelty_check';
    const error = { message: 'synthetic usage policy refusal' };
    Object.assign(f.scenario, {
      ...(shape === 'assistant' ? { errorBeforeTerminal: error } : { standaloneErrorBeforeTerminal: error }),
      terminalDelayMs: 1500,
    });
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.failure, 'refusal');
    const frames = (await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert(frames.some((value) => value.type === shape && value.error));
    assert(!frames.some((value) => value.type === 'result'));
  });

// #179: a refusal Codex says it will not retry has ended its turn, so a role that stops at one still reads that end.
// Stopped at once, a turn completed a moment later was lost: CI on a busy host, 2026-12-22.
test('openai: a refusal that is not retried waits for the completed turn on a role that stops at one (#179)', async () => {
  const f = await nativeFixture(roots, 'openai');
  f.request.task.launch!.outputRole = 'novelty_check';
  Object.assign(f.scenario, {
    errorBeforeTerminal: { message: 'synthetic usage policy refusal' },
    terminalStatus: 'failed',
    terminalDelayMs: 400,
  });
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.failure, 'refusal');
  const frames = (await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert(frames.some((value) => value.method === 'error' && value.params.willRetry === false));
  assert(frames.some((value) => value.method === 'turn/completed' && value.params.turn.status === 'failed'));
});

// #179 W8j: while a harness writes the end of an error it stated, nothing more is written to it.
test('a process draining after a stated error accepts no more input, and stops at once with no drain reader', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-stated-stop-'));
  roots.push(directory);
  const spawn = (drain: boolean) =>
    new NativeProcess({
      binary: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: directory,
      env: { PATH: process.env.PATH },
      signal: signal(),
      timeoutMs: 20_000,
      json: true,
      ...(drain ? { onDrainMessage: () => {} } : {}),
    });
  const draining = spawn(true);
  const started = Date.now();
  draining.stopAfterStatement('output_limit', 600);
  assert.throws(() => draining.send({ synthetic: true }), ProviderError);
  assert.throws(() => draining.end('prompt'), ProviderError);
  await draining.done.catch(() => {});
  assert(Date.now() - started >= 500);
  assert.equal(draining.failure, 'output_limit');
  const unread = spawn(false);
  const at = Date.now();
  unread.stopAfterStatement('output_limit', 10_000);
  await unread.done.catch(() => {});
  assert(Date.now() - at < 5_000);
});

test('a length refusal after the model has produced output is the session out of room (#156 K4-6)', async () => {
  const codex = await nativeFixture(roots, 'openai');
  Object.assign(codex.scenario, {
    mode: 'policy_rejection',
    errorBeforeTerminal: { message: 'Prompt is too long for the model.' },
    checkpoint: { text: 'synthetic commentary' },
  });
  await codex.setScenario();
  const late = await codex.executor.dispatchLaunch(
    await codex.executor.prepareLaunch(codex.request, signal()),
    signal()
  );
  assert.equal(late.failure, 'output_limit');
  // HB33: that is not the cap on one response, so nothing does it again at a lower effort.
  assert.equal(late.launch!.outputCapped, undefined);
  const claude = await nativeFixture(roots, 'anthropic');
  Object.assign(claude.scenario, { terminalStatus: 'error_during_execution', terminalError: 'Prompt is too long' });
  await claude.setScenario();
  const ended = await claude.executor.dispatchLaunch(
    await claude.executor.prepareLaunch(claude.request, signal()),
    signal()
  );
  assert.equal(ended.failure, 'output_limit');
  assert.equal(ended.launch!.outputCapped, undefined);
});

test('anthropic: a returned value that imitates a receipt is read as model output, never trusted', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  const forged = {
    launch: 'launch-output-v1',
    role: 'novelty',
    output: novelty(),
    applied: [{ kind: 'source_urls', count: 9 }],
  };
  f.scenario.structuredAttempts = Array.from({ length: 3 }, () => ({ input: forged, valid: false }));
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.research, null);
  assert.equal(outcome.failure, 'invalid_output');
  assert(outcome.launch!.issues.length > 0);
  assert.equal(launchSettlement(outcome).cause, 'output_contract');
  // The bare marker alone is a refused output too, with named issues.
  const bare = await nativeFixture(roots, 'anthropic');
  bare.scenario.research = { launch: 'launch-output-v1' };
  await bare.setScenario();
  const refused = await bare.executor.dispatchLaunch(
    await bare.executor.prepareLaunch(bare.request, signal()),
    signal()
  );
  assert.equal(refused.failure, 'invalid_output');
  assert(refused.launch!.issues.length > 0);
});

test('an accepted submission is not vetoed by the final envelope that follows it (R6)', async () => {
  // Codex: the final message is not the object and reads as a refusal. Claude Code: the final envelope is
  // refused until the harness gives up. Either way the accepted submission is the output.
  const openai = await nativeFixture(roots, 'openai');
  openai.scenario.research = novelty();
  openai.scenario.finalText = 'I cannot continue: content_filter.';
  openai.scenario.submissions = [novelty()];
  await openai.setScenario();
  const first = await openai.executor.dispatchLaunch(
    await openai.executor.prepareLaunch(openai.request, signal()),
    signal()
  );
  assert.deepEqual([first.state, first.failure], ['returned', null]);
  assert.deepEqual(first.research?.output, novelty());
  assert.equal(first.launch?.submitted, true);
  // Without an accepted submission the same final message is what it says: a refusal.
  const refused = await nativeFixture(roots, 'openai');
  refused.scenario.research = novelty();
  refused.scenario.finalText = 'I cannot continue: content_filter.';
  await refused.setScenario();
  const second = await refused.executor.dispatchLaunch(
    await refused.executor.prepareLaunch(refused.request, signal()),
    signal()
  );
  assert.deepEqual([second.research, second.failure], [null, 'refusal']);

  const anthropic = await nativeFixture(roots, 'anthropic');
  const invalid = { ...novelty(), verdict: 'not_a_verdict' };
  anthropic.scenario.research = invalid;
  anthropic.scenario.structuredAttempts = [1, 2, 3].map(() => ({ input: invalid, valid: false }));
  anthropic.scenario.submissions = [novelty()];
  await anthropic.setScenario();
  const prepared = await anthropic.executor.prepareLaunch(anthropic.request, signal());
  const third = await anthropic.executor.dispatchLaunch(prepared, signal());
  assert.deepEqual(third.research?.output, novelty());
  assert.equal(third.launch?.submitted, true);
  assert.equal(third.launch?.terminalStatus, 'error_max_structured_output_retries');
  // The session itself ended definitely, on the harness's refusal; the receipt keeps the accepted output
  // with that fact, and delivery completes from it as it does for any answer the harness refused.
  assert.deepEqual([third.state, third.failure], ['interrupted', 'invalid_output']);
  const observation = await launchObservation(anthropic.task, prepared, third);
  assert.equal(observation.outputSource, 'submit');
});

test('an execution that does not offer submit keeps its saved bytes: nothing is added on parse (R6)', async () => {
  for (const provider of ['anthropic', 'openai'] as Vendor[]) {
    const f = await nativeFixture(roots, provider);
    // A request as it was prepared before the tool existed.
    const { submit: _offered, ...launch } = f.request.task.launch;
    const request = { ...f.request, task: { ...f.request.task, launch } };
    assert.equal('submit' in launchRequestSchema.parse(request).task.launch, false);
    f.scenario.research = novelty();
    f.scenario.system = request.system;
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(request, signal());
    assert.equal(JSON.parse(prepared.input).launch.submit, undefined);
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
    // Its receipt has the shape it always had, and a later process reads both files back unchanged.
    assert.deepEqual(['submissions' in outcome.launch!, 'submitted' in outcome.launch!], [false, false]);
    const reread = JSON.parse(await fs.readFile(`${prepared.directory}/prepared.json`, 'utf8'));
    assert.deepEqual(
      await new SubscriptionExecutor(f.options).recoverLaunch({
        ...prepared,
        request: launchRequestSchema.parse(reread.request),
      }),
      outcome
    );
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.deepEqual([observation.outputSource, observation.submissions.calls], ['final_envelope', 0]);
  }
});

// Client-go S (L1): without a final schema, the envelope is the final text, read as JSON (as Codex's final message is).
test('anthropic: a harness that does not list the submit tool is not a failure; the final envelope is the output', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = novelty();
  f.scenario.submitWithheld = true;
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
  assert.deepEqual(outcome.launch?.submissions, { calls: 0, accepted: 0, rejected: 0 });
  assert.equal(outcome.launch?.submitted, false);
});

test('client-go S (L1): a submit-only session has no final schema; its final text is the fallback, JSON or not', async () => {
  for (const provider of ['anthropic', 'openai'] as const) {
    for (const finalText of [undefined, 'I could not finish the ranking.']) {
      const f = await nativeFixture(roots, provider);
      f.scenario.research = novelty();
      f.scenario.submitWithheld = true;
      if (finalText !== undefined) f.scenario.finalText = finalText;
      await f.setScenario();
      const request = structuredClone(f.request) as typeof f.request;
      (request.task as { launch: Record<string, unknown> }).launch.submitOnly = true;
      // The emulator asserts that neither harness is given a final-answer schema.
      const prepared = await f.executor.prepareLaunch(request, signal());
      // The acknowledged input says the final answer had no schema (the grammar is the submit tool's).
      assert.equal(JSON.parse(prepared.input).launch.submitOnly, true);
      if (finalText === undefined) {
        const plain = await f.executor.prepareLaunch({ ...f.request, executionId: randomUUID() }, signal());
        assert.equal(JSON.parse(plain.input).launch.submitOnly, undefined);
        assert.equal(JSON.parse(plain.input).launch.retrievalAllowance, undefined);
        const bounded = structuredClone(f.request) as typeof f.request;
        bounded.executionId = randomUUID();
        (bounded.task as { launch: Record<string, unknown> }).launch.retrievalAllowance = 2;
        assert.equal(
          JSON.parse((await f.executor.prepareLaunch(bounded, signal())).input).launch.retrievalAllowance,
          2
        );
      }
      const outcome = await f.executor.dispatchLaunch(prepared, signal());
      if (finalText === undefined)
        assert.deepEqual([provider, outcome.state, outcome.failure], [provider, 'returned', null]);
      else {
        // Prose is kept and read like any returned value: it fails the contract and is retained for a repair turn.
        assert.equal(outcome.failure, 'invalid_output', provider);
        assert.equal(
          JSON.parse(await fs.readFile(path.join(prepared.directory, refusedOutputFile), 'utf8')),
          finalText
        );
      }
    }
  }
});

test("openai: a participant's own MCP server of the submit server's name refuses the execution at preparation", async () => {
  const f = await nativeFixture(roots, 'openai');
  f.scenario.research = novelty();
  f.scenario.ownSubmitName = true;
  await f.setScenario();
  // Before any input is registered or dispatched: the conflict is known as soon as the configuration is read.
  await assert.rejects(f.executor.prepareLaunch(f.request, signal()), (error: unknown) => {
    assert(error instanceof ProviderError);
    assert.equal(error.kind, 'unsupported_capability');
    assert.match(error.detail ?? '', /a free MCP server name for the submit tool/);
    return true;
  });
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
});

test('anthropic: an MCP server other than the CH one in the init inventory stops the task', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = novelty();
  f.scenario.foreignMcpServer = true;
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.failure, 'unsupported_capability');
  assert.match(outcome.detail ?? '', /init MCP server inventory/);
});

test('openai: a submit server whose readback carries settings this launch did not make is refused', async () => {
  const f = await nativeFixture(roots, 'openai');
  f.scenario.research = novelty();
  f.scenario.submitServerEnv = { SYNTHETIC: 'participant-configured' };
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.failure, 'unsupported_capability');
  assert.match(outcome.detail ?? '', /submit server readback/);
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
});

test('openai: a submit call made directly, not through exec, is the same accepted output', async () => {
  const f = await nativeFixture(roots, 'openai');
  f.scenario.research = novelty();
  f.scenario.submissions = [{ ...novelty(), verdict: 'not_a_verdict' }, novelty()];
  f.scenario.submitDirect = true;
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
  assert.deepEqual(outcome.launch?.submissions, { calls: 2, accepted: 1, rejected: 1 });
  assert.equal(outcome.launch?.submitted, true);
  const observation = await launchObservation(f.task, prepared, outcome);
  assert.equal(observation.toolCalls, observation.searchCalls + observation.fetchCalls);
});

test('an accepted submission whose value can no longer be read is not replaced by the final envelope', async () => {
  for (const provider of ['anthropic', 'openai'] as Vendor[]) {
    const f = await nativeFixture(roots, provider);
    // The final envelope is a different, valid answer; the accepted value is damaged on disk.
    f.scenario.research = { ...novelty(), explanation: 'The final envelope, not the submission.' };
    f.scenario.submissions = [novelty()];
    f.scenario.damageSubmitted = true;
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
    // The execution fails on its local record; no other answer takes the accepted one's place.
    assert.equal(outcome.research, null, provider);
    assert.equal(outcome.failure, 'storage');
    assert.deepEqual(outcome.launch?.submissions, { calls: 1, accepted: 1, rejected: 0 });
    assert.equal(outcome.launch?.submitted, false);
  }
});

test('a record of the submit tool that cannot be read is not taken for "nothing was submitted"', async () => {
  for (const provider of ['anthropic', 'openai'] as Vendor[]) {
    const f = await nativeFixture(roots, provider);
    f.scenario.research = { ...novelty(), explanation: 'The final envelope, not the submission.' };
    f.scenario.submissions = [novelty()];
    f.scenario.damageSubmitted = 'unreadable';
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
    assert.deepEqual([outcome.research, outcome.failure], [null, 'storage'], provider);
    assert.equal(outcome.launch?.submitted, false);
  }
});

test('anthropic: a retrieval started after the acceptance and never finished does not take the accepted output away', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = novelty();
  f.scenario.submissions = [novelty()];
  f.scenario.pendingRetrievalAfterSubmit = true;
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  // The session ended without a terminal frame and with a retrieval pending; the evidence that existed when
  // the output was accepted is what the output is held to.
  assert.deepEqual(outcome.research?.output, novelty());
  assert.equal(outcome.launch?.submitted, true);
  assert.notEqual(outcome.failure, null);

  // Without an accepted submission the same pending retrieval leaves nothing to keep.
  const plain = await nativeFixture(roots, 'anthropic');
  plain.scenario.research = novelty();
  plain.scenario.submissions = [{ ...novelty(), verdict: 'not_a_verdict' }];
  plain.scenario.pendingRetrievalAfterSubmit = true;
  await plain.setScenario();
  const other = await plain.executor.dispatchLaunch(
    await plain.executor.prepareLaunch(plain.request, signal()),
    signal()
  );
  assert.equal(other.research, null);
});

test('an accepted submission without the retrieval the role requires is not an output (R6)', async () => {
  for (const provider of ['anthropic', 'openai'] as Vendor[]) {
    // Every retrieval failed, the tool accepted a schema-valid answer, and the session ended in success.
    const f = await nativeFixture(roots, provider);
    f.scenario.research = novelty();
    f.scenario.submissions = [novelty()];
    f.scenario.failedCalls = [0];
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
    assert.equal(outcome.research, null, provider);
    // Failed retrievals are the provider's failure, as they are for a final envelope: not a missing capability.
    assert.equal(outcome.failure, 'transport', provider);
    assert.equal(outcome.launch?.submitted, false);
    assert.deepEqual(outcome.launch?.submissions, { calls: 1, accepted: 1, rejected: 0 });
  }
});

test('anthropic: an output accepted before any retrieval succeeded is not made good by a later one', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = novelty();
  f.scenario.submissions = [novelty()];
  f.scenario.submitBeforeRetrieval = true;
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  // The search that followed succeeded and the session ended in success; the accepted output still had
  // nothing behind it when it was accepted, and the final envelope does not take its place.
  assert.equal(outcome.research, null);
  assert.equal(outcome.failure, 'unsupported_capability');
  assert.match(outcome.detail ?? '', /successful native retrieval evidence/);
  assert.equal(outcome.launch?.submitted, false);
});

// #57 R3: tolerant adapters.
for (const provider of ['anthropic', 'openai'] as Vendor[])
  test(`${provider}: unknown frames and the harness's own retries are counted, never a reason to stop (R3a, R3c)`, async () => {
    const f = await nativeFixture(roots, provider);
    f.scenario.research = novelty();
    f.scenario.unknownFrames = true;
    // More than either adapter used to tolerate (Claude Code: none; Codex: eight).
    f.scenario.retryNotices = 12;
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
    assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
    assert.deepEqual(outcome.research?.output, novelty());
    assert.deepEqual([outcome.launch?.unknownFrames, outcome.launch?.transportRetries], [3, 12]);
    // A session with nothing to count states neither.
    const plain = await nativeFixture(roots, provider);
    plain.scenario.research = novelty();
    await plain.setScenario();
    const quiet = await plain.executor.dispatchLaunch(
      await plain.executor.prepareLaunch(plain.request, signal()),
      signal()
    );
    assert(!('unknownFrames' in quiet.launch!) && !('transportRetries' in quiet.launch!));
  });

test('anthropic: a listed tool that was not granted is not a failure; a granted tool that is missing is (R3b)', async () => {
  const extra = await nativeFixture(roots, 'anthropic');
  extra.scenario.research = novelty();
  extra.scenario.extraTools = ['NotebookEdit', 'mcp__other__anything'];
  await extra.setScenario();
  const listed = await extra.executor.dispatchLaunch(
    await extra.executor.prepareLaunch(extra.request, signal()),
    signal()
  );
  assert.deepEqual([listed.state, listed.failure], ['returned', null]);

  const missing = await nativeFixture(roots, 'anthropic');
  missing.scenario.research = novelty();
  missing.scenario.withheldTools = ['WebSearch'];
  await missing.setScenario();
  const withheld = await missing.executor.dispatchLaunch(
    await missing.executor.prepareLaunch(missing.request, signal()),
    signal()
  );
  assert.equal(withheld.failure, 'unsupported_capability');
  assert.match(String(withheld.detail), /init tool inventory/);
});

test('openai: an item that is an ungranted tool actually used still stops the execution (R3b)', async () => {
  const f = await nativeFixture(roots, 'openai');
  f.scenario.research = novelty();
  f.scenario.ungrantedItem = true;
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(await f.executor.prepareLaunch(f.request, signal()), signal());
  assert.equal(outcome.failure, 'unsupported_capability');
  assert.match(String(outcome.detail), /unexpected item type/);
});

test('anthropic: only a flag this launch uses is required of the harness (R3e)', async () => {
  // A launch that offers `submit` passes neither --disallowedTools nor, for itself, --safe-mode.
  const unused = await nativeFixture(roots, 'anthropic');
  unused.scenario.research = novelty();
  unused.scenario.missingHelpFlags = ['--disallowedTools'];
  await unused.setScenario();
  const outcome = await unused.executor.dispatchLaunch(
    await unused.executor.prepareLaunch(unused.request, signal()),
    signal()
  );
  assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);

  assert(!claudeLaunchFlags(unused.request).includes('--disallowedTools'));

  const used = await nativeFixture(roots, 'anthropic');
  used.scenario.missingHelpFlags = ['--json-schema'];
  await used.setScenario();
  await assert.rejects(
    used.executor.prepareLaunch(used.request, signal()),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.kind === 'unsupported_capability' &&
      /print-mode launch flag --json-schema/.test(String(error.detail))
  );
});

test('a synthetic resolver names only a field key its prompt shows', () => {
  // Server #50 B06L: the first live resolver was never shown the selectable fields. The synthetic one knew
  // the fixture's key regardless, so no test saw it; it is now held to the prompt, as a model is.
  const research = launchOutput('target_resolution');
  const scenario = { research, submissions: [research], toolCalls: 1 };
  const prompt = (input: unknown) => `Current date: 2026-01-01\nTask input (JSON):\n${JSON.stringify(input)}`;
  const key = research.candidate.fields[0].key as string;
  // Shown: the scripted answer stands.
  assert.equal(
    answerFromPrompt(scenario, prompt({ text: 'x', offeredTargets: [], fields: [{ key, label: 'L' }] })),
    null
  );
  // Not shown (the input the service used to send), another key shown, or no task input at all: the answer
  // names a key of its own, and so does what it submits.
  for (const user of [
    prompt({ text: 'x', offeredTargets: [] }),
    prompt({ text: 'x', offeredTargets: [], fields: [{ key: 'another', label: 'Another' }] }),
    'Current date: 2026-01-01',
  ]) {
    const changed = answerFromPrompt(scenario, user) as typeof scenario;
    assert.deepEqual(changed.research.candidate.fields, [{ key: unshownFieldKey, originalLabel: 'Not shown' }]);
    assert.equal(changed.submissions[0], changed.research);
    assert.equal(changed.toolCalls, 1);
  }
  // Other roles, and a resolver answer with no candidate, are not touched.
  assert.equal(answerFromPrompt({ research: launchOutput('novelty') }, prompt({})), null);
  assert.equal(answerFromPrompt({ research: { ...research, candidate: null } }, prompt({})), null);
});

for (const provider of ['anthropic', 'openai'] as Vendor[])
  test(`${provider}: critique copies reference bindings from the actual model prompt`, async () => {
    const f = await nativeFixture(roots, provider, 'critique');
    const target = { resultId: fixtureId(71), snapshotId: fixtureId(72), findingIds: [fixtureId(73)] };
    const request = await launchRequest(
      { ...f.task, critiqueTarget: target },
      launchInstructions(f.profile, { result: { id: target.resultId, snapshotId: fixtureId(74) } }),
      f.request.executionId,
      { selectedFieldKeys: [] }
    );
    const lines = request.user.split('\n');
    // The synthetic model gets identities only from visible text, never the hidden task context.
    const shown = JSON.parse(lines[lines.indexOf('Required critique output references (JSON):') + 1]!);
    const answer = {
      ...outputFixtures().critique,
      resultRevisionId: shown.resultRevisionId,
      snapshotId: shown.snapshotId,
      findings: shown.findingIds.map((findingId: string) => ({
        findingId,
        verdict: 'supports',
        note: 'Synthetic check.',
      })),
    };
    Object.assign(f.scenario, { system: request.system, user: request.user, research: answer, submissions: [answer] });
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.state, 'returned', JSON.stringify({ failure: outcome.failure, detail: outcome.detail }));
  });

async function emptyCommandFixture(
  deadlineMs?: number,
  provider: Vendor = 'openai',
  scratchBytes = 2 * 1024 ** 3,
  paid = false
) {
  return computingFixture(roots, provider, scratchBytes, deadlineMs, undefined, paid);
}

test('#179 W8i: a formalizer session starts with the result’s files staged read-only in .result/', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await emptyCommandFixture();
  const request = await launchRequest(
    f.task,
    launchInstructions(f.profile),
    f.request.executionId,
    { selectedFieldKeys: [] },
    { outputRole: 'formalize' }
  );
  const staged = [
    { relativePath: 'files/solve-1/verify.py', bytes: Buffer.from('print(1)\n') },
    { relativePath: 'files/solve-1/data/small.json', bytes: Buffer.from('[1]\n') },
  ];
  const executor = new SubscriptionExecutor({ ...f.options, verificationSources: [], stagedResultFiles: staged });
  const prepared = await executor.prepareLaunch(request, signal());
  const output = outputFixtures().formalize;
  Object.assign(f.scenario, roleScenario(f.task), {
    system: prepared.request.system,
    user: prepared.request.user,
    research: output,
    submissions: [output],
    execCommands: [{ arguments: { cmd: 'true' }, write: 'Main.lean', writeText: 'example : True := trivial\n' }],
  });
  await f.setScenario();
  const outcome = await executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.failure, null, outcome.detail ?? undefined);
  const scratch = executionScratchDirectory(f.options.root, request.executionId);
  for (const { relativePath, bytes } of staged) {
    const at = path.join(scratch, '.result', ...relativePath.split('/'));
    assert.deepEqual(await fs.readFile(at), bytes);
    assert.equal((await fs.stat(at)).mode & 0o777, 0o400);
  }
});

test('Codex reloads an acknowledged ordinary solve without changing its filesystem argv', {
  skip: !supportsNativeComputation(),
}, async () => {
  for (const changed of [false, true]) {
    const f = await emptyCommandFixture();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const saved = await loadLaunchPrepared(path.dirname(prepared.directory), f.request.executionId);
    assert.ok(saved);
    assert.equal(saved.input, prepared.input);
    Object.assign(f.scenario, roleScenario(f.task), { system: saved.request.system, user: saved.request.user });
    await f.setScenario();
    const key = 'permissions.coldharvest_solve.filesystem';
    const controls = changed
      ? { ...saved.controls, [key]: { ...(saved.controls[key] as object), '<scratch>': 'read' } }
      : saved.controls;
    const bound = { ...saved, controls };
    if (changed) await fs.writeFile(path.join(bound.directory, 'prepared.json'), canonicalTransportJson(bound));
    const outcome = await new SubscriptionExecutor(f.options).dispatchLaunch(bound, signal());
    assert.equal(outcome.state, changed ? 'rejected_before_execution' : 'returned', outcome.detail ?? undefined);
    assert.equal(outcome.failure, changed ? 'unsupported_capability' : null);
    const audit = await f.audit();
    assert.equal(
      audit.some((row) => row.method === 'turn/start'),
      !changed
    );
    if (!changed) {
      const filesystem = JSON.parse(saved.input).nativeControls.find((arg: string) => arg.startsWith(key + '='));
      assert.equal(
        filesystem,
        JSON.parse(prepared.input).nativeControls.find((arg: string) => arg.startsWith(key + '='))
      );
      assert.match(filesystem, /^permissions\.coldharvest_solve\.filesystem=\{"\/" = "read", "<executions>" = "deny"/u);
      const launched = audit.filter((row) => row.kind === 'launch' && row.args?.includes('app-server')).at(-1);
      const liveFilesystem = launched?.args?.find((arg: string) => arg.startsWith(key + '='));
      assert.ok(
        liveFilesystem?.startsWith(
          key + '={"/" = "read", ' + JSON.stringify(path.dirname(prepared.directory)) + ' = "deny"'
        )
      );
    }
  }
});

test('a complete scratch walk remains partial while native teardown is unconfirmed', {
  skip: !supportsNativeComputation(),
}, async (t) => {
  const f = await emptyCommandFixture();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  Object.assign(f.scenario, roleScenario(f.task), {
    system: prepared.request.system,
    user: prepared.request.user,
    execCommands: [{ arguments: { cmd: 'true' }, write: 'kept.txt', writeText: 'observed bytes' }],
  });
  await f.setScenario();
  // Simulate a missing stop confirmation only for the research process; let its actual fixture child exit.
  const getStopped = Object.getOwnPropertyDescriptor(NativeProcess.prototype, 'localProcessStopped')!.get!;
  t.mock.getter(NativeProcess.prototype, 'localProcessStopped', function (this: NativeProcess) {
    const stopped = getStopped.call(this);
    return (this as unknown as { options: { capture?: string } }).options.capture === prepared.directory
      ? false
      : stopped;
  });
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.profile?.control?.localProcess, 'unknown');
  assert.ok(outcome.computation);
  const record = JSON.parse(await fs.readFile(path.join(prepared.directory, 'computation.json'), 'utf8'));
  assert.equal(record.captureIncomplete, true);
  assert.equal(record.fileAccounting.capture.complete, false);
  assert.equal(record.fileAccounting.capture.totalFiles, null);
  assert.ok(record.fileAccounting.capture.enumeratedFiles >= 1);
  assert.ok(record.files.some((file: { path: string }) => file.path.endsWith('kept.txt')));
  assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
});

for (const change of [
  'reloaded solve',
  'reloaded formalization',
  'participant filter',
  'required variable filtered',
  'unknown assignment',
  'missing readback',
]) {
  test('macOS Codex solve neutralizes desktop command variables: ' + change, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async () => {
    const f = await emptyCommandFixture();
    const set = { NODE_REPL_TRUSTED_CODE_PATHS: 'synthetic-private-value' };
    f.scenario.shellEnvironmentMerge = { set };
    f.scenario.codexVersion = '0.172.0';
    await f.setScenario();
    const formalize = change === 'reloaded formalization';
    const request = formalize
      ? await launchRequest(
          f.task,
          launchInstructions(f.profile),
          f.request.executionId,
          { selectedFieldKeys: [] },
          { outputRole: 'formalize' }
        )
      : f.request;
    const prepared = await f.executor.prepareLaunch(request, signal());
    assert.deepEqual(prepared.controls['shell_environment_policy.set'], {
      NODE_DISABLE_COMPILE_CACHE: '1',
      BROWSER_USE_AVAILABLE_BACKENDS: '',
      NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S: '',
      NODE_REPL_TRUSTED_CODE_PATHS: '',
    });
    assert.equal(prepared.controls['shell_environment_policy.include_only'], undefined);
    assert.ok(!prepared.input.includes('synthetic-private-value'));
    Object.assign(f.scenario, roleScenario(f.task), {
      system: prepared.request.system,
      user: prepared.request.user,
      codexVersion: '0.173.0',
      shellEnvironmentMerge: {
        set: { ...set, ...(change === 'unknown assignment' && { APPLE_OTHER_SETTING: 'synthetic' }) },
        ...(change === 'participant filter' && {
          include_only: ['NODE_DISABLE_COMPILE_CACHE', 'COLDHARVEST_BUDGET_STATUS'],
        }),
        ...(change === 'required variable filtered' && { include_only: ['HOME'] }),
      },
      ...(change === 'missing readback' && {
        missingControls: ['shell_environment_policy.set.NODE_REPL_TRUSTED_CODE_PATHS'],
      }),
    });
    if (formalize) {
      const output = outputFixtures().formalize;
      f.scenario.research = output;
      f.scenario.submissions = [output];
      f.scenario.execCommands = [
        { arguments: { cmd: 'true' }, write: 'Main.lean', writeText: 'example : True := trivial\n' },
      ];
    }
    await f.setScenario();
    const resumed = await loadLaunchPrepared(path.dirname(prepared.directory), request.executionId);
    assert.ok(resumed);
    assert.equal(resumed.input, prepared.input);
    assert.equal(resumed.inputSha256, prepared.inputSha256);
    const outcome = await new SubscriptionExecutor(f.options).dispatchLaunch(resumed, signal());
    if (change.startsWith('reloaded') || change === 'participant filter') {
      assert.equal(outcome.failure, null, outcome.detail);
      assert.equal(outcome.state, 'returned');
    } else {
      assert.equal(outcome.failure, 'unsupported_capability');
      assert.match(outcome.detail ?? '', /shell_environment_policy/);
      assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
      assert.ok(!(await f.audit()).some((row) => row.method === 'turn/start'));
    }
  });
}

for (const [provider, stop] of [
  ['openai', 'deadline'],
  ['anthropic', 'deadline'],
  ['openai', 'probe'],
  ['openai', 'cancel'],
] as const) {
  test('macOS records the readiness stop during a running probe: ' + provider + ' ' + stop, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    const f = await emptyCommandFixture(undefined, provider);
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    if (stop === 'deadline') f.scenario.mode = 'version_hang';
    else f.scenario.stallReadback = true;
    await f.setScenario();
    const caller = new AbortController();
    const executor = new SubscriptionExecutor({ ...f.options, timeoutMs: stop === 'deadline' ? 5000 : 60000 });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const run = executor.dispatchLaunch(prepared, caller.signal);
    let outcome;
    const guard = AbortSignal.timeout(20000);
    try {
      const waiting = stop === 'deadline' ? 'version_wait' : 'readback_wait';
      while (!(await f.audit()).some((row) => row.kind === waiting)) await delay(20, undefined, { signal: guard });
      if (stop === 'cancel') caller.abort();
      else t.mock.timers.tick(stop === 'deadline' ? 5001 : 15001);
      const timeout = new Promise<never>((_, reject) =>
        guard.addEventListener('abort', () => reject(new Error('readiness did not stop')), { once: true })
      );
      outcome = await Promise.race([run, timeout]);
    } finally {
      t.mock.timers.reset();
      caller.abort();
      await run;
    }
    assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
    if (stop === 'deadline') {
      assert.equal(outcome.failure, 'timeout');
      assert.equal(outcome.profile?.termination, 'task_timeout');
      assert.equal(outcome.profile?.control?.localStop, 'deadline');
    } else if (stop === 'cancel') {
      assert.equal(outcome.failure, 'cancelled');
      assert.equal(outcome.profile?.control?.localStop, 'cancelled');
    } else {
      assert.equal(outcome.failure, 'unsupported_capability');
      assert.match(outcome.detail ?? '', /command environment readback .*probe timed out/);
    }
  });
}

for (const [provider, late] of [
  ['anthropic', false],
  ['openai', false],
  ['anthropic', true],
  ['openai', true],
] as const)
  test('macOS saves an unsubmitted receipt for interruption at the readiness handoff: ' + provider + ' late=' + late, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    const f = await emptyCommandFixture(undefined, provider);
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const caller = new AbortController();
    const check = ProfileBudget.prototype.checkReadiness;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.method(
      ProfileBudget.prototype,
      'checkReadiness',
      async function (this: ProfileBudget, ...args: Parameters<typeof check>) {
        await check.apply(this, args);
        queueMicrotask(() => {
          t.mock.timers.setTime(args[1] + (late ? 1 : -1));
          caller.abort();
          t.mock.timers.setTime(args[1] + 1);
        });
      }
    );
    const outcome = await f.executor.dispatchLaunch(prepared, caller.signal);
    assert.equal(outcome.failure, late ? 'timeout' : 'cancelled');
    assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
    assert.equal(outcome.profile?.control?.localStop, late ? 'deadline' : 'cancelled');
    assert.equal(outcome.profile?.termination, late ? 'task_timeout' : null);
    assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
    assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
  });

for (const [provider, late] of [
  ['anthropic', false],
  ['openai', false],
  ['anthropic', true],
  ['openai', true],
] as const)
  test('native noncomputing handoff records the interrupt time: ' + provider + ' late=' + late, async (t) => {
    const f = await nativeFixture(roots, provider, 'scout');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const caller = new AbortController();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const stopped = NativeProcess.prototype.requireProbeStopped;
    t.mock.method(NativeProcess.prototype, 'requireProbeStopped', function (this: NativeProcess) {
      stopped.call(this);
      // The last offline check has finished and its process no longer handles aborts.
      if (this.stdout.includes(provider === 'openai' ? 'skip_host_skill_discovery' : '"loggedIn":true')) {
        const deadline = Date.now() + 10000;
        t.mock.timers.setTime(deadline + (late ? 1 : -1));
        caller.abort();
        t.mock.timers.setTime(deadline + 1);
      }
    });
    const outcome = await f.executor.dispatchLaunch(prepared, caller.signal);
    assert.ok(caller.signal.aborted);
    assert.equal(outcome.failure, late ? 'timeout' : 'cancelled');
    assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
    assert.equal(outcome.profile?.control?.localStop, late ? 'deadline' : 'cancelled');
    assert.equal(outcome.profile?.termination, late ? 'task_timeout' : null);
    assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
  });

for (const provider of ['openai', 'anthropic'] as const)
  test(provider + ': the profile deadline stops a stalled noncomputing readiness probe', async (t) => {
    const f = await nativeFixture(roots, provider, 'scout');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    f.scenario.mode = 'version_hang';
    await f.setScenario();
    const caller = new AbortController();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const run = f.executor.dispatchLaunch(prepared, caller.signal);
    const wait = new AbortController();
    const guard = AbortSignal.any([AbortSignal.timeout(15000), wait.signal]);
    try {
      while (!(await f.audit()).some((row) => row.kind === 'version_wait'))
        await delay(10, undefined, { signal: guard });
      t.mock.timers.tick(10001);
      const stopped = await Promise.race([
        run,
        delay(15000, undefined, { signal: guard }).then(() => assert.fail('The probe did not stop.')),
      ]);
      assert.equal(stopped.failure, 'timeout');
      assert.equal(stopped.profile?.termination, 'task_timeout');
      assert.equal(stopped.profile?.elapsedMs, 10000);
      assert.equal(stopped.profile?.control?.localStop, 'deadline');
      assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
      assert.deepEqual(await f.executor.recoverLaunch(prepared), stopped);
    } finally {
      wait.abort();
      caller.abort();
      t.mock.timers.reset();
      await run;
    }
  });

for (const provider of ['openai', 'anthropic'] as const)
  test(provider + ': a readiness transport stop survives a drain past the deadline', async (t) => {
    const f = await nativeFixture(roots, provider, 'scout');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const begin = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: begin });
    const stopped = NativeProcess.prototype.requireProbeStopped;
    t.mock.method(NativeProcess.prototype, 'requireProbeStopped', function (this: NativeProcess) {
      stopped.call(this);
      if (!this.stdout.includes(provider === 'openai' ? 'codex-cli' : 'Claude Code')) return;
      const transport = new ProviderError('transport');
      t.mock.timers.setTime(begin + 10001);
      throw transport;
    });
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, 'transport');
    assert.equal(outcome.profile?.control?.localStop, 'transport');
    assert.equal(outcome.profile?.termination, null);
    assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
    assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
  });

for (const late of [false, true])
  test('Codex keeps the first pre-turn cancellation or deadline through drain: late=' + late, async (t) => {
    const f = await nativeFixture(roots, 'openai', 'scout');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    f.scenario.stallInitialize = true;
    await f.setScenario();
    const caller = new AbortController();
    const begin = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: begin });
    const run = f.executor.dispatchLaunch(prepared, caller.signal);
    try {
      const guard = AbortSignal.timeout(15000);
      while (!(await f.audit()).some((row) => row.kind === 'initialize_wait'))
        await delay(10, undefined, { signal: guard });
      t.mock.timers.setTime(begin + (late ? 10001 : 9999));
      caller.abort();
      t.mock.timers.tick(2);
    } finally {
      caller.abort();
      t.mock.timers.reset();
    }
    const outcome = await run;
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, late ? 'timeout' : 'cancelled');
    assert.equal(outcome.profile?.control?.localStop, late ? 'deadline' : 'cancelled');
    assert.equal(outcome.profile?.control?.localProcess, 'stopped');
    assert.equal(outcome.profile?.termination, late ? 'task_timeout' : null);
    assert.ok(!(await f.audit()).some((row) => row.method === 'turn/start'));
    assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
  });

for (const late of [false, true])
  test('Claude checks the absolute deadline at the final prompt boundary: late=' + late, async (t) => {
    const f = await nativeFixture(roots, 'anthropic', 'scout');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    Object.assign(f.scenario, roleScenario(f.task), { system: prepared.request.system, user: prepared.request.user });
    await f.setScenario();
    const durable = Promise.withResolvers<void>();
    const begin = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: begin });
    const run = f.executor.dispatchLaunch(prepared, signal(), async (event) => {
      if (event.kind === 'harness') await durable.promise;
    });
    try {
      const guard = AbortSignal.timeout(15000);
      while (!(await f.audit()).some((row) => row.kind === 'launch' && row.args?.includes('--session-id')))
        await delay(10, undefined, { signal: guard });
      t.mock.timers.setTime(begin + (late ? 10001 : 9999));
    } finally {
      durable.resolve();
    }
    const outcome = await run;
    assert.equal(outcome.failure, late ? 'timeout' : null, outcome.detail ?? undefined);
    assert.equal(outcome.profile?.termination, late ? 'task_timeout' : null);
    assert.equal(
      (await f.audit()).some((row) => row.kind === 'dispatch'),
      !late
    );
    assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
  });

test('Codex checks the final prompt deadline after serializing the turn', async (t) => {
  const f = await nativeFixture(roots, 'openai', 'scout');
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  Object.assign(f.scenario, roleScenario(f.task), { system: prepared.request.system, user: prepared.request.user });
  await f.setScenario();
  const begin = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: begin });
  const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (...args: Parameters<typeof stringify>) => {
    const line = stringify(...args);
    if (args[0]?.method === 'turn/start') t.mock.timers.setTime(begin + f.profile.limits.deadlineMs);
    return line;
  });
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.failure, 'timeout', outcome.detail ?? undefined);
  assert.equal(outcome.profile?.termination, 'task_timeout');
  assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
  assert.ok(!(await f.audit()).some((row) => row.method === 'turn/start'));
  assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
});

// #192: a host that cannot start the computation sandbox (one that refuses bubblewrap's network namespace, such as a
// Docker container or a hosted agent's) runs the solve without computation. The service's pinned profile, and its digest, stay as they were.
test('a solve built without computation keeps the pinned profile digest and drops only the computation', async () => {
  const f = await computingFixture(roots, 'openai');
  const instructions = launchInstructions(f.profile);
  const build = (resolved = {}, contractRevision?: 'go-v2.59' | 'go-v2.60') =>
    launchRequest(
      f.task,
      instructions,
      f.request.executionId,
      { selectedFieldKeys: ['synthetic-field'], ...(contractRevision && { contractRevision }) },
      resolved
    );
  const on = await build();
  const off = await build({ computationOff: 'sandbox_unavailable' });
  assert.ok(on.task.profile.computation);
  assert.equal(off.task.profile.computation, null);
  assert.equal(off.task.launch.computationOff, 'sandbox_unavailable');
  assert.equal(on.task.launch.computationOff, undefined);
  assert.equal(off.task.launch.profileSha256, on.task.launch.profileSha256);
  assert.deepEqual([on.task.launch.outputRole, off.task.launch.outputRole], ['compact_solve', 'inline_solve']);
  assert.ok(on.system.includes(diagnosticInstruction));
  assert.ok(!off.system.includes(diagnosticInstruction));
  // The budget it is told is its own, without the sandbox's commands, scratch space or files.
  const inline = budgetInstructions({ ...executionProfileSchema.parse(f.task.profile), computation: null });
  assert.notEqual(inline, instructions.budget);
  assert.deepEqual(
    [on.system.includes(instructions.budget), off.system.includes(instructions.budget), off.system.includes(inline)],
    [true, false, true]
  );
  assert.equal(off.user, on.user);
  assert.deepEqual({ ...off.task.profile, computation: on.task.profile.computation }, on.task.profile);
  launchRequestSchema.parse(off);
  // go-v2.60: only a plan at that revision or later lets the observation report it; an older one still runs without.
  const [older, newer] = await Promise.all([
    build({ computationOff: 'sandbox_unavailable' }, 'go-v2.59'),
    build({ computationOff: 'sandbox_unavailable' }, 'go-v2.60'),
  ]);
  assert.deepEqual(
    [older.task.launch.computationOff, older.task.launch.reportComputationOff, older.task.profile.computation],
    ['sandbox_unavailable', undefined, null]
  );
  assert.deepEqual(
    [newer.task.launch.computationOff, newer.task.launch.reportComputationOff],
    ['sandbox_unavailable', true]
  );
  assert.equal((await build({}, 'go-v2.60')).task.launch.reportComputationOff, undefined);
  // Nothing else can be built without computation: a profile with none is unchanged.
  const g = await nativeFixture(roots, 'openai', 'novelty');
  const plain = await launchRequest(g.task, launchInstructions(g.profile), g.request.executionId, {
    selectedFieldKeys: ['synthetic-field'],
  });
  assert.deepEqual(
    await launchRequest(
      g.task,
      launchInstructions(g.profile),
      g.request.executionId,
      { selectedFieldKeys: ['synthetic-field'] },
      { computationOff: 'sandbox_unavailable' }
    ),
    plain
  );
});

test('Codex: a refused network namespace makes the solve sandbox unavailable; the solve then prepares without it', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await emptyCommandFixture();
  f.scenario.sandboxMode = 'namespace_refused';
  await f.setScenario();
  // The solve's own preparation fails on such a host.
  await assert.rejects(f.executor.prepareLaunch(f.request, signal()), /native sandbox startup \(codex sandbox\)/);
  const answer = await f.executor.solveSandbox(f.request, signal());
  assert.deepEqual(answer, {
    available: false,
    detail: 'Codex 0.164.0: missing or mismatched native sandbox startup (codex sandbox)',
  });
  const probes = (await f.audit()).filter((row) => row.kind === 'sandbox').length;
  // One answer per provider: a second solve lane does not probe again.
  assert.deepEqual(await f.executor.solveSandbox(f.request, signal()), answer);
  assert.equal((await f.audit()).filter((row) => row.kind === 'sandbox').length, probes);
  // The failed preparation above left its computing request, as an earlier client's did on such a host before it
  // checked the sandbox. Resumed, the same execution prepares without computation in its place; another task's request
  // never replaces it.
  const pending = path.join(f.root, 'executions', f.request.executionId, 'request.pending.json');
  assert.equal(JSON.parse(await fs.readFile(pending, 'utf8')).task.launch.computationOff, undefined);
  const fallback = (task: typeof f.task) =>
    launchRequest(
      task,
      launchInstructions(f.profile),
      f.request.executionId,
      { selectedFieldKeys: ['synthetic-field'] },
      { computationOff: 'sandbox_unavailable' }
    );
  await assert.rejects(
    f.executor.prepareLaunch(await fallback({ ...f.task, id: randomUUID() }), signal()),
    (error: unknown) => error instanceof ProviderError && error.kind === 'storage'
  );
  const off = await fallback(f.task);
  // A replacement cut off part-way (the instructions replaced, the request not yet) is finished.
  const system = path.join(path.dirname(pending), 'system.txt');
  await fs.unlink(system);
  await fs.writeFile(system, off.system, { mode: 0o600 });
  const prepared = await f.executor.prepareLaunch(off, signal());
  assert.equal(JSON.parse(await fs.readFile(pending, 'utf8')).task.launch.computationOff, 'sandbox_unavailable');
  assert.equal(prepared.request.task.launch.computationOff, 'sandbox_unavailable');
  assert.equal(prepared.request.task.profile.computation, null);
  // The solve keeps Codex's own read-only sandbox; nothing names the computation permission profile.
  assert.doesNotMatch(prepared.input, /coldharvest_solve|danger-full-access/);
  assert.equal((await f.audit()).filter((row) => row.kind === 'sandbox').length, probes);
  const saved = await loadLaunchPrepared(path.dirname(prepared.directory), off.executionId);
  assert.equal(saved?.request.task.launch.computationOff, 'sandbox_unavailable');
});

for (const mode of ['network', 'unconfined'] as const)
  test(`Codex: a sandbox that starts but does not confine (${mode}) still fails closed`, {
    skip: !supportsNativeComputation(),
  }, async () => {
    const f = await emptyCommandFixture();
    f.scenario.sandboxMode = mode;
    await f.setScenario();
    await assert.rejects(
      f.executor.solveSandbox(f.request, signal()),
      (error: unknown) => error instanceof ProviderError && !(error instanceof SandboxUnavailableError)
    );
    // A thrown readiness failure is not remembered: the next lane checks again.
    f.scenario.sandboxMode = undefined;
    await f.setScenario();
    assert.deepEqual(await f.executor.solveSandbox(f.request, signal()), { available: true });
  });

test('Claude: missing sandbox prerequisites make the solve sandbox unavailable', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await emptyCommandFixture(undefined, 'anthropic');
  f.scenario.sandboxMode = 'unavailable';
  await f.setScenario();
  const answer = await f.executor.solveSandbox(f.request, signal());
  assert.equal(answer.available, false);
  assert.match(answer.available ? '' : answer.detail, /native sandbox prerequisites \(sandbox\.failIfUnavailable\)$/);
});

test('Codex: only a named host refusal makes the solve sandbox unavailable; any other startup failure fails closed', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await emptyCommandFixture();
  // A configuration error is not a host that cannot sandbox: the solve must not quietly lose its computation.
  f.scenario.sandboxMode = 'startup_error';
  await f.setScenario();
  await assert.rejects(
    f.executor.solveSandbox(f.request, signal()),
    (error: unknown) =>
      error instanceof ProviderError &&
      !(error instanceof SandboxUnavailableError) &&
      error.kind === 'unsupported_capability' &&
      /native sandbox startup \(codex sandbox\)$/.test(error.detail ?? '')
  );
  // AppArmor's refusal of the uid map (Ubuntu 24.04) is named, and is.
  f.scenario.sandboxMode = 'startup_failure';
  await f.setScenario();
  assert.deepEqual(await f.executor.solveSandbox(f.request, signal()), {
    available: false,
    detail: 'Codex 0.164.0: missing or mismatched native sandbox startup (codex sandbox)',
  });
});

test('Claude: an error that does not name the sandbox prerequisites fails closed; the named one in the result counts', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await emptyCommandFixture(undefined, 'anthropic');
  f.scenario.sandboxMode = 'execution_error';
  await f.setScenario();
  await assert.rejects(
    f.executor.solveSandbox(f.request, signal()),
    (error: unknown) => error instanceof ProviderError && !(error instanceof SandboxUnavailableError)
  );
  f.scenario.sandboxMode = 'unavailable_result';
  await f.setScenario();
  const answer = await f.executor.solveSandbox(f.request, signal());
  assert.equal(answer.available, false);
  assert.match(answer.available ? '' : answer.detail, /native sandbox prerequisites \(sandbox\.failIfUnavailable\)$/);
});

test('a Claude solve whose binary disappears after the sandbox check saves a pre-spawn rejection', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await emptyCommandFixture(undefined, 'anthropic');
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  f.scenario.sandboxMode = 'remove_fixture_binary';
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
  assert.equal(outcome.failure, 'missing_binary');
  assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
  assert.ok(!(await f.audit()).some((event) => event.kind === 'dispatch'));
});

for (const mode of ['additional_directory', 'active_mismatch', 'active_stale', 'active_unsettled'])
  test('macOS refuses a changed effective Claude sandbox policy before provider submission: ' + mode, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async () => {
    const f = await emptyCommandFixture(undefined, 'anthropic');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const flags = JSON.parse(prepared.input).nativeControls;
    assert.equal(flags[flags.indexOf('--input-format') + 1], 'stream-json');
    f.scenario.sandboxMode = mode;
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
    assert.match(outcome.detail ?? '', /^Claude Code [^:]+: missing or mismatched effective Claude sandbox policy$/);
    assert.equal(outcome.identity.sessionId, null);
    const capture = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    assert.equal(capture, '');
    assert.ok(!(await f.audit()).some((event) => event.kind === 'dispatch'));
  });

for (const late of [false, true])
  test('macOS records the stop during the active Claude policy check: late=' + late, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    const f = await emptyCommandFixture(undefined, 'anthropic');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    f.scenario.sandboxMode = 'wait_for_interrupt';
    await f.setScenario();
    const controller = new AbortController();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const run = f.executor.dispatchLaunch(prepared, controller.signal);
    try {
      const guard = AbortSignal.timeout(20000);
      while (!(await f.audit()).some((row) => row.kind === 'awaiting_policy'))
        await delay(20, undefined, { signal: guard });
      if (late) t.mock.timers.setTime(Date.now() + 10001);
      else t.mock.timers.tick(9999);
      controller.abort();
      if (!late) t.mock.timers.tick(2);
    } finally {
      controller.abort();
      t.mock.timers.reset();
      await run;
    }
    const outcome = await run;
    assert.equal(outcome.failure, late ? 'timeout' : 'cancelled');
    assert.equal(outcome.profile?.control?.localStop, late ? 'deadline' : 'cancelled');
    assert.equal(outcome.profile?.termination, late ? 'task_timeout' : null);
    assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
    assert.equal(outcome.identity.sessionId, null);
    assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
  });

for (const interrupt of [false, true])
  test('macOS rechecks the Claude deadline after opening the solve capture: interrupt=' + interrupt, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    const f = await emptyCommandFixture(undefined, 'anthropic');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const caller = new AbortController();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const begin = NativeProcess.prototype.beginCapture;
    t.mock.method(NativeProcess.prototype, 'beginCapture', async function (this: NativeProcess) {
      await begin.call(this);
      if (interrupt) caller.abort();
      t.mock.timers.setTime(Date.now() + 10001);
    });
    const outcome = await f.executor.dispatchLaunch(prepared, caller.signal);
    assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
    assert.equal(outcome.failure, interrupt ? 'cancelled' : 'timeout');
    assert.equal(outcome.profile?.termination, interrupt ? null : 'task_timeout');
    assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
  });

test('macOS rechecks the Claude deadline after serializing the solve prompt', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const f = await emptyCommandFixture(undefined, 'anthropic');
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const frame = ClaudePolicyCheck.prototype.userFrame;
  t.mock.method(ClaudePolicyCheck.prototype, 'userFrame', function (this: ClaudePolicyCheck, user: string) {
    const prompt = frame.call(this, user);
    t.mock.timers.setTime(Date.now() + 10001);
    return prompt;
  });
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
  assert.equal(outcome.failure, 'timeout');
  assert.equal(outcome.profile?.termination, 'task_timeout');
  assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
});

for (const job of ['research', 'readiness'])
  test('macOS preserves the Claude runtime when its stop receipt is unreadable for ' + job, {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  }, async (t) => {
    const f = await emptyCommandFixture(undefined, 'anthropic');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    assert.equal(await executionMayHaveStarted(prepared.directory), false);
    const readFile = filesystem.readFile;
    let probeReceipts = 0;
    const stub = t.mock.method(filesystem, 'readFile', (...args: Parameters<typeof readFile>) => {
      const filename = String(args[0]);
      const probe = filename.endsWith('.stopped') && path.basename(path.dirname(filename)).startsWith('probe-');
      if (
        job === 'readiness'
          ? probe && ++probeReceipts === 3
          : filename.startsWith(path.join(prepared.directory, 'macos-job-'))
      )
        return Promise.reject(Object.assign(new Error('temporary receipt read failure'), { code: 'EIO' }));
      return readFile(...args);
    });
    syncBuiltinESMExports();
    try {
      const outcome = await f.executor.dispatchLaunch(prepared, signal());
      assert.equal(outcome.profile?.control?.localProcess, 'unknown');
      if (job === 'readiness') assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
    const { runtime } = JSON.parse(await fs.readFile(path.join(prepared.directory, 'sandbox.json'), 'utf8'));
    assert.ok((await fs.lstat(runtime)).isDirectory());
    t.after(() => fs.rm(runtime, { recursive: true, force: true }));
    await assert.rejects(fs.stat(path.join(prepared.directory, 'runtime')), { code: 'ENOENT' });
  });

test('macOS refuses Codex preparation if the metadata app-server has an unconfirmed stop', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async (t) => {
  const f = await emptyCommandFixture();
  const readFile = filesystem.readFile;
  let receipts = 0;
  const stub = t.mock.method(filesystem, 'readFile', (...args: Parameters<typeof readFile>) => {
    if (String(args[0]).endsWith('.stopped') && ++receipts === 2)
      return Promise.reject(Object.assign(new Error('unreadable metadata stop receipt'), { code: 'EIO' }));
    return readFile(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.executor.prepareLaunch(f.request, signal()), { kind: 'transport' });
    assert.equal(receipts, 2);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a native solve with exhausted scratch is refused before a provider turn and keeps the reason on resume', async () => {
  const f = await emptyCommandFixture();
  const stop = { reason: 'host_reserve' as const, root: 'research' as const, observed: 5, bound: 10 };
  const executor = new SubscriptionExecutor({
    ...f.options,
    reserveSpace: async () => {
      throw new ScratchAdmissionError(stop);
    },
  });
  const prepared = await executor.prepareLaunch(f.request, signal());
  const outcome = await executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.profile?.providerSubmission, 'not_submitted');
  assert.deepEqual(outcome.launch?.capacityStop, stop);
  assert.deepEqual((await executor.recoverLaunch(prepared))?.launch?.capacityStop, stop);
});

test('a local scratch overrun first observed at teardown is a computation stop on the durable receipt', async () => {
  const f = await emptyCommandFixture();
  const stop = { reason: 'volume_allowance' as const, root: 'research' as const, bound: 8, observed: 9 };
  const executor = new SubscriptionExecutor({
    ...f.options,
    reserveSpace: async () => ({
      workspaceAllowance: 8,
      runtimeAllowance: undefined,
      sharedRuntime: false,
      check: async (_observed, finalCapture) => (finalCapture ? stop : undefined),
      release: async () => {},
    }),
  });
  const prepared = await executor.prepareLaunch(f.request, signal());
  Object.assign(f.scenario, roleScenario(f.task), { system: prepared.request.system, user: prepared.request.user });
  await f.setScenario();
  const outcome = await executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.failure, 'computation_budget');
  assert.equal(outcome.launch?.submitted, true);
  assert.deepEqual((await executor.recoverLaunch(prepared))?.launch?.capacityStop, stop);
});

for (const reason of ['cleanup_unconfirmed', 'hard_limit'] as const)
  test(`a diagnostic ${reason} request stops the native solve and survives recovery`, async () => {
    const f = await emptyCommandFixture(undefined, 'anthropic');
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    Object.assign(f.scenario, roleScenario(f.task), { system: prepared.request.system, user: prepared.request.user });
    f.scenario.bashCommands = [{ requestDiagnosticStop: reason }];
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.failure, 'computation_budget');
    assert.equal(outcome.launch?.diagnosticStop, reason);
    assert.equal((await f.executor.recoverLaunch(prepared))?.launch?.diagnosticStop, reason);
  });

test('a final diagnostic marker read error preserves the accepted submission receipt', {
  skip: !supportsNativeComputation() || process.getuid?.() === 0,
}, async () => {
  const f = await emptyCommandFixture(undefined, 'anthropic');
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  Object.assign(f.scenario, roleScenario(f.task), {
    system: prepared.request.system,
    user: prepared.request.user,
    unreadableWorkspaceAfterSubmit: true,
  });
  await f.setScenario();
  try {
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.failure, 'storage');
    assert.ok(outcome.computation?.recordSha256);
    // The compact output's files became unreadable. Keep its original accepted submit and the storage receipt.
    const calls = (await fs.readFile(path.join(prepared.directory, 'submissions.ndjson'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.filter((call) => call.accepted).length, 1);
    assert.deepEqual(await f.executor.recoverLaunch(prepared), outcome);
  } finally {
    await fs.chmod(path.join(prepared.directory, '..', '..', 'scratch', prepared.request.executionId), 0o700);
  }
});

test('native solve preparation and resume preserve the pinned scratch and retention independently', async () => {
  for (const scratchBytes of [2 * 1024 ** 3, 8 * 1024 ** 3]) {
    const f = await emptyCommandFixture(undefined, 'openai', scratchBytes);
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    assert.match(prepared.request.system, /diagnostic\.json.*workspaceAllowance and runtimeAllowance/);
    assert.match(prepared.request.system, /diagnostic\.py.*OUTPUT -- COMMAND/);
    const resumed = await loadLaunchPrepared(path.dirname(prepared.directory), prepared.request.executionId);
    assert.equal(resumed?.request.task.profile.computation?.limits.scratchBytes, scratchBytes);
    assert.equal(resumed?.request.task.profile.computation?.limits.retainedBytes, 2 * 1024 ** 3);
    assert.equal(resumed?.inputSha256, prepared.inputSha256);
  }
});

for (const order of ['before', 'after_raw'] as const)
  test(`openai: valid empty scripts use bound native invocation text (${order}), without duplicate counts`, {
    skip: !supportsNativeComputation(),
  }, async () => {
    const f = await emptyCommandFixture();
    Object.assign(f.scenario, roleScenario(f.task), {
      repeatCalls: true,
      execCommands: [
        ...Array.from({ length: 17 }, () => ({
          arguments: { cmd: '' },
          nativeCommand: "/bin/bash -c ''",
          companion: order,
          output: '',
        })),
        { arguments: { cmd: 'true' }, output: '' },
        { arguments: { cmd: 'printf synthetic' }, write: 'notes.txt', output: 'synthetic' },
      ],
    });
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    // Computation preparation adds its runtime instructions; the emulator reads the actual prepared input.
    Object.assign(f.scenario, { system: prepared.request.system, user: prepared.request.user });
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(
      outcome.failure,
      null,
      JSON.stringify({
        detail: outcome.detail,
        identity: outcome.identity,
        audit: (await f.audit()).map((row) => ({ kind: row.kind, method: row.method })),
      })
    );
    assert.equal(outcome.state, 'returned');
    const record = JSON.parse(await fs.readFile(`${prepared.directory}/computation.json`, 'utf8'));
    assert.equal(record.commands.length, 19);
    assert.equal(record.unrepresentableCommands, false);
    assert.equal(record.commands[0].command, "/bin/bash -c ''");
    assert.equal(record.commands[0].commandBytes, Buffer.byteLength("/bin/bash -c ''"));
    assert.equal(outcome.profile!.computation!.commands, 19);
  });

for (const [name, first] of [
  ['missing native invocation', { arguments: { cmd: '' }, output: '' }],
  ['empty native invocation', { arguments: { cmd: '' }, nativeCommand: '', companion: 'after_raw', output: '' }],
  [
    'malformed arguments with native text',
    {
      arguments: { command_missing: true },
      nativeCommand: "/bin/bash -c ''",
      companion: 'after_raw',
      output: 'invalid tool arguments',
    },
  ],
] as const)
  test(`openai: ${name} stays a private capture gap`, { skip: !supportsNativeComputation() }, async () => {
    const f = await emptyCommandFixture();
    Object.assign(f.scenario, roleScenario(f.task), {
      execCommands: [first, { arguments: { cmd: 'true' }, write: 'notes.txt' }],
    });
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    Object.assign(f.scenario, { system: prepared.request.system, user: prepared.request.user });
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.failure, 'storage');
    assert(outcome.research);
    const record = JSON.parse(await fs.readFile(`${prepared.directory}/computation.json`, 'utf8'));
    assert.equal(record.unrepresentableCommands, true);
    assert.equal(record.commands[0].commandBytes, 0);
  });

test('openai: an unresolved empty call at cutoff remains a private gap with its produced file', {
  skip: !supportsNativeComputation(),
  timeout: 20000,
}, async () => {
  const f = await emptyCommandFixture(5000);
  Object.assign(f.scenario, roleScenario(f.task), {
    mode: 'exec_hang',
    execCommands: [{ arguments: { cmd: '' }, write: 'notes.txt' }],
  });
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  Object.assign(f.scenario, { system: prepared.request.system, user: prepared.request.user });
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.failure, 'timeout');
  const record = JSON.parse(await fs.readFile(`${prepared.directory}/computation.json`, 'utf8'));
  assert.equal(record.unrepresentableCommands, true);
  assert.equal(record.commands.length, 1);
  assert.equal(record.commands[0].commandBytes, 0);
  assert(record.files.some((file: any) => file.path.endsWith('notes.txt')));
});

test('openai: a repeated command ID with a conflicting tool kind remains invalid output', {
  skip: !supportsNativeComputation(),
}, async () => {
  const f = await emptyCommandFixture();
  Object.assign(f.scenario, roleScenario(f.task), {
    execCommands: [{ arguments: { cmd: 'true' }, conflictingRepeat: true }],
  });
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  Object.assign(f.scenario, { system: prepared.request.system, user: prepared.request.user });
  await f.setScenario();
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.failure, 'invalid_output');
});

for (const provider of ['anthropic', 'openai'] as Vendor[])
  test(`${provider}: a resolver corrects the shown catalog standard/date in the same native session`, async () => {
    const f = await nativeFixture(roots, provider, 'target_resolution');
    const { card, output } = catalogResolution();
    const request = await launchRequest(
      f.task,
      launchInstructions(f.task.profile, { offeredTargets: [card] }),
      f.request.executionId,
      { selectedFieldKeys: ['synthetic-field'] }
    );
    const bad = structuredClone(output);
    bad.candidate.successStandard = 'SYNTHETIC wrong standard';
    bad.candidate.documentedStatus.asOf.value = '2025';
    Object.assign(f.scenario, roleScenario(f.task), {
      system: request.system,
      user: request.user,
      research: output,
      submissions: [bad, output],
    });
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(request, signal());
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.deepEqual([outcome.state, outcome.failure], ['returned', null]);
    assert.deepEqual(outcome.research?.output, output);
    assert.deepEqual(outcome.launch?.submissions, { calls: 2, accepted: 1, rejected: 1 });
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.deepEqual([observation.requests, observation.repairTurns, observation.harnessRetries], [1, 0, 0]);
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverLaunch(prepared), outcome);
  });

for (const provider of ['openai', 'anthropic'] as Vendor[])
  test(`${provider}: a compact solve that never wrote its declared file is refused and retained`, {
    skip: !supportsNativeComputation(),
  }, async () => {
    const f = await emptyCommandFixture(undefined, provider);
    const scenario = roleScenario(f.task);
    Object.assign(f.scenario, scenario, { bashCommands: [], execCommands: [] });
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    Object.assign(f.scenario, { system: prepared.request.system, user: prepared.request.user });
    await f.setScenario();
    const outcome = await f.executor.dispatchLaunch(prepared, signal());
    assert.equal(outcome.failure, 'invalid_output');
    assert.equal(outcome.research, null);
    assert.deepEqual(outcome.launch?.issues, [{ path: 'files', rule: 'compact_paths' }]);
    assert.equal(outcome.launch?.outputCaptured, true);
    const record = JSON.parse(await fs.readFile(`${prepared.directory}/computation.json`, 'utf8'));
    assert.equal(record.commands.length, 0);
    assert.equal(record.unrepresentableCommands, false);
    assert(
      !record.files.some(
        (file: { relativePath?: string; path?: string }) => (file.relativePath ?? file.path) === 'notes.txt'
      )
    );
    assert.deepEqual(JSON.parse(await fs.readFile(`${prepared.directory}/refused.json`, 'utf8')), scenario.research);
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverLaunch(prepared), outcome);
    const settlement = launchSettlement(outcome, {
      executionId: fixtureId(8),
      clientExecutionId: f.request.executionId,
      dispatchAuditSha256: '0'.repeat(64),
      evidenceArtifactIds: [],
    });
    assert.equal(settlement.state, 'failed');
    assert.equal(settlement.cause, 'output_contract');
  });

test('a returned answer with a search left without its result prices no search fee in its delivered estimate (#67 H07)', async () => {
  const { writeUsageReport } = await import('./helpers/launch-native.mts');
  const f = await nativeFixture(roots, 'anthropic');
  f.scenario.research = { ...launchOutput('novelty'), targetVersionId: fixtureId(2) };
  // The search starts and its result never comes; the answer is still returned.
  f.scenario.mode = 'retrieval_started';
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.deepEqual([outcome.state, outcome.failure], ['returned', 'unsupported_capability']);
  for (const name of ['usage-report.json', 'usage-ledger.json'])
    await fs.chmod(path.join(prepared.directory, name), 0o600).catch(() => {});
  await writeUsageReport(prepared.directory, {
    estimateMicrousd: {
      ordinaryInput: 100,
      cacheRead: 0,
      cacheWrite: { low: 0, high: 0 },
      output: 200,
      total: { low: 300, high: 300 },
    },
  });
  const { apiEquivalentEstimate } = await launchObservation(f.task, prepared, outcome);
  assert.deepEqual([apiEquivalentEstimate.amountMicrousd, apiEquivalentEstimate.completeness], [300, 'lower_bound']);
});

test('the exclusions a task carries for local validation are not counted twice against the input limit (#67 H05)', async () => {
  const { validateRequest } = await import('../src/providers/storage.ts');
  const { providerLimits } = await import('../src/providers/types.ts');
  const f = await nativeFixture(roots, 'openai');
  const request = structuredClone(f.request);
  // Lists that alone exceed the input limit: the copy the task input carries is what is measured, not this one.
  const key = `url:https://example.org/${'x'.repeat(1000)}`;
  const many = Array.from({ length: Math.ceil(providerLimits.inputBytes / key.length) + 1 }, (_, i) => `${key}/${i}`);
  request.task.launch.exclusions = { blockedForEveryone: many, blockedForOthers: [], aloneInRole: false };
  assert.doesNotThrow(() => validateRequest(request));
  assert.deepEqual(validateRequest(request).task.launch.exclusions?.blockedForEveryone.length, many.length);
});

test('openai: a repair too long for the Codex turn is refused when it is prepared, before it is registered', async () => {
  const { repairRequest } = await import('../src/launch/repair.ts');
  const { codexTurnInputChars } = await import('../src/providers/types.ts');
  const f = await nativeFixture(roots, 'openai');
  const long = { ...f.request, user: 'u'.repeat(codexTurnInputChars) };
  // With no refused output to show, only the repeated task and the notes are left, and they do not fit.
  const repair = repairRequest(long, 2, null, [], 0, 60000);
  await assert.rejects(
    f.executor.prepareLaunch(repair, signal()),
    (error: unknown) =>
      error instanceof ProviderError &&
      // K4: a length refusal is its own class.
      error.kind === 'input_too_large' &&
      /turn input above its 1,048,576-character limit$/.test(error.detail ?? '')
  );
  // The same text as a first session is prepared: its dispatch settles it.
  assert.equal((await f.executor.prepareLaunch({ ...long }, signal())).request.user.length, codexTurnInputChars);
});

test('openai (#42): a go-v2 launch on gpt-6.2-astra searches built in and counts its retrieval', async () => {
  const f = await nativeFixture(roots, 'openai', 'novelty', (p) => {
    p.model.modelId = 'gpt-6.2-astra';
  });
  f.scenario.research = novelty();
  f.scenario.mode = 'builtin_nested';
  f.scenario.actions = ['search', 'fetch'];
  await f.setScenario();
  const prepared = await f.executor.prepareLaunch(f.request, signal());
  assert.equal(prepared.controls['features.standalone_web_search'], false);
  const outcome = await f.executor.dispatchLaunch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.profile!.toolCalls, 2);
  assert.deepEqual(outcome.profile!.retrieval, {
    searchCalls: 1,
    fetchCalls: 1,
    failedSearchCalls: 0,
    failedFetchCalls: 0,
  });
});

for (const { provider, retry, limited, modelOnly } of [
  { provider: 'anthropic', retry: false, limited: false, modelOnly: false },
  { provider: 'openai', retry: false, limited: false, modelOnly: false },
  { provider: 'anthropic', retry: true, limited: false, modelOnly: false },
  { provider: 'anthropic', retry: false, limited: true, modelOnly: false },
  { provider: 'anthropic', retry: true, limited: false, modelOnly: true },
] as const) {
  const caseName = modelOnly
    ? ' with only model costs'
    : limited
      ? ' after a rate limit'
      : retry
        ? ' after an unpriced retry'
        : '';
  test(provider + ': publication authoring waits for terminal usage after submit' + caseName, async () => {
    const f = await nativeFixture(roots, provider, 'solve_preparation', (profile) => {
      profile.model.modelId = provider === 'anthropic' ? 'claude-sonnet-5-5' : 'gpt-6.1-terra';
      profile.model.capabilities = ['isolated_context', 'structured_output'];
      profile.limits.searchCalls = 0;
      profile.limits.fetchCalls = 0;
    });
    const grammar = modelOutputGrammar('publish', provider, 'subscription');
    const attribution = { author: 'Test Author', copyright: 'Copyright 2026 Test Author.' };
    const request = await launchRequest(
      { ...f.task, targetVersionId: null },
      {
        ...launchInstructions(f.profile, attribution),
        grammar: { schema: grammar.schema, instructions: grammar.instructions },
      },
      f.request.executionId,
      { selectedFieldKeys: [] },
      { outputRole: 'publish' }
    );
    const value = outputFixtures().publish;
    value.documents['CITATION.cff'] = JSON.stringify({
      'cff-version': '1.2.0',
      title: 'Example',
      message: 'Cite this.',
      authors: [{ 'family-names': attribution.author }],
    });
    value.documents['README.md'] = publicationManuscript(
      'Example',
      'The claim holds.',
      'Example.result',
      attribution.copyright,
      '2026-01-01'
    );
    const rejected = {
      ...value,
      documents: { ...value.documents, 'README.md': value.documents['README.md'].replace('x=x', 'x qquad x') },
    };
    Object.assign(f.scenario, {
      system: request.system,
      user: request.user,
      mode: 'no_retrieval',
      toolCalls: 0,
      submissions: [rejected, value],
      research: value,
      delayAfterSubmit: true,
      ...(provider === 'anthropic'
        ? {
            finalCostUsd: modelOnly ? undefined : limited ? 16.053 : 0.053,
            searchUsage: {
              input_tokens: 10,
              output_tokens: 20,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            submitUsage: {
              input_tokens: 5,
              output_tokens: 7,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage: {
              'claude-sonnet-5-5': {
                inputTokens: 15,
                outputTokens: 27,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
                webSearchRequests: 0,
                ...(modelOnly && { costUSD: 16.025 }),
              },
            },
            ...(retry && { retryNotices: 1 }),
            ...(limited && { errorAlongsideTerminal: { status: 429, code: 'rate_limit_error' } }),
          }
        : {
            postSubmitRawResponses: [
              {
                id: 'response-final',
                usage: {
                  inputTokens: 110,
                  cachedInputTokens: 10,
                  cacheWriteInputTokens: 0,
                  outputTokens: 220,
                  reasoningOutputTokens: 0,
                  totalTokens: 330,
                },
              },
            ],
          }),
    });
    await f.setScenario();
    const { outcome, settlement } = await capturePublicationCall(
      f.executor,
      request,
      {
        templateDigest: 'a'.repeat(64),
        exclusionsDigest: 'b'.repeat(64),
        admittedMicrousd: 15_000_000,
      },
      signal()
    );
    assert.equal(outcome.launch?.submitted, true);
    assert.deepEqual(outcome.launch?.submissions, { calls: 2, accepted: 1, rejected: 1 });
    assert.ok(acceptedPublicationSubmission(outcome, 'publish'));
    for (const failure of ['turn_limit', 'output_limit'] as const) {
      const limitedOutcome = { ...outcome, state: 'interrupted' as const, failure };
      assert.ok(acceptedPublicationSubmission(limitedOutcome, 'publish'));
      assert.ok(
        !acceptedPublicationSubmission(
          { ...limitedOutcome, research: { ...limitedOutcome.research!, role: 'verify_review', output: {} } },
          'verify_review'
        )
      );
      assert.ok(
        !acceptedPublicationSubmission(
          { ...limitedOutcome, launch: { ...limitedOutcome.launch!, submitted: false } },
          'publish'
        )
      );
    }
    if (limited) {
      assert.equal(outcome.failure, 'rate_limited');
      assert.ok(!acceptedPublicationSubmission(outcome, 'verify_review'));
      assert.equal(settlement.spendMicrousd ?? settlement.minimumMicrousd, 16_053_000);
      return;
    }
    assert.equal(outcome.state, 'returned', JSON.stringify([outcome.failure, outcome.detail]));
    assert.equal(outcome.launch?.terminalStatus, provider === 'anthropic' ? 'success' : 'completed');
    if (retry) {
      assert.equal(settlement.spendMicrousd, null);
      assert.equal(settlement.minimumMicrousd, modelOnly ? 16_025_000 : 53_000);
    } else if (provider === 'anthropic') assert.equal(settlement.spendMicrousd, 53_000);
    else assert.ok(settlement.spendMicrousd !== null && settlement.spendMicrousd > 0);
  });
}

test('a public status before retrieval never freezes evidence or counts as a submission', async () => {
  for (const provider of ['openai', 'anthropic'] as const) {
    const f = await nativeFixture(roots, provider);
    f.request.task.launch.context.declaredStatus = true;
    f.scenario.statusLine = 'Checking the published argument';
    f.scenario.research = novelty();
    f.scenario.submissions = [novelty()];
    await f.setScenario();
    const prepared = await f.executor.prepareLaunch(f.request, signal());
    const lines: string[] = [];
    const result = await f.executor.dispatchLaunch(prepared, signal(), async (event) => {
      if (event.kind === 'progress' && event.progress.declaredStatus) lines.push(event.progress.declaredStatus);
    });
    assert.deepEqual([result.state, result.failure], ['returned', null], provider);
    assert.ok(lines.includes(String(f.scenario.statusLine)), provider);
    assert.deepEqual(result.launch?.submissions, { calls: 1, accepted: 1, rejected: 0 });
    assert.deepEqual(result.research?.output, novelty());
    const observation = await launchObservation(f.task, prepared, result);
    assert.equal(observation.toolCalls, observation.searchCalls + observation.fetchCalls);
  }
});

for (const provider of ['anthropic', 'openai'] as const) {
  test(provider + ': native API-key solve keeps the key out of offline probes, capture and receipt', async () => {
    const f = await emptyCommandFixture(undefined, provider, undefined, true);
    const key = 'sk-SYNTHETIC-NATIVE-' + (provider === 'openai' ? 'codex' : 'claude');
    const executor = new SubscriptionExecutor({ ...f.options, key: (vendor) => (vendor === provider ? key : null) });
    Object.assign(f.scenario, roleScenario(f.task), {
      nativeApiKey: true,
      codexVersion: '0.173.0',
      claudeVersion: '2.1.327',
    });
    await f.setScenario();
    const prepared = await executor.prepareLaunch(f.request, signal());
    assert.equal(await executionMayHaveStarted(prepared.directory), false);
    const outcome = await executor.dispatchLaunch(prepared, signal());
    assert.equal(await executionMayHaveStarted(prepared.directory), true);
    assert.equal(outcome.state, 'returned', JSON.stringify({ failure: outcome.failure, detail: outcome.detail }));
    assert.ok(outcome.profile?.computation?.sandbox);
    assert.deepEqual(await executor.recoverLaunch(prepared), outcome);
    assert.ok(outcome.profile?.control);
    const observation = await launchObservation(f.task, prepared, outcome);
    assert.equal(observation.actualCost.amountMicrousd, null);
    if (provider === 'anthropic') {
      const absent = { ...prepared, directory: path.join(prepared.directory, 'no-usage-report') };
      const fallback = await launchObservation(f.task, absent, {
        ...outcome,
        usage: { ...outcome.usage, claudeCodeListEstimateMicrousd: 1880 },
      });
      assert.equal(fallback.apiEquivalentEstimate.amountMicrousd, 1880);
      assert.equal(fallback.apiEquivalentEstimate.source, 'Claude Code list-price estimate');
      assert.equal(fallback.actualCost.amountMicrousd, null);
    }
    const billed = await launchObservation(f.task, prepared, {
      ...outcome,
      reportedUsage: { ...outcome.reportedUsage!, costMicrousd: 1234 },
    });
    assert.equal(billed.actualCost.amountMicrousd, 1234);
    assert.equal(billed.actualCost.source, 'provider-reported charge');
    const entries = await fs.readdir(prepared.directory, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile())
        assert(!(await fs.readFile(path.join(entry.parentPath, entry.name))).includes(key), entry.name);
    }
    assert(!JSON.stringify(await f.audit()).includes(key));
  });
}

test('removing an API key after preparation leaves a recoverable unsent receipt', async () => {
  const f = await emptyCommandFixture(undefined, 'openai', undefined, true);
  let key: string | null = 'sk-SYNTHETIC-NATIVE-codex';
  const executor = new SubscriptionExecutor({ ...f.options, key: () => key });
  Object.assign(f.scenario, roleScenario(f.task), { nativeApiKey: true, codexVersion: '0.173.0' });
  await f.setScenario();
  const prepared = await executor.prepareLaunch(f.request, signal());
  key = null;
  const result = await executor.dispatchLaunch(prepared, signal());
  assert.equal(result.state, 'rejected_before_execution');
  assert.equal(result.failure, 'authentication');
  assert.deepEqual(await executor.recoverLaunch(prepared), result);
});

test('a split, JSON-escaped credential echo and raw stderr are withheld before capture', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-key-capture-'));
  roots.push(directory);
  const { NativeProcess } = await import('../src/providers/process.ts');
  const key = 'sk-SYNTHETIC-private-reflection-marker';
  const child = new NativeProcess({
    binary: process.execPath,
    args: [
      '-e',
      [
        'const key = process.env.OPENAI_API_KEY',
        'process.stderr.write(key)',
        "const value = JSON.stringify({message:key}).replace('SYNTHETIC', String.fromCharCode(92)+'u0053YNTHETIC')",
        'process.stdout.write(value.slice(0,16))',
        "setTimeout(() => process.stdout.write(value.slice(16)+'\\n'), 10)",
      ].join(';'),
    ],
    cwd: directory,
    env: { OPENAI_API_KEY: key },
    signal: signal(),
    timeoutMs: 3000,
    json: true,
    capture: directory,
  });
  await child.done;
  assert.equal(child.failure, 'invalid_output');
  assert.equal((await fs.readFile(path.join(directory, 'stdout.ndjson'))).length, 0);
  assert.equal((await fs.readFile(path.join(directory, 'stderr.ndjson'))).length, 0);
});

test('paid streams omit partial content before capture and observation while retaining terminal metadata', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-paid-stream-'));
  roots.push(directory);
  const { NativeProcess } = await import('../src/providers/process.ts');
  const frames = [
    { method: 'item/agentMessage/delta', params: { delta: 'fixture-first-part' } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { text: 'and-second-part' } } },
    { method: 'turn/completed', params: { status: 'completed' } },
  ];
  const observed: unknown[] = [];
  const child = new NativeProcess({
    binary: process.execPath,
    args: ['-e', 'process.stdin.pipe(process.stdout)'],
    cwd: directory,
    env: { OPENAI_API_KEY: 'fixture-first-partand-second-part' },
    signal: signal(),
    timeoutMs: 3000,
    json: true,
    capture: directory,
    onMessage: (frame) => observed.push(frame),
  });
  child.child.stdin.end(frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n');
  await child.done;
  assert.equal(child.failure, null);
  assert.deepEqual(observed, [frames[2]]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'stdout.ndjson'), 'utf8')), frames[2]);
});

test('#156 (go-v2.25 1, 3): the retrieval that crosses a scout allowance is counted, and a web.run counts each query', async () => {
  // Claude: three searches against an allowance of two; the third is counted before the session stops.
  const claude = await nativeFixture(roots, 'anthropic', 'novelty', (profile) => {
    profile.limits = { ...profile.limits, toolCalls: 8, searchCalls: 8, fetchCalls: 8 };
  });
  claude.scenario.actions = ['search', 'search', 'search'];
  claude.scenario.structuredAttempts = [{ input: novelty(), valid: true }];
  await claude.setScenario();
  const bounded = structuredClone(claude.request) as typeof claude.request;
  (bounded.task as { launch: Record<string, unknown> }).launch.retrievalAllowance = 2;
  const prepared = await claude.executor.prepareLaunch(bounded, signal());
  const stopped = await claude.executor.dispatchLaunch(prepared, signal());
  assert.equal(stopped.failure, 'unsupported_capability');
  assert.match(stopped.detail ?? '', /retrieval beyond the scout’s allowance/);
  const observed = await launchObservation(claude.task, prepared, stopped);
  assert.equal(observed.searchCalls, 3);
  // The receipt names the crossing call's tool with the counts it reports.
  assert.deepEqual(stopped.observedTools, ['WebSearch', 'WebSearch', 'WebSearch']);
  // Codex: one direct web.run asking for three queries is three retrievals against an allowance of two.
  const codex = await nativeFixture(roots, 'openai', 'novelty', (profile) => {
    profile.limits = { ...profile.limits, toolCalls: 8, searchCalls: 8, fetchCalls: 8 };
  });
  codex.scenario.mode = 'direct_success';
  codex.scenario.directCommands = [{ search_query: [{ q: 'one' }, { q: 'two' }, { q: 'three' }] }];
  codex.scenario.research = novelty();
  await codex.setScenario();
  const request = structuredClone(codex.request) as typeof codex.request;
  (request.task as { launch: Record<string, unknown> }).launch.retrievalAllowance = 2;
  const direct = await codex.executor.dispatchLaunch(await codex.executor.prepareLaunch(request, signal()), signal());
  assert.equal(direct.failure, 'unsupported_capability');
  assert.match(direct.detail ?? '', /retrieval beyond the scout’s allowance/);
  // Codex built in (gpt-6.2-astra): a search that completes with two batched queries is two retrievals, and the
  // crossing call is still counted in the receipt.
  const builtIn = await nativeFixture(roots, 'openai', 'novelty', (profile) => {
    profile.model.modelId = 'gpt-6.2-astra';
    profile.limits = { ...profile.limits, toolCalls: 8, searchCalls: 8, fetchCalls: 8 };
  });
  builtIn.scenario.mode = 'builtin_nested';
  builtIn.scenario.actions = ['search'];
  builtIn.scenario.builtinQueries = ['one', 'two'];
  builtIn.scenario.research = novelty();
  await builtIn.setScenario();
  const one = structuredClone(builtIn.request) as typeof builtIn.request;
  (one.task as { launch: Record<string, unknown> }).launch.retrievalAllowance = 1;
  const batched = await builtIn.executor.dispatchLaunch(await builtIn.executor.prepareLaunch(one, signal()), signal());
  assert.equal(batched.failure, 'unsupported_capability');
  assert.match(batched.detail ?? '', /retrieval beyond the scout’s allowance/);
  assert.equal(batched.profile!.toolCalls, 1);
  // Within the allowance the same call is fine.
  const within = await nativeFixture(roots, 'openai', 'novelty', (profile) => {
    profile.limits = { ...profile.limits, toolCalls: 8, searchCalls: 8, fetchCalls: 8 };
  });
  within.scenario.mode = 'direct_success';
  within.scenario.directCommands = [{ search_query: [{ q: 'one' }, { q: 'two' }] }];
  within.scenario.research = novelty();
  await within.setScenario();
  const allowed = structuredClone(within.request) as typeof within.request;
  (allowed.task as { launch: Record<string, unknown> }).launch.retrievalAllowance = 2;
  const fine = await within.executor.dispatchLaunch(await within.executor.prepareLaunch(allowed, signal()), signal());
  assert.equal(fine.failure, null, fine.detail ?? '');
  assert.equal(fine.state, 'returned');
});
