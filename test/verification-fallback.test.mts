// #193 for `ch verify` (go-v2.74): a step the check's own model declines is done again by the lane's fallback, alone.
// No provider, Lean or service is used: a scripted executor answers each call.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  canonicalTransportJson,
  commandAllowanceNativeComputationLimits,
  turnAllowanceFor,
  verificationLanesSchema,
  verificationTypeDigest,
  type VerificationLane,
} from '@coldharvest/contracts/go-v2';
import { fixtureId, fixtureTime, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { EXIT } from '../src/exit-codes.ts';
import { backTranslationLanes } from '../src/launch/verification-backtranslation.ts';
import { billedReceipts, withSpendMinimum } from '../src/launch/verification-delivery.ts';
import {
  borrowedRefusals,
  fallbackLane,
  recordedFinish,
  refusalDetails,
  refusalFallbackModel,
  refusedSpend,
  type RefusedStep,
  withRefusedBy,
  withoutRefusals,
} from '../src/launch/verification-fallback.ts';
import {
  proofRoundDirectory,
  runVerificationPhase,
  savedVerificationProgress,
  spendIsMinimum,
} from '../src/launch/verification-phase.ts';
import { runVerificationProof, verificationInventory } from '../src/launch/verification-proof.ts';
import {
  captureVerificationSources,
  verificationSha256,
  type VerificationSource,
} from '../src/launch/verification-snapshot.ts';
import type { VerificationToolchain } from '../src/launch/verification-toolchain.ts';
import { parseLaunchResearch, type LaunchRequest } from '../src/providers/types.ts';
import { usageLedgerFormat } from '../src/providers/usage-ledger.ts';
import { writeCapture } from './helpers/capture-fixture.mts';
import { writeUsageReport } from './helpers/launch-native.mts';

const opus = 'claude-opus-5-6';
const fable = 'claude-fable-5-2';
const sol = 'gpt-6.2-sol';
const requestId = 'req_synthetic_private_1';
const explanation = 'Synthetic private explanation.';
type Mode = 'subscription' | 'api_key';
const toolchainEvidence = {
  lean: 'v4.35.0',
  mathlib: 'c'.repeat(40),
  toolchainSha256: 'd'.repeat(64),
  manifestSha256: 'e'.repeat(64),
};

function lanesFor(mode: Mode = 'subscription') {
  const roles = {
    estimate: 'solve_preparation',
    statement: 'solve_preparation',
    review: 'critique',
    proof: 'solve',
  } as const;
  const outputs = {
    estimate: 'verify_estimate',
    statement: 'verify_statement',
    review: 'verify_review',
    proof: 'formalize',
  };
  const lanes = Object.fromEntries(
    (['estimate', 'statement', 'review', 'proof'] as const).map((phase) => {
      const profile = profileFixture(roles[phase]);
      return [
        phase,
        {
          phase,
          outputRole: outputs[phase],
          profile: {
            ...profile,
            model: {
              provider: 'anthropic',
              mode: phase === 'review' ? mode : 'subscription',
              modelId: opus,
              effort: phase === 'estimate' ? 'low' : 'max',
              capabilities: ['structured_output', 'files'],
            },
            limits: phase === 'estimate' ? { ...profile.limits, requests: 3 } : profile.limits,
            turns: phase === 'estimate' ? turnAllowanceFor(0) : profile.turns,
            computation:
              phase === 'proof'
                ? {
                    kind: 'sandboxed_execution',
                    mode: 'native_sandbox',
                    network: 'denied',
                    limits: commandAllowanceNativeComputationLimits,
                  }
                : null,
          },
          instructions: 'Verify this synthetic research claim.',
        },
      ];
    })
  );
  return verificationLanesSchema.parse(lanes);
}

/**
 * The ledger of a Codex turn whose last request, after the accepted submission, was refused. Shape only, as every such
 * session saved so far left it: 2 to 13 measured responses, then the one request without usage, with no call of its own.
 */
const noCalls = { commands: 0, emptyPolls: 0, stdin: 0, web: 0, internal: 0 };
const refusedLastLedger = {
  format: usageLedgerFormat,
  harness: 'codex',
  accounting: 'lower_bound',
  reasons: ['attempts_without_usage', 'failed_terminal'],
  responses: [{ complete: true }, { complete: true }],
  attemptsWithoutUsage: 1,
  failedAttemptCalls: noCalls,
};

/** Puts a lane on an OpenAI model, through Codex on either route. */
function onCodex({ profile }: Pick<VerificationLane, 'profile'>, mode: Mode) {
  Object.assign(profile.model, { provider: 'openai', mode, modelId: sol, effort: 'high' });
  if (mode === 'api_key')
    Object.assign(profile, {
      harness: 'native_cli',
      limits: { ...profile.limits, tokenEnforcement: 'observed_usage' },
    });
}

/**
 * What the next call does: answers, fails, or is declined (`refused`: before any output, or partway through; `answered`:
 * once `submit` had accepted its answer, which is `answer` when it is not the role's own).
 */
type Call = {
  refused?: 'before' | 'partway' | 'answered';
  answer?: object;
  /** What the execution's saved usage ledger says. */
  ledger?: object;
  /** The Lean files a proof round leaves in its workspace, by path. */
  files?: Record<string, string>;
  category?: string | null;
  failure?: 'rate_limited' | 'transport' | 'invalid_output';
  /** What the call used; null when the provider never reported it. */
  spend?: number | null;
  /** The usage report has a gap: the amount is a minimum. */
  minimum?: boolean;
  /** Runs once the call has ended, before its result is saved. */
  then?: () => void;
};

const answers: Record<string, object> = {
  verify_estimate: {
    kind: 'verify_estimate',
    minutes: { low: 3, high: 7 },
    spendMicrousd: { low: 1_000_000, high: 2_000_000 },
    blockers: [],
  },
  verify_statement: {
    kind: 'verify_statement',
    declaration: 'exactClaim',
    relativePath: 'Main.lean',
    source: 'module\npublic theorem exactClaim : True := by sorry\n',
  },
  verify_review: {
    kind: 'verify_review',
    verdict: 'matches',
    note: 'Synthetic independent review.',
    targetVerdict: 'faithful',
    targetNote: 'Synthetic fidelity review.',
    catalogClaim: null,
    checklist: Object.fromEntries(
      ['quantifiers', 'domainsAndTypes', 'hypotheses', 'boundsAndConstants', 'edgeCases', 'junkValues'].map((key) => [
        key,
        { verdict: 'ok', reason: 'Synthetic comparison.' },
      ])
    ),
  },
  verify_backtranslate: { kind: 'verify_backtranslate', statement: 'Synthetic back-translation of the Lean type.' },
  verify_backjudge: { kind: 'verify_backjudge', verdict: 'faithful', reason: 'Synthetic judge.' },
};

function scripted(script: Call[]) {
  const models: string[] = [];
  const requests: LaunchRequest[] = [];
  /** The Lean files each call's workspace starts from. */
  const starts: Record<string, string>[] = [];
  const executor = ((_task: unknown, root: string, sources: readonly VerificationSource[] = []) => ({
    async prepareLaunch(request: LaunchRequest) {
      const directory = path.join(root, request.executionId);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      return { request, directory, input: '', inputSha256: '0'.repeat(64), controls: {}, adapterVersion: 'test' };
    },
    async dispatchLaunch({ request, directory }: { request: LaunchRequest; directory: string }) {
      const call = script[models.length];
      assert.ok(call, 'no further call is expected');
      models.push(request.task.model.modelId);
      requests.push(request);
      starts.push(Object.fromEntries(sources.map(({ relativePath, bytes }) => [relativePath, bytes.toString('utf8')])));
      const spend = call.spend === undefined ? 100 : call.spend;
      if (spend !== null)
        await writeUsageReport(
          directory,
          {
            ...(call.minimum && { accounting: 'lower_bound', reasons: ['failed_terminal'] }),
            estimateMicrousd: {
              ordinaryInput: spend,
              cacheRead: 0,
              cacheWrite: { low: 0, high: 0 },
              output: 0,
              total: { low: spend, high: spend },
            },
          },
          call.ledger as Record<string, unknown> | undefined
        );
      const { modelId, effort } = request.task.model;
      const failure = call.refused ? 'refusal' : (call.failure ?? null);
      call.then?.();
      const answered = call.refused === 'answered';
      const answer = call.answer ?? answers[request.task.launch.outputRole]!;
      return {
        identity: {
          executionId: request.executionId,
          taskId: request.task.id,
          sessionId: null,
          requestId: null,
          requestedModel: modelId,
          requestedEffort: effort,
          effectiveModel: modelId,
          effectiveEffort: effort,
        },
        state: failure ? 'unknown' : 'returned',
        failure,
        usage: null,
        observedTools: [],
        directory,
        responseTerminal: true,
        research: failure && !answered ? null : parseLaunchResearch(request.task.launch, answer),
        ...(call.files && {
          computation: await writeCapture(
            directory,
            Object.entries(call.files).map(([name, text]) => ({ path: name, bytes: Buffer.from(text) }))
          ),
        }),
        ...(call.refused && {
          launch: {
            requests: 1,
            harnessRetries: 0,
            issues: [],
            terminalStatus: null,
            outputCaptured: true,
            refusals: [
              {
                category: call.category === undefined ? 'cryptanalysis' : call.category,
                explanation,
                continued: false,
              },
            ],
            refusalRequestIds: [requestId],
            refusedBeforeOutput: call.refused === 'before',
            ...(answered && { submitted: true, submissions: { calls: 1, accepted: 1, rejected: 0 } }),
            endedAt: fixtureTime,
          },
        }),
      };
    },
    async recoverLaunch() {
      return assert.fail('Nothing is recovered from a provider.');
    },
    cancel() {},
  })) as never;
  return { executor, models, requests, starts };
}

const context = {
  attempt: {
    attemptId: fixtureId(2),
    completedAt: fixtureTime,
    problem: {
      targetId: fixtureId(3),
      target: 'CH-40',
      targetVersionId: fixtureId(4),
      targetVersion: 1,
      title: 'A synthetic equality',
      statement: 'Every natural number equals itself.',
      assumptions: null,
      successStandard: 'Prove the equality.',
      sources: [],
    },
    result: 'standard_met' as const,
    eligibleResultId: fixtureId(5),
    solves: [
      {
        resultRevisionId: fixtureId(5),
        provider: 'openai' as const,
        model: 'test-solver',
        outcome: 'standard_met' as const,
        review: 'supports' as const,
        targetMatch: 'exact' as const,
      },
    ],
  },
  claim: {
    resultRevisionId: fixtureId(5),
    outcome: 'standard_met' as const,
    statement: 'Every natural number equals itself.',
    scope: { coverage: 'full' as const, description: 'The result holds for all naturals.', assumptions: [] },
  },
  noveltyCheckId: null,
  target: { scope: 'Every natural number.', questionLocator: null },
  lean: [],
  priorLean: [],
};

const phases = ['estimate', 'statement', 'review', 'backtranslate', 'backjudge'] as const;
type Phase = (typeof phases)[number];
const stepNames: Record<Phase, string> = {
  estimate: 'the planning estimate',
  statement: 'the statement draft',
  review: 'the statement review',
  backtranslate: 'the back-translation',
  backjudge: 'the back-translation check',
};

/** One step of a check in its own folder, run as `verify` runs it; `again` runs it from what the last run saved. */
async function step(
  t: TestContext,
  phase: Phase,
  script: Call[],
  {
    mode = 'subscription',
    fallback = true,
    codex = false,
    within,
    repair,
  }: {
    mode?: Mode;
    fallback?: boolean;
    /** The step's lane is an OpenAI model's. */
    codex?: boolean;
    /** The check's own directory, when the step is part of one. */
    within?: string;
    /** The statement's display repair: the draft it refused is still waiting for another. */
    repair?: object;
  } = {}
) {
  const directory = within ?? (await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-fallback-')));
  if (!within) t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const typeSha256 = await verificationTypeDigest('True');
  const statement = {
    declaration: 'main',
    relativePath: 'Main.lean',
    elaboratedType: 'True',
    typeSha256,
    source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
    origin: { kind: 'written' as const },
  };
  const inputs = {
    estimate: { phase: 'estimate', context },
    statement: { phase: 'statement', context },
    review: { phase: 'review', context, statement },
    backtranslate: { phase: 'backtranslate', elaboratedType: 'True', typeSha256, definitions: [] },
    backjudge: { phase: 'backjudge', context, statement, translation: 'Synthetic back-translation.' },
  } as const;
  const lanes = lanesFor(mode);
  const { translate, judge } = backTranslationLanes(lanes.review);
  const lane = structuredClone(
    {
      estimate: lanes.estimate,
      statement: lanes.statement,
      review: lanes.review,
      backtranslate: translate,
      backjudge: judge,
    }[phase]
  );
  if (codex) onCodex(lane, mode);
  const { executor, models, requests } = scripted(script);
  const lines: string[] = [];
  const again = (signal: AbortSignal = t.signal, recoverOnly = false) =>
    runVerificationPhase(inputs[phase] as never, lane, phase === 'review' ? { typeRepresentation: 'True' } : {}, {
      directory,
      evidenceDirectory: directory,
      executor,
      recoverOnly,
      ...(fallback && { fallback: fallbackLane(lane, () => fable) }),
      ...(repair && {
        statementCheck: {
          sources: [],
          toolchain: { directory, bin: directory, packages: directory, evidence: toolchainEvidence },
        },
        beforeDispatch: (prepared: string) =>
          fs.writeFile(
            path.join(prepared, 'statement-display-repair.json'),
            canonicalTransportJson({ cause: 'Too long.', draft: repair, feedback: 'Too long.' }),
            { mode: 0o600 }
          ),
      }),
      report: async (line: string) => void lines.push(line),
      checkId: fixtureId(9),
      contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
      targetVersionId: fixtureId(4),
      remainingMicrousd: 10_000_000,
      spendMinimumLabels: true,
      signal,
    });
  const declinedLines = () => lines.filter((line) => line.includes(' declined '));
  return { directory, models, requests, declinedLines, again };
}

/** Every file under `directory`, by its path from there. */
async function files(directory: string) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)));
}

