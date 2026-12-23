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
  researchOperations,
  turnAllowanceFor,
  verificationCheckSchema,
  verificationLanesSchema,
  verificationReceipts,
  verificationResultSchema,
  verificationTypeDigest,
  verifyRefusalHolds,
  withRefusedReceipts,
  type VerificationLane,
  type VerifyRefusalDetail,
} from '@coldharvest/contracts/go-v2';
import { fixtureId, fixtureTime, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { EXIT } from '../src/exit-codes.ts';
import { backTranslationLanes } from '../src/launch/verification-backtranslation.ts';
import {
  deliverVerificationResult,
  retainedVerificationDelivery,
  sourceAuditStop,
  stageVerificationDelivery,
} from '../src/launch/verification-delivery.ts';
import {
  borrowedRefusals,
  fallbackLane,
  isDeclined,
  laneReaches,
  recordedFinish,
  refusalDetails,
  refusedSpend,
  refusedSpends,
  type RefusedStep,
  withoutRefusals,
  withRefusedBy,
  withSpendMinimum,
} from '../src/launch/verification-fallback.ts';
import {
  type VerificationPhaseExecutor,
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
import { proofScratchUnavailable } from '../src/launch/verification-scratch.ts';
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

/** A policy's lanes for a check on Opus 5.6, each naming Fable 5.2 as its fallback, or naming none. */
function lanesFor(mode: Mode = 'subscription', fallback = true) {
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
            ...(phase === 'review' && mode === 'api_key' && { harness: 'native_cli' }),
            limits: {
              ...profile.limits,
              ...(phase === 'estimate' && { requests: 3 }),
              ...(phase === 'review' && mode === 'api_key' && { tokenEnforcement: 'observed_usage' }),
            },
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
          ...(fallback && { refusalFallback: { modelId: fable } }),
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

/** Puts a lane on an OpenAI model, through Codex on either route. Such a lane names no fallback. */
function onCodex(lane: Pick<VerificationLane, 'profile' | 'refusalFallback'>, mode: Mode) {
  const { profile } = lane;
  delete lane.refusalFallback;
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
  /** `submit` had refused the answer for control characters alone, and the adapter kept it. */
  provisional?: true;
  /** What the execution's saved usage ledger says. */
  ledger?: object;
  /** The Lean files a proof round leaves in its workspace, by path. */
  files?: Record<string, string>;
  category?: string | null;
  /** HB33: every response ended at the provider's output cap, with nothing accepted (`answered`: an answer was). */
  capped?: true | 'answered';
  /** `output_limit` alone is a session out of room or a local bound. */
  failure?: 'rate_limited' | 'transport' | 'invalid_output' | 'output_limit';
  /** What the call used; null when the provider never reported it. */
  spend?: number | null;
  /** The usage report has a gap: the amount is a minimum. */
  minimum?: boolean;
  /** The adapter could not confirm that the session's process stopped. */
  running?: true;
  /** Nothing was sent: the route cannot run it, or a proof's scratch folder could not be prepared. */
  unsent?: 'route' | 'scratch';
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
  const efforts = () => requests.map(({ task }) => task.model.effort);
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
      const spend = call.unsent ? null : call.spend === undefined ? 100 : call.spend;
      if (spend !== null)
        await writeUsageReport(
          directory,
          {
            // A capped session reports all its usage, and failed: the amount is a minimum all the same.
            ...((call.minimum || call.capped) && { accounting: 'lower_bound', reasons: ['failed_terminal'] }),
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
      const { provider, modelId, effort } = request.task.model;
      // Claude Code's capture keeps the project's files under its scratch root.
      const root = provider === 'anthropic' ? 'scratch/' : '';
      const unsent = call.unsent && (call.unsent === 'scratch' ? 'storage' : 'unsupported_capability');
      const failure = call.refused ? 'refusal' : call.capped ? 'output_limit' : (unsent ?? call.failure ?? null);
      call.then?.();
      const answered = call.refused === 'answered' || call.capped === 'answered';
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
        state: unsent ? 'rejected_before_execution' : failure ? 'unknown' : 'returned',
        failure,
        ...(call.unsent === 'scratch' && { detail: proofScratchUnavailable }),
        usage: null,
        observedTools: [],
        directory,
        // Claude Code binds no terminal frame to a session its output cap ended.
        ...(!call.capped && { responseTerminal: true }),
        ...(call.capped && { profile: { control: { localProcess: call.running ? 'unknown' : 'stopped' } } }),
        research: failure && !answered ? null : parseLaunchResearch(request.task.launch, answer),
        ...(call.files && {
          computation: await writeCapture(
            directory,
            Object.entries(call.files).map(([name, text]) => ({ path: root + name, bytes: Buffer.from(text) }))
          ),
        }),
        ...((call.refused || call.capped) && {
          launch: {
            requests: 1,
            harnessRetries: 0,
            issues: [],
            terminalStatus: null,
            outputCaptured: true,
            ...(call.capped && { outputCapped: true }),
            ...(call.refused && {
              refusals: [
                {
                  category: call.category === undefined ? 'cryptanalysis' : call.category,
                  explanation,
                  continued: false,
                },
              ],
              refusalRequestIds: [requestId],
              refusedBeforeOutput: call.refused === 'before',
            }),
            ...(answered && {
              submitted: true,
              submissions: call.provisional
                ? { calls: 1, accepted: 0, rejected: 1 }
                : { calls: 1, accepted: 1, rejected: 0 },
            }),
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
  return { executor, models, requests, starts, efforts };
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
    remaining = 10_000_000,
    unasked,
    admittedFloor,
    editions,
    checked = false,
    limits = true,
  }: {
    mode?: Mode;
    fallback?: boolean;
    /** The step's lane is an OpenAI model's. */
    codex?: boolean;
    /** The check's own directory, when the step is part of one. */
    within?: string;
    /** The statement is checked by Lean before it is submitted, as in a real check. */
    checked?: boolean;
    /** The session can record a capped call. */
    limits?: boolean;
    /** What the check's stop leaves the step. */
    remaining?: number;
    /** What is left of the amount agreed to, in a check that goes on unasked. */
    unasked?: number;
    /** The check's largest call before the step. */
    admittedFloor?: number;
    editions?: () => Promise<{ linkedUrl: string; edition: string; url: string }[]>;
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
  const lanes = lanesFor(mode, fallback);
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
  const { executor, models, requests, efforts } = scripted(script);
  const lines: string[] = [];
  const declines = fallbackLane(lane);
  const again = (signal: AbortSignal = t.signal, recoverOnly = false) =>
    runVerificationPhase(inputs[phase] as never, lane, phase === 'review' ? { typeRepresentation: 'True' } : {}, {
      directory,
      evidenceDirectory: directory,
      executor,
      recoverOnly,
      ...(declines && { fallback: declines }),
      lowerEffortRetry: limits,
      ...(editions && { archivedCitationEditions: editions }),
      ...((repair || checked) && {
        statementCheck: {
          sources: [],
          toolchain: { directory, bin: directory, packages: directory, evidence: toolchainEvidence },
        },
      }),
      ...(repair && {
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
      remainingMicrousd: remaining,
      ...(unasked !== undefined && { unaskedMicrousd: unasked }),
      ...(admittedFloor && { admittedFloorMicrousd: admittedFloor }),
      spendMinimumLabels: true,
      signal,
    });
  const declinedLines = () => lines.filter((line) => line.includes(' declined '));
  return { directory, models, requests, efforts, lines, declinedLines, again };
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
      const [declined] = result.refused.filter(isDeclined);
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

test('an answer `submit` had not accepted is no answer when the provider stops the session: the step goes on with the fallback', async (t) => {
  const f = await step(t, 'review', [{ refused: 'answered', provisional: true }, {}]);
  const result = await f.again();
  assert.deepEqual(f.models, [opus, fable]);
  assert.equal(result.failure, null);
  assert.equal(result.refused.length, 1);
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
      result.refused
        .filter(isDeclined)
        .map(({ receipt, continuedBy, refusal }) => [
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

test('#193: a declined step goes on only within an API key’s stop; a subscription’s step is finished', async (t) => {
  const script = (): Call[] => [{ refused: 'before', spend: 6_000_000 }, {}];
  const line = 'The stop on your API key leaves no room to do this step on Fable 5.2.';
  // The room a retry needs: what the declined call cost, beside what it left.
  for (const [remaining, goesOn] of [
    [6_000_000, false],
    [11_999_999, false],
    [12_000_000, true],
  ] as const) {
    const f = await step(t, 'review', script(), { mode: 'api_key', remaining });
    const result = await f.again();
    assert.deepEqual(f.models, goesOn ? [opus, fable] : [opus]);
    assert.equal(result.failure, goesOn ? null : 'refusal');
    assert.equal(f.lines.includes(line), !goesOn);
    assert.equal(result.refused[0]!.continuedBy === null, !goesOn);
  }
  // An earlier failed call's cost counts as the declined one's does.
  const failed = await step(
    t,
    'review',
    [{ failure: 'rate_limited', spend: 6_000_000 }, { refused: 'before', spend: 1_000_000 }, {}],
    { mode: 'api_key', remaining: 12_000_000 }
  );
  assert.equal((await failed.again()).failure, 'refusal');
  assert.deepEqual(failed.models, [opus, opus]);
  const owned = await step(t, 'review', script(), { remaining: 6_000_000 });
  assert.equal((await owned.again()).failure, null);
  assert.deepEqual(owned.models, [opus, fable]);
});

test('#193: the fallback reads the citation editions the declined draft was given', async (t) => {
  let looked = 0;
  const stop = new AbortController();
  const f = await step(t, 'statement', [{ refused: 'before', then: () => stop.abort() }, {}], {
    editions: async () => [
      {
        linkedUrl: 'https://arxiv.org/abs/2611.00001',
        edition: 'v' + ++looked,
        url: 'https://arxiv.org/abs/2611.00001v1',
      },
    ],
  });
  // Also when the check was interrupted between the two.
  await assert.rejects(f.again(stop.signal), { name: 'AbortError' });
  assert.deepEqual(f.models, [opus]);
  await f.again();
  assert.deepEqual(f.models, [opus, fable]);
  assert.equal(looked, 1);
  assert.deepEqual(
    f.requests.map((request) => proofInput(request).archivedCitationEditions[0].edition),
    ['v1', 'v1']
  );
});

test('#193: a declined statement draft leaves its phase file though its usage was never reported', async (t) => {
  const f = await step(t, 'statement', [{ refused: 'partway', spend: null }, {}], { checked: true });
  const result = await f.again();
  assert.deepEqual(f.models, [opus, fable]);
  const names = await files(f.directory);
  for (const { executionId } of [result.refused[0]!.receipt, result.receipt])
    assert.equal(names.filter((name) => name.startsWith('phase-' + executionId)).length, 1, names.join(' '));
});

test('#193: each declined call is one amount, so the next call’s room is the largest of them, not their sum', () => {
  const call = (spendMicrousd: number | null, continuedBy: string | null = fixtureId(50)) =>
    ({ continuedBy, receipt: { spendMicrousd } }) as RefusedStep;
  // The one that is its step's own receipt is counted there.
  const steps = [call(3_000_000), call(4_000_000), call(null), call(5_000_000, null)];
  assert.deepEqual(refusedSpends(steps), [3_000_000, 4_000_000, 0]);
  assert.equal(refusedSpend(steps), 7_000_000);
});

test('go-v2.74: a lane’s fallback is the same lane with only its model replaced, and names none itself', () => {
  assert.equal(fallbackLane(lanesFor('subscription', false).review), undefined);
  const { estimate, statement, review, proof } = lanesFor();
  // The back-translation and its judge are the review's lane, so they share its fallback.
  for (const lane of [estimate, statement, review, proof, ...Object.values(backTranslationLanes(review))]) {
    const { refusalFallback, ...same } = lane;
    assert.deepEqual(refusalFallback, { modelId: fable });
    const { profile } = same;
    assert.deepEqual(fallbackLane(lane), {
      ...same,
      profile: { ...profile, model: { ...profile.model, modelId: fable } },
    });
  }
});

/** The steps that start at max; the planning estimate is at low, below which there is nothing. */
const lowerable = phases.filter((phase) => phase !== 'estimate');
test('go-v2.77: a saved review stands on its lane’s route, or where its declined and capped calls took it', () => {
  const { review } = lanesFor();
  const declined = declinedCall('review', 23, 13);
  const capped = cappedCall('review', 24, 13);
  const reached = (steps: RefusedStep[]) =>
    [route(opus), route(opus, 'xhigh'), route(fable), route(fable, 'xhigh'), route(opus, 'low')].map((at) =>
      laneReaches(review, 'review', steps, at)
    );
  assert.deepEqual(reached([]), [true, false, false, false, false]);
  assert.deepEqual(reached([declined]), [false, false, true, false, false]);
  assert.deepEqual(reached([capped]), [true, true, false, false, false]);
  assert.deepEqual(reached([declined, capped]), [false, false, true, true, false]);
  // Another phase's calls say nothing of the review.
  assert.deepEqual(reached([cappedCall('statement', 25, 12)]), [true, false, false, false, false]);
});

const noReceipts = {
  estimate: null,
  statementExecution: null,
  review: null,
  proofExecutions: [],
};
const cappedLine = (phase: Phase, model = 'Opus 5.6') =>
  `${model} hit its output limit on ${stepNames[phase]} at max effort · trying once more at xhigh`;
/** Each call another one followed, as [model, effort, what ended it], and whether the step's own receipts name it. */
const followed = (refused: readonly RefusedStep[]) =>
  refused.map((step) => [
    step.receipt.route.modelId,
    step.receipt.route.effort,
    isDeclined(step) ? 'declined' : 'capped',
  ]);

test('HB33: a verify step that ends at the output cap with nothing accepted is done once more, one effort lower', async (t) => {
  for (const phase of lowerable) {
    const run = await step(t, phase, [{ capped: true, spend: 40 }, { spend: 100 }]);
    const result = await run.again();
    assert.deepEqual(run.models, [opus, opus], phase);
    assert.deepEqual(run.efforts(), ['max', 'xhigh'], phase);
    // The same step, from the same input.
    assert.equal(run.requests[1]!.user, run.requests[0]!.user, phase);
    assert.equal(run.requests[1]!.system, run.requests[0]!.system, phase);
    assert.equal(result.failure, null, phase);
    assert.ok(result.output, phase);
    assert.deepEqual(result.receipt.route, route(opus, 'xhigh'), phase);
    assert.equal(result.receipt.spendMicrousd, 100, phase);
    assert.equal(result.earlier, null, phase);
    const [capped] = result.refused;
    assert.deepEqual(
      result.refused,
      [
        {
          phase,
          outputCapped: true,
          receipt: { ...capped!.receipt, route: route(opus), spendMicrousd: 40 },
          continuedBy: result.receipt.executionId,
        },
      ],
      phase
    );
    assert.deepEqual(run.lines, [cappedLine(phase)], phase);
    // A continued check keeps what it did, and says nothing twice.
    const restored = await run.again();
    assert.equal(run.models.length, 2, phase);
    assert.deepEqual([restored.receipt, restored.refused], [result.receipt, result.refused], phase);
    assert.equal(run.lines.filter((line) => line === cappedLine(phase)).length, 1, phase);
    const progress = await savedVerificationProgress(run.directory);
    assert.equal(progress.unknownSpend, false, phase);
    if (phase !== 'backjudge' && phase !== 'backtranslate') assert.equal(progress.spentMicrousd, 140, phase);
  }
});

test('HB33: a step capped again ends as an output limit always has, with the first call beside it', async (t) => {
  for (const phase of lowerable) {
    const run = await step(t, phase, [{ capped: true }, { capped: true }]);
    const result = await run.again();
    assert.deepEqual(run.efforts(), ['max', 'xhigh'], phase);
    assert.deepEqual(
      [result.failure, result.output, result.receipt.route.effort],
      ['output_limit', null, 'xhigh'],
      phase
    );
    assert.deepEqual(
      result.refused.map(({ receipt, continuedBy }) => [receipt.route.effort, continuedBy]),
      [['max', result.receipt.executionId]],
      phase
    );
    assert.deepEqual((await run.again()).refused, result.refused, phase);
    assert.equal(run.models.length, 2, phase);
  }
});

test('HB33: nothing else is done again at a lower effort', async (t) => {
  const ends = async (phase: Phase, call: Call, options: Parameters<typeof step>[3] = {}) => {
    const run = await step(t, phase, [call], options);
    const result = await run.again();
    assert.deepEqual([run.models.length, result.refused], [1, []], phase);
    return { ...result, lines: run.lines };
  };
  for (const phase of phases) {
    // A session out of room, or this client's own bound; and a session that cannot record a capped call.
    assert.equal((await ends(phase, { failure: 'output_limit' })).failure, 'output_limit', phase);
    assert.equal((await ends(phase, { capped: true }, { limits: false })).failure, 'output_limit', phase);
    // One whose process may still be running: another call beside it could be paid for twice.
    assert.equal((await ends(phase, { capped: true, running: true })).failure, 'output_limit', phase);
    // An answer accepted before the cap is the step's.
    const answered = await ends(phase, { capped: 'answered' });
    assert.deepEqual([answered.failure, !!answered.output], [null, true], phase);
  }
  // Nothing is below low.
  assert.equal((await ends('estimate', { capped: true })).failure, 'output_limit');
});

test('HB33: usage a capped session never reported holds up an API key’s step only', async (t) => {
  for (const phase of lowerable) {
    const run = await step(t, phase, [{ capped: true, spend: null }, {}], { checked: phase === 'statement' });
    const result = await run.again();
    assert.deepEqual([result.failure, run.efforts()], [null, ['max', 'xhigh']], phase);
    assert.equal(result.refused[0]!.receipt.spendMicrousd, null, phase);
    // Its phase file is published with the check, as a measured call's is.
    const id = result.refused[0]!.receipt.executionId;
    assert.ok(
      (await files(run.directory)).some((name) => name.startsWith('phase-' + id)),
      phase
    );
  }
  const lowered = { ...checkResult(), statementExecution: { ...receipt(12), route: route(opus, 'xhigh') } };
  const capped = { ...cappedCall('statement', 22, 12), receipt: receipt(22, null) } as RefusedStep;
  const sent = withRefusedBy(lowered as never, [capped]) as Sent;
  assert.deepEqual([sent['spendMicrousd'], sent['spendMinimum']], [600, true]);
  assert.deepEqual(sent['statementExecution'].limitedBy, receipt(22, null));
});

test('HB33: a capped step is done again only with room for another call like it', async (t) => {
  const call = { capped: true, spend: 6_000_000 } as const;
  const short = await step(t, 'review', [call], { remaining: 11_999_999 });
  const result = await short.again();
  assert.deepEqual([short.models.length, result.failure, result.refused], [1, 'output_limit', []]);
  assert.deepEqual(short.lines, [
    'Opus 5.6 hit its output limit on the statement review at max effort. This check has no room left to try it again at xhigh.',
  ]);
  // The step ends there, so its usage is a minimum the next proof round asks about; not so once it goes on.
  assert.equal(await spendIsMinimum(short.directory), true);
  const enough = await step(t, 'review', [call, {}], { remaining: 12_000_000 });
  const done = await enough.again();
  assert.deepEqual([done.failure, enough.efforts()], [null, ['max', 'xhigh']]);
  assert.equal(done.refused[0]!.receipt.spendMinimum, true);
  assert.equal(await spendIsMinimum(enough.directory), false);
  // Nor may it use the room the step's own admission left for a call as large as the check's largest so far.
  const small = { capped: true, spend: 1_000_000 } as const;
  const floor = { admittedFloor: 6_000_000 };
  const below = await step(t, 'statement', [small], { ...floor, remaining: 6_999_999 });
  assert.deepEqual([(await below.again()).failure, below.lines.length], ['output_limit', 1]);
  const above = await step(t, 'statement', [small, {}], { ...floor, remaining: 7_000_000 });
  assert.deepEqual([(await above.again()).failure, above.efforts()], [null, ['max', 'xhigh']]);
  // A failed session's amount is only a minimum, which an API key's never settles on: the step ends as it always has.
  const key = await step(t, 'review', [call], { mode: 'api_key' });
  const unknown = await key.again();
  assert.deepEqual([key.models.length, unknown.receipt.spendMicrousd, unknown.refused, key.lines], [1, null, [], []]);
});

test('HB33: in a check that goes on unasked, a step’s own calls go on until what was agreed to is spent', async (t) => {
  const [capped, failed] = [
    { capped: true, spend: 6_000_000 },
    { failure: 'transport', spend: 3_000_000 },
  ] as const;
  // Whether the cap has less room than another call as large, or was raised far above what was agreed to: only what is
  // left of the latter counts.
  for (const remaining of [7_000_000, 80_000_000])
    for (const [script, unasked, calls] of [
      [[capped, {}], 6_000_001, 2],
      [[capped, {}], 6_000_000, 1],
      [[failed, {}], 3_000_001, 2],
      [[failed, {}], 3_000_000, 1],
      // The capped call and the failed one after it count together.
      [[capped, failed, {}], 9_000_001, 3],
      [[capped, failed, {}], 9_000_000, 2],
      // A model that declines hands the step on whatever is left; a call that then fails is not retried without any.
      [[{ refused: 'before', spend: 6_000_000 }, failed, {}], 5_000_000, 2],
    ] as const) {
      const f = await step(t, 'review', [...script], { remaining, unasked });
      await f.again();
      assert.equal(f.models.length, calls, JSON.stringify([script, remaining, unasked]));
    }
});

test('HB33: a try at a lower effort that was never sent is no call of the step: the capped one stays its own', async (t) => {
  for (const phase of lowerable)
    for (const [before, moved, earlier] of [
      [[], [], null],
      [[{ refused: 'before' }], [[opus, 'max', 'declined']], null],
      [[{ failure: 'transport' }], [], 'transport'],
    ] as [Call[], string[][], string | null][]) {
      const run = await step(t, phase, [...before, { capped: true }, { unsent: 'route' }]);
      const label = phase + ' ' + JSON.stringify(before);
      const result = await run.again();
      assert.deepEqual(run.efforts().at(-1), 'xhigh', label);
      const capped = run.requests.at(-2)!;
      assert.deepEqual([result.failure, result.receipt.executionId], ['output_limit', capped.executionId], label);
      assert.equal(result.receipt.route.effort, 'max', label);
      assert.deepEqual(followed(result.refused), moved, label);
      assert.ok(
        result.refused.every(({ continuedBy }) => continuedBy === capped.executionId),
        label
      );
      assert.equal(result.earlier?.failure ?? null, earlier, label);
      // What it used is only a minimum, which nothing after it places: the next proof round asks first.
      assert.equal(result.receipt.spendMinimum, true, label);
      assert.equal(await spendIsMinimum(run.directory), true, label);
      assert.equal(run.lines.at(-1), 'The try at xhigh effort was not sent: unsupported_capability.', label);
      // From what was saved, the same again, and nothing more is sent or said of it.
      const said = run.lines.filter((line) => line.includes('was not sent')).length;
      const restored = await run.again();
      assert.deepEqual([restored.receipt, restored.refused], [result.receipt, result.refused], label);
      assert.equal(run.models.length, before.length + 2, label);
      assert.equal(run.lines.filter((line) => line.includes('was not sent')).length, said, label);
    }
});

test('HB33: a lower-effort call that was sent stays the step’s though its own retry was not', async (t) => {
  for (const phase of lowerable) {
    const run = await step(t, phase, [{ capped: true }, { failure: 'transport', spend: 70 }, { unsent: 'route' }]);
    for (const result of [await run.again(), await run.again()]) {
      const [capped, paid, unsent] = run.requests.map(({ executionId }) => executionId);
      assert.deepEqual([result.failure, result.receipt.executionId], ['unsupported_capability', unsent], phase);
      const { executionId, spendMicrousd, route: at } = result.earlier!.receipt;
      assert.deepEqual([executionId, spendMicrousd, at.effort], [paid, 70, 'xhigh'], phase);
      assert.deepEqual(followed(result.refused), [[opus, 'max', 'capped']], phase);
      assert.deepEqual([result.refused[0]!.receipt.executionId, result.refused[0]!.continuedBy], [capped, paid], phase);
    }
    assert.equal(run.models.length, 3, phase);
  }
});

test('HB33: the lower effort reads the citation editions the capped draft was given, not those of a failed one before it', async (t) => {
  let looked = 0;
  const f = await step(t, 'statement', [{ failure: 'transport' }, { capped: true }, {}], {
    editions: async () => [
      {
        linkedUrl: 'https://arxiv.org/abs/2611.00001',
        edition: 'v' + ++looked,
        url: 'https://arxiv.org/abs/2611.00001v1',
      },
    ],
  });
  assert.equal((await f.again()).failure, null);
  assert.deepEqual(
    f.requests.map((request) => proofInput(request).archivedCitationEditions[0].edition),
    ['v1', 'v2', 'v2']
  );
});

test('HB33: a cap and a refusal each move a step once, in either order, beside its one retry', async (t) => {
  const scenarios: [string, Call[], string[], ReturnType<typeof followed>][] = [
    // The lower effort's call follows the refusal rule: the fallback goes on at that effort.
    [
      'capped, declined',
      [{ capped: true }, { refused: 'before' }, {}],
      [`${opus} max`, `${opus} xhigh`, `${fable} xhigh`],
      [
        [opus, 'max', 'capped'],
        [opus, 'xhigh', 'declined'],
      ],
    ],
    [
      'declined, capped',
      [{ refused: 'before' }, { capped: true }, {}],
      [`${opus} max`, `${fable} max`, `${fable} xhigh`],
      [
        [opus, 'max', 'declined'],
        [fable, 'max', 'capped'],
      ],
    ],
    [
      'failed, capped',
      [{ failure: 'transport' }, { capped: true }, {}],
      [`${opus} max`, `${opus} max`, `${opus} xhigh`],
      [[opus, 'max', 'capped']],
    ],
    [
      'capped, failed',
      [{ capped: true }, { failure: 'transport' }, {}],
      [`${opus} max`, `${opus} xhigh`, `${opus} xhigh`],
      [[opus, 'max', 'capped']],
    ],
    [
      'capped, failed, declined',
      [{ capped: true }, { failure: 'transport' }, { refused: 'before' }, {}],
      [`${opus} max`, `${opus} xhigh`, `${opus} xhigh`, `${fable} xhigh`],
      [
        [opus, 'max', 'capped'],
        [opus, 'xhigh', 'declined'],
      ],
    ],
  ];
  for (const phase of lowerable)
    for (const [name, script, ran, moved] of scenarios) {
      const label = phase + ': ' + name;
      const run = await step(t, phase, script);
      const result = await run.again();
      assert.deepEqual(
        run.requests.map(({ task: { model } }) => model.modelId + ' ' + model.effort),
        ran,
        label
      );
      assert.equal(result.failure, null, label);
      assert.deepEqual(followed(result.refused), moved, label);
      // Each is named by the first of the step's own receipts after it, and the contract accepts that order.
      const own = [...(result.earlier ? [result.earlier.receipt] : []), result.receipt];
      const retried = own.map((receipt) => ({ phase: phase as 'review', failure: 'transport' as const, receipt }));
      const sent = withRefusedBy(
        { ...noReceipts, retriedExecutions: retried, spendMicrousd: null } as never,
        result.refused
      ) as { retriedExecutions: { receipt: RefusedStep['receipt'] }[] };
      const receipts = sent.retriedExecutions.map(({ receipt }) => receipt);
      assert.ok(receipts.every(verifyRefusalHolds), label);
      assert.equal(withRefusedReceipts(receipts).length, ran.length, label);
      if (name === 'capped, failed')
        assert.deepEqual(
          receipts.map(({ limitedBy }) => limitedBy?.route.effort),
          ['max', undefined],
          label
        );
      // From what was saved, the same again.
      const restored = await run.again();
      assert.deepEqual([restored.receipt, restored.refused], [result.receipt, result.refused], label);
      assert.equal(run.models.length, ran.length, label);
      const progress = await savedVerificationProgress(run.directory);
      if (phase === 'statement' || phase === 'review')
        assert.deepEqual([progress.spentMicrousd, progress.unknownSpend], [ran.length * 100, false], label);
    }
});

test('HB33: a step interrupted after the cap goes on at the lower effort; one that only recovers starts nothing', async (t) => {
  const stop = new AbortController();
  const run = await step(t, 'review', [{ capped: true, spend: 40, then: () => stop.abort() }, {}]);
  await assert.rejects(run.again(stop.signal), { name: 'AbortError' });
  assert.deepEqual(run.efforts(), ['max']);
  const recovered = await run.again(t.signal, true);
  assert.deepEqual([recovered.failure, recovered.refused, run.models.length], ['output_limit', [], 1]);
  const result = await run.again();
  assert.deepEqual([result.failure, run.efforts()], [null, ['max', 'xhigh']]);
  assert.equal(result.refused[0]!.continuedBy, result.receipt.executionId);
});

const route = (modelId: string, effort: 'low' | 'xhigh' | 'max' = 'max') => ({
  provider: 'anthropic' as const,
  mode: 'subscription' as const,
  modelId,
  effort,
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
  receipt: { ...receipt(id, spendMicrousd), route: route(opus, phase === 'estimate' ? 'low' : 'max'), ...extra },
  continuedBy: continuedBy === null ? null : fixtureId(continuedBy),
});

/** HB33: a call of `phase` at max that ended at the output cap. */
const cappedCall = (phase: RefusedStep['phase'], id: number, continuedBy: number, modelId = opus): RefusedStep => ({
  phase,
  outputCapped: true,
  receipt: receipt(id, 40, modelId),
  continuedBy: fixtureId(continuedBy),
});

const trueSha256 = await verificationTypeDigest('True');
const statementSource = 'module\npublic theorem exactClaim : True := by sorry\n';
const statementEvidence = {
  declaration: 'exactClaim',
  relativePath: 'Main.lean',
  elaboratedType: 'True',
  typeSha256: trueSha256,
  source: {
    id: fixtureId(7),
    sha256: verificationSha256(statementSource),
    byteLength: Buffer.byteLength(statementSource),
  },
  origin: { kind: 'written' as const },
};
const { kind: _review, catalogClaim: _none, ...matching } = answers.verify_review as Record<string, unknown>;
const { kind: _judge, ...faithful } = answers.verify_backjudge as Record<string, unknown>;
const translationOf = (translation: object, judge: object | null) => ({
  typeSha256: trueSha256,
  translation: { ...translation, statement: 'Synthetic.' },
  judge: judge && { ...judge, ...faithful },
});
/** A labelled check of one proof round, as `verify` saves it; every receipt used 100, and `ran` ran on the fallback. */
const checkResult = (...ran: number[]) => {
  const own = (id: number) => receipt(id, 100, ran.includes(id) ? fable : opus);
  return {
    status: 'incomplete' as const,
    cause: 'Synthetic.',
    formalizer: route(opus),
    estimate: {
      ...own(11),
      route: route(ran.includes(11) ? fable : opus, 'low'),
      output: answers.verify_estimate,
    },
    statement: statementEvidence,
    statementExecution: own(12),
    review: { ...own(13), typeSha256: trueSha256, ...matching },
    backTranslation: translationOf(own(14), own(15)),
    fidelity: { label: 'matches' as const, unread: [], redraft: null },
    toolchain: null,
    checker: null,
    proofExecutions: [own(16)],
    capMicrousd: 50_000_000,
    spendMicrousd: 600 as number | null,
    elapsedMs: 60,
  };
};
const reviewOnly = (result: object) => {
  const { fidelity: _label, backTranslation: _blind, ...rest } = result as ReturnType<typeof checkResult>;
  const unread = { verdict: null, note: null, targetVerdict: null, targetNote: null, checklist: null };
  return { ...rest, review: { ...rest.review, ...unread }, proofExecutions: [], spendMicrousd: 300 };
};

type Sent = Record<string, any>;
const keyless = ({ protocol: _protocol, idempotencyKey: _key, ...body }: Sent): Sent => body;
/**
 * What the service is sent for a saved delivery, by the code that sends it: the statement's checkpoint (null when it
 * does not stand) and the finish, each as the vendored contract parses it, with the finish's private half apart, and
 * the published files' paths. The record it answers with is what the contract's check is.
 */
async function send(t: TestContext, directory: string, pending: unknown, lanes = lanesFor()) {
  const bodies = new Map<string, string>();
  let stored = Buffer.alloc(0);
  let manifest: string[] = [];
  let artifacts = 0;
  const service = {
    async call(name: 'finishVerificationCheck', _params: unknown, body: unknown) {
      const sent = (await researchOperations[name].body.parseAsync(body)) as Sent;
      if (/Artifact$/u.test(name)) {
        const { sha256, byteLength } = sent;
        return {
          artifact: { id: fixtureId(200 + (/^register/u.test(name) ? ++artifacts : artifacts)), sha256, byteLength },
        };
      }
      bodies.set(name, JSON.stringify(sent));
      if (name !== 'finishVerificationCheck') return {};
      // The service's record: everything but the private half.
      const { refusalDetails: _private, ...result } = keyless(sent);
      stored = Buffer.from(
        JSON.stringify({
          ...result,
          id: fixtureId(9),
          checkedAt: fixtureTime,
          attemptId: fixtureId(2),
          targetId: fixtureId(3),
          targetVersionId: fixtureId(4),
          resultRevisionId: fixtureId(5),
          contributorId: fixtureId(8),
          attestation: 'client-attested',
        })
      );
      return { check: { id: fixtureId(199), sha256: verificationSha256(stored), byteLength: stored.byteLength } };
    },
    async putVerificationChunk({ body }: { body: Buffer }) {
      const text = body.toString('utf8');
      if (text.startsWith('{"files":')) manifest = JSON.parse(text).files.map((file: Sent) => file['relativePath']);
      assert.ok(!text.includes('req_') && !text.includes(explanation), text);
    },
    getContent: async () => stored,
  };
  const code = await deliverVerificationResult(
    directory,
    {
      id: fixtureId(9),
      idempotencyKey: fixtureId(1),
      replayed: false,
      context: statementEvidence.source,
      lanes,
    } as never,
    { idempotencyKey: fixtureId(1), attemptId: fixtureId(2), resultRevisionId: fixtureId(5) } as never,
    pending as never,
    path.join(directory, 'lean'),
    {
      service: service as never,
      receipt: 'a'.repeat(43),
      signal: t.signal,
      ui: { line: async () => {}, exact: async () => {}, path: async () => {} } as never,
      index: { file: path.join(directory, 'index'), upsert: async () => null } as never,
      localPaths: async () => new Map(),
      retainedOnly: true,
    }
  );
  assert.equal(code, EXIT.ok);
  const parsed = (name: string) => (bodies.has(name) ? keyless(JSON.parse(bodies.get(name)!)) : null);
  const { refusalDetails: details, ...finish } = parsed('finishVerificationCheck')!;
  const checkpoint = parsed('checkpointVerificationStatement');
  return { finish, details: details as VerifyRefusalDetail[] | undefined, checkpoint, manifest, bodies };
}

/** Saves `result` as a check with these declined calls, its phase files but `missing` on this machine, and sends it. */
async function delivered(
  t: TestContext,
  result: object,
  steps?: RefusedStep[],
  { missing = [], lanes }: { missing?: number[]; lanes?: ReturnType<typeof lanesFor> } = {}
) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-delivery-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { receipts } = verificationReceipts(result as never);
  for (const { executionId, route, spendMicrousd } of [...receipts, ...(steps ?? []).map((step) => step.receipt)]) {
    if (missing.some((id) => fixtureId(id) === executionId)) continue;
    const key = verificationSha256(canonicalTransportJson({ route, spendMicrousd }));
    await fs.writeFile(path.join(directory, `phase-${executionId}-${key}.json`), '{}', { mode: 0o600 });
  }
  const bytes = Buffer.from(statementSource);
  const pending = await stageVerificationDelivery(
    directory,
    { ...result, ...(steps && { refusedSteps: steps }) } as never,
    [{ relativePath: 'evidence/statement.lean', bytes, sha256: verificationSha256(bytes) }]
  );
  assert.deepEqual(await retainedVerificationDelivery(directory), pending);
  return send(t, directory, pending, lanes);
}
const carried = (value: unknown) => (value as { refusedBy?: Record<string, unknown> } | null | undefined)?.refusedBy;
const phaseFile = (id: number) => 'evidence/phase-' + fixtureId(id) + '.json';
/** A result as its finish holds it: published, with the statement's source and the manifest under their own IDs. */
const asSent = ({ statement, manifest: _manifest, ...rest }: Sent) => ({
  ...rest,
  statement: { ...statement, source: { ...statement.source, id: null } },
});

test('go-v2.74: each declined call goes on the receipt of the call that did its step, and into the total', async (t) => {
  const steps = [
    declinedCall('estimate', 21, 11),
    declinedCall('statement', 22, 12),
    declinedCall('review', 23, 13),
    declinedCall('backtranslate', 24, 14),
    declinedCall('backjudge', 25, 15),
    declinedCall('proof', 26, 16),
  ];
  const result = checkResult(11, 12, 13, 14, 15, 16);
  // One of the declined calls' phase files is not on this machine.
  const { finish, checkpoint, details, manifest, bodies } = await delivered(t, result, steps, { missing: [24] });
  const receipts = (sent: Sent) => [
    sent['estimate'],
    sent['statementExecution'],
    sent['review'],
    sent['backTranslation'].translation,
    sent['backTranslation'].judge,
  ];
  const expected = steps.map(({ receipt }) => ({ ...receipt, category: 'cryptanalysis', beforeOutput: true }));
  assert.deepEqual([...receipts(finish), finish['proofExecutions'][0]].map(carried), expected);
  assert.deepEqual(receipts(checkpoint!).map(carried), expected.slice(0, 5));
  assert.equal(finish['spendMicrousd'], 600 + 6 * 40);
  assert.equal(finish['spendMinimum'], undefined);
  assert.deepEqual(
    details,
    [21, 22, 23, 24, 25, 26].map((id) => ({
      executionId: fixtureId(id),
      providerRequestIds: ['req_' + id],
      providerExplanation: explanation,
    }))
  );
  // Only the finish's private half says what the provider did.
  assert.ok(!bodies.get('checkpointVerificationStatement')!.includes('req_'));
  assert.ok(!JSON.stringify(finish).includes('req_') && !JSON.stringify(finish).includes(explanation));
  // The declined calls' files are published after the check's own; the missing one is no error.
  assert.deepEqual(
    manifest.filter((name) => name.includes('/phase-')),
    [11, 12, 13, 14, 15, 16, 21, 22, 23, 25, 26].map(phaseFile)
  );
  // The check's own receipts are otherwise as they were.
  assert.deepEqual(asSent(withoutRefusals({ ...finish, spendMicrousd: 600 } as Sent)), asSent(result));
  // Nothing declined: the result is the one the service has always had.
  const plain = await delivered(t, checkResult(), []);
  assert.deepEqual([asSent(plain.finish), plain.details], [asSent(checkResult()), undefined]);
});

test('go-v2.77: each capped call goes on the first of its step’s receipts after it, and into the total', async (t) => {
  const result = checkResult(14);
  const lowered = <R extends object>(own: R, modelId = opus): R => ({
    ...own,
    route: route(modelId, 'xhigh'),
  });
  // The statement’s, the review’s, the judge’s and the proof’s; the translation’s was then declined at the lower effort.
  const { translation, judge } = result.backTranslation;
  const capped = {
    ...result,
    statementExecution: lowered(result.statementExecution),
    review: lowered(result.review),
    backTranslation: {
      ...result.backTranslation,
      translation: lowered(translation, fable),
      judge: lowered(judge as unknown as typeof translation),
    },
    proofExecutions: result.proofExecutions.map((own) => lowered(own)),
  };
  const steps = [
    cappedCall('statement', 22, 12),
    cappedCall('review', 23, 13),
    cappedCall('backtranslate', 24, 14),
    declinedCall('backtranslate', 27, 14, 40, { route: route(opus, 'xhigh') }),
    cappedCall('backjudge', 25, 15),
    cappedCall('proof', 26, 16),
  ];
  const { finish, checkpoint, details, manifest } = await delivered(t, capped, steps);
  for (const sent of [finish, checkpoint!])
    assert.deepEqual(
      [
        sent['statementExecution'],
        sent['review'],
        sent['backTranslation'].translation,
        sent['backTranslation'].judge,
      ].map((own) => own.limitedBy),
      [22, 23, 24, 25].map((id) => receipt(id, 40))
    );
  assert.deepEqual(finish['proofExecutions'][0].limitedBy, receipt(26, 40));
  assert.deepEqual(finish['proofExecutions'][0].route, route(opus, 'xhigh'));
  assert.equal(carried(finish['backTranslation'].translation)?.['executionId'], fixtureId(27));
  assert.equal(finish['spendMicrousd'], 600 + 6 * 40);
  // Only a refusal has a private half.
  assert.deepEqual(
    details?.map(({ executionId }) => executionId),
    [fixtureId(27)]
  );
  assert.deepEqual(
    manifest.filter((name) => name.includes('/phase-')).sort(),
    [11, 12, 13, 14, 15, 16, 22, 23, 24, 25, 26, 27].map(phaseFile).sort()
  );
  // As this machine keeps the record: its own receipts alone.
  assert.deepEqual(asSent(withoutRefusals({ ...finish, spendMicrousd: 600 } as Sent)), asSent(capped));
  // A borrowed one is another check's, with nothing private to leave out.
  assert.deepEqual(borrowedRefusals(steps.slice(0, 1)), steps.slice(0, 1));
});

test('go-v2.74: a refused call’s unreported spend counts as 0 and makes the total a minimum, never unknown', async (t) => {
  const { finish: unreported, checkpoint } = await delivered(t, checkResult(13, 16), [
    declinedCall('review', 23, 13, null),
    declinedCall('proof', 26, 16),
  ]);
  assert.equal(carried(unreported['review'])?.spendMicrousd, null);
  assert.equal(carried(checkpoint!['review'])?.spendMicrousd, null);
  assert.deepEqual([unreported['spendMicrousd'], unreported['spendMinimum']], [640, true]);
  // A measured minimum does the same.
  const { finish: least } = await delivered(t, checkResult(13), [
    declinedCall('review', 23, 13, 40, { spendMinimum: true }),
  ]);
  assert.deepEqual([least['spendMicrousd'], least['spendMinimum']], [640, true]);
  assert.equal(carried(least['review'])?.spendMinimum, true);
  // A step's own unreported spend still leaves the total unknown, and an unknown total is no minimum.
  const { finish: unknown } = await delivered(
    t,
    { ...checkResult(13), statementExecution: receipt(12, null), spendMicrousd: null },
    [declinedCall('review', 23, 13, null)]
  );
  assert.deepEqual([unknown['spendMicrousd'], unknown['spendMinimum']], [null, undefined]);
  // An elapsed time that was not measured is recorded as not measured.
  const { finish: untimed } = await delivered(t, checkResult(13), [
    declinedCall('review', 23, 13, 40, { elapsedMs: null }),
  ]);
  assert.equal(carried(untimed['review'])?.elapsedMs, null);
});

test('go-v2.74: a retried or superseded fallback call carries its step’s refusal, and the final receipt none', async (t) => {
  // The fallback's first call was rate limited; its retry gave the step's answer. The draft's is checked by the contract.
  for (const [phase, final, field] of [
    ['review', 13, 'review'],
    ['statement', 12, 'statementExecution'],
  ] as const) {
    const { finish, checkpoint, manifest } = await delivered(
      t,
      {
        ...checkResult(final),
        retriedExecutions: [{ phase, failure: 'rate_limited', receipt: receipt(17, 100, fable) }],
        spendMicrousd: 700,
      },
      [declinedCall(phase, 23, 17)]
    );
    for (const sent of [finish, checkpoint!]) {
      assert.equal(carried(sent[field]), undefined, phase);
      assert.equal(carried(sent['retriedExecutions'][0].receipt)?.executionId, fixtureId(23), phase);
    }
    assert.equal(finish['spendMicrousd'], 740, phase);
    assert.ok(manifest.includes(phaseFile(17)) && manifest.includes(phaseFile(23)), phase);
  }
  // The fallback's draft was replaced by a redraft: its receipt is the superseded draft's, and is billed with it.
  const different = { verdict: 'different', reason: 'Synthetic difference.' };
  const { finish: redrafted, details } = await delivered(
    t,
    {
      ...checkResult(12),
      fidelity: {
        label: 'matches',
        unread: [],
        redraft: {
          reason: 'Synthetic redraft.',
          statement: statementEvidence,
          statementExecution: receipt(31, 100, fable),
          review: {
            ...receipt(32),
            typeSha256: trueSha256,
            ...matching,
            verdict: 'differs',
            targetVerdict: 'different',
          },
          backTranslation: {
            ...translationOf(receipt(33), null),
            judge: { ...receipt(34, 100, fable), ...different },
          },
        },
      },
      spendMicrousd: 1000,
    },
    [declinedCall('statement', 22, 31), declinedCall('backjudge', 25, 34, null)]
  );
  const { redraft } = redrafted['fidelity'];
  assert.equal(carried(redrafted['statementExecution']), undefined);
  assert.equal(carried(redraft.statementExecution)?.executionId, fixtureId(22));
  assert.equal(carried(redraft.backTranslation.judge)?.executionId, fixtureId(25));
  assert.deepEqual([redrafted['spendMicrousd'], redrafted['spendMinimum']], [1040, true]);
  assert.deepEqual(
    details?.map(({ executionId }) => executionId),
    [22, 25].map(fixtureId)
  );
  // A draft replaced within its session (the display limit) is one execution, so its receipt carries the refusal once.
  const { finish: repaired } = await delivered(t, checkResult(12), [declinedCall('statement', 22, 12)]);
  assert.equal(carried(repaired['statementExecution'])?.executionId, fixtureId(22));
  assert.equal(repaired['spendMicrousd'], 640);
});

test('go-v2.74: the finish names each refused call of this check once, privately, and says why only for a step’s own receipt', async (t) => {
  // Both models declined the review: the first is carried by the second, which is the review's own receipt.
  const steps = [
    declinedCall('review', 23, 13),
    { ...declinedCall('review', 13, null), receipt: receipt(13, 100, fable) },
  ];
  const sent = await delivered(t, reviewOnly(checkResult(13)), steps);
  assert.equal(carried(sent.finish['review'])?.executionId, fixtureId(23));
  assert.equal(sent.finish['spendMicrousd'], 340);
  assert.equal(sent.checkpoint, null);
  assert.deepEqual(sent.details, [
    { executionId: fixtureId(23), providerRequestIds: ['req_23'], providerExplanation: explanation },
    {
      executionId: fixtureId(13),
      providerRequestIds: ['req_13'],
      providerExplanation: explanation,
      category: 'cryptanalysis',
      beforeOutput: true,
    },
  ]);
  // Its phase file is published once, though it is a declined call and the review's own.
  assert.deepEqual(
    sent.manifest.filter((name) => name.includes('/phase-')),
    [11, 12, 13, 23].map(phaseFile)
  );
  // Stopped between the refusal and the fallback: the declined call is its step's own receipt, and its cost is counted
  // once, as that receipt's.
  const own = declinedCall('proof', 16, null, 100);
  const stopped = await delivered(t, checkResult(), [own]);
  assert.deepEqual(asSent(stopped.finish), asSent(checkResult()));
  assert.deepEqual(
    stopped.details?.map(({ executionId, category }) => [executionId, category]),
    [[fixtureId(16), 'cryptanalysis']]
  );
  // A provider that gave no request ID, explanation or category: a step's own receipt still says so, and a call another
  // receipt carries has nothing left to say.
  const quiet = { category: null, beforeOutput: false };
  assert.deepEqual((await delivered(t, checkResult(), [{ ...own, refusal: quiet }])).details, [
    { executionId: fixtureId(16), category: null, beforeOutput: false },
  ]);
  const review = declinedCall('review', 23, 13);
  const unsaid = await delivered(t, checkResult(13), [{ ...review, refusal: quiet }]);
  assert.equal(unsaid.details, undefined);
  assert.deepEqual(carried(unsaid.finish['review']), { ...review.receipt, ...quiet });
  const explained = { ...quiet, providerExplanation: explanation };
  assert.deepEqual((await delivered(t, checkResult(13), [{ ...review, refusal: explained }])).details, [
    { executionId: fixtureId(23), providerExplanation: explanation },
  ]);
  // A call this check does not hold is not named, and its file is not published.
  const other = await delivered(t, checkResult(), [declinedCall('proof', 90, 91)]);
  assert.equal(other.details, undefined);
  assert.ok(!other.manifest.includes(phaseFile(90)));
  assert.deepEqual(refusalDetails(checkResult() as never, undefined), {});
  // The public record is compared without them.
  assert.deepEqual(recordedFinish({ ...checkResult(), refusalDetails: sent.details }), checkResult());
});

test('go-v2.74: a reused approval’s receipts keep their refusals, unbilled, and their details are not sent again', async (t) => {
  const approval = [declinedCall('statement', 22, 12, null), declinedCall('review', 23, 13)];
  const { finish: recorded } = await delivered(t, checkResult(12, 13), approval);
  // Neither does the judge's own refusal, which the earlier check's label counted as no verdict.
  const unjudged = { ...declinedCall('backjudge', 15, null), receipt: receipt(15) };
  const steps = [...borrowedRefusals([...approval, unjudged]), declinedCall('proof', 26, 16)];
  const reused = {
    ...checkResult(12, 13, 16),
    estimate: null,
    reusedApprovalFrom: fixtureId(50),
    spendMicrousd: 100,
  };
  const { finish, checkpoint, details } = await delivered(t, reused, steps);
  // Only the proof is this check's: the borrowed unreported amount does not make its total a minimum.
  assert.deepEqual([finish['spendMicrousd'], finish['spendMinimum']], [140, undefined]);
  assert.deepEqual(details, [
    { executionId: fixtureId(26), providerRequestIds: ['req_26'], providerExplanation: explanation },
  ]);
  // The borrowed receipts are the ones the earlier check recorded.
  for (const field of ['review', 'statementExecution', 'backTranslation'])
    for (const sent of [finish, checkpoint!]) assert.deepEqual(sent[field], recorded[field], field);
  assert.equal(refusedSpend(steps), 80);
});

test('go-v2.74: a check saved before it, and a delivery 0.1.27 saved, read and deliver byte for byte as they did', async (t) => {
  const result = checkResult();
  // A minimum, a retried call and the label: every shape 0.1.27 could save without a declined call.
  const saved = {
    ...result,
    review: { ...result.review, spendMinimum: true as const },
    retriedExecutions: [{ phase: 'statement', failure: 'transport', receipt: receipt(17) }],
    spendMicrousd: 700,
  };
  const lanes = lanesFor('subscription', false);
  const { bodies, manifest, finish } = await delivered(t, saved, undefined, { lanes });
  assert.equal(finish['spendMinimum'], true);
  assert.deepEqual(
    manifest.filter((name) => name.includes('/phase-')),
    [11, 12, 13, 14, 15, 17, 16].map(phaseFile)
  );
  // The digests of what 0.1.27 (72fb0ab, with the go-v2.73 contract) sent for this delivery, its manifest's ID apart.
  assert.deepEqual(
    [...bodies].map(([name, body]) => [
      name,
      verificationSha256(body.replace(/"manifest":\{[^}]*\}/u, '"manifest":null')),
    ]),
    [
      ['checkpointVerificationStatement', 'dcca07bb386eeab7873856b12f49d4b3bdc0eca9cb40020a67b0e654314f813c'],
      ['finishVerificationCheck', '95f0fb15b61624c00555aeb544d997a3c0ad8661d7f755655b345246d551e12f'],
    ]
  );
  // The record of such a check: nothing is added to it, and it is compared with its saved approval as before.
  const check = {
    ...finish,
    id: fixtureId(9),
    checkedAt: fixtureTime,
    attemptId: fixtureId(2),
    targetId: fixtureId(3),
    targetVersionId: fixtureId(4),
    resultRevisionId: fixtureId(5),
    contributorId: fixtureId(8),
    attestation: 'client-attested',
  };
  const read = await verificationCheckSchema.parseAsync(check);
  assert.deepEqual(read, check);
  assert.equal(JSON.stringify(withoutRefusals(read)), JSON.stringify(read));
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
    /** What was agreed to at the start, when the cap has been raised since. */
    agreed?: number;
    /** Runs the judge's step in the check's directory and returns its receipt. */
    judge?: (directory: string) => Promise<ReturnType<typeof receipt>>;
    /** The proof's lane is an OpenAI model's on this route. */
    codex?: Mode;
    /** The session can record a capped call. */
    limits?: boolean;
    /** Runs once a round is prepared, before it is sent. */
    prepared?: () => void;
    /** In a terminal: answers each question, given what Enter would answer. Without it the run is under `--yes`. */
    confirm?: (message: string, preselected: boolean) => boolean;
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
  if (extra.agreed)
    await fs.writeFile(
      path.join(directory, 'consent.json'),
      canonicalTransportJson({ capMicrousd: extra.agreed }) + '\n',
      { mode: 0o600 }
    );
  const evidence = toolchainEvidence;
  const lanes = lanesFor();
  if (extra.codex) onCodex(lanes.proof, extra.codex);
  const fallback = fallbackLane(lanes.proof);
  const { executor, models, requests, starts, efforts } = scripted(script);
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
      ...receipt(13, 100, extra.refusedSteps ? fable : opus),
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
        confirm: async (message: string, _signal: AbortSignal, preselected = false) =>
          extra.confirm ? extra.confirm(message, preselected) : assert.fail('--yes asks nothing.'),
      } as never,
      resumed: true,
      signal,
      yes: !extra.confirm,
      context: { ...context, noveltyCheckId: fixtureId(6), lean: [existingLead] } as never,
      contextRef: approval.statement.source,
      checkId: fixtureId(9),
      directory,
      leanPath: path.join(directory, 'lean'),
      startedAt: fixtureTime,
      lane: lanes.proof,
      ...(fallback && { fallback }),
      spendMinimumLabels: true,
      lowerEffortRetry: extra.limits ?? true,
      installation: { directory, bin: directory, packages: directory, evidence } as VerificationToolchain,
      executor: (...args) => {
        const native = (executor as VerificationPhaseExecutor)(...args);
        return {
          ...native,
          async prepareLaunch(...rest) {
            const saved = await native.prepareLaunch(...rest);
            extra.prepared?.();
            return saved;
          },
        };
      },
    });
  return { directory, models, requests, starts, efforts, lines, run };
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
  // As it is sent: the approval's refusal and the proof's, each on its step, and both in the total.
  const { finish, checkpoint, details, manifest } = await send(t, proof.directory, pending);
  for (const sent of [finish, checkpoint!]) assert.equal(carried(sent['review'])?.executionId, fixtureId(23));
  const declined = carried(finish['proofExecutions'][0])!;
  assert.deepEqual([declined['category'], declined['beforeOutput']], ['cryptanalysis', false]);
  assert.equal(finish['spendMicrousd'], 3 * 100 + 40 + 100 + 40);
  assert.deepEqual(
    details?.map(({ executionId }) => executionId),
    [fixtureId(23), declined['executionId']]
  );
  // The declined round's phase file is published with the fallback's; the review's is not on this machine.
  assert.ok(manifest.includes('evidence/phase-' + String(declined['executionId']) + '.json'), manifest.join(' '));
  assert.ok(!manifest.includes(phaseFile(23)));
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
  const { finish, details } = await send(t, proof.directory, result.pending);
  assert.deepEqual(
    details?.map(({ executionId, category }) => [executionId, category]),
    [
      [carried(finish['proofExecutions'][0])?.executionId, undefined],
      [round!.executionId, null],
    ]
  );
});

/** A finished proof round the check's own source audit refuses, which needs no Lean, so another round follows. */
const round = (note: string) => {
  const files = {
    'Main.lean': 'module\npublic theorem exactClaim : True := by trivial\n',
    'Verification.lean': `module\npublic import Main\n-- ${note}\npublic theorem restatement : True := by sorry\n`,
  };
  return { answer: { kind: 'formalize', summary: 'Synthetic proof.', files: Object.keys(files) }, files };
};

test('#193: the next proof round’s room counts the largest call so far, a declined one included', async (t) => {
  // The declined round cost 6 USD. The fallback has just that much room; after its cheap round the spend has reached
  // what was agreed to, and the next has less.
  for (const [cap, goesOn] of [
    [12_000_350, false],
    [12_100_400, true],
  ] as const) {
    const script = [
      { refused: 'before' as const, spend: 6_000_000 },
      round('first'),
      { failure: 'invalid_output' as const },
    ];
    const proof = await approved(t, script, { cap, agreed: 6_000_350 });
    const result = await proof.run();
    assert.equal('pending' in result, goesOn, proof.lines.join('\n'));
    assert.deepEqual(proof.models, goesOn ? [opus, fable, fable] : [opus, fable]);
  }
});

test('#193: a repair starts from the files the source audit refused, though a declined round followed them', async (t) => {
  const proof = await approved(t, [round('first'), { refused: 'before', spend: 10_000_000 }], { cap: 10_000_000 });
  assert.ok('code' in (await proof.run()), proof.lines.join('\n'));
  assert.deepEqual(proof.models, [opus, opus]);
  // Published as it stands, instead of raising the cap.
  await fs.rename(path.join(proof.directory, 'cap-pause.json'), path.join(proof.directory, 'delivery.json'));
  const stop = await sourceAuditStop(proof.directory);
  assert.match(stop?.cause ?? '', /Verification\.lean:4: Forbidden Lean source mechanism: sorry/u);
  assert.deepEqual(
    stop?.sources.map(({ relativePath }) => relativePath),
    ['Main.lean', 'Verification.lean']
  );
});

test('go-v2.74: a proof’s rounds stay on the fallback from the first declined one on, which is the order the contract holds them to', async (t) => {
  const proof = await approved(t, [
    round('first'),
    { refused: 'before', spend: null },
    round('second'),
    { failure: 'invalid_output' },
  ]);
  const result = await proof.run();
  assert.ok('pending' in result, proof.lines.join('\n'));
  assert.deepEqual(proof.models, [opus, opus, fable, fable], proof.lines.join('\n'));
  const { finish } = await send(t, proof.directory, result.pending);
  const rounds = finish['proofExecutions'] as Sent[];
  assert.deepEqual(
    rounds.map((sent) => [sent['route'].modelId, carried(sent)?.spendMicrousd]),
    [
      [opus, undefined],
      [fable, null],
      [fable, undefined],
    ]
  );
  assert.deepEqual([finish['spendMicrousd'], finish['spendMinimum']], [6 * 100, true]);
  // The same rounds with the refusal on the last one: the contract refuses a fallback's round before any refusal.
  const [first, { refusedBy, ...second }, third] = rounds as [Sent, Sent, Sent];
  const parse = (proofExecutions: Sent[]) => verificationResultSchema.safeParseAsync({ ...finish, proofExecutions });
  assert.equal((await parse(rounds)).success, true);
  const late = await parse([first, second, { ...third, refusedBy }]);
  assert.deepEqual(
    late.error?.issues.map(({ message }) => message),
    ['Statement and proof receipts must use the selected formalizer.']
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

  // With --yes the cap, once reached, stops the check before the fallback: the declined round is then the check's own.
  const capped = await approved(t, [{ refused: 'before', spend: 10_000_000 }], { cap: 10_000_000 });
  assert.ok('code' in (await capped.run()), capped.lines.join('\n'));
  assert.deepEqual(capped.models, [opus]);
  const saved = JSON.parse(await fs.readFile(path.join(capped.directory, 'cap-pause.json'), 'utf8'));
  assert.equal(saved.proofExecutions.length, 1);
  assert.equal(saved.spendMicrousd, 3 * 100 + 10_000_000);
  assert.deepEqual(
    saved.refusedSteps.map((step: RefusedStep) => [step.receipt.executionId, step.continuedBy]),
    [[saved.proofExecutions[0].executionId, null]]
  );
});

test('HB33: a proof round that ends at the output cap is done again one effort lower, from the same files', async (t) => {
  // With files that do not pass, or with none. A capped round's work stays in its own folder either way.
  for (const files of [round('partial').files, undefined]) {
    const proof = await approved(t, [
      round('first'),
      { capped: true, spend: 40, ...(files && { files }) },
      round('second'),
      { failure: 'invalid_output' },
    ]);
    const result = await proof.run();
    assert.ok('pending' in result, proof.lines.join('\n'));
    assert.deepEqual(proof.models, [opus, opus, opus, opus]);
    // Each round starts at the lane's effort: only the capped one's second try is lower.
    assert.deepEqual(proof.efforts(), ['max', 'max', 'xhigh', 'max']);
    assert.deepEqual(proof.starts[2], proof.starts[1]);
    const inputs = proof.requests.map(proofInput);
    assert.deepEqual(inputs[2].projectFiles, inputs[1].projectFiles);
    assert.deepEqual(inputs[2].previousCheck, inputs[1].previousCheck);
    const line = 'Opus 5.6 hit its output limit on the proof at max effort · trying once more at xhigh';
    assert.equal(proof.lines.filter((text) => text === line).length, 1, proof.lines.join('\n'));
    const { finish, details } = await send(t, proof.directory, result.pending);
    const rounds = finish['proofExecutions'] as Sent[];
    assert.deepEqual(
      rounds.map((sent) => [sent['route'].effort, sent['limitedBy']?.route.effort, sent['limitedBy']?.spendMicrousd]),
      [
        ['max', undefined, undefined],
        ['xhigh', 'max', 40],
        ['max', undefined, undefined],
      ]
    );
    assert.deepEqual([finish['spendMicrousd'], details], [6 * 100 + 40, undefined]);
    assert.equal(finish['formalizer'].effort, 'max');
    // From what was saved, a check stopped before its delivery decides the same, and says it once.
    await fs.rm(path.join(proof.directory, 'delivery.json'));
    const again = await proof.run();
    assert.ok('pending' in again, proof.lines.join('\n'));
    assert.deepEqual(again.pending.refusedSteps, result.pending.refusedSteps);
    assert.deepEqual(again.pending.proofExecutions, result.pending.proofExecutions);
    assert.equal(proof.lines.filter((text) => text === line).length, 1);
    assert.equal(proof.models.length, 4);
  }
});

test('HB33: a proof round capped again, or by a session that cannot record it, ends the proof as it always has', async (t) => {
  for (const [script, efforts, limits] of [
    [[{ capped: true }, { capped: true }], ['max', 'xhigh'], true],
    [[{ capped: true }], ['max'], false],
    // A session out of room, or this client's own bound.
    [[{ failure: 'output_limit' }], ['max'], true],
  ] as [Call[], string[], boolean][]) {
    const proof = await approved(t, script, { limits });
    const result = await proof.run();
    assert.ok('pending' in result, proof.lines.join('\n'));
    assert.deepEqual(proof.efforts(), efforts);
    assert.equal(result.pending.status, 'incomplete');
    assert.match(result.pending.cause!, /^Formalizer stopped: output_limit/u);
    const { finish } = await send(t, proof.directory, result.pending);
    assert.equal(finish['proofExecutions'].length, 1);
    assert.equal(finish['proofExecutions'][0].limitedBy?.route.effort, efforts.length === 2 ? 'max' : undefined);
  }
});

test('HB33: a proof round that was to do a capped one again and was never sent leaves that to the next, or ends there', async (t) => {
  // Local storage is mended, and verify is run again: the round after is the one at the lower effort.
  const mended = await approved(t, [{ capped: true }, { unsent: 'scratch' }, { failure: 'invalid_output' }]);
  assert.ok('code' in (await mended.run()), mended.lines.join('\n'));
  const result = await mended.run();
  assert.ok('pending' in result, mended.lines.join('\n'));
  assert.deepEqual(mended.efforts(), ['max', 'xhigh', 'xhigh']);
  const [first, , last] = mended.requests.map(({ executionId }) => executionId);
  const { finish } = await send(t, mended.directory, result.pending);
  const [only, ...more] = finish['proofExecutions'] as Sent[];
  assert.deepEqual([only!['executionId'], only!['limitedBy'].executionId, more], [last, first, []]);

  // A route that cannot run it: the capped round is the check's own, at the effort it really ran at.
  const refused = await approved(t, [{ capped: true }, { unsent: 'route' }]);
  const ended = await refused.run();
  assert.ok('pending' in ended, refused.lines.join('\n'));
  assert.match(ended.pending.cause!, /^Formalizer stopped: unsupported_capability/u);
  const rounds = (await send(t, refused.directory, ended.pending)).finish['proofExecutions'] as Sent[];
  assert.deepEqual(
    rounds.map((sent) => [sent['executionId'], sent['route'].effort, sent['limitedBy']]),
    [[refused.requests[0]!.executionId, 'max', undefined]]
  );
});

test('HB33: a capped proof round and a declined one are both done again, in either order', async (t) => {
  for (const [script, ran] of [
    [
      [{ capped: true }, { refused: 'before' }, round('first'), { failure: 'invalid_output' }],
      [`${opus} max`, `${opus} xhigh`, `${fable} xhigh`, `${fable} max`],
    ],
    [
      [{ refused: 'before' }, { capped: true }, round('first'), { failure: 'invalid_output' }],
      [`${opus} max`, `${fable} max`, `${fable} xhigh`, `${fable} max`],
    ],
  ] as [Call[], string[]][]) {
    const proof = await approved(t, script);
    const result = await proof.run();
    assert.ok('pending' in result, proof.lines.join('\n'));
    assert.deepEqual(
      proof.requests.map(({ task: { model } }) => model.modelId + ' ' + model.effort),
      ran
    );
    const { finish } = await send(t, proof.directory, result.pending);
    const rounds = finish['proofExecutions'] as Sent[];
    assert.deepEqual(
      rounds.map((sent) => [!!sent['limitedBy'], !!carried(sent)]),
      [
        [true, true],
        [false, false],
      ]
    );
    assert.equal(finish['spendMicrousd'], 3 * 100 + 4 * 100);
  }
});

test('HB33: a capped proof round the cap or an interruption stops there goes on from it, or is the check’s own', async (t) => {
  const stop = new AbortController();
  const proof = await approved(t, [{ capped: true, then: () => stop.abort() }, { failure: 'invalid_output' }]);
  assert.deepEqual(await proof.run(stop.signal), { code: EXIT.interrupted });
  assert.ok('pending' in (await proof.run()), proof.lines.join('\n'));
  assert.deepEqual(proof.efforts(), ['max', 'xhigh']);

  // With --yes the check ends once the cap is reached: the pause keeps the round as the check's own.
  const paused = await approved(
    t,
    [round('first'), { capped: true, spend: 10_000_000, files: round('partial').files }],
    {
      cap: 10_000_000,
    }
  );
  assert.ok('code' in (await paused.run()), paused.lines.join('\n'));
  assert.deepEqual(paused.efforts(), ['max', 'max']);
  const saved = JSON.parse(await fs.readFile(path.join(paused.directory, 'cap-pause.json'), 'utf8'));
  assert.deepEqual([saved.proofExecutions.length, saved.refusedSteps], [2, undefined]);
  assert.equal(saved.spendMicrousd, 4 * 100 + 10_000_000);
  // A repair of that check starts from the round before it, whose files it was delivered with.
  await fs.rename(path.join(paused.directory, 'cap-pause.json'), path.join(paused.directory, 'delivery.json'));
  const source = (await sourceAuditStop(paused.directory))?.sources.find(
    ({ relativePath }) => relativePath === 'Verification.lean'
  );
  assert.match(String(source?.bytes), /-- first/u);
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
  const { finish } = await send(t, proof.directory, result.pending);
  assert.deepEqual([finish['spendMicrousd'], finish['spendMinimum']], [5 * 100, true]);
  assert.equal(await spendIsMinimum(proof.directory), false);

  // Any other gap in its usage: on a subscription the second round is sent the same way, and the records keep the gap.
  const gap = await approved(
    t,
    [{ ...round, ledger: { ...refusedLastLedger, attemptsWithoutUsage: 2 } }, { failure: 'invalid_output' }],
    { codex: 'subscription' }
  );
  const wide = await gap.run();
  assert.ok('pending' in wide, gap.lines.join('\n'));
  assert.deepEqual(gap.models, [sol, sol]);
  assert.ok(!gap.lines.some((line) => /interactively|proof attempt 2\?/u.test(line)), gap.lines.join('\n'));
  assert.equal(wide.pending.proofExecutions[0]?.spendMinimum, true);
  assert.equal(withSpendMinimum(wide.pending).spendMinimum, true);
  assert.equal(await spendIsMinimum(gap.directory), true);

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

test('usage nobody can place never holds a subscription’s proof under --yes; the records say the spend is a minimum', async (t) => {
  const stopped = { refused: 'answered', minimum: true } as const;
  const cases: [string, Call][] = [
    ['only the refused request', { ...stopped, ledger: refusedLastLedger }],
    ['more than one request', { ...stopped, ledger: { ...refusedLastLedger, attemptsWithoutUsage: 2 } }],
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
    ],
    [
      'the submission’s own request',
      { ...stopped, ledger: { ...refusedLastLedger, failedAttemptCalls: { ...noCalls, internal: 1 } } },
    ],
    ['no response at all', { ...stopped, ledger: { ...refusedLastLedger, responses: [] } }],
    ['Claude Code’s ledger', { ...stopped, ledger: { ...refusedLastLedger, harness: 'claude_code' } }],
    ['a ledger that shows nothing', stopped],
  ];
  for (const [name, call] of cases) {
    const proof = await approved(t, [{ failure: 'invalid_output' }], {
      judge: async (within) => {
        const judged = await (await step(t, 'backjudge', [call], { codex: true, within })).again();
        assert.equal(judged.failure, null, name);
        return judged.receipt as ReturnType<typeof receipt>;
      },
    });
    const result = await proof.run();
    assert.ok(!proof.lines.some((line) => /interactively/u.test(line)), name + ': ' + proof.lines.join('\n'));
    assert.deepEqual(proof.models, [opus], name);
    assert.ok('pending' in result, name);
    // The receipt and the total say the spend is a minimum.
    assert.equal(result.pending.backTranslation?.judge?.spendMinimum, true, name);
    assert.equal((await send(t, proof.directory, result.pending)).finish['spendMinimum'], true, name);
  }
});

test('in a terminal a subscription’s proof is asked for only once the cap is reached, and Enter goes on', async (t) => {
  const asked: [string, boolean][] = [];
  const confirm = (message: string, preselected: boolean) => {
    asked.push([message, preselected]);
    return preselected;
  };
  const gap = { minimum: true, ledger: { ...refusedLastLedger, attemptsWithoutUsage: 2 } } as const;
  // The first round's usage is only partly known. The second then leaves less than another as large, and the third
  // reaches the cap.
  const script = [
    { ...round('first'), ...gap },
    { ...round('second'), spend: 6_000_000 },
    { ...round('third'), spend: 6_000_000 },
    { failure: 'invalid_output' as const },
  ];
  const proof = await approved(t, script, { cap: 10_000_000, codex: 'subscription', confirm });
  const result = await proof.run();
  assert.ok('pending' in result, proof.lines.join('\n'));
  assert.equal(proof.models.length, 4);
  assert.equal(asked.length, 1, JSON.stringify(asked));
  assert.match(asked[0]![0], /Start proof attempt 4\?$/u);
  assert.equal(asked[0]![1], true);
  assert.ok(result.pending.capMicrousd > 12_000_000);

  // On an API key every one of those is a question about money, and Enter does not spend.
  asked.length = 0;
  const key = await approved(t, [{ ...round('first'), spend: 6_000_000 }], {
    cap: 10_000_000,
    codex: 'api_key',
    confirm,
  });
  assert.ok('code' in (await key.run()), key.lines.join('\n'));
  assert.deepEqual(key.models, [sol]);
  assert.equal(asked.length, 1, JSON.stringify(asked));
  assert.match(asked[0]![0], /Raise the stop on your API key from \$10\.00 to \$12\.00 and start proof attempt 2\?$/u);
  assert.equal(asked[0]![1], false);
});

test('a saved proof request that was never sent is prepared again: unasked on a subscription, with a yes on an API key', async (t) => {
  for (const codex of ['subscription', 'api_key'] as const) {
    const stop = new AbortController();
    const proof = await approved(t, [{ failure: 'invalid_output' }], { codex, prepared: () => stop.abort() });
    assert.deepEqual(await proof.run(stop.signal), { code: EXIT.interrupted });
    // An earlier client wrote other instructions into it.
    const file = path.join(proof.directory, 'proof-1', 'proof-dispatch.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    saved.request.system = 'Earlier instructions.';
    await fs.writeFile(file, canonicalTransportJson(saved) + '\n');
    const result = await proof.run();
    const said = proof.lines.filter((line) => line.startsWith('The saved proof request was never sent')).length;
    if (codex === 'api_key') {
      assert.deepEqual([result, said, proof.models], [{ code: EXIT.setup }, 0, []], proof.lines.join('\n'));
      assert.match(proof.lines.join('\n'), /Run verify interactively to replace it and keep this approval\./u);
      continue;
    }
    assert.ok('pending' in result, proof.lines.join('\n'));
    assert.deepEqual([said, proof.models], [1, [sol]], proof.lines.join('\n'));
    assert.notEqual(proof.requests[0]!.system, saved.request.system);
    // The one never sent cost nothing.
    assert.equal(result.pending.spendMicrousd, 4 * 100);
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