test('#193: a verify step Opus 5.6 declines, before or partway through its output, is done once more by the lane’s fallback alone', async (t) => {
  for (const phase of phases)
    for (const refused of ['before', 'partway'] as const) {
      const name = phase + ' ' + refused;
      const run = await step(t, phase, [{ refused, spend: 40 }, { spend: 100 }]);
      const result = await run.again();
      assert.deepEqual(run.models, [opus, fable], name);
      // The same step, from the same input.
      assert.equal(run.requests[1]!.user, run.requests[0]!.user, name);
      assert.equal(result.failure, null, name);
      assert.ok(result.output, name);
      assert.equal(result.receipt.route.modelId, fable, name);
      assert.equal(result.receipt.spendMicrousd, 100, name);
      // A refusal is not a failed step: nothing is recorded as retried.
      assert.equal(result.earlier, null, name);
      assert.equal(result.refused.length, 1, name);
      const [declined] = result.refused;
      assert.equal(declined!.receipt.route.modelId, opus, name);
      assert.equal(declined!.receipt.spendMicrousd, 40, name);
      assert.notEqual(declined!.receipt.executionId, result.receipt.executionId, name);
      assert.equal(declined!.continuedBy, result.receipt.executionId, name);
      assert.deepEqual(
        declined!.refusal,
        {
          category: 'cryptanalysis',
          beforeOutput: refused === 'before',
          providerRequestIds: [requestId],
          providerExplanation: explanation,
        },
        name
      );
      const line = `Opus 5.6 declined ${stepNames[phase]} (cryptography-related math) · continuing on Fable 5.2`;
      assert.deepEqual(run.declinedLines(), [line], name);

      // The provider's request ID is in the declined call's 0600 receipt, and in no file that can be published.
      const receipt = path.join(run.directory, phase + '-receipt.json');
      assert.equal(JSON.parse(await fs.readFile(receipt, 'utf8')).refusal.providerRequestIds[0], requestId);
      assert.equal((await fs.stat(receipt)).mode & 0o777, 0o600);
      for (const file of await files(run.directory))
        if (path.basename(file).startsWith('phase-')) {
          const text = await fs.readFile(path.join(run.directory, file), 'utf8');
          assert.ok(!text.includes(requestId) && !text.includes(explanation), file);
        }

      // A continued check keeps the fallback it made: nothing is asked again, and the line is not repeated.
      const restored = await run.again();
      assert.equal(run.models.length, 2, name);
      assert.deepEqual(restored.receipt, result.receipt, name);
      assert.deepEqual(restored.refused, result.refused, name);
      assert.deepEqual(run.declinedLines(), [line], name);
      const progress = await savedVerificationProgress(run.directory);
      assert.equal(progress.unknownSpend, false, name);
      if (phase !== 'backjudge' && phase !== 'backtranslate') assert.equal(progress.spentMicrousd, 140, name);
    }
});

test('#193: a refused verify step uses up no retry, and a used retry stays used', async (t) => {
  // Declined, then the fallback is rate limited: the step still has its one retry, on the fallback.
  const kept = await step(t, 'review', [{ refused: 'before' }, { failure: 'rate_limited' }, {}]);
  const answered = await kept.again();
  assert.deepEqual(kept.models, [opus, fable, fable]);
  assert.equal(answered.failure, null);
  assert.equal(answered.earlier?.failure, 'rate_limited');
  assert.equal(answered.earlier?.receipt.route.modelId, fable);
  // The fallback's first call is the one that carries the refusal, though it is the retried one.
  assert.equal(answered.refused[0]!.continuedBy, answered.earlier?.receipt.executionId);

  // Rate limited, its retry declined: the fallback has none left.
  const used = await step(t, 'review', [
    { failure: 'rate_limited' },
    { refused: 'partway' },
    { failure: 'rate_limited' },
  ]);
  const failed = await used.again();
  assert.deepEqual(used.models, [opus, opus, fable]);
  assert.equal(failed.failure, 'rate_limited');
  assert.equal(failed.earlier?.receipt.route.modelId, opus);
  assert.equal(failed.refused[0]!.continuedBy, failed.receipt.executionId);
});

test('a verify step whose answer was accepted before its provider stopped the session is done, on either provider', async (t) => {
  for (const codex of [false, true])
    for (const phase of phases) {
      const f = await step(t, phase, [{ refused: 'answered', minimum: true, ledger: refusedLastLedger }], { codex });
      const result = await f.again();
      const at = [phase, codex].join(' ');
      assert.equal(result.failure, null, at);
      assert.equal((result.output as { kind?: string } | null)?.kind, 'verify_' + phase, at);
      // Neither model is asked again, nothing is said, and the step carries no refusal.
      assert.deepEqual(f.models, [codex ? sol : opus], at);
      assert.deepEqual(f.declinedLines(), [], at);
      assert.deepEqual([result.refused, result.earlier], [[], null], at);
      assert.equal('refusal' in result, false, at);
      assert.equal(result.receipt.spendMinimum, true, at);
      const names = await files(f.directory);
      assert.ok(!names.some((name) => name.includes('fallback')), names.join(' '));
      // Why it was stopped is in the private receipt, and in no file that is published.
      const saved = JSON.parse(await fs.readFile(path.join(f.directory, phase + '-receipt.json'), 'utf8'));
      assert.equal(saved.stoppedAfterAnswer.beforeOutput, false, at);
      assert.deepEqual(saved.stoppedAfterAnswer.providerRequestIds, [requestId], at);
      const evidence = names.filter((name) => name.startsWith('phase-'));
      assert.equal(evidence.length, 1, names.join(' '));
      const published = await fs.readFile(path.join(f.directory, evidence[0]!), 'utf8');
      assert.ok(!published.includes(requestId) && !published.includes('stoppedAfterAnswer'), at);
      // A continued check reads the saved step.
      assert.deepEqual((await f.again()).output, result.output, at);
      assert.equal(f.models.length, 1, at);
    }
});

test('a statement draft its display repair refused is no answer when the provider stops the session; a corrected one is', async (t) => {
  const refusedDraft = answers.verify_statement!;
  const corrected = { ...refusedDraft, source: 'module\npublic theorem exactClaim : 1 = 1 := by sorry\n' };
  for (const fallback of [true, false]) {
    const f = await step(t, 'statement', [{ refused: 'answered' }, {}], { repair: refusedDraft, fallback });
    const result = await f.again();
    assert.deepEqual(f.models, fallback ? [opus, fable] : [opus]);
    if (!fallback) assert.deepEqual([result.failure, result.output], ['refusal', null]);
    else assert.equal(result.refused.length, 1);
  }
  const f = await step(t, 'statement', [{ refused: 'answered', answer: corrected }], { repair: refusedDraft });
  const result = await f.again();
  assert.deepEqual(f.models, [opus]);
  assert.equal(result.failure, null);
  assert.deepEqual(result.output, corrected);
  assert.equal(result.statementDisplayRepair?.replacement, true);
});

test('#193: a verify step both models decline ends as a refusal, with neither asked again', async (t) => {
  for (const phase of phases) {
    const run = await step(t, phase, [{ refused: 'before' }, { refused: 'partway', category: null }]);
    const result = await run.again();
    assert.deepEqual(run.models, [opus, fable], phase);
    assert.equal(result.failure, 'refusal', phase);
    assert.equal(result.output, null, phase);
    assert.equal(result.receipt.route.modelId, fable, phase);
    // The second is the step's own receipt, so no call continued it.
    assert.deepEqual(
      result.refused.map(({ receipt, continuedBy, refusal }) => [
        receipt.route.modelId,
        continuedBy,
        refusal.category,
        refusal.beforeOutput,
      ]),
      [
        [opus, result.receipt.executionId, 'cryptanalysis', true],
        [fable, null, null, false],
      ],
      phase
    );
    assert.deepEqual((await run.again()).refused, result.refused, phase);
    assert.equal(run.models.length, 2, phase);
  }
});

test('#193: a verify step interrupted after the refusal goes on with the fallback, and Opus 5.6 is not asked again', async (t) => {
  for (const phase of phases) {
    // Stopped before the fallback was sent.
    const stop = new AbortController();
    const run = await step(t, phase, [{ refused: 'before', spend: 40, then: () => stop.abort() }, {}]);
    await assert.rejects(run.again(stop.signal), { name: 'AbortError' }, phase);
    assert.deepEqual(run.models, [opus], phase);
    const result = await run.again();
    assert.deepEqual(run.models, [opus, fable], phase);
    assert.equal(result.failure, null, phase);
    assert.equal(result.refused[0]!.receipt.spendMicrousd, 40, phase);
    assert.equal(result.refused[0]!.continuedBy, result.receipt.executionId, phase);
    assert.equal(run.declinedLines().length, 1, phase);
  }
  // A run that only reconciles what was sent starts no fallback: the review stands as declined.
  const stop = new AbortController();
  const recovered = await step(t, 'review', [{ refused: 'before', then: () => stop.abort() }]);
  await assert.rejects(recovered.again(stop.signal), { name: 'AbortError' });
  const stood = await recovered.again(t.signal, true);
  assert.equal(stood.failure, 'refusal');
  assert.deepEqual(
    stood.refused.map(({ continuedBy }) => continuedBy),
    [null]
  );
  assert.deepEqual(recovered.models, [opus]);
});

test('#193: under a policy that names no fallback, a refused verify step ends as it always has', async (t) => {
  for (const phase of phases) {
    const run = await step(t, phase, [{ refused: 'before', minimum: true }], { fallback: false });
    const result = await run.again();
    assert.deepEqual(run.models, [opus], phase);
    assert.equal(result.failure, 'refusal', phase);
    assert.deepEqual(result.refused, [], phase);
    assert.deepEqual(run.declinedLines(), [], phase);
    // Its records keep the shape they had.
    const receipt = JSON.parse(await fs.readFile(path.join(run.directory, phase + '-receipt.json'), 'utf8'));
    assert.ok(!('refusal' in receipt), phase);
    assert.ok(!(await fs.readdir(run.directory)).some((name) => name.endsWith('-fallback')), phase);
    // A minimum still asks before the next paid round.
    assert.equal(await spendIsMinimum(run.directory), true, phase);
  }
});

test('#193: usage a refused session never reported holds up an API key’s step only', async (t) => {
  for (const [spend, minimum] of [
    [null, false],
    [40, true],
  ] as const) {
    const run = await step(t, 'review', [{ refused: 'partway', spend, minimum }, {}]);
    const result = await run.again();
    assert.deepEqual(run.models, [opus, fable]);
    assert.equal(result.failure, null);
    assert.equal(result.refused[0]!.receipt.spendMicrousd, spend);
    assert.equal(result.refused[0]!.receipt.spendMinimum, minimum || undefined);
    // It is no reason to ask before the next proof round: `--yes` goes on.
    assert.equal(await spendIsMinimum(run.directory), false);
  }
  const paid = await step(t, 'review', [{ refused: 'partway', spend: null }], { mode: 'api_key' });
  const held = await paid.again();
  assert.deepEqual(paid.models, [opus]);
  assert.equal(held.failure, 'refusal');
  assert.equal(held.receipt.spendMicrousd, null);
  assert.equal(held.refused[0]!.continuedBy, null);
});

test('go-v2.74: a lane’s fallback is the same lane with only its model replaced; anything else names none', () => {
  const { review } = lanesFor();
  // The vendored contract's lanes name none, so a check started under it has no fallback.
  assert.equal(refusalFallbackModel(review), null);
  assert.equal(fallbackLane(review), undefined);
  const named = (refusalFallback: unknown) => ({ ...review, refusalFallback }) as VerificationLane;
  const lane = fallbackLane(named({ modelId: fable }))!;
  assert.equal(lane.profile.model.modelId, fable);
  assert.deepEqual(
    { ...lane, profile: { ...lane.profile, model: { ...lane.profile.model, modelId: opus } } },
    named({ modelId: fable })
  );
  for (const other of [undefined, null, {}, { modelId: null }, { modelId: '' }, 'claude-fable-5-2'])
    assert.equal(fallbackLane(named(other)), undefined, JSON.stringify(other));
  // The step's own model is no fallback for it.
  assert.equal(fallbackLane(named({ modelId: opus })), undefined);
  // The back-translation and its judge are the review's lane, so they share its fallback.
  for (const blind of Object.values(backTranslationLanes(named({ modelId: fable }))))
    assert.equal(fallbackLane(blind)?.profile.model.modelId, fable);
});

const route = (modelId: string) => ({
  provider: 'anthropic' as const,
  mode: 'subscription' as const,
  modelId,
  effort: 'max' as const,
});
const receipt = (id: number, spendMicrousd: number | null = 100, modelId = opus) => ({
  executionId: fixtureId(id),
  route: route(modelId),
  elapsedMs: 5,
  spendMicrousd,
});
const declinedCall = (
  phase: RefusedStep['phase'],
  id: number,
  continuedBy: number | null,
  spendMicrousd: number | null = 40,
  extra: Partial<RefusedStep['receipt']> = {}
): RefusedStep => ({
  phase,
  refusal: {
    category: 'cryptanalysis',
    beforeOutput: true,
    providerRequestIds: ['req_' + id],
    providerExplanation: explanation,
  },
  receipt: { ...receipt(id, spendMicrousd), ...extra },
  continuedBy: continuedBy === null ? null : fixtureId(continuedBy),
});
const typeSha256 = 'b'.repeat(64);
/** A labelled check of one proof round; every receipt used 100. */
const checkResult = () => ({
  estimate: { ...receipt(11), output: null },
  statementExecution: receipt(12),
  review: { ...receipt(13), typeSha256, verdict: 'matches' as const, note: 'Matches.' },
  backTranslation: {
    typeSha256,
    translation: { ...receipt(14), statement: 'Synthetic.' },
    judge: { ...receipt(15), verdict: 'faithful' as const, reason: 'Synthetic.' },
  },
  fidelity: undefined,
  retriedExecutions: undefined,
  proofExecutions: [receipt(16)],
  spendMicrousd: 600 as number | null,
});
type Mapped = Omit<ReturnType<typeof checkResult>, 'fidelity' | 'retriedExecutions'> & { spendMinimum?: true };
const mapped = (result: object, steps: RefusedStep[]) =>
  withRefusedBy(
    withSpendMinimum(result as never) as never,
    steps,
    billedReceipts(result as never)
  ) as unknown as Mapped & Record<string, any>;
const carried = (value: unknown) => (value as { refusedBy?: Record<string, unknown> } | null | undefined)?.refusedBy;

test('go-v2.74: each declined call goes on the receipt of the call that did its step, and into the total', () => {
  const steps = [
    declinedCall('estimate', 21, 11),
    declinedCall('statement', 22, 12),
    declinedCall('review', 23, 13),
    declinedCall('backtranslate', 24, 14),
    declinedCall('backjudge', 25, 15),
    declinedCall('proof', 26, 16),
  ];
  const sent = mapped(checkResult(), steps);
  const all = [
    sent.estimate,
    sent.statementExecution,
    sent.review,
    sent.backTranslation.translation,
    sent.backTranslation.judge,
    sent.proofExecutions[0],
  ];
  assert.deepEqual(
    all.map(carried),
    [21, 22, 23, 24, 25, 26].map((id) => ({ ...receipt(id, 40), category: 'cryptanalysis', beforeOutput: true }))
  );
  assert.equal(sent.spendMicrousd, 600 + 6 * 40);
  assert.equal(sent.spendMinimum, undefined);
  assert.ok(!JSON.stringify(sent).includes('req_') && !JSON.stringify(sent).includes(explanation));
  // The check's own receipts are otherwise as they were.
  assert.deepEqual(withoutRefusals({ ...sent, spendMicrousd: 600 }), checkResult());
  // Nothing declined, or an unknown call: the result is the one the service has always had.
  assert.deepEqual(mapped(checkResult(), []), checkResult());
});

test('go-v2.74: a refused call’s unreported spend counts as 0 and makes the total a minimum, never unknown', () => {
  const unreported = mapped(checkResult(), [declinedCall('review', 23, 13, null), declinedCall('proof', 26, 16)]);
  assert.equal(carried(unreported.review)?.spendMicrousd, null);
  assert.equal(unreported.spendMicrousd, 640);
  assert.equal(unreported.spendMinimum, true);
  // A measured minimum does the same.
  const least = mapped(checkResult(), [declinedCall('review', 23, 13, 40, { spendMinimum: true })]);
  assert.deepEqual([least.spendMicrousd, least.spendMinimum], [640, true]);
  assert.equal(carried(least.review)?.spendMinimum, true);
  // A step's own unreported spend still leaves the total unknown, and an unknown total is no minimum.
  const unknown = mapped({ ...checkResult(), statementExecution: receipt(12, null), spendMicrousd: null }, [
    declinedCall('review', 23, 13, null),
  ]);
  assert.deepEqual([unknown.spendMicrousd, unknown.spendMinimum], [null, undefined]);
  // An elapsed time that was not measured is left out rather than sent as null.
  const untimed = mapped(checkResult(), [declinedCall('review', 23, 13, 40, { elapsedMs: null })]);
  assert.ok(!('elapsedMs' in carried(untimed.review)!));
});

test('go-v2.74: a retried or superseded fallback call carries its step’s refusal, and the final receipt none', () => {
  // The fallback's first call was rate limited; its retry gave the review.
  const retried = mapped(
    {
      ...checkResult(),
      retriedExecutions: [{ phase: 'review', failure: 'rate_limited', receipt: receipt(17, 100, fable) }],
      spendMicrousd: 700,
    },
    [declinedCall('review', 23, 17)]
  );
  assert.equal(carried(retried.review), undefined);
  assert.equal(carried(retried['retriedExecutions'][0].receipt)?.executionId, fixtureId(23));
  assert.equal(retried.spendMicrousd, 740);
  // The fallback's draft was replaced by a redraft: its receipt is the superseded draft's.
  const redrafted = mapped(
    {
      ...checkResult(),
      fidelity: {
        label: 'matches',
        unread: [],
        redraft: {
          statementExecution: receipt(31, 100, fable),
          review: { ...receipt(32), typeSha256, verdict: 'different', note: 'Differs.' },
          backTranslation: {
            typeSha256,
            translation: { ...receipt(33), statement: 'Synthetic.' },
            judge: { ...receipt(34), verdict: 'different', reason: 'Synthetic.' },
          },
        },
      },
    },
    [declinedCall('statement', 22, 31), declinedCall('backjudge', 25, 34)]
  );
  assert.equal(carried(redrafted.statementExecution), undefined);
  assert.equal(carried(redrafted['fidelity'].redraft.statementExecution)?.executionId, fixtureId(22));
  assert.equal(carried(redrafted['fidelity'].redraft.backTranslation.judge)?.executionId, fixtureId(25));
  // A draft replaced within its session (the display limit) is one execution, so its receipt carries the refusal once.
  const repaired = mapped(checkResult(), [declinedCall('statement', 22, 12)]);
  assert.equal(carried(repaired.statementExecution)?.executionId, fixtureId(22));
  assert.equal(repaired.spendMicrousd, 640);
});

test('go-v2.74: the finish names each fresh refused call once, privately, and says why only for a step’s own receipt', () => {
  // Both models declined the review: the first is carried by the second, which is the review's own receipt.
  const steps = [declinedCall('review', 23, 13), { ...declinedCall('review', 13, null), receipt: receipt(13) }];
  const sent = mapped(checkResult(), steps);
  assert.equal(carried(sent.review)?.executionId, fixtureId(23));
  assert.equal(sent.spendMicrousd, 640);
  const { refusalDetails: details } = refusalDetails(sent as never, steps);
  assert.deepEqual(details, [
    { executionId: fixtureId(23), providerRequestIds: ['req_23'], providerExplanation: explanation },
    {
      executionId: fixtureId(13),
      providerRequestIds: ['req_13'],
      providerExplanation: explanation,
      category: 'cryptanalysis',
      beforeOutput: true,
    },
  ]);
  // Stopped between the refusal and the fallback: the declined call is its step's own receipt, and its cost is counted
  // once, as that receipt's.
  const stopped = mapped(checkResult(), [declinedCall('proof', 16, null, 100)]);
  assert.deepEqual(stopped, checkResult());
  assert.deepEqual(
    refusalDetails(stopped as never, [declinedCall('proof', 16, null, 100)]).refusalDetails?.map(
      ({ executionId, category }) => [executionId, category]
    ),
    [[fixtureId(16), 'cryptanalysis']]
  );
  // An unsaid category is said to be unsaid; a refusal without a request ID, or of a call this check does not hold, is
  // not named.
  const quiet = declinedCall('proof', 16, null);
  assert.equal(
    refusalDetails(checkResult() as never, [{ ...quiet, refusal: { ...quiet.refusal, category: null } }])
      .refusalDetails?.[0]?.category,
    null
  );
  const { providerRequestIds: _ids, ...unnamed } = quiet.refusal;
  assert.deepEqual(refusalDetails(checkResult() as never, [{ ...quiet, refusal: unnamed }]), {});
  assert.deepEqual(refusalDetails(checkResult() as never, [declinedCall('proof', 90, 91)]), {});
  assert.deepEqual(refusalDetails(checkResult() as never, undefined), {});
  // The public record is compared without them.
  assert.deepEqual(recordedFinish({ ...checkResult(), refusalDetails: details }), checkResult());
});

test('go-v2.74: a reused approval’s receipts keep their refusals, unbilled, and their details are not sent again', () => {
  const earlier = borrowedRefusals([declinedCall('statement', 22, 12, null), declinedCall('review', 23, 13)]);
  const steps = [...earlier, declinedCall('proof', 26, 16)];
  const reused = { ...checkResult(), reusedApprovalFrom: fixtureId(50), spendMicrousd: 100 };
  const sent = mapped(reused, steps);
  assert.equal(carried(sent.statementExecution)?.executionId, fixtureId(22));
  assert.equal(carried(sent.review)?.executionId, fixtureId(23));
  // Only the proof is this check's: the borrowed unreported amount does not make its total a minimum.
  assert.deepEqual([sent.spendMicrousd, sent.spendMinimum], [140, undefined]);
  assert.deepEqual(
    refusalDetails(sent as never, steps).refusalDetails?.map(({ executionId }) => executionId),
    [fixtureId(26)]
  );
  // The borrowed receipts are the ones the earlier check recorded.
  const recorded = mapped(checkResult(), [declinedCall('statement', 22, 12, null), declinedCall('review', 23, 13)]);
  assert.deepEqual(sent.review, recorded.review);
  assert.deepEqual(sent.statementExecution, recorded.statementExecution);
  // A re-review holds the earlier check's receipts as the service gave them, and bills its own calls only.
  const rereviewed = mapped(
    {
      ...recorded,
      review: { ...receipt(41, 100, fable), typeSha256, verdict: 'matches', note: 'Matches.' },
      rereviewedFrom: fixtureId(50),
      inheritedProof: true,
      spendMinimum: undefined,
      spendMicrousd: 300,
    },
    [declinedCall('review', 42, 41)]
  );
  assert.equal(carried(rereviewed.statementExecution)?.executionId, fixtureId(22));
  assert.equal(carried(rereviewed.review)?.executionId, fixtureId(42));
  assert.deepEqual([rereviewed.spendMicrousd, rereviewed.spendMinimum], [340, undefined]);
  assert.equal(refusedSpend(steps), 80);
});

const existingLead = {
  url: 'https://github.com/lean-fixture/theorems/blob/' + 'a'.repeat(40) + '/Main.lean#L2',
  repository: 'https://github.com/lean-fixture/theorems',
  commit: 'a'.repeat(40),
  file: 'Main.lean',
  declaration: 'exactClaim',
  kind: 'statement' as const,
  matchesTarget: 'exact' as const,
  leanVersion: null,
  mathlibVersion: null,
};
/** A saved approval of a module-form statement that needs no Lean before its first proof round. */
async function approved(
  t: TestContext,
  script: Call[],
  extra: {
    refusedSteps?: RefusedStep[];
    cap?: number;
    /** Runs the judge's step in the check's directory and returns its receipt. */
    judge?: (directory: string) => Promise<ReturnType<typeof receipt>>;
    /** The proof's lane is an OpenAI model's on this route, which names no fallback. */
    codex?: Mode;
  } = {}
) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-proof-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = 'module\npublic theorem exactClaim : True := by sorry\n';
  await fs.mkdir(path.join(directory, 'statement-project'), { mode: 0o700 });
  await fs.writeFile(path.join(directory, 'statement-project', 'Main.lean'), source, { mode: 0o600 });
  await fs.writeFile(path.join(directory, 'statement.lean'), source, { mode: 0o600 });
  const digest = await verificationTypeDigest('True');
  const own = { declaration: 'exactClaim', relativePath: 'Main.lean', elaboratedType: 'True', typeSha256: digest };
  const evidence = toolchainEvidence;
  const lanes = lanesFor();
  if (extra.codex) onCodex(lanes.proof, extra.codex);
  const { executor, models, requests, starts } = scripted(script);
  const lines: string[] = [];
  const { checklist, targetNote } = answers.verify_review as { checklist: object; targetNote: string };
  // The service requires the back-translation's phase files, so a proof is not paid for without them.
  const judge = (await extra.judge?.(directory)) ?? receipt(15);
  for (const { executionId, route, spendMicrousd } of [receipt(14), ...(extra.judge ? [] : [judge])]) {
    const key = verificationSha256(canonicalTransportJson({ route, spendMicrousd }));
    await fs.writeFile(path.join(directory, `phase-${executionId}-${key}.json`), '{}', { mode: 0o600 });
  }
  const approval = {
    frozen: { ...own, typeRepresentationSha256: 'f'.repeat(64) },
    statement: {
      ...own,
      source: { id: fixtureId(7), sha256: verificationSha256(source), byteLength: Buffer.byteLength(source) },
      origin: { kind: 'existing' as const, noveltyCheckId: fixtureId(6), lead: existingLead },
    },
    statementExecution: null,
    estimate: null,
    review: {
      ...receipt(13),
      typeSha256: digest,
      verdict: 'matches' as const,
      note: 'Matches.',
      targetVerdict: 'faithful' as const,
      targetNote,
      checklist,
    },
    backTranslation: {
      typeSha256: digest,
      translation: { ...receipt(14), statement: 'Synthetic.' },
      judge: { ...judge, verdict: 'faithful' as const, reason: 'Synthetic.' },
    },
    capMicrousd: extra.cap ?? 50_000_000,
    toolchain: evidence,
    sources: verificationInventory(await captureVerificationSources(path.join(directory, 'statement-project'))),
    fidelity: { label: 'matches' as const, unread: [], redraft: null },
    sameProvider: true,
    ...(extra.refusedSteps && { refusedSteps: extra.refusedSteps }),
  };
  const run = (signal: AbortSignal = t.signal) =>
    runVerificationProof(approval as never, {
      ui: {
        line: async (line: string) => void lines.push(line),
        path: async () => {},
        confirm: async () => assert.fail('--yes asks nothing.'),
      } as never,
      resumed: true,
      signal,
      yes: true,
      context: { ...context, noveltyCheckId: fixtureId(6), lean: [existingLead] } as never,
      contextRef: approval.statement.source,
      checkId: fixtureId(9),
      directory,
      leanPath: path.join(directory, 'lean'),
      startedAt: fixtureTime,
      lane: lanes.proof,
      ...(!extra.codex && { fallback: fallbackLane(lanes.proof, () => fable) }),
      spendMinimumLabels: true,
      installation: { directory, bin: directory, packages: directory, evidence } as VerificationToolchain,
      executor,
    });
  return { directory, models, requests, starts, lines, run };
}
/** The task input a proof round's request carries. */
const proofInput = ({ user }: LaunchRequest) => JSON.parse(user.split('Task input (JSON):\n')[1]!.split('\n')[0]!);
const proofLine = 'Opus 5.6 declined the proof (cryptography-related math) · continuing on Fable 5.2';

test('#193: a proof Opus 5.6 declines goes on as the next round on the fallback, which carries the refusal', async (t) => {
  // The fallback's own round then ends without a proof, which needs no Lean check.
  const proof = await approved(t, [{ refused: 'partway', spend: 40 }, { failure: 'invalid_output' }], {
    refusedSteps: [declinedCall('review', 23, 13)],
  });
  const result = await proof.run();
  assert.ok('pending' in result, proof.lines.join('\n'));
  const { pending } = result;
  assert.deepEqual(proof.models, [opus, fable]);
  assert.equal(proof.lines.filter((line) => line === proofLine).length, 1, proof.lines.join('\n'));
  assert.equal(pending.status, 'incomplete');
  assert.match(pending.cause!, /^Formalizer stopped: invalid_output/u);
  // The recorded formalizer is the lane's model; the round says which model ran it.
  assert.equal(pending.formalizer?.modelId, opus);
  assert.deepEqual(
    pending.proofExecutions.map((round) => round.route.modelId),
    [fable]
  );
  // The declined round started from the approved files, and so does the one that does it again.
  const inputs = await Promise.all(
    [1, 2].map(async (number) => {
      const saved = await fs.readFile(path.join(proof.directory, 'proof-' + number, 'proof-dispatch.json'), 'utf8');
      return proofInput(JSON.parse(saved).request).projectFiles;
    })
  );
  assert.deepEqual(inputs[1], inputs[0]);
  // On the wire: the approval's refusal and the proof's, each on its step, and both in the total.
  const { refusedSteps, ...rest } = pending;
  const sent = withRefusedBy(withSpendMinimum(rest), refusedSteps, billedReceipts(rest));
  assert.equal(carried(sent.review)?.executionId, fixtureId(23));
  assert.equal(carried(sent.proofExecutions[0])?.category, 'cryptanalysis');
  assert.equal(sent.spendMicrousd, 3 * 100 + 40 + 100 + 40);
  // Publication finds the round's folder by its execution: the declined round's comes first.
  const [round] = pending.proofExecutions;
  assert.equal(
    await proofRoundDirectory(proof.directory, round!.executionId, 1),
    path.join(proof.directory, 'proof-2')
  );
  assert.equal(await proofRoundDirectory(proof.directory, fixtureId(99), 1), path.join(proof.directory, 'proof-1'));
});

test('#193: a proof both models decline ends as a refusal; the second is the proof’s own round', async (t) => {
  const proof = await approved(t, [{ refused: 'before' }, { refused: 'before', category: null }]);
  const result = await proof.run();
  assert.ok('pending' in result, proof.lines.join('\n'));
  assert.deepEqual(proof.models, [opus, fable]);
  assert.equal(result.pending.status, 'incomplete');
  assert.match(result.pending.cause!, /Anthropic stopped the proof under its safety policy/u);
  const [round] = result.pending.proofExecutions;
  assert.equal(result.pending.proofExecutions.length, 1);
  assert.deepEqual(
    result.pending.refusedSteps?.map(({ receipt, continuedBy }) => [receipt.route.modelId, continuedBy]),
    [
      [opus, round!.executionId],
      [fable, null],
    ]
  );
});

test('#193: a proof interrupted between the refusal and the fallback goes on with the fallback; one the cap stops there records the declined round', async (t) => {
  const stop = new AbortController();
  const proof = await approved(t, [{ refused: 'before', then: () => stop.abort() }, { failure: 'invalid_output' }]);
  assert.deepEqual(await proof.run(stop.signal), { code: EXIT.interrupted });
  assert.deepEqual(proof.models, [opus]);
  const continued = await proof.run();
  assert.ok('pending' in continued, proof.lines.join('\n'));
  assert.deepEqual(proof.models, [opus, fable]);
  assert.equal(continued.pending.refusedSteps?.[0]?.continuedBy, continued.pending.proofExecutions[0]!.executionId);

  // With --yes the cap stops the check before the fallback: the declined round is then the check's own.
  const capped = await approved(t, [{ refused: 'before', spend: 6_000_000 }], { cap: 10_000_000 });
  assert.ok('code' in (await capped.run()), capped.lines.join('\n'));
  assert.deepEqual(capped.models, [opus]);
  const saved = JSON.parse(await fs.readFile(path.join(capped.directory, 'cap-pause.json'), 'utf8'));
  assert.equal(saved.proofExecutions.length, 1);
  assert.equal(saved.spendMicrousd, 3 * 100 + 6_000_000);
  assert.deepEqual(
    saved.refusedSteps.map((step: RefusedStep) => [step.receipt.executionId, step.continuedBy]),
    [[saved.proofExecutions[0].executionId, null]]
  );
});

test('a proof round whose answer was accepted before the stop is judged by its files, with neither a fallback nor a refusal', async (t) => {
  const answer = { kind: 'formalize', summary: 'Synthetic proof.', files: ['Main.lean'] };
  const proof = await approved(t, [{ refused: 'answered', answer, minimum: true }]);
  const result = await proof.run();
  assert.ok('pending' in result, proof.lines.join('\n'));
  assert.deepEqual(proof.models, [opus]);
  assert.ok(!proof.lines.some((line) => /declined|safety policy/u.test(line)), proof.lines.join('\n'));
  // It returned no Lean files, so it proves nothing.
  assert.equal(result.pending.status, 'incomplete');
  assert.doesNotMatch(result.pending.cause ?? '', /refus|safety/u);
  assert.equal(result.pending.refusedSteps, undefined);
  assert.equal(result.pending.proofExecutions.length, 1);
  assert.equal(await spendIsMinimum(proof.directory), true);
});

test('a proof round answered before the stop that fails the local check goes on with another, from the files it left', async (t) => {
  // Refused by the check's own source audit, which comes before any build: no Lean is needed.
  const files = {
    'Main.lean': 'module\npublic theorem exactClaim : True := by trivial\n',
    'Verification.lean': 'module\npublic import Main\npublic theorem restatement : True := by sorry\n',
  };
  const round = {
    refused: 'answered',
    answer: { kind: 'formalize', summary: 'Synthetic proof.', files: Object.keys(files) },
    files,
    minimum: true,
    ledger: refusedLastLedger,
  } as const;
  const failed = /Verification\.lean:3: Forbidden Lean source mechanism: sorry/u;

  const proof = await approved(t, [round, { failure: 'invalid_output' }], { codex: 'subscription' });
  const result = await proof.run();
  assert.ok('pending' in result, proof.lines.join('\n'));
  // With --yes on a subscription the next round is sent, from the files the first one left, and told why they failed.
  assert.deepEqual(proof.models, [sol, sol]);
  assert.ok(!proof.lines.some((line) => /interactively|declined|safety policy/u.test(line)), proof.lines.join('\n'));
  assert.notDeepEqual(proof.starts[0], files);
  assert.deepEqual(proof.starts[1], files);
  const input = proofInput(proof.requests[1]!);
  assert.deepEqual(
    input.projectFiles.map(({ relativePath, sha256 }: { relativePath: string; sha256: string }) => [
      relativePath,
      sha256,
    ]),
    Object.entries(files).map(([name, text]) => [name, verificationSha256(text)])
  );
  assert.equal(input.previousCheck.status, 'failed');
  assert.match(input.previousCheck.cause, failed);
  assert.equal(input.approvedMain.restoredBecause, undefined);
  // The first round's receipt and the check's total still say the spend is a minimum.
  const { refusedSteps, ...rest } = result.pending;
  assert.equal(refusedSteps, undefined);
  assert.deepEqual(
    rest.proofExecutions.map(({ spendMicrousd, spendMinimum }) => [spendMicrousd, spendMinimum]),
    [
      [100, true],
      [100, undefined],
    ]
  );
  const sent = withRefusedBy(withSpendMinimum(rest), refusedSteps, billedReceipts(rest));
  assert.deepEqual([sent.spendMicrousd, sent.spendMinimum], [5 * 100, true]);
  assert.equal(await spendIsMinimum(proof.directory), false);

  // Any other gap in its usage: the files are checked, and --yes pauses before the second round.
  const gap = await approved(t, [{ ...round, ledger: { ...refusedLastLedger, attemptsWithoutUsage: 2 } }], {
    codex: 'subscription',
  });
  assert.ok('code' in (await gap.run()), gap.lines.join('\n'));
  assert.deepEqual(gap.models, [sol]);
  assert.ok(gap.lines.includes('Run verify interactively to start proof attempt 2.'), gap.lines.join('\n'));
  const saved = JSON.parse(await fs.readFile(path.join(gap.directory, 'cap-pause.json'), 'utf8'));
  assert.equal(saved.proofExecutions[0].spendMinimum, true);
  assert.equal(withSpendMinimum(saved).spendMinimum, true);

  // On an API key the amount is not known, so the check pauses with the round's files saved, before their local check.
  const key = await approved(t, [round], { codex: 'api_key' });
  assert.ok('code' in (await key.run()), key.lines.join('\n'));
  assert.deepEqual(key.models, [sol]);
  assert.match(key.lines.join('\n'), /Provider spend is unavailable\. .*its files and measured usage are saved/u);
  const returned = JSON.parse(await fs.readFile(path.join(key.directory, 'proof-1', 'proof-receipt.json'), 'utf8'));
  assert.deepEqual([returned.failure, returned.receipt.spendMicrousd], [null, null]);
  const kept = path.join(key.directory, 'proof-1', 'executions', returned.receipt.executionId, 'computation', 'files');
  assert.deepEqual((await fs.readdir(kept)).sort(), Object.keys(files));
});

test('with --yes a check pauses before its proof for usage nobody can place, not for the request refused after a step’s answer', async (t) => {
  const paused = 'Run verify interactively to start proof attempt 1.';
  const stopped = { refused: 'answered', minimum: true } as const;
  const cases: [string, Call, boolean][] = [
    ['only the refused request', { ...stopped, ledger: refusedLastLedger }, false],
    ['more than one request', { ...stopped, ledger: { ...refusedLastLedger, attemptsWithoutUsage: 2 } }, true],
    [
      'an earlier response',
      {
        ...stopped,
        ledger: {
          ...refusedLastLedger,
          reasons: ['incomplete_response_usage', ...refusedLastLedger.reasons],
          responses: [{ complete: false }, { complete: true }],
        },
      },
      true,
    ],
    [
      'the submission’s own request',
      { ...stopped, ledger: { ...refusedLastLedger, failedAttemptCalls: { ...noCalls, internal: 1 } } },
      true,
    ],
    ['no response at all', { ...stopped, ledger: { ...refusedLastLedger, responses: [] } }, true],
    ['Claude Code’s ledger', { ...stopped, ledger: { ...refusedLastLedger, harness: 'claude_code' } }, true],
    ['a ledger that shows nothing', stopped, true],
  ];
  for (const [name, call, pauses] of cases) {
    const proof = await approved(t, [{ failure: 'invalid_output' }], {
      judge: async (within) => {
        const judged = await (await step(t, 'backjudge', [call], { codex: true, within })).again();
        assert.equal(judged.failure, null, name);
        return judged.receipt as ReturnType<typeof receipt>;
      },
    });
    const result = await proof.run();
    assert.equal(proof.lines.includes(paused), pauses, name + ': ' + proof.lines.join('\n'));
    assert.deepEqual(proof.models, pauses ? [] : [opus], name);
    // Either way the receipt and the total say the spend is a minimum.
    if (!('pending' in result)) continue;
    const { refusedSteps, ...rest } = result.pending;
    assert.equal(rest.backTranslation?.judge?.spendMinimum, true, name);
    assert.equal(withRefusedBy(withSpendMinimum(rest), refusedSteps, billedReceipts(rest)).spendMinimum, true, name);
  }
});

test('an API key’s step stopped after its answer has no known amount, so the check does not go on', async (t) => {
  const call = { refused: 'answered', minimum: true, ledger: refusedLastLedger } as const;
  const proof = await approved(t, [], {
    judge: async (within) => {
      const judged = await (await step(t, 'backjudge', [call], { codex: true, mode: 'api_key', within })).again();
      assert.equal(judged.failure, null);
      assert.equal(judged.receipt.spendMicrousd, null);
      return judged.receipt as ReturnType<typeof receipt>;
    },
  });
  assert.ok('code' in (await proof.run()), proof.lines.join('\n'));
  assert.deepEqual(proof.models, []);
  assert.ok(
    proof.lines.some((line) => line.includes('Provider spend is unavailable')),
    proof.lines.join('\n')
  );
});
