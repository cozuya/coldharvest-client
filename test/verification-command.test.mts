import { countedToday, statementRereviewable } from '../src/launch/novelty-index.ts';
import { memoryScopeAvailable, memoryScopeNotice } from '../src/providers/memory-scope.ts';
import { verificationBuildScope } from '../src/launch/verification-runner.ts';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { test, type TestContext } from 'node:test';
import {
  canonicalTransportJson,
  commandAllowanceNativeComputationLimits,
  nextRequestLimits,
  turnAllowanceFor,
  verificationLanesSchema,
  verificationCheckSchema,
  noveltyCheckSchema,
  resultViewSchema,
  targetCardSchema,
  verifyManifestSchema,
  verificationTypeDigest,
  nextLowerEffort,
  type Hint,
  type VerificationCheck,
  type VerificationLane,
  verifyApprovedStatementSchema,
  verificationCheckApproves,
  type VerificationLanes,
  researchHeaders,
} from '@coldharvest/contracts/go-v2';
import { fixtureId, fixtureTime, outputFixtures, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { PromptCancelled } from '../src/ui/local.ts';
import { terminalShowsVerbatim } from '../src/text.ts';
import { seedVerificationScratch } from '../src/launch/verification-scratch.ts';
import { archivedCitationEditions, readCitationSources } from '../src/launch/verification-citations.ts';
import { LookupUnavailable } from '../src/launch/novelty-http.ts';
import { readInformalProofFiles } from '../src/launch/verification-archive.ts';
import { catalogResolution } from './helpers/launch-native.mts';
import { modelDisplayName } from '../src/launch/model-names.ts';
import { recordCandidate, recordLeanPlan } from './helpers/standing-record.mts';
import { EXIT } from '../src/exit-codes.ts';
import type { HttpClient } from '../src/http.ts';
import type { NoveltyIndexEntry } from '../src/launch/novelty-index.ts';
import { LaunchService, LaunchServiceError } from '../src/launch/service.ts';
import { engineProfile, noProgress } from '../src/launch/engine.ts';
import {
  checkVerificationProject,
  freezeVerificationType,
  withVerificationDraft,
} from '../src/launch/verification-checker.ts';
import {
  archiveVerificationProof,
  checkVerificationEvidencePrivacy,
  nextCheckerDiagnostics,
  readVerificationRound,
  retainVerificationRound,
  suppliedCheckRound,
} from '../src/launch/verification-delivery.ts';
import {
  publicationEvidence,
  publicationLineageAvailable,
  retainedPublicationApproval,
} from '../src/launch/publish/evidence.ts';
import { parseArguments } from '../src/args.ts';
import { TransportError } from '../src/http.ts';
import type { LaunchSession, LaunchWorkflow } from '../src/launch/session.ts';
import type { LaunchTransfer } from '../src/launch/transfer.ts';
import { publicationScanner, publicationTextCheck } from '../src/launch/publish/privacy.ts';
import {
  publicationReviewOrigin,
  publicationReviewedProof,
  reviewedProofCitations,
} from '../src/launch/publish/reviewed-proof.ts';
import { verificationHttpClient } from '../src/launch/verification-http.ts';
import {
  runVerificationCommand,
  savedReviewApproves,
  savedVerificationAttempts,
  verificationWarning,
  ownWorkspaceRoute,
} from '../src/launch/verification-command.ts';
import { parseSuppliedCitations } from '../src/launch/verification-supplied-citations.ts';
import { selectExistingVerificationOrigin, type VerificationContext } from '../src/launch/verification-inputs.ts';
import { proofMainSource } from '../src/launch/verification-main-file.ts';
import { auxiliaryProofDifference, definitionDrift } from '../src/launch/verification-drift.ts';
import { verificationLeanPin, verificationMathlibPin, verificationPinFiles } from '../src/launch/verification-pins.ts';
import {
  readVerificationPhaseReceipt,
  readVerificationPhaseResearch,
  runVerificationPhase,
  spendIsMinimum,
  confirmAfterMinimum,
  spendMinimumFile,
  savedVerificationProgress,
  judgeInstructionBeforeDirection,
  phaseInstructions,
  refutationInstruction,
  reviewOpeningBeforeDirection,
} from '../src/launch/verification-phase.ts';
import { stoppedAsDifferent } from '../src/launch/verification-redraft.ts';
import {
  deriveModuleStatement,
  ModuleStatementFailure,
  reportSaved,
  runVerificationProof,
  verificationApproval,
  verificationInventory,
} from '../src/launch/verification-proof.ts';
import { prepareClaude } from '../src/providers/claude.ts';
import { withoutDeclarationLabels } from '../src/launch/verification-metadata.ts';
import {
  auditVerificationSource,
  captureVerificationSources,
  verificationSha256,
} from '../src/launch/verification-snapshot.ts';
import { ensureVerificationToolchain, type VerificationToolchain } from '../src/launch/verification-toolchain.ts';
import { stagingPrefix } from '../src/persistence/atomic-file.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { executionMayHaveStarted, prepareDirectory, savePrepared, saveOutcome } from '../src/providers/storage.ts';
import { recoverReceipt } from '../src/providers/receipt.ts';
import { ensureUsageLedger, usageLedgerFile } from '../src/providers/usage-ledger.ts';
import { usageReportFile } from '../src/providers/usage-report.ts';
import { roundTripFile } from '../src/providers/round-trips.ts';
import {
  acceptedSubmissionFile,
  readSubmissions,
  submissionLogFile,
  submitServerCommand,
} from '../src/launch/submit.ts';
import { refusedOutputFile } from '../src/launch/repair.ts';
import {
  backTranslationLanes,
  backTranslationRecord,
  parsedJudgement,
} from '../src/launch/verification-backtranslation.ts';
import { completedSubmission } from '../src/launch/submit.ts';
import { verificationFidelityLabel } from '../src/launch/verification-fidelity.ts';
import { launchRequestSchema, parseLaunchResearch, type LaunchRequest } from '../src/providers/types.ts';
import { SubscriptionExecutor } from '../src/providers/subscription.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { publicationPhase } from './helpers/installed-publication.mts';
import { nativeBinaries, writeUsageReport } from './helpers/launch-native.mts';

const warning =
  'Lean checks the formal proof. A model compares the statement with the solve’s claim about the original problem.';
const source = 'module\nimport Mathlib.Data.Nat.Basic\npublic theorem exactClaim (n : Nat) : n = n := by sorry\n';
const toolchainRoot = process.env.COLDHARVEST_TEST_LEAN_ROOT;
type Options = Parameters<typeof runVerificationCommand>[1];
/** go-v2.42 (VF): a fidelity review against the catalog problem with a clean checklist. */
function fidelity(targetVerdict: 'faithful' | 'weaker' | 'stronger' | 'different' = 'faithful', issue?: string) {
  const item = { verdict: 'ok' as const, reason: 'Synthetic comparison with the catalog problem.' };
  return {
    targetVerdict,
    targetNote: 'Synthetic fidelity review.',
    // go-v2.52: a stronger review says whether the catalog problem's claim follows; null for any other verdict.
    catalogClaim:
      targetVerdict === 'stronger'
        ? { follows: false, note: 'Synthetic: the catalog problem’s claim is not among its conjuncts.' }
        : null,
    checklist: {
      quantifiers: item,
      domainsAndTypes: item,
      hypotheses: item,
      boundsAndConstants: issue ? { verdict: 'issue' as const, reason: issue } : item,
      edgeCases: item,
      junkValues: item,
    },
  };
}
/** go-v2.52: a stored review leaves out the reviewer's null catalog-claim assessment (only a stronger one keeps it). */
function storedFidelity(...args: Parameters<typeof fidelity>) {
  const { catalogClaim, ...rest } = fidelity(...args);
  return catalogClaim ? { ...rest, catalogClaim } : rest;
}
const fidelityFor = (verdict: string) =>
  fidelity(
    verdict === 'matches'
      ? 'faithful'
      : verdict === 'matches_scoped' || verdict === 'weaker'
        ? 'weaker'
        : verdict === 'stronger'
          ? 'stronger'
          : 'different'
  );

type FixtureOptions = {
  /** The target's recorded sources (none by default), which a publication of the check cites. */
  sources?: NoveltyIndexEntry['problem']['sources'];
  /** go-v2.42 (VF): the reviewer's fidelity review; by default the one its verdict implies. */
  fidelity?: ReturnType<typeof fidelity> | null;
  /** go-v2.43 (VF2): the back-translation judge's verdict; by default the reviewer's target verdict. */
  judgeVerdict?: 'faithful' | 'weaker' | 'stronger' | 'different';
  /** A context from before go-v2.42, without the catalog target. */
  noTarget?: boolean;
  retryWindowMs?: number;
  recordPaths?: string[];
  sameProvider?: boolean;
  formalizer?: 'openai' | 'anthropic';
  verdict?: NonNullable<NonNullable<VerificationCheck['review']>['verdict']>;
  scope?: NonNullable<VerificationCheck['statement']>['scope'];
  scopeReview?: NonNullable<VerificationCheck['review']>['scopeReview'];
  highSpend?: number;
  toolchain?: VerificationToolchain;
  existing?: boolean | 'mathlib' | 'numeric' | 'green';
  claimStatement?: string;
  libraryDeclaration?: string;
  /** HW-C2: the attempt is another participant's public result, found by run number; nothing of it is local. */
  foreign?: true;
  /** go-v2.66: the hint the service froze into the check's context. */
  proofHint?: Hint;
};

function lanesFor(formalizer: 'openai' | 'anthropic', sameProvider: boolean) {
  const opposite = formalizer === 'openai' ? 'anthropic' : 'openai';
  const lanes = {} as Record<string, object>;
  const formalizeModel = formalizer === 'openai' ? 'gpt-6-astra' : 'claude-mythos-5-2';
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
  for (const phase of ['estimate', 'statement', 'review', 'proof'] as const) {
    const profile = profileFixture(roles[phase]);
    const provider = phase === 'review' && !sameProvider ? opposite : formalizer;
    lanes[phase] = {
      phase,
      outputRole: outputs[phase],
      profile: {
        ...profile,
        model: {
          provider,
          mode: 'subscription',
          modelId:
            phase === 'review' ? (provider === 'anthropic' ? 'claude-sonnet-5-5' : 'gpt-6.1-sol') : formalizeModel,
          effort: phase === 'estimate' ? 'low' : provider === 'anthropic' ? 'max' : 'high',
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
    };
  }
  return verificationLanesSchema.parse(lanes);
}

async function fixture(t: TestContext, fixtureOptions: FixtureOptions = {}) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-command-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const resultsPath = path.join(home, 'results');
  const root = path.join(home, 'private-runs');
  const formalizer = fixtureOptions.formalizer ?? 'openai';
  const sameProvider = fixtureOptions.sameProvider ?? false;
  const lanes = lanesFor(formalizer, sameProvider);
  const recordPaths = fixtureOptions.recordPaths;
  const index: NoveltyIndexEntry = {
    version: 1,
    participantId: fixtureId(1),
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
      sources: fixtureOptions.sources ?? [],
      ...(recordPaths && { standingRecord: recordCandidate().standingRecord }),
    },
    result: 'standard_met',
    eligibleResultId: fixtureId(5),
    solves: [
      {
        resultRevisionId: fixtureId(5),
        provider: formalizer,
        model: 'test-solver',
        outcome: 'standard_met',
        review: 'supports',
        targetMatch: 'exact',
      },
    ],
    resultsPath,
    noveltyCheck: [],
    verified: [],
  };
  const mathlib = fixtureOptions.existing === 'mathlib';
  const green = fixtureOptions.existing === 'green';
  const numeric = green || fixtureOptions.existing === 'numeric';
  const repo = mathlib
    ? 'leanprover-community/mathlib4'
    : numeric
      ? 'google-deepmind/formal-conjectures'
      : 'lean-fixture/theorems';
  const commit = mathlib ? verificationMathlibPin.revision : green ? greenCommit : 'a'.repeat(40);
  const relativePath = mathlib
    ? 'Mathlib/Data/Nat/Basic.lean'
    : numeric
      ? green
        ? 'FormalConjectures/GreensOpenProblems/56.lean'
        : 'FormalConjectures/ErdosProblems/113.lean'
      : 'Main.lean';
  const upstreamSource = mathlib
    ? await fs.readFile(path.join(fixtureOptions.toolchain!.packages, 'mathlib', relativePath))
    : green
      ? greenSource
      : Buffer.from(source);
  const existingLead: VerificationContext['lean'][number] = {
    url: 'https://github.com/' + repo + '/blob/' + commit + '/' + relativePath + (green ? '#L97' : '#L3'),
    repository: 'https://github.com/' + repo,
    commit,
    file: relativePath,
    declaration: mathlib
      ? (fixtureOptions.libraryDeclaration ?? 'Nat.succ_injective')
      : green
        ? 'Green56.green_56'
        : 'exactClaim',
    kind: 'statement',
    matchesTarget: 'exact',
    leanVersion: null,
    mathlibVersion: null,
  };
  const { version, participantId, resultsPath: ignored, noveltyCheck, verified, ...attempt } = index;
  assert.equal(version, 1);
  assert.ok(participantId && ignored && noveltyCheck && verified);
  const context: VerificationContext = {
    attempt,
    claim: {
      resultRevisionId: fixtureId(5),
      outcome: 'standard_met',
      statement: fixtureOptions.claimStatement ?? 'Every natural number equals itself.',
      scope: { coverage: 'full', description: 'The result holds for all naturals.', assumptions: [] },
      ...(recordPaths && {
        standingRecordResult: {
          value: { numerator: '12', denominator: '1' },
          witness: 'Evaluate the polynomial at each input.',
          leanPlan: recordLeanPlan,
          evidencePaths: recordPaths,
        },
      }),
    },
    noveltyCheckId: fixtureOptions.existing ? fixtureId(6) : null,
    // go-v2.42 (F3): the catalog target, which every check started since then carries.
    ...(!fixtureOptions.noTarget && { target: { scope: 'Every natural number.', questionLocator: null } }),
    lean: fixtureOptions.existing
      ? [
          { ...existingLead, matchesTarget: 'related' },
          { ...existingLead, url: 'https://example.org/Unpinned.lean' },
          existingLead,
        ]
      : [],
    priorLean: [],
    ...(fixtureOptions.proofHint && { proofHint: fixtureOptions.proofHint }),
  };
  const bytes = Buffer.from(JSON.stringify(context));
  const ref = { id: fixtureId(7), byteLength: bytes.length, sha256: verificationSha256(bytes) };
  const requests: LaunchRequest[] = [];
  const startBodies: unknown[] = [];
  const shown: string[] = [];
  const prompts: string[] = [];
  const picks: { value: string; label: string }[][] = [];
  const lookupUrls: URL[] = [];
  const confirmReplies: boolean[] = [];
  /** What Enter would answer to each confirmation, in the order they were asked. */
  const preselected: boolean[] = [];
  // #92 B5: answers to choice prompts (the saved-run choice among them); the preselected option otherwise.
  const chooseReplies: string[] = [];
  const budgetReplies: (string | null)[] = [];
  const entries = fixtureOptions.foreign ? [] : [index];
  // #179 W8g: attempts only the service lists (made on another machine), taken into the index when it reads that list
  // again; `refreshes` counts those reads.
  const remote: (typeof index)[] = [];
  let refreshes = 0;
  // A CH number's own attempts the listing names, read by their IDs: the IDs each lookup asked for, and whether the
  // index can take them in that way (null: only a full read can tell).
  const lookups: string[][] = [];
  const lookup = { refused: false, fails: false };
  // The results folder each index refresh was asked to record (null: keep the one it names).
  const upserts: (string | null)[] = [];
  // HW-C2: the public proof file of the result's research snapshot, and the snapshot's manifest.
  const proofBytes = Buffer.from('Every n satisfies n = n by reflexivity.\n');
  const proofRef = { id: fixtureId(61), sha256: verificationSha256(proofBytes), byteLength: proofBytes.length };
  const manifestBytes = Buffer.from(
    JSON.stringify({ entries: [{ relativePath: 'files/proof.md', artifact: proofRef }] })
  );
  const manifestRef = {
    id: fixtureId(62),
    sha256: verificationSha256(manifestBytes),
    byteLength: manifestBytes.length,
  };
  const lease = {
    target: {
      attemptId: index.attemptId,
      resultRevisionId: fixtureId(5),
      runNumber: 17,
      targetNo: 40,
      solver: { label: 'ada', handle: 'ada' },
      own: false,
      lean: null as string | null,
      snapshotId: fixtureId(60) as string | null,
      lease: null as { holder: 'you' | 'other'; expiresAt: string } | null,
      available: true,
      refusal: null as string | null,
    },
    targetMissing: false,
    /** go-v2.66 (A2): what `listVerificationTargets` answers for CH-40; 'missing' is NOT_FOUND. */
    listed: 'missing' as 'missing' | 'forbidden' | 'offline' | { targetNo?: number; results: object[]; more: boolean },
    listings: [] as string[],
    queries: [] as string[],
    heartbeats: [] as string[],
    releases: [] as string[],
    lost: false,
    offline: false,
    missing: false,
    replay: false,
  };
  const state = {
    selected: index,
    checkId: fixtureId(9),
    lanes,
    unmeasured: false,
    rejectEstimateBeforeDispatch: false,
    failStartOnce: false,
    startOutages: 0,
    finishOutages: 0,
    finishBodies: [] as string[],
    checkpointBodies: [] as string[],
    /** The error code the next statement checkpoint is refused with, if any. */
    checkpointRefusal: null as string | null,
    chargeFailedEstimate: false,
    interruptEstimate: null as AbortController | null,
    /** #192 W8c: interrupts the run as its review is prepared, before any provider work. */
    interruptReview: null as AbortController | null,
    replaceResultsOwnerOnFinish: false,
    install: false,
    changeDuringReview: false,
    draftedSource: source,
    draftedPath: 'Main.lean',
    estimateSpend: null as number | null,
    reviewSpend: 0,
    statementSpend: 0,
    verdict: fixtureOptions.verdict ?? 'matches',
    lastDirectory: '',
  };
  await fs.mkdir(path.join(resultsPath, '.ch'), { recursive: true });
  await fs.writeFile(
    path.join(resultsPath, '.ch', 'results.json'),
    JSON.stringify({
      format: 'coldharvest-results-folder-v1',
      workflowId: index.attemptId,
      runId: fixtureId(8),
      files: [],
    })
  );
  const json = (value: object) => ({
    body: Buffer.from(JSON.stringify({ protocol: 'go-v2', ...value })),
    status: 200,
    mediaType: 'application/json',
    requestIdHeader: null,
  });
  let storedCheck: Buffer | null = null;
  const storedCheckId = fixtureId(10);
  const uploads = new Map<
    string,
    {
      id: string;
      sha256: string;
      byteLength: number;
      mediaType: string;
      receivedBytes: number;
      availability: 'upload_pending' | 'centrally_available';
    }
  >();
  // #192 W8f: the delivered bytes, so publication can read a check back as the service would serve it.
  const uploadedBytes = new Map<string, Buffer>();
  const http: HttpClient = {
    async request(url, request) {
      const uploadRoot = '/v2/verify/checks/' + state.checkId + '/artifacts';
      const listing = /^\/v2\/verify\/targets\/([^/]+)\/results$/.exec(url.pathname);
      if (listing) {
        lease.listings.push(decodeURIComponent(listing[1]!));
        if (lease.listed === 'offline') throw new TransportError('timeout');
        if (lease.listed === 'missing' || lease.listed === 'forbidden')
          return {
            ...json({
              requestId: fixtureId(98),
              error: {
                code: lease.listed === 'missing' ? 'NOT_FOUND' : 'FORBIDDEN',
                message: 'No listing.',
                currentRevision: null,
                retryAfterSeconds: null,
              },
            }),
            status: lease.listed === 'missing' ? 404 : 403,
          };
        return json({ targetNo: 40, ...lease.listed });
      }
      if (url.pathname === '/v2/verify/results') {
        lease.queries.push(url.search);
        if (lease.targetMissing)
          return {
            ...json({
              requestId: fixtureId(98),
              error: { code: 'NOT_FOUND', message: 'No run.', currentRevision: null, retryAfterSeconds: null },
            }),
            status: 404,
          };
        return json({ target: lease.target });
      }
      if (url.pathname === '/v2/verify/attempts/' + index.attemptId + '/context') return json({ context: ref });
      const leaseAction = /^\/v2\/verify\/checks\/([^/]+)\/(heartbeat|release)$/.exec(url.pathname);
      if (leaseAction) {
        const [, checkId, action] = leaseAction;
        if (action === 'heartbeat' && lease.offline) throw new Error('Synthetic unreachable service');
        if (action === 'heartbeat' && lease.missing)
          return {
            ...json({
              requestId: fixtureId(98),
              error: { code: 'NOT_FOUND', message: 'No draft.', currentRevision: null, retryAfterSeconds: null },
            }),
            status: 404,
          };
        const { idempotencyKey } = JSON.parse(String(request.body));
        (action === 'heartbeat' ? lease.heartbeats : lease.releases).push(checkId!);
        if (action === 'heartbeat' && lease.lost)
          return {
            ...json({
              requestId: fixtureId(98),
              error: { code: 'LEASE_LOST', message: 'Lease lost.', currentRevision: null, retryAfterSeconds: null },
            }),
            status: 409,
          };
        return json({
          idempotencyKey,
          replayed: false,
          leaseExpiresAt: action === 'heartbeat' ? fixtureTime : null,
        });
      }
      if (url.pathname === '/v2/snapshots/' + fixtureId(60)) return json({ manifest: manifestRef });
      if (url.pathname === '/v2/artifacts/' + manifestRef.id + '/content')
        return { ...json({}), body: manifestBytes, mediaType: 'application/octet-stream' };
      if (url.pathname === '/v2/artifacts/' + proofRef.id + '/content')
        return { ...json({}), body: proofBytes, mediaType: 'application/octet-stream' };
      if (url.pathname === '/v2/workflows/' + index.attemptId)
        return {
          ...json({
            requestId: fixtureId(98),
            error: {
              code: 'NOT_FOUND',
              message: 'No archived solve snapshot.',
              currentRevision: null,
              retryAfterSeconds: null,
            },
          }),
          status: 404,
        };
      if (url.pathname === uploadRoot) {
        const { sha256, byteLength, mediaType } = JSON.parse(String(request.body));
        const id = fixtureId(40 + uploads.size);
        const artifact = {
          id,
          sha256,
          byteLength,
          mediaType,
          receivedBytes: 0,
          availability: 'upload_pending' as const,
        };
        uploads.set(id, artifact);
        return json({ artifact });
      }
      if (url.pathname.startsWith(uploadRoot + '/')) {
        const [id, action] = url.pathname.slice(uploadRoot.length + 1).split('/');
        const artifact = uploads.get(id!);
        assert.ok(artifact);
        if (action === 'chunks') {
          assert.ok(request.body instanceof Uint8Array);
          // go-v2.73: as the service does, a chunk sent compressed is read by its decoded bytes.
          const chunk =
            request.headers?.[researchHeaders.encoding] === 'gzip'
              ? gunzipSync(request.body)
              : Buffer.from(request.body);
          assert.equal(verificationSha256(chunk), artifact.sha256);
          artifact.receivedBytes = chunk.byteLength;
          uploadedBytes.set(id!, chunk);
        } else {
          assert.equal(action, 'finalize');
          assert.equal(artifact.receivedBytes, artifact.byteLength);
          artifact.availability = 'centrally_available';
        }
        return json({ artifact });
      }
      if (url.pathname === '/v2/verify/lanes')
        return json({
          lanes: sameProvider
            ? [state.lanes]
            : [
                state.lanes,
                lanesFor(state.lanes.proof.profile.model.provider === 'openai' ? 'anthropic' : 'openai', false),
              ],
        });
      if (url.pathname === '/v2/verify/checks') {
        const body = JSON.parse(String(request.body));
        startBodies.push(body);
        if (body.formalizer && state.lanes.proof.profile.model.provider !== body.formalizer)
          state.lanes = lanesFor(body.formalizer, sameProvider);
        for (const name of await fs.readdir(root)) {
          if (!name.startsWith('verify-')) continue;
          const directory = path.join(root, name);
          const start = await fs.readFile(path.join(directory, 'start.json'), 'utf8').catch(() => null);
          if (start && JSON.parse(start).idempotencyKey === body.idempotencyKey) state.lastDirectory = directory;
        }
        if (state.startOutages > 0) {
          state.startOutages--;
          return {
            ...json({
              requestId: fixtureId(98),
              error: {
                code: 'STORAGE_UNAVAILABLE',
                message: 'Fixture outage',
                currentRevision: null,
                retryAfterSeconds: null,
              },
            }),
            status: 503,
            requestIdHeader: fixtureId(98),
          };
        }
        if (state.failStartOnce) {
          state.failStartOnce = false;
          throw new Error('Synthetic lost start acknowledgment');
        }
        return json({
          id: state.checkId,
          replayed: lease.replay,
          idempotencyKey: body.idempotencyKey,
          context: ref,
          lanes: state.lanes,
        });
      }
      if (url.pathname === '/v2/verify/checks/' + state.checkId + '/statement') {
        state.checkpointBodies.push(String(request.body));
        if (state.checkpointRefusal) {
          const code = state.checkpointRefusal;
          state.checkpointRefusal = null;
          return {
            ...json({
              requestId: fixtureId(97),
              error: { code, message: 'Fixture refusal', currentRevision: null, retryAfterSeconds: null },
            }),
            status: code === 'CONTENT_CONFLICT' ? 409 : 503,
            requestIdHeader: fixtureId(97),
          };
        }
        const { idempotencyKey, review, statement, backTranslation, fidelity } = JSON.parse(String(request.body));
        // Check the actual approval under its own rule, including a go-v2.57 disputed label when present.
        await verifyApprovedStatementSchema.parseAsync({ statement, review, backTranslation, fidelity });
        return json({ idempotencyKey, replayed: false });
      }
      if (url.pathname === '/v2/verify/checks/' + state.checkId + '/finish') {
        state.finishBodies.push(String(request.body));
        if (state.finishOutages > 0) {
          state.finishOutages--;
          return {
            ...json({
              requestId: fixtureId(98),
              error: {
                code: 'STORAGE_UNAVAILABLE',
                message: 'Fixture outage',
                currentRevision: null,
                retryAfterSeconds: null,
              },
            }),
            status: 503,
            requestIdHeader: fixtureId(98),
          };
        }
        // go-v2.74: the service keeps the private half of a refusal out of the record.
        const {
          idempotencyKey,
          protocol: _protocol,
          refusalDetails: _private,
          ...result
        } = JSON.parse(String(request.body));
        const check = {
          ...result,
          id: state.checkId,
          attemptId: index.attemptId,
          checkedAt: fixtureTime,
          targetId: index.problem.targetId,
          targetVersionId: index.problem.targetVersionId,
          resultRevisionId: index.eligibleResultId,
          contributorId: index.participantId,
          attestation: 'client-attested',
        };
        storedCheck = Buffer.from(JSON.stringify(check));
        state.selected = { ...state.selected, verified: [{ ...check, leanPath: path.join(resultsPath, 'lean') }] };
        if (state.replaceResultsOwnerOnFinish) {
          const marker = path.join(resultsPath, '.ch', 'results.json');
          const previous = JSON.parse(await fs.readFile(marker, 'utf8'));
          await fs.writeFile(marker, JSON.stringify({ ...previous, workflowId: fixtureId(90) }));
        }
        return json({
          check: { id: storedCheckId, sha256: verificationSha256(storedCheck), byteLength: storedCheck.byteLength },
          idempotencyKey,
          replayed: false,
        });
      }
      if (storedCheck && url.pathname === '/v2/artifacts/' + storedCheckId + '/content')
        return { ...json({}), body: storedCheck, mediaType: 'application/octet-stream' };
      const uploaded = /^\/v2\/artifacts\/([^/]+)\/content$/.exec(url.pathname)?.[1];
      const uploadedBody =
        uploaded !== undefined &&
        uploads.get(uploaded)?.availability === 'centrally_available' &&
        uploadedBytes.get(uploaded);
      if (uploadedBody) {
        const offset = Number(url.searchParams.get('offset'));
        return {
          ...json({}),
          body: uploadedBody.subarray(offset, offset + Number(url.searchParams.get('bytes'))),
          mediaType: 'application/octet-stream',
        };
      }
      assert.equal(url.pathname, '/v2/artifacts/' + ref.id + '/content');
      assert.equal(Number(url.searchParams.get('offset')), 0);
      assert.equal(Number(url.searchParams.get('bytes')), bytes.length);
      return { ...json({}), body: bytes, mediaType: 'application/octet-stream' };
    },
  };
  const service = new LaunchService(
    LOCAL_DEVELOPMENT,
    fixtureOptions.retryWindowMs === undefined ? http : verificationHttpClient(http, fixtureOptions.retryWindowMs)
  );
  const options: Options = {
    root,
    host: fixtureOptions.toolchain
      ? { platform: process.platform, arch: process.arch }
      : { platform: 'linux', arch: 'x64' },
    onStatementCheckpoint: async () => {},
    toolchainRoot: path.join(home, 'toolchains'),
    defaultProvider: formalizer,
    signal: t.signal,
    commandName: 'ch',
    // go-v2.78: a session that records a re-review by its label; an older one is refused before the review.
    rereviewLabels: true,
    receipt: 'a'.repeat(43),
    service,
    routes: [
      { provider: formalizer, mode: 'subscription' },
      ...(!sameProvider ? [{ provider: lanes.review.profile.model.provider, mode: 'subscription' }] : []),
    ],
    localPaths: async () => new Map([[index.attemptId, resultsPath]]),
    index: {
      file: path.join(root, '.coldharvest'),
      readForVerification: async () => entries,
      // The service's list is read (and the read announced) on each refresh here.
      refresh: async (
        _paths: unknown,
        _signal: unknown,
        reading: <T>(work: () => Promise<T>) => Promise<T> = (work) => work()
      ) =>
        reading(async () => {
          refreshes++;
          entries.push(...remote.splice(0));
          return entries;
        }),
      addTargetAttempts: async (_target: string, ids: readonly string[]) => {
        lookups.push([...ids]);
        if (lookup.fails) throw new LaunchServiceError('NOT_FOUND', null, 'readNoveltyAttempt');
        if (lookup.refused) return null;
        for (const entry of remote.filter(({ attemptId }) => ids.includes(attemptId))) {
          remote.splice(remote.indexOf(entry), 1);
          entries.push(entry);
        }
        return entries;
      },
      upsert: async (_attemptId: string, recorded: string | null) => {
        if (fixtureOptions.foreign) assert.fail('Another participant’s result is not indexed.');
        upserts.push(recorded);
        return state.selected;
      },
    },
    ui: {
      async line(value) {
        shown.push(value);
      },
      async exact(value) {
        shown.push(value);
      },
      async copyable(value) {
        shown.push(value);
      },
      async path(value) {
        shown.push(value);
      },
      async choose(message, choices, initial) {
        picks.push([...choices]);
        // #92 B5: the start question reads the scripted cap reply: none declines (as the old confirmation did by
        // default), '' starts at the default cap, and an amount is typed into the cap prompt that follows.
        if (message === 'Start Lean verification?') {
          prompts.push(message);
          const reply = budgetReplies[0] ?? null;
          if (reply === null) {
            budgetReplies.shift();
            return 'skip' as typeof initial;
          }
          if (reply === '') {
            budgetReplies.shift();
            return 'start' as typeof initial;
          }
          // #179 W8l: only an API key's start offers another stop.
          if (!choices.some(({ value }) => value === 'custom'))
            assert.fail('A subscription start offers no cap: script no amount for it.');
          return 'custom' as typeof initial;
        }
        if (message === 'Choose the Lean formalizer')
          return (
            chooseReplies[0] === 'anthropic' || chooseReplies[0] === 'openai' ? chooseReplies.shift() : initial
          ) as typeof initial;
        if (
          !message.startsWith('Continue the saved verification of ') &&
          !message.startsWith('Set aside the saved verification of ') &&
          !message.startsWith('Use the statement approved in check ')
        )
          return initial;
        prompts.push(message);
        return (chooseReplies.shift() as typeof initial | undefined) ?? initial;
      },
      async confirm(message, _signal, initial = false) {
        prompts.push(message);
        preselected.push(initial);
        return confirmReplies.shift() ?? false;
      },
      async inputText(message, initial, validate) {
        prompts.push(message);
        const reply = budgetReplies.shift() ?? null;
        if (reply === null) return null;
        const value = reply || initial;
        assert.equal(validate(value), undefined);
        return value;
      },
    },
    async lookup(url) {
      lookupUrls.push(url);
      return { url, status: 200, headers: {}, body: upstreamSource };
    },
    async toolchain({ confirm, root }) {
      if (
        state.install &&
        !(await confirm({
          lean: 'v4.35.0',
          mathlib: 'b'.repeat(40),
          directory: root,
          installedGiB: 11,
        }))
      )
        return null;
      assert.ok(fixtureOptions.toolchain, 'real toolchain test must provide its verified installation');
      return fixtureOptions.toolchain;
    },
    executor(_, phaseRoot) {
      state.lastDirectory = path.dirname(phaseRoot);
      return {
        async prepareLaunch(request) {
          launchRequestSchema.parse(request);
          if (request.task.launch.outputRole === 'verify_review' && state.interruptReview) {
            state.interruptReview.abort();
            state.interruptReview = null;
            throw new DOMException('This operation was aborted', 'AbortError');
          }
          requests.push(request);
          const directory = path.join(phaseRoot, request.executionId);
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          return { request, directory, input: '', inputSha256: '0'.repeat(64), controls: {}, adapterVersion: 'test' };
        },
        async dispatchLaunch({ request, directory }) {
          const role = request.task.launch.outputRole;
          if (!state.unmeasured) {
            const amount =
              (role === 'verify_estimate'
                ? state.estimateSpend
                : role === 'verify_review' || role === 'verify_backtranslate' || role === 'verify_backjudge'
                  ? state.reviewSpend
                  : state.statementSpend) ?? 0;
            await writeUsageReport(directory, {
              estimateMicrousd: {
                ordinaryInput: amount,
                cacheRead: 0,
                cacheWrite: { low: 0, high: 0 },
                output: 0,
                total: { low: amount, high: amount },
              },
            });
          }
          const answer =
            role === 'verify_estimate'
              ? {
                  kind: role,
                  minutes: { low: 3, high: 7 },
                  spendMicrousd: { low: 1_000_000, high: fixtureOptions.highSpend ?? 2_000_000 },
                  blockers: ['Check the available arithmetic lemmas.'],
                }
              : role === 'verify_backtranslate'
                ? { kind: role, statement: 'Synthetic back-translation of the Lean type.' }
                : role === 'verify_backjudge'
                  ? {
                      kind: role,
                      verdict:
                        fixtureOptions.judgeVerdict ??
                        (fixtureOptions.fidelity ?? fidelityFor(state.verdict)).targetVerdict,
                      reason: 'Synthetic judge of the back-translation.',
                    }
                  : role === 'verify_statement'
                    ? {
                        kind: role,
                        declaration: 'exactClaim',
                        relativePath: state.draftedPath,
                        source: state.draftedSource,
                        ...(fixtureOptions.scope && { scope: fixtureOptions.scope }),
                      }
                    : {
                        kind: role,
                        verdict: state.verdict,
                        note: 'Synthetic independent review.',
                        ...(fixtureOptions.scopeReview && { scopeReview: fixtureOptions.scopeReview }),
                        ...(fixtureOptions.fidelity === null
                          ? {}
                          : (fixtureOptions.fidelity ?? fidelityFor(state.verdict))),
                      };
          if (role === 'verify_review' && state.changeDuringReview) {
            const lean = path.join(resultsPath, 'lean');
            await fs.mkdir(lean, { recursive: true });
            await fs.writeFile(path.join(lean, 'Main.lean'), source + '\n');
          }
          assert.match(role, /^verify_(estimate|statement|review|backtranslate|backjudge)$/);
          const identity = {
            executionId: request.executionId,
            taskId: request.task.id,
            sessionId: null,
            requestId: null,
            requestedModel: request.task.model.modelId,
            requestedEffort: request.task.model.effort,
            effectiveModel: request.task.model.modelId,
            effectiveEffort: request.task.model.effort,
          };
          if (role === 'verify_estimate' && state.rejectEstimateBeforeDispatch) {
            state.interruptEstimate?.abort();
            return {
              identity,
              state: state.chargeFailedEstimate ? 'unknown' : 'rejected_before_execution',
              failure: state.chargeFailedEstimate
                ? state.interruptEstimate
                  ? 'cancelled'
                  : 'invalid_output'
                : 'unsupported_capability',
              usage: null,
              observedTools: [],
              directory,
              research: null,
            };
          }
          return {
            identity,
            state: 'returned',
            failure: null,
            usage: null,
            observedTools: [],
            directory,
            research: parseLaunchResearch(request.task.launch, answer),
          };
        },
        async adoptLaunch() {
          return assert.fail('Every phase must have a fresh request.');
        },
        async recoverLaunch() {
          return assert.fail('V6 does not resume provider sessions.');
        },
        cancel() {
          assert.fail('No provider cancellation was requested.');
        },
      };
    },
  };
  const run = (selector: string | null = null, yes = false) => runVerificationCommand({ selector, yes }, options);
  const phases = () => requests.map(({ task }) => task.launch.outputRole);
  async function saved(name: string) {
    return JSON.parse(await fs.readFile(path.join(state.lastDirectory, name), 'utf8'));
  }
  async function savedDiagnostics() {
    const name = (await fs.readdir(state.lastDirectory)).find((entry) => entry.startsWith('statement-diagnostics-'));
    assert.ok(name);
    return saved(name);
  }
  return {
    options,
    index,
    context,
    lease,
    state,
    lanes,
    entries,
    remote,
    refreshes: () => refreshes,
    lookups,
    lookup,
    root,
    resultsPath,
    upserts,
    run,
    requests,
    phases,
    shown,
    prompts,
    picks,
    confirmReplies,
    preselected,
    chooseReplies,
    budgetReplies,
    startBodies,
    uploads,
    lookupUrls,
    saved,
    savedDiagnostics,
    existingLead,
    deliveredCheck: () =>
      storedCheck && {
        id: storedCheckId,
        bytes: storedCheck,
        ref: { id: storedCheckId, sha256: verificationSha256(storedCheck), byteLength: storedCheck.byteLength },
      },
  };
}

// Recreate the start file written by go-v2.6 before its first provider call.
/**
 * #179 W8l: the review on an API key (the formalizer stays on its subscription), where verify says its stop and its
 * start question can set another. A legacy fixture's saved start must already name the API-key route.
 */
function apiKeyReview(f: Awaited<ReturnType<typeof fixture>>) {
  const review = f.lanes.review;
  f.state.lanes = verificationLanesSchema.parse({
    ...f.lanes,
    review: { ...review, profile: { ...review.profile, model: { ...review.profile.model, mode: 'api_key' } } },
  });
  f.options.routes = f.options.routes.map((route) =>
    route.provider === review.profile.model.provider ? { ...route, mode: 'api_key' as const } : route
  );
  return f;
}

// The installed command must reconcile these runs under their original accounting.
async function legacyFixture(t: TestContext, options: FixtureOptions = {}, reviewMode?: 'api_key') {
  const f = await fixture(t, options);
  const directory = path.join(f.root, 'verify-before-observations');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (reviewMode)
    f.options.routes = f.options.routes.map((route) =>
      route.provider === f.lanes.review.profile.model.provider ? { ...route, mode: reviewMode } : route
    );
  const start = {
    protocol: 'go-v2',
    idempotencyKey: fixtureId(96),
    attemptId: f.index.attemptId,
    resultRevisionId: f.index.eligibleResultId,
    routes: f.options.routes,
  };
  await fs.writeFile(path.join(directory, 'start.json'), canonicalTransportJson(start) + '\n', { mode: 0o600 });
  // Before the first start, the saved run is continued.
  const choose = f.options.ui.choose;
  f.options.ui.choose = (message, choices, initial, signal) =>
    message.startsWith('Continue the saved verification of ') && !f.startBodies.length
      ? Promise.resolve(initial)
      : choose(message, choices, initial, signal);
  return f;
}

test('verify checks the selected results location before running a phase', async (t) => {
  const f = await fixture(t);
  let checked = false;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      {
        ...f.options,
        async resultsPathAllowed(location) {
          assert.ok(location);
          checked = true;
          return false;
        },
      }
    ),
    EXIT.setup
  );
  assert.ok(checked);
  assert.deepEqual(f.phases(), []);
});

test('go-v2.63: a new check whose provider has no harness here stops before it starts or spends', async (t) => {
  const f = await fixture(t);
  const probed: string[][] = [];
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      { ...f.options, installedHarnesses: async (providers) => (probed.push([...providers]), ['openai']) }
    ),
    EXIT.setup
  );
  assert.deepEqual(probed, [['openai', 'anthropic']]);
  // The command to type ends its line, with nothing touching its end.
  assert.ok(
    f.shown.includes(
      'Verification here uses OpenAI and Anthropic, but Anthropic has no harness installed on this machine (installed here: OpenAI). Nothing was started. Install it, or name the providers to use: ch verify CH-40 --provider openai --yes'
    ),
    f.shown.join('\n')
  );
  assert.deepEqual(f.startBodies, []);
  assert.deepEqual(f.phases(), []);
  // An API-key route runs through the same harness; neither installed names a placeholder for the person's choice.
  f.shown.length = 0;
  probed.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      {
        ...f.options,
        routes: [
          { provider: 'openai', mode: 'subscription' },
          { provider: 'anthropic', mode: 'api_key' },
        ],
        installedHarnesses: async (providers) => (probed.push([...providers]), []),
      }
    ),
    EXIT.setup
  );
  assert.deepEqual(probed, [['openai', 'anthropic']]);
  assert.match(
    f.shown.join('\n'),
    /have no harness installed on this machine \(installed here: neither\)\. Nothing was started\. Install them, or name the providers to use: ch verify CH-40 --provider <provider> --yes$/m
  );
  assert.deepEqual(f.startBodies, []);
});

test('#106: verify stops, before starting, when the attempt was relocated after it was selected', async (t) => {
  const f = await fixture(t);
  const asked: string[] = [];
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      {
        ...f.options,
        async relocatedFolder(attemptId) {
          asked.push(attemptId);
          return '/synthetic/relocated results';
        },
      }
    ),
    EXIT.setup
  );
  assert.equal(asked.length, 1);
  const said = f.shown.join('\n');
  assert.ok(
    said.includes(
      `results folder was relocated. Run ch sync --path '/synthetic/relocated results' --attempt ${f.index.attemptId}`
    ),
    said
  );
  assert.doesNotMatch(said, /ch sync\b(?! --path )/);
  assert.deepEqual(f.phases(), []);
});

test('#106: a missing relocated folder gets its exact restoration command before verification starts', async (t) => {
  const f = await fixture(t);
  await fs.rename(f.resultsPath, f.resultsPath + '.away');
  const code = await runVerificationCommand(
    { selector: 'CH-40', yes: true },
    {
      ...f.options,
      commandName: 'npx coldharvest',
      async relocatedFolder(id) {
        assert.equal(id, f.index.attemptId);
        return f.resultsPath;
      },
    }
  );
  const said = f.shown.join('\n');
  assert.equal(code, EXIT.setup, said);
  assert.ok(
    said.includes(
      `The results folder is missing. Run npx coldharvest sync --path ${f.resultsPath} --attempt ${f.index.attemptId} first.`
    ),
    said
  );
  assert.doesNotMatch(said, /coldharvest sync\b(?! --path )/);
  assert.deepEqual(f.startBodies, []);
  assert.deepEqual(f.phases(), []);
});

test('#114: verify refuses an account verification journal with a Windows drive mounted below it', async (t) => {
  const f = await fixture(t);
  const checked: string[] = [];
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      {
        ...f.options,
        async privatePathAllowed(location) {
          checked.push(location);
          return false;
        },
      }
    ),
    EXIT.setup
  );
  assert.deepEqual(checked, [f.options.root]);
  assert.deepEqual(f.phases(), []);
});

test('explicit verification shows the selected partial claim before checking setup', async (t) => {
  const f = await fixture(t);
  f.index.solves[0]!.outcome = 'partial';
  f.options.routes = [];
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup);
  assert.ok(f.shown.some((line) => /CH-40.*A synthetic equality.*Partial progress/.test(line)));
  assert.ok(f.shown.includes(warning));
  assert.deepEqual(f.phases(), []);
});

test('no eligible candidates, an inexact selector, and ambiguous --yes spend nothing', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run('CH-4', true), EXIT.ok);
  f.entries.push({ ...f.index, attemptId: fixtureId(13) });
  assert.equal(await f.run('CH-40', true), EXIT.usage);
  f.entries.length = 0;
  assert.equal(await f.run(), EXIT.ok);
  assert.ok(f.shown.includes('Nothing to verify'));
  assert.equal(f.startBodies.length, 0);
  assert.equal(f.requests.length, 0);
  await assert.rejects(fs.stat(f.root), { code: 'ENOENT' });
});

test('#179: verify says what it waits on while it reads the service attempt list, and only then', async (t) => {
  const f = await fixture(t);
  f.options.routes = [];
  const waits: string[] = [];
  f.options.ui = {
    ...f.options.ui,
    request: (async (label: string, _success: unknown, work: () => Promise<unknown>) => {
      waits.push(label);
      return work();
    }) as NonNullable<typeof f.options.ui.request>,
  };
  // An indexed attempt reads nothing from the service: no step is shown.
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual(waits, []);
  // A selector the index lacks reads the service's list under a step that names it.
  assert.equal(await f.run('CH-41', true), EXIT.ok);
  assert.deepEqual(waits, ['Reading your attempts from the service…']);
  assert.equal(f.refreshes(), 1);
});

test('#179 W8g: an attempt made on another machine is read from the service once before a selector names nothing', async (t) => {
  const f = await fixture(t);
  f.options.routes = [];
  // Only the service lists the attempt: CH-40, its ID, its prefix and its run number each find it after one read.
  f.lease.target = { ...f.lease.target, own: true, available: true, refusal: null };
  for (const selector of ['CH-40', f.index.attemptId, f.index.attemptId.slice(0, 8), '17']) {
    f.remote.push(...f.entries.splice(0));
    const before = f.refreshes();
    f.shown.length = 0;
    assert.equal(await f.run(selector, true), EXIT.setup, selector + '\n' + f.shown.join('\n'));
    assert.ok(f.shown.includes(warning), selector);
    assert.equal(f.refreshes(), before + 1, selector);
  }
  // An indexed attempt reads nothing more.
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.equal(f.refreshes(), 4);
  // Still missing once the list is read: the last line says why, and the list is read once.
  assert.equal(await f.run('CH-41', true), EXIT.ok);
  assert.equal(
    f.shown.at(-1),
    'Nothing to verify. None of your attempts is on CH-41, on this machine or on the service. To verify another participant’s result, name it by its run number: ch verify <run number>'
  );
  assert.equal(await f.run('abcdef01', true), EXIT.usage);
  assert.equal(
    f.shown.at(-1),
    'This prefix matches none of your attempts, on this machine or on the service. Check the ID or use a full attempt ID.'
  );
  f.lease.targetMissing = true;
  assert.equal(await f.run(fixtureId(99), true), EXIT.usage);
  assert.equal(
    f.shown.at(-1),
    'No public result, and none of your attempts on this machine or on the service, has this ID.'
  );
  assert.equal(f.refreshes(), 7);
  // A run number is looked up on the service, not in the attempt list.
  assert.equal(await f.run('18', true), EXIT.usage);
  assert.equal(f.refreshes(), 7);
  // An all-digit prefix is also a run number: an attempt only the service lists comes first, as an indexed one does.
  f.index.attemptId = '12345678-0000-4000-8000-000000000040';
  f.remote.push(...f.entries.splice(0));
  const queries = f.lease.queries.length;
  assert.equal(await f.run('12345678', true), EXIT.setup, f.shown.join('\n'));
  assert.ok(f.shown.includes(warning));
  assert.equal(f.lease.queries.length, queries);
  assert.equal(f.refreshes(), 8);
  // Found, with nothing to check: the attempt's result was not supported as stated, or its check already passed.
  f.entries[0] = { ...f.index, eligibleResultId: null };
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.equal(
    f.shown.at(-1),
    'Nothing to verify. CH-40 has no result that review supported against the problem as stated, so there is no proof to check.'
  );
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok);
  assert.match(f.shown.at(-1)!, /^Nothing to verify\. This attempt has no result that review supported/);
  assert.equal(f.refreshes(), 8);
  assert.equal(f.startBodies.length, 0);
});

test('CH-55532: a named result whose current check passed says so, with its label and next command', async (t) => {
  const f = await fixture(t);
  const checker = {
    elapsedMs: 1,
    build: null,
    kernelReplay: null,
    warnings: 0,
    sourceAudit: null,
    nonvacuity: 'witnessed',
    mainTypeSha256: 'a'.repeat(64),
    declarations: [],
    unproven: [],
    usesNativeDecide: false,
    nativeDecideAxioms: [],
  };
  const passed = {
    id: fixtureId(90),
    checkedAt: '2026-12-15T05:19:36.045Z',
    status: 'passed',
    cause: null,
    resultRevisionId: f.index.eligibleResultId,
    attemptId: f.index.attemptId,
    manifest: null,
    review: { targetVerdict: 'stronger', catalogClaim: { follows: true, note: 'It follows.' } },
    checker,
    leanPath: null,
  } as unknown as NonNullable<NoveltyIndexEntry['verified']>[number];
  f.index.verified = [passed];
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  // Approved before go-v2.57: no recorded label; the review's stronger-with-claim-following rule names it.
  assert.equal(
    f.shown.at(-1),
    'CH-40 is already Lean-checked (passed 2026-12-15, proves more than asked). Run ch novelty CH-40 to search for earlier work on it. To run a full new check anyway, run ch verify CH-40 --again'
  );
  // A go-v2.57 label is said as recorded.
  f.index.verified = [{ ...passed, fidelity: { label: 'matches', unread: [] } } as unknown as typeof passed];
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.match(
    f.shown.at(-1)!,
    /^CH-40 is already Lean-checked \(passed 2026-12-15, matches the problem as stated\)\./u
  );
  // An older pass under cited hypotheses says so.
  const scoped = { origin: { kind: 'written' }, scope: { hypotheses: [{ theorem: 'T', paper: 'P' }] } };
  f.index.verified = [{ ...passed, statement: scoped } as unknown as typeof passed];
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.match(f.shown.at(-1)!, /\(passed 2026-12-15, under cited hypotheses\)\./u);
  // A re-reviewed pass with its novelty check suggests nothing further (#179: publishing is suggested nowhere).
  f.index.verified = [{ ...passed, inheritedProof: { checkId: fixtureId(91) } } as unknown as typeof passed];
  f.index.noveltyCheck = [{ id: fixtureId(92), verdict: 'inconclusive' }] as unknown as typeof f.index.noveltyCheck;
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.equal(
    f.shown.at(-1),
    'CH-40 is already Lean-checked (passed 2026-12-15, proves more than asked). To run a full new check anyway, run ch verify CH-40 --again'
  );
  f.index.noveltyCheck = [];
  // #192 W8f: a supplied formalization's pass leads on as a drafted one does (here, to the novelty check first).
  f.index.verified = [
    {
      ...passed,
      formalizer: null,
      fidelity: { label: 'matches', unread: [], redraft: null },
    } as unknown as typeof passed,
  ];
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.equal(
    f.shown.at(-1),
    'CH-40 is already Lean-checked (passed 2026-12-15, matches the problem as stated). Run ch novelty CH-40 to search for earlier work on it. To run a full new check anyway, run ch verify CH-40 --again'
  );
  // A second attempt on CH-40: the hint names this attempt, never the number another attempt shares.
  f.index.verified = [passed];
  f.entries.push({ ...f.index, attemptId: fixtureId(13), verified: [], completedAt: '2026-12-16T00:00:00.000Z' });
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok);
  assert.match(
    f.shown.at(-1)!,
    /^CH-40 \([0-9a-f]{8,}\) is already Lean-checked .* Run ch novelty [0-9a-f]{8,} to search .* run ch verify [0-9a-f]{8,} --again$/u
  );
  f.entries.pop();
  // Without a selector, and for a check that did not pass, nothing changes.
  assert.equal(await f.run(undefined, true), EXIT.ok);
  assert.equal(f.shown.at(-1), 'Nothing to verify');
  f.index.verified = [{ ...passed, status: 'failed' } as unknown as typeof passed];
  f.options.routes = [];
  const before = f.shown.length;
  assert.notEqual(await f.run('CH-40', true), EXIT.ok);
  assert.ok(!f.shown.slice(before).some((line) => /already Lean-checked/.test(line)), f.shown.join('\n'));
  assert.equal(f.startBodies.length, 0);
  assert.equal(f.requests.length, 0);
});

/** A complete pass of the fixture's result: named as already checked, and never offered. */
function completePass(f: Awaited<ReturnType<typeof fixture>>, extra: object = {}) {
  const passed = {
    id: fixtureId(90),
    checkedAt: '2026-12-15T05:19:36.045Z',
    status: 'passed',
    cause: null,
    resultRevisionId: f.index.eligibleResultId,
    attemptId: f.index.attemptId,
    manifest: null,
    review: { targetVerdict: 'matches', catalogClaim: null },
    fidelity: { label: 'matches', unread: [], redraft: null },
    formalizer: verifyExecutionRoute(f.lanes.proof),
    spendMicrousd: 1,
    elapsedMs: 1,
    proofExecutions: [],
    checker: null,
    leanPath: null,
    ...extra,
  } as unknown as NonNullable<NoveltyIndexEntry['verified']>[number];
  f.index.verified = [passed];
  // A new check stops at the toolchain question, before any provider work.
  f.options.toolchain = async () => null;
  return passed;
}
const savedChecks = async (f: Awaited<ReturnType<typeof fixture>>) =>
  (await fs.readdir(f.root).catch(() => [])).filter((name) => name.startsWith('verify-'));

test('#179: only --again redoes a passed check, as a full new check that leaves the earlier one as it was', async (t) => {
  // A re-reviewed pass, whose proof an earlier check holds, is redone too: the new check inherits nothing.
  for (const extra of [{}, { rereviewedFrom: fixtureId(89), inheritedProof: true }]) {
    const f = await fixture(t);
    const passed = completePass(f, extra);
    const before = JSON.stringify(passed);
    // Without it, the pass is neither offered nor started, whether it is named or not.
    assert.equal(await f.run(), EXIT.ok);
    assert.equal(await f.run('CH-40'), EXIT.ok);
    assert.equal(await f.run('CH-40', true), EXIT.ok);
    assert.equal(
      f.shown.at(-1),
      'CH-40 is already Lean-checked (passed 2026-12-15, matches the problem as stated). Run ch novelty CH-40 to search for earlier work on it. To run a full new check anyway, run ch verify CH-40 --again'
    );
    assert.deepEqual([f.startBodies, f.picks, await savedChecks(f)], [[], [], []]);
    const again = (yes: boolean) => runVerificationCommand({ selector: 'CH-40', yes, again: true }, f.options);
    assert.equal(await again(true), EXIT.ok, f.shown.join('\n'));
    assert.ok(
      f.shown.some((line) => line.endsWith(' · Last check passed · New check (--again)')),
      f.shown.join('\n')
    );
    assert.equal(f.startBodies.length, 1);
    const start = await f.saved('start.json');
    assert.equal(start.resultRevisionId, f.index.eligibleResultId);
    for (const kept of ['rereviewCandidate', 'reuseCandidate', 'supplied']) assert.ok(!(kept in start), kept);
    // Its mark is this machine's own: the service is sent the ordinary start.
    assert.equal(start.again, true);
    assert.ok(!/again/u.test(JSON.stringify(f.startBodies[0])), JSON.stringify(f.startBodies[0]));
    assert.equal(JSON.stringify(f.index.verified), '[' + before + ']');
    // Stopped here (at the toolchain question), it is one saved check: named without --again, continued only with it.
    assert.equal(await f.run('CH-40', true), EXIT.ok);
    assert.match(
      f.shown.at(-1)!,
      / A new check of it was started and has not finished\. To continue it, run ch verify CH-40 --again$/u
    );
    assert.equal(
      await runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, providersNamed: ['openai'] }),
      EXIT.ok
    );
    assert.ok(
      f.shown
        .at(-1)!
        .endsWith(
          ' To continue it, run ch verify CH-40 --again. To set it aside for one with the options given, run ch verify CH-40 --again --provider openai'
        ),
      f.shown.at(-1)
    );
    assert.equal(f.startBodies.length, 1);
    assert.equal(await again(true), EXIT.ok, f.shown.join('\n'));
    assert.equal((await savedChecks(f)).length, 1);
    assert.equal((await f.saved('start.json')).idempotencyKey, start.idempotencyKey);
    assert.deepEqual(f.phases(), []);
  }
});

test('#179: --again never re-reviews: a pass a re-review is offered for gets a new check, and a saved re-review is set aside only when asked', async (t) => {
  // Its judge gave no verdict (re-reviewed even under --yes), or disagreed without the claim's direction (never then).
  for (const dispute of ['unavailable', 'direction'] as const) {
    const f = await fixture(t);
    if (dispute === 'unavailable') await judgeUnavailablePass(f);
    else await judgeDisputedPass(f, 'Redo lane.\n' + judgeInstructionBeforeDirection);
    f.options.toolchain = async () => null;
    const code = await runVerificationCommand({ selector: f.index.attemptId, yes: true, again: true }, f.options);
    assert.equal(code, EXIT.ok, f.shown.join('\n'));
    assert.ok(!('rereviewCandidate' in (await f.saved('start.json'))), dispute);
    assert.ok(!f.picks.flat().some((choice) => choice.value === 'rereview'), JSON.stringify(f.picks));
    assert.deepEqual([f.phases(), f.state.finishBodies], [[], []], dispute);
  }
  const f = await fixture(t);
  const { prior } = await judgeUnavailablePass(f);
  f.options.toolchain = async () => null;
  f.state.failStartOnce = true;
  await assert.rejects(f.run('CH-40', true), /lost start acknowledgment/u);
  assert.equal((await f.saved('start.json')).rereviewCandidate, prior.id);
  const rereview = f.state.lastDirectory;
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true, again: true }, f.options),
    EXIT.setup,
    f.shown.join('\n')
  );
  assert.equal(
    f.shown.at(-1),
    'A saved verification of CH-40 has not finished. Nothing was started. To continue it, run ch verify CH-40 without --again. To set it aside and start a new check, run ch verify CH-40 --again in an interactive terminal, without --yes.'
  );
  assert.equal(f.startBodies.length, 1);
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false, again: true }, f.options), EXIT.ok);
  assert.equal(f.startBodies.length, 2, f.shown.join('\n'));
  assert.notEqual(f.state.lastDirectory, rereview);
  assert.ok(!('rereviewCandidate' in (await f.saved('start.json'))));
  await fs.access(path.join(rereview, 'closed.json'));
  assert.deepEqual(f.phases(), []);
});

test('#179: --again is for exactly one own attempt; one whose last check did not pass is verified as without it', async (t) => {
  const f = await fixture(t);
  completePass(f);
  // Two attempts on the number: neither is chosen, and the command for the one that passed is given.
  f.entries.push({ ...f.index, attemptId: fixtureId(13), verified: [] });
  const again = (selector: string) => runVerificationCommand({ selector, yes: true, again: true }, f.options);
  assert.equal(await again('CH-40'), EXIT.usage);
  assert.deepEqual(f.shown.slice(-2), [
    'CH-40 names 2 of your attempts, and --again redoes one. Nothing was started. Name it by its attempt ID:',
    `  ch verify ${f.index.attemptId} --again --yes · passed 2026-12-15`,
  ]);
  assert.deepEqual(f.startBodies, []);
  assert.equal(await again(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
  assert.equal(f.startBodies.length, 1);
  // Another participant's result, by its run number or its ID.
  for (const selector of ['17', fixtureId(5)]) {
    const other = await fixture(t, { foreign: true });
    assert.equal(
      await runVerificationCommand({ selector, yes: true, again: true }, other.options),
      EXIT.usage,
      other.shown.join('\n')
    );
    assert.equal(
      other.shown.at(-1),
      '--again redoes a check of one of your own results: name it by its CH number or attempt ID. Nothing was started.'
    );
    assert.deepEqual([other.startBodies, other.lease.heartbeats, other.phases()], [[], [], []]);
  }
  // Nor one that cannot be checked now: no wait would make the option work.
  for (const refusal of ['lean_full', 'leased'] as const) {
    const other = await fixture(t, { foreign: true });
    other.lease.target = { ...other.lease.target, available: false, refusal } as typeof other.lease.target;
    assert.equal(await runVerificationCommand({ selector: '17', yes: true, again: true }, other.options), EXIT.usage);
    assert.match(other.shown.at(-1)!, /^--again redoes a check of one of your own results/u, refusal);
  }
  // Nothing passed: the option changes nothing, and a result review did not support still has nothing to check.
  const failed = await fixture(t);
  completePass(failed, { status: 'failed' });
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true, again: true }, failed.options),
    EXIT.ok,
    failed.shown.join('\n')
  );
  assert.equal(failed.startBodies.length, 1);
  assert.ok(!failed.shown.some((line) => line.includes('New check (--again)')), failed.shown.join('\n'));
  const unsupported = await fixture(t);
  completePass(unsupported);
  unsupported.entries[0] = { ...unsupported.index, eligibleResultId: null };
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true, again: true }, unsupported.options),
    EXIT.ok
  );
  assert.match(unsupported.shown.at(-1)!, /^Nothing to verify\. CH-40 has no result that review supported/u);
  assert.deepEqual(unsupported.startBodies, []);
});

test('#179: --again takes a supplied proof and named providers, and stays in the command to type again', async (t) => {
  const f = await fixture(t);
  f.options.suppliedProofs = true;
  completePass(f);
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  const files = `--proof ${proof.main} --proof ${proof.verification}`;
  // Without it, supplied files redo nothing, and the line says what would.
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, f.options), EXIT.ok);
  // It keeps the files and providers typed, or a model would draft what was supplied; --yes is typed again knowingly.
  assert.match(f.shown.at(-1)!, /^CH-40 is already Lean-checked /u);
  assert.ok(f.shown.at(-1)!.endsWith(` run ch verify CH-40 --again ${files}`), f.shown.at(-1));
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true, hint: { text: 'Try induction.', file: null } } as never,
      { ...f.options, providersNamed: ['openai'] }
    ),
    EXIT.ok
  );
  assert.ok(
    f.shown.at(-1)!.endsWith(' run ch verify CH-40 --again --provider openai with the same --hint/--hint-file options'),
    f.shown.at(-1)
  );
  // With it, the supplied proof goes on to its local Lean check (here to the toolchain question), before any start.
  const selection = { selector: 'CH-40', yes: true, proof, again: true };
  assert.equal(await runVerificationCommand(selection, f.options), EXIT.ok, f.shown.join('\n'));
  assert.ok(f.shown.includes('Lean toolchain installation skipped.'), f.shown.join('\n'));
  assert.equal(
    await runVerificationCommand(selection, { ...f.options, installedHarnesses: async () => ['openai'] }),
    EXIT.setup
  );
  assert.ok(f.shown.at(-1)!.endsWith(`: ch verify CH-40 --again --provider openai ${files} --yes`), f.shown.at(-1));
  // Without a terminal or --yes nothing starts, and the command given keeps the option.
  f.options.ui.choose = async () => null;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: false, again: true },
      { ...f.options, providersNamed: ['anthropic'] }
    ),
    EXIT.usage
  );
  assert.equal(f.shown.at(-1), 'Use an interactive terminal or ch verify CH-40 --again --provider anthropic --yes');
  assert.deepEqual([f.startBodies, f.phases()], [[], []]);
});

test('#179: --yes continues an unfinished redo only with --again, where a re-review is offered without it', async (t) => {
  const f = await fixture(t);
  await judgeUnavailablePass(f);
  f.options.toolchain = async () => null;
  const redo = { selector: 'CH-40', yes: true, again: true };
  assert.equal(await runVerificationCommand(redo, f.options), EXIT.ok, f.shown.join('\n'));
  const { idempotencyKey } = await f.saved('start.json');
  assert.equal(f.startBodies.length, 1);
  // The pass can be re-reviewed, so it is a candidate here too: the redo is named, and nothing of it runs.
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.equal(
    f.shown.at(-1),
    'A new check of CH-40 that --again started has not finished. Nothing was started. To continue it, run ch verify CH-40 --again. To set it aside, run ch verify CH-40 in an interactive terminal, without --yes.'
  );
  // What else was typed stays on the way to replace it, never on the way to continue it.
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, providersNamed: ['openai'] }),
    EXIT.setup
  );
  assert.ok(
    f.shown
      .at(-1)!
      .endsWith(
        'run ch verify CH-40 --again. To set it aside, run ch verify CH-40 --provider openai in an interactive terminal, without --yes.'
      ),
    f.shown.at(-1)
  );
  // A person is asked, and told what it is.
  f.chooseReplies.push('cancel');
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.ok(f.shown.includes('It is a full new check that --again started; the check that passed stays as it is.'));
  assert.deepEqual([f.startBodies.length, f.phases(), (await savedChecks(f)).length], [1, [], 1]);
  assert.equal(await runVerificationCommand(redo, f.options), EXIT.ok, f.shown.join('\n'));
  assert.equal((await f.saved('start.json')).idempotencyKey, idempotencyKey);
  // Set aside by that person, it leaves the re-review it was in the way of.
  f.chooseReplies.push('aside', 'rereview');
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.equal(f.startBodies.length, 2);
  const start = await f.saved('start.json');
  assert.ok(start.rereviewCandidate && !('again' in start), JSON.stringify(start));
});

test('#179: --again reads the account’s attempts before a number or prefix names just one of them', async (t) => {
  const f = await fixture(t);
  const passed = completePass(f);
  // Indexed here: one attempt on CH-40. Another machine made a second.
  f.remote.push({ ...f.index, attemptId: fixtureId(13), verified: [passed] });
  const again = (selector: string) => runVerificationCommand({ selector, yes: true, again: true }, f.options);
  assert.equal(await again('CH-40'), EXIT.usage, f.shown.join('\n'));
  assert.equal(f.refreshes(), 1);
  assert.match(f.shown.at(-3)!, /^CH-40 names 2 of your attempts, and --again redoes one\. Nothing was started\./u);
  assert.deepEqual([f.startBodies, await savedChecks(f)], [[], []]);
  // None of them passed: the command without the option keeps what was typed.
  const none = await fixture(t);
  completePass(none, { status: 'failed' });
  none.entries.push({ ...none.index, attemptId: fixtureId(13) });
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true, again: true },
      { ...none.options, providersNamed: ['openai'] }
    ),
    EXIT.usage
  );
  assert.match(none.shown.at(-1)!, / so leave --again out: run ch verify CH-40 --provider openai --yes$/u);
  // A full attempt ID names one whatever else exists: nothing more is read.
  assert.equal(await again(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual([f.refreshes(), f.startBodies.length], [1, 1]);
});

test('#179: --again after a re-review that gave no verdict retries the review, as without it', async (t) => {
  const f = await fixture(t);
  const { prior } = await judgeUnavailablePass(f);
  f.index.verified = [
    prior,
    {
      ...prior,
      id: fixtureId(88),
      checkedAt: '2026-12-16T00:00:00.000Z',
      status: 'incomplete',
      cause: 'The back-translation returned no usable statement.',
      rereviewedFrom: prior.id,
      proofExecutions: [],
      checker: null,
    } as typeof prior,
  ];
  f.options.toolchain = async () => null;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, again: true }, f.options), EXIT.ok);
  const start = await f.saved('start.json');
  assert.equal(start.rereviewCandidate, prior.id, JSON.stringify(start));
  assert.ok(!('again' in start));
});

test('#179: --again never continues a saved retry that reuses an earlier approval', async (t) => {
  const f = await fixture(t);
  const passed = completePass(f);
  const again = (yes: boolean) => runVerificationCommand({ selector: 'CH-40', yes, again: true }, f.options);
  assert.equal(await again(true), EXIT.ok, f.shown.join('\n'));
  // As a retry saved here before another machine's check of the same result passed.
  const retry = f.state.lastDirectory;
  const { again: _again, ...start } = await f.saved('start.json');
  await fs.writeFile(path.join(retry, 'start.json'), JSON.stringify({ ...start, reuseCandidate: fixtureId(88) }));
  assert.equal(await again(true), EXIT.setup, f.shown.join('\n'));
  // The pass needs nothing, so no command continues the retry: only the way to set it aside is given.
  assert.equal(
    f.shown.at(-1),
    'A saved verification of CH-40 has not finished. Nothing was started. To set it aside and start a new check, run ch verify CH-40 --again in an interactive terminal, without --yes.'
  );
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.match(f.shown.at(-1)!, / To run a full new check anyway, run ch verify CH-40 --again$/u);
  assert.equal(f.startBodies.length, 1);
  assert.equal(await again(false), EXIT.ok, f.shown.join('\n'));
  await fs.access(path.join(retry, 'closed.json'));
  const fresh = await f.saved('start.json');
  assert.ok(fresh.again && !('reuseCandidate' in fresh), JSON.stringify(fresh));
  assert.deepEqual([f.startBodies.length, f.index.verified], [2, [passed]]);
});

test('#179: a redo that stops in its proof rounds is continued by the command on its card', async (t) => {
  const f = await fixture(t);
  completePass(f);
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true, again: true }, f.options),
    EXIT.ok,
    f.shown.join('\n')
  );
  const next = async (redo: boolean) => {
    const rows: unknown[] = [];
    const ui = { ...f.options.ui, card: async (card: { rows: readonly unknown[] }) => void rows.push(...card.rows) };
    const { code } = await reportSaved(
      {
        ui: ui as typeof f.options.ui,
        signal: t.signal,
        directory: f.state.lastDirectory,
        startedAt: fixtureTime,
        commandName: 'ch',
        attemptSelector: async () => 'CH-40',
        redo,
        context: f.context,
      },
      'Lean checking paused.'
    );
    assert.equal(code, EXIT.setup);
    return (rows.at(-1) as { label: string; value: string }).value;
  };
  // Without the option that command would only name the pass, and the paid work would wait unseen.
  assert.equal(await next(true), 'ch verify CH-40 --again');
  assert.equal(await next(false), 'ch verify CH-40');
});

test('#156: verify selects a renumbered target by its current number; a former one names the new number', async (t) => {
  const f = await fixture(t);
  // The setup check stops each run after selection, so nothing is spent.
  f.options.routes = [];
  Object.assign(f.index, {
    problem: { ...f.index.problem, target: 'CH-220193' },
    formerTargets: ['CH-40'],
    numberedAt: '2026-12-13T00:00:00.000Z',
  });
  assert.equal(await f.run('CH-220193', true), EXIT.setup, f.shown.join('\n'));
  assert.ok(!f.shown.includes('Nothing to verify'), f.shown.join('\n'));
  assert.ok(
    f.shown.some((line) => /^CH-220193 · A synthetic equality/.test(line)),
    f.shown.join('\n')
  );
  // The former number starts nothing; the last line names the number to use.
  f.shown.length = 0;
  assert.equal(await f.run('CH-40', true), EXIT.usage, f.shown.join('\n'));
  assert.equal(f.shown.at(-1), 'CH-40 is now CH-220193. Run ch verify CH-220193');
  // A bare number is a run number; when no public run has it, the participant's own attempt on CH-N is named.
  f.lease.targetMissing = true;
  f.shown.length = 0;
  assert.equal(await f.run('220193'), EXIT.usage);
  assert.deepEqual(f.shown.slice(-2), [
    'No public run 220193 was found.',
    'To verify your attempt on CH-220193, run ch verify CH-220193',
  ]);
  assert.equal(f.startBodies.length, 0);
  assert.equal(f.requests.length, 0);
});

test('HW-C2: verify <run> checks another participant’s public result from its public snapshot and gives the lease back', async (t) => {
  const f = await fixture(t, { foreign: true });
  // The cap question is declined: the check closes, and the result is released to other verifiers at once.
  assert.equal(await f.run('17'), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.lease.queries, ['?run=17']);
  assert.ok(f.shown.includes('Run 17 · CH-40 · solved by ada'), f.shown.join('\n'));
  assert.equal(f.startBodies.length, 1);
  const [start] = f.startBodies as { attemptId: string; resultRevisionId: string }[];
  assert.equal(start!.attemptId, f.index.attemptId);
  assert.equal(start!.resultRevisionId, fixtureId(5));
  assert.ok(!('reuseCandidate' in start!));
  // The informal proof comes from the result's public snapshot; the Lean workspace is private, not a results folder.
  const scope = await f.saved('scope.json');
  assert.deepEqual(
    scope.informalProof.files.map((file: { relativePath: string }) => file.relativePath),
    ['files/proof.md']
  );
  assert.equal(scope.leanPath, path.join(await fs.realpath(f.root), 'others', f.index.attemptId, 'lean'));
  await fs.access(path.join(f.resultsPath, 'lean')).then(
    () => assert.fail('The local results folder is not written.'),
    () => undefined
  );
  assert.ok(f.lease.heartbeats.every((id) => id === f.state.checkId));
  assert.deepEqual(f.lease.releases, [f.state.checkId]);
});

test('an own attempt with no results folder on this machine is checked from the published result as the owner’s own', async (t) => {
  const f = await fixture(t);
  // Made on another machine (or the folder is gone): the index names a folder that does not exist here.
  await fs.rm(f.resultsPath, { recursive: true, force: true });
  // The cap question is declined: the check closes having started as the owner's own.
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  const said = f.shown.join('\n');
  assert.ok(f.shown.includes('No results folder on this machine; checking from the published result.'), said);
  assert.doesNotMatch(said, /results folder is missing|sync first/);
  // The service is asked as for any own check: no public-result lookup, no lease, no "solved by" line.
  assert.deepEqual(f.lease.queries, []);
  assert.deepEqual(f.lease.heartbeats, []);
  assert.doesNotMatch(said, /solved by/);
  assert.equal(f.startBodies.length, 1);
  const [start] = f.startBodies as { attemptId: string; resultRevisionId: string }[];
  assert.equal(start!.attemptId, f.index.attemptId);
  // The Lean workspace is private to this account's verification state; no results folder is written or recorded.
  const scope = await f.saved('scope.json');
  assert.equal(scope.leanPath, path.join(await fs.realpath(f.root), 'own', f.index.attemptId, 'lean'));
  await assert.rejects(fs.stat(f.resultsPath), { code: 'ENOENT' });
  assert.ok(f.upserts.length && f.upserts.every((recorded) => recorded === null), JSON.stringify(f.upserts));
  // The next run finds the same private workspace again.
  f.shown.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.ok(f.shown.includes('No results folder on this machine; checking from the published result.'));
});

test('the private workspace: a saved check made there continues there; a relocated or bound folder is not bypassed', () => {
  const none = { savedHere: false, savedElsewhere: false, missing: false, relocated: false };
  assert.equal(ownWorkspaceRoute({ ...none, missing: true }), 'fresh');
  // `ch sync` brought the folder back after a check was saved in the private workspace: it continues there.
  assert.equal(ownWorkspaceRoute({ ...none, savedHere: true }), 'saved');
  assert.equal(ownWorkspaceRoute({ ...none, savedHere: true, missing: true }), 'saved');
  assert.equal(ownWorkspaceRoute(none), null);
  // #106: a folder relocated meanwhile is the attempt's; its own path stops and says so.
  assert.equal(ownWorkspaceRoute({ ...none, missing: true, relocated: true }), null);
  // A saved check bound to the missing folder is continued or set aside where it is, as before.
  assert.equal(ownWorkspaceRoute({ ...none, missing: true, savedElsewhere: true }), null);
});

test('go-v2.53: a new check says how long verification usually takes for its formalizer, before the cap question', async (t) => {
  const f = await fixture(t);
  const asked: unknown[] = [];
  f.options.stageEstimate = async (part, configuration) => {
    asked.push({ part, configuration });
    return 'This part takes on average 41 min, and on the slower end, 1 h 5 min.';
  };
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.equal(asked.length, 1);
  assert.equal((asked[0] as { part: string }).part, 'verify');
  assert.ok(
    f.shown.includes('Lean verification: This part takes on average 41 min, and on the slower end, 1 h 5 min.'),
    f.shown.join('\n')
  );
  // With nothing listed, nothing is said.
  f.shown.length = 0;
  f.options.stageEstimate = async () => null;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.ok(!f.shown.some((line) => line.startsWith('Lean verification: This part')));
});

test('an own attempt whose results folder exists is checked there, as before', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.ok(!f.shown.includes('No results folder on this machine; checking from the published result.'));
  const scope = await f.saved('scope.json');
  assert.equal(scope.leanPath, path.join(await fs.realpath(f.resultsPath), 'lean'));
  assert.ok(
    f.upserts.every((recorded) => recorded === f.resultsPath),
    JSON.stringify(f.upserts)
  );
});

test('HW-C2: a result ID finds the result too; refusals, a missing run and the solver’s own result', async (t) => {
  const f = await fixture(t, { foreign: true });
  f.lease.target = { ...f.lease.target, available: false, refusal: 'leased' };
  f.lease.target.lease = { holder: 'other', expiresAt: '2026-12-09T14:05:00.000Z' };
  assert.equal(await f.run(fixtureId(5)), EXIT.setup);
  assert.deepEqual(f.lease.queries, ['?result=' + fixtureId(5)]);
  assert.match(f.shown.at(-1)!, /^Run 17 \(CH-40\) is being verified by someone else until 14:05 UTC\./);
  f.lease.target = { ...f.lease.target, lease: null, refusal: 'lean_full' };
  assert.equal(await f.run('17'), EXIT.ok);
  assert.match(f.shown.at(-1)!, /already has a full Lean check on record/);
  f.lease.target.refusal = 'not_supported';
  assert.equal(await f.run('17'), EXIT.usage);
  assert.match(f.shown.at(-1)!, /has no candidate proof to verify/);
  f.lease.target.refusal = 'not_allowed';
  assert.equal(await f.run('17'), EXIT.setup);
  assert.match(f.shown.at(-1)!, /needs a signed-in account\. Run ch login$/);
  f.lease.targetMissing = true;
  assert.equal(await f.run('18'), EXIT.usage);
  assert.equal(f.shown.at(-1), 'No public run 18 was found.');
  // The reader's own result continues as their own verify: here it is not on this machine.
  f.lease.targetMissing = false;
  f.lease.target = { ...f.lease.target, own: true, available: true, refusal: null };
  assert.equal(await f.run('17'), EXIT.ok);
  assert.equal(f.shown.at(-1), 'Nothing to verify');
  assert.equal(f.startBodies.length, 0);
  assert.equal(f.requests.length, 0);
});

test('HW-C2: a Windows-backed journal root, a mismatched lookup and an over-large run number start nothing', async (t) => {
  const f = await fixture(t, { foreign: true });
  f.options.privatePathAllowed = async () => false;
  assert.equal(await f.run('17'), EXIT.setup);
  assert.deepEqual(f.lease.queries, []);
  await assert.rejects(fs.stat(f.root), { code: 'ENOENT' });
  delete f.options.privatePathAllowed;
  // A reply naming another run than the one asked for is refused before anything is read or started.
  await assert.rejects(f.run('18'), { code: 'INVALID_RESPONSE' });
  // Above the largest safe integer the selector is no run number (the contract's query refuses it).
  assert.equal(await f.run('9007199254740993'), EXIT.usage);
  assert.match(f.shown.at(-1)!, /This prefix matches none of your attempts, on this machine or on the service/);
  assert.deepEqual(f.lease.queries, ['?run=18']);
  assert.equal(f.startBodies.length, 0);
});

test('HW-C2: a saved run whose lease the service cannot confirm stops before more work and is kept', async (t) => {
  const f = await fixture(t, { foreign: true });
  f.options.toolchain = async () => null;
  // The first run stops at the toolchain question, saved, holding the result.
  assert.equal(await f.run('17', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.lease.releases, []);
  const before = f.requests.length;
  f.lease.offline = true;
  f.shown.length = 0;
  assert.equal(await f.run('17', true), EXIT.connectivity, f.shown.join('\n'));
  assert.match(
    f.shown.at(-1)!,
    /could not confirm this check’s hold on the result, so the check stopped\. The saved run is kept: run ch verify 17 to continue it\./
  );
  assert.equal(f.requests.length, before, 'no phase was dispatched before the lease was confirmed');
  await assert.rejects(f.saved('closed.json'), { code: 'ENOENT' });
  assert.equal(f.startBodies.length, 1);
});

test('HW-C2: a saved check whose draft expired, or a replayed start the service cannot confirm, spends nothing more', async (t) => {
  const f = await fixture(t, { foreign: true });
  f.options.toolchain = async () => null;
  assert.equal(await f.run('17', true), EXIT.ok, f.shown.join('\n'));
  const before = f.requests.length;
  // The saved draft expired idle: its first heartbeat finds nothing, so the run is closed before any more work.
  f.lease.missing = true;
  f.shown.length = 0;
  assert.equal(await f.run('17', true), EXIT.setup, f.shown.join('\n'));
  assert.match(
    f.shown.at(-1)!,
    /^The saved check of this result expired before it could continue, so its work was not recorded\. Run ch verify 17 to start a new check\.$/
  );
  assert.equal(f.requests.length, before);
  assert.deepEqual(await f.saved('closed.json'), { reason: 'the saved draft expired' });
  assert.deepEqual(f.lease.releases, []);
  // A start the service replays (its first reply was lost) retook no lease: it waits for a confirming heartbeat.
  f.lease.missing = false;
  f.lease.offline = true;
  f.lease.replay = true;
  f.shown.length = 0;
  assert.equal(await f.run('17', true), EXIT.connectivity, f.shown.join('\n'));
  assert.match(f.shown.at(-1)!, /could not confirm this check’s hold on the result/);
  assert.equal(f.requests.length, before, 'no phase was dispatched before the replayed start was confirmed');
});

test('HW-C2: a lease another verifier took stops the check and closes its saved run', async (t) => {
  const f = await fixture(t, { foreign: true });
  f.options.toolchain = async () => null;
  f.lease.lost = true;
  assert.equal(await f.run('17', true), EXIT.setup, f.shown.join('\n'));
  assert.match(
    f.shown.join('\n'),
    /Another verifier now holds this result, so this check stopped\. Its work was not recorded\. Run ch verify 17 later/
  );
  assert.deepEqual(f.lease.heartbeats.slice(0, 1), [f.state.checkId]);
  assert.deepEqual(f.lease.releases, []);
  assert.ok(await f.saved('closed.json'));
  // The next verify starts a new check rather than continuing the fenced draft.
  f.lease.lost = false;
  f.shown.length = 0;
  assert.equal(await f.run('17', true), EXIT.ok, f.shown.join('\n'));
  assert.equal(f.startBodies.length, 2);
  assert.ok(!f.prompts.some((prompt) => prompt.startsWith('Continue the saved verification of ')));
});

test('HW-C2: a delivered check of another participant’s result names the solver and credits the verifier', async (t) => {
  // A saved run of the result (as an older client wrote it) is found by the run number and continued.
  const f = await legacyFixture(t, { foreign: true });
  const executor = f.options.executor;
  const abort = new AbortController();
  f.options.executor = (...args) => {
    const original = executor(...args);
    return {
      ...original,
      async dispatchLaunch(...dispatch) {
        const outcome = await original.dispatchLaunch(...dispatch);
        abort.abort();
        return { ...outcome, state: 'interrupted', failure: 'cancelled', research: null };
      },
    };
  };
  await assert.rejects(runVerificationCommand({ selector: '17', yes: true }, { ...f.options, signal: abort.signal }), {
    name: 'AbortError',
  });
  // An interrupted check keeps its lease (it can continue); the next verify delivers it.
  assert.deepEqual(f.lease.releases, []);
  assert.equal(await f.run('17', true), EXIT.ok, f.shown.join('\n'));
  assert.ok(f.shown.includes('Solved by ada · Lean by you'), f.shown.join('\n'));
  assert.ok(!f.shown.some((line) => /run index/.test(line)));
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.equal(f.lease.releases.length, 1);
});

test('HW-C2 (hardening): a saved finish of a result that now refuses a new check can only be delivered', async (t) => {
  const f = await legacyFixture(t, { foreign: true, retryWindowMs: 400 });
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 40_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.finishOutages = Infinity;
  await assert.rejects(f.run('17', true), { code: 'STORAGE_UNAVAILABLE' });
  await f.saved('delivery.json');
  // Its finish is now recorded elsewhere or the result is fully checked: setting the saved run aside would lose it.
  f.lease.target = { ...f.lease.target, available: false, refusal: 'lean_full' };
  f.state.finishOutages = 0;
  const offered: string[][] = [];
  const choose = f.options.ui.choose;
  f.options.ui.choose = async (message, options, ...rest) => {
    if (message.startsWith('Continue the saved verification of '))
      offered.push(options.map(({ value }) => String(value)));
    return choose(message, options, ...rest);
  };
  assert.equal(await f.run('17'), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(offered, [['continue', 'cancel']]);
  assert.ok(await f.saved('published.json'));
  await assert.rejects(f.saved('closed.json'), { code: 'ENOENT' });
  assert.ok(!f.prompts.some((prompt) => prompt.startsWith('Set aside this saved run')));
});

test('verify resolves a short attempt ID against the full local index before eligibility', async (t) => {
  const f = await fixture(t);
  f.options.routes = [];
  const prefix = f.index.attemptId.slice(0, 8);
  assert.equal(await f.run(prefix, true), EXIT.setup);
  assert.ok(f.shown.includes(warning));
  f.shown.length = 0;
  f.entries.push({ ...f.index, attemptId: fixtureId(13), eligibleResultId: null });
  assert.equal(await f.run(prefix, true), EXIT.usage);
  assert.match(f.shown.join('\n'), /prefix matches more than one local attempt/);
  assert.equal(await f.run('abcdef01', true), EXIT.usage);
  assert.match(f.shown.join('\n'), /prefix matches none of your attempts/);
  assert.deepEqual(f.phases(), []);
  assert.equal(f.startBodies.length, 0);
});

test('explicit recheck can replace a pass with missing provenance, files or approval', async (t) => {
  for (const scenario of [
    'complete',
    'legacy',
    'missing',
    'missing-source',
    'missing-log',
    'changed-source',
    'missing-approval',
    'malformed-approval',
    'mismatched-approval',
  ] as const) {
    const legacy = scenario === 'legacy';
    const f = await fixture(t);
    const source = Buffer.from('-- checked source');
    const log = Buffer.from('checked');
    const artifact = (id: number, content: Buffer) => ({
      id: fixtureId(id),
      sha256: verificationSha256(content),
      byteLength: content.byteLength,
    });
    const bytes = Buffer.from(
      JSON.stringify({
        files: [
          { relativePath: 'Verification.lean', artifact: artifact(95, source) },
          { relativePath: 'evidence/build.log', artifact: artifact(96, log) },
          ...(!legacy ? [{ relativePath: 'evidence/provenance.json', artifact: artifact(98, log) }] : []),
        ],
      })
    );
    const manifest = { id: fixtureId(99), sha256: verificationSha256(bytes), byteLength: bytes.length };
    const statement = {
      declaration: 'fixture',
      relativePath: 'Verification.lean',
      elaboratedType: 'True',
      typeSha256: await verificationTypeDigest('True'),
      source: artifact(95, source),
      origin: { kind: 'written' as const },
    };
    const review = {
      executionId: fixtureId(93),
      route: verifyExecutionRoute(f.lanes.review),
      spendMicrousd: 1,
      verdict: 'matches' as const,
      typeSha256: statement.typeSha256,
      note: 'Matches the checked statement.',
      ...storedFidelity(),
    };
    const toolchain = {
      lean: 'v4.35.0',
      mathlib: verificationMathlibPin.revision,
      toolchainSha256: verificationSha256('toolchain'),
      manifestSha256: verificationSha256('manifest'),
    };
    const approval = verificationApproval.parse({
      frozen: {
        declaration: statement.declaration,
        relativePath: statement.relativePath,
        elaboratedType: statement.elaboratedType,
        typeSha256: statement.typeSha256,
        typeRepresentationSha256: verificationSha256('representation'),
      },
      statement,
      statementExecution: null,
      estimate: {
        executionId: fixtureId(92),
        route: verifyExecutionRoute(f.lanes.estimate),
        spendMicrousd: 1,
        output: {
          kind: 'verify_estimate',
          minutes: { low: 1, high: 2 },
          spendMicrousd: { low: 1, high: 2 },
          blockers: [],
        },
      },
      capMicrousd: 50_000_000,
      toolchain,
      sources: [{ relativePath: statement.relativePath, sha256: statement.source.sha256 }],
      review: scenario === 'mismatched-approval' ? { ...review, executionId: fixtureId(94) } : review,
      sameProvider: false,
    });
    const check = {
      id: fixtureId(97),
      status: 'passed',
      resultRevisionId: f.index.eligibleResultId,
      manifest,
      statement,
      review,
      checker: null,
      formalizer: { provider: 'anthropic', modelId: 'older-route', mode: 'subscription', effort: 'high' },
      toolchain,
      proofExecutions: [],
      leanPath: path.join(f.resultsPath, 'lean'),
    } as unknown as NonNullable<NoveltyIndexEntry['verified']>[number];
    f.index.verified = [check];
    const getContent = f.options.service.getContent.bind(f.options.service);
    f.options.service.getContent = async (query, receipt, signal) =>
      query.params.artifactId === manifest.id ? bytes : getContent(query, receipt, signal);
    const evidence = path.join(f.resultsPath, 'lean', 'evidence', check.id, 'evidence');
    await fs.mkdir(evidence, { recursive: true, mode: 0o700 });
    const marker = path.join(evidence, 'verification.json');
    await fs.writeFile(marker, bytes, { mode: 0o600 });
    if (scenario !== 'missing-source')
      await fs.writeFile(
        path.join(evidence, '..', 'Verification.lean'),
        scenario === 'changed-source' ? Buffer.alloc(source.length, 32) : source,
        { mode: 0o600 }
      );
    if (scenario !== 'missing-log') await fs.writeFile(path.join(evidence, 'build.log'), log, { mode: 0o600 });
    if (scenario === 'missing') await fs.rm(marker);
    if (scenario !== 'missing-approval') {
      const retained = path.join(f.root, 'verify-passed');
      await fs.mkdir(retained, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(retained, 'published.json'), JSON.stringify({ id: check.id }), { mode: 0o600 });
      await fs.writeFile(
        path.join(retained, 'approval.json'),
        scenario === 'malformed-approval' ? '{}' : JSON.stringify(approval),
        { mode: 0o600 }
      );
    }
    assert.equal(await f.run(), EXIT.ok);
    assert.equal(f.startBodies.length, 0);
    const canRecheck = scenario !== 'complete';
    assert.equal(await f.run(f.index.attemptId), EXIT.ok);
    assert.equal(f.startBodies.length, canRecheck ? 1 : 0);
    // CH-55532: a complete pass with its publication evidence is named as checked, and nothing is started.
    if (!canRecheck) assert.match(f.shown.at(-1)!, /^CH-40 is already Lean-checked \(passed/u);
    assert.deepEqual(f.phases(), []);
  }
});

/** go-v2.42 (VF): a pass approved before the fidelity review, with its manifest and phase files on the service. */
type FixtureArtifact = { id: string; sha256: string; byteLength: number };

async function passBeforeFidelity(
  f: Awaited<ReturnType<typeof fixture>>,
  typeRepresentation = '{"format":"expr-table-v1","theorem":[[],0],"definitions":[],"nodes":[["sort","0"]]}',
  /** Further published files, such as a judge's phase file. */
  extraFiles: (
    artifact: (id: number, content: Buffer) => FixtureArtifact
  ) => { relativePath: string; artifact: FixtureArtifact }[] = () => [],
  /** What the review was told, as its published phase file says it. */
  reviewSystem?: string
) {
  const artifacts = new Map<string, Buffer>();
  const artifact = (id: number, content: Buffer) => {
    artifacts.set(fixtureId(id), content);
    return { id: fixtureId(id), sha256: verificationSha256(content), byteLength: content.byteLength };
  };
  const source = Buffer.from('theorem fixture : True := by\n  sorry\n');
  const typeSha256 = await verificationTypeDigest('True');
  const statement = {
    declaration: 'fixture',
    relativePath: 'Verification.lean',
    elaboratedType: 'True',
    typeSha256,
    source: artifact(70, source),
    origin: { kind: 'written' as const },
  };
  const formalizer = verifyExecutionRoute(f.lanes.proof);
  const receipt = (id: number, route = formalizer) => ({
    executionId: fixtureId(id),
    route,
    elapsedMs: 5,
    spendMicrousd: 7,
  });
  const statementExecution = receipt(71);
  const proofExecution = receipt(72);
  const review = {
    ...receipt(73, verifyExecutionRoute(f.lanes.review)),
    typeSha256,
    verdict: 'matches' as const,
    note: 'Matches the claim.',
  };
  const estimate = receipt(74, verifyExecutionRoute(f.lanes.estimate));
  const reviewInput = {
    phase: 'review',
    context: f.context,
    statement,
    typeRepresentation,
    typeRepresentationFormat: 'expr-table-v1',
  };
  const phase = (receipt: { executionId: string }, input: object) =>
    Buffer.from(
      JSON.stringify({
        executionId: receipt.executionId,
        user: 'Current date: 2026-12-01\n\nTask input (JSON):\n' + JSON.stringify(input),
      })
    );
  const log = Buffer.from('build ok\n');
  const files = [
    { relativePath: 'Verification.lean', artifact: statement.source },
    { relativePath: 'lean-toolchain', artifact: artifact(75, Buffer.from('leanprover/lean4:v4.35.0\n')) },
    { relativePath: 'evidence/build.log', artifact: artifact(76, log) },
    { relativePath: 'evidence/kernel-check.log', artifact: artifact(84, Buffer.from('replay ok\n')) },
    { relativePath: 'evidence/provenance.json', artifact: artifact(77, Buffer.from('{"old":true}\n')) },
    {
      relativePath: 'evidence/phase-' + statementExecution.executionId + '.json',
      artifact: artifact(78, phase(statementExecution, { phase: 'statement', context: f.context })),
    },
    {
      relativePath: 'evidence/phase-' + proofExecution.executionId + '.json',
      artifact: artifact(79, phase(proofExecution, { phase: 'proof', context: f.context })),
    },
    {
      relativePath: 'evidence/phase-' + review.executionId + '.json',
      artifact: artifact(
        80,
        reviewSystem === undefined
          ? phase(review, reviewInput)
          : Buffer.from(
              JSON.stringify({
                ...JSON.parse(phase(review, reviewInput).toString('utf8')),
                format: 'coldharvest-verification-phase-v1',
                phase: 'review',
                system: reviewSystem,
              })
            )
      ),
    },
    {
      relativePath: 'evidence/phase-' + estimate.executionId + '.json',
      artifact: artifact(81, phase(estimate, { phase: 'estimate', context: f.context })),
    },
    ...extraFiles(artifact),
  ];
  const manifest = artifact(82, Buffer.from(JSON.stringify({ files })));
  const checker = {
    sourceAudit: 'clean' as const,
    nonvacuity: 'unconditional' as const,
    warnings: 0,
    build: { args: ['lake', 'build'], exitCode: 0, outcome: 'exited' as const, log: files[2]!.artifact },
    kernelReplay: { args: ['lean4checker'], exitCode: 0, outcome: 'exited' as const, log: files[3]!.artifact },
    mainTypeSha256: typeSha256,
    declarations: [
      { role: 'main' as const, declaration: 'fixture', typeSha256, axioms: [] },
      { role: 'restatement' as const, declaration: 'restated', typeSha256, axioms: [] },
    ],
    unproven: [],
    usesNativeDecide: false,
    nativeDecideAxioms: [],
  };
  const prior = {
    id: fixtureId(83),
    checkedAt: '2026-12-01T00:00:00.000Z',
    status: 'passed' as const,
    cause: null,
    resultRevisionId: f.index.eligibleResultId,
    attemptId: f.index.attemptId,
    manifest,
    estimate: { ...estimate, output: null },
    statement,
    statementExecution,
    review,
    proofExecutions: [proofExecution],
    checker,
    formalizer,
    toolchain: {
      lean: 'v4.35.0',
      mathlib: verificationMathlibPin.revision,
      toolchainSha256: verificationSha256('toolchain'),
      manifestSha256: verificationSha256('manifest'),
    },
    capMicrousd: 50_000_000,
    spendMicrousd: 28,
    elapsedMs: 20,
    leanPath: path.join(f.resultsPath, 'lean'),
  } as unknown as NonNullable<NoveltyIndexEntry['verified']>[number];
  f.index.verified = [prior];
  // VF2: only a published pass is re-reviewed (a re-reviewed check has no local approval to publish from).
  f.index.published = [
    {
      repo: 'https://github.com/example/fixture-lean',
      createdAt: '2026-12-02T00:00:00Z',
      commit: 'a'.repeat(40),
      visibilityAtCreation: 'private',
      githubRepositoryId: 1,
      verifyCheckId: prior.id,
      noveltyCheckId: fixtureId(85),
      email: null,
      provider: 'anthropic',
      model: 'fixture',
      spendUsd: null,
    },
  ];
  const getContent = f.options.service.getContent.bind(f.options.service);
  f.options.service.getContent = async (query, receipt, signal) =>
    artifacts.get(query.params.artifactId) ?? getContent(query, receipt, signal);
  return { prior, files, source, log };
}

test('VF: a pass approved before the fidelity review is re-reviewed and keeps its proof when approved', async (t) => {
  for (const approved of [true, false]) {
    const f = await fixture(t, approved ? {} : { fidelity: fidelity('different') });
    const { prior, files } = await passBeforeFidelity(f);
    f.budgetReplies.push('');
    assert.equal(await f.run(f.index.attemptId), approved ? EXIT.ok : EXIT.setup, f.shown.join('\n'));
    // Only the review runs, then (when it approves) the blind back-translation and its judge: no estimate, no re-draft
    // and no proof.
    assert.deepEqual(
      f.phases(),
      approved ? ['verify_review', 'verify_backtranslate', 'verify_backjudge'] : ['verify_review'],
      f.shown.join('\n')
    );
    const user = JSON.parse(f.requests[0]!.user.split('\n').at(-1)!);
    assert.equal(user.rereviewedFrom, prior.id);
    assert.equal(
      user.typeRepresentation,
      '{"format":"expr-table-v1","theorem":[[],0],"definitions":[],"nodes":[["sort","0"]]}'
    );
    assert.equal(user.typeRepresentationFormat, 'expr-table-v1');
    // The participant is offered the re-review first (the fixture takes the preselected choice).
    assert.ok(f.picks.some((choices) => choices[0]?.value === 'rereview' && choices[1]?.value === 'fresh'));
    assert.equal(f.state.finishBodies.length, 1);
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.equal(finish.rereviewedFrom, prior.id);
    assert.equal(finish.estimate, null);
    assert.deepEqual(finish.statementExecution, prior.statementExecution);
    assert.equal(finish.statement.source.sha256, prior.statement!.source.sha256);
    assert.notEqual(finish.statement.source.id, prior.statement!.source.id);
    assert.equal(finish.review.targetVerdict, approved ? 'faithful' : 'different');
    // go-v2.52: the reviewer's null catalog-claim assessment is left out of the stored review.
    assert.equal('catalogClaim' in finish.review, false);
    assert.equal(finish.spendMicrousd, 0);
    const manifest = JSON.parse(
      await fs.readFile(path.join(f.state.lastDirectory, 'manifest-' + f.state.checkId + '.json'), 'utf8')
    );
    const paths = manifest.files.map(({ relativePath }: { relativePath: string }) => relativePath).sort();
    const reviewPhase = 'evidence/phase-' + finish.review.executionId + '.json';
    if (approved) {
      assert.equal(finish.status, 'passed');
      assert.equal(finish.inheritedProof, true);
      assert.deepEqual(finish.proofExecutions, prior.proofExecutions);
      assert.deepEqual(finish.formalizer, prior.formalizer);
      assert.deepEqual(finish.toolchain, prior.toolchain);
      // The checker is carried; only its logs are uploaded again, as the same bytes.
      const unlogged = (checker: typeof finish.checker) => ({
        ...checker,
        build: { ...checker.build, log: null },
        kernelReplay: { ...checker.kernelReplay, log: null },
      });
      assert.deepEqual(unlogged(finish.checker), unlogged(prior.checker));
      assert.notEqual(finish.checker.build.log.id, prior.checker!.build!.log.id);
      assert.equal(finish.checker.build.log.sha256, prior.checker!.build!.log.sha256);
      // Every carried file is the same bytes; the earlier estimate's and review's phase files are not carried.
      const carried = files.filter(
        ({ relativePath }) =>
          relativePath !== 'evidence/provenance.json' &&
          relativePath !== 'evidence/phase-' + prior.review!.executionId + '.json' &&
          relativePath !== 'evidence/phase-' + prior.estimate!.executionId + '.json'
      );
      for (const file of carried)
        assert.equal(
          manifest.files.find(({ relativePath }: { relativePath: string }) => relativePath === file.relativePath)
            ?.artifact.sha256,
          file.artifact.sha256,
          file.relativePath
        );
      assert.deepEqual(
        paths.filter(
          (item: string) =>
            !item.startsWith('evidence/phase-') ||
            item === reviewPhase ||
            carried.some(({ relativePath }) => relativePath === item)
        ),
        [...carried.map(({ relativePath }) => relativePath), 'evidence/provenance.json', reviewPhase].sort()
      );
      assert.equal(f.state.checkpointBodies.length, 1);
      const checkpoint = JSON.parse(f.state.checkpointBodies[0]!);
      assert.equal(checkpoint.rereviewedFrom, prior.id);
      assert.equal(checkpoint.estimate, null);
      // VF2: the back-translation is recorded in the checkpoint and the finish, its receipts billed with the review.
      assert.deepEqual(checkpoint.backTranslation, finish.backTranslation);
      assert.equal(finish.backTranslation.typeSha256, prior.statement!.typeSha256);
      assert.equal(finish.backTranslation.translation.statement, 'Synthetic back-translation of the Lean type.');
      assert.equal(finish.backTranslation.judge.verdict, 'faithful');
      // The translator is blind: its input is the type and the definitions it uses, and nothing names the problem.
      const translator = f.requests.find(({ task }) => task.launch.outputRole === 'verify_backtranslate')!;
      const blind = JSON.parse(translator.user.split('\n').at(-1)!);
      assert.deepEqual(Object.keys(blind).sort(), ['definitions', 'elaboratedType', 'phase', 'typeSha256']);
      assert.equal(blind.elaboratedType, prior.statement!.elaboratedType);
      assert.ok(!translator.system.includes(f.context.attempt.problem.title));
      assert.ok(!translator.user.includes(f.context.attempt.problem.title));
      const judge = f.requests.find(({ task }) => task.launch.outputRole === 'verify_backjudge')!;
      const judged = JSON.parse(judge.user.split('\n').at(-1)!);
      assert.equal(judged.translation, 'Synthetic back-translation of the Lean type.');
      assert.deepEqual(judged.context, f.context, 'the judge is shown the catalog problem');
      for (const phase of [translator, judge])
        assert.ok(paths.includes('evidence/phase-' + phase.executionId + '.json'), 'its phase file is uploaded');
      assert.ok(f.shown.some((line) => line.includes('Its proof stands unchanged.')));
    } else {
      assert.equal(finish.status, 'failed');
      assert.equal(finish.inheritedProof, undefined);
      assert.deepEqual(finish.proofExecutions, []);
      assert.equal(finish.checker, null);
      assert.equal(f.state.checkpointBodies.length, 0);
      assert.deepEqual(
        paths,
        [
          'Verification.lean',
          'evidence/phase-' + prior.statementExecution!.executionId + '.json',
          'evidence/provenance.json',
          reviewPhase,
        ].sort()
      );
      assert.ok(f.shown.some((line) => line.startsWith('Against the catalog problem: different')));
    }
  }
});

test('VF: a re-review with a checklist issue does not approve, and says which item', async (t) => {
  const f = await fixture(t, { fidelity: fidelity('faithful', 'The catalog bound is strict.') });
  await passBeforeFidelity(f);
  // A failed check ends as any failed verification does.
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review']);
  assert.ok(f.shown.includes('Bounds and constants: The catalog bound is strict.'), f.shown.join('\n'));
  const finish = JSON.parse(f.state.finishBodies[0]!);
  // The cause names the catalog comparison and the checklist item, not the claim, which the reviewer matched.
  assert.equal(finish.status, 'failed');
  assert.match(
    finish.cause,
    /found the Lean statement faithful against the catalog problem, with issues in bounds and constants/
  );
  assert.equal(f.state.checkpointBodies.length, 0);
});

test('go-v2.52: a re-review that finds the type stronger passes only when the answer to the catalog problem follows', async (t) => {
  for (const follows of [true, false]) {
    const catalogClaim = {
      follows,
      note: follows ? 'The first conjunct is the catalog problem’s claim.' : 'The claim is not among its conjuncts.',
    };
    const f = await fixture(t, { fidelity: { ...fidelity('stronger'), catalogClaim } });
    await passBeforeFidelity(f);
    f.budgetReplies.push('');
    assert.equal(await f.run(f.index.attemptId), follows ? EXIT.ok : EXIT.setup, f.shown.join('\n'));
    // The blind back-translation and its judge (who agrees: stronger) run only for a review that approves.
    assert.deepEqual(
      f.phases(),
      follows ? ['verify_review', 'verify_backtranslate', 'verify_backjudge'] : ['verify_review'],
      f.shown.join('\n')
    );
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.equal(finish.review.targetVerdict, 'stronger');
    assert.deepEqual(finish.review.catalogClaim, catalogClaim);
    if (follows) {
      assert.equal(finish.status, 'passed');
      assert.equal(finish.backTranslation.judge.verdict, 'stronger');
      // Without its back-translation the contract refuses such a review; an interrupted publication of its statement is
      // still settled on resume, by the review's own rule.
      assert.equal(verificationCheckApproves(finish.statement, finish.review), false);
      assert.equal(savedReviewApproves(finish.statement, finish.review), true);
      // go-v2.57: any completed review published its source (a scoped match labelled weaker among them); only an
      // unusable review did not.
      const scoped = { ...finish.review, verdict: 'matches_scoped' };
      assert.equal(savedReviewApproves(finish.statement, scoped), true);
      assert.equal(savedReviewApproves(finish.statement, { ...finish.review, verdict: null }), false);
      assert.match(f.shown.join('\n'), /proves more than asked/i);
    } else {
      assert.equal(finish.status, 'failed');
      assert.match(
        finish.cause,
        /found the Lean statement stronger against the catalog problem, and did not confirm that the full answer to the problem follows from it/
      );
      assert.ok(
        f.shown.includes(
          'The review did not confirm that the full answer to the catalog problem follows from it · The claim is not among its conjuncts.'
        ),
        f.shown.join('\n')
      );
    }
  }
});

test('VF2: a re-review that stopped without a verdict leaves the pass available for another re-review', async (t) => {
  const f = await fixture(t);
  const { prior } = await passBeforeFidelity(f);
  f.index.verified = [
    prior,
    {
      ...prior,
      id: fixtureId(86),
      checkedAt: '2026-12-03T00:00:00.000Z',
      status: 'incomplete',
      cause: 'The back-translation returned no usable statement.',
      rereviewedFrom: prior.id,
      proofExecutions: [],
      checker: null,
    } as typeof prior,
  ];
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.equal(JSON.parse(f.state.finishBodies[0]!).rereviewedFrom, prior.id);
});

test('VF2: a saved check whose scope predates the catalog target is closed before further paid work', async (t) => {
  const f = apiKeyReview(await fixture(t, { noTarget: true }));
  // The first run saves the scope and pauses below the first reserve; the resumed one finds no target and closes.
  f.budgetReplies.push('0.10');
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), []);
  assert.ok(f.shown.some((line) => line.startsWith('This saved check was started before statements were compared')));
  assert.equal((await f.saved('closed.json')).reason, 'scope without the catalog target');
  assert.equal(f.state.finishBodies.length, 0);
});

test('VF2: a statement whose definitions cannot all be back-translated is not re-reviewed, and no review is paid', async (t) => {
  const f = await fixture(t);
  // The compiler lists a project definition the carried sources do not define.
  await passBeforeFidelity(
    f,
    JSON.stringify({
      format: 'expr-table-v1',
      theorem: [[], 0],
      definitions: [['`Missing.bound', [], 0, null]],
      nodes: [['sort', '0']],
    })
  );
  await f.run(f.index.attemptId);
  assert.ok(
    f.shown.some((line) => /cannot all be sent to a blind back-translation, so it cannot be re-reviewed/.test(line))
  );
  assert.ok(!f.phases().includes('verify_review'));
  assert.equal((await f.saved('rereview.json')).use, false);
});

test('VF2: a delivery staged before back-translation that the service cannot checkpoint is closed, its files kept', async (t) => {
  const f = await fixture(t);
  await passBeforeFidelity(f);
  f.budgetReplies.push('');
  // The re-review is staged, then its delivery stops at an outage before the checkpoint is accepted.
  f.state.checkpointRefusal = 'STORAGE_UNAVAILABLE';
  await f.run(f.index.attemptId).catch(() => undefined);
  assert.equal(f.state.finishBodies.length, 0);
  // As if staged by a client before go-v2.43: no back-translation; the service refuses a new checkpoint without one.
  const staged = await f.saved('delivery.json');
  delete staged.backTranslation;
  delete staged.fidelity;
  await fs.rm(path.join(f.state.lastDirectory, 'delivery.json'));
  await fs.writeFile(path.join(f.state.lastDirectory, 'delivery.json'), JSON.stringify(staged), { mode: 0o600 });
  // That client stopped before its upload, so no manifest was kept.
  for (const name of await fs.readdir(f.state.lastDirectory))
    if (name.startsWith('manifest-')) await fs.rm(path.join(f.state.lastDirectory, name));
  f.state.checkpointRefusal = 'CONTENT_CONFLICT';
  f.shown.length = 0;
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
  assert.ok(
    f.shown.some((line) => line.startsWith('This saved result was approved before statements were back-translated'))
  );
  assert.equal((await f.saved('closed.json')).reason, 'approved before back-translation');
  assert.equal(f.state.finishBodies.length, 0);
  await f.saved('delivery.json');
});

test('VF2 (hardening): the back-translation and its judge get the review’s single retry after a measured failure', async (t) => {
  for (const problem of ['rate_limited', 'repeated_transport', 'refusal'] as const) {
    for (const phase of ['backtranslate', 'backjudge'] as const) {
      const f = await fixture(t);
      f.state.reviewSpend = 100;
      const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-'));
      const create = f.options.executor;
      let calls = 0;
      const executor: Options['executor'] = (...args) => {
        const native = create(...args);
        return {
          ...native,
          async dispatchLaunch(...args) {
            const result = await native.dispatchLaunch(...args);
            calls++;
            if (problem === 'repeated_transport') return { ...result, failure: 'transport', research: null };
            return calls === 1 ? { ...result, failure: problem, research: null } : result;
          },
        };
      };
      const typeSha256 = await verificationTypeDigest('True');
      const statement = {
        declaration: 'main',
        relativePath: 'Main.lean',
        elaboratedType: 'True',
        typeSha256,
        source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
        origin: { kind: 'written' as const },
      };
      const lanes = backTranslationLanes(f.lanes.review as never);
      const result = await runVerificationPhase(
        phase === 'backtranslate'
          ? { phase, elaboratedType: 'True', typeSha256, definitions: [] }
          : { phase, context: f.context, statement, translation: 'Synthetic back-translation of the Lean type.' },
        phase === 'backtranslate' ? lanes.translate : lanes.judge,
        {},
        {
          directory,
          executor,
          checkId: fixtureId(9),
          contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
          targetVersionId: f.context.attempt.problem.targetVersionId,
          remainingMicrousd: 10_000_000,
          signal: t.signal,
        }
      );
      assert.equal(calls, problem === 'refusal' ? 1 : 2, `${problem} ${phase}`);
      assert.equal(
        result.failure,
        problem === 'repeated_transport' ? 'transport' : problem === 'refusal' ? 'refusal' : null
      );
      if (problem === 'rate_limited') {
        assert.deepEqual([result.earlier?.phase, result.earlier?.failure], [phase, 'rate_limited']);
        assert.equal(result.earlier?.receipt.spendMicrousd, 100);
        assert.notEqual(result.earlier?.receipt.executionId, result.receipt.executionId);
      } else if (problem === 'refusal') assert.equal(result.earlier, null);
    }
  }
});

/**
 * #179 (CH-5741): the provider's stop of the judge: `before` its submission, `after` the submission tool accepted one, or
 * `completed` (after it too, on a turn that had completed, as the adapter once reported it).
 */
type JudgeStop = 'before' | 'after' | 'completed';
function refusedJudge(result: Awaited<ReturnType<ReturnType<Options['executor']>['dispatchLaunch']>>, stop: JudgeStop) {
  const refusals = [{ category: 'flagged', explanation: 'The provider flagged the prompt.', continued: false }];
  if (stop === 'before')
    return { ...result, failure: 'refusal', research: null, launch: { refusals } } as never as typeof result;
  // Its submission was accepted: that is the research it carries. Codex 0.179.0 then ended the turn's last request with a
  // flagged-prompt error and a failed turn, which names no refusal and no terminal status (shape only).
  const completed = stop === 'completed';
  const stopped = {
    ...result,
    state: 'unknown',
    failure: completed ? 'transport' : 'refusal',
    profile: {
      termination: null,
      control: {
        clientExecutionId: result.identity.executionId,
        terminal: {
          harness: 'codex',
          status: completed ? 'completed' : 'failed',
          providerRequestId: result.identity.requestId,
          providerSessionId: result.identity.sessionId,
        },
      },
    },
    launch: {
      submitted: true,
      submissions: { calls: 1, accepted: 1, rejected: 0 },
      terminalStatus: completed ? 'completed' : null,
      ...(completed && { refusals }),
    },
  } as never as typeof result;
  assert.equal(completedSubmission(stopped as never), completed);
  return stopped;
}

test('#179 (CH-5741): a verdict the judge submitted stands when its provider then stops it; a stop before one gives none; a negative verdict is one', async (t) => {
  for (const problem of ['after', 'completed', 'before', 'negative verdict'] as const) {
    const f = await fixture(t, { judgeVerdict: 'different' });
    const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-'));
    const create = f.options.executor;
    const executor: Options['executor'] = (...args) => {
      const native = create(...args);
      return {
        ...native,
        async dispatchLaunch(...args) {
          const result = await native.dispatchLaunch(...args);
          return problem === 'negative verdict' ? result : refusedJudge(result, problem);
        },
      };
    };
    const typeSha256 = await verificationTypeDigest('True');
    const statement = {
      declaration: 'main',
      relativePath: 'Main.lean',
      elaboratedType: 'True',
      typeSha256,
      source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
      origin: { kind: 'written' as const },
    };
    const translation = 'Synthetic back-translation of the Lean type.';
    const judged = await runVerificationPhase(
      { phase: 'backjudge', context: f.context, statement, translation },
      backTranslationLanes(f.lanes.review as never).judge,
      {},
      {
        directory,
        executor,
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
        targetVersionId: f.context.attempt.problem.targetVersionId,
        remainingMicrousd: 10_000_000,
        signal: t.signal,
      }
    );
    const receipt = { ...judged.receipt, executionId: fixtureId(95) };
    const record = backTranslationRecord(
      typeSha256,
      { receipt, output: { kind: 'verify_backtranslate', statement: translation } },
      judged
    );
    const review = {
      ...receipt,
      executionId: fixtureId(96),
      typeSha256,
      verdict: 'matches' as const,
      note: 'Matches the claim.',
      ...storedFidelity('faithful'),
    };
    const label = verificationFidelityLabel(statement as never, review as never, record, []);
    const saved = await fs.readFile(path.join(directory, 'backjudge-receipt.json'), 'utf8');
    if (problem !== 'before') {
      assert.equal(judged.failure, null, problem);
      assert.equal(parsedJudgement(judged.output)?.verdict, 'different', problem);
      assert.equal(record.judge?.verdict, 'different', problem);
      assert.equal(record.judge?.stopped, undefined, problem);
      // The provider's stop after the answer is kept beside the private receipt only.
      assert.equal(saved.includes('stoppedAfterAnswer'), problem !== 'negative verdict', problem);
      // A contrary verdict: the label is disputed, and the line names the judge's finding (see the fidelity tests).
      assert.equal(label, 'disputed');
      continue;
    }
    // The stop is the phase's failure.
    assert.ok(!saved.includes('stoppedAfterAnswer'));
    assert.equal(judged.failure, 'refusal', problem);
    assert.equal(judged.output, null, problem);
    assert.deepEqual([record.judge?.verdict, record.judge?.reason], [null, null], problem);
    assert.equal(label, 'disputed');
  }
});

/** #179 (CH-5741, run 73): a labelled pass whose review approved it and whose judge gave no verdict. */
async function judgeUnavailablePass(f: Awaited<ReturnType<typeof fixture>>) {
  const passed = await passBeforeFidelity(f);
  const route = passed.prior.review!.route;
  const blind = (id: number) => ({ executionId: fixtureId(id), route, elapsedMs: 5, spendMicrousd: 3 });
  const prior = {
    ...passed.prior,
    review: { ...passed.prior.review!, ...storedFidelity('faithful') },
    backTranslation: {
      typeSha256: passed.prior.statement!.typeSha256,
      translation: { ...blind(86), statement: 'Synthetic back-translation of the Lean type.' },
      judge: { ...blind(87), verdict: null, reason: null },
    },
    fidelity: { label: 'disputed', unread: [], redraft: null },
  } as unknown as typeof passed.prior;
  f.index.verified = [prior];
  // Published, as `passBeforeFidelity` leaves it: a re-reviewed check has no local approval to publish from.
  return { ...passed, prior };
}

test('#179: a pass never published is offered its re-review only where a person is asked, who is told what publishing then needs', async (t) => {
  // Kourovka 16.21: the review approved it, and the provider stopped the session after the judge's accepted verdict, which
  // ch 0.1.27 dropped, so the record holds none. The other judge disagreed before it was told the claim's direction.
  const passes = {
    unavailable: async (f: Awaited<ReturnType<typeof fixture>>) => {
      const { prior } = await judgeUnavailablePass(f);
      const { translation, judge } = prior.backTranslation!;
      const stopped = {
        ...prior,
        backTranslation: { ...prior.backTranslation!, translation, judge: { ...judge!, stopped: 'provider_refusal' } },
      } as typeof prior;
      f.index.verified = [stopped];
      return stopped;
    },
    direction: async (f: Awaited<ReturnType<typeof fixture>>) =>
      (await judgeDisputedPass(f, 'Never published.\n' + judgeInstructionBeforeDirection)).prior,
  };
  for (const [dispute, pass] of Object.entries(passes)) {
    const f = await fixture(t);
    const prior = await pass(f);
    f.index.published = [];
    // Under --yes nobody is asked: it starts nothing.
    assert.equal(await f.run(null, true), EXIT.ok, f.shown.join('\n'));
    assert.deepEqual([f.startBodies, f.phases()], [[], []], dispute);
    const asked: string[] = [];
    const choose = f.options.ui.choose;
    f.options.ui.choose = async (message, ...rest) => {
      asked.push(message);
      return choose(message, ...rest);
    };
    f.budgetReplies.push('');
    assert.equal(await f.run(), EXIT.ok, f.shown.join('\n'));
    assert.match(
      (f.picks[0]![0] as { hint?: string }).hint ?? '',
      dispute === 'unavailable'
        ? / · Judge unavailable: re-review offered$/u
        : / · Judged without the claim’s direction: re-review offered$/u
    );
    assert.ok(
      asked.some((message) =>
        /Review the same statement afresh\? This pass was never published, and publishing needs a full check first after a re-review\.$/u.test(
          message
        )
      ),
      asked.join('\n')
    );
    assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge'], dispute);
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.deepEqual([finish.status, finish.rereviewedFrom, finish.inheritedProof], ['passed', prior.id, true]);
    assert.deepEqual(finish.proofExecutions, prior.proofExecutions);
    assert.deepEqual([finish.review.targetVerdict, finish.backTranslation.judge.verdict], ['faithful', 'faithful']);
  }
});

test('#179: with no terminal to ask in, a pass never published is offered no re-review, nor sent to --yes for one', async (t) => {
  const f = await fixture(t);
  await judgeUnavailablePass(f);
  f.index.published = [];
  f.options.ui.interactive = () => false;
  f.options.ui.choose = async () => null;
  assert.equal(await f.run(), EXIT.ok, f.shown.join('\n'));
  assert.ok(!f.shown.some((line) => /re-review offered|--yes/u.test(line)), f.shown.join('\n'));
  assert.deepEqual([f.startBodies, f.phases()], [[], []]);
});

test('#179: a re-review of a pass never published that gave no verdict is taken up again, also under --yes', async (t) => {
  const f = await fixture(t);
  const { prior } = await judgeUnavailablePass(f);
  f.index.published = [];
  f.index.verified = [
    prior,
    {
      ...prior,
      id: fixtureId(89),
      checkedAt: '2026-12-03T00:00:00.000Z',
      status: 'incomplete',
      cause: 'The back-translation returned no usable statement.',
      rereviewedFrom: prior.id,
      proofExecutions: [],
      checker: null,
    } as typeof prior,
  ];
  // Never a full new check in its place: the person agreed to the re-review when it started.
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.equal(JSON.parse(f.state.finishBodies[0]!).rereviewedFrom, prior.id);
});

test('#179: a direction re-review taken up again whose judge file cannot be read stops; it never becomes a full new check', async (t) => {
  const f = await fixture(t);
  const { prior } = await judgeDisputedPass(f, 'Unreadable when taken up again.\n' + judgeInstructionBeforeDirection);
  f.index.verified = [
    prior,
    {
      ...prior,
      id: fixtureId(89),
      checkedAt: '2026-12-03T00:00:00.000Z',
      status: 'incomplete',
      cause: 'The back-translation returned no usable statement.',
      rereviewedFrom: prior.id,
      proofExecutions: [],
      checker: null,
    } as typeof prior,
  ];
  const getContent = f.options.service.getContent.bind(f.options.service);
  f.options.service.getContent = async (query, receipt, signal) => {
    if (query.params.artifactId === fixtureId(88)) throw new LaunchServiceError('NOT_FOUND');
    return getContent(query, receipt, signal);
  };
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
  assert.match(f.shown.at(-1)!, /^The earlier passing check is unavailable\./u);
  assert.equal((await f.saved('start.json')).rereviewCandidate, prior.id);
  assert.deepEqual([f.phases(), f.state.finishBodies], [[], []]);
});

test('#179: a published pass is asked about without the word on publishing', async (t) => {
  const f = await fixture(t);
  await judgeUnavailablePass(f);
  const asked: string[] = [];
  const choose = f.options.ui.choose;
  f.options.ui.choose = async (message, ...rest) => {
    asked.push(message);
    return message.startsWith('Check ') ? null : choose(message, ...rest);
  };
  assert.equal(await f.run(f.index.attemptId), EXIT.ok);
  assert.match(asked.at(-1)!, /Review the same statement afresh\?$/u);
});

test('#192 W8b: a passed check of a supplied proof says how to check its own files again, by its run', async (t) => {
  const f = await fixture(t);
  const { prior } = await passBeforeFidelity(f, undefined, (artifact) => [
    { relativePath: 'Main.lean', artifact: artifact(88, Buffer.from('theorem supplied : True := trivial\n')) },
  ]);
  const check = {
    ...prior,
    formalizer: null,
    proofExecutions: [],
    statement: {
      ...prior.statement!,
      relativePath: 'Main.lean',
      origin: { kind: 'supplied', sourceSha256: 'a'.repeat(64), declaration: 'exactClaim' },
    },
    fidelity: { label: 'matches', unread: [], redraft: null },
  } as unknown as typeof prior;
  f.index.verified = [check];
  f.options.origin = 'https://coldharvest.io';
  const call = f.options.service.call.bind(f.options.service);
  let own = true;
  let lost = false;
  f.options.service.call = (async (name: string, ...rest: unknown[]) => {
    if (name !== 'findVerificationTarget') return (call as (...args: unknown[]) => unknown)(name, ...rest);
    if (lost) throw new TransportError('timeout');
    return { target: { own, runNumber: 73, resultRevisionId: check.resultRevisionId } };
  }) as never;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.match(
    f.shown.at(-2)!,
    /^CH-40 is already Lean-checked .*earlier work on it\. Its proof was supplied, not written by a model\. .* make a new empty folder and run this in it\./u
  );
  assert.ok(!f.shown.at(-2)!.includes('--again'), f.shown.at(-2)!);
  assert.equal(
    f.shown.at(-1),
    [
      'curl -fsSo Main.lean https://coldharvest.io/api/research/v1/runs/73/files/' + fixtureId(88) + ' &&',
      'curl -fsSo Verification.lean https://coldharvest.io/api/research/v1/runs/73/files/' + fixtureId(70) + ' &&',
      'ch verify CH-40 --again --proof Main.lean --proof Verification.lean --declaration exactClaim',
    ].join('\n')
  );
  // The command given is one this version takes (a run number with --proof is not).
  const parsed = parseArguments(f.shown.at(-1)!.split('\n').at(-1)!.split(' ').slice(1));
  assert.ok(parsed.ok, JSON.stringify(parsed));
  // Of what was typed, only the providers are kept: no formalizer goes with a supplied proof.
  f.options.providersNamed = ['openai'];
  const typed = { selector: 'CH-40', yes: true, formalizer: 'anthropic' as const };
  assert.equal(await runVerificationCommand(typed, f.options), EXIT.ok);
  assert.match(
    f.shown.at(-1)!,
    /\nch verify CH-40 --again --proof Main\.lean --proof Verification\.lean --declaration exactClaim --provider openai$/u
  );
  delete f.options.providersNamed;
  // Its citations are in the published statement, so the block writes them back to a file first.
  const cited = {
    checked: 'The author’s claim, given the cited theorem.',
    omissions: [],
    hypotheses: [{ ...citedCommutes, binders: [1], paper: "O'Brien, On addition" }],
  };
  f.index.verified = [{ ...check, statement: { ...check.statement!, scope: cited } } as typeof check];
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  const lines = f.shown.at(-1)!.split('\n');
  assert.equal(
    lines.at(-1),
    'ch verify CH-40 --again --proof Main.lean --proof Verification.lean --declaration exactClaim --citations citations.json'
  );
  const repeated = parseArguments(lines.at(-1)!.split(' ').slice(1));
  assert.ok(repeated.ok, JSON.stringify(repeated));
  const folder = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'again-'));
  assert.match(lines.at(-2)!, / > citations\.json &&$/u);
  assert.equal(spawnSync('bash', ['-c', lines.at(-2)!.replace(/&&$/u, '')], { cwd: folder }).status, 0);
  const written = parseSuppliedCitations(await fs.readFile(path.join(folder, 'citations.json'), 'utf8'));
  assert.deepEqual(written.premises, [{ ...citedCommutes, premise: [1], paper: "O'Brien, On addition" }]);
  assert.equal(written.checked, cited.checked);
  f.index.verified = [check];
  // Without its public run, or a connection to read it over, the general command is given as before.
  const general = /To run a full new check anyway, run ch verify CH-40 --again$/u;
  own = false;
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.match(f.shown.at(-1)!, general);
  own = true;
  lost = true;
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.match(f.shown.at(-1)!, general);
});

test('#179 (CH-5741): the picker names the blind step that gave no verdict', async (t) => {
  for (const translated of [true, false]) {
    const f = await fixture(t);
    const { prior } = await judgeUnavailablePass(f);
    if (!translated)
      f.index.verified = [
        {
          ...prior,
          backTranslation: {
            ...prior.backTranslation!,
            translation: { ...prior.backTranslation!.translation, statement: null },
            judge: null,
          },
        },
      ];
    await f.run();
    assert.match(
      (f.picks[0]![0] as { hint?: string }).hint ?? '',
      translated ? / · Judge unavailable: re-review offered$/u : / · Back-translation unavailable: re-review offered$/u,
      JSON.stringify(f.picks)
    );
  }
});

test('#179 (CH-5741): a pass disputed only because its judge gave no verdict is offered a fresh review, and keeps its proof when both approve', async (t) => {
  const f = await fixture(t);
  const { prior } = await judgeUnavailablePass(f);
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.ok(
    f.picks.some(
      (choices) =>
        choices[0]?.value === 'rereview' &&
        choices[0].label ===
          'Review the same statement afresh; its proof stands if they confirm it, and check ' +
            prior.id +
            ' keeps its record and label'
    ),
    JSON.stringify(f.picks)
  );
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.equal(finish.rereviewedFrom, prior.id);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.equal(finish.inheritedProof, true);
  assert.deepEqual(finish.proofExecutions, prior.proofExecutions);
  assert.equal(finish.backTranslation.judge.verdict, 'faithful');
  // A fresh review: none of the earlier check's receipts is reused.
  assert.notEqual(finish.review.executionId, prior.review!.executionId);
  assert.notEqual(finish.backTranslation.judge.executionId, fixtureId(87));
});

test('#179 (CH-5741): a fresh review whose judge the provider stops again says so, and leaves the earlier pass as it was; one stopped after its verdict passes', async (t) => {
  for (const [stop, blindStops] of [
    ['before', true],
    ['before', false],
    ['after', true],
    ['completed', true],
  ] as const) {
    const f = await fixture(t);
    const { prior } = await judgeUnavailablePass(f);
    const create = f.options.executor;
    f.options.executor = (...args) => {
      const native = create(...args);
      return {
        ...native,
        async dispatchLaunch(prepared, ...rest) {
          const result = await native.dispatchLaunch(prepared, ...rest);
          return prepared.request.task.launch.outputRole === 'verify_backjudge' ? refusedJudge(result, stop) : result;
        },
      };
    };
    f.budgetReplies.push('');
    // go-v2.66: only a session that can record it writes the stop's cause.
    f.options.blindStops = blindStops;
    // An incomplete re-review is recorded and ends as any incomplete check does.
    assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
    // The provider is named, and the judge is not retried after a refusal.
    assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
    assert.equal(
      f.shown.some((line) => /^Judge unavailable \(provider refusal\) · /u.test(line)),
      stop === 'before',
      f.shown.join('\n')
    );
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.equal(finish.rereviewedFrom, prior.id);
    if (stop !== 'before') {
      // The verdict was accepted before the stop: the re-review passes on it, and nothing public says it was stopped.
      assert.equal(finish.status, 'passed', finish.cause);
      assert.equal(finish.backTranslation.judge.verdict, 'faithful');
      assert.doesNotMatch(f.state.finishBodies[0]!, /provider_refusal|stoppedAfterAnswer|refusedBy|flagged/u);
      continue;
    }
    assert.equal(finish.status, 'incomplete');
    assert.equal(finish.cause, 'The back-translation judge was unavailable (provider refusal), so it gave no verdict.');
    assert.equal(finish.inheritedProof, undefined);
    assert.deepEqual([finish.backTranslation.judge.verdict, finish.backTranslation.judge.reason], [null, null]);
    // go-v2.66 (CH-5741): the record says the provider refused the judge, so the run page shows it unavailable.
    assert.equal(finish.backTranslation.judge.stopped, blindStops ? 'provider_refusal' : undefined);
    assert.equal(finish.backTranslation.translation.stopped, undefined);
    // The earlier pass keeps its record: it is still the one a later run re-reviews.
    assert.equal(f.state.checkpointBodies.length, 0);
  }
});

/** #193 (go-v2.74): `modelId` declines the steps `roles` name, and each lane it runs names Fable 5.2 as its fallback. */
function declines(
  f: Awaited<ReturnType<typeof fixture>>,
  modelId: string,
  roles: string[],
  then: () => void = () => {},
  /** The fallback's own call is refused before it runs. */
  unsent = false
) {
  const create = f.options.executor;
  for (const lane of Object.values(f.lanes))
    if (lane.profile.model.modelId === modelId) lane.refusalFallback = { modelId: 'claude-fable-5-2' };
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        const result = await native.dispatchLaunch(prepared, ...rest);
        const { launch, model } = prepared.request.task;
        if (unsent && model.modelId === 'claude-fable-5-2')
          return { ...result, state: 'rejected_before_execution', failure: 'unsupported_capability', research: null };
        if (model.modelId !== modelId || !roles.includes(launch.outputRole)) return result;
        then();
        return {
          ...result,
          state: 'unknown',
          failure: 'refusal',
          research: null,
          launch: {
            refusals: [{ category: 'cryptanalysis', explanation: null, continued: false }],
            refusalRequestIds: ['req_synthetic'],
            refusedBeforeOutput: true,
          },
        } as never as typeof result;
      },
    };
  };
}

test('#193: a fresh review and judge Opus 5.6 declines are done by the fallback, and the check goes on', async (t) => {
  const f = await fixture(t);
  f.lanes.review.profile.model.modelId = 'claude-opus-5-6';
  f.state.reviewSpend = 100;
  const { prior } = await judgeUnavailablePass(f);
  declines(f, 'claude-opus-5-6', ['verify_review', 'verify_backjudge']);
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(
    f.requests.map(({ task }) => [task.launch.outputRole, task.model.modelId]),
    [
      ['verify_review', 'claude-opus-5-6'],
      ['verify_review', 'claude-fable-5-2'],
      ['verify_backtranslate', 'claude-opus-5-6'],
      ['verify_backjudge', 'claude-opus-5-6'],
      ['verify_backjudge', 'claude-fable-5-2'],
    ]
  );
  for (const step of ['the statement review', 'the back-translation check'])
    assert.equal(
      f.shown.filter(
        (line) => line === `Opus 5.6 declined ${step} (cryptography-related math) · continuing on Fable 5.2`
      ).length,
      1,
      f.shown.join('\n')
    );
  assert.ok(!f.shown.some((line) => /unavailable \(provider refusal\)/u.test(line)), f.shown.join('\n'));
  // Each declined call is on the receipt of the call that did its step, in the checkpoint and in the finish.
  const [declinedReview, , , declinedJudge] = f.requests.map(({ executionId }) => executionId);
  const finish = JSON.parse(f.state.finishBodies[0]!);
  const checkpoint = JSON.parse(f.state.checkpointBodies[0]!);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.deepEqual([finish.rereviewedFrom, finish.inheritedProof], [prior.id, true]);
  for (const { review, backTranslation } of [finish, checkpoint]) {
    assert.equal(review.route.modelId, 'claude-fable-5-2');
    assert.deepEqual(
      [review.refusedBy.executionId, review.refusedBy.route.modelId, review.refusedBy.category],
      [declinedReview, 'claude-opus-5-6', 'cryptanalysis']
    );
    assert.equal(backTranslation.translation.route.modelId, 'claude-opus-5-6');
    assert.equal(backTranslation.translation.refusedBy, undefined);
    assert.equal(backTranslation.judge.route.modelId, 'claude-fable-5-2');
    assert.equal(backTranslation.judge.refusedBy.executionId, declinedJudge);
    assert.equal(backTranslation.judge.stopped, undefined);
  }
  // A refusal is not a retry, and its cost is the check's.
  assert.equal(finish.retriedExecutions, undefined);
  const { review, backTranslation } = finish;
  assert.equal(
    finish.spendMicrousd,
    [review, review.refusedBy, backTranslation.translation, backTranslation.judge, backTranslation.judge.refusedBy]
      .map(({ spendMicrousd }) => spendMicrousd)
      .reduce((sum, spend) => sum + spend, 0)
  );
  // The provider's request IDs go with the finish alone, and the declined calls' files with the check's.
  assert.deepEqual(
    finish.refusalDetails,
    [declinedReview, declinedJudge].map((executionId) => ({ executionId, providerRequestIds: ['req_synthetic'] }))
  );
  assert.ok(!f.state.checkpointBodies[0]!.includes('req_synthetic'));
  const paths = await publishedPaths(f);
  for (const { executionId } of f.requests) assert.ok(paths.includes('evidence/phase-' + executionId + '.json'));
});

test('HB33: a review and judge that hit the output cap are done once more one effort lower, where the session can say so', async (t) => {
  for (const lowerEffortRetry of [true, false]) {
    const f = await fixture(t);
    f.state.reviewSpend = 100;
    f.options.lowerEffortRetry = lowerEffortRetry;
    await judgeUnavailablePass(f);
    const { effort } = f.lanes.review.profile.model;
    const create = f.options.executor;
    f.options.executor = (...args) => {
      const native = create(...args);
      return {
        ...native,
        async dispatchLaunch(prepared, ...rest) {
          const result = await native.dispatchLaunch(prepared, ...rest);
          const { launch, model } = prepared.request.task;
          if (model.effort !== effort || !['verify_review', 'verify_backjudge'].includes(launch.outputRole))
            return result;
          const capped = { ...result, state: 'unknown', failure: 'output_limit', research: null };
          // Its process is confirmed stopped, as the adapter says of a session that ended.
          const profile = { ...result.profile, control: { localProcess: 'stopped' } };
          return { ...capped, profile, launch: { outputCapped: true } } as never as typeof result;
        },
      };
    };
    f.budgetReplies.push('');
    const code = await f.run(f.index.attemptId);
    const ran = f.requests.map(({ task }) => [task.launch.outputRole, task.model.effort]);
    const said = f.shown.filter((line) => / hit its output limit on /u.test(line));
    const finish = JSON.parse(f.state.finishBodies[0]!);
    if (!lowerEffortRetry) {
      // As before go-v2.77: the review returned nothing, and the check ends there.
      assert.deepEqual([ran, said], [[['verify_review', effort]], []], f.shown.join('\n'));
      assert.deepEqual([finish.status, finish.review.limitedBy], ['incomplete', undefined]);
      continue;
    }
    assert.equal(code, EXIT.ok, f.shown.join('\n'));
    const lower = nextLowerEffort(effort);
    assert.deepEqual(ran, [
      ['verify_review', effort],
      ['verify_review', lower],
      ['verify_backtranslate', effort],
      ['verify_backjudge', effort],
      ['verify_backjudge', lower],
    ]);
    assert.equal(said.length, 2, f.shown.join('\n'));
    assert.equal(finish.status, 'passed', finish.cause);
    // Each capped call is on the receipt of the call that did its step, in the checkpoint and in the finish.
    const [cappedReview, , , cappedJudge] = f.requests.map(({ executionId }) => executionId);
    for (const { review, backTranslation } of [finish, JSON.parse(f.state.checkpointBodies[0]!)]) {
      assert.deepEqual([review.route.effort, review.limitedBy.route.effort], [lower, effort]);
      assert.equal(review.limitedBy.executionId, cappedReview);
      assert.deepEqual(
        [backTranslation.translation.route.effort, backTranslation.translation.limitedBy],
        [effort, undefined]
      );
      assert.equal(backTranslation.judge.limitedBy.executionId, cappedJudge);
    }
    const { review, backTranslation } = finish;
    const billed = [
      review,
      review.limitedBy,
      backTranslation.translation,
      backTranslation.judge,
      backTranslation.judge.limitedBy,
    ];
    assert.equal(
      finish.spendMicrousd,
      billed.reduce((sum, { spendMicrousd }) => sum + spendMicrousd, 0)
    );
    assert.equal(finish.refusalDetails, undefined);
    const paths = await publishedPaths(f);
    for (const { executionId } of f.requests) assert.ok(paths.includes('evidence/phase-' + executionId + '.json'));
  }
});

/** The paths of the files the fixture's delivered check published. */
async function publishedPaths(f: Awaited<ReturnType<typeof fixture>>): Promise<string[]> {
  // The last call may have run in a step's fallback folder, inside the check's own.
  const name = 'manifest-' + f.state.checkId + '.json';
  for (const directory of [f.state.lastDirectory, path.dirname(f.state.lastDirectory)]) {
    const text = await fs.readFile(path.join(directory, name), 'utf8').catch(() => null);
    if (text) return JSON.parse(text).files.map(({ relativePath }: { relativePath: string }) => relativePath);
  }
  return assert.fail('The check published no manifest.');
}

test('go-v2.74: a re-review keeps the earlier check’s receipts as recorded, and carries the files of the calls they name as declined', async (t) => {
  for (const approved of [true, false]) {
    const f = await fixture(t, {
      formalizer: 'anthropic',
      ...(!approved && { fidelity: fidelity('different') }),
    });
    const phaseFile = (id: number) => 'evidence/phase-' + fixtureId(id) + '.json';
    // Of the drafting (110), of the proof round (111), and of the earlier review (112).
    const passed = await passBeforeFidelity(f, undefined, (artifact) =>
      [110, 111, 112].map((id) => ({
        relativePath: phaseFile(id),
        artifact: artifact(id + 10, Buffer.from(JSON.stringify({ executionId: fixtureId(id) }))),
      }))
    );
    const onFallback = <R extends { route: { modelId: string } }>(
      receipt: R,
      id: number,
      spendMicrousd: number | null
    ) => ({
      ...receipt,
      route: { ...receipt.route, modelId: 'claude-fallback-fixture' },
      refusedBy: {
        executionId: fixtureId(id),
        route: receipt.route,
        elapsedMs: null,
        spendMicrousd,
        category: null,
        beforeOutput: true,
      },
    });
    const prior = {
      ...passed.prior,
      statementExecution: onFallback(passed.prior.statementExecution!, 110, null),
      review: onFallback(passed.prior.review!, 112, 5),
      proofExecutions: passed.prior.proofExecutions.map((round) => onFallback(round, 111, 6)),
    } as typeof passed.prior;
    f.index.verified = [prior];
    f.budgetReplies.push('');
    assert.equal(await f.run(f.index.attemptId), approved ? EXIT.ok : EXIT.setup, f.shown.join('\n'));
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.equal(finish.rereviewedFrom, prior.id);
    assert.deepEqual(finish.statementExecution, prior.statementExecution);
    assert.deepEqual(finish.proofExecutions, approved ? prior.proofExecutions : []);
    if (approved) {
      assert.deepEqual([finish.status, finish.inheritedProof], ['passed', true]);
      assert.deepEqual(JSON.parse(f.state.checkpointBodies[0]!).statementExecution, prior.statementExecution);
    }
    // This check paid for its own calls only, none of them declined.
    assert.deepEqual([finish.spendMicrousd, finish.spendMinimum, finish.refusalDetails], [0, undefined, undefined]);
    const own = f.requests.map(({ executionId }) => 'evidence/phase-' + executionId + '.json');
    const carried = (await publishedPaths(f)).filter((name) => name.includes('/phase-') && !own.includes(name));
    const kept = [prior.statementExecution!, ...(approved ? prior.proofExecutions : [])];
    assert.deepEqual(
      carried.sort(),
      kept
        .flatMap(({ executionId, refusedBy }) => [executionId, refusedBy!.executionId])
        .map((executionId) => 'evidence/phase-' + executionId + '.json')
        .sort()
    );
  }
});

test('#193: a check interrupted after Opus 5.6 declined its estimate goes on with the fallback, without asking Opus again', async (t) => {
  // A check saved under go-v2.6 still runs its estimate, the one step of a full check that needs no Lean around it.
  const f = await legacyFixture(t, { formalizer: 'anthropic' });
  for (const phase of ['estimate', 'statement', 'proof'] as const)
    f.lanes[phase].profile.model.modelId = 'claude-opus-5-6';
  f.state.estimateSpend = 100;
  const stop = new AbortController();
  declines(f, 'claude-opus-5-6', ['verify_estimate'], () => stop.abort());
  f.options.signal = AbortSignal.any([t.signal, stop.signal]);
  await assert.rejects(f.run('CH-40'), { name: 'AbortError' });
  const models = () => f.requests.map(({ task }) => task.model.modelId);
  assert.deepEqual(models(), ['claude-opus-5-6']);
  f.options.signal = t.signal;
  f.budgetReplies.push(null, null);
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(models(), ['claude-opus-5-6', 'claude-fable-5-2'], f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_estimate', 'verify_estimate']);
  assert.match(
    f.shown.join('\n'),
    /Opus 5\.6 declined the planning estimate \(cryptography-related math\) · continuing/u
  );
  // Continued once more, it keeps the fallback's estimate.
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.equal(models().length, 2, f.shown.join('\n'));
});

test('#193: a check whose fallback was never sent still records the call Opus 5.6 declined', async (t) => {
  const f = await legacyFixture(t, { formalizer: 'anthropic' });
  for (const phase of ['estimate', 'statement', 'proof'] as const)
    f.lanes[phase].profile.model.modelId = 'claude-opus-5-6';
  f.state.estimateSpend = 100;
  declines(f, 'claude-opus-5-6', ['verify_estimate'], undefined, true);
  await f.run('CH-40');
  assert.deepEqual(
    f.requests.map(({ task }) => task.model.modelId),
    ['claude-opus-5-6', 'claude-fable-5-2'],
    f.shown.join('\n')
  );
  const [declined, unsent] = f.requests.map(({ executionId }) => executionId);
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.deepEqual([finish.status, finish.spendMicrousd], ['incomplete', 100]);
  assert.deepEqual([finish.estimate.executionId, finish.estimate.refusedBy.executionId], [unsent, declined]);
  assert.deepEqual(finish.refusalDetails, [{ executionId: declined, providerRequestIds: ['req_synthetic'] }]);
  assert.ok((await publishedPaths(f)).includes('evidence/phase-' + declined + '.json'));
});

/**
 * The disproof-judge fix: a labelled pass whose review approved it and whose judge disagreed. Its judge's published phase
 * file holds `system` (none is published when null), and names `phaseExecutionId`.
 */
async function judgeDisputedPass(
  f: Awaited<ReturnType<typeof fixture>>,
  system: string | null,
  phaseExecutionId = fixtureId(87)
) {
  const judgeId = fixtureId(87);
  const passed = await passBeforeFidelity(f, undefined, (artifact) =>
    system === null
      ? []
      : [
          {
            relativePath: 'evidence/phase-' + judgeId + '.json',
            artifact: artifact(
              88,
              Buffer.from(
                JSON.stringify({
                  format: 'coldharvest-verification-phase-v1',
                  phase: 'backjudge',
                  executionId: phaseExecutionId,
                  system,
                  user: 'Synthetic judge input.',
                })
              )
            ),
          },
        ]
  );
  const route = passed.prior.review!.route;
  const blind = (id: number) => ({ executionId: fixtureId(id), route, elapsedMs: 5, spendMicrousd: 3 });
  const prior = {
    ...passed.prior,
    review: { ...passed.prior.review!, ...storedFidelity('faithful') },
    backTranslation: {
      typeSha256: passed.prior.statement!.typeSha256,
      translation: { ...blind(86), statement: 'Synthetic back-translation: a witness violates the conclusion.' },
      judge: { ...blind(87), verdict: 'different', reason: 'It contradicts the catalog assertion.' },
    },
    fidelity: { label: 'disputed', unread: [], redraft: null },
  } as unknown as typeof passed.prior;
  f.index.verified = [prior];
  return { ...passed, prior };
}

test('disproof judge: the judge reads the claim’s direction, and the label rule keeps the strict cases', async () => {
  const judge = phaseInstructions.backjudge;
  assert.match(judge, /in the direction of the claim in the context\./u);
  assert.match(judge, /When the claim disproves it or gives a counterexample, the expected statement is its negation/u);
  assert.match(
    judge,
    /witness that meets every hypothesis of the assertion and violates its conclusion, is faithful\./u
  );
  assert.match(judge, /witness falls outside the assertion’s domain or misses one of its hypotheses, is weaker\./u);
  assert.match(judge, /of its negation when the claim proves it, is different\./u);
  // go-v2.70: the expected statement is never narrowed to the part a claim settles, as the contract's rule says.
  assert.match(
    judge,
    /The claim sets only that direction: the expected statement is the whole assertion or its whole negation, never narrowed to the part the claim settles, so a statement of only a special case or under an added hypothesis is weaker\./u
  );
  assert.ok(!judge.includes('output rules'));
  assert.ok(!judge.includes(judgeInstructionBeforeDirection));
  // The label rule is unchanged: with an approving review, only a judge that agrees gives `matches`. A witness outside
  // the domain (weaker) or a proof judged against a negation (different) stays disputed.
  const typeSha256 = await verificationTypeDigest('True');
  const statement = {
    declaration: 'main',
    relativePath: 'Main.lean',
    elaboratedType: 'True',
    typeSha256,
    source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
    origin: { kind: 'written' as const },
  };
  const review = { typeSha256, verdict: 'matches', note: 'Matches the claim.', ...storedFidelity('faithful') };
  const labels = Object.fromEntries(
    (['faithful', 'stronger', 'weaker', 'different'] as const).map((verdict) => [
      verdict,
      verificationFidelityLabel(
        statement as never,
        review as never,
        { typeSha256, translation: { statement: 'Synthetic.' }, judge: { verdict, reason: 'Synthetic.' } } as never,
        []
      ),
    ])
  );
  assert.deepEqual(labels, { faithful: 'matches', stronger: 'stronger', weaker: 'disputed', different: 'disputed' });
});

test('disproof judge: a pass its judge disputed without the claim’s direction is offered one fresh review, and keeps its proof when both approve', async (t) => {
  const f = await fixture(t);
  const { prior } = await judgeDisputedPass(f, 'Lane text.\n' + judgeInstructionBeforeDirection + '\nOutput rules.');
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.ok(
    f.picks.some(
      (choices) =>
        choices[0]?.value === 'rereview' &&
        choices[0].label ===
          'Review the same statement afresh; its proof stands if they confirm it, and check ' +
            prior.id +
            ' keeps its record and label'
    ),
    JSON.stringify(f.picks)
  );
  // The fresh judge is told the claim's direction and is given the claim.
  const judge = f.requests.find(({ task }) => task.launch.outputRole === 'verify_backjudge')!;
  assert.ok(judge.system.includes(phaseInstructions.backjudge));
  assert.ok(!judge.system.includes(judgeInstructionBeforeDirection));
  assert.equal(JSON.parse(judge.user.split('\n').at(-1)!).context.claim.statement, f.context.claim.statement);
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.equal(finish.rereviewedFrom, prior.id);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.equal(finish.inheritedProof, true);
  assert.deepEqual(finish.proofExecutions, prior.proofExecutions);
  assert.equal(finish.backTranslation.judge.verdict, 'faithful');
  assert.notEqual(finish.review.executionId, prior.review!.executionId);
  assert.notEqual(finish.backTranslation.judge.executionId, fixtureId(87));
});

test('0.1.35: a pass disputed under an earlier rule, whose own verdicts count today, is offered one fresh review', async (t) => {
  const f = await fixture(t);
  const { prior: base } = await judgeDisputedPass(f, null);
  const counted = {
    ...base,
    review: {
      ...base.review!,
      verdict: 'stronger',
      ...storedFidelity('stronger'),
      catalogClaim: { follows: true, note: 'The full answer follows.' },
    },
    backTranslation: {
      ...base.backTranslation!,
      judge: { ...base.backTranslation!.judge!, verdict: 'faithful', reason: 'The same question.' },
    },
  } as typeof base;
  assert.equal(countedToday(counted), true);
  const { backTranslation } = counted;
  for (const [name, other] of Object.entries({
    'a re-review': { ...counted, rereviewedFrom: fixtureId(89) },
    'an answer that does not follow': {
      ...counted,
      review: { ...counted.review!, catalogClaim: { follows: false, note: 'It does not.' } },
    },
    'a claim it does not cover': { ...counted, review: { ...counted.review!, verdict: 'weaker' } },
    'a judge without a verdict': { ...counted, backTranslation: { ...backTranslation!, judge: null } },
    'a pass that already counts': { ...counted, fidelity: { ...counted.fidelity!, label: 'stronger' } },
    'a failed check': { ...counted, status: 'failed' },
  }))
    assert.equal(countedToday(other as typeof counted), false, name);
  f.index.verified = [counted];
  await f.run();
  assert.match(
    (f.picks[0]![0] as { hint?: string }).hint ?? '',
    / · Disputed under an earlier rule: re-review offered$/u,
    JSON.stringify(f.picks)
  );
  // Never without being asked, a published pass named with --yes included.
  f.picks.length = 0;
  await f.run(null, true);
  assert.deepEqual(f.phases(), []);
  for (const published of [undefined, [{ verifyCheckId: counted.id }] as never])
    assert.deepEqual(
      [false, true].map((asks) => statementRereviewable(counted, published, undefined, asks)),
      [false, true]
    );
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.equal(finish.rereviewedFrom, counted.id);
  assert.equal(finish.inheritedProof, true);
});

test('disproof judge: the picker says the judge ran without the claim’s direction', async (t) => {
  const f = await fixture(t);
  await judgeDisputedPass(f, judgeInstructionBeforeDirection);
  await f.run();
  assert.match(
    (f.picks[0]![0] as { hint?: string }).hint ?? '',
    / · Judged without the claim’s direction: re-review offered$/u,
    JSON.stringify(f.picks)
  );
});

test('disproof judge: no re-review without the earlier instruction bound to its judge, for a refutation target, under --yes, or for a re-review', async (t) => {
  // Each scenario publishes its own phase file, so no answer is read from an earlier one.
  const scenarios = {
    'judge knew the direction': 'Lane text.\n' + phaseInstructions.backjudge,
    'no phase file': null,
    'another judge’s phase file': 'Other lane.\n' + judgeInstructionBeforeDirection,
    'refutation target': 'Lane text.\n' + judgeInstructionBeforeDirection + '\n' + refutationInstruction,
    'unreadable phase file': 'Unreadable lane.\n' + judgeInstructionBeforeDirection,
    'under --yes': 'Unattended lane.\n' + judgeInstructionBeforeDirection,
    'itself a re-review': judgeInstructionBeforeDirection,
  };
  for (const [scenario, system] of Object.entries(scenarios)) {
    const f = await fixture(t);
    const { prior } = await judgeDisputedPass(
      f,
      system,
      scenario === 'another judge’s phase file' ? fixtureId(86) : undefined
    );
    if (scenario === 'itself a re-review')
      f.index.verified = [{ ...prior, rereviewedFrom: fixtureId(89), inheritedProof: true } as typeof prior];
    if (scenario === 'unreadable phase file') {
      // An unreadable judge file only withholds the optional offer: the command goes on.
      const getContent = f.options.service.getContent.bind(f.options.service);
      f.options.service.getContent = async (query, receipt, signal) => {
        if (query.params.artifactId === fixtureId(88)) throw new LaunchServiceError('NOT_FOUND');
        return getContent(query, receipt, signal);
      };
    }
    assert.equal(
      // Under --yes, a bare verify: a named pass without local approval would be taken as an explicit new check.
      await (scenario === 'under --yes' ? f.run(null, true) : f.run(f.index.attemptId)),
      EXIT.ok,
      scenario + '\n' + f.shown.join('\n')
    );
    // Never a re-review. (The fixture's pass has no local approval, so it may be offered as a new check, here declined.)
    assert.ok(!f.picks.flat().some((choice) => choice.value === 'rereview'), scenario + ' ' + JSON.stringify(f.picks));
    assert.ok(
      !f.picks.flat().some((choice) => /re-review offered/u.test((choice as { hint?: string }).hint ?? '')),
      scenario
    );
    assert.deepEqual(f.phases(), [], scenario);
    assert.deepEqual(f.state.finishBodies, [], scenario);
  }
});

/**
 * CH-122584, reduced to its shape: a disproof whose Lean type adds a conclusion. Its pass has no blind back-translation,
 * and its re-review called the type stronger, with a clean checklist, but said the problem's claim does not follow: "The
 * affirmative implication as printed does not follow; its negation does."
 */
async function rereviewAskedAboutAssertion(
  f: Awaited<ReturnType<typeof fixture>>,
  system: string | null,
  change: { phase?: string; executionId?: string; review?: object } = {}
) {
  const reviewId = fixtureId(87);
  const passed = await passBeforeFidelity(f, undefined, (artifact) =>
    system === null
      ? []
      : [
          {
            relativePath: 'evidence/phase-' + reviewId + '.json',
            artifact: artifact(
              88,
              Buffer.from(
                JSON.stringify({
                  format: 'coldharvest-verification-phase-v1',
                  phase: change.phase ?? 'review',
                  executionId: change.executionId ?? reviewId,
                  system,
                  user: 'Synthetic review input.',
                })
              )
            ),
          },
        ]
  );
  const { route } = passed.prior.review!;
  const { typeSha256 } = passed.prior.statement!;
  const receipt = (id: number) => ({ executionId: fixtureId(id), route, elapsedMs: 5, spendMicrousd: 3 });
  const stronger = fidelity('stronger');
  const prior = {
    ...passed.prior,
    review: {
      ...passed.prior.review!,
      ...stronger,
      catalogClaim: { follows: true, note: 'The settlement follows as a disproof, not as the affirmative conjecture.' },
    },
    backTranslation: { typeSha256, translation: { ...receipt(86), statement: null }, judge: null },
    fidelity: { label: 'disputed', unread: [], redraft: null },
  } as unknown as typeof passed.prior;
  const { backTranslation: _none, fidelity: _label, ...rest } = prior;
  const declined = {
    ...rest,
    id: fixtureId(85),
    checkedAt: '2026-12-23T00:00:00.000Z',
    status: 'failed',
    cause: 'The statement review did not approve this exact claim and scope against the catalog problem (stronger).',
    rereviewedFrom: prior.id,
    review: {
      ...receipt(87),
      typeSha256,
      verdict: 'stronger',
      note: 'The full disproof is present, with an extra conclusion.',
      ...stronger,
      catalogClaim: {
        follows: false,
        note: 'The affirmative implication as printed does not follow; its negation does, which settles the question by disproof.',
      },
      ...change.review,
    },
    proofExecutions: [],
    checker: null,
  } as unknown as typeof prior;
  f.index.verified = [prior, declined];
  return { ...passed, prior, declined };
}
const settledByDisproof = {
  verdict: 'stronger',
  fidelity: {
    ...fidelity('stronger'),
    catalogClaim: { follows: true, note: 'The witness gives the whole negation.' },
  },
} as FixtureOptions;

test('disproof review: the reviewer is asked about the statement the claim implies, never narrowed to a special case', () => {
  const { review } = phaseInstructions;
  assert.match(review, /The claim in the context sets the direction of catalogClaim\./u);
  assert.match(
    review,
    /is the catalog assertion when the claim proves it, and the assertion’s whole negation, under the same hypotheses and scope, when the claim disproves it or gives a counterexample\./u
  );
  // The contract's rules and field still say "the catalog problem's claim": the reviewer reads both as that statement.
  assert.match(
    review,
    /Where the output rules and the catalogClaim field ask whether the catalog problem’s claim follows from the Lean type, judge whether that implied statement follows\./u
  );
  assert.match(review, /For a disproof, follows is therefore true when the Lean type yields the whole negation/u);
  assert.match(
    review,
    /settles only a special case or needs an added hypothesis, refutes only a stronger variant of the assertion, or gives a witness outside the assertion’s domain, follows is false\./u
  );
  assert.ok(!review.includes(reviewOpeningBeforeDirection));
});

test('CH-122584: a re-review of a disproof declined by the old question is offered again, and keeps its proof once the negation is found to follow', async (t) => {
  for (const yes of [false, true]) {
    const f = await fixture(t, settledByDisproof);
    const { prior } = await rereviewAskedAboutAssertion(
      f,
      'Lane text ' + yes + '.\n' + reviewOpeningBeforeDirection + ' to resolve.'
    );
    if (!yes) f.budgetReplies.push('');
    assert.equal(await f.run(f.index.attemptId, yes), EXIT.ok, f.shown.join('\n'));
    assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
    assert.equal(
      f.picks.some((choices) => choices[0]?.value === 'rereview'),
      !yes
    );
    const { system } = f.requests.find(({ task }) => task.launch.outputRole === 'verify_review')!;
    assert.ok(system.includes(phaseInstructions.review));
    assert.ok(!system.includes(reviewOpeningBeforeDirection));
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.deepEqual(
      [finish.rereviewedFrom, finish.status, finish.inheritedProof, finish.fidelity.label],
      [prior.id, 'passed', true, 'stronger'],
      finish.cause
    );
    assert.deepEqual(finish.proofExecutions, prior.proofExecutions);
    assert.match(
      f.shown.join('\n'),
      /proves more than asked; the full answer to the problem follows from it/u,
      'the sentence holds for a disproof'
    );
    assert.doesNotMatch(f.shown.join('\n'), /problem’s claim/u);
  }
});

test('disproof review: one that refutes only a special case is still declined, for that reason, and is not offered again', async (t) => {
  const note = 'The witness refutes only the bounded case.';
  const f = await fixture(t, {
    verdict: 'stronger',
    fidelity: { ...fidelity('stronger'), catalogClaim: { follows: false, note } },
  });
  await rereviewAskedAboutAssertion(f, 'Declined lane.\n' + reviewOpeningBeforeDirection);
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review'], 'no judge runs, and nothing overrides the reviewer');
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.deepEqual(
    [finish.status, finish.inheritedProof, finish.review.catalogClaim.follows],
    ['failed', undefined, false]
  );
  assert.equal(
    finish.cause,
    'The statement review found the Lean statement stronger against the catalog problem, and did not confirm that the full answer to the problem follows from it.'
  );
  assert.ok(
    f.shown.includes(
      'The review did not confirm that the full answer to the catalog problem follows from it · ' + note
    ),
    f.shown.join('\n')
  );
});

test('disproof review: a declined re-review is offered again only where the old question alone declined it', async (t) => {
  const old = '\n' + reviewOpeningBeforeDirection;
  const issue = { ...fidelity('stronger', 'The bound is strict.'), catalogClaim: { follows: false, note: 'No.' } };
  const scenarios: Record<string, [string | null, Parameters<typeof rereviewAskedAboutAssertion>[2]?]> = {
    'review knew the direction': ['Lane one.\n' + phaseInstructions.review],
    'no phase file': [null],
    'another review’s phase file': ['Lane two.' + old, { executionId: fixtureId(84) }],
    'another phase’s file': ['Lane three.' + old, { phase: 'backjudge' }],
    'a checklist issue': ['Lane four.' + old, { review: issue }],
    'a claim that differs': ['Lane five.' + old, { review: { verdict: 'differs' } }],
  };
  for (const [scenario, [system, change]] of Object.entries(scenarios)) {
    const f = await fixture(t, settledByDisproof);
    await rereviewAskedAboutAssertion(f, system, change);
    f.budgetReplies.push('');
    // As before, what follows is a full new check, which would need a Lean toolchain here.
    await f.run(f.index.attemptId).catch(() => undefined);
    assert.equal((await f.saved('start.json')).rereviewCandidate, undefined, scenario + '\n' + f.shown.join('\n'));
    assert.ok(!f.picks.flat().some(({ value }) => value === 'rereview'), scenario);
  }
  // A phase file the service could not serve is no answer: no full new check starts in the re-review's place.
  for (const code of ['STORAGE_UNAVAILABLE', 'NOT_FOUND'] as const) {
    const f = await fixture(t, settledByDisproof);
    await rereviewAskedAboutAssertion(f, `Lane six, ${code}.` + old);
    const getContent = f.options.service.getContent.bind(f.options.service);
    f.options.service.getContent = async (query, receipt, signal) => {
      if (query.params.artifactId === fixtureId(88)) throw new LaunchServiceError(code);
      return getContent(query, receipt, signal);
    };
    await assert.rejects(f.run(f.index.attemptId, true), { code });
    assert.equal(f.startBodies.length, 0);
    assert.deepEqual(f.phases(), []);
  }
});

test('disproof review: a first check disputed only by the old question is offered one re-review, asked first', async (t) => {
  const old = reviewOpeningBeforeDirection + ' to resolve.';
  const pass = async (
    f: Awaited<ReturnType<typeof fixture>>,
    system: string,
    { judge = 'stronger', review = {} }: { judge?: string | null; review?: object } = {}
  ) => {
    const passed = await passBeforeFidelity(f, undefined, undefined, system);
    const { route } = passed.prior.review!;
    const receipt = (id: number) => ({ executionId: fixtureId(id), route, elapsedMs: 5, spendMicrousd: 3 });
    const prior = {
      ...passed.prior,
      review: {
        ...passed.prior.review!,
        ...fidelity('stronger'),
        catalogClaim: { follows: false, note: 'The assertion does not follow; its negation does.' },
        ...review,
      },
      backTranslation: {
        typeSha256: passed.prior.statement!.typeSha256,
        translation: { ...receipt(86), statement: 'Synthetic back-translation.' },
        judge: judge === null ? null : { ...receipt(87), verdict: judge, reason: 'Synthetic.' },
      },
      fidelity: { label: 'disputed', unread: [], redraft: null },
    } as unknown as typeof passed.prior;
    f.index.verified = [prior];
    return prior;
  };
  const f = await fixture(t, settledByDisproof);
  const prior = await pass(f, 'First lane.\n' + old);
  await f.run();
  assert.match(
    (f.picks[0]![0] as { hint?: string }).hint ?? '',
    / · Reviewed without the claim’s direction: re-review offered$/u
  );
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
  assert.ok(f.picks.some((choices) => choices[0]?.value === 'rereview'));
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.deepEqual(
    [finish.rereviewedFrom, finish.status, finish.inheritedProof, finish.fidelity.label],
    [prior.id, 'passed', true, 'stronger'],
    finish.cause
  );
  const scenarios: Record<string, [string, Parameters<typeof pass>[2]?, boolean?]> = {
    'the review knew the direction': ['Lane two.\n' + phaseInstructions.review],
    'the judge disputed it too': ['Lane three.\n' + old, { judge: 'different' }],
    'the judge gave no verdict': ['Lane four.\n' + old, { judge: null }],
    'a checklist issue': [
      'Lane five.\n' + old,
      { review: { checklist: fidelity('stronger', 'The bound is strict.').checklist } },
    ],
    'under --yes': ['Lane six.\n' + old, {}, true],
  };
  for (const [scenario, [system, change, yes]] of Object.entries(scenarios)) {
    const other = await fixture(t, settledByDisproof);
    await pass(other, system, change);
    await (yes ? other.run(null, true) : other.run(other.index.attemptId));
    assert.ok(!other.picks.flat().some(({ value }) => value === 'rereview'), scenario);
    assert.deepEqual(other.phases(), [], scenario);
  }
});

test('VF2 (hardening): a re-review’s retried back-translation is recorded and billed with it', async (t) => {
  const f = await fixture(t);
  const { prior } = await passBeforeFidelity(f);
  f.state.reviewSpend = 100;
  const create = f.options.executor;
  let failed = false;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        const result = await native.dispatchLaunch(prepared, ...rest);
        if (prepared.request.task.launch.outputRole !== 'verify_backtranslate' || failed) return result;
        failed = true;
        return { ...result, failure: 'transport', research: null };
      },
    };
  };
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backtranslate', 'verify_backjudge']);
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.equal(finish.rereviewedFrom, prior.id);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.deepEqual(
    finish.retriedExecutions.map(({ phase, failure }: { phase: string; failure: string }) => [phase, failure]),
    [['backtranslate', 'transport']]
  );
  assert.notEqual(finish.retriedExecutions[0].receipt.executionId, finish.backTranslation.translation.executionId);
  // The review, the failed translation, its retry and the judge: four calls at $0.0001.
  assert.equal(finish.spendMicrousd, 400);
  assert.ok(f.shown.some((line) => line === 'Retrying the backtranslate once after a measured transport failure.'));
});

test('VF2 (hardening): a back-translation stopped before it was sent keeps the approved review for the next run', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  const checkpoints: boolean[] = [];
  f.options.onStatementCheckpoint = async (approved) => {
    checkpoints.push(approved);
  };
  const create = f.options.executor;
  let stop = true;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        const result = await native.dispatchLaunch(prepared, ...rest);
        if (prepared.request.task.launch.outputRole !== 'verify_backtranslate' || !stop) return result;
        stop = false;
        return { ...result, state: 'rejected_before_execution', failure: 'cancelled', research: null };
      },
    };
  };
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate']);
  // Nothing is settled: no checkpoint, no finish, nothing closed.
  assert.deepEqual(checkpoints, []);
  assert.equal(f.state.finishBodies.length, 0);
  await assert.rejects(f.saved('closed.json'), { code: 'ENOENT' });
  assert.ok(
    f.shown.some((line) =>
      line.startsWith('The back-translation was interrupted. Its evidence and the approved review are saved')
    ),
    f.shown.join('\n')
  );
  // The next run restores the paid draft and review and sends the back-translation afresh.
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), [
    'verify_statement',
    'verify_review',
    'verify_backtranslate',
    'verify_backtranslate',
    'verify_backjudge',
  ]);
  const [first, second] = f.requests.filter(({ task }) => task.launch.outputRole === 'verify_backtranslate');
  assert.notEqual(first!.executionId, second!.executionId);
  assert.deepEqual(checkpoints, [true]);
});

test('panel b1-r2: a judge refused before it ran stops the check before a proof the service could not finish', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  const create = f.options.executor;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        const result = await native.dispatchLaunch(prepared, ...rest);
        if (prepared.request.task.launch.outputRole !== 'verify_backjudge') return result;
        // Refused by the provider before execution, not interrupted: no phase evidence exists for it.
        return { ...result, state: 'rejected_before_execution', failure: 'unsupported_capability', research: null };
      },
    };
  };
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  // go-v2.57: no label is formed from a judge that never ran, and no proof is paid for.
  assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.match(f.shown.join('\n'), /Verification stopped before proof/);
  // No approval (and so no label) is saved for a proof to start from.
  await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
  assert.ok(!f.requests.some(({ task }) => task.launch.outputRole === 'formalize'));
});

test('VF2 (hardening): a judge the cap cannot admit pauses the check, and the next run raises the cap for it', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  const checkpoints: boolean[] = [];
  f.options.onStatementCheckpoint = async (approved) => {
    checkpoints.push(approved);
  };
  // At the $50 cap: the translation goes on unasked, though the review's $26 leaves less than another call as large.
  // The $52 spent then has reached the cap, so the judge does not.
  f.state.reviewSpend = 26_000_000;
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate']);
  assert.deepEqual(checkpoints, []);
  assert.equal(f.state.finishBodies.length, 0);
  assert.ok(
    f.shown.some((line) =>
      line.startsWith('Paused before the back-translation judge. The approved review and the back-translation')
    ),
    f.shown.join('\n')
  );
  // Interactively, the next run asks to go on (#179 W8l: a subscription's plain question, which Enter answers with yes;
  // its cap takes the judge's reserve) and continues from the translation.
  f.confirmReplies.push(true);
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.ok(
    f.prompts.some((prompt) => prompt === 'Start the back-translation judge?'),
    f.prompts.join('\n')
  );
  assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.deepEqual(f.preselected, [true]);
  assert.deepEqual(checkpoints, [true]);
  assert.equal((await f.saved('approval.json')).capMicrousd, 78_000_000);
});

test('VF2 (hardening): a retried translation’s failed call counts toward the cap, which stops the judge only once it is reached', async (t) => {
  // At the $50 cap, on subscriptions. With $17 each, the review and the failed translation leave $16: less than another
  // call as large, and the retry still goes on. The three have then reached the cap, so the judge does not start.
  // Counting only the retry would have left $16 and admitted it. With $14 each the three stay below it, and it does.
  // A $30 review leaves less than the translation may cost, so the cap takes $60; the $25 it then fails with has passed
  // the $50 agreed to, so it is not retried, though $5 is left of the $60. Nor is a $10 one after a $40 review, though
  // the cap raised to $80 has room for three more.
  for (const [reviewSpend, translateSpend, calls, judged] of [
    [17_000_000, 17_000_000, 2, false],
    [14_000_000, 14_000_000, 2, true],
    [30_000_000, 25_000_000, 1, false],
    [40_000_000, 10_000_000, 1, false],
  ] as const) {
    const f = await fixture(t);
    await passBeforeFidelity(f);
    f.state.reviewSpend = reviewSpend;
    const create = f.options.executor;
    let failed = false;
    f.options.executor = (...args) => {
      const native = create(...args);
      return {
        ...native,
        async dispatchLaunch(prepared, ...rest) {
          const translates = prepared.request.task.launch.outputRole === 'verify_backtranslate';
          if (translates) f.state.reviewSpend = translateSpend;
          const result = await native.dispatchLaunch(prepared, ...rest);
          if (!translates || failed) return result;
          failed = true;
          return { ...result, failure: 'transport', research: null };
        },
      };
    };
    f.budgetReplies.push('');
    await f.run(f.index.attemptId, true);
    assert.deepEqual(
      f.phases(),
      [
        'verify_review',
        ...Array.from({ length: calls }, () => 'verify_backtranslate'),
        ...(judged ? ['verify_backjudge'] : []),
      ],
      f.shown.join('\n')
    );
    // A translation that failed for good leaves nothing to judge.
    if (calls === 2)
      assert.equal(
        f.shown.some((line) => /Paused before the back-translation judge/.test(line)),
        !judged,
        f.shown.join('\n')
      );
    assert.deepEqual(f.prompts, []);
  }
});

test('an approved re-review on a subscription that ends above the cap is kept, unasked, as a passed proof is', async (t) => {
  const f = await fixture(t);
  await passBeforeFidelity(f);
  f.state.reviewSpend = 14_000_000;
  const create = f.options.executor;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        // The judge fits under the $50 cap and costs more than was set aside for it.
        if (prepared.request.task.launch.outputRole === 'verify_backjudge') f.state.reviewSpend = 30_000_000;
        return native.dispatchLaunch(prepared, ...rest);
      },
    };
  };
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  const finish = JSON.parse(f.state.finishBodies.at(-1)!);
  assert.deepEqual([finish.status, finish.spendMicrousd, finish.capMicrousd], ['passed', 58_000_000, 58_000_000]);
  assert.deepEqual(f.prompts, []);
});

/**
 * #179 W8l: the verify resume screen as a terminal shows it (live steps, their footers, cards, questions and lines),
 * with run paths, times and fixture IDs replaced so the text is stable.
 */
async function resumeScreen(f: Awaited<ReturnType<typeof fixture>>, run: () => Promise<unknown>) {
  const screen: string[] = [];
  const ui = f.options.ui;
  const saved = { ...ui };
  ui.line = async (text) => {
    screen.push(text);
    await saved.line(text);
  };
  ui.path = async (value, label) => {
    screen.push((label ? label + ' ' : '') + value);
    await saved.path(value, label);
  };
  ui.confirm = async (message, signal) => {
    const answer = await saved.confirm(message, signal);
    screen.push('? ' + message + ' → ' + (answer ? 'yes' : 'no'));
    return answer;
  };
  ui.choose = async (message, choices, initial, signal) => {
    const answer = await saved.choose(message, choices, initial, signal);
    screen.push(
      '? ' +
        message +
        ' [' +
        choices.map(({ label }) => label).join(' | ') +
        '] → ' +
        choices.find(({ value }) => value === answer)?.label
    );
    return answer;
  };
  ui.stage = async (label, work, describe, footer) => {
    screen.push('◒ ' + label + (footer ? '\n  ' + footer : ''));
    const value = await work();
    const outcome = describe?.(value);
    const text = typeof outcome === 'string' ? outcome : outcome && 'text' in outcome ? outcome.text : undefined;
    if (text) screen.push('◇ ' + text);
    return value;
  };
  ui.card = async (card) => {
    screen.push(
      '┌ ' + card.title,
      ...card.rows.map((row) => '│ ' + (typeof row === 'string' ? row : row.label + ': ' + row.value))
    );
  };
  try {
    await run();
  } finally {
    Object.assign(ui, saved);
    delete ui.stage;
    delete ui.card;
    if (process.env.W8L_SNAPSHOT_DEBUG)
      await fs.appendFile(process.env.W8L_SNAPSHOT_DEBUG, screen.join('\n') + '\n=====\n');
  }
  const replaced = [[f.root, '<root>']] as const;
  return screen
    .join('\n')
    .split('\n')
    .map((line) =>
      replaced
        .reduce((text, [from, to]) => text.split(from).join(to), line)
        .replace(/\b\d+(?:h \d+m|m \d+s|s|ms)\b/gu, '<time>')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
        .replace(/\/\S*\/ch-verify-command-[^/\s]+/gu, '<tmp>')
    )
    .join('\n');
}

for (const route of ['subscription', 'api-key'] as const)
  test(`#179 W8l: the verify resume screen, ${route} (snapshot before and after)`, async (t) => {
    // An API key's run: the review on an Anthropic API key, the formalizer on an OpenAI subscription.
    const f = route === 'api-key' ? apiKeyReview(await legacyFixture(t, {}, 'api_key')) : await legacyFixture(t);
    // An unattended run pauses after the estimate. An API key's spent $30: the statement's $30 reserve does not fit
    // under the $50 default. A subscription's has reached it.
    f.state.estimateSpend = route === 'api-key' ? 30_000_000 : 51_000_000;
    const paused = await resumeScreen(f, () => f.run('CH-40', true));
    // The next run continues the saved one and is asked to go on; declining the toolchain then ends it before the
    // statement.
    f.state.install = true;
    f.confirmReplies.push(true, false);
    const resumed = await resumeScreen(f, () => f.run('CH-40'));
    const screen = `--- paused (--yes)\n${paused}\n--- resumed\n${resumed}\n`;
    const snapshot = process.env.W8L_SNAPSHOT_OUT;
    if (snapshot) await fs.writeFile(snapshot + '-' + route + '.txt', screen);
    const fixtures = new URL('./fixtures/verify-resume-screen/', import.meta.url);
    assert.equal(screen, readFileSync(new URL(route + '.txt', fixtures), 'utf8'));
    // The screen before #179 W8l (recorded from the client it replaced) said its amounts throughout; the screen now
    // says an amount only where an API key pays: its stop, and the question that raises it.
    const before = readFileSync(new URL(route + '-before.txt', fixtures), 'utf8');
    assert.match(before, /\$\d/);
    const amounts = screen.split('\n').filter((line) => /\$\d/.test(line));
    if (route === 'subscription') assert.deepEqual(amounts, []);
    else
      assert(
        amounts.every((line) =>
          /^(?:Stops at |\? Raise the stop on your API key from |Verification paused at its \$[\d,.]+ stop on your API key\.$)/.test(
            line
          )
        ),
        amounts.join('\n')
      );
    assert.doesNotMatch(screen, /█|░|API-equivalent|Spent |a minimum/);
  });

test('VF2 (hardening): a judged back-translation whose saved input is missing is named before delivery', async (t) => {
  const f = await fixture(t);
  await passBeforeFidelity(f);
  const create = f.options.executor;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        if (prepared.request.task.launch.outputRole === 'verify_backjudge') {
          const translator = f.requests.find(({ task }) => task.launch.outputRole === 'verify_backtranslate')!;
          for (const name of await fs.readdir(f.state.lastDirectory))
            if (name.startsWith('phase-' + translator.executionId)) await fs.rm(path.join(f.state.lastDirectory, name));
        }
        return native.dispatchLaunch(prepared, ...rest);
      },
    };
  };
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup);
  assert.match(
    f.shown.at(-1)!,
    /^The saved back-translation evidence \(evidence\/phase-.+\.json\) is missing from this check/
  );
  assert.equal(f.state.finishBodies.length, 0);
});

test('go-v2.78 (CH-124317): a re-review is confirmed by the full check’s label, also where the reviewer and the judge differ', async (t) => {
  const follows = { follows: true, note: 'The first conjunct is the catalog problem’s claim.' };
  const item = { verdict: 'issue' as const, reason: 'It drops a hypothesis of the problem.' };
  const stronger = { ...fidelity('stronger'), catalogClaim: follows };
  for (const [options, reviewed, judged] of [
    [{ fidelity: stronger, judgeVerdict: 'faithful' }, 'stronger', 'faithful'],
    [{ judgeVerdict: 'stronger' }, 'faithful', 'stronger'],
    // go-v2.72: both call it stronger, and the review's one objection is the hypotheses it drops.
    [
      {
        verdict: 'stronger',
        fidelity: { ...stronger, checklist: { ...stronger.checklist, hypotheses: item } },
      },
      'stronger',
      'stronger',
    ],
  ] as const) {
    const f = await fixture(t, options as FixtureOptions);
    const { prior } = await passBeforeFidelity(f);
    f.budgetReplies.push('');
    assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
    assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.deepEqual([finish.status, finish.inheritedProof, finish.cause], ['passed', true, null]);
    assert.deepEqual([finish.review.targetVerdict, finish.backTranslation.judge.verdict], [reviewed, judged]);
    assert.deepEqual(finish.fidelity, { label: 'stronger', unread: [], redraft: null });
    assert.deepEqual(finish.proofExecutions, prior.proofExecutions);
    assert.deepEqual(JSON.parse(f.state.checkpointBodies[0]!).fidelity, finish.fidelity);
    const shown = f.shown.join('\n');
    assert.match(shown, /The re-review confirmed the statement of check .+\. Its proof stands unchanged\./u);
    assert.match(shown, /proves more than asked/iu);
    assert.doesNotMatch(shown, /does not confirm|not approved|Lean verification failed/iu);
  }
});

test('go-v2.78: a sign-in that cannot record a re-review by its label is told before the review, new or saved, and before sending one', async (t) => {
  const f = await fixture(t, { judgeVerdict: 'stronger' });
  const { prior } = await passBeforeFidelity(f);
  const refused =
    /^This sign-in was made by an earlier version of ch, .* Run ch login, then ch verify again\. Nothing was started or sent\.$/u;
  f.options.rereviewLabels = false;
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
  assert.ok(
    f.shown.some((line) => refused.test(line)),
    f.shown.join('\n')
  );
  assert.deepEqual([f.startBodies.length, f.phases()], [0, []]);
  // One started under a newer sign-in and interrupted waits for such a sign-in again, then goes on.
  f.options.rereviewLabels = true;
  const { signal } = f.options;
  const controller = new AbortController();
  f.options.signal = AbortSignal.any([signal, controller.signal]);
  f.state.interruptReview = controller;
  await assert.rejects(f.run(f.index.attemptId, true), { name: 'AbortError' });
  f.options.signal = signal;
  assert.equal((await f.saved('start.json')).rereviewCandidate, prior.id);
  f.shown.length = 0;
  f.options.rereviewLabels = false;
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
  assert.ok(
    f.shown.some((line) => refused.test(line)),
    f.shown.join('\n')
  );
  assert.deepEqual(f.phases(), []);
  // Nor is a result only its label confirms sent from an older sign-in: it stays saved until a newer one sends it.
  f.options.rereviewLabels = true;
  f.state.checkpointRefusal = 'STORAGE_UNAVAILABLE';
  await f.run(f.index.attemptId, true).catch(() => undefined);
  assert.equal((await f.saved('delivery.json')).fidelity.label, 'stronger');
  // The service gives a repeated upload its first ID; this fixture a new one, which the kept manifest would not match.
  for (const name of await fs.readdir(f.state.lastDirectory))
    if (name.startsWith('manifest-')) await fs.rm(path.join(f.state.lastDirectory, name));
  const phases = f.phases();
  f.state.checkpointRefusal = null;
  f.shown.length = 0;
  f.options.rereviewLabels = false;
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
  assert.ok(
    f.shown.some((line) => refused.test(line)),
    f.shown.join('\n')
  );
  assert.equal(f.state.finishBodies.length, 0);
  f.options.rereviewLabels = true;
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual([f.startBodies.length, JSON.parse(f.state.finishBodies[0]!).status], [1, 'passed']);
  assert.deepEqual(f.phases(), phases, 'nothing is reviewed again');
});

test('a declined re-review never reads as a failed Lean check, and says the earlier check stands', async (t) => {
  for (const [options, cause] of [
    [
      { judgeVerdict: 'weaker' },
      'The back-translation judge found the statement weaker against the catalog problem; the statement review found it faithful.',
    ],
    [
      { fidelity: fidelity('faithful', 'The catalog bound is strict.') },
      'The statement review found the Lean statement faithful against the catalog problem, with issues in bounds and constants.',
    ],
    // The review alone would allow it; the judge is the one that did not.
    [
      {
        verdict: 'stronger',
        judgeVerdict: 'faithful',
        fidelity: {
          ...fidelity('stronger'),
          catalogClaim: { follows: true, note: 'It follows.' },
          checklist: { ...fidelity().checklist, hypotheses: { verdict: 'issue', reason: 'It drops one.' } },
        },
      },
      'The back-translation judge found the statement faithful against the catalog problem; the statement review found it stronger, with issues in hypotheses.',
    ],
  ] as const) {
    const f = await fixture(t, options as FixtureOptions);
    const { prior } = await passBeforeFidelity(f);
    assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
    const finish = JSON.parse(f.state.finishBodies[0]!);
    assert.deepEqual([finish.status, finish.cause], ['failed', cause]);
    assert.equal(finish.fidelity, undefined);
    const shown = f.shown.join('\n');
    assert.ok(shown.includes('The re-review did not confirm the statement · ' + cause), shown);
    assert.equal(f.shown.includes('Hypotheses: It drops one.'), cause.endsWith('in hypotheses.'), shown);
    assert.ok(
      f.shown.includes('Check ' + prior.id + ' keeps its Lean pass and its record. This re-review did not run Lean.'),
      shown
    );
    assert.doesNotMatch(shown, /Lean verification failed/u);
  }
});

test('go-v2.78: a re-review declined only because the two model checks had to agree is taken up again; any other decline is not', async (t) => {
  const seed = await fixture(t, {
    fidelity: { ...fidelity('stronger'), catalogClaim: { follows: true, note: 'It follows.' } },
  });
  const from = await passBeforeFidelity(seed);
  seed.budgetReplies.push('');
  assert.equal(await seed.run(seed.index.attemptId), EXIT.ok, seed.shown.join('\n'));
  const { review, backTranslation } = JSON.parse(seed.state.finishBodies[0]!);
  for (const [verdict, again, proved] of [
    ['faithful', true],
    ['weaker', false],
    // The checks agreed (or an earlier client went on with them) and its own proof failed: that is no such decline.
    ['stronger', false],
    ['faithful', false, true],
  ] as const) {
    const f = await fixture(t);
    const { prior } = await passBeforeFidelity(f);
    assert.equal(prior.statement!.typeSha256, from.prior.statement!.typeSha256);
    f.index.verified = [
      prior,
      {
        ...prior,
        id: fixtureId(86),
        checkedAt: '2026-12-23T00:00:00.000Z',
        status: 'failed',
        cause: 'The two checks differ.',
        rereviewedFrom: prior.id,
        review,
        backTranslation: { ...backTranslation, judge: { ...backTranslation.judge, verdict } },
        proofExecutions: proved ? prior.proofExecutions : [],
        checker: null,
      } as typeof prior,
    ];
    f.budgetReplies.push('');
    // Any other decline is followed by a full new check, which would need a Lean toolchain here.
    await (again ? f.run(f.index.attemptId) : f.run(f.index.attemptId).catch(() => undefined));
    const start = await f.saved('start.json');
    assert.equal(start.rereviewCandidate, again ? prior.id : undefined, f.shown.join('\n'));
    if (again) assert.equal(JSON.parse(f.state.finishBodies[0]!).status, 'passed');
  }
});

test('VF2: a back-translation judge that disagrees with the reviewer blocks the approval, with both on record', async (t) => {
  const f = await fixture(t, { judgeVerdict: 'weaker' });
  const { prior } = await passBeforeFidelity(f);
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
  const finish = JSON.parse(f.state.finishBodies[0]!);
  assert.equal(finish.status, 'failed');
  assert.equal(finish.rereviewedFrom, prior.id);
  assert.equal(finish.inheritedProof, undefined);
  assert.equal(finish.review.targetVerdict, 'faithful');
  assert.equal(finish.backTranslation.judge.verdict, 'weaker');
  assert.equal(finish.backTranslation.judge.reason, 'Synthetic judge of the back-translation.');
  assert.match(finish.cause, /judge found the statement weaker .* review found it faithful/);
  // Nothing is checkpointed, and the terminal says why.
  assert.equal(f.state.checkpointBodies.length, 0);
  assert.ok(
    f.shown.includes(
      'The judge found the statement weaker and the reviewer found it faithful, so this re-review does not confirm it.'
    ),
    f.shown.join('\n')
  );
});

test('verification refuses a local Lean source or path containing the active receipt before dispatch', async (t) => {
  for (const inPath of [false, true]) {
    const f = await fixture(t);
    const lean = path.join(f.resultsPath, 'lean');
    await fs.mkdir(lean, { mode: 0o700 });
    const file = inPath ? f.options.receipt + '.lean' : 'Local.lean';
    await fs.writeFile(path.join(lean, file), inPath ? '-- a Lean comment\n' : '-- ' + f.options.receipt + '\n');
    assert.equal(await f.run(f.index.attemptId), EXIT.setup);
    assert.match(f.shown.join('\n'), /Verification evidence contains credentials or private material/);
    assert.ok(!f.shown.join('\n').includes(f.options.receipt));
    assert.equal(f.startBodies.length, 0);
    assert.deepEqual(f.phases(), []);
  }
});

test('the verification controller refuses an unsupported host before an estimate', async (t) => {
  const f = await fixture(t);
  f.options.host = { platform: 'darwin', arch: 'x64' };
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup);
  assert.match(f.shown.join('\n'), /Linux/);
  assert.equal(f.startBodies.length, 0);
  assert.deepEqual(f.phases(), []);
});

test('the public evidence check inspects decoded diagnostics of retained proof rounds', () => {
  const protectedText = 'synthetic protected diagnostic';
  const check = publicationTextCheck(publicationScanner({ privateTexts: [protectedText], privateFileSha256: [] }));
  const phase = 'evidence/phase-' + fixtureId(27) + '.json';
  for (const field of ['checked', 'rejectedInventory']) {
    const record = (message: string) =>
      Buffer.from(
        JSON.stringify({
          [field]: { files: [{ base64: Buffer.from(message).toString('base64') }] },
        })
      );
    assert.throws(() => checkVerificationEvidencePrivacy(phase, record(protectedText), check), /private material/);
    assert.doesNotThrow(() => checkVerificationEvidencePrivacy(phase, record('public diagnostic'), check));
  }
});

test('the statement spike refuses a pending legacy forecast before any provider dispatch', async (t) => {
  const f = await legacyFixture(t);
  f.options.verificationStatementSpike = true;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.join('\n'), /requires a fresh verification/);
  assert.deepEqual(f.phases(), []);
  assert.equal(f.startBodies.length, 0);
});

test('the statement spike recovers a lost pre-dispatch start but rejects an uncertain journal', async (t) => {
  const f = await fixture(t);
  f.options.verificationStatementSpike = true;
  f.state.failStartOnce = true;
  await assert.rejects(f.run('CH-40', true), /Synthetic lost start acknowledgment/);
  assert.deepEqual(f.phases(), []);
  const start = await f.saved('start.json');
  const marker = path.join(f.state.lastDirectory, 'statement-provider-start.json');
  await fs.writeFile(marker, JSON.stringify({ executionId: fixtureId(95) }), { mode: 0o600 });
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.equal(f.startBodies.length, 1);
  await fs.unlink(marker);
  const orphan = await fs.mkdtemp(path.join(f.root, 'verify-'));
  const orphanMarker = path.join(orphan, 'statement-dispatch.json');
  await fs.writeFile(orphanMarker, '{}', { mode: 0o600 });
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.equal(f.startBodies.length, 1);
  assert.deepEqual(f.phases(), []);
  // The empty directory left before a start write is safe to pass.
  await fs.unlink(orphanMarker);
  const closed = path.join(f.state.lastDirectory, 'closed.json');
  for (const reason of ['statement returned no usable output', 'participant started a separate run', 'declined']) {
    await fs.writeFile(closed, JSON.stringify({ reason }), { mode: 0o600 });
    assert.equal(await f.run('CH-40', true), EXIT.setup);
    assert.equal(f.startBodies.length, 1);
  }
  await fs.unlink(closed);
  const input = path.join(f.state.lastDirectory, 'lead.lean');
  await fs.writeFile(input, 'synthetic preflight input', { mode: 0o600 });
  const staging = path.join(f.state.lastDirectory, stagingPrefix('lead.lean') + randomUUID() + '.tmp');
  await fs.link(input, staging);
  let installAttempts = 0;
  f.options.toolchain = async () => {
    installAttempts++;
    if (installAttempts === 1) throw new Error('Synthetic toolchain setup failure before statement dispatch');
    return null;
  };
  await assert.rejects(f.run('CH-40', true), /Synthetic toolchain setup failure/);
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  await assert.rejects(fs.lstat(staging), { code: 'ENOENT' });
  assert.equal(installAttempts, 2);
  assert.deepEqual(f.phases(), []);
  assert.equal(f.startBodies.length, 2);
  assert.equal((f.startBodies[1] as typeof start).idempotencyKey, start.idempotencyKey);
});

test('an unusable zero-cost statement reaches history and its terminal spike cannot dispatch again', {
  skip: !toolchainRoot,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  f.options.verificationStatementSpike = true;
  const executor = f.options.executor;
  f.options.executor = (...args) => {
    const original = executor(...args);
    return {
      ...original,
      async dispatchLaunch(...dispatch) {
        const outcome = await original.dispatchLaunch(...dispatch);
        return { ...outcome, research: null };
      },
    };
  };
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const check = f.state.selected.verified?.[0];
  assert.equal(check?.status, 'incomplete');
  assert.equal(check?.statementExecution?.spendMicrousd, 0);
  const saved = await f.saved('delivery.json');
  assert.ok(
    saved.files.some(
      (file: { relativePath: string }) =>
        file.relativePath === 'evidence/phase-' + check?.statementExecution?.executionId + '.json'
    )
  );
  assert.ok(await f.saved('published.json'));
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.at(-1)!, /requires a fresh verification/);
  await fs.rename(
    path.join(f.state.lastDirectory, 'published.json'),
    path.join(f.state.lastDirectory, 'retained-publication.json')
  );
  await fs.writeFile(
    path.join(f.state.lastDirectory, 'closed.json'),
    JSON.stringify({ reason: 'participant started a separate run' }),
    { mode: 0o600 }
  );
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual(f.phases(), ['verify_statement']);
  await fs.unlink(path.join(f.state.lastDirectory, 'start.json'));
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual(f.phases(), ['verify_statement']);
  assert.equal(f.startBodies.length, 1);
});

test('pausing below the first reserve keeps consent without offering empty work for publication', async (t) => {
  const f = apiKeyReview(await fixture(t));
  f.budgetReplies.push('0.10');
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.match(f.shown.join('\n'), /paused before any phase ran/);
  assert.equal((await f.saved('consent.json')).capMicrousd, 100000);
  await assert.rejects(f.saved('cap-pause.json'), { code: 'ENOENT' });
  await f.run('CH-40');
  assert.ok(!f.prompts.some((prompt) => prompt.includes('Publish the saved work')));
  f.shown.length = 0;
  await f.run('CH-40', true);
  assert.ok(!f.shown.some((line) => /comparable check|Observed spend/.test(line)));
  assert.deepEqual(f.phases(), []);
});

test('a cancelled submitted phase at zero spend is delivered once with its measured timing', async (t) => {
  const f = await legacyFixture(t);
  const executor = f.options.executor;
  const abort = new AbortController();
  f.options.executor = (...args) => {
    const original = executor(...args);
    return {
      ...original,
      async dispatchLaunch(...dispatch) {
        const outcome = await original.dispatchLaunch(...dispatch);
        abort.abort();
        return { ...outcome, state: 'interrupted', failure: 'cancelled', research: null };
      },
    };
  };
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: abort.signal }),
    { name: 'AbortError' }
  );
  const pending = await f.saved('delivery.json');
  assert.equal(pending.estimate.spendMicrousd, 0);
  assert.ok(Number.isInteger(pending.estimate.elapsedMs));
  assert.ok(
    pending.files.some(
      (f: { relativePath: string }) => f.relativePath === 'evidence/phase-' + pending.estimate.executionId + '.json'
    )
  );
  assert.equal(await f.run('CH-40', true), EXIT.ok);
  assert.equal(f.state.selected.verified?.[0]?.estimate?.executionId, pending.estimate.executionId);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('a dispatch error without an outcome keeps provider time and spend unknown', async (t) => {
  const f = await legacyFixture(t);
  const original = f.options.executor;
  f.options.executor = (...args) => ({
    ...original(...args),
    dispatchLaunch: async () => {
      throw new Error('Synthetic dispatch acknowledgement lost.');
    },
  });
  await f.run('CH-40', true);
  const { receipt } = await f.saved('estimate-receipt.json');
  assert.deepEqual([receipt.elapsedMs, receipt.spendMicrousd], [null, null]);
});

test('verification retries a transient storage response with the same idempotent request', async (t) => {
  const f = await legacyFixture(t, { retryWindowMs: 3000 });
  f.state.startOutages = 1;
  f.state.rejectEstimateBeforeDispatch = true;
  assert.equal(await f.run('CH-40', true), EXIT.connectivity);
  assert.equal(f.startBodies.length, 2);
  assert.deepEqual(f.startBodies[0], f.startBodies[1]);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('an outage during delivery retains the paid result and an exact retry completes it on continue', async (t) => {
  const f = await legacyFixture(t, { retryWindowMs: 400 });
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 40_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.finishOutages = Infinity;
  await assert.rejects(f.run('CH-40', true), { code: 'STORAGE_UNAVAILABLE' });
  const saved = await f.saved('delivery.json');
  assert.equal(saved.spendMicrousd, 40_000);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.ok(f.state.finishBodies.length >= 2);
  f.state.finishOutages = 1;
  const before = f.state.finishBodies.length;
  await f.run('CH-40', true);
  assert.ok(await f.saved('published.json'));
  assert.equal(f.state.finishBodies.length, before + 2);
  assert.equal(new Set(f.state.finishBodies).size, 1);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('continuing checks a proof captured during a storage outage without dispatching again or guessing spend', {
  skip: !toolchainRoot,
  timeout: 210_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const directory = f.state.lastDirectory;
  const saved = (name: string) => fs.readFile(path.join(directory, 'proof-1', name), 'utf8').then(JSON.parse);
  delete f.options.onStatementCheckpoint;
  const executor = f.options.executor;
  let dispatches = 0;
  f.options.executor = (...args) => {
    const original = executor(...args);
    return {
      ...original,
      async dispatchLaunch(prepared, ...rest) {
        const { request, directory } = prepared;
        if (request.task.launch.outputRole !== 'formalize') return original.dispatchLaunch(prepared, ...rest);
        dispatches++;
        const saved = path.join(directory, 'computation', 'files');
        await fs.mkdir(saved, { recursive: true, mode: 0o700 });
        const files = [];
        for (const [name, text] of [
          ['Main.lean', source.replace('by sorry', 'by rfl')],
          [
            'Verification.lean',
            'module\nimport Main\ntheorem restatement (n : Nat) : n = n := exactClaim n\ntheorem nonvacuity : ∃ _n : Nat, True := ⟨0, trivial⟩\n',
          ],
        ] as const) {
          await fs.writeFile(path.join(saved, name), text, { mode: 0o600 });
          files.push({ path: name, sha256: verificationSha256(text), byteLength: Buffer.byteLength(text) });
        }
        const record = JSON.stringify({
          format: 'coldharvest-computation-record-v1',
          files,
          commands: [],
          omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
          omittedCommands: 0,
        });
        await fs.writeFile(path.join(directory, 'computation.json'), record, { mode: 0o600 });
        return {
          identity: {
            executionId: request.executionId,
            taskId: request.task.id,
            sessionId: null,
            requestId: null,
            requestedModel: request.task.model.modelId,
            requestedEffort: request.task.model.effort,
            effectiveModel: null,
            effectiveEffort: null,
          },
          state: 'unknown',
          failure: 'storage',
          research: null,
          directory,
          observedTools: [],
          usage: null,
          computation: { recordSha256: verificationSha256(record) },
        };
      },
    };
  };
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.join('\n'), /proof capture was saved/);
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  const checked = await saved('checked.json');
  assert.equal(checked.status, 'passed', JSON.stringify(checked.cause));
  assert.equal((await saved('proof-receipt.json')).receipt.spendMicrousd, null);
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.match(f.prompts.at(-1)!, /separate verification with your current provider settings\?$/);
  assert.deepEqual(await saved('checked.json'), checked);
  assert.equal(dispatches, 1);
});

test('V1 (CH-119): rerunning a verify whose returned proof had only a minimum spend checks the saved files, with no new dispatch', {
  skip: !toolchainRoot,
  timeout: 210_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const directory = f.state.lastDirectory;
  delete f.options.onStatementCheckpoint;
  const executor = f.options.executor;
  let dispatches = 0;
  let outcome: Awaited<ReturnType<ReturnType<Options['executor']>['dispatchLaunch']>> | null = null;
  f.options.executor = (...args) => {
    const original = executor(...args);
    return {
      ...original,
      async prepareLaunch(...rest) {
        const fake = await original.prepareLaunch(...rest);
        const { request } = fake;
        // The acknowledged input a native adapter saves, which a resumed run restores the request from.
        const prepared = {
          ...fake,
          input: canonicalTransportJson({
            adapter: request.task.model.provider === 'openai' ? 'codex-app-server' : 'claude-print',
            model: request.task.model.modelId,
            effort: request.task.model.effort,
            profile: request.task.profile,
            system: request.system,
            user: request.user,
          }),
        };
        await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared), {
          mode: 0o600,
        });
        return prepared;
      },
      async dispatchLaunch(prepared, ...rest) {
        const { request, directory } = prepared;
        if (request.task.launch.outputRole !== 'formalize') return original.dispatchLaunch(prepared, ...rest);
        dispatches++;
        const saved = path.join(directory, 'computation', 'files');
        await fs.mkdir(saved, { recursive: true, mode: 0o700 });
        const files = [];
        for (const [name, text] of [
          ['Main.lean', source.replace('by sorry', 'by rfl')],
          [
            'Verification.lean',
            'module\nimport Main\ntheorem restatement (n : Nat) : n = n := exactClaim n\ntheorem nonvacuity : ∃ _n : Nat, True := ⟨0, trivial⟩\n',
          ],
        ] as const) {
          await fs.writeFile(path.join(saved, name), text, { mode: 0o600 });
          files.push({ path: name, sha256: verificationSha256(text), byteLength: Buffer.byteLength(text) });
        }
        const record = JSON.stringify({
          format: 'coldharvest-computation-record-v1',
          files,
          commands: [],
          omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
          omittedCommands: 0,
        });
        await fs.writeFile(path.join(directory, 'computation.json'), record, { mode: 0o600 });
        // Returned with an accepted proof, but (as an earlier client saw CH-119's attempt) no settled usage yet.
        outcome = {
          identity: {
            executionId: request.executionId,
            taskId: request.task.id,
            sessionId: null,
            requestId: null,
            requestedModel: request.task.model.modelId,
            requestedEffort: request.task.model.effort,
            effectiveModel: null,
            effectiveEffort: null,
          },
          state: 'returned',
          failure: null,
          research: {
            role: 'formalize',
            output: { kind: 'formalize', summary: 'Both files compile.', files: ['Main.lean', 'Verification.lean'] },
          },
          directory,
          observedTools: [],
          usage: null,
          computation: { recordSha256: verificationSha256(record) },
        } as unknown as typeof outcome;
        return outcome!;
      },
      async recoverLaunch(prepared) {
        if (prepared.request.task.launch.outputRole !== 'formalize') return original.recoverLaunch(prepared);
        assert.ok(outcome);
        // The usage the capture yields: every response priced, gaps the client cannot bound.
        await writeUsageReport(prepared.directory, {
          accounting: 'lower_bound',
          lowerBound: true,
          reasons: ['compaction_usage_unverified', 'attempts_without_usage', 'aggregate_exceeds_responses'],
          estimateMicrousd: {
            ordinaryInput: 100,
            cacheRead: 0,
            cacheWrite: { low: 0, high: 0 },
            output: 900,
            total: { low: 1_000, high: 1_000 },
          },
        });
        return outcome;
      },
    };
  };
  // The first run saves the returned proof with its spend unknown, as the earlier client did.
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.join('\n'), /Provider spend is unavailable/);
  const receipt = JSON.parse(await fs.readFile(path.join(directory, 'proof-1', 'proof-receipt.json'), 'utf8'));
  assert.equal(receipt.receipt.spendMicrousd, null);
  // The rerun settles that minimum, checks the saved files with Lean and publishes, without a second dispatch.
  const shown = f.shown.length;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const checked = JSON.parse(await fs.readFile(path.join(directory, 'proof-1', 'checked.json'), 'utf8'));
  assert.equal(checked.status, 'passed', JSON.stringify(checked.cause));
  const recovered = JSON.parse(await fs.readFile(path.join(directory, 'proof-1', 'proof-recovered.json'), 'utf8'));
  assert.deepEqual([recovered.receipt.spendMicrousd, recovered.spendMinimum], [1_000, true]);
  assert.equal(dispatches, 1);
  const check = f.state.selected.verified?.at(-1);
  assert.equal(check?.status, 'passed');
  assert.ok(check.spendMicrousd! >= 1_000);
  // #179 W8l: on a subscription the terminal shows no amount, so no minimum label; the saved check keeps it (above).
  assert.doesNotMatch(f.shown.slice(shown).join('\n'), /\$\d|a minimum/);
});

const memoryStop = 'The Lean build ran out of memory on this machine: a local resource limit, not a proof problem.';

/**
 * #179 W8o: CH-40 whose first proof round's build ran out of a real memory scope. Only the proof's build is held to a
 * scope far below what Lean needs; a drafted statement's build is not scoped. Each proof round returns a different
 * passing proof, and its spend is measured.
 */
async function memoryStoppedRound(t: TestContext) {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  delete f.options.onStatementCheckpoint;
  const create = f.options.executor;
  const counted = { dispatches: 0 };
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        const { request, directory } = prepared;
        if (request.task.launch.outputRole !== 'formalize') return native.dispatchLaunch(prepared, ...rest);
        counted.dispatches++;
        await writeUsageReport(directory, {
          estimateMicrousd: {
            ordinaryInput: 100,
            cacheRead: 0,
            cacheWrite: { low: 0, high: 0 },
            output: 0,
            total: { low: 100, high: 100 },
          },
        });
        const saved = path.join(directory, 'computation', 'files');
        await fs.mkdir(saved, { recursive: true, mode: 0o700 });
        const files = [];
        for (const [name, text] of [
          ['Main.lean', source.replace('by sorry', counted.dispatches === 1 ? 'by rfl' : 'by exact rfl')],
          [
            'Verification.lean',
            'module\nimport Main\ntheorem restatement (n : Nat) : n = n := exactClaim n\ntheorem nonvacuity : ∃ _n : Nat, True := ⟨0, trivial⟩\n',
          ],
        ] as const) {
          await fs.writeFile(path.join(saved, name), text, { mode: 0o600 });
          files.push({ path: name, sha256: verificationSha256(text), byteLength: Buffer.byteLength(text) });
        }
        const record = JSON.stringify({
          format: 'coldharvest-computation-record-v1',
          files,
          commands: [],
          omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
          omittedCommands: 0,
        });
        await fs.writeFile(path.join(directory, 'computation.json'), record, { mode: 0o600 });
        return {
          identity: {
            executionId: request.executionId,
            taskId: request.task.id,
            sessionId: null,
            requestId: null,
            requestedModel: request.task.model.modelId,
            requestedEffort: request.task.model.effort,
            effectiveModel: null,
            effectiveEffort: null,
          },
          state: 'returned',
          failure: null,
          research: {
            role: 'formalize',
            output: { kind: 'formalize', summary: 'Both files compile.', files: ['Main.lean', 'Verification.lean'] },
          },
          directory,
          observedTools: [],
          usage: null,
          computation: { recordSha256: verificationSha256(record) },
        } as never;
      },
    };
  };
  const memory = verificationBuildScope.memoryBytes;
  const restore = () => {
    verificationBuildScope.memoryBytes = memory;
  };
  t.after(restore);
  verificationBuildScope.memoryBytes = 32 * 1024 ** 2;
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  // The last phase prepared was the proof round's: the verification's own directory is the one above it.
  const last = f.state.lastDirectory;
  assert.match(path.basename(last), /^proof-1$/);
  return { f, directory: path.dirname(last), counted, restore };
}

const recheckLine =
  /Proof attempt 1 stopped on this machine’s Lean checker limits, not on the proof\. Checking its saved files again\./;

test('#179 W8o: a proof build stopped on this machine’s memory pauses with its files saved; verify again checks them once, with no new dispatch', {
  skip: !toolchainRoot || process.platform !== 'linux',
  timeout: 300_000,
}, async (t) => {
  if (!(await memoryScopeAvailable())) return t.skip('No systemd user manager can start a memory scope here.');
  const { f, directory, counted, restore } = await memoryStoppedRound(t);
  assert.ok(
    f.shown.join('\n').includes(memoryStop + ' Run verify again to check the saved proof again.'),
    f.shown.join('\n')
  );
  const verdictFile = path.join(directory, 'proof-1', 'checked.json');
  const verdict = JSON.parse(await fs.readFile(verdictFile, 'utf8'));
  assert.deepEqual([verdict.status, verdict.cause], ['incomplete', memoryStop]);
  // Paused, not delivered, and no next round was prepared for the model.
  await assert.rejects(fs.stat(path.join(directory, 'delivery.json')));
  await assert.rejects(fs.stat(path.join(directory, 'proof-2')));
  assert.equal(counted.dispatches, 1);
  // With the build's own memory back, verify checks the saved files once and delivers the passing check.
  restore();
  const shown = f.shown.length;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.match(f.shown.slice(shown).join('\n'), recheckLine);
  const rechecked = JSON.parse(
    await fs.readFile(path.join(directory, 'proof-1', 'checker-limits-recheck', 'checked.json'), 'utf8')
  );
  assert.equal(rechecked.status, 'passed', JSON.stringify(rechecked.cause));
  // The first verdict stays as it was.
  assert.equal(JSON.parse(await fs.readFile(verdictFile, 'utf8')).cause, memoryStop);
  assert.equal(counted.dispatches, 1);
  assert.equal(f.state.selected.verified?.at(-1)?.status, 'passed');
});

test('#179 W8o: a proof round an earlier client stopped at the 5-minute build limit is checked again from its saved files, with no new dispatch', {
  skip: !toolchainRoot || process.platform !== 'linux',
  timeout: 300_000,
}, async (t) => {
  if (!(await memoryScopeAvailable())) return t.skip('No systemd user manager can start a memory scope here.');
  const { f, directory, counted, restore } = await memoryStoppedRound(t);
  restore();
  // As an earlier client saved CH-55352's proof attempt 4: the build stopped at the earlier 5 minutes.
  const verdictFile = path.join(directory, 'proof-1', 'checked.json');
  const verdict = JSON.parse(await fs.readFile(verdictFile, 'utf8'));
  const earlier = {
    ...verdict,
    cause: 'Lean build timeout.',
    checker: {
      ...verdict.checker,
      build: { ...verdict.checker.build, outcome: 'timeout', exitCode: null, stdout: '', stderr: '' },
      elapsedMs: 300_276,
    },
  };
  await fs.writeFile(verdictFile, JSON.stringify(earlier), { mode: 0o600 });
  const shown = f.shown.length;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.match(f.shown.slice(shown).join('\n'), recheckLine);
  const rechecked = JSON.parse(
    await fs.readFile(path.join(directory, 'proof-1', 'checker-limits-recheck', 'checked.json'), 'utf8')
  );
  assert.equal(rechecked.status, 'passed', JSON.stringify(rechecked.cause));
  assert.equal(JSON.parse(await fs.readFile(verdictFile, 'utf8')).cause, 'Lean build timeout.');
  assert.equal(counted.dispatches, 1);
  assert.equal(f.state.selected.verified?.at(-1)?.status, 'passed');
});

test('#179 W8o: a recheck that stops on the checker’s limits again leaves the next proof round to the model', {
  skip: !toolchainRoot || process.platform !== 'linux',
  timeout: 420_000,
}, async (t) => {
  if (!(await memoryScopeAvailable())) return t.skip('No systemd user manager can start a memory scope here.');
  const { f, directory, counted, restore } = await memoryStoppedRound(t);
  // The machine is no different: the recheck stops the same way, and the model writes the next round, whose own
  // build then stops on the same limit and pauses.
  let shown = f.shown.length;
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.match(f.shown.slice(shown).join('\n'), recheckLine);
  const rechecked = JSON.parse(
    await fs.readFile(path.join(directory, 'proof-1', 'checker-limits-recheck', 'checked.json'), 'utf8')
  );
  assert.deepEqual([rechecked.status, rechecked.cause], ['incomplete', memoryStop]);
  assert.equal(counted.dispatches, 2);
  const second = JSON.parse(await fs.readFile(path.join(directory, 'proof-2', 'checked.json'), 'utf8'));
  assert.deepEqual([second.status, second.cause], ['incomplete', memoryStop]);
  // With the memory back, round 1's final recheck stays as it was, and round 2's saved files are checked again.
  restore();
  shown = f.shown.length;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const text = f.shown.slice(shown).join('\n');
  assert.doesNotMatch(text, recheckLine);
  assert.match(
    text,
    /Proof attempt 2 stopped on this machine’s Lean checker limits, not on the proof\. Checking its saved files again\./
  );
  const passed = JSON.parse(
    await fs.readFile(path.join(directory, 'proof-2', 'checker-limits-recheck', 'checked.json'), 'utf8')
  );
  assert.equal(passed.status, 'passed', JSON.stringify(passed.cause));
  assert.equal(counted.dispatches, 2);
  assert.equal(f.state.selected.verified?.at(-1)?.status, 'passed');
});

test('#179 W8i: a proof round finds the result’s own files staged in .result/, listed with their digests', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { formalizer: 'anthropic', toolchain });
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const saved = f.state.lastDirectory;
  delete f.options.onStatementCheckpoint;
  // CH-55352: the solve's data files exist only in its public research snapshot.
  const { service } = f.options;
  const call = service.call.bind(service);
  const content = service.getContent.bind(service);
  const objects = new Map<string, Buffer>();
  const ref = (id: number, bytes: Buffer) => {
    const artifact = { id: fixtureId(id), sha256: verificationSha256(bytes), byteLength: bytes.length };
    objects.set(artifact.id, bytes);
    return artifact;
  };
  const verifyPy = Buffer.from('import json\nprint(len(json.load(open("small.json"))))\n');
  const small = Buffer.from('[1, 2, 3]\n');
  const entries = [
    { relativePath: '.coldharvest/solve.json', artifact: ref(91, Buffer.from('{}')) },
    { relativePath: 'files/solve-1/small.json', artifact: ref(92, small) },
    { relativePath: 'files/solve-1/verify.py', artifact: ref(93, verifyPy) },
  ];
  const manifest = ref(94, Buffer.from(JSON.stringify({ entries })));
  const task = {
    id: fixtureId(81),
    role: 'critique',
    runId: fixtureId(8),
    targetVersionId: f.index.problem.targetVersionId,
  };
  const solve = { id: f.context.claim.resultRevisionId };
  service.call = (async (...args: Parameters<typeof call>) => {
    switch (args[0]) {
      case 'getWorkflow':
        return { workflow: { id: f.index.attemptId, runId: task.runId, results: [solve], tasks: [task] } };
      case 'getTask':
        return {
          task: {
            ...task,
            workflowId: f.index.attemptId,
            profile: { role: 'critique' },
            critiqueTarget: { resultId: solve.id, snapshotId: fixtureId(82) },
          },
        };
      case 'getSnapshot':
        return { manifest };
      default:
        return call(...args);
    }
  }) as typeof call;
  service.getContent = async (query, receipt, signal) => {
    const bytes = objects.get(query.params.artifactId);
    if (!bytes) return content(query, receipt, signal);
    const offset = Number(query.query.offset);
    return bytes.subarray(offset, offset + Number(query.query.bytes));
  };
  const executor = f.options.executor;
  let staged: unknown;
  f.options.executor = (...args) => {
    const original = executor(...args);
    if (args[4]) staged = args[4];
    return {
      ...original,
      async dispatchLaunch(prepared, ...rest) {
        if (prepared.request.task.launch.outputRole === 'formalize')
          throw new Error('Synthetic interruption without final usage.');
        return original.dispatchLaunch(prepared, ...rest);
      },
    };
  };
  assert.equal(await f.run('CH-40'), EXIT.setup);
  // The executor stages the copies; hidden harness records are left out.
  assert.deepEqual(
    (staged as { relativePath: string; bytes: Buffer }[]).map(({ relativePath, bytes }) => [
      relativePath,
      bytes.toString(),
    ]),
    [
      ['files/solve-1/small.json', small.toString()],
      ['files/solve-1/verify.py', verifyPy.toString()],
    ]
  );
  const proofRequest = f.requests.find(({ task }) => task.launch.outputRole === 'formalize');
  assert.ok(proofRequest);
  const input = JSON.parse(/Task input \(JSON\):\n(.+)$/u.exec(proofRequest.user)![1]!);
  assert.deepEqual(input.resultFiles, {
    directory: '.result',
    files: [
      { relativePath: 'files/solve-1/small.json', sha256: verificationSha256(small), byteLength: small.length },
      { relativePath: 'files/solve-1/verify.py', sha256: verificationSha256(verifyPy), byteLength: verifyPy.length },
    ],
  });
  assert.match(proofRequest.system, /produced files are staged as copies in \.result\//u);
  assert.ok(await fs.stat(path.join(saved, 'result-files.json')));
});

test('an unresolved proof offers a separate verification under the current provider', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { formalizer: 'anthropic', toolchain });
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const saved = f.state.lastDirectory;
  assert.ok(await fs.stat(path.join(saved, 'approval.json')));
  delete f.options.onStatementCheckpoint;
  const executor = f.options.executor;
  const proofProviders: string[] = [];
  f.options.executor = (...args) => {
    const original = executor(...args);
    return {
      ...original,
      async dispatchLaunch(prepared, ...rest) {
        if (prepared.request.task.launch.outputRole === 'formalize') {
          proofProviders.push(prepared.request.task.model.provider);
          throw new Error('Synthetic interruption without final usage.');
        }
        return original.dispatchLaunch(prepared, ...rest);
      },
    };
  };
  const freshProofPrompts = f.prompts.length;
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.equal(f.prompts.slice(freshProofPrompts).length, 1);
  assert.equal(f.prompts.at(-1), 'Continue the saved verification of CH-40?');
  assert.match(
    f.shown.join('\n'),
    /Verification saved after the back-translation judge\nContinuing keeps the original providers/
  );
  assert.match(f.shown.join('\n'), /Provider spend is unavailable\. Run verify again to read this attempt’s spend/);
  assert.deepEqual(proofProviders, ['anthropic']);
  const proofRequest = f.requests.find(({ task }) => task.launch.outputRole === 'formalize');
  assert.match(proofRequest?.system ?? '', /∃ n : Nat, ∃ _h : 1 ≤ n, True/u);
  // CH-55352: the proof prompt states the evidence limits of the profile it runs under.
  assert.match(
    proofRequest?.system ?? '',
    / The final check receives a Lean file only up to 4 MiB, and at most 256 Lean files and 16 MiB in all: split generated data, such as a large certificate, into modules within those limits\./u
  );
  const oldReceipt = path.join(saved, 'proof-1', 'proof-receipt.json');
  const originalReceipt = await fs.readFile(oldReceipt, 'utf8');
  assert.equal(JSON.parse(originalReceipt).receipt.spendMicrousd, null);

  f.options.defaultProvider = 'openai';
  f.state.lanes = lanesFor('openai', false);
  f.confirmReplies.push(false);
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.match(
    f.shown.join('\n'),
    /Verification saved after the back-translation judge\nContinuing keeps the original providers/
  );
  assert.match(f.shown.join('\n'), /saved proof dispatch still has no final usage receipt/);
  assert.match(f.prompts.at(-1)!, /separate verification with your current provider settings\?$/);
  await assert.rejects(fs.stat(path.join(saved, 'closed.json')), { code: 'ENOENT' });
  assert.equal(f.startBodies.length, 1);

  const promptCount = f.prompts.length;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.equal(f.prompts.length, promptCount);
  assert.equal(f.startBodies.length, 1);

  const routes = f.options.routes;
  f.options.routes = routes.filter(({ provider }) => provider === 'anthropic');
  f.confirmReplies.push(true);
  assert.equal(await f.run('CH-40'), EXIT.setup);
  await assert.rejects(fs.stat(path.join(saved, 'closed.json')), { code: 'ENOENT' });
  assert.equal(f.startBodies.length, 1);
  f.options.routes = routes;

  f.confirmReplies.push(true);
  f.budgetReplies.push(null);
  assert.equal(await f.run('CH-40'), EXIT.ok);
  const next = f.state.lastDirectory;
  assert.notEqual(next, saved);
  assert.equal((await f.saved('scope.json')).draft.lanes.proof.profile.model.provider, 'openai');
  assert.equal(f.startBodies.length, 2);
  assert.notDeepEqual(f.startBodies[0], f.startBodies[1]);
  assert.deepEqual(proofProviders, ['anthropic']);
  assert.equal(await fs.readFile(oldReceipt, 'utf8'), originalReceipt);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(saved, 'closed.json'), 'utf8')).reason,
    'participant started a separate run'
  );
  assert.match(f.prompts.at(-1)!, /Start Lean verification\?/);
});

// go-v2.66: the service freezes the start's hint into the check's context unchanged; any other context is refused.
test('go-v2.66: a check whose frozen context lacks the given hint, or has one never given, is refused', async (t) => {
  const hint = { text: 'Induct on n.', file: null };
  for (const [frozen, given] of [
    [undefined, hint],
    [hint, undefined],
    [{ text: 'Another idea.', file: null }, hint],
  ] as const) {
    const f = await fixture(t, frozen ? { proofHint: frozen } : {});
    f.options.toolchain = async () => null;
    f.options.proofHints = true;
    await assert.rejects(
      runVerificationCommand({ selector: 'CH-40', yes: true, ...(given && { hint: given }) }, f.options),
      { code: 'INVALID_RESPONSE' }
    );
  }
});

test('go-v2.66: verify --hint starts the check with it; the statement phases never read it; another hint never continues a saved check', async (t) => {
  const hint = { text: 'Induct on n.', file: null };
  const f = await fixture(t, { proofHint: hint });
  // Stop at the toolchain question: the statement and its review run, and the check stays saved and unfinished.
  f.options.toolchain = async () => null;
  // A sign-in from before go-v2.66 cannot record a hinted check: nothing is started.
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, hint }, f.options), EXIT.setup);
  assert.equal(
    f.shown.at(-1),
    'This sign-in was made by an earlier version of ch, which cannot record a check with a hint. Run ch login, then ch verify again. Nothing was started.'
  );
  assert.deepEqual(f.startBodies, []);
  f.options.proofHints = true;
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true, hint }, f.options),
    EXIT.ok,
    f.shown.join('\n')
  );
  assert.deepEqual((f.startBodies.at(-1) as { hint?: unknown } | undefined)?.hint, hint);
  assert.match(f.shown.join('\n'), /Hint: text · published with the check; only the proof rounds read it/);
  // The saved check (the phase call below moves the fixture's last directory).
  const saved = f.state.lastDirectory;
  // A phase other than the proof is given the context without the hint (the contract refuses it there).
  assert.equal(f.context.proofHint?.text, 'Induct on n.');
  const typeSha256 = await verificationTypeDigest('True');
  const judged = await runVerificationPhase(
    {
      phase: 'backjudge',
      context: f.context,
      statement: {
        declaration: 'main',
        relativePath: 'Main.lean',
        elaboratedType: 'True',
        typeSha256,
        source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
        origin: { kind: 'written' as const },
      },
      translation: 'Synthetic back-translation of the Lean type.',
    },
    backTranslationLanes(f.lanes.review as never).judge,
    {},
    {
      directory: await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-')),
      executor: f.options.executor,
      checkId: fixtureId(9),
      contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
      targetVersionId: f.context.attempt.problem.targetVersionId,
      remainingMicrousd: 10_000_000,
      signal: t.signal,
    }
  );
  assert.equal(judged.failure, null);
  const sent = f.requests.at(-1)!;
  assert.equal(sent.task.launch.outputRole, 'verify_backjudge');
  assert.doesNotMatch(sent.user, /proofHint|Induct on n/);
  assert.doesNotMatch(sent.system, /provided hint/);
  // The same hint continues the saved check; another one, or --yes, never does.
  const starts = f.startBodies.length;
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true, hint: { text: 'Use strong induction.', file: null } },
      f.options
    ),
    EXIT.setup
  );
  assert.equal(
    f.shown.at(-1),
    'A saved verification of CH-40 has not finished. Nothing was started. To continue it, run ch verify CH-40 without --hint. To set it aside and start a new check with this hint, run ch verify CH-40 with the same hint in an interactive terminal, without --yes.'
  );
  assert.equal(f.startBodies.length, starts);
  await assert.rejects(fs.stat(path.join(saved, 'closed.json')), { code: 'ENOENT' });
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true, hint }, f.options),
    EXIT.ok,
    f.shown.join('\n')
  );
  assert.equal(f.startBodies.length, starts);
});

test('owner 2026-12-20: earlier checks are the verified problem’s own, by any model; the estimate is what this machine knows', async (t) => {
  const f = await fixture(t, { formalizer: 'anthropic' });
  f.budgetReplies.push(null);
  const model = f.lanes.proof.profile.model;
  const check = (id: number, status: string, formalizer: unknown) =>
    ({
      id: fixtureId(id),
      status,
      targetId: f.index.problem.targetId,
      resultRevisionId: f.index.eligibleResultId,
      formalizer,
      checkedAt: fixtureTime,
      spendMicrousd: null,
      toolchain: null,
      cause: null,
      proofExecutions: [],
    }) as unknown as NonNullable<NoveltyIndexEntry['verified']>[number];
  const other = { ...model, modelId: 'another-formalizer' };
  // This problem: checks by another model, one by this model (unknown spend, no toolchain pins, which are no longer
  // said), and a supplied proof's.
  f.state.selected = {
    ...f.state.selected,
    verified: [
      check(61, 'passed', other),
      check(62, 'failed', model),
      check(63, 'failed', null),
      check(64, 'incomplete', other),
    ],
  };
  // A comparable pass on another problem whose published manifest cannot be read: it is read once and left out of the
  // estimate's sample, and nothing is said about it.
  const unread = { id: fixtureId(70), sha256: 'd'.repeat(64), byteLength: 2 };
  let manifestReads = 0;
  const getContent = f.options.service.getContent.bind(f.options.service);
  f.options.service.getContent = async (query, receipt, signal) => {
    if (query.params.artifactId !== unread.id) return getContent(query, receipt, signal);
    manifestReads++;
    throw new Error('SYNTHETIC unreadable manifest');
  };
  const candidate = {
    ...check(69, 'passed', model),
    targetId: fixtureId(66),
    spendMicrousd: 1,
    toolchain: {
      lean: 'v' + verificationLeanPin.version,
      mathlib: verificationMathlibPin.revision,
      manifestSha256: verificationSha256(verificationPinFiles['lake-manifest.json']),
      toolchainSha256: 'c'.repeat(64),
    },
    statement: { origin: { kind: 'written' } },
    review: { route: f.lanes.review.profile.model },
    manifest: unread,
  } as unknown as NonNullable<NoveltyIndexEntry['verified']>[number];
  // Another problem's checks by the same model on this machine are not this problem's.
  f.entries.push({
    ...f.index,
    attemptId: fixtureId(65),
    problem: { ...f.index.problem, targetId: fixtureId(66), target: 'CH-41' },
    verified: [
      ...[check(67, 'failed', model), check(68, 'incomplete', model)].map((row) => ({
        ...row,
        targetId: fixtureId(66),
      })),
      candidate,
    ],
  });
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  const shown = f.shown.join('\n');
  assert.match(shown, /Earlier checks of CH-40: 1 passed · 2 failed · 1 incomplete/);
  assert.doesNotMatch(shown, /Past checks|unknown spend|toolchain pins|Could not verify|candidate checks|CH-41/);
  assert.equal(manifestReads, 1);
  assert.match(shown, /Estimate: none yet: 0 comparable checks known on this machine, 3 needed\./);
  assert.match(shown, /Verification skipped/);
});

test('declining a new verification shows sparse history, and no cap, before any provider work', async (t) => {
  const f = await fixture(t, { formalizer: 'anthropic' });
  f.budgetReplies.push(null);
  assert.equal(await f.run(), EXIT.ok);
  assert.deepEqual(f.phases(), []);
  // The attempt picker, then the start question with its explicit decline.
  assert.deepEqual(
    f.picks.flat().map(({ value }) => value),
    [f.index.attemptId, 'anthropic', 'openai', 'start', 'skip']
  );
  assert.match(f.picks[0]![0]!.label, /CH-40 · A synthetic equality · 2026-01-01/);
  assert.equal(verificationWarning, warning);
  assert.ok(f.shown.includes(warning));
  assert.match(f.shown.join('\n'), /Estimate: none yet: 0 comparable checks known on this machine, 3 needed/);
  // Owner, 2026-12-20: a problem with no earlier Lean checks has no line for them.
  assert.doesNotMatch(f.shown.join('\n'), /Earlier checks|Past checks/);
  // #179 W8l: a subscription's cap is its own bound, not shown.
  assert.doesNotMatch(f.shown.join('\n'), /\$|cap/);
  assert.match(f.shown.join('\n'), /Verification skipped/);
  await assert.rejects(fs.stat(path.join(f.resultsPath, 'lean')), { code: 'ENOENT' });
});

test('C8: a lane model this CLI cannot price stops verify before any Lean or provider work, naming it', async (t) => {
  const f = await fixture(t, { formalizer: 'anthropic' });
  f.state.lanes = verificationLanesSchema.parse({
    ...f.lanes,
    review: {
      ...f.lanes.review,
      profile: { ...f.lanes.review.profile, model: { ...f.lanes.review.profile.model, modelId: 'rehearsal-unpriced' } },
    },
  });
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual(f.phases(), []);
  assert.match(
    f.shown.join('\n'),
    /Verification cannot start: this CLI has no price for OpenAI rehearsal-unpriced, so its use cannot be bounded\. Nothing was run\./
  );
  await assert.rejects(fs.stat(path.join(f.resultsPath, 'lean')), { code: 'ENOENT' });
  // The refused check never dispatched, so it is closed: the next verify asks for current lanes with a new request.
  assert.equal((await f.saved('closed.json')).reason, 'unpriced verification lane');
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.equal(f.startBodies.length, 2);
  const keys = (f.startBodies as { idempotencyKey: string }[]).map(({ idempotencyKey }) => idempotencyKey);
  assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(f.phases(), []);
});

test('a definite estimate refusal retains its receipt and allows a separate fresh check', async (t) => {
  const f = await legacyFixture(t);
  f.state.rejectEstimateBeforeDispatch = true;
  assert.equal(await f.run('CH-40', true), EXIT.connectivity);
  assert.equal((await f.saved('estimate-receipt.json')).receipt.spendMicrousd, 0);
  assert.match((await f.saved('closed.json')).reason, /estimate/);
  f.state.rejectEstimateBeforeDispatch = false;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.equal(f.startBodies.length, 2);
});

test('an interrupted zero-spend estimate resumes the same check with a distinct execution', async (t) => {
  const f = await legacyFixture(t);
  const controller = new AbortController();
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.interruptEstimate = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  assert.equal((await f.saved('estimate-receipt.json')).interrupted, true);
  await assert.rejects(f.saved('closed.json'), { code: 'ENOENT' });
  f.state.rejectEstimateBeforeDispatch = false;
  f.budgetReplies.push(null);
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.phases(), ['verify_estimate', 'verify_estimate']);
  assert.notEqual(f.requests[0]!.executionId, f.requests[1]!.executionId);
  assert.equal(f.startBodies.length, 1);
});

test('an undispatched retry checks the interrupted estimate before loading any new files', async (t) => {
  const f = await legacyFixture(t);
  const controller = new AbortController();
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.interruptEstimate = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  const scope = await f.saved('scope.json');
  delete scope.informalProof;
  await fs.writeFile(path.join(f.state.lastDirectory, 'scope.json'), canonicalTransportJson(scope) + '\n');
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.at(-1)!, /inventory differs/);
  await assert.rejects(f.saved('informal-proof.json'), { code: 'ENOENT' });
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('an unavailable proof manifest leaves the verification unstarted and retry selects the same solve', async (t) => {
  const f = await legacyFixture(t);
  const service = f.options.service;
  const call = service.call.bind(service);
  const content = service.getContent.bind(service);
  const proof = Buffer.from('Retained synthetic proof.');
  const ref = (id: number, bytes: Buffer) => ({
    id: fixtureId(id),
    sha256: verificationSha256(bytes),
    byteLength: bytes.length,
  });
  const proofRef = ref(85, proof);
  const entries = [{ relativePath: 'proof.md', artifact: proofRef }];
  const manifest = Buffer.from(JSON.stringify({ entries }));
  const manifestRef = ref(84, manifest);
  const task = {
    id: fixtureId(81),
    role: 'critique',
    runId: fixtureId(8),
    targetVersionId: f.index.problem.targetVersionId,
  };
  const solve = { id: f.context.claim.resultRevisionId };
  service.call = (async (...args: Parameters<typeof call>) => {
    switch (args[0]) {
      case 'getWorkflow':
        return { workflow: { id: f.index.attemptId, runId: task.runId, results: [solve], tasks: [task] } };
      case 'getTask':
        return {
          task: {
            ...task,
            workflowId: f.index.attemptId,
            profile: { role: 'critique' },
            critiqueTarget: { resultId: solve.id, snapshotId: fixtureId(82) },
          },
        };
      case 'getSnapshot':
        return { manifest: manifestRef };
      default:
        return call(...args);
    }
  }) as typeof call;
  let unavailable: 'STORAGE_UNAVAILABLE' | 'UPLOAD_INCOMPLETE' | 'NOT_FOUND' | undefined;
  let failedArtifact = manifestRef.id;
  service.getContent = async (query, receipt, signal) => {
    if (unavailable && query.params.artifactId === failedArtifact) throw new LaunchServiceError(unavailable);
    if (query.params.artifactId === manifestRef.id) return manifest;
    if (query.params.artifactId === proofRef.id) return proof;
    return content(query, receipt, signal);
  };
  for (const [id, code] of [
    [manifestRef.id, 'STORAGE_UNAVAILABLE'],
    [manifestRef.id, 'UPLOAD_INCOMPLETE'],
    [manifestRef.id, 'NOT_FOUND'],
    [proofRef.id, 'STORAGE_UNAVAILABLE'],
  ] as const) {
    unavailable = code;
    failedArtifact = id;
    await assert.rejects(f.run('CH-40', true), { code });
    await assert.rejects(f.saved('scope.json'), { code: 'ENOENT' });
    assert.deepEqual(f.phases(), []);
  }
  unavailable = undefined;
  f.state.rejectEstimateBeforeDispatch = true;
  await f.run('CH-40', true);
  assert.deepEqual((await f.saved('scope.json')).informalProof.files, [{ ...entries[0], source: proof.toString() }]);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.equal(new Set(f.startBodies.map((body) => JSON.stringify(body))).size, 1);
});

test('publication binds informal theorem locators to the archived independent review and original solve', async (t) => {
  const f = await fixture(t);
  f.index.problem.sources = [
    { role: 'original', url: 'https://example.org/paper', title: 'Fixture paper', locator: 'Question 1' },
  ];
  const { service, receipt, signal } = f.options;
  const call = service.call.bind(service);
  const getContent = service.getContent.bind(service);
  const objects = new Map<string, Buffer>();
  const retain = (id: number, value: Buffer | object) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(canonicalTransportJson(value));
    const ref = { id: fixtureId(id), sha256: verificationSha256(bytes), byteLength: bytes.byteLength };
    objects.set(ref.id, bytes);
    return ref;
  };
  const proof = Buffer.from(
    'Use [Wilson, Theorem 1.4](https://arxiv.org/abs/1909.09333). Theorem 99 is not linked. [Bad Proposition 3](../unknown).'
  );
  const proofRef = retain(81, proof);
  const files = [{ relativePath: 'PROOF.md', artifact: proofRef, source: proof.toString() }];
  const snapshotRef = retain(82, { entries: files.map(({ relativePath, artifact }) => ({ relativePath, artifact })) });
  const scope = {
    checked: 'Every finite natural equals itself.',
    omissions: [{ kind: 'provability' as const, claim: 'A metamathematical claim.' }],
    hypotheses: [],
  };
  const statement = {
    declaration: 'exactClaim',
    relativePath: 'Main.lean',
    scope,
    elaboratedType: '∀ (n : Nat), n = n',
    typeSha256: await verificationTypeDigest('∀ (n : Nat), n = n'),
    source: retain(83, Buffer.from(source)),
    origin: { kind: 'written' as const },
  };
  const route = (lane: VerificationLane) => {
    const { provider, mode, modelId, effort } = lane.profile.model;
    return { provider, mode, modelId, effort };
  };
  const output = {
    kind: 'verify_review' as const,
    verdict: 'matches_scoped' as const,
    note: 'Synthetic independent review.',
    scopeReview: { scope, assessments: [] },
    ...fidelity('weaker'),
  };
  const review = {
    executionId: fixtureId(84),
    route: route(f.lanes.review),
    spendMicrousd: 100,
    typeSha256: statement.typeSha256,
    verdict: output.verdict,
    note: output.note,
    scopeReview: output.scopeReview,
    targetVerdict: output.targetVerdict,
    targetNote: output.targetNote,
    checklist: output.checklist,
  };
  const input = {
    phase: 'review',
    context: f.context,
    statement,
    informalProof: files,
    typeRepresentation: 'synthetic representation',
    typeRepresentationFormat: 'expr-table-v1',
  };
  const phase = {
    format: 'coldharvest-verification-phase-v1',
    phase: 'review',
    executionId: review.executionId,
    system: 'Independent review.',
    user: 'Current date: 2026-12-05\n\nTask input (JSON):\n' + JSON.stringify(input),
    outputSchema: {},
    output,
  };
  const phaseRef = retain(85, phase);
  const proofUser = {
    phase: 'proof',
    context: f.context,
    approved: { statement, review },
    capMicrousd: 1_000_000,
    projectFiles: [{ relativePath: 'Main.lean', sha256: statement.source.sha256 }],
    informalProof: files,
  };
  const proofPhase = {
    format: 'coldharvest-verification-phase-v1',
    phase: 'proof',
    executionId: fixtureId(91),
    user: 'Current date: 2026-12-05\n\nTask input (JSON):\n' + JSON.stringify(proofUser),
  };
  const proofPhaseRef = retain(125, proofPhase);
  const contextRef = retain(86, f.context);
  const provenanceRef = retain(87, {
    format: 'coldharvest-verification-provenance-v1',
    context: contextRef,
    lanes: f.lanes,
  });
  const manifest = verifyManifestSchema.parse({
    files: [
      { relativePath: 'evidence/provenance.json', artifact: provenanceRef },
      { relativePath: 'evidence/phase-' + review.executionId + '.json', artifact: phaseRef },
      { relativePath: 'evidence/phase-' + proofPhase.executionId + '.json', artifact: proofPhaseRef },
    ],
  });
  const manifestRef = retain(88, manifest);
  const prior = await verificationCheckSchema.parseAsync({
    id: fixtureId(89),
    checkedAt: fixtureTime,
    attemptId: f.index.attemptId,
    targetId: f.index.problem.targetId,
    targetVersionId: f.index.problem.targetVersionId,
    resultRevisionId: f.context.claim.resultRevisionId,
    contributorId: f.index.participantId,
    attestation: 'client-attested',
    status: 'failed',
    cause: 'Synthetic proof failed after approval.',
    formalizer: route(f.lanes.proof),
    estimate: null,
    statement,
    review,
    toolchain: null,
    manifest: manifestRef,
    statementExecution: { executionId: fixtureId(90), route: route(f.lanes.statement), spendMicrousd: 100 },
    proofExecutions: [
      { executionId: fixtureId(131), route: route(f.lanes.proof), spendMicrousd: 0 },
      { executionId: fixtureId(91), route: route(f.lanes.proof), spendMicrousd: 100 },
    ],
    checker: null,
    capMicrousd: 1_000_000,
    spendMicrousd: 300,
    elapsedMs: 10,
  });
  const priorRef = retain(92, prior);
  const checkRefs = new Map([[prior.id, priorRef]]);
  let missingCheck: 'NOT_FOUND' | 'UPLOAD_INCOMPLETE' = 'NOT_FOUND';
  let noveltyRef: typeof priorRef;
  let resultRef: typeof priorRef;
  let snapshotUnavailable = false;
  let unavailableReviewReads = 0;
  let proofArtifactUnavailable: false | 'NOT_FOUND' | 'UPLOAD_INCOMPLETE' = false;
  let reviewReads = 0;
  const task = {
    id: fixtureId(93),
    role: 'critique',
    runId: fixtureId(8),
    targetVersionId: f.index.problem.targetVersionId,
  };
  service.call = (async (...args: Parameters<typeof call>) => {
    switch (args[0]) {
      case 'getWorkflow':
        return {
          workflow: {
            id: f.index.attemptId,
            runId: task.runId,
            results: [{ id: f.context.claim.resultRevisionId }],
            tasks: [task],
          },
        };
      case 'getTask':
        return {
          task: {
            ...task,
            workflowId: f.index.attemptId,
            profile: { role: 'critique' },
            critiqueTarget: { resultId: f.context.claim.resultRevisionId, snapshotId: fixtureId(94) },
          },
        };
      case 'getSnapshot':
        if (snapshotUnavailable) throw new LaunchServiceError('NOT_FOUND');
        return { manifest: snapshotRef };
      case 'readVerificationCheck': {
        const check = checkRefs.get((args[1] as { checkId: string }).checkId);
        if (!check) throw new LaunchServiceError(missingCheck);
        return { check };
      }
      case 'readNoveltyCheck':
        return { check: noveltyRef };
      case 'getTargetHistory':
        return { results: [{ id: f.context.claim.resultRevisionId, record: resultRef }], nextCursor: null };
      default:
        return call(...args);
    }
  }) as typeof call;
  service.getContent = async (query, r, s) => {
    if (query.params.artifactId === proofPhaseRef.id && proofArtifactUnavailable)
      throw new LaunchServiceError(proofArtifactUnavailable);
    if (query.params.artifactId === phaseRef.id) {
      reviewReads++;
      if (unavailableReviewReads > 0) {
        unavailableReviewReads--;
        throw new LaunchServiceError('NOT_FOUND');
      }
    }
    const bytes = objects.get(query.params.artifactId);
    return bytes
      ? bytes.subarray(Number(query.query.offset), Number(query.query.offset) + Number(query.query.bytes))
      : getContent(query, r, s);
  };
  const reads = { service, receipt, signal };
  const direct = { check: prior, manifest, context: f.context };
  const exact = await publicationReviewedProof(direct, reads);
  assert.deepEqual(exact, files);
  assert.deepEqual(
    reviewedProofCitations(exact, publicationScanner({ privateTexts: [], privateFileSha256: [] })).map(
      (item) => item.locator
    ),
    ['Theorem 1.4']
  );
  const nextContext = {
    ...f.context,
    claim: { ...f.context.claim, findings: [{ findingId: fixtureId(95), statement: 'Later finding metadata.' }] },
  };
  const later = { ...prior, id: fixtureId(96), reusedApprovalFrom: prior.id, spendMicrousd: 100 };
  const origin = await publicationReviewOrigin({ check: later, manifest: { files: [] }, context: nextContext }, reads);
  assert.equal(origin.check.id, prior.id);
  assert.deepEqual(await publicationReviewedProof(origin, reads), files);
  snapshotUnavailable = true;
  assert.deepEqual(await publicationReviewedProof(origin, reads), []);
  snapshotUnavailable = false;

  // Exercise the same retained approval and evidence loader used by ch publish,
  // with real local journal shapes and content-addressed immutable server records.
  const toolchain = {
    lean: 'v4.35.0',
    mathlib: 'a'.repeat(40),
    manifestSha256: 'b'.repeat(64),
    toolchainSha256: 'c'.repeat(64),
  };
  const approval = verificationApproval.parse({
    projectDirectory: 'statement-project-original',
    frozen: {
      declaration: statement.declaration,
      relativePath: statement.relativePath,
      elaboratedType: statement.elaboratedType,
      typeSha256: statement.typeSha256,
      typeRepresentationSha256: verificationSha256('synthetic representation'),
      typeRepresentationFormat: 'expr-table-v1',
    },
    statement,
    statementExecution: prior.statementExecution,
    estimate: null,
    capMicrousd: prior.capMicrousd,
    toolchain,
    sources: [{ relativePath: 'Main.lean', sha256: statement.source.sha256 }],
    review,
    sameProvider: false,
  });
  const originalArchive = { resultRevisionId: prior.resultRevisionId, files, omitted: 0 };
  const nextContextRef = retain(101, nextContext);
  const selectedProvenance = {
    format: 'coldharvest-verification-provenance-v1' as const,
    context: nextContextRef,
    lanes: f.lanes,
  };
  const selectedProvenanceRef = retain(102, selectedProvenance);
  const mainProof = retain(103, Buffer.from(source.replace('sorry', 'rfl')));
  const restatementProof = retain(
    104,
    Buffer.from('module\nimport Main\npublic theorem restatement (n : Nat) : n = n := exactClaim n\n')
  );
  const buildLog = retain(105, Buffer.from('Successful offline build.\n'));
  const kernelLog = retain(106, Buffer.from('Successful offline kernel replay.\n'));
  const nextManifest = verifyManifestSchema.parse({
    files: [
      { relativePath: 'Main.lean', artifact: mainProof },
      { relativePath: 'Verification.lean', artifact: restatementProof },
      { relativePath: 'evidence/build.log', artifact: buildLog },
      { relativePath: 'evidence/kernel-check.log', artifact: kernelLog },
      { relativePath: 'evidence/provenance.json', artifact: selectedProvenanceRef },
    ],
  });
  const nextManifestRef = retain(107, nextManifest);
  const nextCheck = await verificationCheckSchema.parseAsync({
    ...later,
    status: 'passed',
    cause: null,
    toolchain,
    manifest: nextManifestRef,
    proofExecutions: [{ executionId: fixtureId(108), route: route(f.lanes.proof), spendMicrousd: 100 }],
    checker: {
      build: { args: ['lake', 'build'], exitCode: 0, outcome: 'exited', log: buildLog },
      kernelReplay: { args: ['lean'], exitCode: 0, outcome: 'exited', log: kernelLog },
      warnings: 0,
      sourceAudit: 'clean',
      nonvacuity: 'unconditional',
      mainTypeSha256: statement.typeSha256,
      declarations: [
        { declaration: statement.declaration, typeSha256: statement.typeSha256, axioms: [], role: 'main' },
        { declaration: 'restatement', typeSha256: statement.typeSha256, axioms: [], role: 'restatement' },
      ],
      unproven: [],
      usesNativeDecide: false,
    },
  });
  checkRefs.set(nextCheck.id, retain(109, nextCheck));
  const novelty = noveltyCheckSchema.parse({
    id: fixtureId(110),
    attemptId: prior.attemptId,
    targetId: prior.targetId,
    resultRevisionId: prior.resultRevisionId,
    checkedAt: fixtureTime,
    verdict: 'inconclusive',
    input: {
      problem: nextContext.attempt.problem,
      claim: nextContext.claim,
      lookups: [],
      lean: [],
      currentDate: '2026-12-05',
    },
    providers: [
      {
        outputRole: 'novelty_check',
        profile: profileFixture('novelty', 'subscription'),
        instructions: 'Synthetic review.',
        delivery: {
          provider: profileFixture('novelty', 'subscription').model.provider,
          output: null,
          failure: 'Synthetic unavailable review.',
          spendMicrousd: 0,
        },
      },
    ],
  });
  noveltyRef = retain(111, novelty);
  const view = resultViewSchema.parse({
    id: prior.resultRevisionId,
    runId: task.runId,
    outcome: 'standard_met',
    claimKind: 'proof',
    summary: 'Fixture proof.',
    claim: nextContext.claim.statement,
    scope: nextContext.claim.scope,
    unresolvedObjections: [],
    unverifiedDependencies: [],
    findingIds: [],
    verdict: 'supports',
    targetMatch: 'exact',
    createdAt: fixtureTime,
  });
  resultRef = retain(112, view);
  const write = (directory: string, name: string, value: unknown) =>
    fs.writeFile(path.join(directory, name), canonicalTransportJson(value) + '\n', { mode: 0o600 });
  const journal = async (
    name: string,
    check: VerificationCheck,
    ownContext: VerificationContext,
    ref: typeof priorRef,
    localApproval: typeof approval,
    archive: typeof originalArchive,
    startNumber: number
  ) => {
    const directory = path.join(f.root, 'verify-' + name);
    const project = path.join(directory, localApproval.projectDirectory!);
    await fs.mkdir(project, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(project, 'Main.lean'), source, { mode: 0o600 });
    await fs.writeFile(path.join(directory, 'statement.lean'), source, { mode: 0o600 });
    const start = {
      protocol: 'go-v2' as const,
      idempotencyKey: fixtureId(startNumber),
      attemptId: check.attemptId,
      resultRevisionId: check.resultRevisionId,
      routes: f.options.routes,
      formalizer: 'openai',
    };
    const savedScope = {
      draft: {
        protocol: 'go-v2' as const,
        id: check.id,
        replayed: false,
        idempotencyKey: start.idempotencyKey,
        context: ref,
        lanes: f.lanes,
      },
      context: ownContext,
      leanPath: path.join(f.resultsPath, 'lean'),
      startedAt: fixtureTime,
      informalProof: archive,
    };
    await write(directory, 'start.json', start);
    await write(directory, 'scope.json', savedScope);
    await write(directory, 'approval.json', localApproval);
    await write(directory, 'published.json', { id: check.id });
    return { directory, project, start, savedScope };
  };
  const originalJournal = await journal('original', prior, f.context, contextRef, approval, originalArchive, 113);
  const unsentRound = path.join(originalJournal.directory, 'proof-1');
  await fs.mkdir(unsentRound, { mode: 0o700 });
  await write(unsentRound, 'proof-receipt.json', {
    receipt: prior.proofExecutions[0],
    output: null,
    failure: 'cancelled',
    unsent: true,
    interrupted: true,
  });
  // The retry has its own findings and proof work; its saved informal-proof inventory
  // need not be the earlier independent review's inventory.
  const copiedApproval = { ...approval, projectDirectory: 'statement-project-reused', reusedApprovalFrom: prior.id };
  const retryJournal = await journal(
    'retry',
    nextCheck,
    nextContext,
    nextContextRef,
    copiedApproval,
    { ...originalArchive, files: [] },
    114
  );
  const evidencePath = path.join(f.resultsPath, 'lean', 'evidence', nextCheck.id);
  await fs.mkdir(path.join(evidencePath, 'evidence'), { recursive: true, mode: 0o700 });
  for (const file of [...nextManifest.files, { relativePath: 'evidence/verification.json', artifact: nextManifestRef }])
    await fs.writeFile(path.join(evidencePath, file.relativePath), objects.get(file.artifact.id)!, { mode: 0o600 });
  f.index.verified = [{ ...nextCheck, leanPath: path.join(f.resultsPath, 'lean') }];
  f.index.noveltyCheck = [{ ...novelty, headline: 'Synthetic review', lean: [] }];
  const card = targetCardSchema.parse({
    ...catalogResolution().card,
    targetId: prior.targetId,
    versionId: prior.targetVersionId,
  });
  const cardRef = retain(115, card);
  const options = {
    entry: f.index,
    selection: { attemptId: prior.attemptId, verifyCheckId: nextCheck.id, noveltyCheckId: novelty.id },
    session: { service, receipt } as LaunchSession,
    transfer: {
      json: async (ref: typeof cardRef) => {
        assert.deepEqual(ref, cardRef);
        return card;
      },
    } as unknown as LaunchTransfer,
    workflow: { id: prior.attemptId, runId: task.runId, targetCard: cardRef } as LaunchWorkflow,
    verificationRoot: f.root,
    exclusions: { privateFileSha256: [], privateTexts: [] },
    commandName: 'coldharvest',
    signal,
    paperLookup: async (url: URL) => ({ url, status: 404, headers: {}, body: Buffer.alloc(0) }),
  };
  const load = () => publicationEvidence(options);
  const firstPublished = await load();
  assert.equal(firstPublished.check.id, nextCheck.id);
  assert.equal(firstPublished.check.spendMicrousd, 100);
  assert.equal(firstPublished.check.review?.executionId, prior.review?.executionId);
  assert.deepEqual(
    firstPublished.evidence.informalCitations?.map(({ locator }) => locator),
    ['Theorem 1.4']
  );
  assert.ok(firstPublished.evidence.package.citationUrls?.includes('https://arxiv.org/abs/1909.09333'));
  assert.ok(firstPublished.evidence.publicEvidence.some((record) => record.includes(prior.id)));
  // A check run without a results folder on this machine keeps its evidence in its private workspace, which
  // publication reads the same way: with the folder back but without the evidence, and with no folder at all.
  const ownEvidence = path.join(await fs.realpath(f.root), 'own', f.index.attemptId, 'lean', 'evidence');
  await fs.mkdir(ownEvidence, { recursive: true, mode: 0o700 });
  await fs.rename(evidencePath, path.join(ownEvidence, nextCheck.id));
  assert.equal((await load()).check.id, nextCheck.id);
  await fs.rename(f.resultsPath, f.resultsPath + '.away');
  assert.equal((await load()).check.id, nextCheck.id);
  await fs.rename(f.resultsPath + '.away', f.resultsPath);
  // Neither holds it: nothing is published.
  await fs.rename(path.join(ownEvidence, nextCheck.id), path.join(ownEvidence, 'moved'));
  await assert.rejects(load(), /verified results folder for this attempt is unavailable/);
  await fs.rename(path.join(ownEvidence, 'moved'), evidencePath);
  // An absent proof receipt is missing lineage; an incomplete upload can still finish.
  proofArtifactUnavailable = 'NOT_FOUND';
  await assert.rejects(load(), /recorded proof input of a published check is unavailable.*Run coldharvest verify/s);
  proofArtifactUnavailable = 'UPLOAD_INCOMPLETE';
  await assert.rejects(load(), /recorded proof input is unavailable\. Retry publication/);
  proofArtifactUnavailable = false;
  const substitutedFrozen = {
    ...approval.frozen,
    typeRepresentationSha256: verificationSha256('unreviewed representation'),
  };
  await write(originalJournal.directory, 'approval.json', { ...approval, frozen: substitutedFrozen });
  await write(retryJournal.directory, 'approval.json', { ...copiedApproval, frozen: substitutedFrozen });
  await assert.rejects(load(), /archived compiler representation differs/);
  await write(originalJournal.directory, 'approval.json', approval);
  await write(retryJournal.directory, 'approval.json', copiedApproval);
  // Historical compact tables self-identify without a separate prompt label;
  // ordinary legacy reprStr does not permit a new compiler-format label.
  const { typeRepresentationFormat: _promptFormat, ...unlabelledInput } = input;
  const replaceRepresentation = async (representation: string, n: number) => {
    const alternateReview = retain(n, {
      ...phase,
      user:
        'Current date: 2026-12-05\n\nTask input (JSON):\n' +
        JSON.stringify({ ...unlabelledInput, typeRepresentation: representation }),
    });
    const alternateManifest = {
      files: manifest.files.map((file) =>
        file.artifact.id === phaseRef.id ? { ...file, artifact: alternateReview } : file
      ),
    };
    const alternateCheck = await verificationCheckSchema.parseAsync({
      ...prior,
      manifest: retain(n + 1, alternateManifest),
    });
    checkRefs.set(prior.id, retain(n + 2, alternateCheck));
  };
  await replaceRepresentation(input.typeRepresentation, 132);
  await assert.rejects(load(), /archived compiler representation differs/);
  const { typeRepresentationFormat: _savedFormat, ...legacyFrozen } = approval.frozen;
  await write(originalJournal.directory, 'approval.json', { ...approval, frozen: legacyFrozen });
  await write(retryJournal.directory, 'approval.json', { ...copiedApproval, frozen: legacyFrozen });
  assert.equal((await load()).check.spendMicrousd, 100);
  const compactTable = JSON.stringify({
    format: 'expr-table-v1',
    theorem: [[], 0],
    definitions: [],
    nodes: [['sort', '0']],
  });
  await replaceRepresentation(compactTable, 135);
  const compactFrozen = { ...approval.frozen, typeRepresentationSha256: verificationSha256(compactTable) };
  await write(originalJournal.directory, 'approval.json', { ...approval, frozen: compactFrozen });
  await write(retryJournal.directory, 'approval.json', { ...copiedApproval, frozen: compactFrozen });
  assert.equal((await load()).check.spendMicrousd, 100);
  checkRefs.set(prior.id, priorRef);
  await write(originalJournal.directory, 'approval.json', approval);
  await write(retryJournal.directory, 'approval.json', copiedApproval);
  assert.equal(await publicationLineageAvailable(f.root, nextCheck, nextManifest, reads), true);
  checkRefs.delete(prior.id);
  // #142: missing lineage keeps every saved file and names the explicit recheck.
  await assert.rejects(
    load(),
    /earlier published verification receipt is unavailable\. This passing check cannot be published without its original approval lineage\. Its saved evidence is kept\. Run coldharvest verify \S+ to check the exact result again\./
  );
  assert.equal(await publicationLineageAvailable(f.root, nextCheck, nextManifest, reads), false);
  // An incomplete upload can still finish: no recheck is offered and publish names it.
  missingCheck = 'UPLOAD_INCOMPLETE';
  await assert.rejects(load(), /has not finished uploading\. Its saved evidence is kept/);
  assert.equal(await publicationLineageAvailable(f.root, nextCheck, nextManifest, reads), true);
  missingCheck = 'NOT_FOUND';
  checkRefs.set(prior.id, priorRef);
  // A removed approved project of the reused approval is missing lineage, not a mismatch.
  await fs.rename(originalJournal.project, originalJournal.project + '.kept');
  await assert.rejects(load(), /approved Lean project of an earlier approval is missing.*Run coldharvest verify/s);
  assert.equal(await publicationLineageAvailable(f.root, nextCheck, nextManifest, reads), false);
  await fs.rename(originalJournal.project + '.kept', originalJournal.project);
  for (const [journalDirectory, name] of [
    [retryJournal.directory, 'scope.json'],
    [retryJournal.directory, 'start.json'],
    [originalJournal.directory, 'approval.json'],
  ] as const) {
    const saved = path.join(journalDirectory, name);
    await fs.rename(saved, saved + '.kept');
    await assert.rejects(load(), /cannot be published without its original approval lineage.*Run coldharvest verify/s);
    assert.equal(await publicationLineageAvailable(f.root, nextCheck, nextManifest, reads), false);
    await fs.rename(saved + '.kept', saved);
  }
  // Verification resolves a symlinked account-root ancestor before reading the
  // reused project; publication does too. A linked account directory itself is refused.
  // The alias stays inside this fixture's directory, which its cleanup removes.
  const linkedParent = path.join(path.dirname(f.root), 'linked-verification-parent');
  await fs.symlink(path.dirname(f.root), linkedParent);
  // linkedParent/private-runs resolves through the ancestor link to f.root.
  options.verificationRoot = path.join(linkedParent, path.basename(f.root));
  assert.equal((await load()).check.id, nextCheck.id);
  const linkedRoot = path.join(path.dirname(f.root), 'linked-verification-root');
  await fs.symlink(f.root, linkedRoot);
  options.verificationRoot = linkedRoot;
  await assert.rejects(load());
  options.verificationRoot = f.root;
  await fs.unlink(linkedRoot);
  await fs.unlink(linkedParent);
  const alteredModule = 'module\npublic theorem substituted : True := trivial\n';
  const alteredInventory = [
    ...approval.sources,
    { relativePath: 'Related.lean', sha256: verificationSha256(alteredModule) },
  ];
  for (const project of [originalJournal.project, retryJournal.project])
    await fs.writeFile(path.join(project, 'Related.lean'), alteredModule, { mode: 0o600 });
  await write(originalJournal.directory, 'approval.json', { ...approval, sources: alteredInventory });
  await write(retryJournal.directory, 'approval.json', { ...copiedApproval, sources: alteredInventory });
  await assert.rejects(load(), /archived first proof input differs/);
  for (const project of [originalJournal.project, retryJournal.project])
    await fs.unlink(path.join(project, 'Related.lean'));
  await write(originalJournal.directory, 'approval.json', approval);
  await write(retryJournal.directory, 'approval.json', copiedApproval);
  // Verify V2: a retry that repaired the files its reused approval's check left at the source audit starts its
  // first proof from that check's published Lean sources, and publishes; any other starting inventory does not.
  const refusedLean = retain(140, Buffer.from(source.replace('sorry', 'rfl') + 'axiom gap : False\n'));
  const seededManifestRef = retain(141, {
    files: [...manifest.files, { relativePath: 'Main.lean', artifact: refusedLean }],
  });
  const seededPrior = await verificationCheckSchema.parseAsync({
    ...prior,
    cause: 'Main.lean:2: Forbidden Lean source mechanism: axiom. Remove the reserved mechanism.',
    toolchain,
    manifest: seededManifestRef,
    checker: {
      ...nextCheck.checker!,
      build: null,
      kernelReplay: null,
      warnings: 0,
      sourceAudit: 'forbidden',
      mainTypeSha256: null,
      declarations: [],
    },
  });
  const seededRetry = async (projectFiles: unknown, n: number) => {
    const seededPhase = retain(n, {
      ...proofPhase,
      executionId: fixtureId(108),
      user:
        'Current date: 2026-12-05\n\nTask input (JSON):\n' +
        JSON.stringify({ ...proofUser, context: nextContext, reusedApprovalFrom: prior.id, projectFiles }),
    });
    const seededManifest = verifyManifestSchema.parse({
      files: [
        ...nextManifest.files,
        { relativePath: 'evidence/phase-' + fixtureId(108) + '.json', artifact: seededPhase },
      ],
    });
    const seededManifestRef = retain(n + 1, seededManifest);
    const seededCheck = await verificationCheckSchema.parseAsync({ ...nextCheck, manifest: seededManifestRef });
    checkRefs.set(nextCheck.id, retain(n + 2, seededCheck));
    f.index.verified = [{ ...seededCheck, leanPath: path.join(f.resultsPath, 'lean') }];
    for (const file of [
      ...seededManifest.files,
      { relativePath: 'evidence/verification.json', artifact: seededManifestRef },
    ])
      await fs.writeFile(path.join(evidencePath, file.relativePath), objects.get(file.artifact.id)!, { mode: 0o600 });
  };
  checkRefs.set(prior.id, retain(142, seededPrior));
  await seededRetry([{ relativePath: 'Main.lean', sha256: refusedLean.sha256 }], 143);
  assert.equal((await load()).check.id, nextCheck.id);
  await seededRetry([{ relativePath: 'Main.lean', sha256: verificationSha256('unrelated') }], 146);
  await assert.rejects(load(), /archived first proof input differs/);
  // A predecessor that failed for any other reason seeds nothing: the same inventory is refused.
  checkRefs.set(
    prior.id,
    retain(149, await verificationCheckSchema.parseAsync({ ...prior, manifest: seededManifestRef }))
  );
  await seededRetry([{ relativePath: 'Main.lean', sha256: refusedLean.sha256 }], 150);
  await assert.rejects(load(), /archived first proof input differs/);
  checkRefs.set(prior.id, priorRef);
  checkRefs.set(nextCheck.id, retain(109, nextCheck));
  f.index.verified = [{ ...nextCheck, leanPath: path.join(f.resultsPath, 'lean') }];
  await fs.unlink(path.join(evidencePath, 'evidence', 'phase-' + fixtureId(108) + '.json'));
  await fs.writeFile(path.join(evidencePath, 'evidence', 'verification.json'), objects.get(nextManifestRef.id)!);
  const checkHistory = {
    check: nextCheck,
    manifest: nextManifest,
    context: nextContext,
    provenance: selectedProvenance,
  };
  const renewalKey = (startKey: string, predecessor: string) => {
    const hash = verificationSha256(JSON.stringify([startKey, 'renew-expired-scope', predecessor]));
    return (
      hash.slice(0, 8) +
      '-' +
      hash.slice(8, 12) +
      '-4' +
      hash.slice(13, 16) +
      '-8' +
      hash.slice(17, 20) +
      '-' +
      hash.slice(20, 32)
    );
  };
  const initialDraft = {
    ...retryJournal.savedScope.draft,
    id: fixtureId(116),
    context: { ...nextContextRef, id: fixtureId(117) },
  };
  const renewedScope = { ...retryJournal.savedScope, draft: initialDraft };
  await write(retryJournal.directory, 'scope.json', renewedScope);
  const terminal = {
    ...retryJournal.savedScope.draft,
    idempotencyKey: renewalKey(retryJournal.start.idempotencyKey, initialDraft.id),
  };
  await write(retryJournal.directory, 'renewal-' + initialDraft.id + '.json', terminal);
  assert.equal((await load()).check.id, nextCheck.id);
  const intermediate = { ...terminal, id: fixtureId(118), context: { ...nextContextRef, id: fixtureId(119) } };
  await write(retryJournal.directory, 'renewal-' + initialDraft.id + '.json', intermediate);
  const last = { ...terminal, idempotencyKey: renewalKey(retryJournal.start.idempotencyKey, intermediate.id) };
  const lastName = 'renewal-' + intermediate.id + '.json';
  await write(retryJournal.directory, lastName, last);
  assert.equal((await load()).check.id, nextCheck.id);
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(retryJournal.directory, 'scope.json'), 'utf8')),
    renewedScope
  );
  await write(retryJournal.directory, lastName, { ...last, id: initialDraft.id });
  await assert.rejects(load(), /renewal history loops/);
  await write(retryJournal.directory, lastName, { ...last, id: fixtureId(120) });
  await assert.rejects(load(), /renewals do not reach the published check.*Run coldharvest verify/s);
  await write(retryJournal.directory, lastName, { ...last, context: { ...last.context, sha256: 'f'.repeat(64) } });
  await assert.rejects(load(), { code: 'REVISION_CONFLICT' });
  await write(retryJournal.directory, lastName, last);
  await write(retryJournal.directory, 'scope.json', { ...renewedScope, context: f.context });
  await assert.rejects(load(), /differs from the published context/);
  await write(retryJournal.directory, 'scope.json', renewedScope);
  await fs.writeFile(path.join(retryJournal.project, 'Main.lean'), '-- substituted');
  await assert.rejects(load(), /approved Lean source inventory changed/);
  await fs.writeFile(path.join(retryJournal.project, 'Main.lean'), source);
  await write(originalJournal.directory, 'scope.json', {
    ...originalJournal.savedScope,
    informalProof: { ...originalArchive, files: [] },
  });
  await assert.rejects(load(), /original saved informal proof inventory/);
  await write(originalJournal.directory, 'scope.json', originalJournal.savedScope);
  await assert.rejects(
    retainedPublicationApproval(
      f.root,
      { ...checkHistory, context: { ...nextContext, claim: { ...nextContext.claim, statement: 'Changed claim.' } } },
      reads
    ),
    /earlier reviewed claim or scope/
  );
  snapshotUnavailable = true;
  assert.equal((await load()).evidence.informalCitations, undefined);
  snapshotUnavailable = false;
  assert.equal((await load()).check.id, nextCheck.id);
  const readsBefore = reviewReads;
  unavailableReviewReads = 1;
  assert.equal((await load()).evidence.informalCitations, undefined);
  assert.equal(reviewReads, readsBefore + 1);
  assert.ok((await load()).evidence.informalCitations?.length);

  // Native unscoped matches reviews never receive informalProof, even when
  // statement/proof work retained the source archive. This is not an empty
  // submitted inventory, and a valid proof retry must remain publishable.
  const { scope: _scope, ...unscopedStatement } = statement;
  const { scopeReview: _scopeReview, ...reviewWithoutScope } = review;
  const unscopedReview = { ...reviewWithoutScope, verdict: 'matches' as const, ...storedFidelity() };
  const unscopedPhase = {
    ...phase,
    user:
      'Current date: 2026-12-05\n\nTask input (JSON):\n' +
      JSON.stringify({
        phase: 'review',
        context: f.context,
        statement: unscopedStatement,
        typeRepresentation: input.typeRepresentation,
        typeRepresentationFormat: input.typeRepresentationFormat,
      }),
    output: { kind: 'verify_review', verdict: 'matches', note: review.note, ...fidelity() },
  };
  const unscopedPhaseRef = retain(121, unscopedPhase);
  const unscopedProofPhaseRef = retain(126, {
    ...proofPhase,
    user:
      'Current date: 2026-12-05\n\nTask input (JSON):\n' +
      JSON.stringify({ ...proofUser, approved: { statement: unscopedStatement, review: unscopedReview } }),
  });
  const unscopedManifest = {
    files: manifest.files.map((file) =>
      file.artifact.id === phaseRef.id
        ? { ...file, artifact: unscopedPhaseRef }
        : file.artifact.id === proofPhaseRef.id
          ? { ...file, artifact: unscopedProofPhaseRef }
          : file
    ),
  };
  const unscopedPrior = await verificationCheckSchema.parseAsync({
    ...prior,
    statement: unscopedStatement,
    review: unscopedReview,
    manifest: retain(122, unscopedManifest),
  });
  const unscopedLater = await verificationCheckSchema.parseAsync({
    ...nextCheck,
    statement: unscopedStatement,
    review: unscopedReview,
  });
  checkRefs.set(prior.id, retain(123, unscopedPrior));
  checkRefs.set(nextCheck.id, retain(124, unscopedLater));
  f.index.verified = [{ ...unscopedLater, leanPath: path.join(f.resultsPath, 'lean') }];
  await write(originalJournal.directory, 'approval.json', {
    ...approval,
    statement: unscopedStatement,
    review: unscopedReview,
  });
  await write(retryJournal.directory, 'approval.json', {
    ...copiedApproval,
    statement: unscopedStatement,
    review: unscopedReview,
  });
  const unscopedPublication = await load();
  assert.equal(unscopedPublication.check.spendMicrousd, 100);
  assert.equal(unscopedPublication.evidence.informalCitations, undefined);
  // Restore only this disposable fixture's original records for the remaining tests.
  checkRefs.set(prior.id, priorRef);
  checkRefs.set(nextCheck.id, retain(109, nextCheck));
  f.index.verified = [{ ...nextCheck, leanPath: path.join(f.resultsPath, 'lean') }];
  await write(originalJournal.directory, 'approval.json', approval);
  await write(retryJournal.directory, 'approval.json', copiedApproval);
  // A first-pass publication must bind its own review inventory too.
  const directManifest = verifyManifestSchema.parse({
    files: [
      ...nextManifest.files.map((file) =>
        file.relativePath === 'evidence/provenance.json' ? { ...file, artifact: provenanceRef } : file
      ),
      { relativePath: 'evidence/phase-' + review.executionId + '.json', artifact: phaseRef },
    ],
  });
  const directManifestRef = retain(127, directManifest);
  const { reusedApprovalFrom: _reused, ...directResult } = nextCheck;
  const directPass = await verificationCheckSchema.parseAsync({
    ...directResult,
    manifest: directManifestRef,
    spendMicrousd: 300,
  });
  checkRefs.set(nextCheck.id, retain(128, directPass));
  f.index.verified = [{ ...directPass, leanPath: path.join(f.resultsPath, 'lean') }];
  const directScope = {
    ...retryJournal.savedScope,
    draft: { ...retryJournal.savedScope.draft, context: contextRef },
    context: f.context,
    informalProof: originalArchive,
  };
  await write(retryJournal.directory, 'scope.json', directScope);
  await write(retryJournal.directory, 'approval.json', {
    ...approval,
    projectDirectory: copiedApproval.projectDirectory,
  });
  await fs.writeFile(path.join(evidencePath, 'evidence', 'verification.json'), objects.get(directManifestRef.id)!);
  assert.equal((await load()).check.spendMicrousd, 300);
  await write(retryJournal.directory, 'scope.json', {
    ...directScope,
    informalProof: { ...originalArchive, files: [] },
  });
  await assert.rejects(load(), /original saved informal proof inventory/);
  await write(retryJournal.directory, 'scope.json', renewedScope);
  await write(retryJournal.directory, 'approval.json', copiedApproval);
  checkRefs.set(nextCheck.id, retain(109, nextCheck));
  f.index.verified = [{ ...nextCheck, leanPath: path.join(f.resultsPath, 'lean') }];
  await fs.writeFile(path.join(evidencePath, 'evidence', 'verification.json'), objects.get(nextManifestRef.id)!);

  await assert.rejects(
    publicationReviewOrigin(
      {
        check: later,
        manifest: { files: [] },
        context: { ...nextContext, claim: { ...nextContext.claim, statement: 'Different result.' } },
      },
      reads
    ),
    /earlier reviewed claim or scope/
  );
  const changed = {
    ...phase,
    user:
      'Current date: 2026-12-05\n\nTask input (JSON):\n' +
      JSON.stringify({ ...input, informalProof: [{ ...files[0]!, source: 'Substituted text.' }] }),
  };
  const changedRef = retain(97, changed);
  await assert.rejects(
    publicationReviewedProof(
      {
        ...direct,
        manifest: { files: [{ relativePath: 'evidence/phase-' + review.executionId + '.json', artifact: changedRef }] },
      },
      reads
    ),
    /informal proof changed/
  );
  const { typeRepresentation: _representation, ...missingRepresentation } = input;
  const missingRepresentationRef = retain(129, {
    ...phase,
    user: 'Current date: 2026-12-05\n\nTask input (JSON):\n' + JSON.stringify(missingRepresentation),
  });
  await assert.rejects(
    publicationReviewedProof(
      {
        ...direct,
        manifest: {
          files: [
            { relativePath: 'evidence/phase-' + review.executionId + '.json', artifact: missingRepresentationRef },
          ],
        },
      },
      reads
    ),
    /archived independent review differs/
  );
  assert.deepEqual(await publicationReviewedProof({ ...direct, manifest: { files: [] } }, reads), []);
  objects.set(snapshotRef.id, Buffer.from('changed manifest'));
  await assert.rejects(publicationReviewedProof(direct, reads), { code: 'INVALID_RESPONSE' });
});

test('the archive skips unusable text without displacing a later complete proof', async (t) => {
  const f = await fixture(t);
  const contents = [
    Buffer.alloc(65536, 32),
    Buffer.from([0xff]),
    Buffer.from('text', 'utf16le'),
    Buffer.alloc(100, 77),
    Buffer.alloc(100, 78),
    Buffer.from('valid proof'),
  ];
  const ref = (id: number, bytes: Buffer) => ({
    id: fixtureId(id),
    sha256: verificationSha256(bytes),
    byteLength: bytes.length,
  });
  const entries = contents.map((bytes, i) => ({ relativePath: i + '/proof.md', artifact: ref(80 + i, bytes) }));
  const blobs = new Map(entries.map(({ artifact }, i) => [artifact.id, contents[i]!]));
  for (let i = 0; i < 20; i++)
    entries.unshift({ relativePath: 'empty-' + i + '/proof.md', artifact: ref(100 + i, Buffer.alloc(0)) });
  const unavailable: string[] = [];
  const archive = await readInformalProofFiles(
    entries,
    {
      async getContent({ params, query }) {
        if ([fixtureId(83), fixtureId(84)].includes(params.artifactId)) {
          unavailable.push(params.artifactId);
          throw new LaunchServiceError(params.artifactId === fixtureId(83) ? 'UPLOAD_INCOMPLETE' : 'NOT_FOUND');
        }
        return blobs.get(params.artifactId)!.subarray(Number(query.offset), Number(query.offset) + Number(query.bytes));
      },
    },
    f.options.receipt,
    t.signal
  );
  assert.deepEqual(unavailable, [fixtureId(83), fixtureId(84)]);
  assert.equal(archive.omitted, 25);
  assert.deepEqual(
    archive.files.map((file) => file.source),
    ['valid proof']
  );
});

test('resume preserves a pre-archive scope and refuses mismatched retained proof evidence', async (t) => {
  for (const variant of [
    'older scope',
    'preview',
    'record preview',
    'late preview',
    'retry preview',
    'lost inventory',
    'wrong result',
    'changed content',
  ] as const) {
    await t.test(variant, async (subtest) => {
      const f = await legacyFixture(subtest, variant === 'record preview' ? { recordPaths: [] } : {});
      f.state.unmeasured = true;
      assert.equal(await f.run('CH-40', true), EXIT.setup);
      const directory = f.state.lastDirectory;
      const scope = await f.saved('scope.json');
      const preview =
        variant === 'preview' ||
        variant === 'record preview' ||
        variant === 'late preview' ||
        variant === 'retry preview';
      if (variant === 'older scope' || variant === 'lost inventory' || preview) {
        const archive = scope.informalProof;
        delete scope.informalProof;
        if (variant !== 'lost inventory') {
          const dispatch = await f.saved('estimate-dispatch.json');
          const lines = dispatch.request.user.split('\n');
          const input = JSON.parse(lines[3]);
          if (preview) {
            if (variant === 'record preview') {
              // Older clients selected proof.md before the record's exact path list was used by verify.
              scope.context.claim.standingRecordResult.evidencePaths = ['output/witness.json'];
              input.context = scope.context;
            }
            const source = variant === 'retry preview' ? 'Old\0proof' : 'The synthetic preview proof.';
            input.informalProof = archive.files = [
              {
                relativePath: 'proof.md',
                source,
                artifact: {
                  id: fixtureId(92),
                  sha256: verificationSha256(source),
                  byteLength: Buffer.byteLength(source),
                },
              },
            ];
            await fs.writeFile(
              path.join(f.state.lastDirectory, 'informal-proof.json'),
              canonicalTransportJson(archive) + '\n',
              { mode: 0o600 }
            );
          } else delete input.informalProof;
          lines[3] = JSON.stringify(input);
          dispatch.request.user = lines.join('\n');
          if (variant === 'late preview') {
            const statement = structuredClone(dispatch);
            statement.request.task.launch.outputRole = 'verify_statement';
            statement.request.user = [...lines.slice(0, 3), JSON.stringify({ ...input, phase: 'statement' })].join(
              '\n'
            );
            await fs.writeFile(
              path.join(f.state.lastDirectory, 'statement-dispatch.json'),
              canonicalTransportJson(statement) + '\n',
              { mode: 0o600 }
            );
          }
          if (variant === 'retry preview') {
            const retry = path.join(f.state.lastDirectory, 'estimate-interruption-1');
            await fs.mkdir(retry, { mode: 0o700 });
            const receipt = await f.saved('estimate-receipt.json');
            delete receipt.unsent; // This preview predates the explicit dispatch disposition.
            await fs.writeFile(path.join(retry, 'estimate-dispatch.json'), canonicalTransportJson(dispatch) + '\n', {
              mode: 0o600,
            });
            await fs.writeFile(path.join(retry, 'estimate-receipt.json'), canonicalTransportJson(receipt) + '\n', {
              mode: 0o600,
            });
            receipt.interrupted = true;
            receipt.output = null;
            receipt.receipt.spendMicrousd = 0;
            receipt.receipt.executionId = dispatch.executionId = dispatch.request.executionId = fixtureId(93);
            await fs.writeFile(
              path.join(f.state.lastDirectory, 'estimate-receipt.json'),
              canonicalTransportJson(receipt) + '\n'
            );
          }
          if (variant === 'late preview' || variant === 'retry preview') {
            delete input.informalProof;
            dispatch.request.user = [...lines.slice(0, 3), JSON.stringify(input)].join('\n');
          }
          await fs.writeFile(
            path.join(f.state.lastDirectory, 'estimate-dispatch.json'),
            canonicalTransportJson(dispatch) + '\n'
          );
        }
      } else if (variant === 'wrong result') scope.informalProof.resultRevisionId = fixtureId(90);
      else
        scope.informalProof.files = [
          {
            relativePath: 'proof.md',
            artifact: { id: fixtureId(91), sha256: verificationSha256('A'), byteLength: 1 },
            source: 'B',
          },
        ];
      await fs.writeFile(path.join(f.state.lastDirectory, 'scope.json'), canonicalTransportJson(scope) + '\n');
      assert.equal(await f.run('CH-40', true), EXIT.setup);
      if (variant === 'older scope' || preview) {
        assert.match(f.shown.at(-2)!, /spend is unavailable/);
        assert.equal(f.shown.at(-1), directory);
      } else
        assert.match(f.shown.at(-1)!, /saved informal proof (belongs to another result|inventory differs|changed)/);
      assert.deepEqual(f.phases(), ['verify_estimate']);
    });
  }
});

test('a later proof dispatch must match the frozen files even when the estimate matches', async (t) => {
  const f = await legacyFixture(t);
  f.state.unmeasured = true;
  await f.run('CH-40', true);
  const dir = path.join(f.state.lastDirectory, 'proof-2');
  const dispatch = await f.saved('estimate-dispatch.json');
  const lines = dispatch.request.user.split('\n');
  const input = JSON.parse(lines[3]);
  dispatch.request.task.launch.outputRole = 'formalize';
  dispatch.request.user = [
    ...lines.slice(0, 3),
    JSON.stringify({ ...input, phase: 'proof', informalProof: [{ source: 'another proof' }] }),
  ].join('\n');
  await fs.mkdir(dir, { mode: 0o700 });
  await fs.writeFile(path.join(dir, 'proof-dispatch.json'), canonicalTransportJson(dispatch) + '\n', { mode: 0o600 });
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.at(-1)!, /informal proof inventory differs/);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('a legacy scope saved before its first estimate retrieves and freezes the archive', async (t) => {
  const f = await legacyFixture(t);
  await f.run('CH-40');
  const directory = f.state.lastDirectory;
  const scope = await f.saved('scope.json');
  delete scope.informalProof;
  const bytes = canonicalTransportJson(scope) + '\n';
  await fs.writeFile(path.join(directory, 'scope.json'), bytes);
  for (const name of await fs.readdir(directory)) {
    if (!['start.json', 'scope.json'].includes(name)) await fs.rm(path.join(directory, name), { recursive: true });
  }
  f.confirmReplies.push(true, false);
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.equal(await fs.readFile(path.join(directory, 'scope.json'), 'utf8'), bytes);
  assert.equal((await f.saved('informal-proof.json')).resultRevisionId, f.context.claim.resultRevisionId);
  assert.match(f.requests.at(-1)!.user, /"informalProof":\[\]/);
});

test('a saved preview sidecar must belong to the selected snapshot before the first estimate', async (t) => {
  const f = await legacyFixture(t);
  await f.run('CH-40');
  const directory = f.state.lastDirectory;
  const scope = await f.saved('scope.json');
  const archive = scope.informalProof;
  delete scope.informalProof;
  for (const name of await fs.readdir(directory)) {
    if (!['scope.json', 'start.json'].includes(name)) await fs.rm(path.join(directory, name), { recursive: true });
  }
  await fs.writeFile(path.join(directory, 'scope.json'), canonicalTransportJson(scope) + '\n');
  const source = 'Unrelated proof';
  archive.files = [
    {
      relativePath: 'proof.md',
      source,
      artifact: { id: fixtureId(84), sha256: verificationSha256(source), byteLength: Buffer.byteLength(source) },
    },
  ];
  await fs.writeFile(path.join(directory, 'informal-proof.json'), canonicalTransportJson(archive) + '\n', {
    mode: 0o600,
  });
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.at(-1)!, /could not be confirmed against the selected solve/);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('a provider-start marker without its dispatch blocks refresh and preserves unknown usage', async (t) => {
  const f = await legacyFixture(t);
  f.state.unmeasured = true;
  await f.run('CH-40', true);
  const directory = f.state.lastDirectory;
  const scope = await f.saved('scope.json');
  delete scope.informalProof;
  await fs.writeFile(path.join(directory, 'scope.json'), canonicalTransportJson(scope) + '\n');
  for (const name of ['estimate-receipt.json', 'estimate-dispatch.json', 'estimate'])
    await fs.rm(path.join(directory, name), { recursive: true });
  assert.ok((await f.saved('estimate-provider-start.json')).executionId);
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.at(-1)!, /dispatch is missing/);
  for (const name of ['informal-proof.json', 'estimate-dispatch.json', 'estimate-receipt.json'])
    await assert.rejects(f.saved(name), { code: 'ENOENT' });
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('a paid interrupted estimate is published as incomplete without redispatch', async (t) => {
  const f = await legacyFixture(t);
  const controller = new AbortController();
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 40_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.interruptEstimate = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  const partial = await f.saved('delivery.json');
  assert.equal(partial.spendMicrousd, 40_000);
  assert.ok(Number.isInteger(partial.estimate.elapsedMs) && partial.estimate.elapsedMs >= 0);
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const check = f.state.selected.verified?.[0];
  assert.equal(check?.status, 'incomplete');
  assert.equal(check?.spendMicrousd, 40_000);
  assert.equal(check?.estimate?.elapsedMs, partial.estimate.elapsedMs);
  assert.equal(check?.estimate?.executionId, f.requests[0]!.executionId);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.equal(f.startBodies.length, 1);
});

test('an unattended pre-draft cap stop can publish the saved estimate through the interactive prompt', async (t) => {
  const f = await legacyFixture(t);
  f.state.estimateSpend = 51_000_000;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.equal((await f.saved('cap-pause.json')).spendMicrousd, 51_000_000);
  await assert.rejects(f.saved('delivery.json'), { code: 'ENOENT' });
  const paused = await f.saved('cap-pause.json');
  const scope = await f.saved('scope.json');
  delete scope.informalProof;
  await fs.writeFile(path.join(f.state.lastDirectory, 'scope.json'), canonicalTransportJson(scope) + '\n');
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.at(-1)!, /inventory differs/);
  assert.deepEqual(await f.saved('cap-pause.json'), paused);
  f.chooseReplies.push('publish');
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  const check = f.state.selected.verified?.[0];
  assert.equal(check?.status, 'incomplete');
  assert.equal(check?.spendMicrousd, 51_000_000);
  assert.equal(check?.estimate?.executionId, f.requests[0]!.executionId);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.equal(f.startBodies.length, 1);
});

test('a retry can finish the completion marker after preserving the full readable verification receipt', async (t) => {
  const f = await legacyFixture(t);
  f.state.estimateSpend = 51_000_000;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  const detailsPath = f.shown.find((line) => path.basename(line).startsWith('estimate-details-'));
  assert.ok(detailsPath);
  assert.deepEqual(JSON.parse(await fs.readFile(detailsPath, 'utf8')).blockers, [
    'Check the available arithmetic lemmas.',
  ]);
  const link = filesystem.link;
  let receiptPath = '';
  filesystem.link = async (oldPath, newPath) => {
    if (path.basename(String(newPath)) === 'verification-result.json') receiptPath = String(newPath);
    if (String(newPath) === path.join(f.state.lastDirectory, 'published.json'))
      throw new Error('Simulated interruption at the marker');
    return link(oldPath, newPath);
  };
  syncBuiltinESMExports();
  try {
    f.chooseReplies.push('publish');
    await assert.rejects(f.run('CH-40'), /Simulated interruption|publish/i);
  } finally {
    filesystem.link = link;
    syncBuiltinESMExports();
  }
  assert.match(
    f.shown.join('\n'),
    /Saved local verification result: incomplete\. Run verify again to finish publishing it\./
  );
  assert.ok(f.shown.includes(f.state.lastDirectory));
  assert.ok(receiptPath);
  const bytes = await fs.readFile(receiptPath);
  const check = JSON.parse(bytes.toString('utf8'));
  assert.equal(check.status, 'incomplete');
  await assert.rejects(f.saved('published.json'), { code: 'ENOENT' });
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(await fs.readFile(receiptPath), bytes);
  assert.equal((await f.saved('published.json')).id, check.id);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('publishing a saved partial checks its own embedded legacy proof before uploading it', async (t) => {
  const f = await legacyFixture(t);
  f.state.estimateSpend = 51_000_000;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  const directory = f.state.lastDirectory;
  const partial = await f.saved('cap-pause.json');
  const file = partial.files.find((entry: { relativePath: string }) =>
    entry.relativePath.startsWith('evidence/phase-')
  );
  assert.ok(file);
  const evidence = await f.saved('artifact-' + file.sha256);
  const parts = evidence.user.split('\n');
  const input = JSON.parse(parts.pop()!);
  const source = Buffer.from(f.options.receipt, 'utf16le').toString('utf8');
  input.informalProof = [
    {
      relativePath: 'proof.md',
      artifact: { id: fixtureId(84), sha256: verificationSha256(source), byteLength: Buffer.byteLength(source) },
      source,
    },
  ];
  evidence.user = [...parts, JSON.stringify(input)].join('\n');
  const bytes = Buffer.from(canonicalTransportJson(evidence) + '\n');
  file.sha256 = verificationSha256(bytes);
  file.byteLength = bytes.length;
  await fs.writeFile(path.join(directory, 'artifact-' + file.sha256), bytes, { mode: 0o600 });
  await fs.writeFile(path.join(directory, 'cap-pause.json'), canonicalTransportJson(partial) + '\n');
  f.chooseReplies.push('publish');
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.match(f.shown.at(-1)!, /credentials or private material/);
  assert.ok(!Array.from(f.uploads.values()).some((entry) => entry.sha256 === file.sha256));
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.equal(f.state.selected.verified?.length ?? 0, 0);
});

test('a paid unusable estimate records its exact phase in server history', async (t) => {
  const f = await legacyFixture(t);
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 125_000;
  f.state.rejectEstimateBeforeDispatch = true;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const check = f.state.selected.verified?.[0];
  assert.equal(check?.status, 'incomplete');
  assert.equal(check?.estimate?.spendMicrousd, 125_000);
  assert.equal(check?.estimate?.output, null);
  assert.match(check?.cause ?? '', /no usable output/);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('verification delivery refuses a results folder whose ownership changed', async (t) => {
  const f = await legacyFixture(t);
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 125_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.replaceResultsOwnerOnFinish = true;
  assert.equal(await f.run(f.index.attemptId, true), EXIT.setup);
  assert.match(f.shown.join('\n'), /results folder belongs to another attempt/);
  assert.doesNotMatch(f.shown.join('\n'), /\bch sync\b/);
  await assert.rejects(fs.lstat(path.join(f.resultsPath, 'lean')), { code: 'ENOENT' });
  await assert.rejects(f.saved('published.json'), { code: 'ENOENT' });
});

test('a staged delivery can be set aside explicitly while its immutable evidence stays', async (t) => {
  const f = await legacyFixture(t);
  const controller = new AbortController();
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 40_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.interruptEstimate = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  const prior = f.state.lastDirectory;
  const saved = await f.saved('delivery.json');
  f.state.rejectEstimateBeforeDispatch = false;
  f.state.estimateSpend = null;
  f.chooseReplies.push('aside');
  f.budgetReplies.push(null);
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  // #92 B5: a staged delivery is said to wait only for publishing.
  assert.match(
    f.shown.join('\n'),
    /Saved check ready to send\n(?:[^\n]*\n)?Continuing sends the saved check to ColdHarvest without more provider work/
  );
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(prior, 'delivery.json'), 'utf8')), saved);
  assert.match(await fs.readFile(path.join(prior, 'closed.json'), 'utf8'), /participant started a separate run/);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('#112: a staged delivery for a Windows-backed results folder is published from Linux without writing it', async (t) => {
  const f = await legacyFixture(t);
  const controller = new AbortController();
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 40_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.interruptEstimate = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  const prior = f.state.lastDirectory;
  await f.saved('delivery.json');
  f.state.rejectEstimateBeforeDispatch = false;
  f.state.estimateSpend = null;
  // #106: a saved verification, waiting or delivered, keeps the attempt's folder from being relocated.
  const attemptId = f.state.selected.attemptId;
  assert.ok((await savedVerificationAttempts(f.options.root)).has(attemptId));
  // The old drive may be disconnected: delivery uses the saved scope and never opens the folder.
  const moved = f.resultsPath + '-disconnected';
  await fs.rename(f.resultsPath, moved);
  const before = await fs.readdir(moved);
  let refreshed = false;
  const offered: string[][] = [];
  const windows = {
    ...f.options,
    ui: {
      ...f.options.ui,
      choose: ((message, choices, initial, signal) => {
        if (message.startsWith('Continue the saved verification of '))
          offered.push(choices.map(({ value }) => String(value)));
        return f.options.ui.choose(message, choices, initial, signal);
      }) as typeof f.options.ui.choose,
    },
    async resultsPathAllowed() {
      return false;
    },
    async refreshResults() {
      refreshed = true;
      return null;
    },
  };
  // Interactively, the participant can publish the saved check or cancel; nothing new can start.
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false }, windows), EXIT.ok, f.shown.join('\n'));
  assert.match(
    f.shown.join('\n'),
    /Continuing publishes the finished verification from Linux\. Its saved results folder is not changed/
  );
  assert.doesNotMatch(f.shown.join('\n'), /Next: /);
  assert.deepEqual(offered, [['continue', 'cancel']]);
  assert.equal(refreshed, false);
  await assert.rejects(fs.lstat(f.resultsPath), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(moved), before);
  await assert.rejects(fs.lstat(path.join(moved, 'lean')), { code: 'ENOENT' });
  const published = await f.saved('published.json');
  const receipt = JSON.parse(await fs.readFile(path.join(prior, 'verification-result.json'), 'utf8'));
  assert.equal(receipt.id, published.id);
  assert.equal(f.state.selected.verified?.at(-1)?.id, published.id);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.ok((await savedVerificationAttempts(f.options.root)).has(attemptId));
  // Once delivered, nothing is waiting: the folder still needs a supported location for new work.
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true }, windows), EXIT.setup);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('setting aside an unmeasured verification retains its receipt and starts a separate run', async (t) => {
  const f = await legacyFixture(t);
  f.state.unmeasured = true;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  const prior = f.state.lastDirectory;
  const receipt = await f.saved('estimate-receipt.json');
  assert.equal(receipt.receipt.spendMicrousd, null);
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  // #92 B5: unmeasured spend is said to be unavailable, never counted as nothing.
  const progress = await savedVerificationProgress(prior);
  assert.deepEqual({ ...progress, finished: [] }, { finished: [], restored: 0, spentMicrousd: 0, unknownSpend: true });
  // A review refused at its cap sent nothing; the paid retry beside it is the review.
  const refused = { ...receipt, failure: 'insufficient cap', recommendedMicrousd: 1_000_000, output: null };
  refused.receipt = { ...receipt.receipt, spendMicrousd: null };
  // Each attempt keeps its dispatch record, as a run writes it (the refusal's was never admitted).
  const dispatch = await f.saved('estimate-dispatch.json');
  await fs.writeFile(
    path.join(prior, 'review-dispatch.json'),
    JSON.stringify({ ...dispatch, admitted: false, recommendedMicrousd: 1_000_000 }),
    { mode: 0o600 }
  );
  await fs.writeFile(path.join(prior, 'review-receipt.json'), JSON.stringify(refused), { mode: 0o600 });
  await fs.mkdir(path.join(prior, 'review-retry-1'), { mode: 0o700 });
  const paid = { ...receipt, failure: null, output: { verdict: 'matches' } };
  paid.receipt = { ...receipt.receipt, spendMicrousd: 2_000_000 };
  await fs.writeFile(path.join(prior, 'review-retry-1', 'review-receipt.json'), JSON.stringify(paid), { mode: 0o600 });
  await fs.writeFile(path.join(prior, 'review-retry-1', 'review-dispatch.json'), JSON.stringify(dispatch), {
    mode: 0o600,
  });
  const reviewed = await savedVerificationProgress(prior);
  assert.ok(reviewed.finished.includes('statement review'), JSON.stringify(reviewed));
  assert.equal(reviewed.restored, 1);
  assert.equal(reviewed.spentMicrousd, 2_000_000);
  assert.equal(reviewed.unknownSpend, true);
  // A refusal whose receipt was lost still has its unadmitted dispatch: the retry is still the review.
  await fs.rm(path.join(prior, 'review-receipt.json'));
  const lost = await savedVerificationProgress(prior);
  assert.ok(lost.finished.includes('statement review'), JSON.stringify(lost));
  assert.equal(lost.spentMicrousd, 2_000_000);
  // An upgraded statement's qualified review supersedes it: both are paid, only the qualified one is reused.
  await fs.mkdir(path.join(prior, 'qualified-review'), { mode: 0o700 });
  await fs.writeFile(path.join(prior, 'qualified-review', 'review-receipt.json'), JSON.stringify(paid), {
    mode: 0o600,
  });
  await fs.writeFile(path.join(prior, 'qualified-review', 'review-dispatch.json'), JSON.stringify(dispatch), {
    mode: 0o600,
  });
  const upgraded = await savedVerificationProgress(prior);
  assert.equal(upgraded.spentMicrousd, 4_000_000);
  assert.equal(upgraded.restored, 1);
  f.state.unmeasured = false;
  f.chooseReplies.push('aside');
  f.budgetReplies.push(null);
  assert.equal(await f.run('CH-40'), EXIT.ok);
  const fresh = (await fs.readdir(f.root)).filter(
    (name) => name.startsWith('verify-') && path.join(f.root, name) !== prior
  );
  assert.equal(fresh.length, 1);
  await assert.rejects(fs.stat(path.join(f.root, fresh[0]!, 'estimate-dispatch.json')), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(prior, 'estimate-receipt.json'), 'utf8')), receipt);
  assert.match(await fs.readFile(path.join(prior, 'closed.json'), 'utf8'), /participant started a separate run/);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('replay of a lost start acknowledgment uses saved routes after a default change', async (t) => {
  const f = await fixture(t);
  f.state.failStartOnce = true;
  await assert.rejects(f.run('CH-40', true), /lost start acknowledgment/);
  f.options.defaultProvider = 'anthropic';
  f.confirmReplies.push(false);
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.startBodies, [f.startBodies[0], f.startBodies[0]]);
  assert.deepEqual(f.phases(), []);
  assert.ok(JSON.stringify(f.startBodies[0]).includes('openai'));
});

test('a new verification can select the other subscription without changing settings', async (t) => {
  for (const useFlag of [true, false]) {
    const f = await fixture(t);
    if (!useFlag) f.chooseReplies.push('anthropic');
    f.budgetReplies.push(null);
    f.state.failStartOnce = true;
    await assert.rejects(
      runVerificationCommand(
        { selector: 'CH-40', yes: useFlag, ...(useFlag && { formalizer: 'anthropic' }) },
        f.options
      ),
      /lost start acknowledgment/
    );
    assert.equal((f.startBodies[0] as { formalizer: string }).formalizer, 'anthropic');
    assert.equal(f.state.lanes.statement.profile.model.provider, 'anthropic');
    assert.equal(f.state.lanes.review.profile.model.provider, 'openai');
    assert.equal(f.options.defaultProvider, 'openai');
  }
});

test('verify V2 (CH-119): a rerun after a source-audit stop repairs the refused files with the recorded cause', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the prepared toolchain.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  delete f.options.onStatementCheckpoint;
  f.state.draftedSource = 'module\npublic theorem exactClaim : True := by sorry\n';
  const refused = 'module\ntheorem partialResult : True := True.intro\naxiom gap : False\n';
  let capture = true;
  const seeded: string[][] = [];
  const create = f.options.executor;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        const { request, directory } = prepared;
        if (request.task.launch.outputRole !== 'formalize') return native.dispatchLaunch(prepared, ...rest);
        // The sources the round's working directory starts from.
        seeded.push((args[2] ?? []).map(({ relativePath }) => relativePath));
        await writeUsageReport(directory, {
          estimateMicrousd: {
            ordinaryInput: 100,
            cacheRead: 0,
            cacheWrite: { low: 0, high: 0 },
            output: 0,
            total: { low: 100, high: 100 },
          },
        });
        let computation: { recordSha256: string } | undefined;
        if (capture) {
          const captured = path.join(directory, 'computation', 'files');
          await fs.mkdir(captured, { recursive: true, mode: 0o700 });
          const main = f.state.draftedSource.replace('sorry', 'trivial');
          await fs.writeFile(path.join(captured, 'Main.lean'), main, { mode: 0o600 });
          await fs.writeFile(path.join(captured, 'Partial.lean'), refused, { mode: 0o600 });
          const record = JSON.stringify({
            format: 'coldharvest-computation-record-v1',
            files: [
              { path: 'Main.lean', sha256: verificationSha256(main), byteLength: Buffer.byteLength(main) },
              { path: 'Partial.lean', sha256: verificationSha256(refused), byteLength: Buffer.byteLength(refused) },
            ],
            commands: [],
            omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
            omittedCommands: 0,
          });
          await fs.writeFile(path.join(directory, 'computation.json'), record, { mode: 0o600 });
          computation = { recordSha256: verificationSha256(record) };
        }
        return {
          identity: {
            executionId: request.executionId,
            taskId: request.task.id,
            sessionId: null,
            requestId: null,
            requestedModel: request.task.model.modelId,
            requestedEffort: request.task.model.effort,
            effectiveModel: null,
            effectiveEffort: null,
          },
          state: 'returned',
          failure: 'invalid_output',
          ...(computation && { computation }),
          directory,
          research: null,
          usage: null,
          observedTools: [],
        };
      },
    };
  };
  await f.run('CH-40', true);
  const first = f.state.selected.verified?.at(-1);
  assert.equal(first?.status, 'failed', first?.cause + '\n' + f.shown.join('\n'));
  assert.match(first.cause ?? '', /^Partial\.lean:3: Forbidden Lean source mechanism: axiom\./);
  capture = false;
  f.state.checkId = fixtureId(20);
  await runVerificationCommand({ selector: 'CH-40', yes: true }, f.options);
  const second = f.state.selected.verified?.at(-1);
  assert.equal(second?.reusedApprovalFrom, first.id, f.shown.join('\n'));
  assert.match(
    f.shown.join('\n'),
    new RegExp('Starting from the 2 Lean files of check ' + first.id + ', which stopped at the source audit')
  );
  // The repair round starts from the refused file, and is told why it was refused and what still fails.
  assert.ok(seeded.at(-1)?.includes('Partial.lean'), JSON.stringify(seeded));
  assert.ok(!seeded[0]?.includes('Partial.lean'), JSON.stringify(seeded));
  const repairInput = f.requests.filter((request) => request.task.launch.outputRole === 'formalize').at(-1)!.user;
  assert.match(
    repairInput,
    new RegExp('Check ' + first.id + ' stopped at the source audit before building these files')
  );
  assert.match(repairInput, /They still fail the audit:\\nPartial\.lean:3: Forbidden Lean source mechanism: axiom/);
  assert.match(repairInput, /Partial\.lean/);
});

test('a failed proof rerun reuses the approved statement and bills only its new proof', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the prepared toolchain.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  delete f.options.onStatementCheckpoint;
  f.state.statementSpend = 200;
  f.state.reviewSpend = 300;
  const lean = path.join(f.resultsPath, 'lean');
  await fs.mkdir(lean, { recursive: true });
  await fs.writeFile(path.join(lean, 'Related.lean'), 'theorem related : True := True.intro\n');
  let refuseProof = false;
  const partial = 'module\ntheorem partialResult : True := True.intro\n';
  const create = f.options.executor;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        const { request, directory } = prepared;
        if (request.task.launch.outputRole !== 'formalize') return native.dispatchLaunch(prepared, ...rest);
        await writeUsageReport(directory, {
          estimateMicrousd: {
            ordinaryInput: 100,
            cacheRead: 0,
            cacheWrite: { low: 0, high: 0 },
            output: 0,
            total: { low: 100, high: 100 },
          },
        });
        let computation: { recordSha256: string } | undefined;
        if (refuseProof) {
          const captured = path.join(directory, 'computation', 'files');
          await fs.mkdir(captured, { recursive: true, mode: 0o700 });
          await fs.writeFile(path.join(captured, 'Partial.lean'), partial, { mode: 0o600 });
          const record = JSON.stringify({
            format: 'coldharvest-computation-record-v1',
            files: [
              {
                path: 'Partial.lean',
                sha256: verificationSha256(partial),
                byteLength: Buffer.byteLength(partial),
              },
            ],
            commands: [],
            omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
            omittedCommands: 0,
          });
          await fs.writeFile(path.join(directory, 'computation.json'), record, { mode: 0o600 });
          computation = { recordSha256: verificationSha256(record) };
        }
        return {
          identity: {
            executionId: request.executionId,
            taskId: request.task.id,
            sessionId: null,
            requestId: null,
            requestedModel: request.task.model.modelId,
            requestedEffort: request.task.model.effort,
            effectiveModel: null,
            effectiveEffort: null,
          },
          state: 'returned',
          failure: refuseProof ? 'refusal' : 'invalid_output',
          ...(computation && { computation }),
          directory,
          research: null,
          usage: null,
          observedTools: [],
        };
      },
    };
  };
  await f.run('CH-40', true);
  const first = f.state.selected.verified?.at(-1);
  assert.ok(first?.review && first.proofExecutions.length, f.shown.join('\n'));
  // The back-translation and its judge are billed with the review (VF2).
  assert.equal(first.spendMicrousd, 1200);
  f.state.checkId = fixtureId(20);
  // go-v2.63: reusing the approved statement runs no new review, so a missing reviewer harness does not hold it up.
  await runVerificationCommand(
    { selector: 'CH-40', yes: true, formalizer: 'anthropic' },
    { ...f.options, installedHarnesses: async () => ['anthropic'] }
  );
  const second = f.state.selected.verified?.at(-1);
  assert.equal(second?.reusedApprovalFrom, first.id, f.shown.join('\n'));
  assert.deepEqual(second.review, first.review);
  assert.equal(second.spendMicrousd, 100);
  assert.equal(second.formalizer!.provider, 'anthropic');
  assert.deepEqual(f.phases(), [
    'verify_statement',
    'verify_review',
    'verify_backtranslate',
    'verify_backjudge',
    'formalize',
    'formalize',
  ]);
  const proofInputs = f.requests
    .filter((request) => request.task.launch.outputRole === 'formalize')
    .map((request) => request.user);
  for (const input of proofInputs) assert.match(input, /theorem related : True := True.intro/);
  f.state.checkId = fixtureId(23);
  f.chooseReplies.push('cancel');
  const starts = f.startBodies.length;
  await runVerificationCommand({ selector: 'CH-40', yes: false, formalizer: 'openai' }, f.options);
  assert.equal(f.startBodies.length, starts);
  f.chooseReplies.push('fresh');
  f.budgetReplies.push('');
  await runVerificationCommand({ selector: 'CH-40', yes: false, formalizer: 'openai' }, f.options);
  const fresh = f.state.selected.verified?.at(-1);
  assert.equal(fresh?.id, fixtureId(23), f.shown.join('\n'));
  assert.equal(fresh.reusedApprovalFrom, undefined);
  assert.equal(fresh.spendMicrousd, 1200);
  assert.deepEqual(f.phases().slice(-5), [
    'verify_statement',
    'verify_review',
    'verify_backtranslate',
    'verify_backjudge',
    'formalize',
  ]);
  // A subsequent release with different pins must still offer a fresh verification.
  f.state.checkId = fixtureId(21);
  f.options.toolchain = async () => ({ ...toolchain, evidence: { ...toolchain.evidence, mathlib: '9'.repeat(40) } });
  await runVerificationCommand({ selector: 'CH-40', yes: false, formalizer: 'openai' }, f.options);
  assert.match(f.shown.join('\n'), /needs a fresh draft and review/);
  assert.equal((await f.saved('reuse-approval.json')).use, false);
  assert.equal((await f.saved('closed.json')).reason, 'declined');

  refuseProof = true;
  f.options.toolchain = async () => toolchain;
  f.state.checkId = fixtureId(22);
  await runVerificationCommand({ selector: 'CH-40', yes: true, formalizer: 'openai' }, f.options);
  const stopped = f.state.selected.verified?.at(-1);
  assert.equal(stopped?.id, fixtureId(22), f.shown.join('\n'));
  assert.equal(stopped.status, 'incomplete');
  assert.match(stopped.cause!, /OpenAI stopped the proof under its safety policy/);
  assert.equal(stopped.checker, null);
  assert.equal(stopped.proofExecutions.length, 1);
  assert.ok([...f.uploads.values()].some((file) => file.sha256 === verificationSha256(partial)));
});

test('an API review whose measured retry the cap cannot cover keeps its paid failure and settles incomplete', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the prepared toolchain.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain, existing: true });
  const lane = f.lanes.review;
  f.state.lanes = verificationLanesSchema.parse({
    ...f.lanes,
    review: {
      ...lane,
      profile: { ...lane.profile, model: { ...lane.profile.model, mode: 'api_key', modelId: 'claude-sonnet-5-5' } },
    },
  });
  f.options.routes = [
    { provider: 'openai', mode: 'subscription' },
    { provider: 'anthropic', mode: 'api_key' },
  ];
  const create = f.options.executor;
  let calls = 0;
  f.options.executor = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(...args) {
        const outcome = await native.dispatchLaunch(...args);
        calls++;
        const { task } = args[0].request;
        const profile = new ProfileBudget(task.profile, Date.now(), [], task.launch).snapshot(null);
        return {
          ...outcome,
          profile: {
            ...profile,
            estimate: {
              kind: 'api_equivalent' as const,
              tokenMicrousd: calls === 1 ? 49_999_999 : 100,
              toolMicrousd: 0,
              pricingAsOf: '2026-12-01',
              pricingSource: 'https://example.org/fixture',
            },
          },
          ...(calls === 1 && { failure: 'rate_limited' as const, research: null }),
        };
      },
    };
  };
  // #63: API-key work runs through the native CLIs, with no per-request reservation to refuse and later raise. When
  // the cap cannot cover the one measured retry, the paid failure is kept and the verification settles incomplete.
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.equal(calls, 1);
  assert.match(f.shown.join('\n'), /Lean verification incomplete · The review phase returned no usable output\./);
  assert.doesNotMatch(f.shown.join('\n'), /Retrying the review once/);
  const root = f.state.lastDirectory;
  assert.equal((await savedVerificationProgress(root)).spentMicrousd, 49_999_999);
  const receipts = (await fs.readdir(root, { recursive: true })).filter((name) => name.endsWith('review-receipt.json'));
  assert.equal(receipts.length, 1, receipts.join(', '));
  const receipt = JSON.parse(await fs.readFile(path.join(root, receipts[0]!), 'utf8'));
  assert.deepEqual([receipt.failure, receipt.receipt.spendMicrousd], ['rate_limited', 49_999_999]);
});

test('a verification safety stop names its provider and keeps the original receipt', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the prepared toolchain.'),
  });
  assert.ok(toolchain);
  for (const phase of ['verify_statement', 'verify_review'] as const) {
    const f = await fixture(t, { toolchain });
    const create = f.options.executor;
    f.options.executor = (...args) => {
      const native = create(...args);
      return {
        ...native,
        async dispatchLaunch(prepared, ...rest) {
          const outcome = await native.dispatchLaunch(prepared, ...rest);
          return prepared.request.task.launch.outputRole === phase
            ? { ...outcome, failure: 'refusal', research: null }
            : outcome;
        },
      };
    };
    await f.run('CH-40', true);
    const check = f.state.selected.verified?.at(-1);
    const stop =
      phase === 'verify_statement'
        ? /OpenAI stopped the statement under its safety policy/
        : /Anthropic stopped the review under its safety policy/;
    assert.match(f.shown.join('\n'), stop);
    assert.ok(check?.cause && stop.test(check.cause));
    assert.match(check.cause, /receipt are saved/);
    assert.ok(phase === 'verify_review' ? check.review?.executionId : check.statementExecution?.executionId);
    assert.equal(f.phases().filter((item) => item === phase).length, 1);
    assert.equal(check.retriedExecutions, undefined);
    assert.doesNotMatch(f.shown.join('\n'), /retry with|switch providers/i);
  }
});

test('a measured operational failure gets one retry and a safety stop keeps its receipt', async (t) => {
  for (const problem of ['rate_limited', 'repeated_transport', 'refusal'] as const) {
    for (const phase of ['statement', 'review'] as const) {
      const f = await fixture(t);
      f.state.statementSpend = f.state.reviewSpend = 100;
      const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-'));
      const create = f.options.executor;
      let calls = 0;
      const executor: Options['executor'] = (...args) => {
        const native = create(...args);
        return {
          ...native,
          async dispatchLaunch(...args) {
            const result = await native.dispatchLaunch(...args);
            calls++;
            if (problem === 'repeated_transport') return { ...result, failure: 'transport', research: null };
            return calls === 1 ? { ...result, failure: problem, research: null } : result;
          },
        };
      };
      const input =
        phase === 'statement'
          ? { phase, context: f.context }
          : {
              phase,
              context: f.context,
              statement: {
                declaration: 'main',
                relativePath: 'Main.lean',
                elaboratedType: 'True',
                typeSha256: await verificationTypeDigest('True'),
                source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
                origin: { kind: 'written' as const },
              },
            };
      const run = (recoverOnly = false) =>
        runVerificationPhase(input, f.lanes[phase], phase === 'review' ? { typeRepresentation: 'True' } : {}, {
          directory,
          executor,
          recoverOnly,
          checkId: fixtureId(9),
          contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
          remainingMicrousd: 10_000_000,
          signal: t.signal,
        });
      const result = await run();
      assert.equal(calls, problem === 'refusal' ? 1 : 2);
      assert.equal(
        result.failure,
        problem === 'repeated_transport' ? 'transport' : problem === 'refusal' ? 'refusal' : null
      );
      if (problem === 'rate_limited') {
        assert.equal(result.earlier?.receipt.spendMicrousd, 100);
        assert.notEqual(result.earlier?.receipt.executionId, result.receipt.executionId);
      }
      if (phase === 'review') {
        const restored = await run(true);
        assert.deepEqual(restored.receipt, result.receipt);
        assert.deepEqual(restored.earlier, result.earlier);
      }
      await run();
      assert.equal(calls, problem === 'refusal' ? 1 : 2);
    }
  }
});

test('#179 (B2 panel): a recovered review settles its paid first call when its retry was prepared and never started', async (t) => {
  const f = await fixture(t);
  f.state.reviewSpend = 100;
  const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-'));
  const create = f.options.executor;
  let calls = 0;
  const executor: Options['executor'] = (...args) => {
    const native = create(...args);
    return {
      ...native,
      async dispatchLaunch(...args) {
        calls++;
        if (calls === 2) throw new Error('Stopped.');
        const result = await native.dispatchLaunch(...args);
        return { ...result, failure: 'rate_limited', research: null };
      },
    };
  };
  const statement = {
    declaration: 'main',
    relativePath: 'Main.lean',
    elaboratedType: 'True',
    typeSha256: await verificationTypeDigest('True'),
    source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
    origin: { kind: 'written' as const },
  };
  const run = (recoverOnly: boolean) =>
    runVerificationPhase(
      { phase: 'review', context: f.context, statement },
      f.lanes.review,
      { typeRepresentation: 'True' },
      {
        directory,
        executor,
        recoverOnly,
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
        remainingMicrousd: 10_000_000,
        signal: t.signal,
      }
    );
  // A client stopped between preparing the retry and starting its provider left only its dispatch.
  assert.equal((await run(false)).earlier?.receipt.spendMicrousd, 100);
  assert.equal(calls, 2);
  const retry = path.join(directory, 'review-operational-retry');
  const { executionId } = JSON.parse(await fs.readFile(path.join(retry, 'review-dispatch.json'), 'utf8'));
  for (const name of ['review-receipt.json', 'review-provider-start.json', 'review'])
    await fs.rm(path.join(retry, name), { recursive: true });
  for (const name of await fs.readdir(directory))
    if (name.startsWith('phase-' + executionId + '-')) await fs.rm(path.join(directory, name));
  assert.deepEqual(await fs.readdir(retry), ['review-dispatch.json']);
  const recovered = await run(true);
  assert.equal(calls, 2);
  assert.equal(recovered.failure, 'rate_limited');
  assert.equal(recovered.receipt.spendMicrousd, 100);
  assert.equal(recovered.earlier, null);
});

test('unknown usage on a safety stop reconciles the original receipt without resubmission', async (t) => {
  const f = await fixture(t);
  f.state.unmeasured = true;
  const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-'));
  let dispatched = 0;
  let recovered = 0;
  let original: Awaited<ReturnType<ReturnType<Options['executor']>['dispatchLaunch']>> | null = null;
  const executor: Options['executor'] = (...args) => {
    const native = f.options.executor(...args);
    return {
      ...native,
      async prepareLaunch(...args) {
        const prepared = await native.prepareLaunch(...args);
        await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared), {
          mode: 0o600,
        });
        return prepared;
      },
      async dispatchLaunch(...args) {
        dispatched++;
        original = await native.dispatchLaunch(...args);
        return { ...original, failure: 'refusal', research: null };
      },
      async recoverLaunch(prepared) {
        assert.ok(original);
        recovered++;
        await writeUsageReport(prepared.directory, {
          estimateMicrousd: {
            ordinaryInput: 100,
            cacheRead: 0,
            cacheWrite: { low: 0, high: 0 },
            output: 0,
            total: { low: 100, high: 100 },
          },
        });
        return original;
      },
    };
  };
  const run = () =>
    runVerificationPhase(
      { phase: 'statement', context: f.context },
      f.lanes.statement,
      {},
      {
        directory,
        executor,
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
        remainingMicrousd: 10_000_000,
        signal: t.signal,
      }
    );
  const initial = await run();
  assert.equal(initial.failure, 'refusal');
  assert.equal(initial.receipt.spendMicrousd, null);
  const restored = await run();
  assert.equal(restored.receipt.executionId, initial.receipt.executionId);
  assert.equal(restored.failure, 'refusal');
  assert.equal(restored.output, null);
  assert.equal(restored.receipt.spendMicrousd, 100);
  assert.deepEqual((await run()).receipt, restored.receipt);
  assert.equal(dispatched, 1);
  assert.equal(recovered, 1);
});

test('#179 W8o: a session that runs without its memory limit says so once in the run output, with why', async (t) => {
  const f = await fixture(t);
  const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-'));
  const executor: Options['executor'] = (...args) => {
    const native = f.options.executor(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, signal, events) {
        await events?.({ kind: 'memory', failure: 'address' }, signal);
        await events?.({ kind: 'memory', failure: 'address' }, signal);
        return native.dispatchLaunch(prepared, signal, events);
      },
    };
  };
  const lines: string[] = [];
  await runVerificationPhase(
    { phase: 'statement', context: f.context },
    f.lanes.statement,
    {},
    {
      directory,
      executor,
      checkId: fixtureId(9),
      contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
      remainingMicrousd: 10_000_000,
      signal: t.signal,
      report: async (message) => void lines.push(message),
    }
  );
  assert.deepEqual(
    lines.filter((line) => line.includes('memory limit')),
    ['The statement session ' + memoryScopeNotice('address')]
  );
});

test('V1: after a minimum spend, new work on an API key waits for the participant (asked, or paused with --yes)', async (t) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-minimum-confirm-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const lines: string[] = [];
  const asked: string[] = [];
  let answer: boolean | null = true;
  const ui = {
    line: async (text: string) => void lines.push(text),
    confirm: async (text: string) => (asked.push(text), answer),
  };
  const signal = new AbortController().signal;
  // Without a minimum nothing is asked.
  assert.equal(await confirmAfterMinimum(directory, 'proof attempt 3', true, ui, signal), true);
  assert.deepEqual([lines, asked], [[], []]);
  await fs.writeFile(path.join(directory, spendMinimumFile), '{}');
  // An API key's stop is money: its question says the stop cannot hold exactly, with no amount.
  assert.equal(await confirmAfterMinimum(directory, 'proof attempt 3', false, ui, signal), true);
  assert.equal(
    asked.at(-1),
    'Usage so far was not fully measured, so the stop on your API key cannot hold exactly. Start proof attempt 3?'
  );
  answer = null;
  assert.equal(await confirmAfterMinimum(directory, 'proof attempt 3', false, ui, signal), false);
  assert.deepEqual(lines, []);
  assert.equal(await confirmAfterMinimum(directory, 'proof attempt 3', true, ui, signal), false);
  assert.equal(
    lines.at(-1),
    'Usage so far was not fully measured, so the stop on your API key cannot hold exactly. Run verify interactively to start proof attempt 3.'
  );
});

test('V1 (CH-119): a subscription receipt saved without spend settles its priced usage as a labelled minimum, without a new dispatch', async (t) => {
  const f = await fixture(t);
  f.state.unmeasured = true;
  const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'phase-'));
  let dispatched = 0;
  let recovered = 0;
  let original: Awaited<ReturnType<ReturnType<Options['executor']>['dispatchLaunch']>> | null = null;
  const executor: Options['executor'] = (...args) => {
    const native = f.options.executor(...args);
    return {
      ...native,
      async prepareLaunch(...args) {
        const prepared = await native.prepareLaunch(...args);
        await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared), {
          mode: 0o600,
        });
        return prepared;
      },
      async dispatchLaunch(...args) {
        dispatched++;
        original = await native.dispatchLaunch(...args);
        return original;
      },
      async recoverLaunch(prepared) {
        assert.ok(original);
        recovered++;
        // The shape of CH-119's second proof attempt: every response priced, gaps the client cannot bound.
        await writeUsageReport(prepared.directory, {
          accounting: 'lower_bound',
          lowerBound: true,
          reasons: ['compaction_usage_unverified', 'attempts_without_usage', 'aggregate_exceeds_responses'],
          estimateMicrousd: {
            ordinaryInput: 1_328,
            cacheRead: 3_208_379,
            cacheWrite: { low: 9_935_072, high: 9_935_072 },
            output: 16_371_920,
            total: { low: 29_516_699, high: 29_516_699 },
          },
        });
        return original;
      },
    };
  };
  const run = () =>
    runVerificationPhase(
      { phase: 'statement', context: f.context },
      f.lanes.statement,
      {},
      {
        directory,
        executor,
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
        remainingMicrousd: 50_000_000,
        signal: t.signal,
      }
    );
  // An earlier client saved this receipt with its spend unknown.
  const initial = await run();
  assert.equal(initial.receipt.spendMicrousd, null);
  assert.equal(initial.spendMinimum, undefined);
  assert.equal(await spendIsMinimum(directory), false);
  const settled = await run();
  assert.equal(settled.receipt.executionId, initial.receipt.executionId);
  assert.equal(settled.receipt.spendMicrousd, 29_516_699);
  assert.equal(settled.spendMinimum, true);
  assert.ok(settled.output);
  assert.equal(await spendIsMinimum(directory), true);
  const restored = await run();
  assert.deepEqual(restored.receipt, settled.receipt);
  assert.equal(restored.spendMinimum, true);
  assert.deepEqual([dispatched, recovered], [1, 1]);
});

test('a disabled saved formalizer or reviewer names the required subscription and keeps the check', async (t) => {
  for (const disabled of ['openai', 'anthropic']) {
    await t.test(disabled, async (subtest) => {
      const f = await fixture(subtest);
      f.state.failStartOnce = true;
      await assert.rejects(f.run('CH-40', true), /lost start acknowledgment/);
      const routes = f.options.routes;
      f.options.routes = routes.filter(({ provider }) => provider !== disabled);
      f.options.defaultProvider = f.options.routes[0]!.provider;
      assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
      // #192 W8c: said before anything is asked, with what continuing it takes.
      const name = disabled === 'openai' ? 'OpenAI' : 'Anthropic';
      assert.match(
        f.shown.at(-1)!,
        new RegExp(
          `^This saved check uses OpenAI and Anthropic; ${name} \\(subscription\\) is not set up on this machine\\. Nothing was started\\. Enable it in ch setup, then run ch verify CH-40 again to continue it, or run ch verify CH-40 in an interactive terminal, without --yes, to set it aside and start a new check with ${disabled === 'openai' ? 'Anthropic' : 'OpenAI'}\\.$`
        )
      );
      assert.deepEqual(f.phases(), []);
      f.options.routes = routes;
      f.confirmReplies.push(false);
      assert.equal(await f.run('CH-40'), EXIT.ok);
      assert.deepEqual(f.startBodies.at(-1), f.startBodies[0]);
    });
  }
});

test('an estimate above the default still requires consent for the chosen cap', async (t) => {
  const f = await legacyFixture(t, { highSpend: 60_000_000 });
  f.budgetReplies.push(null);
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  // #92 B5: one question, which starts, re-caps or declines.
  assert.deepEqual(f.prompts, ['Start Lean verification?']);
  assert.equal((await f.saved('consent.json')).capMicrousd, null);
  assert.match((await f.saved('closed.json')).reason, /declined/);
});

test('keeping the default stop on an API key can pause with a paid estimate', async (t) => {
  const f = apiKeyReview(await legacyFixture(t, {}, 'api_key'));
  f.state.estimateSpend = 30_000_000;
  f.budgetReplies.push('');
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.ok(f.picks.flat().some(({ value }) => value === 'pause'));
  assert.equal((await f.saved('cap-pause.json')).spendMicrousd, 30_000_000);
  // #92 B5: the resume question and the restored line read what the saved run finished.
  assert.deepEqual(await savedVerificationProgress(f.state.lastDirectory), {
    finished: ['estimate'],
    restored: 1,
    spentMicrousd: 30_000_000,
    unknownSpend: false,
  });
  // A dispatch with no receipt yet may have reached its provider: its spend is unavailable.
  const proof = path.join(f.state.lastDirectory, 'proof-1');
  await fs.mkdir(proof, { mode: 0o700 });
  const estimated = await f.saved('estimate-receipt.json');
  await fs.writeFile(
    path.join(proof, 'proof-provider-start.json'),
    JSON.stringify({ executionId: estimated.receipt.executionId }),
    { mode: 0o600 }
  );
  assert.equal((await savedVerificationProgress(f.state.lastDirectory)).unknownSpend, true);
  await fs.rm(proof, { recursive: true });
  assert.equal((await savedVerificationProgress(f.state.lastDirectory)).unknownSpend, false);
  assert.deepEqual(f.phases(), ['verify_estimate']);
});

test('an interrupted cap decision can edit, pause or decline without repeating the estimate', async (t) => {
  for (const decision of ['edit', 'pause', 'decline']) {
    await t.test(decision, async (subtest) => {
      const f = apiKeyReview(await legacyFixture(subtest, {}, 'api_key'));
      const text = f.options.ui.inputText;
      f.state.estimateSpend = 30_000_000;
      f.budgetReplies.push('50');
      f.options.ui.inputText = async () => {
        throw new PromptCancelled();
      };
      await assert.rejects(f.run('CH-40'), PromptCancelled);
      f.options.ui.inputText = text;
      const choose = f.options.ui.choose;
      f.options.ui.choose = async (message, choices, initial, signal) =>
        choices.find(({ value }) => value === decision)?.value ?? choose(message, choices, initial, signal);
      f.budgetReplies.push('60');
      // #92 B5: the edited cap is the go-ahead itself, so that run continues to setup; declining the toolchain
      // install stops it before drafting.
      if (decision === 'edit') f.state.install = true;
      f.confirmReplies.push(false);
      const code = await f.run('CH-40');
      assert.equal(code, decision === 'pause' ? EXIT.setup : EXIT.ok);
      if (decision === 'pause') assert.equal((await f.saved('cap-pause.json')).spendMicrousd, 30_000_000);
      // The edited cap is the go-ahead itself: the prompt was asked twice, with no separate confirmation.
      if (decision === 'edit') {
        assert.equal(f.prompts.filter((prompt) => prompt.startsWith('Stop at how many dollars')).length, 2);
        assert.match(f.prompts.at(-1)!, /Install the pinned/);
      }
      assert.equal(
        f.prompts.some((prompt) => prompt.includes('Raise the stop')),
        false
      );
      assert.deepEqual(f.phases(), ['verify_estimate']);
    });
  }
});

test('cancelling the API-key stop prompt stops after the estimate', async (t) => {
  const f = apiKeyReview(await legacyFixture(t, {}, 'api_key'));
  const inputText = f.options.ui.inputText;
  f.state.estimateSpend = 2_000_000;
  f.budgetReplies.push('1');
  f.options.ui.inputText = async (_message, _initial, validate) => {
    assert.equal(validate('1'), undefined);
    assert.equal(validate('4'), undefined);
    throw new PromptCancelled();
  };
  await assert.rejects(f.run('CH-40'), PromptCancelled);
  await assert.rejects(f.saved('consent.json'), { code: 'ENOENT' });
  f.options.ui.inputText = inputText;
  f.budgetReplies.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.phases(), ['verify_estimate']);
  assert.equal((await f.saved('consent.json')).capMicrousd, null);
  assert.match(f.shown.join('\n'), /Informal proof: none archived for this result/);
});

test('a toolchain decline, absent default route, stale result and unknown spend stop before drafting', async (t) => {
  await t.test('toolchain decline', async (subtest) => {
    const f = await fixture(subtest);
    f.state.install = true;
    f.budgetReplies.push('');
    f.confirmReplies.push(false);
    assert.equal(await f.run(), EXIT.ok);
    assert.deepEqual(f.phases(), []);
    assert.match(f.shown.join('\n'), /Install pinned Lean .*Mathlib cache/);
    assert.match(f.prompts.at(-1)!, /Install the pinned/);
    // The check needs it, so on subscriptions Enter goes on; with an API key it does not.
    assert.deepEqual(f.preselected, [true]);
    const key = apiKeyReview(await fixture(subtest));
    key.state.install = true;
    key.budgetReplies.push('');
    assert.equal(await key.run(), EXIT.ok, key.shown.join('\n'));
    assert.match(key.prompts.at(-1)!, /Install the pinned/);
    assert.deepEqual(key.preselected, [false]);
  });
  await t.test('default unavailable', async (subtest) => {
    const f = await fixture(subtest);
    assert.equal(
      await runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, defaultProvider: 'missing' }),
      EXIT.setup
    );
    assert.equal(f.startBodies.length, 0);
  });
  await t.test('result changed', async (subtest) => {
    const f = await fixture(subtest);
    f.state.selected = { ...f.index, eligibleResultId: null };
    assert.equal(await f.run(f.index.attemptId, true), EXIT.setup);
    assert.equal(f.startBodies.length, 0);
  });
  await t.test('unmeasured estimate', async (subtest) => {
    const f = await legacyFixture(subtest);
    f.state.unmeasured = true;
    assert.equal(await f.run('CH-40'), EXIT.setup);
    assert.deepEqual(f.phases(), ['verify_estimate']);
    assert.match(f.shown.join('\n'), /spend is unavailable/);
    assert.equal(f.shown.at(-1), f.state.lastDirectory);
    assert.equal(f.prompts.length, 0);
    for (const name of ['consent.json', 'closed.json']) await assert.rejects(f.saved(name), { code: 'ENOENT' });
  });
});

test('pre-approval legacy drafts reuse their source and reconcile old reviews without resubmission', {
  skip: !toolchainRoot,
  timeout: 8 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned fixture.'),
  });
  assert.ok(toolchain);
  const structure =
    'module\npublic structure Label where\n  value : String := "example"\n' +
    'public def HasLabel (_label : Label) : Prop := True\n' +
    'public theorem exactClaim : HasLabel (Label.mk "example") := by sorry\n';
  const cases = {
    unreviewed: structure,
    'paid hidden field': structure,
    'paid unused binder': 'module\npublic theorem exactClaim (h : True) : True := by sorry\n',
    'paid inferred let type': 'module\npublic theorem exactClaim (n : Nat) : (have m := n; m) = n := by sorry\n',
    'paid inferred lambda type': 'module\npublic theorem exactClaim : (∃ k : Nat, k = 0) := by sorry\n',
    'paid explicit alias':
      'module\npublic abbrev Alias (_s : String) := Nat\n' +
      'public theorem exactClaim (n : Nat) : (have m : Alias "tag" := n; m) = n := by sorry\n',
    // Both the let annotation and the lambda domain are hidden, so the display never states Nat.
    'paid hidden lambda domain':
      'module\npublic theorem exactClaim : (let _f : Nat → Nat := fun x : Nat => x; True) := by sorry\n',
    // Without its annotation the displayed g keeps an implicit argument and g 0 no longer elaborates.
    'paid implicit binder':
      'module\npublic abbrev idNat {n : Nat} : Nat := n\n' +
      'public theorem exactClaim : (let g : Nat → Nat := @idNat; g 0 = 0) := by sorry\n',
    'paid capture only': structure,
    'paid envelope only': structure,
    'consented unstarted retry': structure,
    'paid retry without its refusal': structure,
  };
  for (const [kind, source] of Object.entries(cases)) {
    await t.test(kind, async (subtest) => {
      const apiReview = kind === 'consented unstarted retry' || kind === 'paid retry without its refusal';
      const f = await legacyFixture(subtest, { toolchain }, apiReview ? 'api_key' : undefined);
      f.state.draftedSource = source;
      if (apiReview) {
        const review = f.lanes.review;
        f.state.lanes = verificationLanesSchema.parse({
          ...f.lanes,
          review: {
            ...review,
            profile: {
              ...review.profile,
              model: { ...review.profile.model, mode: 'api_key', modelId: 'claude-sonnet-5-5' },
            },
          },
        });
        f.options.routes = [
          { provider: 'openai', mode: 'subscription' },
          { provider: 'anthropic', mode: 'api_key' },
        ];
      }
      f.options.onFrozenStatement = () => {};
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      const directory = f.state.lastDirectory;
      const checkpoint = await f.saved('statement.json');
      const historical = await freezeVerificationType(
        {
          leanPath: path.join(directory, checkpoint.projectDirectory ?? 'statement-project'),
          scratchRoot: directory,
          toolchain,
          signal: subtest.signal,
        },
        checkpoint.frozen.declaration,
        checkpoint.frozen.relativePath,
        undefined,
        'compact'
      );
      assert.notEqual(historical.frozen.elaboratedType, checkpoint.frozen.elaboratedType);
      delete checkpoint.draftPreparation;
      checkpoint.frozen = historical.frozen;
      Object.assign(checkpoint.statement, {
        typeSha256: historical.frozen.typeSha256,
        elaboratedType: historical.frozen.elaboratedType,
      });
      const oldBytes = Buffer.from(canonicalTransportJson(checkpoint) + '\n');
      await fs.writeFile(path.join(directory, 'statement.json'), oldBytes);
      delete f.options.onFrozenStatement;

      const saved = async (name: string) => JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
      const scope = await saved('scope.json');
      const raisedCap = checkpoint.capMicrousd + 123456;
      if (apiReview) {
        // A client before #63 reserved each API-key review and could refuse it unsent ('insufficient cap'). Since API-key
        // work runs through the native CLIs nothing refuses that way, so the legacy record is made here: a review
        // stopped before its dispatch, its saved admission then marked refused as that client saved it.
        const phaseOptions = {
          checkId: scope.draft.id,
          contextRef: scope.draft.context,
          directory,
          remainingMicrousd: 0,
          executor: f.options.executor,
        };
        const review = [
          { phase: 'review', context: f.context, statement: checkpoint.statement },
          f.state.lanes!.review,
          { typeRepresentation: historical.typeRepresentation },
        ] as const;
        const stop = new AbortController();
        await runVerificationPhase(...review, {
          ...phaseOptions,
          signal: stop.signal,
          beforeDispatch: async () => stop.abort(),
        }).catch(() => null);
        // The legacy refusal never prepared a request; this stand-in's preparation is not part of the history.
        assert.equal(f.requests.pop()?.task.launch.outputRole, 'verify_review');
        const dispatchPath = path.join(directory, 'review-dispatch.json');
        const legacy = JSON.parse(await fs.readFile(dispatchPath, 'utf8'));
        await fs.writeFile(
          dispatchPath,
          canonicalTransportJson({ ...legacy, admitted: false, recommendedMicrousd: 1_000_000 }),
          { mode: 0o600 }
        );
        for (const name of ['review-receipt.json', 'review-provider-start.json'])
          await fs.rm(path.join(directory, name), { force: true });
        const refused = await runVerificationPhase(...review, { ...phaseOptions, signal: subtest.signal });
        assert.equal(refused.failure, 'insufficient cap');
        const retry = path.join(directory, 'review-retry-1');
        await fs.mkdir(retry, { mode: 0o700 });
        await fs.writeFile(path.join(retry, 'cap.json'), canonicalTransportJson({ capMicrousd: raisedCap }), {
          mode: 0o600,
        });
        if (kind === 'paid retry without its refusal') {
          // The review ran under the raised cap. Then the root refusal receipt is lost.
          const paid = await runVerificationPhase(
            { phase: 'review', context: f.context, statement: checkpoint.statement },
            f.state.lanes!.review,
            { typeRepresentation: historical.typeRepresentation },
            {
              checkId: scope.draft.id,
              contextRef: scope.draft.context,
              directory: retry,
              evidenceDirectory: directory,
              remainingMicrousd: raisedCap,
              executor: f.options.executor,
              signal: subtest.signal,
            }
          );
          assert.equal(paid.failure, null);
          await fs.unlink(path.join(directory, 'review-receipt.json'));
        }
      } else if (kind !== 'unreviewed') {
        f.state.reviewSpend = 700000;
        let receiptAvailable = true;
        const create = f.options.executor;
        let outcome: Awaited<ReturnType<ReturnType<typeof create>['dispatchLaunch']>> | null = null;
        f.options.executor = (...args) => {
          const executor = create(...args);
          const prepare = executor.prepareLaunch.bind(executor);
          const dispatch = executor.dispatchLaunch.bind(executor);
          executor.prepareLaunch = async (...args) => {
            const prepared = await prepare(...args);
            await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared), {
              mode: 0o600,
            });
            return prepared;
          };
          executor.dispatchLaunch = async (...args) => {
            outcome = await dispatch(...args);
            return outcome;
          };
          executor.recoverLaunch = async () => (receiptAvailable ? outcome : null);
          return executor;
        };
        const earlier = await runVerificationPhase(
          { phase: 'review', context: f.context, statement: checkpoint.statement },
          f.lanes.review,
          { typeRepresentation: historical.typeRepresentation },
          {
            checkId: scope.draft.id,
            contextRef: scope.draft.context,
            directory,
            remainingMicrousd: checkpoint.capMicrousd,
            executor: f.options.executor,
            signal: subtest.signal,
            evidenceDirectory: directory,
          }
        );
        assert.equal(earlier.receipt.spendMicrousd, f.state.reviewSpend);
        await fs.unlink(path.join(directory, 'review-receipt.json'));
        if (kind === 'paid hidden field') {
          const assertPending = async () => {
            for (const name of ['review-receipt.json', 'delivery.json', 'approval.json', 'closed.json'])
              await assert.rejects(saved(name), { code: 'ENOENT' });
          };
          const dispatchPath = path.join(directory, 'review-dispatch.json');
          const dispatchBytes = await fs.readFile(dispatchPath);
          const altered = JSON.parse(dispatchBytes.toString());
          const split = altered.request.user.lastIndexOf('\n') + 1;
          const input = JSON.parse(altered.request.user.slice(split));
          input.typeRepresentation += ' ';
          altered.request.user = altered.request.user.slice(0, split) + canonicalTransportJson(input);
          await fs.writeFile(dispatchPath, canonicalTransportJson(altered));
          assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
          assert.match(f.shown.at(-1)!, /historical review is not bound/);
          await assertPending();
          await fs.writeFile(dispatchPath, dispatchBytes);

          const damaged = structuredClone(checkpoint);
          damaged.frozen.typeRepresentationSha256 = '0'.repeat(64);
          await fs.writeFile(path.join(directory, 'statement.json'), canonicalTransportJson(damaged));
          assert.equal(await f.run('CH-40', true), EXIT.setup);
          assert.match(f.shown.join('\n'), /saved statement could not be reproduced/);
          await assertPending();
          await fs.writeFile(path.join(directory, 'statement.json'), oldBytes);

          f.options.onFrozenStatement = () => assert.fail('An incompatible paid review cannot pass the source gate.');
          assert.equal(await f.run('CH-40', true), EXIT.setup);
          await assertPending();
          delete f.options.onFrozenStatement;
          // Only the adapter's result survived. Without a matching preparation it cannot yet be priced.
          const execution = path.join(directory, 'review', earlier.receipt.executionId);
          const preparation = path.join(execution, 'prepared.json');
          const bytes = await fs.readFile(preparation);
          await fs.unlink(preparation);
          await fs.unlink(path.join(directory, 'review-provider-start.json'));
          await fs.writeFile(path.join(execution, 'outcome.pending'), '{}', { mode: 0o600 });
          receiptAvailable = false;
          assert.equal(await f.run('CH-40', true), EXIT.connectivity);
          assert.equal((await saved('review-receipt.json')).receipt.spendMicrousd, null);
          for (const missing of ['delivery.json', 'approval.json', 'closed.json'])
            await assert.rejects(saved(missing), { code: 'ENOENT' });
          await fs.writeFile(preparation, bytes, { mode: 0o600 });
          receiptAvailable = true;
        }
        if (kind === 'paid capture only' || kind === 'paid envelope only') {
          // Both start markers, the preparation and the outcome are gone. Only streamed output survives,
          // or only the phase envelope published beside the run's other evidence.
          const execution = path.join(directory, 'review', earlier.receipt.executionId);
          await fs.rm(execution, { recursive: true });
          if (kind === 'paid capture only') {
            await fs.mkdir(execution, { mode: 0o700 });
            await fs.writeFile(path.join(execution, 'response-1.pending.sse'), 'data: {}\n\n', { mode: 0o600 });
          }
          await fs.unlink(path.join(directory, 'review-provider-start.json'));
          assert.ok(await readVerificationPhaseResearch(directory, earlier.receipt));
        }
      }
      const code = await f.run('CH-40', true);
      // VF2: only a review that approves is back-translated and judged.
      const approves = [
        'unreviewed',
        'paid unused binder',
        'paid inferred let type',
        'paid inferred lambda type',
      ].includes(kind);
      assert.deepEqual(f.phases(), [
        'verify_estimate',
        'verify_statement',
        'verify_review',
        ...(approves ? ['verify_backtranslate', 'verify_backjudge'] : []),
      ]);
      assert.deepEqual(await fs.readFile(path.join(directory, 'statement.json')), oldBytes);
      if (kind === 'paid retry without its refusal') {
        // The saved retry is reconciled in place. This API fixture has no usage profile, so it stays pending.
        assert.equal(code, EXIT.setup, f.shown.join('\n'));
        assert.match(f.shown.join('\n'), /provider spend is unavailable/);
        for (const missing of ['qualified-review', 'delivery.json', 'approval.json', 'closed.json'])
          await assert.rejects(fs.stat(path.join(directory, missing)), { code: 'ENOENT' });
      } else if (kind === 'consented unstarted retry') {
        const admitted = await saved('qualified-review/review-dispatch.json');
        assert.equal(admitted.admitted, true);
        assert.equal(
          admitted.remainingMicrousd,
          raisedCap - checkpoint.estimate.spendMicrousd - checkpoint.statementExecution.spendMicrousd
        );
        // This API fixture returns a verdict without a usage profile. The paid review stays pending.
        assert.equal(code, EXIT.setup, f.shown.join('\n'));
        assert.match(f.shown.join('\n'), /provider spend is unavailable/);
        await assert.rejects(saved('approval.json'), { code: 'ENOENT' });
      } else if (kind === 'paid capture only' || kind === 'paid envelope only') {
        assert.equal(code, EXIT.connectivity, f.shown.join('\n'));
        assert.equal((await saved('review-receipt.json')).receipt.spendMicrousd, null);
        for (const missing of ['qualified-review', 'delivery.json', 'approval.json', 'closed.json'])
          await assert.rejects(fs.stat(path.join(directory, missing)), { code: 'ENOENT' });
      } else if (
        ['paid hidden field', 'paid explicit alias', 'paid hidden lambda domain', 'paid implicit binder'].includes(kind)
      ) {
        assert.ok(await fs.stat(path.join(directory, 'delivery.json')), f.shown.join('\n'));
        const delivery = await saved('delivery.json');
        assert.equal(delivery.status, 'incomplete');
        assert.equal(delivery.review.spendMicrousd, f.state.reviewSpend);
        assert.equal(delivery.review.typeSha256, historical.frozen.typeSha256);
        await assert.rejects(saved('approval.json'), { code: 'ENOENT' });
      } else {
        assert.equal(code, EXIT.ok, f.shown.join('\n'));
        const approval = await saved('approval.json');
        assert.equal(approval.frozen.typeRenderingFormat, kind === 'unreviewed' ? 'qualified-v1' : undefined);
        assert.equal(approval.review.spendMicrousd, f.state.reviewSpend);
        assert.equal(approval.statement.source.sha256, checkpoint.statement.source.sha256);
        assert.equal(approval.review.typeSha256, approval.frozen.typeSha256);
      }
    });
  }
});

test('CH-186214 and CH-124192: one module from draft through resumed review, blind translation and proof', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain, verdict: 'stronger' });
  const draft = [
    'import Mathlib.Data.Nat.Basic',
    'structure Mapping where',
    '  f : Nat → Nat',
    '  law : ∀ n, f n = n',
    'def simple : Mapping where',
    '  f n := 0 + n',
    '  law n := by simp',
    'section',
    'variable {A B : Type} [Inhabited A] [Inhabited B] -- do not disclose',
    'def pair : A × B := (default, default)',
    'end',
    'theorem unrelated : True := trivial',
    'theorem exactClaim : simple.f 1 = 1 ∧ (pair : Nat × Bool) = (0, false) := by sorry',
    '',
  ].join('\n');
  const prepared = proofMainSource(draft);
  assert.notEqual(draft, prepared);
  f.state.draftedSource = draft;
  f.options.onFrozenStatement = () => {};
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const directory = f.state.lastDirectory;
  const checkpoint = await f.saved('statement.json');
  const original = await fs.readFile(path.join(directory, 'statement.lean'), 'utf8');
  assert.equal(original, prepared);
  assert.equal(checkpoint.statement.source.sha256, verificationSha256(prepared));
  assert.equal(checkpoint.draftPreparation.submittedSourceSha256, verificationSha256(draft));
  assert.deepEqual(f.phases(), ['verify_statement']);

  // The same theorem as a legacy file has the same printed type, but Lean abstracts the field proof differently.
  const legacy = path.join(directory, 'legacy');
  await fs.mkdir(legacy, { mode: 0o700 });
  await fs.writeFile(path.join(legacy, 'Main.lean'), draft, { mode: 0o600 });
  const before = await freezeVerificationType(
    { leanPath: legacy, scratchRoot: directory, toolchain, signal: t.signal },
    'exactClaim',
    'Main.lean'
  );
  assert.equal(before.frozen.typeSha256, checkpoint.frozen.typeSha256);
  assert.notEqual(before.frozen.typeRepresentationSha256, checkpoint.frozen.typeRepresentationSha256);

  delete f.options.onFrozenStatement;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge']);
  const approval = verificationApproval.parse(await f.saved('approval.json'));
  assert.deepEqual(approval.frozen, checkpoint.frozen);
  assert.equal(approval.fidelity?.label, 'disputed');
  assert.equal(await fs.readFile(path.join(f.resultsPath, 'lean', 'Main.lean'), 'utf8'), prepared);
  const input = (index: number) => JSON.parse(f.requests[index]!.user.split('Task input (JSON):\n')[1]!);
  const review = input(1);
  assert.equal(review.statement.source.sha256, verificationSha256(prepared));
  assert.equal(verificationSha256(review.typeRepresentation), approval.frozen.typeRepresentationSha256);
  assert.equal(auxiliaryProofDifference(before.typeRepresentation, review.typeRepresentation), null);
  assert.ok(
    definitionDrift(before.typeRepresentation, review.typeRepresentation, 'exactClaim')?.some(
      (item) => item.declaration === 'simple' && item.change === 'value'
    )
  );
  const blind = input(2);
  assert.deepEqual(Object.keys(blind).sort(), ['definitions', 'elaboratedType', 'phase', 'typeSha256']);
  assert.equal(blind.elaboratedType, approval.frozen.elaboratedType);
  assert.equal(blind.typeSha256, approval.frozen.typeSha256);
  assert.deepEqual(
    blind.definitions.map((d: { name: string }) => d.name),
    ['Mapping', 'simple', 'pair']
  );
  assert.equal(
    blind.definitions[2].source,
    'variable {A B : Type} [Inhabited A] [Inhabited B]\n\ndef pair : A × B := (default, default)'
  );
  assert.doesNotMatch(
    f.requests[2]!.user,
    /do not disclose|unrelated|exactClaim|sorry|Synthetic independent review|Every natural/
  );

  // The next invocation must re-elaborate before it even prepares the proof. Stop at that boundary.
  delete f.options.onStatementCheckpoint;
  const create = f.options.executor;
  const stop = new AbortController();
  f.options.signal = stop.signal;
  let seen = 0;
  f.options.executor = (...args) => {
    const adapter = create(...args);
    return {
      ...adapter,
      async prepareLaunch(request, signal) {
        if (request.task.launch.outputRole !== 'formalize') return adapter.prepareLaunch(request, signal);
        const recheck = JSON.parse(await fs.readFile(path.join(directory, 'module-statement.json'), 'utf8'));
        assert.equal(recheck.outcome, 'equal');
        assert.equal(recheck.typeRepresentationSha256, approval.frozen.typeRepresentationSha256);
        assert.equal(recheck.approvedSourceSha256, recheck.convertedSourceSha256);
        assert.equal(args[2]?.find((file) => file.relativePath === 'Main.lean')?.bytes.toString(), prepared);
        assert.equal(JSON.parse(request.user.split('Task input (JSON):\n')[1]!).approvedMain.source, prepared);
        seen++;
        stop.abort();
        throw new DOMException('This operation was aborted', 'AbortError');
      },
    };
  };
  await f.run('CH-40', true).catch((error) => {
    if (error.name !== 'AbortError') throw error;
  });
  assert.equal(seen, 1, f.shown.join('\n'));
  assert.equal(await deriveModuleStatement(directory, approval, null as never, t.signal), null);

  // A request was saved before that interruption, but the provider never started. A failed recheck
  // must still prevent dispatch at this boundary, even if the request is ready to resume.
  const round = path.join(directory, 'proof-1');
  await fs.access(path.join(round, 'proof-dispatch.json'));
  const cache = path.join(directory, 'module-statement.json');
  const { typeRepresentationSha256: _table, ...key } = JSON.parse(await fs.readFile(cache, 'utf8'));
  await fs.writeFile(cache, JSON.stringify({ ...key, outcome: 'failed', cause: 'Synthetic recheck failed' }));
  f.options.signal = t.signal;
  f.options.executor = (...args) => ({
    ...create(...args),
    async dispatchLaunch() {
      assert.fail('A failed recheck must block the saved request.');
    },
  });
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const stopped = f.state.selected.verified?.[0];
  assert.equal(stopped?.status, 'incomplete');
  assert.match(stopped.cause!, /Synthetic recheck failed/);
  assert.equal(stopped.fidelity?.label, 'disputed');
  assert.deepEqual(stopped.proofExecutions, []);
  await assert.rejects(fs.access(path.join(round, 'proof-provider-start.json')), { code: 'ENOENT' });

  // An older approval remains bound to the original file. Its changed definition is named and never approved.
  await fs.writeFile(path.join(legacy, 'statement.lean'), draft, { mode: 0o600 });
  const oldProject = path.join(legacy, 'statement-project');
  await fs.mkdir(oldProject, { mode: 0o700 });
  await fs.writeFile(path.join(oldProject, 'Main.lean'), draft, { mode: 0o600 });
  const { draftPreparation: _prepared, projectDirectory: _dir, ...prior } = approval;
  const old = {
    ...prior,
    frozen: before.frozen,
    sources: verificationInventory(await captureVerificationSources(oldProject)),
    statement: {
      ...approval.statement,
      source: { ...approval.statement.source, sha256: verificationSha256(draft), byteLength: Buffer.byteLength(draft) },
    },
  };
  await fs.writeFile(
    path.join(legacy, 'phase-' + old.review.executionId + '-test.json'),
    JSON.stringify({
      user:
        'Current date: 2026-12-18\n\nTask input (JSON):\n' +
        JSON.stringify({ phase: 'review', typeRepresentation: before.typeRepresentation }),
    }),
    { mode: 0o600 }
  );
  await assert.rejects(
    deriveModuleStatement(legacy, old, toolchain, t.signal),
    (error: unknown) =>
      error instanceof ModuleStatementFailure && error.permanent && /simple \(value\)/u.test(error.message)
  );
  assert.equal(await fs.readFile(path.join(legacy, 'statement.lean'), 'utf8'), draft);
});

test('CH-125565: block impossible generated drafts before review and reconcile paid work without redispatch', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const draft = [
    'module',
    '@[expose] public section',
    'structure Law (n : Nat) : Prop where',
    '  zero : n = 0',
    'def Hidden (n : Nat) : Prop := Law n',
    'theorem exactClaim (n : Nat) (h : Hidden n) : ∃ m : Nat, Law m := by sorry',
    '',
  ].join('\n');
  const cause = /restatement and joint witness.*Law.*transparent predicates/;
  const fresh = await fixture(t, { toolchain });
  fresh.state.statementSpend = 125_000;
  fresh.state.draftedSource = draft;
  assert.equal(await fresh.run('CH-40', true), EXIT.setup, fresh.shown.join('\n'));
  assert.deepEqual(fresh.phases(), ['verify_statement']);
  assert.match(fresh.requests[0]!.system, /transparent defs/);
  const failed = fresh.state.selected.verified![0]!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.cause!, cause);
  assert.equal(failed.spendMicrousd, 125_000);
  assert.deepEqual(failed.proofExecutions, []);
  await assert.rejects(fresh.saved('approval.json'), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(fresh.state.lastDirectory, 'statement.lean'), 'utf8'), draft);

  // Recreate a preflight-free client's checkpoint and paid phases in isolated state.
  for (const history of ['review', 'translation', 'judge', 'approval', 'interrupted'] as const) {
    await t.test(history, async (subtest) => {
      const f = await fixture(subtest, { toolchain });
      f.state.draftedSource = draft;
      f.state.statementSpend = 125_000;
      f.state.reviewSpend = 200_000;
      f.options.onFrozenStatement = () => assert.fail('A blocked draft must not appear ready for review.');
      assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
      delete f.options.onFrozenStatement;
      delete f.options.onStatementCheckpoint;
      assert.match(f.shown.join('\n'), cause);
      const directory = f.state.lastDirectory;
      const write = async (name: string, value: unknown) => {
        const text = canonicalTransportJson(value) + '\n';
        await fs.writeFile(path.join(directory, name), text, { mode: 0o600 });
        return text;
      };
      const projectDirectory = (await fs.readdir(directory)).find((p) => p.startsWith('statement-project-'))!;
      const leanPath = path.join(directory, projectDirectory);
      const { frozen, typeRepresentation } = await freezeVerificationType(
        { leanPath, scratchRoot: directory, toolchain, signal: subtest.signal },
        'exactClaim',
        'Main.lean'
      );
      const { draft: scope, informalProof } = await f.saved('scope.json');
      const { capMicrousd } = await f.saved('consent.json');
      const { declaration, relativePath, typeSha256, elaboratedType } = frozen;
      const statement = {
        declaration,
        relativePath,
        typeSha256,
        elaboratedType,
        origin: { kind: 'written' as const },
        source: { id: scope.id, sha256: verificationSha256(draft), byteLength: Buffer.byteLength(draft) },
      };
      const checkpoint = {
        projectDirectory,
        frozen,
        statement,
        estimate: null,
        capMicrousd,
        toolchain: toolchain.evidence,
        sources: verificationInventory(await captureVerificationSources(leanPath)),
        statementExecution: (await f.saved('statement-receipt.json')).receipt,
      };
      const old = await write('statement.json', checkpoint);
      const phase = {
        directory,
        evidenceDirectory: directory,
        checkId: scope.id,
        contextRef: scope.context,
        signal: subtest.signal,
        executor: f.options.executor,
        remainingMicrousd: capMicrousd,
      };
      const reviewed = await runVerificationPhase(
        { phase: 'review', context: f.context, statement },
        f.lanes.review,
        { typeRepresentation, typeRepresentationFormat: frozen.typeRepresentationFormat },
        phase
      );
      const prior = await fs.readFile(path.join(directory, 'review-receipt.json'));
      const lanes = backTranslationLanes(f.lanes.review);
      const translationOptions = { ...phase, targetVersionId: f.context.attempt.problem.targetVersionId };
      const translated =
        history === 'review'
          ? null
          : await runVerificationPhase(
              {
                phase: 'backtranslate',
                typeSha256,
                elaboratedType,
                definitions: [
                  { name: 'Law', source: 'structure Law (n : Nat) : Prop where\n  zero : n = 0' },
                  { name: 'Hidden', source: 'def Hidden (n : Nat) : Prop := Law n' },
                ],
              },
              lanes.translate,
              {},
              translationOptions
            );
      const judged =
        history === 'review' || history === 'translation'
          ? null
          : await runVerificationPhase(
              {
                phase: 'backjudge',
                statement,
                context: f.context,
                translation: 'Synthetic back-translation of the Lean type.',
              },
              lanes.judge,
              {},
              translationOptions
            );
      if (history === 'review' || history === 'translation' || history === 'judge') {
        const previous = f.phases();
        await f.run('CH-40', true);
        assert.deepEqual(f.phases(), previous);
        const check = f.state.selected.verified![0]!;
        assert.ok(check, f.shown.join('\n'));
        assert.equal(check.status, 'incomplete');
        assert.match(check.cause!, cause);
        assert.equal(check.review?.executionId, reviewed.receipt.executionId);
        assert.equal(check.spendMicrousd, judged ? 725_000 : translated ? 525_000 : 325_000);
        assert.equal(check.backTranslation?.translation.executionId, translated?.receipt.executionId);
        assert.equal(check.backTranslation?.judge?.executionId, judged?.receipt.executionId);
        assert.deepEqual(check.proofExecutions, []);
        await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
      } else {
        const { kind: _kind, catalogClaim: _absent, ...verdict } = (await f.saved('review-receipt.json')).output;
        const approval = verificationApproval.parse({
          ...checkpoint,
          sameProvider: false,
          review: { ...reviewed.receipt, typeSha256, ...verdict },
          backTranslation: backTranslationRecord(typeSha256, translated!, judged),
          fidelity: { label: 'matches', unread: [], redraft: null },
        });
        const approved = await write('approval.json', approval);
        const cached = await write('module-statement.json', {
          converter: 'module-v1',
          outcome: 'equal',
          toolchain: toolchain.evidence,
          approvedSourceSha256: statement.source.sha256,
          convertedSourceSha256: statement.source.sha256,
          typeRepresentationSha256: frozen.typeRepresentationSha256,
        });
        // This old approval is already in module form. Its equal table predates the preflight.
        let interrupted: string | undefined;
        if (history === 'interrupted') {
          // Round one was cancelled after provider start. Round two saved a request before starting.
          for (const n of [1, 2]) {
            const round = path.join(directory, 'proof-' + n);
            await fs.mkdir(round, { mode: 0o700 });
            await write('proof-' + n + '/admission.json', { capMicrousd });
            await assert.rejects(
              runVerificationPhase(
                { phase: 'proof', context: f.context, capMicrousd, approved: { statement, review: approval.review } },
                f.lanes.proof,
                { projectFiles: checkpoint.sources, informalProof: informalProof.files },
                {
                  ...phase,
                  directory: round,
                  beforeDispatch: async () => {
                    throw new Error('Saved request');
                  },
                }
              ),
              /Saved request/
            );
          }
          const { executionId } = JSON.parse(
            await fs.readFile(path.join(directory, 'proof-1/proof-dispatch.json'), 'utf8')
          );
          await write('proof-1/proof-provider-start.json', { executionId });
          interrupted = await write('proof-1/proof-receipt.json', {
            receipt: { executionId, route: verifyExecutionRoute(f.lanes.proof), spendMicrousd: 75_000 },
            interrupted: true,
            unsent: false,
            output: null,
            failure: 'cancelled',
          });
        }
        const before = f.phases();
        const create = f.options.executor;
        f.options.executor = (...args) => ({
          ...create(...args),
          async dispatchLaunch() {
            return assert.fail('The stale approval must not send a proof.');
          },
        });
        await f.run('CH-40', true);
        const check = f.state.selected.verified![0]!;
        assert.ok(check, f.shown.join('\n'));
        assert.equal(check.status, 'incomplete');
        assert.match(check.cause!, cause);
        if (interrupted) {
          assert.deepEqual(check.proofExecutions, [JSON.parse(interrupted).receipt]);
          assert.equal(check.spendMicrousd, 800_000);
          assert.equal(await fs.readFile(path.join(directory, 'proof-1/proof-receipt.json'), 'utf8'), interrupted);
          await assert.rejects(fs.access(path.join(directory, 'proof-2/proof-provider-start.json')), {
            code: 'ENOENT',
          });
          // A new interactive verification should offer a fresh draft. Decline it here.
          await f.run('CH-40');
          assert.ok(!f.prompts.some((text) => text.startsWith('Use the statement approved in check ')));
        } else {
          assert.equal(check.spendMicrousd, 725_000);
          assert.deepEqual(f.phases(), before);
          assert.deepEqual(check.proofExecutions, []);
          await assert.rejects(fs.access(path.join(directory, 'proof-1/proof-dispatch.json')), { code: 'ENOENT' });
        }
        assert.equal(await fs.readFile(path.join(directory, 'approval.json'), 'utf8'), approved);
        assert.equal(await fs.readFile(path.join(directory, 'module-statement.json'), 'utf8'), cached);
      }
      assert.equal(await fs.readFile(path.join(directory, 'statement.json'), 'utf8'), old);
      assert.deepEqual(await fs.readFile(path.join(directory, 'review-receipt.json')), prior);
    });
  }
});

test('CH-125753: a statement whose warnings fail every final build stops before review, or before its next round', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  // The handoff's synthetic definitions: an unused binder and universes that only occur together, each a warning the
  // draft build allows and the final `--wfail` proof build refuses. The clean control differs only there.
  const clean = [
    'module',
    '@[expose] public section',
    'abbrev Arrows (X : Type) := ∀ (_l : X) (r : X), r = r',
    'abbrev Pair.{v,w} : (let _ := Type v; Type (max (v+1) (w+1))) := Type v × Type w',
    // Lean's unused-variable linter skips a command with `sorry`: a hypothesis only a proof uses is not refused.
    'theorem exactClaim (n : Nat) : True := by',
    '  sorry',
    '',
  ].join('\n');
  const draft = clean.replace('(_l : X)', '(l : X)').replace(' : (let _ := Type v; Type (max (v+1) (w+1)))', '');
  const control = await fixture(t, { toolchain });
  control.state.draftedSource = clean;
  control.options.onFrozenStatement = () => {};
  assert.equal(await control.run('CH-40', true), EXIT.ok, control.shown.join('\n'));
  assert.equal(await fs.readFile(path.join(control.state.lastDirectory, 'statement.lean'), 'utf8'), clean);
  assert.doesNotMatch(control.shown.join('\n'), /Lean warnings/);

  // A new draft that warns: nothing is sent for review, and only its statement phase is paid.
  const f = await fixture(t, { toolchain });
  f.state.statementSpend = 125_000;
  f.state.reviewSpend = 200_000;
  f.state.draftedSource = draft;
  f.options.onFrozenStatement = () => assert.fail('A draft that warns must not appear ready for review.');
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  delete f.options.onFrozenStatement;
  delete f.options.onStatementCheckpoint;
  assert.deepEqual(f.phases(), ['verify_statement']);
  const shown = f.shown.join('\n');
  assert.match(shown, /Lean warnings in the statement that the final proof build refuses:/);
  assert.match(shown, /Main\.lean:3:\d+: Variable name `l` is not explicitly referenced\./);
  assert.match(shown, /Main\.lean:4:\d+: `Pair`: universes `v`, `w` only occur together\./);
  assert.match(
    shown,
    /The statement was not sent for review or proof\.\nRun \S+ verify \S+ to draft a new statement\./
  );
  const cause = /Lean reported 2 warnings in the statement file \(the first at Main\.lean:3\)/;
  const failed = f.state.selected.verified![0]!;
  assert.equal(failed.status, 'failed');
  assert.match(failed.cause!, cause);
  assert.doesNotMatch(failed.cause!, /Variable|Pair|`/);
  assert.equal(failed.spendMicrousd, 125_000);
  assert.deepEqual(failed.proofExecutions, []);
  await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });

  // The same statement approved by a client that did not check warnings (0.1.23): its paid review stands, and the
  // check ends before another proof round instead of sending one every final build refuses. That client never
  // refused the draft, so its journal stays unfinished: interrupt this one as its Lean check starts.
  const h = await fixture(t, { toolchain });
  h.state.statementSpend = 125_000;
  h.state.reviewSpend = 200_000;
  h.state.draftedSource = draft;
  const interrupt = new AbortController();
  const ui = h.options.ui;
  h.options.signal = interrupt.signal;
  h.options.ui = {
    ...ui,
    async line(value) {
      await ui.line(value);
      if (value === 'Checking the drafted statement with Lean…') interrupt.abort();
    },
  };
  await h.run('CH-40', true).catch((error) => {
    if (error.name !== 'AbortError') throw error;
  });
  h.options.signal = t.signal;
  h.options.ui = ui;
  delete h.options.onFrozenStatement;
  delete h.options.onStatementCheckpoint;
  assert.deepEqual(h.phases(), ['verify_statement']);
  const directory = h.state.lastDirectory;
  await assert.rejects(fs.access(path.join(directory, 'published.json')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(directory, 'closed.json')), { code: 'ENOENT' });
  await fs.writeFile(path.join(directory, 'statement.lean'), draft, { mode: 0o600 });
  const write = async (name: string, value: unknown) => {
    const text = canonicalTransportJson(value) + '\n';
    await fs.writeFile(path.join(directory, name), text, { mode: 0o600 });
    return text;
  };
  const projectDirectory = (await fs.readdir(directory)).find((p) => p.startsWith('statement-project-'))!;
  const leanPath = path.join(directory, projectDirectory);
  const { frozen, typeRepresentation } = await freezeVerificationType(
    { leanPath, scratchRoot: directory, toolchain, signal: t.signal },
    'exactClaim',
    'Main.lean'
  );
  const { draft: scope } = await h.saved('scope.json');
  const { capMicrousd } = await h.saved('consent.json');
  const { declaration, relativePath, typeSha256, elaboratedType } = frozen;
  const statement = {
    declaration,
    relativePath,
    typeSha256,
    elaboratedType,
    origin: { kind: 'written' as const },
    source: { id: scope.id, sha256: verificationSha256(draft), byteLength: Buffer.byteLength(draft) },
  };
  const checkpoint = {
    projectDirectory,
    frozen,
    statement,
    estimate: null,
    capMicrousd,
    toolchain: toolchain.evidence,
    sources: verificationInventory(await captureVerificationSources(leanPath)),
    statementExecution: (await h.saved('statement-receipt.json')).receipt,
  };
  const old = await write('statement.json', checkpoint);
  const phase = {
    directory,
    evidenceDirectory: directory,
    checkId: scope.id,
    contextRef: scope.context,
    signal: t.signal,
    executor: h.options.executor,
    remainingMicrousd: capMicrousd,
  };
  const reviewed = await runVerificationPhase(
    { phase: 'review', context: h.context, statement },
    h.lanes.review,
    { typeRepresentation, typeRepresentationFormat: frozen.typeRepresentationFormat },
    phase
  );
  const lanes = backTranslationLanes(h.lanes.review);
  const translationOptions = { ...phase, targetVersionId: h.context.attempt.problem.targetVersionId };
  const translated = await runVerificationPhase(
    {
      phase: 'backtranslate',
      typeSha256,
      elaboratedType,
      definitions: [
        { name: 'Arrows', source: 'abbrev Arrows (X : Type) := ∀ (l : X) (r : X), r = r' },
        { name: 'Pair', source: 'abbrev Pair.{v,w} := Type v × Type w' },
      ],
    },
    lanes.translate,
    {},
    translationOptions
  );
  const judged = await runVerificationPhase(
    { phase: 'backjudge', statement, context: h.context, translation: 'Synthetic back-translation of the Lean type.' },
    lanes.judge,
    {},
    translationOptions
  );
  const { kind: _kind, catalogClaim: _absent, ...verdict } = (await h.saved('review-receipt.json')).output;
  const approval = verificationApproval.parse({
    ...checkpoint,
    sameProvider: false,
    review: { ...reviewed.receipt, typeSha256, ...verdict },
    backTranslation: backTranslationRecord(typeSha256, translated, judged),
    fidelity: { label: 'matches', unread: [], redraft: null },
  });
  const approved = await write('approval.json', approval);
  // Its recheck before round one passed then, without looking at warnings.
  const cached = await write('module-statement.json', {
    converter: 'module-v1',
    outcome: 'equal',
    toolchain: toolchain.evidence,
    approvedSourceSha256: statement.source.sha256,
    convertedSourceSha256: statement.source.sha256,
    typeRepresentationSha256: frozen.typeRepresentationSha256,
  });
  const before = h.phases();
  const create = h.options.executor;
  h.options.executor = (...args) => ({
    ...create(...args),
    async dispatchLaunch() {
      return assert.fail('An approval whose warnings fail every final build must not send a proof.');
    },
  });
  h.shown.length = 0;
  await h.run('CH-40', true);
  const ended = h.state.selected.verified![0]!;
  assert.ok(ended, h.shown.join('\n'));
  assert.equal(ended.status, 'incomplete');
  assert.match(ended.cause!, cause);
  assert.match(ended.cause!, /Start a new statement instead of reusing this approval\./);
  assert.equal(ended.review?.executionId, reviewed.receipt.executionId);
  assert.equal(ended.spendMicrousd, 725_000);
  assert.deepEqual(ended.proofExecutions, []);
  assert.deepEqual(h.phases(), before);
  await assert.rejects(fs.access(path.join(directory, 'proof-1/proof-dispatch.json')), { code: 'ENOENT' });
  const report = h.shown.join('\n');
  assert.match(report, /Lean warnings in the approved statement that every final proof build refuses:/);
  assert.match(report, /Main\.lean:3:\d+: Variable name `l` is not explicitly referenced\./);
  assert.match(report, /No further proof round is sent\. Run \S+ verify \S+ to start a new check; it does not reuse/);
  // Evidence and receipts are kept as they were, the earlier recheck's receipt included.
  assert.equal(await fs.readFile(path.join(directory, 'approval.json'), 'utf8'), approved);
  assert.equal(await fs.readFile(path.join(directory, 'statement.json'), 'utf8'), old);
  assert.equal(await fs.readFile(path.join(directory, 'module-statement.json'), 'utf8'), cached);
  // The ended approval is not offered again: the next check drafts a new statement. Decline it here.
  h.options.executor = create;
  await h.run('CH-40');
  assert.ok(!h.prompts.some((text) => text.startsWith('Use the statement approved in check ')));
});

test('CH-124192: an ambiguous definition stops before any review, even after a freeze-only checkpoint', {
  skip: !toolchainRoot,
  timeout: 240_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  for (const resume of [false, true]) {
    const f = await fixture(t, { toolchain });
    f.state.statementSpend = 125_000;
    f.state.draftedSource = [
      'import Mathlib.Data.Nat.Basic',
      'variable {A : Type} [Inhabited A] [BEq A]',
      'def chosen : A := default',
      'theorem exactClaim : (chosen : Nat) = 0 := by sorry',
    ].join('\n');
    if (resume) {
      f.options.onFrozenStatement = () => {};
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      delete f.options.onFrozenStatement;
    }
    assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
    const failed = f.state.selected.verified?.[0];
    assert.equal(failed?.status, 'failed');
    assert.match(failed.cause!, /blind translator.*chosen/);
    assert.equal(failed.spendMicrousd, 125_000);
    assert.equal(failed.proofExecutions.length, 0);
    assert.deepEqual(f.phases(), ['verify_statement']);
    await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
    const evidence = path.join(f.resultsPath, 'lean', 'evidence', failed.id, 'evidence', 'statement.lean');
    assert.equal(await fs.readFile(evidence, 'utf8'), proofMainSource(f.state.draftedSource));
  }
});

test('verification reviews a frozen compiler type and saves only matching approvals', {
  skip: toolchainRoot ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to a verified disposable installer root.',
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);

  await t.test('the source gate stops at a retained exact statement before any review or proof', async (subtest) => {
    const f = await fixture(subtest, { toolchain });
    f.budgetReplies.push('');
    f.state.statementSpend = 100_000;
    let checkpoints = 0;
    f.options.onStatementCheckpoint = async () => assert.fail('The source gate must stop before statement review.');
    f.options.onFrozenStatement = (checkpoint, context) => {
      checkpoints++;
      assert.equal(context.attempt.attemptId, f.context.attempt.attemptId);
      assert.equal(context.claim.resultRevisionId, f.context.claim.resultRevisionId);
      assert.match(checkpoint.frozen.typeSha256, /^[0-9a-f]{64}$/u);
      assert.match(checkpoint.frozen.typeRepresentationSha256, /^[0-9a-f]{64}$/u);
      assert.equal(checkpoint.statementExecution?.executionId, f.requests[0]!.executionId);
    };
    assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
    assert.equal(checkpoints, 1);
    assert.deepEqual(f.phases(), ['verify_statement']);
    await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
    assert.equal((await f.saved('statement.json')).statement.declaration, 'exactClaim');
  });
  await t.test(
    '--yes uses the exact lead and retains a fresh same-provider approval at the default cap',
    async (subtest) => {
      const f = await fixture(subtest, { toolchain, sameProvider: true, existing: true, highSpend: 60_000_000 });
      f.state.install = true;
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      assert.deepEqual(f.picks, []);
      assert.deepEqual(f.prompts, []);
      assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
      assert.equal(
        f.lookupUrls[0]!.href,
        'https://raw.githubusercontent.com/lean-fixture/theorems/' + 'a'.repeat(40) + '/Main.lean'
      );
      assert.match(f.shown.join('\n'), /same provider/);
      assert.match(f.shown.join('\n'), /its authors’ claim/);
      const approval = await f.saved('approval.json');
      assert.equal(approval.capMicrousd, 50_000_000);
      assert.equal(approval.sameProvider, true);
      assert.equal(approval.statementExecution, null);
      assert.equal(approval.statement.source.sha256, verificationSha256(source));
      assert.deepEqual(approval.statement.origin, {
        kind: 'existing',
        noveltyCheckId: fixtureId(6),
        lead: f.existingLead,
      });
      assert.equal(approval.frozen.typeSha256, approval.statement.typeSha256);
      assert.match(approval.frozen.typeRepresentationSha256, /^[a-f0-9]{64}$/);
      assert.match(JSON.stringify(await f.saved('lean-inputs.json')), /exact novelty lead/);
      assert.match(f.requests[0]!.user, /typeRepresentation/);
      assert.equal(approval.estimate, null);
      assert.equal(await fs.readFile(path.join(f.resultsPath, 'lean', 'Main.lean'), 'utf8'), source);
      await verifyApprovedStatementSchema.parseAsync({ statement: approval.statement, review: approval.review });
      await fs.unlink(path.join(f.state.lastDirectory, 'approval.json'));
      const main = path.join(f.resultsPath, 'lean', 'Main.lean');
      const unrelated = path.join(path.dirname(main), 'Unrelated.lean');
      const unrelatedOriginal = path.join(f.resultsPath, 'Unrelated.lean');
      await fs.writeFile(unrelatedOriginal, 'module\n');
      await fs.link(unrelatedOriginal, unrelated);
      assert.equal(await f.run('CH-40', true), EXIT.setup);
      assert.equal((await fs.lstat(unrelated)).nlink, 2);
      assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
      await fs.unlink(unrelated);
      const staged = path.join(path.dirname(main), stagingPrefix('Main.lean') + randomUUID() + '.tmp');
      await fs.link(main, staged);
      assert.equal((await fs.lstat(main)).nlink, 2);
      f.options.lookup = async () => assert.fail('Restore the retained source without going to the network.');
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      assert.deepEqual(await f.saved('approval.json'), approval);
      assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
      assert.equal((await fs.lstat(main)).nlink, 1);
      assert.equal(await fs.readFile(main, 'utf8'), source);
      await assert.rejects(fs.stat(staged), { code: 'ENOENT' });
    }
  );
  await t.test(
    'a standing-record check reconciles a saved existing statement before new admission',
    async (subtest) => {
      const f = await fixture(subtest, { toolchain, existing: true });
      f.options.onFrozenStatement = () => {};
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      assert.deepEqual(f.phases(), []);
      const statement = await f.saved('statement.json');
      assert.equal(statement.statement.origin.kind, 'existing');
      assert.equal(statement.draftPreparation, undefined);
      const scope = await f.saved('scope.json');
      const record = recordCandidate().standingRecord;
      f.index.problem.standingRecord = record;
      scope.context.attempt.problem.standingRecord = record;
      scope.context.claim.standingRecordResult = {
        value: { numerator: '12', denominator: '1' },
        witness: 'The saved preview supplied an exact Lean statement.',
        leanPlan: recordLeanPlan,
        evidencePaths: [],
      };
      await fs.writeFile(path.join(f.state.lastDirectory, 'scope.json'), canonicalTransportJson(scope) + '\n');
      assert.equal(selectExistingVerificationOrigin(scope.context), null);
      delete f.options.onFrozenStatement;
      f.options.lookup = async () => assert.fail('Resume the exact saved source.');
      f.state.unmeasured = true;
      assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
      assert.deepEqual(f.phases(), ['verify_review']);
      assert.deepEqual(await f.saved('statement.json'), statement);
      assert.equal((await f.saved('review-receipt.json')).receipt.spendMicrousd, null);
      f.state.unmeasured = false;
      assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
      assert.deepEqual(f.phases(), ['verify_review']);
      assert.match(f.shown.at(-2)!, /spend is unavailable/);
      await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
    }
  );

  await t.test(
    'CH-220218: a stronger review whose claim follows and a faithful judge go on to the proof, labelled stronger',
    async (subtest) => {
      const catalogClaim = { follows: true, note: 'Instantiate n = 4: the asked example.' };
      const f = await fixture(subtest, {
        toolchain,
        fidelity: { ...fidelity('stronger'), catalogClaim },
        judgeVerdict: 'faithful',
        highSpend: 400_000_000,
      });
      f.budgetReplies.push('');
      assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
      assert.deepEqual(f.phases().slice(0, 4), [
        'verify_statement',
        'verify_review',
        'verify_backtranslate',
        'verify_backjudge',
      ]);
      const approval = await f.saved('approval.json');
      assert.deepEqual(approval.fidelity, { label: 'stronger', unread: [], redraft: null });
      assert.equal(approval.backTranslation.judge.verdict, 'faithful');
      const shown = f.shown.join('\n');
      assert.match(
        shown,
        /Statement fidelity · proves more than asked; the full answer to the problem follows from it/
      );
      assert.doesNotMatch(shown, /not approved|Verification stopped before proof/);
    }
  );
  for (const verdict of ['matches', 'weaker', 'stronger', 'differs'] as const) {
    await t.test('a fresh opposite-provider review returns ' + verdict, async (subtest) => {
      const f = await fixture(subtest, { toolchain, verdict, highSpend: 400_000_000 });
      f.budgetReplies.push('');
      assert.equal(await f.run(f.index.attemptId), EXIT.ok, f.shown.join('\n'));
      // #179 W8l: a subscription start asks for no cap; its bound admits the first phase.
      assert.ok((await f.saved('consent.json')).capMicrousd >= 50_000_000);
      assert.ok(!f.prompts.some((prompt) => /cap|Stop at/.test(prompt)), f.prompts.join('\n'));
      // VF2: the review is back-translated and judged on the review lane's route. go-v2.57: whatever the review found;
      // its verdict becomes the statement's fidelity label and Lean decides the check.
      const back = ['verify_backtranslate', 'verify_backjudge'] as const;
      assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', ...back]);
      assert.deepEqual(
        f.requests.map(({ task }) => task.model.provider),
        ['openai', 'anthropic', ...back.map(() => 'anthropic')]
      );
      assert.equal(new Set(f.requests.map(({ task }) => task.id)).size, 2 + back.length);
      assert.equal(new Set(f.requests.map(({ executionId }) => executionId)).size, 2 + back.length);
      assert.match(f.requests[1]!.user, /elaboratedType/);
      assert.doesNotMatch(f.requests[1]!.user, /public theorem exactClaim/);
      assert.equal((await f.saved('review.json')).review.verdict, verdict);
      const approval = await f.saved('approval.json');
      // #179 W8l: the subscription start's own bound, as consented.
      assert.equal(approval.capMicrousd, (await f.saved('consent.json')).capMicrousd);
      assert.equal(approval.statement.origin.kind, 'written');
      // The reviewer and judge agree here (the judge repeats the review's target verdict): a weaker or different consensus
      // labels the statement so; a stronger one without a catalog-claim assessment is disputed. None stops the check.
      assert.deepEqual(approval.fidelity, {
        label: { matches: 'matches', weaker: 'weaker', stronger: 'disputed', differs: 'different' }[verdict],
        unread: [],
        redraft: null,
      });
      assert.doesNotMatch(f.shown.join('\n'), /Verification stopped before proof/);
    });
  }
  await t.test('a failed draft leaves the workspace ready for a same-path retry', async (subtest) => {
    const f = await fixture(subtest, { toolchain });
    const lean = path.join(f.resultsPath, 'lean');
    f.state.draftedSource = source.replace('n = n', 'MissingDraftType');
    assert.equal(await f.run('CH-40', true), EXIT.setup);
    const commands = await f.savedDiagnostics();
    assert.ok(
      commands.some(({ stdout, stderr }: { stdout: string; stderr: string }) =>
        (stdout + stderr).includes('MissingDraftType')
      )
    );
    assert.match(f.shown.join('\n'), /statement-diagnostics-/);
    const [failed] = f.state.selected.verified!;
    assert.equal(failed!.status, 'failed');
    assert.equal((await f.saved('published.json')).id, failed!.id);
    assert.ok((await fs.stat(path.join(lean, 'evidence', failed!.id, 'evidence', 'build.log'))).isFile());
    await assert.rejects(fs.stat(path.join(lean, 'Main.lean')), { code: 'ENOENT' });

    // go-v2.57: a review no longer rejects a draft (the verdict loop above takes a differing one to its proof), so
    // only the failed draft is retried here.
    f.state.draftedSource = source.replace('n : Nat', 'm : Nat').replace('n = n', 'm = m');
    f.state.verdict = 'matches';
    assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
    assert.equal(await fs.readFile(path.join(lean, 'Main.lean'), 'utf8'), f.state.draftedSource);
    assert.equal((await f.saved('approval.json')).review.verdict, 'matches');
  });

  await t.test('a matching proposal preserves an occupied user file', async (subtest) => {
    const f = await fixture(subtest, { toolchain });
    const lean = path.join(f.resultsPath, 'lean');
    await fs.mkdir(lean);
    const prior = 'module\npublic theorem participantTheorem : True := trivial\n';
    await fs.writeFile(path.join(lean, 'Main.lean'), prior);
    assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
    const approval = await f.saved('approval.json');
    assert.equal(approval.statement.relativePath, 'ColdHarvestStatement1.lean');
    assert.equal(await fs.readFile(path.join(lean, 'Main.lean'), 'utf8'), prior);
    assert.equal(await fs.readFile(path.join(lean, approval.statement.relativePath), 'utf8'), source);
    assert.ok(f.requests[0]!.user.includes('participantTheorem'));
    await fs.unlink(path.join(f.state.lastDirectory, 'approval.json'));
    f.options.defaultProvider = 'anthropic';
    assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
    assert.deepEqual(await f.saved('approval.json'), approval);
    assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge']);
    await assert.rejects(fs.stat(path.join(lean, 'ColdHarvestStatement2.lean')), { code: 'ENOENT' });
    f.options.routes = [{ provider: 'openai', mode: 'subscription' }];
    assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
    // Nothing more is dispatched: the saved approval is reused.
    assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge']);
  });

  await t.test('a deterministic draft refusal closes the unattended run before another spend', async (subtest) => {
    const f = await fixture(subtest, { toolchain });
    f.state.draftedSource = source.replace('sorry', 'native_decide');
    assert.equal(await f.run('CH-40', true), EXIT.setup);
    assert.match(f.shown.join('\n'), /Forbidden Lean source mechanism: native_decide/);
    const [failed] = f.state.selected.verified!;
    assert.equal(failed!.status, 'failed');
    assert.equal((await f.saved('published.json')).id, failed!.id);
    f.state.draftedSource = source;
    assert.equal(await f.run('CH-40', true), EXIT.ok);
    assert.equal(f.startBodies.length, 2);
    assert.deepEqual(f.phases(), [
      'verify_statement',
      'verify_statement',
      'verify_review',
      'verify_backtranslate',
      'verify_backjudge',
    ]);
  });

  await t.test('a saved API-key review can admit a new request after explicit cap consent', async (subtest) => {
    const f = await fixture(subtest, { toolchain, existing: true, verdict: 'differs' });
    const review = f.lanes.review;
    f.state.lanes = verificationLanesSchema.parse({
      ...f.lanes,
      review: {
        ...review,
        profile: {
          ...review.profile,
          model: { ...review.profile.model, mode: 'api_key', modelId: 'claude-sonnet-5-5' },
        },
      },
    });
    f.options.routes = [
      { provider: 'openai', mode: 'subscription' },
      { provider: 'anthropic', mode: 'api_key' },
    ];
    const budgetInput = f.options.ui.inputText;
    f.options.ui.inputText = async (...args) => {
      assert.ok(
        f.shown.some((line) => /statement review uses Anthropic with an API key.*charges on that key/.test(line))
      );
      return budgetInput(...args);
    };
    f.budgetReplies.push('0.01');
    assert.equal(await f.run('CH-40'), EXIT.setup, f.shown.join('\n'));
    // #63: API-key work runs through the native CLIs; the cap's reserve, not a per-request reservation, stops it.
    // #179 W8l: an API key's pause names its stop.
    assert.match(f.shown.join('\n'), /Verification paused at its \$0\.01 stop on your API key\./);
    assert.deepEqual(f.phases(), []);
    // The saved run is continued (the preselected choice); its review asks to raise the stop.
    f.confirmReplies.push(true);
    // go-v2.57: the review (differs) no longer ends the check; it goes on toward the back-translation, which the
    // API-key review's unreported spend cannot be budgeted against, so the check pauses as an approved one always did.
    assert.equal(await f.run('CH-40'), EXIT.setup, f.shown.join('\n'));
    assert.match(f.shown.join('\n'), /Verification stopped because provider spend is unavailable\./);
    assert.match(
      f.prompts.at(-1)!,
      /^Raise the stop on your API key from \$0\.01 to \$[\d,.]+ and start the statement review\?$/
    );
    const allowance = nextRequestLimits(f.state.lanes.review.profile, noProgress, 'ordinary')!;
    assert.equal(f.requests.at(-1)!.task.launch.request?.jointTokens, allowance.jointTokens);

    assert.deepEqual(f.phases(), ['verify_review']);
    assert.equal(f.startBodies.length, 1);
  });

  await t.test(
    'the exact pinned Mathlib lead uses an audited import and retains upstream provenance',
    async (subtest) => {
      const f = await fixture(subtest, { toolchain, existing: 'mathlib' });
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
      const approval = await f.saved('approval.json');
      assert.equal(approval.statement.declaration, 'Nat.succ_injective');
      assert.equal(approval.statement.origin.lead.file, 'Mathlib/Data/Nat/Basic.lean');
      assert.equal(approval.statement.origin.lead.commit, verificationMathlibPin.revision);
      assert.equal(approval.frozen.relativePath, 'ColdHarvestStatement.lean');
      assert.equal(approval.frozen.libraryModule, 'Mathlib.Data.Nat.Basic');
      assert.match(approval.frozen.elaboratedType, /Injective/);
      assert.match(f.requests[0]!.user, /Nat.succ_injective/);
      const leanPath = path.join(f.resultsPath, 'lean');
      assert.equal(
        await fs.readFile(path.join(leanPath, approval.frozen.relativePath), 'utf8'),
        'module\npublic import Mathlib.Data.Nat.Basic\n'
      );
      await fs.writeFile(
        path.join(leanPath, 'Verification.lean'),
        'module\nimport ColdHarvestStatement\ntheorem restatement : Function.Injective Nat.succ := Nat.succ_injective\n'
      );
      const checked = await checkVerificationProject(
        { leanPath, scratchRoot: f.state.lastDirectory, toolchain, signal: subtest.signal },
        approval.frozen
      );
      assert.equal(checked.status, 'passed', checked.cause + ' ' + JSON.stringify(checked.checker));
      assert.equal(checked.checker.mainTypeSha256, approval.frozen.typeSha256);
    }
  );

  await t.test('a library theorem imported from another module fails exact origin binding', async (subtest) => {
    const f = await fixture(subtest, { toolchain, existing: 'mathlib', libraryDeclaration: 'Nat.le_refl' });
    // A failed binding must go through drafting. A forbidden draft must still fail and be recorded.
    f.state.draftedSource = source.replace('sorry', 'native_decide');
    assert.equal(await f.run('CH-40', true), EXIT.setup);
    assert.deepEqual(f.phases(), ['verify_statement']);
    assert.match(JSON.stringify(await f.savedDiagnostics()), /does not belong to the pinned source module/);
    assert.match(f.shown.join('\n'), /Forbidden Lean source mechanism: native_decide/);
    const [failed] = f.state.selected.verified!;
    assert.deepEqual(
      [failed!.status, failed!.estimate, failed!.statementExecution?.spendMicrousd, failed!.spendMicrousd],
      ['failed', null, 0, 0]
    );
    assert.ok(f.uploads.size > 0);
    f.state.draftedSource = source;
    // The picker still has its old row. The cap history uses the selected attempt freshly read from the service.
    assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
    assert.match(f.shown.join('\n'), /Earlier checks of CH-40: 1 failed/);
    assert.equal((await f.saved('approval.json')).statement.origin.kind, 'written');
  });

  await t.test(
    'numeric upstream and proposed paths retain provenance and use valid project modules',
    async (subtest) => {
      const existing = await fixture(subtest, { toolchain, existing: 'numeric' });
      existing.options.lookup = async (url) => {
        existing.lookupUrls.push(url);
        return {
          url,
          status: 200,
          headers: {},
          body: Buffer.from(source.replace('public theorem', '@[category research open, AMS 11]\npublic theorem')),
        };
      };
      assert.equal(await existing.run('CH-40', true), EXIT.ok, existing.shown.join('\n'));
      assert.deepEqual(existing.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
      assert.match(existing.lookupUrls[0]!.pathname, /FormalConjectures\/ErdosProblems\/113\.lean$/);
      const approvedExisting = await existing.saved('approval.json');
      assert.equal(approvedExisting.statement.origin.lead.file, 'FormalConjectures/ErdosProblems/113.lean');
      assert.equal(approvedExisting.statement.relativePath, 'ColdHarvestStatement1.lean');
      assert.match((await existing.saved('lean-inputs.json'))[0].origin, /dropped category, AMS/);
      assert.match(
        await fs.readFile(path.join(existing.state.lastDirectory, 'statement.lean'), 'utf8'),
        /dropped category, AMS/
      );

      const drafted = await fixture(subtest, { toolchain });
      drafted.state.draftedPath = 'CH-40.lean';
      assert.equal(await drafted.run('CH-40', true), EXIT.ok, drafted.shown.join('\n'));
      assert.equal((await drafted.saved('statement-receipt.json')).output.relativePath, 'CH-40.lean');
      assert.equal((await drafted.saved('approval.json')).statement.relativePath, 'ColdHarvestStatement1.lean');
    }
  );

  await t.test('source changes during the fresh review prevent approval', async (subtest) => {
    const f = await fixture(subtest, { toolchain });
    f.state.changeDuringReview = true;
    assert.equal(await f.run('CH-40', true), EXIT.setup);
    assert.match(f.shown.join('\n'), /changed during statement review/);
    await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
  });
});

test('a subscription check goes on below the observed reserve, unasked, and pauses once the cap is reached', async (t) => {
  const run = async (
    estimateSpend: number,
    yes: boolean,
    options?: Partial<Awaited<ReturnType<typeof fixture>>['options']>
  ) => {
    const f = await legacyFixture(t);
    f.state.estimateSpend = estimateSpend;
    // The next step starts with the toolchain, which is declined here.
    f.options.toolchain = async () => null;
    Object.assign(f.options, options);
    if (!yes) f.budgetReplies.push('');
    const code = await f.run('CH-40', yes);
    assert.deepEqual(f.phases(), ['verify_estimate']);
    assert.doesNotMatch(f.shown.join('\n'), /\$\d/);
    const raised = await f.saved('cap-before-statement.json').catch(() => null);
    return { code, paused: /Verification paused before the next phase\./.test(f.shown.join('\n')), raised, f };
  };
  // $26 of the $50 leaves less than another call as large.
  const below = await run(26_000_000, true);
  assert.deepEqual([below.code, below.paused], [EXIT.ok, false], below.f.shown.join('\n'));
  assert.deepEqual(below.raised, { capMicrousd: 52_000_000 });
  // The same command continues the check it left unfinished, and asks nothing.
  assert.equal(await below.f.run('CH-40', true), EXIT.ok, below.f.shown.join('\n'));
  assert.deepEqual([below.f.phases(), below.f.startBodies.length], [['verify_estimate'], 1]);
  assert.deepEqual(below.f.prompts, []);
  const reached = await run(50_000_000, true);
  assert.deepEqual([reached.code, reached.paused, reached.raised], [EXIT.setup, true, null]);
  // In a terminal, starting the check already agrees to its next step: nothing more is asked.
  const started = await run(26_000_000, false);
  assert.deepEqual([started.code, started.paused], [EXIT.ok, false], started.f.shown.join('\n'));
  assert.deepEqual(started.f.prompts, ['Start Lean verification?']);
  // A live check's own budget is never passed.
  const sessionBudget = { remainingMicrousd: 50_000_000, async admit() {} };
  const bounded = await run(26_000_000, true, { sessionBudget });
  assert.deepEqual([bounded.code, bounded.paused, bounded.raised], [EXIT.setup, true, null]);
  // An API key's stop is money: it pauses as it did.
  const key = apiKeyReview(await legacyFixture(t, {}, 'api_key'));
  key.state.estimateSpend = 26_000_000;
  assert.equal(await key.run('CH-40', true), EXIT.setup, key.shown.join('\n'));
  assert.match(key.shown.join('\n'), /Verification paused at its \$50\.00 stop on your API key\./);
});

test('incompatible workspace pins stop before any provider work', async (t) => {
  const f = await fixture(t);
  const lean = path.join(f.resultsPath, 'lean');
  await fs.mkdir(lean);
  const pinned = path.join(lean, 'lean-toolchain');
  await fs.writeFile(pinned, 'participant pin\n');
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.join('\n'), /Workspace pin lean-toolchain differs/);
  assert.deepEqual(f.phases(), []);
  assert.deepEqual(f.startBodies, []);
  assert.equal(await fs.readFile(pinned, 'utf8'), 'participant pin\n');
});

// google-deepmind/formal-conjectures, FormalConjectures/GreensOpenProblems/56.lean at this commit.
const greenCommit = '280e5a84ca27025aa43f8cc96d3ff972b7f4a3d6';
const greenSource = readFileSync(new URL('./fixtures/formal-conjectures/56.lean', import.meta.url));

test('Green56 metadata is removed from the staging copy alone, including the variants', () => {
  const audit = auditVerificationSource(greenSource, true);
  assert.deepEqual([audit.forbidden, audit.line], ['attribute', 97]);
  const { bytes, dropped } = withoutDeclarationLabels(greenSource);
  assert.deepEqual(dropped, ['category', 'AMS']);
  assert.equal(auditVerificationSource(bytes, true).forbidden, null);
  assert.equal(
    bytes.toString(),
    greenSource
      .toString()
      .replaceAll(
        /@\[category research (open|solved), AMS 5 11 42\]/gu,
        '/- ColdHarvest dropped category, AMS metadata. -/'
      )
  );
  assert.equal(auditVerificationSource(greenSource, true).forbidden, 'attribute');
});

test('Green56 metadata removal respects whole entries, strings and the declaration boundary', () => {
  const prefix = '-- @[category test]\ntheorem untouched : True := by sorry\n';
  const mixed =
    '@[category research solved, simp, formal_proof using lean4 at "https://example.org/a,b"]\n@[question value, AMS 11]';
  const suffix = '\npublic lemma demo : True := by sorry\n';
  const result = withoutDeclarationLabels(Buffer.from(prefix + mixed + suffix));
  assert.deepEqual(result.dropped, ['category', 'formal_proof', 'question', 'AMS']);
  assert.ok(result.bytes.toString().startsWith(prefix));
  assert.ok(result.bytes.toString().endsWith(suffix));
  assert.match(result.bytes.toString(), /@\[simp\]/);
  assert.equal(auditVerificationSource(result.bytes, true).forbidden, null);
  for (const attr of [
    'category research open extra',
    'formal_proof_extra',
    'AMS 11 bogus',
    'unknown (foo, AMS 11, bar)',
    'unsafe',
  ]) {
    const raw = Buffer.from('@[' + attr + ']' + suffix);
    assert.deepEqual(withoutDeclarationLabels(raw).bytes, raw);
    assert.equal(auditVerificationSource(raw, true).forbidden, 'attribute');
  }
  const stacked = Buffer.from(
    '@[category research open]\n@[conditional formal_proof using lean4 at "https://example.org" assuming foo, unsafe]' +
      suffix
  );
  const partlyCleaned = withoutDeclarationLabels(stacked);
  assert.deepEqual(partlyCleaned.dropped, ['category', 'formal_proof']);
  assert.match(partlyCleaned.bytes.toString(), /@\[unsafe\]/);
  assert.equal(auditVerificationSource(partlyCleaned.bytes, true).forbidden, 'attribute');
  const other = Buffer.from('def label := "@[AMS 11] theorem x"\n@[category test]\ndef value := 0\n');
  assert.deepEqual(withoutDeclarationLabels(other).bytes, other);
});

// Neither source reaches the compiler. The emulator submits a forbidden label to test the unmodified draft audit.
async function greenFixture(t: TestContext, claimStatement?: string) {
  const f = await fixture(t, { existing: 'green', ...(claimStatement && { claimStatement }) });
  f.options.toolchain = async ({ root }) => ({
    directory: root,
    bin: path.join(root, 'bin'),
    packages: path.join(root, 'packages'),
    evidence: {
      lean: 'v4.35.0',
      mathlib: verificationMathlibPin.revision,
      manifestSha256: 'a'.repeat(64),
      toolchainSha256: 'b'.repeat(64),
    },
  });
  f.state.draftedSource = source.replace('public theorem', '@[category research open, AMS 11]\npublic theorem');
  return f;
}

test('Green56 audit refusal drafts once from the original and still refuses model metadata', async (t) => {
  const f = await greenFixture(t);
  const raw = Buffer.concat([greenSource, Buffer.from('\n@[unknown]\ntheorem extra : True := by sorry\n')]);
  f.options.lookup = async (url) => ({ url, status: 200, headers: {}, body: raw });
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_statement'], f.shown.join('\n'));
  assert.equal(f.startBodies.length, 1);
  assert.equal(f.shown.filter((line) => line.includes('Drafting a new statement with it as a reference')).length, 1);
  assert.match(f.shown.join('\n'), /Forbidden Lean source mechanism: attribute/);
  assert.match((await f.saved('lean-inputs.json'))[0].origin, /dropped category, AMS/);
  assert.deepEqual(await f.saved('draft-from-lead.json'), { reference: true });
  assert.deepEqual(await fs.readFile(path.join(f.state.lastDirectory, 'lead.lean')), raw);
  assert.equal(phaseInput(f.requests[0]!).existingLean[0].source, raw.toString());
});

test('Green56 resume keeps the fallback and the full reference after a stop before dispatch', async (t) => {
  const f = await greenFixture(t);
  const raw = Buffer.concat([
    greenSource,
    Buffer.from('\n@[unknown]\ntheorem extra : True := by sorry\n-- ' + 'x'.repeat(25000)),
  ]);
  let reads = 0;
  f.options.lookup = async (url) => {
    reads++;
    return { url, status: 200, headers: {}, body: raw };
  };
  const pause = new Error('Pause before dispatch.');
  f.options.sessionBudget = {
    remainingMicrousd: 50_000_000,
    async admit() {
      throw pause;
    },
  };
  await assert.rejects(f.run('CH-40', true), (error) => error === pause);
  assert.equal((await f.saved('lean-inputs.json'))[0].source, null);
  assert.equal(phaseInput(f.requests[0]!).existingLean[0].source, raw.toString());
  delete f.options.sessionBudget;
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.equal(f.startBodies.length, 1);
  assert.equal(reads, 1);
  assert.equal(f.shown.filter((line) => line.includes('Checking the existing statement')).length, 1);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[1], f.requests[0]);
  assert.match(f.shown.join('\n'), /Forbidden Lean source mechanism: attribute/);
});

test('Green56 disproof drafts the negation with the original declaration as reference', async (t) => {
  const f = await greenFixture(t, 'We disprove the conjecture by a counterexample.');
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_statement'], f.shown.join('\n'));
  const request = f.requests[0]!;
  assert.match(request.system, /whole negation of the catalog assertion under the same hypotheses/);
  assert.match(request.system, /Do not assume the declaration/);
  const input = phaseInput(request);
  assert.equal(input.existingLean[0].source, greenSource.toString());
  assert.equal(input.context.lean.at(-1).declaration, 'Green56.green_56');
  assert.equal(input.context.claim.statement, f.context.claim.statement);
  assert.equal(selectExistingVerificationOrigin(f.context), null);
  assert.doesNotMatch(f.shown.join('\n'), /Checking the existing statement/);
});

test('Green56 drafts from the recorded context when the source is unavailable', async (t) => {
  const f = await greenFixture(t);
  f.options.lookup = async () => {
    throw new Error('offline');
  };
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_statement'], f.shown.join('\n'));
  assert.match(f.shown.join('\n'), /Could not read the existing declaration/);
  assert.equal(phaseInput(f.requests[0]!).context.lean.at(-1).declaration, 'Green56.green_56');
  assert.deepEqual(await f.saved('draft-from-lead.json'), { reference: false });
});

test('verification gives the statement lane the exact refutation witness and original assumptions', async (t) => {
  const f = await fixture(t, { existing: true });
  await fs.mkdir(f.root, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(path.join(f.root, 'refutation-statement-'));
  const context = structuredClone(f.context);
  context.attempt.problem.statement = 'Every positive even integer is divisible by four.';
  context.attempt.problem.assumptions = 'The integer is positive and even.';
  context.claim.statement = 'The witness 2 satisfies the hypotheses and four does not divide it.';
  context.claim.outcome = 'partial';
  context.attempt.result = 'partial';
  context.attempt.solves[0]!.outcome = 'partial';
  context.claim.scope = {
    coverage: 'partial',
    description: 'The verified scope of this witness.',
    assumptions: ['Positive and even.'],
  };
  const sourceUrl = 'https://doi.org/10.5555/synthetic-refutation';
  const refutation = { sourceVersion: 'Second edition', locator: 'Theorem 3', sourceUrl, bylineUrls: [sourceUrl] };
  assert.equal(selectExistingVerificationOrigin(context)?.kind, 'existing');
  context.attempt.problem.refutation = refutation;
  assert.equal(selectExistingVerificationOrigin(context), null);
  await runVerificationPhase(
    { phase: 'statement', context },
    f.lanes.statement,
    {},
    {
      checkId: fixtureId(9),
      contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
      directory,
      remainingMicrousd: 1_000_000,
      executor: f.options.executor,
      signal: t.signal,
    }
  );
  const request = f.requests[0]!;
  const lines = request.user.split('\n');
  const input = JSON.parse(lines[lines.indexOf('Task input (JSON):') + 1]!);
  assert.deepEqual(input.context.attempt.problem.refutation, refutation);
  assert.equal(input.context.attempt.problem.statement, context.attempt.problem.statement);
  assert.deepEqual(input.context.claim, context.claim);
  assert.match(request.system, /witness meets those hypotheses and violates the conclusion/);
  assert.match(request.system, /formalize only its checked scope/);
});

test('repair response requires evidence of a subsequent statement submission', async (t) => {
  for (const [kind, expected] of [
    ['prose', 'unconfirmed'],
    ['malformed-final-draft', 'submitted'],
    ['invalid-tool-submit', 'submitted'],
    ['unchanged-without-envelope', 'unchanged'],
    ['lost-accepted', 'unconfirmed'],
    ['unreadable-output', 'unconfirmed'],
    ['busy', 'unconfirmed'],
    ['none', 'none'],
  ] as const) {
    await t.test(kind, async (subtest) => {
      const f = await fixture(subtest);
      f.state.statementSpend = 100;
      const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'repair-evidence-'));
      const draft = {
        kind: 'verify_statement',
        declaration: 'exactClaim',
        relativePath: 'Main.lean',
        source,
        scope: {
          checked: 'Every natural number equals itself.',
          omissions: [],
          hypotheses: [
            {
              binders: [1],
              paper: 'Synthetic arithmetic',
              theorem: 'Theorem 3.14',
              edition: 'Test edition 1',
              url: 'https://math.example.org/archive/v1',
              statement: 'A natural number exists.',
            },
          ],
        },
      };
      const cause = 'The complete Lean type cannot be displayed within the statement limit.';
      const issue = { path: 'source', rule: 'statement_display_limit' };
      const line = (call: number, bytes: string, issues: { path: string; rule: string }[], accepted = false) => ({
        call,
        byteLength: Buffer.byteLength(bytes),
        sha256: verificationSha256(bytes),
        issues,
        accepted,
        output: accepted,
      });
      const executor: Options['executor'] = (...args) => {
        const base = f.options.executor(...args);
        return {
          ...base,
          async dispatchLaunch(prepared, signal) {
            const result = await base.dispatchLaunch(prepared, signal);
            const write = (name: string, content: string) =>
              fs.writeFile(path.join(prepared.directory, name), content, { mode: 0o600 });
            await write('statement-display-repair.json', canonicalTransportJson({ cause, draft, feedback: cause }));
            await write('statement-submission-pending.json', canonicalTransportJson(draft));
            const log = [line(1, JSON.stringify(draft), [issue])];
            const reordered = JSON.stringify({
              scope: JSON.stringify(draft.scope),
              source: draft.source,
              relativePath: draft.relativePath,
              declaration: draft.declaration,
              kind: draft.kind,
            });
            const issues = [{ path: 'source', rule: 'too_small' }];
            if (kind === 'invalid-tool-submit') log.push(line(2, JSON.stringify({ ...draft, source: '' }), issues));
            if (kind === 'busy')
              log.push(
                line(2, JSON.stringify({ ...draft, source: draft.source + '-- later' }), [
                  { path: 'source', rule: 'statement_check_busy' },
                ])
              );
            if (kind === 'unchanged-without-envelope' || kind === 'lost-accepted') {
              log.push(line(2, reordered, [], true));
              if (kind === 'unchanged-without-envelope') await write(acceptedSubmissionFile, reordered);
            }
            if (kind === 'unreadable-output')
              await fs.symlink('statement-display-repair.json', path.join(prepared.directory, acceptedSubmissionFile));
            await write(submissionLogFile, log.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
            if (kind === 'prose') await write(refusedOutputFile, JSON.stringify('I could not repair the draft.'));
            if (kind === 'malformed-final-draft')
              await write(refusedOutputFile, JSON.stringify({ ...draft, relativePath: 'Main.txt' }));
            const invalid = kind === 'prose' || kind === 'malformed-final-draft' || kind === 'invalid-tool-submit';
            // Final prose and a malformed draft can both produce terminal validation issues.
            return {
              ...result,
              responseTerminal: true,
              failure: invalid ? 'invalid_output' : 'transport',
              research: null,
              launch: {
                requests: 2,
                harnessRetries: 0,
                issues: invalid ? issues : [],
                terminalStatus: 'completed',
                outputCaptured: true,
                submitted: false,
                endedAt: fixtureTime,
              },
            };
          },
        };
      };
      const result = await runVerificationPhase(
        { phase: 'statement', context: f.context },
        f.lanes.statement,
        {},
        {
          checkId: fixtureId(9),
          contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
          directory,
          remainingMicrousd: 1_000_000,
          executor,
          signal: subtest.signal,
          statementCheck: {
            sources: [],
            toolchain: {
              directory,
              bin: path.join(directory, 'bin'),
              packages: path.join(directory, 'packages'),
              evidence: { lean: '', mathlib: '', manifestSha256: '', toolchainSha256: '' },
            },
          },
        }
      );
      assert.deepEqual(result.statementDisplayRepair, { cause, replacement: false, response: expected });
      assert.equal(result.receipt.spendMicrousd, 100);
      assert.equal(result.output, null);
      assert.deepEqual(result.partialStatementDraft?.draft, draft);
      assert.equal(f.phases().length, 1);
    });
  }
});

test('an interrupted pending statement retains measured stopped usage and holds uncertain spend', async (t) => {
  for (const kind of [
    'measured',
    'unmeasured',
    'unknown-stop',
    'different-execution',
    'wrong-turn',
    'wrong-response',
    'stale-ledger',
    'missing-response-id',
    'codex-after-terminal',
    'restored-shorter-capture',
    'restored-exact-capture',
    'claude-measured',
    'claude-wrong-session',
    'claude-after-terminal',
  ] as const) {
    await t.test(kind, async (subtest) => {
      const toolchain: VerificationToolchain = {
        directory: '/fixture/toolchain',
        bin: '/fixture/toolchain/bin',
        packages: '/fixture/toolchain/packages',
        evidence: {
          lean: 'v4.35.0',
          mathlib: verificationMathlibPin.revision,
          manifestSha256: 'a'.repeat(64),
          toolchainSha256: 'b'.repeat(64),
        },
      };
      const claude = kind.startsWith('claude-');
      const measured = kind === 'measured' || kind === 'claude-measured';
      const f = await legacyFixture(subtest, { toolchain, formalizer: claude ? 'anthropic' : 'openai' });
      const abort = new AbortController();
      const executor = f.options.executor;
      f.state.statementSpend = 100;
      const draft = { kind: 'verify_statement', declaration: 'exactClaim', relativePath: 'Main.lean', source };
      let capturePath: string | undefined;
      let recoveredStatement = 0;
      f.options.executor = (...args) => {
        const base = executor(...args);
        return {
          ...base,
          async prepareLaunch(request, signal) {
            const prepared = await base.prepareLaunch(request, signal);
            if (request.task.launch.outputRole !== 'verify_statement') return prepared;
            const bound = { ...prepared, inputSha256: verificationSha256(prepared.input) };
            await fs.writeFile(path.join(bound.directory, 'system.txt'), request.system, { mode: 0o600 });
            await savePrepared(bound);
            return bound;
          },
          async recoverLaunch(saved) {
            if (saved.request.task.launch.outputRole === 'verify_statement') recoveredStatement++;
            return recoverReceipt(path.dirname(saved.directory), saved);
          },
          async dispatchLaunch(prepared, signal) {
            const result = await base.dispatchLaunch(prepared, signal);
            if (prepared.request.task.launch.outputRole !== 'verify_statement') return result;
            const { task, executionId } = prepared.request;
            await fs.writeFile(
              path.join(prepared.directory, 'statement-submission-pending.json'),
              canonicalTransportJson(draft),
              { mode: 0o600 }
            );
            const sessionId = claude ? executionId : 'thread-1';
            const requestId = claude ? 'msg-1' : 'turn-1';
            const frames: unknown[] = claude
              ? [
                  {
                    type: 'assistant',
                    session_id: sessionId,
                    message: {
                      id: requestId,
                      model: task.model.modelId,
                      content: [],
                      usage: {
                        input_tokens: 10,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 0,
                        output_tokens: 5,
                      },
                    },
                  },
                  {
                    type: 'result',
                    session_id: kind === 'claude-wrong-session' ? 'another-session' : sessionId,
                    subtype: 'success',
                    is_error: false,
                  },
                ]
              : [
                  {
                    method: 'rawResponse/completed',
                    params: {
                      threadId: sessionId,
                      turnId:
                        kind === 'wrong-response'
                          ? 'another-turn'
                          : kind === 'missing-response-id'
                            ? undefined
                            : requestId,
                      responseId: 'resp-1',
                      usage: {
                        inputTokens: 10,
                        cachedInputTokens: 0,
                        cacheWriteInputTokens: 0,
                        outputTokens: 5,
                        reasoningOutputTokens: 0,
                        totalTokens: 15,
                      },
                      usageMetadata: null,
                    },
                  },
                  {
                    method: 'turn/completed',
                    params: {
                      threadId: sessionId,
                      turn: {
                        id: kind === 'wrong-turn' ? 'another-turn' : requestId,
                        status: 'completed',
                      },
                    },
                  },
                ];
            if (kind === 'unmeasured') frames.pop();
            if (kind === 'codex-after-terminal')
              frames.push(
                {
                  method: 'turn/started',
                  params: { threadId: sessionId, turn: { id: requestId, status: 'inProgress' } },
                },
                {
                  method: 'item/started',
                  params: { threadId: sessionId, turnId: requestId, item: { type: 'agentMessage', id: 'new-item' } },
                }
              );
            if (kind === 'claude-after-terminal')
              frames.push({
                type: 'assistant',
                session_id: sessionId,
                message: {
                  id: 'msg-2',
                  model: task.model.modelId,
                  content: [],
                  usage: {
                    input_tokens: 10,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                    output_tokens: 5,
                  },
                },
              });
            if (kind === 'restored-shorter-capture')
              frames.unshift({
                method: 'rawResponse/completed',
                params: {
                  threadId: sessionId,
                  turnId: requestId,
                  responseId: 'resp-0',
                  usage: {
                    inputTokens: 100,
                    cachedInputTokens: 0,
                    cacheWriteInputTokens: 0,
                    outputTokens: 5,
                    reasoningOutputTokens: 0,
                    totalTokens: 105,
                  },
                  usageMetadata: null,
                },
              });
            // Replace the base fixture's synthetic usage with a real replay of the
            // closed native capture, including a contradictory terminal case.
            const capture = path.join(prepared.directory, 'stdout.ndjson');
            capturePath = capture;
            await fs.writeFile(capture, frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n', {
              mode: 0o600,
            });
            await fs.rm(path.join(prepared.directory, usageLedgerFile));
            await fs.rm(path.join(prepared.directory, usageReportFile));
            await ensureUsageLedger(prepared.directory, claude ? 'claude_code' : 'codex', {
              model: task.model.modelId,
              requestedModel: task.model.modelId,
            });
            if (kind === 'stale-ledger') await fs.appendFile(capture, '{}\n');
            const budget = new ProfileBudget(task.profile, Date.now(), [], task.launch);
            budget.providerSubmission = 'submitted';
            budget.control = {
              format: 'execution-control-v1',
              clientExecutionId: kind === 'different-execution' ? fixtureId(99) : executionId,
              terminal: null,
              localProcess: kind === 'unknown-stop' ? 'unknown' : 'stopped',
              localStop: 'cancelled',
              budget: [],
            };
            const outcome = {
              ...result,
              identity: { ...result.identity, sessionId, requestId },
              state: 'unknown' as const,
              failure: 'cancelled' as const,
              profile: budget.snapshot(null),
              reportedUsage: { ...budget.usage },
              research: null,
              launch: {
                requests: 2,
                harnessRetries: 0,
                issues: [],
                terminalStatus: 'completed',
                outputCaptured: true,
                submitted: false,
                endedAt: fixtureTime,
              },
            };
            await saveOutcome(prepared, outcome);
            if (kind === 'restored-shorter-capture' || kind === 'restored-exact-capture') {
              await fs.rm(path.join(prepared.directory, usageLedgerFile));
              await fs.rm(path.join(prepared.directory, usageReportFile));
            }
            abort.abort();
            return outcome;
          },
        };
      };
      await assert.rejects(
        runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: abort.signal }),
        { name: 'AbortError' }
      );
      const receipt = await f.saved('statement-receipt.json');
      if (measured) assert.ok(Number.isSafeInteger(receipt.receipt.spendMicrousd) && receipt.receipt.spendMicrousd > 0);
      else assert.equal(receipt.receipt.spendMicrousd, null);
      assert.deepEqual(receipt.partialStatementDraft.draft, draft);
      assert.deepEqual(f.phases(), ['verify_estimate', 'verify_statement']);
      if (measured) {
        assert.equal((await f.saved('cap-pause.json')).status, 'incomplete');
        f.chooseReplies.push('publish');
        assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
        assert.equal(f.state.selected.verified?.[0]?.spendMicrousd, receipt.receipt.spendMicrousd);
      } else {
        await assert.rejects(f.saved('cap-pause.json'), { code: 'ENOENT' });
        let originalStdout: string | undefined;
        if (kind === 'restored-shorter-capture') {
          assert.ok(capturePath);
          originalStdout = await fs.readFile(capturePath, 'utf8');
          await fs.writeFile(capturePath, originalStdout.slice(originalStdout.indexOf('\n') + 1));
        }
        await f.run('CH-40');
        if (kind === 'restored-shorter-capture') {
          assert.ok(capturePath && originalStdout);
          assert.equal(recoveredStatement, 1);
          for (const file of [usageLedgerFile, usageReportFile])
            await assert.rejects(fs.stat(path.join(path.dirname(capturePath), file)), { code: 'ENOENT' });
          assert.equal(
            (await readVerificationPhaseReceipt(f.state.lastDirectory, 'statement'))?.receipt.spendMicrousd,
            null
          );
          await fs.writeFile(capturePath, originalStdout);
          await f.run('CH-40');
          assert.equal(recoveredStatement, 2);
        }
        if (kind === 'restored-shorter-capture' || kind === 'restored-exact-capture') {
          assert.ok(capturePath);
          const report = JSON.parse(await fs.readFile(path.join(path.dirname(capturePath), usageReportFile), 'utf8'));
          assert.equal(report.accounting, 'complete');
        }
        if (kind === 'restored-exact-capture' || kind === 'restored-shorter-capture') {
          const recovered = await readVerificationPhaseReceipt(f.state.lastDirectory, 'statement');
          assert.ok(recovered?.receipt.spendMicrousd);
          assert.equal((await f.saved('cap-pause.json')).status, 'incomplete');
          f.chooseReplies.push('publish');
          assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
          assert.equal(f.state.selected.verified?.[0]?.spendMicrousd, recovered.receipt.spendMicrousd);
        } else {
          assert.match(f.shown.join('\n'), /spend is unavailable|usage cannot be reconciled/i);
          assert.equal(f.state.selected.verified?.length ?? 0, 0);
        }
      }
      assert.deepEqual(f.phases(), ['verify_estimate', 'verify_statement']);
    });
  }
});

test('native statement final prose remains unconfirmed after a display refusal', async (t) => {
  const f = await fixture(t);
  const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'native-repair-evidence-'));
  const native = await nativeBinaries(directory);
  const lane = structuredClone(f.lanes.statement);
  lane.profile.model.capabilities = ['isolated_context', 'structured_output', 'files'];
  const draft = { kind: 'verify_statement', declaration: 'exactClaim', relativePath: 'Main.lean', source };
  const cause = 'The complete Lean type cannot be displayed within the statement limit.';
  await native.setScenario({
    launchRoles: {
      verify_statement: {
        ...publicationPhase('statement-refusal', draft),
        finalText: 'I could not produce a revised draft.',
      },
    },
  });
  const result = await runVerificationPhase(
    { phase: 'statement', context: f.context },
    lane,
    {},
    {
      directory,
      executor: (_task, root) => new SubscriptionExecutor({ ...native, root }),
      checkId: fixtureId(9),
      contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
      remainingMicrousd: 10_000_000,
      signal: t.signal,
      statementCheck: {
        sources: [],
        toolchain: {
          directory,
          bin: path.join(directory, 'bin'),
          packages: path.join(directory, 'packages'),
          evidence: { lean: '', mathlib: '', manifestSha256: '', toolchainSha256: '' },
        },
      },
      beforeDispatch: async (preparedDirectory) =>
        fs.writeFile(
          path.join(preparedDirectory, 'statement-display-repair.json'),
          canonicalTransportJson({ cause, draft, feedback: cause }),
          { mode: 0o600 }
        ),
    }
  );
  assert.equal(result.failure, 'invalid_output');
  assert.deepEqual(result.statementDisplayRepair, { cause, replacement: false, response: 'unconfirmed' });
  assert.equal(result.output, null);
  assert.deepEqual(result.partialStatementDraft?.draft, draft);
  const prepared = path.join(directory, 'statement', result.receipt.executionId);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(prepared, refusedOutputFile), 'utf8')),
    'I could not produce a revised draft.'
  );
  assert.deepEqual(await readSubmissions(prepared), { calls: 1, accepted: 0, rejected: 1 });
  assert.equal((await native.audit()).filter((entry) => entry.kind === 'dispatch').length, 1);
});

test('a verdict accepted before the provider flags the next request stands, through either native adapter', async (t) => {
  const answer = { kind: 'verify_backjudge', verdict: 'different', reason: 'Synthetic judge.' };
  const flagged = 'Invalid prompt: your prompt was flagged as potentially violating our usage policy.';
  const typeSha256 = await verificationTypeDigest('True');
  const statement = {
    declaration: 'main',
    relativePath: 'Main.lean',
    elaboratedType: 'True',
    typeSha256,
    source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
    origin: { kind: 'written' as const },
  };
  const measured = publicationPhase('judged', answer).postSubmitRawResponses;
  for (const [judge, variant, pauses] of [
    ['openai', { rawResponses: [{ ...measured[0], id: 'earlier' }] }, false],
    // An earlier request of the same session that reported no usage: `--yes` still asks before the next proof.
    ['openai', { retryNotices: 1 }, true],
    // The request that submitted is the one without usage.
    ['openai', { rawResponses: measured, postSubmitRawResponses: [] }, true],
    // Claude Code's ledger never counts the refused request, so it cannot show that only that one is missing.
    ['anthropic', {}, true],
  ] as const) {
    const f = await fixture(t, { formalizer: judge === 'openai' ? 'anthropic' : 'openai' });
    const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'native-stop-'));
    const native = await nativeBinaries(directory);
    const lane = structuredClone(backTranslationLanes(f.lanes.review as never).judge);
    assert.equal(lane.profile.model.provider, judge);
    lane.profile.model.capabilities = ['isolated_context', 'structured_output', 'files'];
    await native.setScenario({
      launchRoles: {
        verify_backjudge: {
          ...publicationPhase('judged', answer),
          // Shape only, from Codex 0.179.0: an error frame that will not be retried, then a failed turn.
          errorBeforeTerminal: { message: flagged, codexErrorInfo: 'other' },
          terminalStatus: judge === 'openai' ? 'failed' : 'error_during_execution',
          // Codex completes the refused turn a moment after its error, as on a busy host.
          ...(judge === 'openai' && { terminalDelayMs: 400 }),
          ...variant,
        },
      },
    });
    const result = await runVerificationPhase(
      { phase: 'backjudge', context: f.context, statement, translation: 'Synthetic.' },
      lane,
      {},
      {
        directory,
        evidenceDirectory: directory,
        executor: (_task, root) => new SubscriptionExecutor({ ...native, root }),
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
        targetVersionId: fixtureId(4),
        remainingMicrousd: 10_000_000,
        spendMinimumLabels: true,
        signal: t.signal,
      }
    );
    const label = JSON.stringify([judge, variant, result]);
    const root = path.join(directory, 'backjudge', result.receipt.executionId);
    const { outcome } = JSON.parse(await fs.readFile(path.join(root, 'outcome.json'), 'utf8'));
    assert.deepEqual([outcome.failure, outcome.launch.submitted], ['refusal', true], label);
    assert.deepEqual(outcome.launch.submissions, { calls: 1, accepted: 1, rejected: 0 }, label);
    if (judge === 'openai') assert.equal(outcome.profile.control.terminal.status, 'failed', label);
    if (!pauses) {
      // The ledger every such session saved so far left: measured responses, then one request with nothing of its own.
      const ledger = JSON.parse(await fs.readFile(path.join(root, usageLedgerFile), 'utf8'));
      assert.deepEqual(ledger.reasons, ['attempts_without_usage', 'failed_terminal'], label);
      assert.deepEqual([ledger.accounting, ledger.attemptsWithoutUsage], ['lower_bound', 1], label);
      assert.equal(ledger.responses.length, 2, label);
      assert.deepEqual(new Set(Object.values(ledger.failedAttemptCalls)), new Set([0]), label);
    }
    // The answer is the step's, the call is not made again, and its spend is a minimum.
    assert.equal(result.failure, null, label);
    assert.deepEqual(result.output, answer, label);
    assert.equal(result.refused.length, 0, label);
    assert.equal((await native.audit()).filter((entry) => entry.kind === 'dispatch').length, 1, label);
    assert.equal(result.receipt.spendMinimum, true, label);
    assert.equal(await spendIsMinimum(directory), pauses, label);
    // Only the private receipt says the session was stopped.
    const [evidence] = (await fs.readdir(directory)).filter((name) => name.startsWith('phase-'));
    assert.doesNotMatch(
      await fs.readFile(path.join(directory, evidence!), 'utf8'),
      /stoppedAfterAnswer|refusal|flagged/u
    );
    assert.match(await fs.readFile(path.join(directory, 'backjudge-receipt.json'), 'utf8'), /"stoppedAfterAnswer"/u);
  }
});

test('HB33: a call that ended at the provider’s output cap is made once more one effort lower, through either native adapter', async (t) => {
  const answer = { kind: 'verify_backjudge', verdict: 'different', reason: 'Synthetic judge.' };
  const statement = {
    declaration: 'main',
    relativePath: 'Main.lean',
    elaboratedType: 'True',
    typeSha256: await verificationTypeDigest('True'),
    source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
    origin: { kind: 'written' as const },
  };
  const good = publicationPhase('judged', answer);
  const codexEnd = (message: object) => ({
    ...good,
    submissions: [],
    mode: 'policy_rejection',
    errorBeforeTerminal: message,
  });
  for (const [judge, end, again, failure = 'output_limit'] of [
    ['anthropic', { ...good, submissions: [], cappedResponses: 4 }, true],
    ['openai', codexEnd({ message: 'Incomplete response returned, reason: max_output_tokens' }), true],
    // The session's own room, not one response's: the same input at a lower effort would not fit either.
    ['openai', codexEnd({ message: 'Out of room.', codexErrorInfo: 'sessionBudgetExceeded' }), false],
    // An answer was accepted before the cap: it stands, and one that can no longer be read back is not asked for again.
    ['anthropic', { ...good, cappedResponses: 1 }, false, null],
    ['anthropic', { ...good, cappedResponses: 1, damageSubmitted: true }, false],
    ['anthropic', { ...good, cappedResponses: 1, damageSubmitted: 'unreadable' }, false],
  ] as [string, object, boolean, null?][]) {
    const f = await fixture(t, { formalizer: judge === 'openai' ? 'anthropic' : 'openai' });
    const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'native-cap-'));
    const native = await nativeBinaries(directory);
    const lane = structuredClone(backTranslationLanes(f.lanes.review as never).judge);
    assert.equal(lane.profile.model.provider, judge);
    lane.profile.model.capabilities = ['isolated_context', 'structured_output', 'files'];
    const { effort } = lane.profile.model;
    const lines: string[] = [];
    await native.setScenario({ launchRoles: { verify_backjudge: { ...good, cases: [{ effort, scenario: end }] } } });
    const result = await runVerificationPhase(
      { phase: 'backjudge', context: f.context, statement, translation: 'Synthetic.' },
      lane,
      {},
      {
        directory,
        evidenceDirectory: directory,
        executor: (_task, root) => new SubscriptionExecutor({ ...native, root }),
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
        targetVersionId: fixtureId(4),
        remainingMicrousd: 50_000_000,
        spendMinimumLabels: true,
        lowerEffortRetry: true,
        report: async (line) => void lines.push(line),
        signal: t.signal,
      }
    );
    const label = JSON.stringify([judge, again, result, lines]);
    assert.equal((await native.audit()).filter((entry) => entry.kind === 'dispatch').length, again ? 2 : 1, label);
    if (!again) {
      assert.deepEqual([result.failure, result.refused], [failure, []], label);
      assert.deepEqual(result.output, failure === null ? answer : null, label);
      continue;
    }
    assert.equal(result.failure, null, label);
    assert.deepEqual(result.output, answer, label);
    assert.equal(result.receipt.route.effort, nextLowerEffort(effort), label);
    const [capped] = result.refused;
    assert.equal(result.refused.length, 1, label);
    assert.deepEqual(
      [capped!.receipt.route.effort, capped!.continuedBy, 'outputCapped' in capped!],
      [effort, result.receipt.executionId, true],
      label
    );
    assert.match(
      lines.join('\n'),
      / hit its output limit on the back-translation check at \w+ effort · trying once more at /u
    );
    const root = path.join(directory, 'backjudge', capped!.receipt.executionId);
    const { outcome } = JSON.parse(await fs.readFile(path.join(root, 'outcome.json'), 'utf8'));
    assert.deepEqual([outcome.failure, outcome.launch.outputCapped], ['output_limit', true], label);
    // What the capped session used is kept, as the minimum a failed session's always is; this Codex turn reported none.
    // Neither holds anything up.
    const { spendMicrousd, spendMinimum } = capped!.receipt;
    if (judge === 'openai') assert.equal(spendMicrousd, null, label);
    else assert.deepEqual([spendMicrousd! > 0, spendMinimum], [true, true], label);
    assert.equal(await spendIsMinimum(directory), false, label);
  }
});

test('an abandoned preparation claim closes its execution unsent and the phase retries under a fresh one', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.root, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(path.join(f.root, 'claim-'));
  const create = f.options.executor;
  let stop = true;
  const executor: typeof create = (...args) => {
    const fake = create(...args);
    const prepare = fake.prepareLaunch.bind(fake);
    fake.prepareLaunch = async (request, signal) => {
      // The real adapters claim the execution directory before they save a preparation.
      const claim = await prepareDirectory(args[1], request);
      if (stop) throw new Error('Synthetic stop while preparing.');
      try {
        return await prepare(request, signal);
      } finally {
        await claim.release();
      }
    };
    return fake;
  };
  const estimate = () =>
    runVerificationPhase(
      { phase: 'estimate', context: f.context },
      f.lanes.estimate,
      {},
      {
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
        directory,
        remainingMicrousd: 1_000_000,
        executor,
        signal: t.signal,
      }
    );
  await estimate();
  // A stopped process leaves its dispatch record and claim, and never writes a receipt.
  await fs.unlink(path.join(directory, 'estimate-receipt.json'));
  const dispatch = JSON.parse(await fs.readFile(path.join(directory, 'estimate-dispatch.json'), 'utf8'));
  const claimed = path.join(directory, 'estimate', dispatch.executionId);
  const claim = await fs.readFile(path.join(claimed, 'preparation.lock'), 'utf8');
  assert.equal(await executionMayHaveStarted(claimed), false);
  stop = false;
  const unsent = await estimate();
  assert.equal(unsent.receipt.executionId, dispatch.executionId);
  assert.equal(unsent.receipt.spendMicrousd, 0);
  assert.equal(unsent.interrupted, true);
  assert.match(unsent.failure ?? '', /held this execution before provider dispatch/);
  assert.equal(f.requests.length, 0);
  assert.equal(await fs.readFile(path.join(claimed, 'preparation.lock'), 'utf8'), claim);
  await assert.rejects(fs.stat(path.join(directory, 'estimate-provider-start.json')), { code: 'ENOENT' });
  const legacyPath = path.join(directory, 'estimate-receipt.json');
  const legacyReceipt = JSON.parse(await fs.readFile(legacyPath, 'utf8'));
  delete legacyReceipt.unsent;
  await fs.writeFile(legacyPath, JSON.stringify(legacyReceipt));
  await fs.mkdir(path.join(directory, 'estimate-interruption-1'), { mode: 0o700 });
  const nativeTemp = path.join(claimed, 'claude-' + process.getuid!());
  await fs.mkdir(nativeTemp, { mode: 0o700 });
  const paidEvidence = path.join(nativeTemp, 'task-output');
  await fs.writeFile(paidEvidence, '{}', { mode: 0o600 });
  await assert.rejects(estimate(), /cannot be reconciled/);
  assert.equal(f.requests.length, 0);
  await fs.unlink(paidEvidence);
  const retried = await estimate();
  assert.notEqual(retried.receipt.executionId, dispatch.executionId);
  assert.equal(retried.failure, null);
  assert.equal(f.requests.length, 1);
  assert.ok(await fs.stat(path.join(directory, 'estimate-interruption-1', 'estimate-provider-start.json')));
  // A capture or usage record is evidence of provider work even with every marker and outcome gone.
  for (const record of [
    'stdout.ndjson',
    'response-1.pending.sse',
    'http-1.json',
    usageLedgerFile,
    usageReportFile,
    roundTripFile,
    submissionLogFile,
    acceptedSubmissionFile,
    refusedOutputFile,
    'harness.json',
    'sandbox.json',
    'computation.json',
    'runtime.partial',
    'runtime-retained.json',
    'a-record-added-later.json',
  ]) {
    await fs.writeFile(path.join(claimed, record), '', { mode: 0o600 });
    assert.equal(await executionMayHaveStarted(claimed), true, record);
    await fs.unlink(path.join(claimed, record));
  }
  // The native tools use this directory as TMPDIR while a preparation is probed.
  assert.deepEqual(await fs.readdir(nativeTemp), []);
  await fs.mkdir(path.join(claimed, '.sandbox-check-abc123'));
  assert.equal(await executionMayHaveStarted(claimed), false);
  // A retry directory without the interruption receipt that precedes it cannot be reconciled.
  const orphan = await fs.mkdtemp(path.join(f.root, 'orphan-'));
  await fs.mkdir(path.join(orphan, 'estimate-interruption-1'), { mode: 0o700 });
  stop = true;
  await assert.rejects(
    runVerificationPhase(
      { phase: 'estimate', context: f.context },
      f.lanes.estimate,
      {},
      {
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
        directory: orphan,
        remainingMicrousd: 1_000_000,
        executor,
        signal: t.signal,
      }
    ),
    /later estimate attempt exists without its earlier receipt/
  );
  assert.equal(f.requests.length, 1);
});

test('a surviving phase envelope or native scratch keeps a retained request from being sent again', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.root, { recursive: true, mode: 0o700 });
  const estimate = (directory: string) =>
    runVerificationPhase(
      { phase: 'estimate', context: f.context },
      f.lanes.estimate,
      {},
      {
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(8), sha256: 'a'.repeat(64), byteLength: 1 },
        directory,
        evidenceDirectory: directory,
        remainingMicrousd: 1_000_000,
        executor: f.options.executor,
        signal: t.signal,
      }
    );
  for (const survivor of ['envelope', 'scratch']) {
    const directory = await fs.mkdtemp(path.join(f.root, 'evidence-'));
    const paid = await estimate(directory);
    assert.ok(await readVerificationPhaseResearch(directory, paid.receipt));
    const sent = f.requests.length;
    // The receipt, the start marker and every adapter record are lost.
    await fs.unlink(path.join(directory, 'estimate-receipt.json'));
    await fs.unlink(path.join(directory, 'estimate-provider-start.json'));
    await fs.rm(path.join(directory, 'estimate'), { recursive: true });
    if (survivor === 'scratch') {
      for (const name of await fs.readdir(directory))
        if (name.startsWith('phase-')) await fs.unlink(path.join(directory, name));
      await fs.mkdir(path.join(directory, 'scratch', paid.receipt.executionId), { recursive: true, mode: 0o700 });
    }
    const pending = await estimate(directory);
    assert.equal(pending.receipt.executionId, paid.receipt.executionId, survivor);
    assert.equal(pending.receipt.spendMicrousd, null, survivor);
    assert.equal(f.requests.length, sent, survivor);
    await assert.rejects(fs.stat(path.join(directory, 'estimate-provider-start.json')), { code: 'ENOENT' });
  }
});

test('canonical instances let a large complex matrix residual reach approval', {
  skip: !toolchainRoot,
  timeout: 16 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  const imports =
    [
      'module',
      'public import Mathlib.Analysis.InnerProductSpace.PiL2',
      'public import Mathlib.Analysis.Matrix.Normed',
      'open scoped Matrix',
    ].join('\n') + '\n';
  const residual = '‖A *ᵥ x - b‖';
  let claim = '(' + residual + ' = ' + residual + ')';
  let proof = 'rfl';
  for (let depth = 0; depth < 5; depth++) {
    claim = '(' + claim + ' ∧ ' + claim + ')';
    proof = '(And.intro ' + proof + ' ' + proof + ')';
  }
  const signature = 'theorem exactClaim (A : Matrix (Fin 2) (Fin 2) ℂ) (x b : Fin 2 → ℂ) : ';
  f.state.draftedSource = imports + 'public ' + signature + claim + ' := by sorry\n';
  await fs.mkdir(f.root, { mode: 0o700 });
  const project = await fs.mkdtemp(path.join(f.root, 'matrix-fixture-'));
  const leanPath = path.join(project, 'Main.lean');
  await fs.writeFile(leanPath, f.state.draftedSource);
  const checkOptions = { leanPath: project, scratchRoot: f.root, toolchain, signal: t.signal };
  await assert.rejects(
    freezeVerificationType(checkOptions, 'exactClaim', 'Main.lean', undefined, 'qualified'),
    /\(\d+ UTF-16 code units, limit 65536\)/
  );
  f.options.onStatementCheckpoint = async () => {};
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const { frozen } = await f.saved('approval.json');
  assert.equal(frozen.typeRenderingFormat, 'qualified-canonical-v1');
  assert.ok(frozen.instanceElision.elided > 0);
  assert.ok(frozen.instanceElision.checked >= frozen.instanceElision.elided);
  assert.ok(frozen.elaboratedType.length <= 65_536);
  assert.match(frozen.elaboratedType, / @?Norm.norm|Norm.norm/u);
  assert.match(f.shown.join('\n'), /canonical instance arguments are shown as placeholders/);
  assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge']);

  await fs.writeFile(leanPath, imports + 'public ' + signature + claim + ' := ' + proof + '\n');
  await fs.writeFile(
    path.join(project, 'Verification.lean'),
    [
      'module',
      'public import Main',
      'open scoped Matrix',
      'public ' + signature.replace('exactClaim', 'restatement') + claim + ' := exactClaim A x b',
      'public theorem jointWitness : ∃ _A : Matrix (Fin 2) (Fin 2) ℂ, ∃ _x : Fin 2 → ℂ, ∃ _b : Fin 2 → ℂ, True := ⟨0, 0, 0, trivial⟩',
    ].join('\n') + '\n'
  );
  const replay = await checkVerificationProject(checkOptions, frozen);
  assert.equal(replay.status, 'passed', replay.cause ?? undefined);
  assert.equal(replay.checker.mainTypeSha256, frozen.typeSha256);
  await fs.unlink(path.join(project, 'Verification.lean'));

  const norm = '@Norm.norm (Fin 2 → ℂ) (⟨fun _ => 0⟩ : Norm (Fin 2 → ℂ)) b';
  await fs.writeFile(leanPath, imports + 'public ' + signature + norm + ' = 0 := by sorry\n');
  const short = await freezeVerificationType(checkOptions, 'exactClaim', 'Main.lean');
  assert.equal(short.frozen.instanceElision, undefined);
  assert.match(short.frozen.elaboratedType, /Norm.mk/);
  await fs.writeFile(leanPath, imports + 'public ' + signature + '(' + norm + ' = 0) ∧ ' + claim + ' := by sorry\n');
  const mixed = await freezeVerificationType(checkOptions, 'exactClaim', 'Main.lean');
  assert.ok(mixed.frozen.instanceElision?.elided);
  assert.match(mixed.frozen.elaboratedType, /Norm.mk/);
});

test('proof-only imports cannot change the approved instance display', {
  skip: !toolchainRoot,
  timeout: 12 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const project = await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-instance-context-'));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const main = path.join(project, 'Main.lean');
  const type = '(default : Fin (1 + 2)) = (default : Fin (1 + 2))';
  const source = 'module\npublic import Init\npublic theorem exactClaim : ' + type;
  const options = { leanPath: project, scratchRoot: await fs.realpath(tmpdir()), toolchain, signal: t.signal };
  await fs.writeFile(main, source + ' := by sorry\n');
  const { frozen } = await freezeVerificationType(options, 'exactClaim', 'Main.lean', undefined, 'elided');
  assert.ok(frozen.instanceElision);
  assert.ok(!frozen.instanceElision.imports.includes('Mathlib.Data.Fin.Basic'));
  await fs.writeFile(main, source + ' := rfl\n');
  await fs.writeFile(
    path.join(project, 'Verification.lean'),
    'module\npublic import Mathlib.Data.Fin.Basic\npublic import Main\npublic theorem restatement : ' +
      type +
      ' := rfl\n'
  );
  const result = await checkVerificationProject(options, frozen);
  assert.equal(result.status, 'passed', result.cause ?? undefined);
  assert.equal(result.checker.mainTypeSha256, frozen.typeSha256);
});

test('proof replay retains and independently loads an unused approved display import', {
  skip: !toolchainRoot,
  timeout: 12 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'ch-verify-removed-display-context-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await fs.mkdir(project, { mode: 0o700 });
  const main = path.join(project, 'Main.lean');
  const type = '(default : Fin (1 + 2)) = (default : Fin (1 + 2))';
  const draft = 'module\npublic import Init\npublic import Mathlib.Data.Nat.Basic\npublic theorem exactClaim : ' + type;
  const options = { leanPath: project, scratchRoot: root, toolchain, signal: t.signal };
  await fs.writeFile(main, draft + ' := by sorry\n');
  const { frozen } = await freezeVerificationType(options, 'exactClaim', 'Main.lean', undefined, 'elided');
  assert.ok(frozen.instanceElision);
  assert.ok(frozen.instanceElision.imports.includes('Mathlib.Data.Nat.Basic'));
  await fs.writeFile(main, draft.replace('public import Mathlib.Data.Nat.Basic\n', '') + ' := rfl\n');
  await fs.writeFile(
    path.join(project, 'Verification.lean'),
    'module\npublic import Main\n' +
      'public def Nat.succ_injective : Nat := 0\n' +
      'public theorem restatement : ' +
      type +
      ' := rfl\n'
  );
  const expectedContext = Buffer.from(canonicalTransportJson(frozen.instanceElision.imports));
  const passed = await checkVerificationProject(options, frozen);
  assert.equal(passed.status, 'passed', passed.cause ?? undefined);
  assert.equal(passed.checker.mainTypeSha256, frozen.typeSha256);
  const stopped = await checkVerificationProject({ ...options, signal: AbortSignal.abort() }, frozen);
  assert.equal(stopped.status, 'incomplete');
  assert.equal(stopped.checker.build?.stdout, '');
  for (const [executionId, result] of [
    [fixtureId(79), passed],
    [fixtureId(80), stopped],
  ] as const) {
    const file = result.files.find(({ relativePath }) => relativePath === 'INSTANCE-CONTEXT.json');
    assert.deepEqual(file?.bytes, expectedContext);
    const archive = new Map();
    const round = path.join(root, executionId);
    await fs.mkdir(round, { mode: 0o700 });
    await archiveVerificationProof(
      root,
      round,
      { executionId, route: verifyExecutionRoute(lanesFor('openai', false).proof), spendMicrousd: 1 },
      'a'.repeat(64),
      [],
      result,
      archive
    );
    const phase = archive.get('evidence/phase-' + executionId + '.json');
    assert.ok(phase);
    const saved = JSON.parse(await fs.readFile(path.join(root, 'artifact-' + phase.sha256), 'utf8'));
    const context = saved.checked.files.find(
      ({ relativePath }: { relativePath: string }) => relativePath === 'INSTANCE-CONTEXT.json'
    );
    assert.equal(context.sha256, verificationSha256(expectedContext));
    assert.deepEqual(Buffer.from(context.base64, 'base64'), expectedContext);
  }
});

test('one native display repair keeps one paid statement receipt and approves only a displayable replacement', {
  skip: !toolchainRoot,
  timeout: 16 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const names = Array.from({ length: 560 }, (_, i) => 'v' + i).join(' ');
  for (const [label, kind, fits] of [
    ['replacement fits', 'submit', true],
    ['replacement in the final envelope fits', 'envelope', true],
    ['replacement is also undisplayable', 'submit', false],
    ['unchanged follow-up ends the repair opportunity', 'same', false],
    ['unchanged final envelope ends the repair opportunity', 'same-envelope', false],
    ['provider failure leaves no replacement', 'missing', false],
    ['a replacement fails submission validation', 'invalid', false],
    ['provider failure keeps a corrected final envelope as partial work', 'failed-envelope', false],
    ['the original final envelope cannot hide a pending correction', 'repeated-envelope', false],
    ['disconnect without a terminal frame keeps the draft', 'disconnect', false],
  ] as const) {
    await t.test(label, async (subtest) => {
      const f = await fixture(subtest, { toolchain });
      f.options.onStatementCheckpoint = async () => {};
      const amount = kind === 'missing' ? 50_000_000 : 125_000;
      f.state.statementSpend = amount;
      const huge = 'module\npublic theorem exactClaim (' + names + ' : Nat) : True := by sorry\n';
      const first = { kind: 'verify_statement', declaration: 'exactClaim', relativePath: 'Main.lean', source: huge };
      const replacement = {
        ...first,
        source: fits
          ? 'import Mathlib.Data.Nat.Basic\ndef iterate (n : Nat) := n\ntheorem exactClaim (n : Nat) : iterate n = iterate n := by sorry\n'
          : huge + '\n-- still too large\n',
      };
      const baseExecutor = f.options.executor;
      f.options.executor = (...args) => {
        const base = baseExecutor(...args);
        return {
          ...base,
          async dispatchLaunch(prepared, signal) {
            const result = await base.dispatchLaunch(prepared, signal);
            const { directory, request } = prepared;
            if (request.task.launch.outputRole !== 'verify_statement') return result;
            await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }), { mode: 0o600 });
            await fs.writeFile(
              path.join(directory, 'dispatch.json'),
              JSON.stringify({ startedAt: new Date().toISOString() }),
              { mode: 0o600 }
            );
            const { command, args } = submitServerCommand(directory);
            const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], signal: subtest.signal });
            let stderr = '';
            child.stderr.on('data', (chunk) => (stderr += chunk));
            const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
            const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
            async function submit(id: number, draft: typeof first) {
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  method: 'tools/call',
                  params: { name: 'submit', arguments: draft },
                }) + '\n'
              );
              const response = await lines.next();
              assert.ok(response.value, stderr);
              const { error, result } = JSON.parse(response.value);
              assert.equal(error, undefined);
              return result;
            }
            try {
              const refusal = await submit(1, first);
              assert.equal(refusal.isError, true);
              assert.match(refusal.content[0].text, /\(printer recursion\)/);
              assert.match(refusal.content[0].text, /named project defs.*65,536 UTF-16 code units.*binder/s);
              assert.equal((await readSubmissions(directory)).output, undefined);
              if (kind === 'invalid') assert.equal((await submit(2, { ...replacement, source: '' })).isError, true);
              if (kind === 'submit' || kind === 'same')
                assert.equal((await submit(2, kind === 'same' ? first : replacement)).content[0].text, 'accepted');
            } finally {
              child.stdin.end();
              assert.equal(await closed, 0, stderr);
            }
            const { output, calls, accepted, rejected } = await readSubmissions(directory);
            const submitted = kind === 'submit' || kind === 'same';
            assert.deepEqual(
              [calls, accepted, rejected],
              submitted ? [2, 1, 1] : kind === 'invalid' ? [2, 0, 2] : [1, 0, 1]
            );
            if (kind === 'repeated-envelope') {
              // The tool recorded the newer input before losing its pipe. The adapter
              // independently observed the older draft in the final envelope.
              await fs.writeFile(
                path.join(directory, 'statement-submission-pending.json'),
                canonicalTransportJson(replacement),
                { mode: 0o600 }
              );
            }
            const envelope = kind === 'repeated-envelope' || kind === 'same-envelope' ? first : replacement;
            return {
              ...result,
              ...(kind === 'missing' && { failure: 'transport' as const, responseTerminal: true }),
              ...(kind === 'invalid' && { failure: 'invalid_output' as const, responseTerminal: true }),
              ...(kind === 'failed-envelope' && { failure: 'timeout' as const, responseTerminal: true }),
              ...(kind === 'disconnect' && { state: 'unknown' as const, failure: 'transport' as const }),
              launch: {
                requests: 2,
                harnessRetries: 0,
                issues: [],
                terminalStatus: kind === 'disconnect' ? null : 'completed',
                outputCaptured: true,
                submitted,
                endedAt: fixtureTime,
              },
              research:
                kind === 'missing' || kind === 'disconnect' || kind === 'invalid'
                  ? null
                  : parseLaunchResearch(request.task.launch, output ?? envelope),
            };
          },
        };
      };
      assert.equal(await f.run('CH-40', true), fits ? EXIT.ok : EXIT.setup, f.shown.join('\n'));
      assert.deepEqual(
        f.phases(),
        fits ? ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge'] : ['verify_statement']
      );
      const receipt = await f.saved('statement-receipt.json');
      assert.equal(receipt.receipt.spendMicrousd, kind === 'disconnect' ? null : amount);
      assert.deepEqual(receipt.statementDisplayRepair, {
        cause: 'The complete Lean type cannot be displayed within the statement limit (printer recursion).',
        replacement: kind === 'submit' || kind === 'envelope',
        response:
          kind === 'missing'
            ? 'none'
            : kind === 'disconnect'
              ? 'unconfirmed'
              : kind === 'same' || kind === 'same-envelope'
                ? 'unchanged'
                : 'submitted',
      });
      if (fits) {
        assert.match((await f.saved('approval.json')).statement.elaboratedType, /iterate/u);
        assert.equal((await f.saved('approval.json')).statementExecution.executionId, receipt.receipt.executionId);
        assert.equal(receipt.output.source, replacement.source);
        assert.equal(
          (await f.saved('approval.json')).statement.source.sha256,
          verificationSha256(proofMainSource(replacement.source))
        );
      } else if (kind === 'disconnect') {
        assert.match(f.shown.join('\n'), /spend is unavailable.*reconcile/);
        assert.equal(receipt.partialStatementDraft.draft.source, huge);
        assert.equal(receipt.output, null);
        await assert.rejects(f.saved('cap-pause.json'), { code: 'ENOENT' });
      } else {
        assert.match(
          f.shown.join('\n'),
          /(?:cannot be displayed either|after the display refusal|replacement draft is saved|submitted a replacement|same undisplayable draft).*printer recursion/i
        );
        const pause = await f.saved('cap-pause.json');
        assert.equal(pause.status, 'incomplete');
        if (kind === 'missing') {
          assert.match(pause.cause, /submitted no replacement.*Provider execution: transport/);
          assert.equal(receipt.failure, 'transport');
          assert.equal(receipt.output, null);
          assert.equal(receipt.partialStatementDraft.draft.source, huge);
          const research = await readVerificationPhaseResearch(f.state.lastDirectory, receipt.receipt);
          assert.match(
            JSON.parse(research!.bytes.toString()).statementDisplayRepair.feedback,
            /^rejected\nsource: statement_display_limit\n/u
          );
        }
        if (kind === 'same' || kind === 'same-envelope')
          assert.match(pause.cause, /resubmitted the same undisplayable draft/);
        if (kind === 'invalid') assert.match(pause.cause, /submitted a replacement, but it could not be used/);
        if (kind === 'failed-envelope' || kind === 'repeated-envelope') {
          assert.equal(receipt.output, null);
          assert.equal(receipt.partialStatementDraft.replaced, true);
          assert.match(receipt.partialStatementDraft.draft.source, /still too large/);
          const research = await readVerificationPhaseResearch(f.state.lastDirectory, receipt.receipt);
          const evidence = JSON.parse(research!.bytes.toString());
          assert.match(evidence.partialStatementDraft.draft.source, /still too large/);
          assert.equal(evidence.statementDisplayRepair.draft.source, huge);
        }
        await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
      }
    });
  }
});

test('a new draft whose complete type cannot be displayed pauses with its paid work saved', {
  skip: !toolchainRoot,
  timeout: 3 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  // This statement elaborates. Only the complete printer reaches its recursion limit.
  const names = Array.from({ length: 560 }, (_, i) => 'v' + i).join(' ');
  f.state.draftedSource = 'module\npublic theorem exactClaim (' + names + ' : Nat) : True := by sorry\n';
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = f.shown.length;
    assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
    const shown = f.shown.slice(before).join('\n');
    assert.match(
      shown,
      /elaborated, but it cannot be presented for approval\. The complete Lean type cannot be displayed/
    );
    assert.match(shown, /publish the saved incomplete check/);
    // The saved statement is reused after the display refusal.
    assert.deepEqual(f.phases(), ['verify_statement']);
    assert.equal(f.uploads.size, 0);
    for (const name of ['closed.json', 'delivery.json', 'statement.json'])
      await assert.rejects(f.saved(name), { code: 'ENOENT' });
    const staged = await f.saved('cap-pause.json');
    assert.equal(staged.status, 'incomplete');
    assert.match(staged.cause, /cannot be displayed within the statement limit/);
    assert.equal(staged.statement, null);
    assert.match(JSON.stringify(await f.savedDiagnostics()), /printer recursion/);
  }
  // Declining to continue offers the saved draft and its measured spend as an incomplete check.
  f.chooseReplies.push('publish');
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  const check = f.state.selected.verified?.[0];
  assert.equal(check?.status, 'incomplete');
  assert.equal(check?.statementExecution?.executionId, f.requests[0]!.executionId);
  assert.deepEqual(f.phases(), ['verify_statement']);
  assert.ok(f.uploads.size > 0);
});

test('a saved unreviewed draft that cannot be shown for approval can be published as incomplete', {
  skip: !toolchainRoot,
  timeout: 3 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await legacyFixture(t, { toolchain });
  // Lean merges these binders into one printed group that states only the last type.
  f.state.draftedSource =
    'module\npublic theorem exactClaim (f : Nat → Nat) (g : {n : Nat} → Nat) : f 0 = @g 0 → True := by sorry\n';
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.match(JSON.stringify(await f.savedDiagnostics()), /grouped binder types/);
  const directory = f.state.lastDirectory;
  // Save the checkpoint an older client wrote for this same draft, with the older printer's display.
  const projectDirectory = (await fs.readdir(directory)).find((name) => name.startsWith('statement-project-'));
  assert.ok(projectDirectory);
  const project = path.join(directory, projectDirectory);
  const drafted = await f.saved('statement-receipt.json');
  const estimate = await f.saved('estimate-receipt.json');
  const historical = await freezeVerificationType(
    { leanPath: project, scratchRoot: directory, toolchain, signal: t.signal },
    'exactClaim',
    drafted.output.relativePath,
    undefined,
    'compact'
  );
  assert.match(historical.frozen.elaboratedType, /\(f g : \{n : Nat\} → Nat\)/);
  const { frozen } = historical;
  await fs.writeFile(
    path.join(directory, 'statement.json'),
    canonicalTransportJson({
      projectDirectory,
      frozen,
      statement: {
        declaration: frozen.declaration,
        relativePath: frozen.relativePath,
        elaboratedType: frozen.elaboratedType,
        typeSha256: frozen.typeSha256,
        source: {
          id: (await f.saved('scope.json')).draft.id,
          sha256: verificationSha256(historical.source),
          byteLength: historical.source.byteLength,
        },
        origin: { kind: 'written' },
      },
      statementExecution: drafted.receipt,
      estimate: { ...estimate.receipt, output: estimate.output },
      capMicrousd: (await f.saved('consent.json')).capMicrousd,
      toolchain: toolchain.evidence,
      sources: verificationInventory(await captureVerificationSources(project)),
    }) + '\n',
    { mode: 0o600 }
  );
  const priorDiagnostics = new Set(await fs.readdir(directory));
  const before = f.shown.length;
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  const shown = f.shown.slice(before).join('\n');
  assert.match(
    shown,
    /saved draft cannot be presented for a first approval\. The complete Lean type cannot be displayed/
  );
  const newDiagnostics = (await fs.readdir(directory)).find(
    (name) => name.startsWith('statement-diagnostics-') && !priorDiagnostics.has(name)
  );
  assert.ok(newDiagnostics);
  const diagnostics = await f.saved(newDiagnostics);
  assert.ok(diagnostics.some((run: { stderr: string }) => /complete Lean type cannot be displayed/.test(run.stderr)));

  assert.match(shown, /publish the saved incomplete check/);
  for (const name of ['closed.json', 'delivery.json', 'statement-qualified.json', 'qualified-review'])
    await assert.rejects(fs.stat(path.join(directory, name)), { code: 'ENOENT' });
  f.chooseReplies.push('publish');
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.equal(f.state.selected.verified?.[0]?.status, 'incomplete');
  assert.deepEqual(f.phases(), ['verify_estimate', 'verify_statement']);
});

test('a statement the terminal cannot show verbatim is not frozen for approval', {
  skip: !toolchainRoot,
  timeout: 2 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  // Lean prints this variation selector inside the literal as it is. The terminal removes it.
  f.state.draftedSource = 'module\npublic theorem exactClaim : "a\uFE0Fb".length = 3 := by sorry\n';
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.match(f.shown.join('\n'), /cannot be presented for approval\. .* characters a terminal cannot show verbatim/);
  assert.deepEqual(f.phases(), ['verify_statement']);
  for (const name of ['closed.json', 'delivery.json', 'statement.json'])
    await assert.rejects(f.saved(name), { code: 'ENOENT' });
  const staged = await f.saved('cap-pause.json');
  assert.equal(staged.status, 'incomplete');
  assert.match(staged.cause, /characters a terminal cannot show verbatim/);
  // The terminal expands a tab, which Lean accepts inside a quoted identifier and prints as it is.
  const tabbed = await fixture(t, { toolchain });
  tabbed.state.draftedSource = 'module\npublic theorem exactClaim («a\tb» : Nat) : «a\tb» = «a\tb» := by sorry\n';
  assert.equal(await tabbed.run('CH-40', true), EXIT.setup, tabbed.shown.join('\n'));
  assert.match(tabbed.shown.join('\n'), /characters a terminal cannot show verbatim/);
  await assert.rejects(tabbed.saved('statement.json'), { code: 'ENOENT' });
  // An older draft with no review and an unchanged display takes the same stop before its first approval.
  const older = await legacyFixture(t, { toolchain });
  older.state.draftedSource = 'module\npublic theorem exactClaim : "a\uFE0Fb" = "a\uFE0Fb" := by sorry\n';
  assert.equal(await older.run('CH-40', true), EXIT.setup, older.shown.join('\n'));
  const directory = older.state.lastDirectory;
  const projectDirectory = (await fs.readdir(directory)).find((name) => name.startsWith('statement-project-'));
  assert.ok(projectDirectory);
  const project = path.join(directory, projectDirectory);
  const drafted = await older.saved('statement-receipt.json');
  const estimate = await older.saved('estimate-receipt.json');
  const legacy = await withVerificationDraft(
    { leanPath: project, scratchRoot: directory, toolchain, signal: t.signal },
    'exactClaim',
    drafted.output.relativePath,
    undefined,
    async (read, display) => {
      const saved = await read('legacy');
      assert.equal(await display(), saved.frozen.elaboratedType);
      return saved;
    }
  );
  await fs.writeFile(
    path.join(directory, 'statement.json'),
    canonicalTransportJson({
      projectDirectory,
      frozen: legacy.frozen,
      statement: {
        declaration: legacy.frozen.declaration,
        relativePath: legacy.frozen.relativePath,
        elaboratedType: legacy.frozen.elaboratedType,
        typeSha256: legacy.frozen.typeSha256,
        source: {
          id: (await older.saved('scope.json')).draft.id,
          sha256: verificationSha256(legacy.source),
          byteLength: legacy.source.byteLength,
        },
        origin: { kind: 'written' },
      },
      statementExecution: drafted.receipt,
      estimate: { ...estimate.receipt, output: estimate.output },
      capMicrousd: (await older.saved('consent.json')).capMicrousd,
      toolchain: toolchain.evidence,
      sources: verificationInventory(await captureVerificationSources(project)),
    }) + '\n',
    { mode: 0o600 }
  );
  const before = older.shown.length;
  assert.equal(await older.run('CH-40', true), EXIT.setup, older.shown.join('\n'));
  assert.match(older.shown.slice(before).join('\n'), /characters a terminal cannot show verbatim/);
  assert.deepEqual(older.phases(), ['verify_estimate', 'verify_statement']);
  for (const name of ['approval.json', 'delivery.json', 'closed.json', 'statement-qualified.json'])
    await assert.rejects(older.saved(name), { code: 'ENOENT' });
});

test('the verbatim terminal check matches what the exact display changes', () => {
  assert.equal(terminalShowsVerbatim('∀ (n : Nat),\n  @Eq.{1} Nat n n ✝'), true);
  for (const changed of ['a\tb', 'a\uFE0Fb', 'a\u200Bb', 'a\rb', 'a\u2028b', 'a\u001Bb', 'a\u202Eb'])
    assert.equal(terminalShowsVerbatim(changed), false, JSON.stringify(changed));
});

test('an unreviewed older draft keeps its own representation and stops before review if extraction is impossible', {
  skip: !toolchainRoot,
  timeout: 4 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const runtime = { ...toolchain };
  const f = await legacyFixture(t, { toolchain: runtime });
  // A definition already in the workspace: its legacy representation fits the limit and its new
  // expression table does not.
  const labels = 'module\npublic def label : String := "' + '\\"'.repeat(140_000) + '"\n';
  const seedWorkspace = async (resultsPath: string) => {
    await fs.mkdir(path.join(resultsPath, 'lean'));
    await fs.writeFile(path.join(resultsPath, 'lean', 'Labels.lean'), labels);
  };
  await seedWorkspace(f.resultsPath);
  f.state.draftedSource = 'module\npublic import Labels\npublic theorem exactClaim : label = label := by sorry\n';
  // Stop the first run before it freezes anything, as an older client's saved draft would resume.
  runtime.bin = path.join(f.root, 'unavailable-lean', 'bin');
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  runtime.bin = toolchain.bin;
  const directory = f.state.lastDirectory;
  const projectDirectory = (await fs.readdir(directory)).find((name) => name.startsWith('statement-project-'));
  assert.ok(projectDirectory);
  const project = path.join(directory, projectDirectory);
  const drafted = await f.saved('statement-receipt.json');
  const estimate = await f.saved('estimate-receipt.json');
  const legacy = await withVerificationDraft(
    { leanPath: project, scratchRoot: directory, toolchain, signal: t.signal },
    'exactClaim',
    drafted.output.relativePath,
    undefined,
    async (read, display) => {
      const saved = await read('legacy');
      await assert.rejects(read('qualified'), /representation exceeds its size limit/);
      assert.equal(await display(), saved.frozen.elaboratedType);
      return saved;
    }
  );
  const { frozen } = legacy;
  const checkpoint =
    canonicalTransportJson({
      projectDirectory,
      frozen,
      statement: {
        declaration: frozen.declaration,
        relativePath: frozen.relativePath,
        elaboratedType: frozen.elaboratedType,
        typeSha256: frozen.typeSha256,
        source: {
          id: (await f.saved('scope.json')).draft.id,
          sha256: verificationSha256(legacy.source),
          byteLength: legacy.source.byteLength,
        },
        origin: { kind: 'written' },
      },
      statementExecution: drafted.receipt,
      estimate: { ...estimate.receipt, output: estimate.output },
      capMicrousd: (await f.saved('consent.json')).capMicrousd,
      toolchain: toolchain.evidence,
      sources: verificationInventory(await captureVerificationSources(project)),
    }) + '\n';
  await fs.writeFile(path.join(directory, 'statement.json'), checkpoint, { mode: 0o600 });
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_estimate', 'verify_statement']);
  assert.equal(await fs.readFile(path.join(directory, 'statement.json'), 'utf8'), checkpoint);
  await assert.rejects(f.saved('statement-qualified.json'), { code: 'ENOENT' });
  // This representation lacks the table the translator needs. The saved statement stays byte-exact.
  assert.equal(await fs.readFile(path.join(directory, 'statement.lean'), 'utf8'), f.state.draftedSource);
  assert.match(f.state.selected.verified?.[0]?.cause ?? '', /blind translator/);
  await assert.rejects(f.saved('review.json'), { code: 'ENOENT' });
  await assert.rejects(f.saved('approval.json'), { code: 'ENOENT' });
  // As a new draft the same statement elaborates but has no admissible table. It is not a failed draft.
  const fresh = await legacyFixture(t, { toolchain });
  await seedWorkspace(fresh.resultsPath);
  fresh.state.draftedSource = f.state.draftedSource;
  assert.equal(await fresh.run('CH-40', true), EXIT.setup, fresh.shown.join('\n'));
  assert.match(fresh.shown.join('\n'), /cannot be presented for approval\. .* representation exceeds its size limit/);
  for (const name of ['closed.json', 'delivery.json', 'statement.json'])
    await assert.rejects(fresh.saved(name), { code: 'ENOENT' });
  assert.equal((await fresh.saved('cap-pause.json')).status, 'incomplete');
});

test('a temporary Lean unavailability keeps the draft resumable from fresh staging', {
  skip: !toolchainRoot,
  timeout: 120000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const runtime = { ...toolchain };
  const f = await fixture(t, { toolchain: runtime });
  f.state.draftedSource = 'import Mathlib.Data.Nat.Basic\ntheorem exactClaim (n : Nat) : n = n := by sorry\n';
  runtime.bin = path.join(f.root, 'unavailable-lean', 'bin');
  const lean = path.join(f.resultsPath, 'lean');
  await fs.mkdir(lean);
  await fs.writeFile(path.join(lean, 'Previous.lean'), 'module\npublic theorem previous : True := trivial\n');
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.match(f.shown.join('\n'), /Lean statement build unavailable/);
  await assert.rejects(f.saved('closed.json'), { code: 'ENOENT' });
  await fs.unlink(path.join(lean, 'Previous.lean'));
  runtime.bin = toolchain.bin;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.equal(f.startBodies.length, 1);
  assert.equal(
    (await f.saved('approval.json')).statement.source.sha256,
    verificationSha256(proofMainSource(f.state.draftedSource))
  );
  assert.deepEqual(
    (await f.saved('approval.json')).sources.map((entry: { relativePath: string }) => entry.relativePath),
    ['Main.lean']
  );
});

test('CH-186214: a publication interrupted before the checkpoint keeps the published statement bytes', {
  skip: !toolchainRoot,
  timeout: 180_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const submitted = 'import Mathlib.Data.Nat.Basic\ntheorem exactClaim (n : Nat) : n = n := by sorry\n';
  for (const kept of [submitted, proofMainSource(submitted), 'different']) {
    const runtime = { ...toolchain };
    const f = await fixture(t, { toolchain: runtime });
    f.state.draftedSource = submitted;
    f.options.onFrozenStatement = () => {};
    runtime.bin = path.join(f.root, 'unavailable-lean', 'bin');
    assert.equal(await f.run('CH-40', true), EXIT.setup);
    const file = path.join(f.state.lastDirectory, 'statement.lean');
    await fs.writeFile(file, kept, { flag: 'wx', mode: 0o600 });
    runtime.bin = toolchain.bin;
    if (kept === 'different') {
      assert.equal(await f.run('CH-40', true), EXIT.setup);
      assert.match(f.shown.join('\n'), /retained Lean statement differs/);
      await assert.rejects(f.saved('statement.json'), { code: 'ENOENT' });
    } else {
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      const saved = await f.saved('statement.json');
      assert.equal(saved.statement.source.sha256, verificationSha256(kept));
      assert.equal(
        saved.draftPreparation?.submittedSourceSha256,
        kept === submitted ? undefined : verificationSha256(submitted)
      );
    }
    assert.equal(await fs.readFile(file, 'utf8'), kept);
    assert.deepEqual(f.phases(), ['verify_statement']);
  }
});

test('a server lane outside the configured providers fails before any estimate', async (t) => {
  const f = await fixture(t);
  f.state.lanes = lanesFor('anthropic', false) as VerificationLanes;
  await assert.rejects(f.run('CH-40', true), { code: 'INVALID_RESPONSE' });
  assert.equal(f.requests.length, 0);
});

test('retained rejected evidence round-trips its raw bytes', async (t) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-rejected-lean-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from([0xff, 0xc0, 0x61]);
  const sha256 = verificationSha256(bytes);
  const executionId = fixtureId(17);
  await retainVerificationRound(directory, executionId, sha256, {
    status: 'failed',
    cause: 'Lean source syntax could not be safely audited.',
    checker: {
      build: null,
      kernelReplay: null,
      warnings: null,
      sourceAudit: 'forbidden',
      nonvacuity: 'unestablished',
      mainTypeSha256: null,
      declarations: [],
      unproven: ['main'],
      usesNativeDecide: false,
      nativeDecideAxioms: [],
    },
    toolchain: {
      lean: 'v4.35.0',
      mathlib: verificationMathlibPin.revision,
      manifestSha256: sha256,
      toolchainSha256: sha256,
    },
    files: [{ relativePath: 'Main.lean', bytes, sha256 }],
  });
  assert.deepEqual((await readVerificationRound(directory, executionId, sha256))?.files[0]?.bytes, bytes);
});

test('archiving a successful proof retry also retains the prior disk stop', async (t) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'ch-lean-disk-retry-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const projectSha256 = 'a'.repeat(64);
  const executionId = fixtureId(18);
  const cause = 'The verification volume ran below 4 GiB free.';
  const checker = {
    build: null,
    kernelReplay: null,
    warnings: null,
    sourceAudit: 'clean' as const,
    nonvacuity: 'unestablished' as const,
    mainTypeSha256: null,
    declarations: [],
    unproven: [],
    usesNativeDecide: false,
    nativeDecideAxioms: [],
  };
  const toolchain = {
    lean: 'v4.35.0',
    mathlib: verificationMathlibPin.revision,
    manifestSha256: projectSha256,
    toolchainSha256: projectSha256,
  };
  const paused = await nextCheckerDiagnostics(directory);
  await retainVerificationRound(paused, executionId, projectSha256, {
    status: 'incomplete',
    cause,
    toolchain,
    files: [],
    retryable: true,
    checker: {
      ...checker,
      build: {
        args: ['lake', 'build'],
        stdout: '',
        stderr: '',
        exitCode: null,
        outcome: 'unavailable',
        outputLimited: false,
        diskLimit: 'free_space',
      },
    },
  });
  assert.equal(
    (await readVerificationRound(paused, executionId, projectSha256))?.checker.build?.diskLimit,
    'free_space'
  );
  const archive = new Map();
  await archiveVerificationProof(
    directory,
    directory,
    { executionId, route: verifyExecutionRoute(lanesFor('openai', false).proof), spendMicrousd: 1 },
    projectSha256,
    [],
    { status: 'passed', cause: null, toolchain, checker, files: [] },
    archive
  );
  const phase = archive.get('evidence/phase-' + executionId + '.json');
  assert.ok(phase);
  const archived = JSON.parse(await fs.readFile(path.join(directory, 'artifact-' + phase.sha256), 'utf8'));
  assert.deepEqual(archived.checked.priorCheckerAttempts, [{ cause, status: 'incomplete' }]);
  assert.equal(archived.checked.status, 'passed');
});

test('matched Sol and Opus statement and proof adapters replay the same small proof at the same cap', {
  skip: !toolchainRoot,
  timeout: (process.platform === 'darwin' ? 12 : 6) * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the pinned local installation.'),
  });
  assert.ok(toolchain);
  const submitted =
    'import Mathlib.Data.Nat.Basic\ntheorem exactClaim (n : Nat) : n = n ∧ "/api" = "/api" := by sorry\n';
  const draft = proofMainSource(submitted);
  const proof = draft.replace('by sorry', '⟨rfl, rfl⟩');
  const restatement =
    'module\nimport Main\ntheorem restatement (n : Nat) : n = n ∧ "/api" = "/api" := exactClaim n\ntheorem nonvacuity : ∃ _n : Nat, True := ⟨0, trivial⟩\n';
  const types: string[] = [];
  for (const provider of ['openai', 'anthropic'] as const) {
    const model = provider === 'openai' ? 'gpt-6.1-sol' : 'claude-opus-5-5';
    const f = await fixture(t, { toolchain, formalizer: provider });
    const lanes = structuredClone(f.state.lanes);
    for (const phase of ['estimate', 'statement', 'proof'] as const) {
      lanes[phase].profile.model.modelId = model;
      lanes[phase].profile.model.effort = phase === 'estimate' ? 'low' : 'high';
    }
    lanes.review.profile.model.modelId = provider === 'openai' ? 'claude-mythos-5-2' : 'gpt-6-astra';
    for (const phase of ['statement', 'review', 'proof'] as const)
      lanes[phase].profile.model.capabilities = ['isolated_context', 'structured_output', 'files'];
    f.state.lanes = verificationLanesSchema.parse(lanes);
    const native = await nativeBinaries(path.dirname(f.root));
    const writes = [
      { write: 'Main.lean', writeText: proof },
      { write: 'Verification.lean', writeText: restatement },
    ];
    const output = {
      kind: 'formalize',
      summary: 'Replay the supplied small proof.',
      files: writes.map((file) => file.write),
    };
    const executionWrites = [...writes, { write: 'scratch-1.lean', writeText: '-- unrelated draft\n' }];
    await native.setScenario({
      launchRoles: {
        verify_statement: {
          checkStatementBeforeSubmit: true,
          ...publicationPhase('small-statement', {
            kind: 'verify_statement',
            declaration: 'exactClaim',
            relativePath: 'Main.lean',
            // CH-186214: one submits the legacy header, the other the prepared form. Both prove the same bytes.
            source: provider === 'openai' ? submitted : draft,
          }),
        },
        // VF (go-v2.43): the review also judges the type against the catalog problem; an approval is then
        // back-translated blind and judged.
        verify_review: publicationPhase('small-review', {
          ...outputFixtures().verify_review,
          note: 'The statement represents reflexivity for every natural number.',
        }),
        verify_backtranslate: publicationPhase('small-backtranslate', outputFixtures().verify_backtranslate),
        verify_backjudge: publicationPhase('small-backjudge', outputFixtures().verify_backjudge),
        formalize: {
          ...publicationPhase('small-proof', output),
          execCommands: executionWrites,
          bashCommands: executionWrites,
        },
      },
    });
    delete f.options.onStatementCheckpoint;
    f.options.executor = (_task, root, verificationSources, verificationToolchain) =>
      new SubscriptionExecutor({
        ...native,
        root,
        ...(verificationSources ? { verificationSources } : {}),
        ...(verificationToolchain ? { verificationToolchain } : {}),
      });
    const started = performance.now();
    assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
    const approval = verificationApproval.parse(await f.saved('approval.json'));
    assert.equal(approval.capMicrousd, 50_000_000);
    assert.equal(approval.statement.source.sha256, verificationSha256(draft));
    assert.equal(
      approval.draftPreparation?.submittedSourceSha256,
      verificationSha256(provider === 'openai' ? submitted : draft)
    );
    assert.equal((await f.saved('module-statement.json')).outcome, 'equal');
    assert.equal(approval.statementExecution?.route.modelId, model);
    assert.equal(approval.statementExecution?.route.effort, 'high');
    assert.equal(approval.review.route.modelId, lanes.review.profile.model.modelId);
    assert.notEqual(approval.review.route.provider, provider);
    const checked = f.state.selected.verified?.at(-1);
    assert.ok(checked);
    assert.equal(checked.status, 'passed', checked.cause ?? '');
    assert.equal(checked.proofExecutions.length, 1);
    assert.equal(checked.formalizer!.modelId, model);
    assert.equal(checked.formalizer!.effort, 'high');
    assert.equal(checked.checker?.mainTypeSha256, approval.frozen.typeSha256);
    assert.equal(checked.checker?.kernelReplay?.exitCode, 0);
    const checkedDirectory = path.join(f.resultsPath, 'lean', 'evidence', checked.id);
    const receiptFile = await fs.readFile(path.join(checkedDirectory, 'TOOLCHAIN.json'));
    const receipt = JSON.parse(receiptFile.toString('utf8'));
    assert.equal(receipt.lean.platform, process.platform);
    assert.equal(receipt.lean.arch, process.arch);
    assert.equal(receipt.lean.asset.sha256, toolchain.pin?.asset.sha256);
    assert.equal(checked.toolchain?.toolchainSha256, verificationSha256(receiptFile));
    const kernelLog = await fs.readFile(path.join(checkedDirectory, 'evidence', 'kernel-check.log'), 'utf8');
    assert.match(kernelLog, /"exportSha256":"[0-9a-f]{64}"/);
    const buildLog = await fs.readFile(path.join(checkedDirectory, 'evidence', 'build.log'), 'utf8');
    const auditText = buildLog.split('\nDeclaration types and transitive axioms:\n')[1]!;
    const audit = JSON.parse(auditText.split('\nstdout:\n')[1]!.split('\nstderr:\n')[0]!);
    const main = audit.declarations.find(({ role }: { role: string }) => role === 'main');
    assert.equal(main.elaboratedType, approval.frozen.elaboratedType);
    assert.match(main.elaboratedType, /"\/api"/);

    const checkedProof = await fs.readFile(path.join(checkedDirectory, 'Main.lean'));
    assert.equal(verificationSha256(checkedProof), verificationSha256(proof));
    const receipts = [checked.statementExecution, checked.review, ...checked.proofExecutions];
    assert.ok(receipts.every((receipt) => receipt?.spendMicrousd != null && receipt.spendMicrousd > 0));
    assert.ok(checked.spendMicrousd !== null && checked.spendMicrousd <= approval.capMicrousd);
    types.push(approval.frozen.typeSha256);
    t.diagnostic(
      JSON.stringify({
        model,
        effort: 'high',
        reviewer: approval.review.route.modelId,
        capMicrousd: approval.capMicrousd,
        proofSha256: verificationSha256(proof),
        localReplayMs: Math.round(performance.now() - started),
        suppliedProofs: 1,
        repairRounds: checked.proofExecutions.length - 1,
        fixtureMeterMicrousd: checked.spendMicrousd,
        liveModelSpendMicrousd: null,
      })
    );
  }
  assert.equal(types[0], types[1]);
});

test('verify V1/V3: a forbidden mechanism is refused at submit and at the final check; the next round repairs it and keeps an instance', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const installation = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(installation);
  const f = await fixture(t, { toolchain: installation });
  f.state.draftedSource = 'module\npublic theorem exactClaim : True := by sorry\n';
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const approval = verificationApproval.parse(await f.saved('approval.json'));
  const directory = f.state.lastDirectory;
  const native = await nativeBinaries(directory);
  const valid = 'module\nimport Main\ntheorem restatement : True := exactClaim\n';
  const writes = (source: string) => [
    { write: 'Main.lean', writeText: f.state.draftedSource.replace('sorry', 'trivial') },
    { write: 'Verification.lean', writeText: source },
  ];
  const output = { kind: 'formalize', summary: 'Proof fixture.', files: ['Main.lean', 'Verification.lean'] };
  await native.setScenario({
    launchRoles: {
      formalize: {
        mode: 'no_retrieval',
        toolCalls: 0,
        research: output,
        submissions: [output],
        execCommands: writes(valid + 'set_option maxHeartbeats 400000\n'),
        cases: [
          {
            includes: 'Verification.lean:4: Forbidden Lean source mechanism: set_option',
            // Verify V3: the repaired proof keeps a top-level instance, which the audit accepts in a proof.
            scenario: { execCommands: writes(valid + 'private instance : Inhabited Nat := ⟨0⟩\n') },
          },
        ],
        postSubmitRawResponses: [
          {
            id: 'proof',
            usage: {
              inputTokens: 10,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 10,
              reasoningOutputTokens: 0,
            },
          },
        ],
      },
    },
  });
  const lane = f.lanes.proof;
  lane.profile.model.capabilities = ['isolated_context', 'structured_output', 'files'];
  const result = await runVerificationProof(approval, {
    ui: f.options.ui,
    resumed: true,
    signal: t.signal,
    yes: true,
    context: f.context,
    contextRef: approval.statement.source,
    checkId: fixtureId(9),
    directory,
    leanPath: path.join(f.resultsPath, 'lean'),
    startedAt: fixtureTime,
    lane,
    installation,
    informalProof: [],
    executor: (_task, root, verificationSources) =>
      new SubscriptionExecutor({
        ...native,
        root,
        verificationToolchain: installation,
        ...(verificationSources && { verificationSources }),
      }),
  });
  assert.ok('pending' in result, JSON.stringify(result));
  assert.equal(result.pending.status, 'passed', result.pending.cause ?? '');
  assert.equal(result.pending.proofExecutions.length, 2);
  const first = await f.saved('proof-1/checked.json'),
    second = await f.saved('proof-2/proof-dispatch.json');
  assert.equal(first.checker.sourceAudit, 'forbidden');
  assert.match(first.cause, /Verification\.lean:4: Forbidden Lean source mechanism: set_option\. Remove the reserved/);
  assert.match(second.request.user, /Verification\.lean:4: Forbidden Lean source mechanism: set_option/);
  // Verify V1: the round's own submit was refused at the same audit while the model could still repair it; the
  // final answer it gave anyway reached the checker, which refused it in the same words.
  const firstExecution = (await f.saved('proof-1/proof-dispatch.json')).request.executionId;
  const log = await fs.readFile(
    path.join(directory, 'proof-1', 'executions', firstExecution, submissionLogFile),
    'utf8'
  );
  assert.deepEqual(
    log
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).issues),
    [[{ path: 'files', rule: 'verify_source_audit' }]]
  );
  assert.equal(result.pending.checker?.sourceAudit, 'clean');
  assert.match(second.request.system, /including as local names.*constant/);
  assert.match((await f.saved('statement-dispatch.json')).request.system, /including as local names.*constant/);
});

test('resume rechecks the paid round and a new round repairs the Mathlib header warning', {
  skip: !toolchainRoot,
  timeout: 5 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  f.state.draftedSource = 'module\npublic theorem exactClaim : True := by sorry\n';
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const approval = verificationApproval.parse(await f.saved('approval.json'));
  const directory = f.state.lastDirectory;
  const local = await fs.mkdtemp(path.join(directory, 'scratch-test-'));
  await seedVerificationScratch(local, toolchain);
  const localSource = 'import Mathlib.Data.Nat.Basic\nexample : True := by trivial\n';
  const compile = () =>
    spawnSync('/bin/sh', ['check-lean.sh', 'Header.lean'], {
      cwd: local,
      env: { ...process.env, LEAN_PATH: '/an-unrelated-shell-snapshot' },
      encoding: 'utf8',
      timeout: 30000,
    });
  await fs.writeFile(path.join(local, 'Header.lean'), localSource);
  const rejected = compile();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /add module before the imports/);
  await fs.writeFile(path.join(local, 'Header.lean'), 'module\n' + localSource);
  assert.match(await fs.readFile(path.join(local, 'check-lean.sh'), 'utf8'), /bin\/lean"? --threads=2 --run/);
  const compiled = compile();
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.ok((await fs.stat(path.join(local, 'Header.olean'))).size > 0);
  // The pinned compiler exits zero for this deprecated import even with warningAsError.
  await fs.writeFile(path.join(local, 'Header.lean'), 'module\nimport Mathlib.Data.Sigma.Lex\n');
  const deprecated = compile();
  assert.equal(deprecated.status, 1);
  const warningMessage = JSON.parse(deprecated.stderr.trim());
  assert.match(warningMessage.data, /deprecated/);
  assert.equal(warningMessage.fileName, 'Header.lean');
  assert.deepEqual(warningMessage.pos, { line: 2, column: 0 });
  assert.equal(warningMessage.severity, 'warning');
  for (const suffix of ['.olean', '.olean.private', '.olean.server', '.ir', '.ir.sig'])
    await assert.rejects(fs.stat(path.join(local, 'Header' + suffix)), { code: 'ENOENT' });
  await fs.writeFile(path.join(local, 'Header.lean'), 'module\nimport (\n');
  const badImport = compile();
  assert.equal(badImport.status, 1);
  const malformed = badImport.stderr
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((item) => item.severity === 'error');
  assert.equal(malformed.fileName, 'Header.lean');
  assert.equal(malformed.pos.line, 2);
  const native = await nativeBinaries(directory);
  const restatement = 'module\nimport Main\n\ntheorem restatement : True := exactClaim\n';
  const output = { kind: 'formalize', summary: 'Synthetic proof.', files: ['Main.lean', 'Verification.lean'] };
  const writes = (verification: string) => [
    { write: 'Main.lean', writeText: f.state.draftedSource.replace('sorry', 'trivial') },
    { write: 'Verification.lean', writeText: verification },
  ];
  const scenario = {
    launchRoles: {
      formalize: {
        mode: 'no_retrieval',
        toolCalls: 0,
        research: output,
        submissions: [output],
        execCommands: writes(restatement.replace('module', 'import Mathlib.Data.Nat.Basic')),
        cases: [{ includes: 'consider adding', scenario: { execCommands: writes(restatement) } }],
        postSubmitRawResponses: [
          {
            id: 'proof',
            usage: {
              inputTokens: 10,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 10,
              reasoningOutputTokens: 0,
            },
          },
        ],
      },
    },
  };
  await native.setScenario(scenario);
  const claude = engineProfile(lanesFor('anthropic', false).proof.profile);
  const claudeProbe = await fs.mkdtemp(path.join(directory, 'claude-preflight-'));
  await prepareClaude(
    native.binaries.claude,
    claudeProbe,
    native.env,
    t.signal,
    claude.model,
    claude,
    undefined,
    toolchain
  );
  const lane = f.lanes.proof;
  lane.profile.model.capabilities = ['isolated_context', 'structured_output', 'files'];
  const runProof = (
    installation: VerificationToolchain,
    providerTools = installation,
    interruptAfterPrepare = false
  ) => {
    const stop = new AbortController();
    return runVerificationProof(approval, {
      ui: f.options.ui,
      resumed: true,
      executor: (_task, root, verificationSources) => {
        const executor = new SubscriptionExecutor({
          ...native,
          root,
          verificationToolchain: providerTools,
          ...(verificationSources ? { verificationSources } : {}),
        });
        if (interruptAfterPrepare) {
          const prepare = executor.prepareLaunch.bind(executor);
          executor.prepareLaunch = async (request, signal) => {
            const saved = await prepare(request, signal);
            stop.abort();
            return saved;
          };
        }
        return executor;
      },
      signal: AbortSignal.any([t.signal, stop.signal]),
      yes: true,
      context: f.context,
      contextRef: approval.statement.source,
      checkId: fixtureId(9),
      directory,
      leanPath: path.join(f.resultsPath, 'lean'),
      startedAt: fixtureTime,
      lane,
      installation,
      informalProof: [],
    });
  };
  const unavailableTools = { ...toolchain, bin: path.join(directory, 'unavailable-lean', 'bin') };
  // The prepared statement must now pass its recheck before even preparing the first proof request.
  // A temporarily unavailable compiler leaves that check retryable and no dispatch to reconcile.
  assert.deepEqual(await runProof(unavailableTools), { code: EXIT.setup });
  assert.match(f.shown.join('\n'), /could not be checked in the module form.*No further proof round was sent.*retry/);
  assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 0);
  for (const name of ['module-statement.json', 'proof-1/proof-dispatch.json', 'proof-1/proof-provider-start.json'])
    await assert.rejects(fs.stat(path.join(directory, name)), { code: 'ENOENT' });
  // Recover that check, then separately exercise the original unavailable proof-preparation path.
  assert.equal(await deriveModuleStatement(directory, approval, toolchain, t.signal), null);
  assert.equal((await f.saved('module-statement.json')).outcome, 'equal');
  assert.deepEqual(await runProof(unavailableTools), { code: EXIT.setup });
  assert.match(f.shown.join('\n'), /paused before provider dispatch/);
  assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 0);
  for (const name of ['delivery.json', 'proof-1/proof-receipt.json', 'proof-1/proof-provider-start.json'])
    await assert.rejects(fs.stat(path.join(directory, name)), { code: 'ENOENT' });
  const executionRoot = path.join(directory, 'proof-1', 'executions');
  await fs.mkdir(executionRoot, { recursive: true, mode: 0o700 });
  const originalMkdtemp = filesystem.mkdtemp;
  filesystem.mkdtemp = (async (...args: Parameters<typeof filesystem.mkdtemp>) => {
    const prefix = String(args[0]);
    if (prefix.startsWith(path.join(executionRoot, '.proof-preflight-')) && path.basename(prefix) === '.sandbox-check-')
      throw Object.assign(new Error('Synthetic storage exhaustion'), { code: 'ENOSPC' });
    return originalMkdtemp(...args);
  }) as typeof filesystem.mkdtemp;
  syncBuiltinESMExports();
  try {
    const before = f.shown.length;
    assert.deepEqual(await runProof(toolchain), { code: EXIT.setup });
    assert.match(f.shown.slice(before).join('\n'), /native proof check could not use local storage/);
    await assert.rejects(fs.stat(path.join(directory, 'proof-1/proof-receipt.json')), { code: 'ENOENT' });
  } finally {
    filesystem.mkdtemp = originalMkdtemp;
    syncBuiltinESMExports();
  }
  const retainedDispatch = await f.saved('proof-1/proof-dispatch.json');
  const claimPath = path.join(executionRoot, retainedDispatch.executionId);
  const originalMkdir = filesystem.mkdir;
  filesystem.mkdir = (async (...args: Parameters<typeof filesystem.mkdir>) => {
    if (String(args[0]) === claimPath) throw Object.assign(new Error('Synthetic full disk'), { code: 'ENOSPC' });
    return originalMkdir(...args);
  }) as typeof filesystem.mkdir;
  syncBuiltinESMExports();
  try {
    const before = f.shown.length;
    assert.deepEqual(await runProof(toolchain), { code: EXIT.setup });
    assert.match(f.shown.slice(before).join('\n'), /proof preparation could not be saved/);
    await assert.rejects(f.saved('proof-1/proof-receipt.json'), { code: 'ENOENT' });
    await assert.rejects(f.saved('proof-1/proof-provider-start.json'), { code: 'ENOENT' });
  } finally {
    filesystem.mkdir = originalMkdir;
    syncBuiltinESMExports();
  }
  const originalOpen = filesystem.open;
  for (const artifact of ['runtime-capabilities.json', 'prepared.json']) {
    filesystem.open = async (...args) => {
      const handle = await originalOpen(...args);
      const name = String(args[0]);
      if (path.dirname(name) === claimPath && path.basename(name).startsWith(stagingPrefix(artifact))) {
        handle.writeFile = async () => {
          await handle.write('{"reque');
          throw Object.assign(new Error('Synthetic torn write'), { code: 'ENOSPC' });
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await runProof(toolchain), { code: EXIT.setup });
      await assert.rejects(fs.stat(path.join(claimPath, artifact)), { code: 'ENOENT' });
      const partial = (await fs.readdir(claimPath)).find((name) => name.startsWith(stagingPrefix(artifact)));
      assert.ok(partial);
      assert.equal(await fs.readFile(path.join(claimPath, partial), 'utf8'), '{"reque');
      await assert.rejects(f.saved('proof-1/proof-receipt.json'), { code: 'ENOENT' });
    } finally {
      filesystem.open = originalOpen;
      syncBuiltinESMExports();
    }
  }
  const temporarilyUnwritable = async (round: string) => {
    // Root ignores Unix write bits. Its fixture exercises the same private-directory setup refusal.
    const executions = path.join(directory, round, 'executions');
    await fs.chmod(executions, process.getuid?.() === 0 ? 0o750 : 0o500);
    try {
      assert.deepEqual(await runProof(toolchain), { code: EXIT.setup });
      assert.match(f.shown.join('\n'), /private proof check directory is unavailable/);
      await assert.rejects(fs.stat(path.join(directory, round, 'proof-receipt.json')), { code: 'ENOENT' });
    } finally {
      await fs.chmod(executions, 0o700);
    }
  };
  await temporarilyUnwritable('proof-1');
  // A stopped verify left its claim on round 1 without a saved preparation. That execution is never
  // sent: the round closes at zero spend with the claim in place, and round 2 uses a fresh execution.
  // Interrupt round 2 after native preparation, before either start marker. Recheck on the saved preparation.
  await fs.writeFile(path.join(claimPath, 'preparation.lock'), '{"owner":"stopped"}', { mode: 0o600 });
  assert.deepEqual(await runProof(toolchain, toolchain, true), { code: EXIT.interrupted });
  const abandoned = await readVerificationPhaseReceipt(path.join(directory, 'proof-1'), 'proof');
  assert.equal(abandoned?.receipt.executionId, retainedDispatch.executionId);
  assert.equal(abandoned?.receipt.spendMicrousd, 0);
  assert.equal(abandoned?.receipt.elapsedMs, 0);
  assert.equal(abandoned?.interrupted, true);
  assert.equal(await readVerificationPhaseResearch(directory, abandoned!.receipt), null);
  assert.equal(await fs.readFile(path.join(claimPath, 'preparation.lock'), 'utf8'), '{"owner":"stopped"}');
  await assert.rejects(fs.stat(path.join(claimPath, 'prepared.json')), { code: 'ENOENT' });
  await assert.rejects(f.saved('proof-1/proof-provider-start.json'), { code: 'ENOENT' });
  assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 0);
  const preflightRound = path.join(directory, 'proof-2');
  const frozenRequest = JSON.parse(await fs.readFile(path.join(preflightRound, 'proof-dispatch.json'), 'utf8'));
  assert.ok(await fs.stat(path.join(preflightRound, 'executions', frozenRequest.executionId, 'prepared.json')));
  // Under other native settings the adapter asks for the saved preparation to be replaced.
  await native.setScenario({ ...scenario, mode: 'unordered_controls' });
  const executions = path.join(preflightRound, 'executions');
  const savedPreparation = JSON.parse(
    await fs.readFile(path.join(executions, frozenRequest.executionId, 'prepared.json'), 'utf8')
  );
  const adapter = new SubscriptionExecutor({ ...native, root: executions, verificationToolchain: toolchain });
  assert.equal(await adapter.recheckPreparedProof(savedPreparation, t.signal), 'replace');
  await native.setScenario(scenario);
  await temporarilyUnwritable('proof-2');
  assert.deepEqual(await runProof(unavailableTools), { code: EXIT.setup });
  await assert.rejects(fs.stat(path.join(preflightRound, 'proof-provider-start.json')), { code: 'ENOENT' });
  assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 0);
  const writeLine = f.options.ui.line;
  f.options.ui.line = async (text) => {
    if (text.startsWith('Resuming verification')) throw new Error('Synthetic terminal write failure');
    await writeLine(text);
  };
  try {
    await assert.rejects(runProof(toolchain), /Synthetic terminal write failure/);
    for (const name of ['proof-provider-start.json', 'proof-receipt.json'])
      await assert.rejects(fs.stat(path.join(preflightRound, name)), { code: 'ENOENT' });
    assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 0);
  } finally {
    f.options.ui.line = writeLine;
  }
  // The start marker cannot be saved. Nothing was sent, so the round stays unsent with no receipt.
  filesystem.open = async (...args) => {
    const name = String(args[0]);
    if (
      path.dirname(name) === preflightRound &&
      path.basename(name).startsWith(stagingPrefix('proof-provider-start.json'))
    )
      throw Object.assign(new Error('Synthetic full disk'), { code: 'ENOSPC' });
    return originalOpen(...args);
  };
  syncBuiltinESMExports();
  try {
    const before = f.shown.length;
    assert.deepEqual(await runProof(toolchain), { code: EXIT.setup });
    assert.match(f.shown.slice(before).join('\n'), /proof start marker could not be saved/);
    for (const name of ['proof-receipt.json', 'proof-provider-start.json'])
      await assert.rejects(fs.stat(path.join(preflightRound, name)), { code: 'ENOENT' });
    const envelope = 'phase-' + frozenRequest.executionId + '-';
    assert.ok(!(await fs.readdir(directory)).some((name) => name.startsWith(envelope)));
    assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 0);
  } finally {
    filesystem.open = originalOpen;
    syncBuiltinESMExports();
  }
  const originalCopy = filesystem.copyFile;
  const driver = path.join(preflightRound, 'scratch', frozenRequest.executionId, '.ch-lean-check');
  filesystem.copyFile = async (...args) => {
    if (String(args[1]) === driver) throw Object.assign(new Error('Synthetic storage exhaustion'), { code: 'ENOSPC' });
    return originalCopy(...args);
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await runProof(toolchain), { code: EXIT.setup });
    assert.match(f.shown.join('\n'), /Proof scratch setup failed before submission/);
    const unstarted = await readVerificationPhaseReceipt(preflightRound, 'proof');
    assert.equal(unstarted?.receipt.spendMicrousd, 0);
    assert.equal(unstarted?.receipt.elapsedMs, 0);
    assert.equal(unstarted?.interrupted, true);
    assert.equal(await readVerificationPhaseResearch(directory, unstarted!.receipt), null);
    assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 0);
    await assert.rejects(fs.stat(path.join(directory, 'proof-3')), { code: 'ENOENT' });
  } finally {
    filesystem.copyFile = originalCopy;
    syncBuiltinESMExports();
  }
  // The next run can dispatch. Separately exercise the checker becoming unavailable after that paid turn.
  assert.deepEqual(await runProof(unavailableTools, toolchain), { code: EXIT.setup });
  assert.match(f.shown.join('\n'), /Lean build unavailable.*Run verify again to check the saved proof/);
  const round = path.join(directory, 'proof-3');
  const diagnostics = (await fs.readdir(round)).find((entry) => entry.startsWith('checker-diagnostics-'));
  assert.ok(diagnostics);
  const unavailable = JSON.parse(await fs.readFile(path.join(round, diagnostics, 'checked.json'), 'utf8'));
  assert.equal(unavailable.checker.build.outcome, 'unavailable');
  assert.equal(diagnostics, 'checker-diagnostics-attempt-1');
  const beforeLocalRecheck = f.shown.length;
  assert.deepEqual(await runProof(unavailableTools, toolchain), { code: EXIT.setup });
  assert.doesNotMatch(f.shown.slice(beforeLocalRecheck).join('\n'), /Resuming verification/);
  const second = JSON.parse(
    await fs.readFile(path.join(round, 'checker-diagnostics-attempt-2', 'checked.json'), 'utf8')
  );
  await assert.rejects(fs.stat(path.join(round, 'checked.json')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(directory, 'proof-4')), { code: 'ENOENT' });
  const beforePaidRetry = f.shown.length;
  const resumed = await runProof(toolchain);
  // #179 W8l: a subscription's resumed run says so, with no amount.
  assert.equal(f.shown.slice(beforePaidRetry).filter((line) => line === 'Resuming verification.').length, 1);
  assert.ok('pending' in resumed, f.shown.join('\n'));
  assert.equal(resumed.pending.status, 'passed', resumed.pending.cause ?? '');
  assert.equal(resumed.pending.proofExecutions.length, 4);
  const observations = [];
  for (const receipt of resumed.pending.proofExecutions) {
    const file = resumed.pending.files.find(
      (file) => file.relativePath === 'evidence/phase-' + receipt.executionId + '.json'
    );
    if (!file) continue;
    const phase = JSON.parse(await fs.readFile(path.join(directory, 'artifact-' + file.sha256), 'utf8'));
    if (!phase.checked) continue;
    assert.equal(phase.executionId, receipt.executionId);
    assert.ok(Number.isInteger(phase.checked.elapsedMs) && phase.checked.elapsedMs >= 0);
    if (phase.executionId === unavailable.executionId) {
      assert.deepEqual(phase.checked.priorCheckerAttempts, [
        {
          status: unavailable.status,
          cause: unavailable.cause,
          elapsedMs: unavailable.checker.elapsedMs,
        },
        { status: second.status, cause: second.cause, elapsedMs: second.checker.elapsedMs },
      ]);
    }
    observations.push(phase.checked.status);
  }
  assert.ok(observations.includes('failed') && observations.includes('passed'), JSON.stringify(observations));

  assert.equal(resumed.pending.proofExecutions[0]!.executionId, retainedDispatch.executionId);
  assert.equal(resumed.pending.proofExecutions[2]!.executionId, unavailable.executionId);
  assert.notEqual(resumed.pending.proofExecutions[3]!.executionId, unavailable.executionId);
  const dispatches = (await native.audit()).filter(({ kind }) => kind === 'dispatch');
  assert.equal(dispatches.length, 2);
  const first = JSON.parse(await fs.readFile(path.join(round, 'proof-dispatch.json'), 'utf8'));
  const prepared = JSON.parse(
    await fs.readFile(path.join(round, 'executions', first.executionId, 'prepared.json'), 'utf8')
  );
  const bound = JSON.parse(prepared.input);
  assert.deepEqual(bound.sandbox.readOnly, { '<lean-runtime>': 'read', '<lean-packages>': 'read' });
  assert.equal(bound.controls['permissions.coldharvest_solve.filesystem']['<lean-runtime>'], 'read');
  assert.ok(!prepared.input.includes(toolchain.directory));
  assert.match(first.request.system, /final build rejects warnings/);
  assert.match(JSON.stringify(dispatches[1]!.input), /consider adding/);
  assert.match(f.shown.join('\n'), /saved proof receipt and measured usage/);
});

test('formalizer dispatch preserves the seeded project in the native computation capture', async (t) => {
  const f = await fixture(t);
  const temp = await fs.mkdtemp(path.join(tmpdir(), 'ch-native-proof-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const native = await nativeBinaries(temp);
  const value = { kind: 'formalize', summary: 'Synthetic proof.', files: ['Main.lean'] };
  const lane = {
    ...f.lanes.proof,
    profile: {
      ...f.lanes.proof.profile,
      model: {
        ...f.lanes.proof.profile.model,
        capabilities: ['isolated_context', 'structured_output', 'files'] as const,
      },
    },
  };
  await native.setScenario({
    launchRoles: {
      formalize: {
        mode: 'no_retrieval',
        toolCalls: 0,
        research: value,
        submissions: [value],
        execCommands: [{ write: 'Main.lean', writeText: source.replace('sorry', 'rfl') }],
        postSubmitRawResponses: [
          {
            id: 'proof',
            usage: {
              inputTokens: 10,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 10,
              reasoningOutputTokens: 0,
            },
          },
        ],
      },
    },
  });
  const type = '(n : Nat) → n = n';
  const typeSha256 = await verificationTypeDigest(type);
  const base = {
    phase: 'proof' as const,
    context: f.context,
    capMicrousd: 1_000_000,
    approved: {
      statement: {
        declaration: 'exactClaim',
        relativePath: 'Main.lean',
        elaboratedType: type,
        typeSha256,
        source: { id: fixtureId(17), sha256: verificationSha256(source), byteLength: Buffer.byteLength(source) },
        origin: { kind: 'written' as const },
      },
      review: {
        executionId: fixtureId(18),
        route: verifyExecutionRoute(f.lanes.review),
        spendMicrousd: 1,
        verdict: 'matches' as const,
        typeSha256,
        note: 'Matches the retained claim.',
        ...storedFidelity(),
      },
    },
  };
  let providerAdmissions = 0;
  const execute = (
    directory = temp,
    proofToolchain?: VerificationToolchain,
    isolated = true,
    replace: boolean | (() => Promise<boolean>) = false
  ) =>
    runVerificationPhase(
      base,
      {
        ...lane,
        profile: {
          ...lane.profile,
          model: {
            ...lane.profile.model,
            capabilities: lane.profile.model.capabilities.filter(
              (capability) => isolated || capability !== 'isolated_context'
            ),
          },
        },
      },
      {},
      {
        confirmProofReplacement: async () => (typeof replace === 'function' ? replace() : replace),
        beforeDispatch: async () => {
          ++providerAdmissions;
        },
        evidenceDirectory: directory,
        checkId: fixtureId(20),
        contextRef: base.approved.statement.source,
        directory,
        remainingMicrousd: 1_000_000,
        signal: t.signal,
        sources: [
          { relativePath: 'Main.lean', module: 'Main', sha256: verificationSha256(source), bytes: Buffer.from(source) },
        ],
        ...(proofToolchain ? { proofToolchain } : {}),
        executor: (_task, root, verificationSources, verificationToolchain) =>
          new SubscriptionExecutor({
            ...native,
            root,
            ...(verificationSources ? { verificationSources } : {}),
            ...(verificationToolchain ? { verificationToolchain } : {}),
          }),
      }
    );
  const result = await execute();
  assert.equal(result.failure, null, JSON.stringify(result));
  assert.deepEqual(result.output, value);
  assert.ok(result.computation);
  assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 1);
  const phaseReceipt = path.join(temp, 'proof-receipt.json');
  const preparation = path.join(temp, 'executions', result.receipt.executionId, 'prepared.json');
  await fs.unlink(phaseReceipt);
  await fs.rename(preparation, preparation + '.saved');
  const outer = path.join(temp, 'proof-provider-start.json');
  const inner = path.join(path.dirname(preparation), 'dispatch.json');
  await fs.rename(outer, outer + '.saved');
  await fs.rename(inner, inner + '.saved');
  await fs.stat(path.join(path.dirname(preparation), 'outcome.json'));
  const uncertain = await execute();
  assert.equal(uncertain.receipt.executionId, result.receipt.executionId);
  assert.equal(uncertain.receipt.spendMicrousd, null);
  assert.equal(uncertain.output, null);
  await fs.rename(outer + '.saved', outer);
  await fs.rename(inner + '.saved', inner);
  await fs.rename(preparation + '.saved', preparation);
  const recovered = await execute();
  assert.deepEqual(recovered.receipt, result.receipt);
  assert.deepEqual(recovered.computation, result.computation);
  assert.deepEqual(recovered.output, value);
  assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 1);
  const invalid = await fs.mkdtemp(path.join(temp, 'missing-toolchain-'));
  const tools = {
    directory: invalid,
    bin: path.join(invalid, 'lean', 'bin'),
    packages: path.join(invalid, 'packages'),
    evidence: { lean: '', mathlib: '', manifestSha256: '', toolchainSha256: '' },
  };
  // A released adapter could save a preparation granting no compiler before either start marker.
  const older = await fs.mkdtemp(path.join(temp, 'old-pending-'));
  await fs.copyFile(path.join(temp, 'proof-dispatch.json'), path.join(older, 'proof-dispatch.json'));
  const pendingRequest = JSON.parse(await fs.readFile(path.join(older, 'proof-dispatch.json'), 'utf8')).request;
  const unsubmitted = await new SubscriptionExecutor({ ...native, root: path.join(older, 'executions') }).prepareLaunch(
    pendingRequest,
    t.signal
  );
  const earlierPreparation = path.join(unsubmitted.directory, 'prepared.json');
  const originalBytes = await fs.readFile(earlierPreparation);
  await assert.rejects(execute(older, tools), /Run verify interactively to replace/);
  await assert.rejects(fs.stat(path.join(older, 'proof-receipt.json')), { code: 'ENOENT' });
  await assert.rejects(
    execute(older, tools, true, async () => {
      throw new PromptCancelled();
    }),
    PromptCancelled
  );
  await assert.rejects(fs.stat(path.join(older, 'proof-receipt.json')), { code: 'ENOENT' });
  assert.ok(!(await fs.readdir(older)).some((name) => name.startsWith('phase-')));
  const replaced = await execute(older, tools, true, true);
  const published = await readVerificationPhaseResearch(older, replaced.receipt);
  assert.equal(published, null);
  assert.equal(replaced.interrupted, true);
  assert.equal(replaced.receipt.spendMicrousd, 0);
  assert.deepEqual(await fs.readFile(earlierPreparation), originalBytes);
  for (const marker of [
    path.join(older, 'proof-provider-start.json'),
    path.join(unsubmitted.directory, 'dispatch.json'),
  ])
    await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  const requestOnly = await fs.mkdtemp(path.join(temp, 'old-request-'));
  const oldDispatch = JSON.parse(await fs.readFile(path.join(older, 'proof-dispatch.json'), 'utf8'));
  oldDispatch.request.system = oldDispatch.request.system
    .replace(
      /Edit and check the supplied Lean files[^\n]+?Return a progress summary and the Lean paths\./u,
      'Edit the supplied Lean files in your working directory. The client runs the pinned build and replay between rounds.'
    )
    // Verify V1's note on the submit audit came with the compiler tool.
    .replace(
      / check-lean\.sh builds a file; it does not run this audit\.[^\n]*?refuses a submission that fails it\./u,
      ''
    );
  assert.ok(!oldDispatch.request.system.includes('check-lean.sh'));
  const requestBytes = Buffer.from(canonicalTransportJson(oldDispatch) + '\n');
  await fs.writeFile(path.join(requestOnly, 'proof-dispatch.json'), requestBytes, { mode: 0o600 });
  await assert.rejects(execute(requestOnly, tools), /Run verify interactively to replace/);
  await assert.rejects(fs.stat(path.join(requestOnly, 'proof-provider-start.json')), { code: 'ENOENT' });
  const stale = await execute(requestOnly, tools, true, true);
  assert.equal(stale.interrupted, true);
  assert.equal(stale.receipt.spendMicrousd, 0);
  assert.deepEqual(await fs.readFile(path.join(requestOnly, 'proof-dispatch.json')), requestBytes);
  assert.equal(await readVerificationPhaseResearch(requestOnly, stale.receipt), null);
  const incompatible = await fs.mkdtemp(path.join(temp, 'invalid-plan-'));
  const refused = await execute(incompatible, tools, false);
  assert.equal(refused.failure, 'unsupported_capability');
  assert.equal(refused.receipt.elapsedMs, 0);
  assert.equal(refused.receipt.spendMicrousd, 0);
  assert.ok(await fs.stat(path.join(incompatible, 'proof-receipt.json')));
  await assert.rejects(execute(invalid, tools), /paused before provider dispatch.*Private diagnostic:/);
  const diagnostics = (await fs.readdir(invalid)).filter((name) => name.startsWith('local-compiler-'));
  assert.equal(diagnostics.length, 1);
  const log = path.join(invalid, diagnostics[0]!);
  assert.equal((await fs.stat(log)).mode & 0o777, 0o600);
  assert.match(await fs.readFile(log, 'utf8'), /ENOENT/);
  await assert.rejects(fs.stat(path.join(invalid, 'proof-provider-start.json')), { code: 'ENOENT' });
  assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 1);
  if (process.platform === 'darwin') {
    const failure = await fs.mkdtemp(path.join(temp, 'compiler-startup-'));
    const bin = path.join(failure, 'runtime', 'bin');
    const packages = path.join(failure, 'packages');
    await fs.mkdir(bin, { recursive: true, mode: 0o700 });
    await fs.mkdir(packages, { mode: 0o700 });
    const message = 'failed to resolve symbolic links when locating application';
    await fs.writeFile(
      path.join(bin, 'lean'),
      "#!/bin/sh\n[ \"$*\" = --version ] || exit 9\nprintf '%s\\n' 'error: " + message + "' >&2\nexit 1\n",
      { mode: 0o700 }
    );
    const admissionsBefore = providerAdmissions;
    await assert.rejects(
      execute(failure, { ...tools, directory: failure, bin, packages }),
      /paused before provider dispatch: pinned Lean could not start under confinement.*Private diagnostic:/
    );
    assert.equal(providerAdmissions, admissionsBefore);
    for (const marker of ['proof-provider-start.json', 'proof-receipt.json'])
      await assert.rejects(fs.stat(path.join(failure, marker)), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(path.join(failure, 'executions')), []);
    const logs = (await fs.readdir(failure)).filter((name) => name.startsWith('local-compiler-'));
    assert.equal(logs.length, 1);
    assert.match(await fs.readFile(path.join(failure, logs[0]!), 'utf8'), new RegExp(message, 'u'));
    assert.equal((await native.audit()).filter(({ kind }) => kind === 'dispatch').length, 1);
  }
});
function verifyExecutionRoute(lane: VerificationLane) {
  const { provider, mode, modelId, effort } = lane.profile.model;
  return { provider, mode, modelId, effort };
}

test('record verification selects only the declared archived witness paths', async (t) => {
  const files = [
    { relativePath: 'proof.md', id: fixtureId(85), source: 'Generic proof from another argument.' },
    { relativePath: 'output/witness.json', id: fixtureId(86), source: '{"value":"12"}' },
  ];
  const entries = files.map(({ relativePath, id, source }) => ({
    relativePath,
    artifact: { id, sha256: verificationSha256(Buffer.from(source)), byteLength: Buffer.byteLength(source) },
  }));
  const reads: string[] = [];
  const service: Pick<LaunchService, 'getContent'> = {
    async getContent({ params: { artifactId }, query }) {
      reads.push(artifactId);
      const source = files.find(({ id }) => id === artifactId)?.source;
      assert.ok(source);
      return Buffer.from(source).subarray(Number(query.offset), Number(query.offset) + Number(query.bytes));
    },
  };
  const archive = await readInformalProofFiles(entries, service, 'synthetic-receipt', t.signal, undefined, [
    'output/witness.json',
    'missing.csv',
  ]);
  assert.deepEqual(reads, [files[1]!.id]);
  assert.deepEqual(archive.files, [{ ...entries[1]!, source: files[1]!.source }]);
  assert.equal(archive.omitted, 1);
  reads.length = 0;
  const conventional = await readInformalProofFiles(entries, service, 'synthetic-receipt', t.signal, undefined, []);
  assert.deepEqual(reads, [files[0]!.id]);
  assert.deepEqual(conventional.files, [{ ...entries[0]!, source: files[0]!.source }]);
  assert.equal(conventional.omitted, 0);
});

test('a missing or oversized declared record witness stops before provider dispatch', async (t) => {
  for (const oversized of [false, true]) {
    await t.test(oversized ? 'oversized file' : 'missing file', async (subtest) => {
      const witnessPath = 'output/witness.json';
      const f = await legacyFixture(subtest, { recordPaths: [witnessPath] });
      if (oversized) {
        const service = f.options.service;
        const call = service.call.bind(service);
        const getContent = service.getContent.bind(service);
        const manifest = Buffer.from(
          JSON.stringify({
            entries: [
              {
                relativePath: witnessPath,
                artifact: { id: fixtureId(85), sha256: 'a'.repeat(64), byteLength: 65537 },
              },
            ],
          })
        );
        const manifestRef = { id: fixtureId(84), sha256: verificationSha256(manifest), byteLength: manifest.length };
        const task = {
          id: fixtureId(81),
          role: 'critique',
          runId: fixtureId(8),
          targetVersionId: f.index.problem.targetVersionId,
        };
        service.call = (async (...args: Parameters<typeof call>) => {
          switch (args[0]) {
            case 'getWorkflow':
              return {
                workflow: {
                  id: f.index.attemptId,
                  runId: task.runId,
                  results: [{ id: f.context.claim.resultRevisionId }],
                  tasks: [task],
                },
              };
            case 'getTask':
              return {
                task: {
                  ...task,
                  workflowId: f.index.attemptId,
                  profile: { role: 'critique' },
                  critiqueTarget: { resultId: f.context.claim.resultRevisionId, snapshotId: fixtureId(82) },
                },
              };
            case 'getSnapshot':
              return { manifest: manifestRef };
            default:
              return call(...args);
          }
        }) as typeof call;
        service.getContent = (query, receipt, signal) => {
          assert.notEqual(query.params.artifactId, fixtureId(85), 'do not download oversized content');
          return query.params.artifactId === manifestRef.id
            ? Promise.resolve(manifest)
            : getContent(query, receipt, signal);
        };
      }
      assert.equal(await f.run('CH-40', true), EXIT.setup);
      assert.match(f.shown.at(-1)!, /The declared record witness could not be loaded completely/);
      assert.deepEqual(f.phases(), []);
      await assert.rejects(f.saved('scope.json'), { code: 'ENOENT' });
    });
  }
});

test('scoped reviews bind the citation source and stop hidden assumptions and circular citations', {
  timeout: 4 * 60_000,
  skip: !toolchainRoot,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const hypothesis = {
    binders: [1],
    paper: 'Synthetic arithmetic',
    theorem: 'Theorem 3.14',
    edition: 'Test edition 1',
    url: 'https://math.example.org/archive/v1',
    statement: 'A natural number exists.',
  };
  await t.test('missing theorem settles the draft without dispatching a review', async (subtest) => {
    const f = await fixture(subtest, {
      toolchain,
      scope: { checked: 'Every natural number equals itself.', omissions: [], hypotheses: [hypothesis] },
    });
    f.options.lookup = async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('Only Theorem 1 appears.'),
    });
    await f.run(f.index.attemptId, true);
    // go-v2.57: the review goes ahead without the unreadable edition, and the statement rests on it, by name.
    assert.deepEqual(f.phases().slice(0, 4), [
      'verify_statement',
      'verify_review',
      'verify_backtranslate',
      'verify_backjudge',
    ]);
    assert.match(f.shown.join('\n'), /did not supply a readable statement .* The review goes ahead without it\./);
    const { fidelity } = await f.saved('approval.json');
    assert.deepEqual(fidelity, {
      label: 'weaker',
      unread: [{ url: hypothesis.url, theorem: hypothesis.theorem }],
      redraft: null,
    });
    assert.equal((await f.saved('cited-sources.json'))[0].source, null);
  });
  await t.test('a refused edition is reviewed without it and labels the statement weaker', async (subtest) => {
    const f = await fixture(subtest, {
      toolchain,
      scope: { checked: 'Every natural number equals itself.', omissions: [], hypotheses: [hypothesis] },
    });
    f.options.lookup = async () => {
      throw new LookupUnavailable('Access was refused (HTTP 403).', 403);
    };
    await f.run(f.index.attemptId, true);
    assert.deepEqual(f.phases().slice(0, 4), [
      'verify_statement',
      'verify_review',
      'verify_backtranslate',
      'verify_backjudge',
    ]);
    assert.ok(
      f.shown.includes(
        'The cited edition was unavailable for independent review. Access was refused (HTTP 403). The review goes ahead without it.'
      ),
      f.shown.join('\n')
    );
    assert.equal((await f.saved('approval.json')).fidelity.label, 'weaker');
  });
  for (const assessment of ['faithful', 'unmatched', 'restates_claim'] as const) {
    await t.test(assessment, async (subtest) => {
      const scope = {
        checked: 'Every natural number equals itself.',
        omissions: [{ kind: 'provability' as const, claim: 'Provability in the named theory.' }],
        hypotheses: [
          assessment === 'restates_claim'
            ? { ...hypothesis, statement: 'Every natural number equals itself.' }
            : hypothesis,
        ],
      };
      const f = await fixture(subtest, {
        toolchain,
        verdict: assessment === 'faithful' ? 'matches_scoped' : 'differs',
        scope,
        scopeReview: {
          scope,
          assessments: [
            { verdict: assessment, reason: 'Independent comparison of the cited text and the frozen binder.' },
          ],
        },
      });
      f.lanes.review.profile.model.capabilities.push('retrieval');
      if (assessment === 'unmatched')
        f.state.draftedSource = source.replace('(n : Nat)', '(n : Nat) (_hidden : False)');
      if (assessment === 'restates_claim')
        f.state.draftedSource = source.replace('(n : Nat)', '(_assumesClaim : ∀ n : Nat, n = n) (n : Nat)');
      if (assessment === 'faithful') {
        f.options.lookup = async () => {
          throw new Error('Synthetic unavailable edition');
        };
        assert.equal(await f.run(f.index.attemptId, true), EXIT.setup);
        assert.deepEqual(f.phases(), ['verify_statement']);
        await assert.rejects(f.saved('cited-sources.json'), { code: 'ENOENT' });
        f.options.lookup = async (url) => ({
          url,
          status: 200,
          headers: { 'content-type': 'application/pdf' },
          body: Buffer.from('%PDF-broken fixture'),
        });
        assert.equal(await f.run(f.index.attemptId, true), EXIT.setup);
        assert.match(f.shown.join('\n'), /local PDF reader/);
        assert.deepEqual(f.phases(), ['verify_statement']);
        await assert.rejects(f.saved('delivery.json'), { code: 'ENOENT' });
      }
      f.options.lookup = async (url) => ({
        url,
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: Buffer.from('Theorem 3.14. A natural number exists. Proof: take zero.'),
      });
      assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
      // VF2: the review is then back-translated blind and judged (go-v2.57: whatever it found).
      assert.equal(f.requests.length, 4, f.shown.join('\n'));
      assert.match(f.requests[0]!.system, /Do not conjoin that corollary/);
      // A direct theorem about other objects is not drafted in the problem's place (Kourovka 16.21, run 77).
      assert.match(f.requests[0]!.system, /state the answer to the problem in its own objects/);
      assert.match(f.requests[0]!.system, /source audit rejects instance declarations/);
      const reviewRequest = f.requests.find(({ task }) => task.launch.outputRole === 'verify_review')!;
      assert.match(reviewRequest.user, /Proof: take zero/);
      assert.match(reviewRequest.system, /definition not retrieved/);
      assert.match(reviewRequest.user, /"definitions":/);
      assert.ok(!reviewRequest.task.model.capabilities.includes('retrieval'));
      assert.ok(!reviewRequest.task.profile!.model.capabilities.includes('retrieval'));
      assert.ok(f.lanes.review.profile.model.capabilities.includes('retrieval'));
      assert.deepEqual((await f.saved('review.json')).review.scopeReview.scope, scope);
      if (assessment === 'faithful') {
        const approval = await f.saved('approval.json');
        const consentFile = path.join(f.state.lastDirectory, 'consent.json');
        const consent = await fs.readFile(consentFile, 'utf8');
        assert.deepEqual(approval.statement.scope, scope);
        delete f.options.onStatementCheckpoint;
        const refusal = new Error('Shared session cannot reserve this proof.');
        const wrongScope = new Error('This proof requires a different cited theorem.');
        f.options.sessionBudget = {
          remainingMicrousd: approval.capMicrousd,
          checkRequest(request) {
            assert.equal(request.task.launch.outputRole, 'formalize');
            throw wrongScope;
          },
          async admit() {
            assert.fail('The refused scope cannot start native work.');
          },
        };
        await assert.rejects(f.run(f.index.attemptId, true), (error) => error === wrongScope);
        await assert.rejects(f.saved('proof-provider-start.json'), { code: 'ENOENT' });
        await assert.rejects(f.saved('proof-receipt.json'), { code: 'ENOENT' });
        let admissions = 0;
        f.options.sessionBudget = {
          remainingMicrousd: 1,
          async admit(reserve) {
            admissions++;
            assert.equal(
              reserve,
              Math.max(500_000, approval.statementExecution.spendMicrousd, approval.review.spendMicrousd)
            );
            throw refusal;
          },
        };
        await assert.rejects(f.run(f.index.attemptId, true), (error) => error === refusal);
        assert.equal(admissions, 1);
        assert.equal(await fs.readFile(consentFile, 'utf8'), consent);
        await assert.rejects(f.saved('proof-provider-start.json'), { code: 'ENOENT' });
      } else {
        // go-v2.57: an unconfirmed citation is no stop. Here the reviewer and judge both found the statement different
        // (a hidden False, or the claim assumed), which the contract's rule names before the unconfirmed citation.
        assert.doesNotMatch(f.shown.join('\n'), /Verification stopped before proof/);
        assert.equal((await f.saved('approval.json')).fidelity.label, 'different');
        assert.match(
          f.shown.join('\n'),
          /Statement fidelity · this proves a different statement from the catalog problem/
        );
      }
    });
  }
});

test('a citation retains whole mathematical characters and a single-number theorem with subparts', async (t) => {
  const citation = {
    binders: [1],
    paper: 'Fixture',
    edition: 'v2',
    theorem: 'Thm. 2(a)',
    url: 'https://arxiv.org/abs/1234.56789v2',
    statement: 'A graph exists.',
  };
  const read = async (url: URL) => {
    assert.equal(url.href, 'https://arxiv.org/pdf/1234.56789v2');
    const html = '<article>' + '𝒜'.repeat(100) + ' Theorem 2. (a) A graph exists. ' + '𝒜'.repeat(900) + '</article>';
    return { url, status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) };
  };
  const { citations, unavailable } = await readCitationSources([citation], t.signal, read);
  assert.equal(unavailable, null);
  assert.match(citations[0]!.source!.excerpts[0]!, /Theorem 2\. \(a\) A graph exists/);
  assert.doesNotThrow(() => canonicalTransportJson(citations));
  const appendix = await readCitationSources(
    [{ ...citation, theorem: 'Section 3, Theorem A.2' }],
    t.signal,
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('Section 3 references 2 graphs. '.repeat(60) + 'Theorem A.2. A graph is finite.'),
    })
  );
  assert.ok(appendix.citations[0]!.source?.excerpts.every((text) => text.includes('Theorem A.2. A graph is finite.')));
  const math = await readCitationSources([citation], t.signal, async (url) => {
    const references = ('See Theorem 2. Many papers consider graphs. ' + 'x'.repeat(1800)).repeat(4);
    const html =
      '<article>' +
      references +
      '<p>Theorem 2. Let <math alttext="a/b"><mfrac><mi>a</mi><mi>b</mi></mfrac></math> equal <math><mfrac><mn>1</mn><mn>2</mn></mfrac></math>.</p></article>';
    return { url, status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) };
  });
  const passage = math.citations[0]!.source!.excerpts[0]!;
  assert.match(passage, /Theorem 2. Let a\/b equal <math><mfrac><mn>1<\/mn><mn>2<\/mn>/);
  const absent = await readCitationSources([{ ...citation, theorem: 'Thm. 3' }], t.signal, read);
  assert.match(absent.unavailable!, /did not supply a readable statement/);
  assert.equal(absent.citations[0]!.source, null);
});

test('arXiv citations bind the fetched document to the named paper and edition', async (t) => {
  const citation = {
    binders: [1],
    paper: 'Graphs',
    theorem: 'Thm. 2',
    edition: 'arXiv revision 2',
    url: 'https://arxiv.org/abs/1234.56789',
    statement: 'A graph exists.',
  };
  let requests = 0;
  const read = async (url: URL) => {
    requests++;
    assert.equal(url.href, 'https://arxiv.org/pdf/1234.56789v2');
    return {
      url,
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('Graphs, arXiv:1234.56789v2. Theorem 2. A graph exists.'),
    };
  };
  const found = await readCitationSources([citation], t.signal, read);
  assert.match(found.citations[0]!.source!.documentHeader!, /1234\.56789v2/);
  assert.equal(found.unavailable, null);
  for (const change of [{ edition: 'journal publication' }, { edition: 'v1', url: citation.url + 'v2' }]) {
    const result = await readCitationSources([{ ...citation, ...change }], t.signal, read);
    assert.equal(result.citations[0]!.source, null);
    assert.match(result.unavailable!, /edition/);
  }
  assert.equal(requests, 1);
  for (const redirected of ['1234.56789', '1234.56789v1', '1234.12345v2']) {
    const result = await readCitationSources([citation], t.signal, async (url) => ({
      ...(await read(url)),
      url: new URL('https://arxiv.org/pdf/' + redirected),
    }));
    assert.equal(result.citations[0]!.source, null);
    assert.match(result.unavailable!, /edition/);
  }
});

test('new drafts receive the published arXiv revision of the theorem link in the archived proof', async (t) => {
  const files = [
    {
      source:
        '[Question](https://arxiv.org/abs/2001.00001) uses [An example, Theorem 2](https://arxiv.org/pdf/2101.00002). [Lemma 3](https://arxiv.org/abs/2101.00003v1) is related.',
    },
  ];
  const html =
    '<meta name="citation_arxiv_id" content="2101.00002"><strong>[v9]</strong><div class="submission-history"><strong><a>[v1]</a></strong><br><strong>[v2]</strong></div>';
  let calls = 0;
  const read = async (url: URL) => {
    assert.equal(url.href, 'https://arxiv.org/abs/2101.00002');
    calls++;
    return { url, status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) };
  };
  const editions = await archivedCitationEditions(files, t.signal, read);
  assert.equal(calls, 1);
  assert.deepEqual(
    editions.map(({ url, edition }) => [url, edition]),
    [
      ['https://arxiv.org/pdf/2101.00002v2', 'arXiv:2101.00002v2'],
      ['https://arxiv.org/pdf/2101.00003v1', 'arXiv:2101.00003v1'],
    ]
  );
  const wrong = await archivedCitationEditions(files, t.signal, async (url) => ({
    ...(await read(url)),
    body: Buffer.from(html.replace('2101.00002', '2101.11111')),
  }));
  assert.deepEqual(
    wrong.map((item) => item.edition),
    ['arXiv:2101.00003v1']
  );
});

test('API-key verification drafts the statement through each native formalizer', async (t) => {
  for (const provider of ['anthropic', 'openai'] as const) {
    const f = await fixture(t, { formalizer: provider });
    const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'paid-statement-'));
    const native = await nativeBinaries(directory);
    const lane = structuredClone(f.lanes.statement);
    lane.profile.harness = 'native_cli';
    lane.profile.limits.tokenEnforcement = 'observed_usage';
    lane.profile.model = {
      ...lane.profile.model,
      mode: 'api_key',
      modelId: provider === 'anthropic' ? 'claude-mythos-5-2' : 'gpt-6.2-astra',
      capabilities: ['isolated_context', 'structured_output', 'files'],
    };
    const output = {
      kind: 'verify_statement',
      declaration: 'result',
      relativePath: 'Main.lean',
      source: 'theorem result : True := by sorry\n',
    };
    await native.setScenario({
      nativeApiKey: true,
      model: lane.profile.model.modelId,
      effort: lane.profile.model.effort,
      launchRoles: { verify_statement: publicationPhase('paid-statement', output) },
    });
    const result = await runVerificationPhase(
      { phase: 'statement', context: f.context },
      lane,
      {},
      {
        directory,
        executor: (_task, root) =>
          new SubscriptionExecutor({
            ...native,
            root,
            key: () => 'sk-SYNTHETIC-NATIVE-' + (provider === 'openai' ? 'codex' : 'claude'),
          }),
        checkId: fixtureId(9),
        contextRef: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
        remainingMicrousd: 10_000_000,
        signal: t.signal,
      }
    );
    assert.equal(result.failure, null, provider + ' ' + result.failure);
    assert.deepEqual(result.output, output);
    assert.equal(result.receipt.route.mode, 'api_key');
    assert.equal((await native.audit()).filter((entry) => entry.kind === 'dispatch').length, 1);
  }
});

test('an archived API-key reviewer recovers its token and tool estimates without a native ledger', async (t) => {
  const f = await fixture(t);
  f.state.unmeasured = true;
  const lane = structuredClone(f.lanes.review);
  lane.profile.model.mode = 'api_key';
  const directory = await fs.mkdtemp(path.join(path.dirname(f.resultsPath), 'archived-review-'));
  const statement = {
    declaration: 'main',
    relativePath: 'Main.lean',
    elaboratedType: 'True',
    typeSha256: await verificationTypeDigest('True'),
    source: { id: fixtureId(7), sha256: 'a'.repeat(64), byteLength: 1 },
    origin: { kind: 'written' as const },
  };
  let dispatches = 0;
  let recoveries = 0;
  let recorded: Awaited<ReturnType<ReturnType<Options['executor']>['dispatchLaunch']>> | null = null;
  const executor: Options['executor'] = (...args) => {
    const fixtureExecutor = f.options.executor(...args);
    return {
      ...fixtureExecutor,
      async prepareLaunch(...args) {
        const prepared = await fixtureExecutor.prepareLaunch(...args);
        await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared), {
          mode: 0o600,
        });
        return prepared;
      },
      async dispatchLaunch(...args) {
        dispatches++;
        const outcome = await fixtureExecutor.dispatchLaunch(...args);
        const request = args[0].request.task;
        const profile = new ProfileBudget(request.profile, Date.now(), [], request.launch).snapshot(null);
        recorded = {
          ...outcome,
          profile: {
            ...profile,
            estimate: {
              kind: 'api_equivalent',
              tokenMicrousd: 2300,
              toolMicrousd: 100,
              pricingAsOf: '2026-12-01',
              pricingSource: 'https://example.org/pricing',
            },
          },
        };
        return recorded;
      },
      async recoverLaunch() {
        recoveries++;
        return recorded;
      },
    };
  };
  const run = (recoverOnly: boolean) =>
    runVerificationPhase(
      { phase: 'review', context: f.context, statement },
      lane,
      { typeRepresentation: 'True' },
      {
        directory,
        executor,
        recoverOnly,
        checkId: fixtureId(9),
        contextRef: statement.source,
        remainingMicrousd: 10_000_000,
        signal: t.signal,
      }
    );
  assert.equal((await run(false)).receipt.spendMicrousd, 2400);
  await fs.unlink(path.join(directory, 'review-receipt.json'));
  assert.equal((await run(true)).receipt.spendMicrousd, 2400);
  assert.equal(dispatches, 1);
  assert.equal(recoveries, 1);
});

/** #192 W8b: a supplied main file and its Verification.lean, written beside the results. */
async function suppliedFiles(f: Awaited<ReturnType<typeof fixture>>, main: string, verification: string) {
  const folder = path.join(path.dirname(f.resultsPath), 'supplied');
  await fs.mkdir(folder, { recursive: true });
  const files = { main: path.join(folder, 'Main.lean'), verification: path.join(folder, 'Verification.lean') };
  await fs.writeFile(files.main, main);
  await fs.writeFile(files.verification, verification);
  return files;
}
const suppliedMain =
  'module\n\npublic import Mathlib.Data.Nat.Basic\n\npublic theorem exactClaim (n : Nat) : n = n := rfl\n';
const suppliedRestatement = 'module\n\npublic import Main\n\ntheorem restatement (n : Nat) : n = n := exactClaim n\n';
const suppliedWitness = 'theorem nonvacuity : ∃ _n : Nat, True := ⟨0, trivial⟩\n';
const citedCommutes = {
  paper: 'A. Author, On addition',
  theorem: 'Theorem 3.14',
  edition: 'Second edition',
  url: 'https://example.org/addition.txt',
  statement: 'Addition of natural numbers commutes.',
};

test('--citations: a supplied proof rests on a published theorem the review reads, and says so', {
  skip: !toolchainRoot,
  timeout: 15 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const commutes = '∀ a b : Nat, a + b = b + a';
  const main =
    'module\n\npublic import Mathlib.Data.Nat.Basic\n\n' +
    `public theorem exactClaim (hComm : ${commutes}) (n : Nat) : 0 + n = n := (hComm 0 n).trans rfl\n`;
  const verification =
    'module\n\npublic import Main\n\n' +
    `theorem restatement (hComm : ${commutes}) (n : Nat) : 0 + n = n := exactClaim hComm n\n` +
    `theorem witness : (∃ _h : (${commutes}), True) → ∃ _h : (${commutes}), ∃ _n : Nat, True :=\n` +
    '  fun ⟨h, _⟩ => ⟨h, 0, trivial⟩\n';
  const scope = {
    checked: 'Zero is a left identity, given that addition commutes.',
    omissions: [],
    hypotheses: [{ binders: [1], ...citedCommutes }],
  };
  for (const verdict of ['faithful', 'restates_claim'] as const)
    await t.test(verdict, async (subtest) => {
      const f = await fixture(subtest, {
        toolchain,
        verdict: verdict === 'faithful' ? 'matches_scoped' : 'differs',
        scopeReview: { scope, assessments: [{ verdict, reason: 'Compared with the cited text.' }] },
      });
      delete f.options.onStatementCheckpoint;
      f.options.suppliedProofs = true;
      f.options.lookup = async (url) => ({
        url,
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: Buffer.from('Theorem 3.14. Addition of natural numbers commutes. Proof: by induction.'),
      });
      const proof = {
        ...(await suppliedFiles(f, main, verification)),
        citations: path.join(path.dirname(f.resultsPath), 'supplied', 'citations.json'),
      };
      await fs.writeFile(
        proof.citations,
        JSON.stringify({ checked: scope.checked, premises: [{ premise: 'hComm', ...citedCommutes }] })
      );
      // Interrupted at the review, the check goes on with the citations it was started with, without the files.
      const controller = new AbortController();
      f.state.interruptReview = controller;
      await assert.rejects(
        runVerificationCommand(
          { selector: 'CH-40', yes: true, proof },
          { ...f.options, signal: AbortSignal.any([f.options.signal, controller.signal]) }
        ),
        { name: 'AbortError' }
      );
      assert.equal(f.state.finishBodies.length, 0);
      await fs.rm(path.dirname(proof.citations), { recursive: true });
      assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
      const review = f.requests.find(({ task }) => task.launch.outputRole === 'verify_review')!;
      assert.match(review.user, /Proof: by induction/u);
      assert.match(review.system, /a faithful assessment of every citation/u);
      const finish = JSON.parse(f.state.finishBodies.at(-1)!);
      assert.deepEqual(finish.statement.scope, scope);
      assert.equal(finish.statement.origin.kind, 'supplied');
      const shown = f.shown.join('\n');
      assert.doesNotMatch(shown, /matches the problem as stated/u);
      if (verdict === 'faithful') {
        assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
        assert.equal(finish.status, 'passed', finish.cause);
        assert.equal(finish.checker.nonvacuity, 'conditional_witness');
        assert.match(
          shown,
          /Statement fidelity · weaker than asked: it rests on Theorem 3\.14 \(A\. Author, On addition\), which the review confirmed/u
        );
        const checked = JSON.parse(f.deliveredCheck()!.bytes.toString('utf8'));
        assert.equal((await verificationCheckSchema.safeParseAsync(checked)).success, true);
      } else {
        // Refused on the review alone: nothing more is paid for, and nothing is proved.
        assert.deepEqual(f.phases(), ['verify_review']);
        assert.deepEqual([finish.status, finish.checker], ['incomplete', null]);
        assert.equal(
          finish.cause,
          'The statement review refused a cited premise, so no proof was checked. Theorem 3.14 (A. Author, On addition) is the claim itself: Compared with the cited text.'
        );
        assert.match(shown, /state that premise as its source does, or prove it, and run ch verify again/u);
        assert.equal(f.state.checkpointBodies.length, 0);
      }
    });
});

test('#192 W8b: a supplied proof that cannot be checked as it is stops before anything starts', async (t) => {
  const f = await fixture(t);
  const legacy = 'import Mathlib.Data.Nat.Basic\n\ntheorem exactClaim (n : Nat) : n = n := rfl\n';
  const proof = await suppliedFiles(f, legacy, suppliedRestatement + suppliedWitness);
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, f.options), EXIT.setup);
  const copy = path.join(path.dirname(proof.main), 'module-form', 'Main.lean');
  assert.match(f.shown.join('\n'), /Main\.lean has the legacy header, so a converted copy was written to/);
  assert.equal(f.shown.at(-1), `  --proof ${copy} --proof ${proof.verification}`);
  assert.match(await fs.readFile(copy, 'utf8'), /^module\npublic import Mathlib\.Data\.Nat\.Basic\n/);
  // A file that cannot be read stops the same way.
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true, proof: { ...proof, main: path.join(path.dirname(proof.main), 'Gone.lean') } },
      f.options
    ),
    EXIT.setup
  );
  assert.match(f.shown.join('\n'), /Gone\.lean could not be read \(ENOENT\)\. Nothing was started or recorded/);
  // A sign-in from before go-v2.61 cannot record the check: nothing runs, the review included.
  await fs.writeFile(proof.main, suppliedMain);
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, f.options), EXIT.setup);
  assert.equal(
    f.shown.at(-1),
    'This sign-in was made by an earlier version of ch, which cannot record a check of a supplied proof. Run ch login, then ch verify again. Nothing was started.'
  );
  f.options.suppliedProofs = true;
  // A provider without its harness here stops before the local check, naming the supplied files to type again (the
  // Lean toolchain, not installed here, is only looked for: nothing asks to install it first).
  f.options.toolchain = async () => null;
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true, proof },
      { ...f.options, installedHarnesses: async () => ['openai'] }
    ),
    EXIT.setup
  );
  assert.ok(
    f.shown.includes(
      `Verification here uses OpenAI and Anthropic, but Anthropic has no harness installed on this machine (installed here: OpenAI). Nothing was started. Install it, or name the providers to use: ch verify CH-40 --provider openai --proof ${proof.main} --proof ${proof.verification} --yes`
    ),
    f.shown.join('\n')
  );
  assert.deepEqual(f.startBodies, []);
  assert.deepEqual(f.phases(), []);
  assert.deepEqual(
    (await fs.readdir(f.root).catch(() => [])).filter((name) => name.startsWith('verify-')),
    [],
    'no check was recorded'
  );
});

test('#192 W8c: a supplied proof is reviewed with the providers whose harness is installed here', async (t) => {
  const f = await fixture(t);
  f.options.suppliedProofs = true;
  f.options.toolchain = async () => null;
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  const probed: (readonly string[])[] = [];
  const installedHere = (installed: string[]) => async (providers: readonly string[]) => {
    probed.push(providers);
    return installed.filter((provider) => providers.includes(provider));
  };
  // A session from before go-v2.63 cannot leave a provider out: it stops as before.
  const before = { ...f.options, installedHarnesses: installedHere(['openai']) };
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, before), EXIT.setup);
  assert.match(f.shown.at(-1)!, /^Verification here uses OpenAI and Anthropic, but Anthropic has no harness installed/);
  // Since go-v2.63, the check goes on with the installed one (here to the Lean toolchain question), and says so.
  f.shown.length = 0;
  probed.length = 0;
  const subsets = { ...f.options, providerSubsets: true, installedHarnesses: installedHere(['openai']) };
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, subsets), EXIT.ok);
  assert.ok(
    f.shown.includes(
      'Anthropic has no harness installed on this machine, so the supplied proof is reviewed with OpenAI alone. No settings were changed.'
    ),
    f.shown.join('\n')
  );
  assert.ok(f.shown.includes('Lean toolchain installation skipped.'), f.shown.join('\n'));
  // One probe, under a live line between the introduction and the first Lean step.
  assert.deepEqual(probed, [['openai', 'anthropic']]);
  const intro = f.shown.indexOf(verificationWarning);
  assert.deepEqual(f.shown.slice(intro, intro + 3), [
    verificationWarning,
    'Preparing the check…',
    'Check prepared · the Lean toolchain is not installed yet',
  ]);
  // With neither installed there is nothing to review with: it stops, naming both, and the installed Lean toolchain
  // is not audited first (#179).
  f.shown.length = 0;
  const neither = {
    ...subsets,
    installedHarnesses: installedHere([]),
    toolchain: async () => assert.fail('The toolchain is audited only for a check that can go on.'),
  };
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, neither), EXIT.setup);
  assert.match(
    f.shown.at(-1)!,
    /^Verification here uses OpenAI and Anthropic, but OpenAI and Anthropic have no harness/
  );
  assert.deepEqual(f.startBodies, []);
});

test('#192 W8c: a saved unfinished check is set aside for a supplied proof only when the person says so', async (t) => {
  const f = await fixture(t);
  f.options.suppliedProofs = true;
  f.options.toolchain = async () => null;
  // A check of the result, saved at the toolchain question.
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.equal(f.startBodies.length, 1);
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  // With --yes nothing is set aside, and the stop says how to go on either way.
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, f.options), EXIT.setup);
  assert.equal(
    f.shown.at(-1),
    `A saved verification of CH-40 has not finished. Nothing was started. To continue it, run ch verify CH-40 without --proof. To set it aside and check the supplied proof, run ch verify CH-40 --proof ${proof.main} --proof ${proof.verification} in an interactive terminal, without --yes.`
  );
  // The providers named stay on the command to type again.
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true, proof },
      { ...f.options, providersNamed: ['openai', 'anthropic'] }
    ),
    EXIT.setup
  );
  assert.match(f.shown.at(-1)!, / --provider openai --provider anthropic in an interactive terminal, without --yes\.$/);
  // Asked: Cancel leaves it; setting it aside goes on with the supplied proof (here to the Lean toolchain question).
  const replies: string[] = [];
  const asked: string[] = [];
  const choose = f.options.ui.choose;
  f.options.ui.choose = (message, choices, initial, signal) => {
    if (!message.startsWith('A saved verification of ')) return choose(message, choices, initial, signal);
    asked.push(message + ' ' + choices.map(({ value }) => value).join('/'));
    return Promise.resolve((replies.shift() ?? initial) as typeof initial);
  };
  replies.push('cancel');
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false, proof }, f.options), EXIT.ok);
  assert.deepEqual(asked, [
    'A saved verification of CH-40 has not finished. Set it aside and check the supplied proof? aside/cancel',
  ]);
  f.shown.length = 0;
  replies.push('aside');
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false, proof }, f.options), EXIT.ok);
  assert.ok(f.shown.includes('Lean toolchain installation skipped.'), f.shown.join('\n'));
  // Nothing is set aside before the supplied proof passes its local check.
  await assert.rejects(f.saved('closed.json'), { code: 'ENOENT' });
  assert.equal(f.startBodies.length, 1);
});

test('#179: a saved check on an API-key route that verify does not choose says which route it uses instead', async (t) => {
  // Saved with Anthropic's API key; Anthropic's subscription is now set up too, and verify uses that one.
  const f = await legacyFixture(t, {}, 'api_key');
  assert.equal(f.lanes.review.profile.model.provider, 'anthropic');
  const subscriptions = [
    { provider: 'openai', mode: 'subscription' },
    { provider: 'anthropic', mode: 'subscription' },
  ];
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      {
        ...f.options,
        routes: subscriptions,
        savedRoutes: [...subscriptions, { provider: 'anthropic', mode: 'api_key' }],
        availableRoutes: subscriptions,
      }
    ),
    EXIT.setup
  );
  assert.equal(
    f.shown.at(-1),
    'This saved check uses OpenAI and Anthropic; Anthropic (API key) is set up, but verify uses Anthropic (subscription) here. Nothing was started. Turn off Anthropic (subscription) in ch setup, then run ch verify CH-40 again to continue it, or run ch verify CH-40 in an interactive terminal, without --yes, to set it aside and start a new check with OpenAI and Anthropic.'
  );
  assert.deepEqual(f.startBodies, []);
});

test('#179: without a terminal, the one attempt named reaches what its saved check needs, and nothing new starts', async (t) => {
  const f = await fixture(t);
  // No terminal: every question returns null, the attempt picker's included.
  const noTerminal = {
    ...f.options,
    ui: { ...f.options.ui, choose: (async () => null) as typeof f.options.ui.choose },
  };
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false }, noTerminal), EXIT.usage);
  assert.equal(f.shown.at(-1), 'Use an interactive terminal or ch verify CH-40 --yes');
  assert.deepEqual([f.startBodies, f.phases()], [[], []]);
  // A formalizer named stays on the command to type again.
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: false, formalizer: 'anthropic' }, noTerminal),
    EXIT.usage
  );
  assert.equal(f.shown.at(-1), 'Use an interactive terminal or ch verify CH-40 --formalizer anthropic --yes');
  // A saved check that needs a provider left out says so, as with --yes.
  f.options.toolchain = async () => null;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: false },
      {
        ...noTerminal,
        routes: [{ provider: 'openai', mode: 'subscription' }],
        providersNamed: ['openai'],
        savedRoutes: f.options.routes,
      }
    ),
    EXIT.usage
  );
  assert.equal(
    f.shown.at(-1),
    'This saved check uses OpenAI and Anthropic; you named only OpenAI. Nothing was started. Run ch verify CH-40 again without --provider to continue it, or run ch verify CH-40 --provider openai in an interactive terminal, without --yes, to set it aside and start a new check with OpenAI.'
  );
  // One it could continue cannot be asked about: the command to type again is said, naming the attempt.
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false }, noTerminal), EXIT.usage);
  assert.equal(f.shown.at(-1), 'Use an interactive terminal or ch verify CH-40 --yes');
  assert.equal(f.startBodies.length, 1);
});

test('#192 W8c: a saved check that needs a provider left out says so before asking, and is set aside only when asked', async (t) => {
  const f = await fixture(t);
  f.options.toolchain = async () => null;
  // A check started with OpenAI and Anthropic, saved at the toolchain question.
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(
    f.options.routes.map(({ provider }) => provider),
    ['openai', 'anthropic']
  );
  const savedCheck = f.state.lastDirectory;
  // The owner's case: `--provider openai` while Anthropic is set up here too.
  const named = {
    ...f.options,
    routes: [{ provider: 'openai', mode: 'subscription' }],
    providersNamed: ['openai'],
    savedRoutes: f.options.routes,
  };
  const why = 'This saved check uses OpenAI and Anthropic; you named only OpenAI.';
  const stop = (resume: string) =>
    `${why} Nothing was started. ${resume}, or run ch verify CH-40 --provider openai in an interactive terminal, without --yes, to set it aside and start a new check with OpenAI.`;
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true }, named), EXIT.setup);
  assert.equal(f.shown.at(-1), stop('Run ch verify CH-40 again without --provider to continue it'));
  // Asked: no Continue that cannot work. The card says why first; Cancel leaves the saved check as it is.
  f.shown.length = 0;
  f.prompts.length = 0;
  f.chooseReplies.push('cancel');
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false }, named), EXIT.ok);
  // The owner's transcript shape, with why it cannot continue in place of "Continuing keeps the original providers".
  assert.deepEqual(f.shown, [verificationWarning, 'Verification saved before the first phase finished', why]);
  assert.deepEqual(f.prompts, ['Set aside the saved verification of CH-40 and start a new check with OpenAI?']);
  assert.deepEqual(
    f.picks.at(-1)!.map(({ value }) => value),
    ['aside', 'cancel']
  );
  assert.ok(!f.shown.some((line) => line.includes('Enable it in')), f.shown.join('\n'));
  await assert.rejects(fs.stat(path.join(savedCheck, 'closed.json')), { code: 'ENOENT' });
  // Without a terminal to ask in, the stop is the same as with --yes.
  const choose = named.ui.choose;
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: false },
      {
        ...named,
        ui: {
          ...named.ui,
          choose: (message, choices, initial, signal) =>
            message.startsWith('Set aside the saved verification of ')
              ? Promise.resolve(null)
              : choose(message, choices, initial, signal),
        },
      }
    ),
    EXIT.usage
  );
  assert.equal(f.shown.at(-1), stop('Run ch verify CH-40 again without --provider to continue it'));
  // A provider not set up here is sent to setup, never one that is.
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      { ...named, savedRoutes: [{ provider: 'openai', mode: 'subscription' }] }
    ),
    EXIT.setup
  );
  assert.equal(
    f.shown.at(-1),
    'This saved check uses OpenAI and Anthropic; Anthropic (subscription) is not set up on this machine. Nothing was started. Enable it in ch setup, then run ch verify CH-40 again without --provider to continue it, or run ch verify CH-40 --provider openai in an interactive terminal, without --yes, to set it aside and start a new check with OpenAI.'
  );
  // #179: each missing route by its own cause: Anthropic left out, OpenAI set up here only with an API key.
  f.shown.length = 0;
  const apiKey = { provider: 'openai', mode: 'api_key' };
  assert.equal(
    await runVerificationCommand(
      { selector: 'CH-40', yes: true },
      { ...named, routes: [apiKey], savedRoutes: [apiKey, { provider: 'anthropic', mode: 'subscription' }] }
    ),
    EXIT.setup
  );
  assert.equal(
    f.shown.at(-1),
    'This saved check uses OpenAI and Anthropic; you named only OpenAI; OpenAI (subscription) is not set up on this machine. Nothing was started. Enable it in ch setup, then run ch verify CH-40 again without --provider to continue it, or run ch verify CH-40 --provider openai in an interactive terminal, without --yes, to set it aside and start a new check with OpenAI.'
  );
  // Set aside: a new check starts with only the provider named (the service reviews it with that provider too).
  f.state.lanes = lanesFor('openai', true);
  f.state.checkId = fixtureId(21);
  f.chooseReplies.push('aside');
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false }, named), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(savedCheck, 'closed.json'), 'utf8')), {
    reason: 'participant started a separate run',
  });
  assert.equal(f.startBodies.length, 2);
  const start = f.startBodies.at(-1) as { routes: { provider: string }[] };
  assert.deepEqual(
    start.routes.map(({ provider }) => provider),
    ['openai']
  );
});

test('#192 W8c: a saved check ready to send is never set aside for a supplied proof', async (t) => {
  const f = await legacyFixture(t);
  const controller = new AbortController();
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 40_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.interruptEstimate = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true }, { ...f.options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  const prior = f.state.lastDirectory;
  const staged = await f.saved('delivery.json');
  f.state.rejectEstimateBeforeDispatch = false;
  f.options.suppliedProofs = true;
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  for (const yes of [false, true]) {
    f.shown.length = 0;
    f.prompts.length = 0;
    assert.equal(await runVerificationCommand({ selector: 'CH-40', yes, proof }, f.options), EXIT.setup);
    assert.equal(
      f.shown.at(-1),
      'A saved check of CH-40 is ready to send. Nothing was started. Run ch verify CH-40 without --proof to send it, then run this again to check the supplied proof.'
    );
    assert.deepEqual(f.prompts, []);
  }
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(prior, 'delivery.json'), 'utf8')), staged);
  await assert.rejects(fs.stat(path.join(prior, 'closed.json')), { code: 'ENOENT' });
});

test('#192 W8c: work paused at its cap can be sent before a supplied proof sets it aside (#179 W8l: no amount is said)', async (t) => {
  const f = await legacyFixture(t);
  f.state.estimateSpend = 51_000_000;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  const paused = f.state.lastDirectory;
  f.options.suppliedProofs = true;
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  const asked: string[][] = [];
  const choose = f.options.ui.choose;
  f.options.ui.choose = (message, choices, initial, signal) => {
    if (!message.startsWith('A saved verification of ')) return choose(message, choices, initial, signal);
    asked.push(choices.map(({ value }) => value));
    return Promise.resolve('cancel' as typeof initial);
  };
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: false, proof }, f.options), EXIT.ok);
  assert.deepEqual(asked, [['aside', 'publish', 'cancel']]);
  assert.doesNotMatch(f.shown.join('\n'), /\$51/);
  await assert.rejects(fs.stat(path.join(paused, 'closed.json')), { code: 'ENOENT' });
});

test('#192 W8c: a saved check set aside for a supplied proof, reviewed with the one provider installed here', {
  skip: !toolchainRoot,
  timeout: 15 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  delete f.options.onStatementCheckpoint;
  // A drafted check of the result, saved at the toolchain question.
  const real = f.options.toolchain!;
  f.options.toolchain = async () => null;
  assert.equal(await f.run('CH-40', true), EXIT.ok, f.shown.join('\n'));
  const saved = f.state.lastDirectory;
  f.options.toolchain = real;
  const reviewer = f.lanes.review.profile.model.provider;
  const options = {
    ...f.options,
    suppliedProofs: true,
    providerSubsets: true,
    installedHarnesses: async (providers: readonly string[]) => providers.filter((provider) => provider === reviewer),
  };
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  const choose = options.ui.choose;
  options.ui = {
    ...options.ui,
    choose: (message, choices, initial, signal) =>
      message.startsWith('A saved verification of ')
        ? Promise.resolve('aside' as typeof initial)
        : choose(message, choices, initial, signal),
  };
  f.budgetReplies.push('');
  f.shown.length = 0;
  // The default provider (OpenAI) is the one left out: the check names its formalizer among the providers kept, and the
  // service pins its lanes there (go-v2.63).
  f.state.lanes = lanesFor(reviewer as 'openai' | 'anthropic', true);
  f.state.checkId = fixtureId(21);
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: false, proof }, options),
    EXIT.ok,
    f.shown.join('\n')
  );
  // The saved check is set aside once the supplied proof passed its local check; the new one routes the reviewer only.
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(saved, 'closed.json'), 'utf8')), {
    reason: 'participant started a separate run',
  });
  const start = f.startBodies.at(-1) as { routes: { provider: string }[]; formalizer?: string };
  assert.deepEqual(
    start.routes.map(({ provider }) => provider),
    [reviewer]
  );
  assert.equal(start.formalizer, reviewer);
  const finish = JSON.parse(f.state.finishBodies.at(-1)!);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.equal(finish.formalizer, null);
});

test('#192 W8c: a saved check of the same supplied proof that needs a provider left out is set aside when asked', {
  skip: !toolchainRoot,
  timeout: 15 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  delete f.options.onStatementCheckpoint;
  f.options.suppliedProofs = true;
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  // The owner's first run: started with OpenAI and Anthropic (Anthropic reviews), stopped before its first phase.
  const controller = new AbortController();
  f.state.interruptReview = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true, proof }, { ...f.options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  assert.equal(f.startBodies.length, 1);
  assert.equal(f.lanes.review.profile.model.provider, 'anthropic');
  const savedCheck = f.state.lastDirectory;
  // Then `--provider openai`, the same supplied files.
  const named = {
    ...f.options,
    routes: [{ provider: 'openai', mode: 'subscription' }],
    providersNamed: ['openai'],
    savedRoutes: f.options.routes,
  };
  const why = 'This saved check uses OpenAI and Anthropic; you named only OpenAI.';
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, named), EXIT.setup);
  assert.equal(
    f.shown.at(-1),
    `${why} Nothing was started. Run ch verify CH-40 again without --provider to continue it, or run ch verify CH-40 --proof ${proof.main} --proof ${proof.verification} --provider openai in an interactive terminal, without --yes, to set it aside and start a new check with OpenAI.`
  );
  // Asked, it is set aside; the new check of the same files is reviewed by OpenAI, the provider named.
  f.state.lanes = lanesFor('openai', true);
  f.state.checkId = fixtureId(21);
  f.chooseReplies.push('aside');
  f.budgetReplies.push('');
  f.shown.length = 0;
  f.prompts.length = 0;
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: false, proof }, named),
    EXIT.ok,
    f.shown.join('\n')
  );
  const intro = f.shown.indexOf(verificationWarning);
  const saved = f.shown.indexOf('Verification saved before the first phase finished');
  assert.ok(intro >= 0 && saved > intro, f.shown.join('\n'));
  assert.equal(f.shown[saved + 1], why);
  assert.equal(f.prompts[0], 'Set aside the saved verification of CH-40 and start a new check with OpenAI?');
  assert.ok(!f.shown.some((line) => line.includes('Enable it in')), f.shown.join('\n'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(savedCheck, 'closed.json'), 'utf8')), {
    reason: 'participant started a separate run',
  });
  const start = f.startBodies.at(-1) as { routes: { provider: string }[]; formalizer?: string };
  assert.equal(f.startBodies.length, 2);
  assert.deepEqual(
    start.routes.map(({ provider }) => provider),
    ['openai']
  );
  const finish = JSON.parse(f.state.finishBodies.at(-1)!);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.equal(finish.formalizer, null);
});

test('#179: a supplied check started under the automatic subset is resumed with the provider it kept', {
  skip: !toolchainRoot,
  timeout: 15 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, { toolchain });
  delete f.options.onStatementCheckpoint;
  // Only Anthropic's harness is installed here, and OpenAI is the default: the check keeps Anthropic, names it as
  // formalizer, and the service pins its lanes there.
  const options = {
    ...f.options,
    suppliedProofs: true,
    providerSubsets: true,
    installedHarnesses: async (providers: readonly string[]) =>
      providers.filter((provider) => provider === 'anthropic'),
  };
  f.state.lanes = lanesFor('anthropic', true);
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  const controller = new AbortController();
  f.state.interruptReview = controller;
  await assert.rejects(
    runVerificationCommand({ selector: 'CH-40', yes: true, proof }, { ...options, signal: controller.signal }),
    { name: 'AbortError' }
  );
  const start = f.startBodies.at(-1) as { routes: { provider: string }[]; formalizer?: string };
  assert.deepEqual([start.routes.map(({ provider }) => provider), start.formalizer], [['anthropic'], 'anthropic']);
  // Resumed without --proof: the saved supplied files and the route it kept, with no new start.
  f.shown.length = 0;
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true }, options), EXIT.ok, f.shown.join('\n'));
  assert.equal(f.startBodies.length, 1);
  const finish = JSON.parse(f.state.finishBodies.at(-1)!);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.equal(finish.formalizer, null);
  assert.equal(finish.statement.origin.kind, 'supplied');
});

test('#192 W8b: a supplied proof is never checked for another participant’s result', async (t) => {
  const f = await fixture(t, { foreign: true });
  f.options.suppliedProofs = true;
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement + suppliedWitness);
  assert.equal(await runVerificationCommand({ selector: fixtureId(5), yes: true, proof }, f.options), EXIT.usage);
  assert.equal(
    f.shown.at(-1),
    'A supplied proof is checked for one of your own results: name it by its CH number or attempt ID. Nothing was started.'
  );
  assert.deepEqual([f.startBodies, f.lease.heartbeats, f.phases()], [[], [], []]);
});

test('#192 W8b: a supplied proof is checked locally first, then only its statement is reviewed, with no formalizer', {
  skip: !toolchainRoot,
  timeout: 15 * 60_000,
}, async (t) => {
  const toolchain = await ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: t.signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  });
  assert.ok(toolchain);
  const f = await fixture(t, {
    toolchain,
    sources: [{ role: 'original', url: 'https://example.org/paper', title: 'Fixture paper', locator: 'Question 1' }],
  });
  delete f.options.onStatementCheckpoint;
  f.options.suppliedProofs = true;
  // Without its witness, Lean refuses it locally: nothing is started, recorded or spent.
  const proof = await suppliedFiles(f, suppliedMain, suppliedRestatement);
  assert.equal(await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, f.options), EXIT.setup);
  assert.match(
    f.shown.join('\n'),
    /The supplied proof does not pass the Lean check: .*Nothing was started or recorded/
  );
  assert.deepEqual(f.startBodies, []);
  assert.deepEqual(f.phases(), []);
  // Complete, it passes on its review and back-translation and Lean's final check of the exact files.
  await fs.writeFile(proof.verification, suppliedRestatement + suppliedWitness);
  f.shown.length = 0;
  assert.equal(
    await runVerificationCommand({ selector: 'CH-40', yes: true, proof }, f.options),
    EXIT.ok,
    f.shown.join('\n')
  );
  assert.ok(f.shown.includes('Supplied proof accepted by Lean · exactClaim'), f.shown.join('\n'));
  // #192 W8c: a live line from the introduction to the first Lean step, which follows it at once.
  const preparing = f.shown.indexOf('Preparing the check…');
  assert.ok(preparing > f.shown.indexOf(verificationWarning), f.shown.join('\n'));
  assert.deepEqual(f.shown.slice(preparing, preparing + 3), [
    'Preparing the check…',
    'Check prepared',
    'Checking the supplied proof with Lean…',
  ]);
  assert.deepEqual(f.phases(), ['verify_review', 'verify_backtranslate', 'verify_backjudge']);
  assert.equal(f.startBodies.length, 1);
  const checkpoint = JSON.parse(f.state.checkpointBodies.at(-1)!);
  assert.equal(checkpoint.estimate, null);
  assert.equal(checkpoint.statementExecution, null);
  const finish = JSON.parse(f.state.finishBodies.at(-1)!);
  const sourceSha256 = verificationSha256(Buffer.from(suppliedMain));
  assert.equal((await f.saved('statement.json')).draftPreparation, undefined);
  assert.equal(await fs.readFile(path.join(f.state.lastDirectory, 'statement.lean'), 'utf8'), suppliedMain);
  assert.equal(finish.status, 'passed', finish.cause);
  assert.equal(finish.formalizer, null);
  assert.deepEqual(finish.statement.origin, { kind: 'supplied', sourceSha256, declaration: 'exactClaim' });
  assert.deepEqual([finish.estimate, finish.statementExecution, finish.proofExecutions], [null, null, []]);
  const delivered = await f.saved('delivery.json');
  const file = (name: string) =>
    delivered.files.find(({ relativePath }: { relativePath: string }) => relativePath === name);
  assert.equal(file('Main.lean')?.sha256, sourceSha256);
  assert.equal(
    file('Verification.lean')?.sha256,
    verificationSha256(Buffer.from(suppliedRestatement + suppliedWitness))
  );
  // The results' own Lean workspace is left as it was.
  await assert.rejects(fs.stat(path.join(f.resultsPath, 'lean', 'Main.lean')), { code: 'ENOENT' });

  // #192 W8f: the pass is published as it was checked, read back as the service serves it.
  const stored = f.deliveredCheck();
  assert.ok(stored);
  const passed = await verificationCheckSchema.parseAsync(JSON.parse(stored.bytes.toString('utf8')));
  const objects = new Map<string, Buffer>();
  const retain = (id: number, value: object) => {
    const bytes = Buffer.from(canonicalTransportJson(value));
    const ref = { id: fixtureId(id), sha256: verificationSha256(bytes), byteLength: bytes.byteLength };
    objects.set(ref.id, bytes);
    return ref;
  };
  const novelty = noveltyCheckSchema.parse({
    id: fixtureId(110),
    attemptId: passed.attemptId,
    targetId: passed.targetId,
    resultRevisionId: passed.resultRevisionId,
    checkedAt: fixtureTime,
    verdict: 'inconclusive',
    input: {
      problem: f.context.attempt.problem,
      claim: f.context.claim,
      lookups: [],
      lean: [],
      currentDate: '2026-12-05',
    },
    providers: [
      {
        outputRole: 'novelty_check',
        profile: profileFixture('novelty', 'subscription'),
        instructions: 'Synthetic review.',
        delivery: {
          provider: profileFixture('novelty', 'subscription').model.provider,
          output: null,
          failure: 'Synthetic unavailable review.',
          spendMicrousd: 0,
        },
      },
    ],
  });
  const noveltyRef = retain(111, novelty);
  const resultRef = retain(
    112,
    resultViewSchema.parse({
      id: passed.resultRevisionId,
      runId: fixtureId(8),
      outcome: 'standard_met',
      claimKind: 'proof',
      summary: 'Fixture proof.',
      claim: f.context.claim.statement,
      scope: f.context.claim.scope,
      unresolvedObjections: [],
      unverifiedDependencies: [],
      findingIds: [],
      verdict: 'supports',
      targetMatch: 'exact',
      createdAt: fixtureTime,
    })
  );
  const card = targetCardSchema.parse({
    ...catalogResolution().card,
    targetId: passed.targetId,
    versionId: passed.targetVersionId,
  });
  const cardRef = retain(115, card);
  const { service, receipt, signal } = f.options;
  const call = service.call.bind(service);
  const getContent = service.getContent.bind(service);
  let checkRef = stored.ref;
  service.call = (async (...args: Parameters<typeof call>) => {
    switch (args[0]) {
      case 'readVerificationCheck':
        assert.equal((args[1] as { checkId: string }).checkId, passed.id);
        return { check: checkRef };
      case 'readNoveltyCheck':
        return { check: noveltyRef };
      case 'getTargetHistory':
        return { results: [{ id: passed.resultRevisionId, record: resultRef }], nextCursor: null };
      case 'getTask':
      case 'getSnapshot':
        throw new LaunchServiceError('NOT_FOUND');
      default:
        return call(...args);
    }
  }) as typeof call;
  service.getContent = async (query, r, s) => {
    const bytes = objects.get(query.params.artifactId);
    const offset = Number(query.query.offset);
    return bytes ? bytes.subarray(offset, offset + Number(query.query.bytes)) : getContent(query, r, s);
  };
  const entry = {
    ...f.state.selected,
    noveltyCheck: [{ ...novelty, headline: 'Synthetic review', lean: [] }],
  } as unknown as NoveltyIndexEntry;
  const publication = {
    entry,
    selection: { attemptId: passed.attemptId, verifyCheckId: passed.id, noveltyCheckId: novelty.id },
    session: { service, receipt } as LaunchSession,
    transfer: {
      json: async (ref: typeof cardRef) => {
        assert.deepEqual(ref, cardRef);
        return card;
      },
    } as unknown as LaunchTransfer,
    workflow: { id: passed.attemptId, runId: fixtureId(8), targetCard: cardRef } as LaunchWorkflow,
    verificationRoot: f.root,
    exclusions: { privateFileSha256: [], privateTexts: [] },
    commandName: 'coldharvest',
    signal,
    paperLookup: async (url: URL) => ({ url, status: 404, headers: {}, body: Buffer.alloc(0) }),
  };
  const published = await publicationEvidence(publication);
  assert.equal(published.check.id, passed.id);
  assert.deepEqual(published.evidence.suppliedFormalization, {
    reviewer: modelDisplayName(passed.review!.route.modelId),
    // The reviewer's verdict on the original question, not its comparison with the solve's claim ('matches').
    verdict: 'faithful',
  });
  // The supplier's two files, exactly as checked.
  const packaged = new Map(published.evidence.package.checked.map(({ path, sha256 }) => [path, sha256]));
  assert.equal(packaged.get('Main.lean'), sourceSha256);
  assert.equal(
    packaged.get('Verification.lean'),
    verificationSha256(Buffer.from(suppliedRestatement + suppliedWitness))
  );
  assert.equal(passed.review!.verdict, 'matches');
  // Its Lean round is kept, so publish reuses the compiled tree or proof export instead of a full replay.
  assert.equal(published.round?.status, 'passed');
  assert.match(published.round?.compiledSha256 ?? '', /^[0-9a-f]{64}$/u);
  // Its proof export is bound to the delivered kernel log: on macOS, publish reuses it instead of a replay it cannot run.
  assert.match(published.verifiedProofExport ?? '', /^[0-9a-f]{64}$/u);
  assert.equal(published.verifiedProofExport, published.round?.proofExportSha256);
  // A renewal at delivery succeeds the draft the round was kept under; publish finds it through the scope's lineage.
  const journal = f.state.lastDirectory;
  const rewrite = (name: string, value: unknown) =>
    fs.writeFile(path.join(journal, name), canonicalTransportJson(value) + '\n', { mode: 0o600 });
  const savedScope = JSON.parse(await fs.readFile(path.join(journal, 'scope.json'), 'utf8'));
  const { idempotencyKey: startKey } = JSON.parse(await fs.readFile(path.join(journal, 'start.json'), 'utf8'));
  const renewal = verificationSha256(JSON.stringify([startKey, 'renew-expired-scope', fixtureId(120)]));
  const initialDraft = {
    ...savedScope.draft,
    id: fixtureId(120),
    context: { ...savedScope.draft.context, id: fixtureId(121) },
  };
  await rewrite('scope.json', { ...savedScope, draft: initialDraft });
  await rewrite('renewal-' + initialDraft.id + '.json', {
    ...savedScope.draft,
    idempotencyKey: [
      renewal.slice(0, 8),
      renewal.slice(8, 12),
      '4' + renewal.slice(13, 16),
      '8' + renewal.slice(17, 20),
      renewal.slice(20, 32),
    ].join('-'),
  });
  const keptRound = path.join(suppliedCheckRound, 'checked.json');
  const kept = JSON.parse(await fs.readFile(path.join(journal, keptRound), 'utf8'));
  assert.equal(kept.executionId, passed.id);
  await fs.rm(path.join(journal, keptRound));
  await rewrite(keptRound, { ...kept, executionId: initialDraft.id });
  const renewed = await publicationEvidence(publication);
  assert.equal(renewed.check.id, passed.id);
  assert.equal(renewed.round?.status, 'passed');
  assert.equal(renewed.verifiedProofExport, published.verifiedProofExport);
  // A check whose main file is not the supplied source is not published.
  const altered = JSON.parse(stored.bytes.toString('utf8'));
  altered.statement.origin.sourceSha256 = 'f'.repeat(64);
  checkRef = retain(116, altered);
  await assert.rejects(
    publicationEvidence(publication),
    /^Error: The checked main file differs from the supplied source, so this check cannot be published\.$/
  );
});

test('go-v2.66 (A2): verify CH-N lists the problem’s public results and offers another participant’s that can be checked', async (t) => {
  const f = await fixture(t, { foreign: true });
  f.options.targetResults = true;
  const other = { ...f.lease.target, attemptId: fixtureId(70), resultRevisionId: fixtureId(71) };
  f.lease.listed = {
    results: [
      { ...f.lease.target, outcome: 'partial', lean: 'core' },
      { ...other, runNumber: 12, outcome: 'standard_met', lean: 'full', available: false, refusal: 'lean_full' },
    ],
    more: true,
  };
  // Asked, the participant takes the one result that can be checked; it is looked up again by its run, and checked.
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.lease.listings, ['CH-40']);
  assert.deepEqual(f.shown.slice(0, 4), [
    'Public results on CH-40, newest run first:',
    '  Run 17 · solved by ada · Partial progress · Lean on record: core',
    '  Run 12 · solved by ada · Standard met as stated · Lean on record: full',
    '  Older runs are not listed; name one by its run number: ch verify <run number>',
  ]);
  assert.deepEqual(
    f.picks[0]!.map(({ value, label }) => [value, label]),
    [['run:17', 'Run 17 · solved by ada']]
  );
  assert.deepEqual(f.lease.queries, ['?run=17']);
  // Looked up again, the run says what is on record now.
  assert.ok(f.shown.includes('Run 17 · CH-40 · solved by ada'), f.shown.join('\n'));
  assert.equal(f.startBodies.length, 1);
  assert.equal((f.startBodies[0] as { attemptId: string }).attemptId, f.index.attemptId);
  // With --yes another participant’s result is named by its run; nothing is chosen for the participant.
  f.shown.length = 0;
  f.options.providersNamed = ['openai'];
  assert.equal(await f.run('CH-40', true), EXIT.usage);
  assert.equal(f.shown.at(-1), 'Select a result by its run number: ch verify <run number> --provider openai --yes');
  assert.equal(
    f.shown[3],
    '  Older runs are not listed; name one by its run number: ch verify <run number> --provider openai'
  );
  delete f.options.providersNamed;
  assert.equal(f.startBodies.length, 1);
  // A newer result of the run chosen is not checked in place of the one listed.
  const listedRun = { ...f.lease.target, resultRevisionId: fixtureId(72), outcome: 'partial' };
  f.lease.listed = { results: [listedRun], more: false };
  f.shown.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.setup);
  assert.equal(
    f.shown.at(-1),
    'Run 17 has a newer result than the one listed. Nothing was started. Run ch verify CH-40 again to see it.'
  );
  assert.equal(f.startBodies.length, 1);
  // Nothing listed can be checked now (a lease, a full check, or a guest reading): it says so, and why for a guest.
  f.lease.listed = {
    results: [
      {
        ...f.lease.target,
        outcome: 'standard_met',
        available: false,
        refusal: 'leased',
        lease: { holder: 'other', expiresAt: '2026-12-09T14:05:00.000Z' },
      },
      { ...other, runNumber: 12, outcome: 'partial', available: false, refusal: 'not_allowed' },
    ],
    more: false,
  };
  f.shown.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.shown, [
    'Public results on CH-40, newest run first:',
    '  Run 17 · solved by ada · Standard met as stated · no passed Lean check · being verified by someone else until 14:05 UTC',
    '  Run 12 · solved by ada · Partial progress · no passed Lean check',
    "Verifying other participants' results needs a signed-in account. Run ch login",
    'Nothing to verify. None of your attempts is on CH-40, on this machine or on the service. No other participant’s result listed on it can be checked now.',
  ]);
  // No public result at all, and a problem that is not public (or a session that cannot list): as before.
  f.lease.listed = { results: [], more: false };
  f.shown.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.shown, [
    'Nothing to verify. None of your attempts is on CH-40, on this machine or on the service. It has no public result to verify.',
  ]);
  const before =
    'Nothing to verify. None of your attempts is on CH-40, on this machine or on the service. To verify another participant’s result, name it by its run number: ch verify <run number>';
  f.lease.listed = 'missing';
  f.shown.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.shown, [before]);
  f.options.targetResults = false;
  f.lease.listings.length = 0;
  f.shown.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.shown, [before]);
  assert.deepEqual(f.lease.listings, []);
  // A listing of another problem is not used: it says the listing could not be read, and goes on as before.
  f.options.targetResults = true;
  f.lease.listed = { targetNo: 41, results: [], more: false };
  f.shown.length = 0;
  assert.equal(await f.run('CH-40'), EXIT.ok);
  assert.deepEqual(f.shown, ["Couldn't read the public results on CH-40.", before]);
  assert.equal(f.startBodies.length, 1);
});

test('go-v2.66 (A2): beside the account’s own attempt, verify CH-N offers another participant’s result; --yes keeps the own', async (t) => {
  const f = await fixture(t);
  f.options.targetResults = true;
  const other = { ...f.lease.target, attemptId: fixtureId(70), resultRevisionId: fixtureId(71), runNumber: 21 };
  f.lease.listed = {
    results: [
      { ...other, outcome: 'standard_met' },
      // Another verifier's lease on the solver's own result is shown: their own check would take it over.
      {
        ...f.lease.target,
        own: true,
        outcome: 'standard_met',
        lease: { holder: 'other', expiresAt: '2026-12-09T14:05:00.000Z' },
      },
    ],
    more: false,
  };
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.shown.slice(0, 3), [
    'Public results on CH-40, newest run first:',
    '  Run 21 · solved by ada · Standard met as stated · no passed Lean check',
    '  Run 17 · yours · Standard met as stated · no passed Lean check · being verified by someone else until 14:05 UTC',
  ]);
  // The own attempt comes first and is the default; the other participant’s run is offered after it.
  assert.deepEqual(
    f.picks[0]!.map(({ value }) => value),
    [f.index.attemptId, 'run:21']
  );
  assert.deepEqual(f.lease.queries, []);
  assert.equal((f.startBodies[0] as { attemptId: string }).attemptId, f.index.attemptId);
  // A listing that cannot be read leaves the own attempt to check, as before.
  const listedBoth = f.lease.listed;
  f.lease.listed = 'forbidden';
  f.shown.length = 0;
  const offeredBefore = f.picks.length;
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.equal(f.shown[0], "Couldn't read the public results on CH-40.");
  assert.deepEqual(
    f.picks[offeredBefore]!.map(({ value }) => value),
    [f.index.attemptId]
  );
  assert.equal(f.startBodies.length, 2);
  // With --yes the one own attempt is taken, as before, with nothing asked (here it stops at its missing routes).
  f.lease.listed = listedBoth;
  f.shown.length = 0;
  f.options.routes = [];
  const asked = f.picks.length;
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.equal(f.shown[0], 'Public results on CH-40, newest run first:');
  assert.equal(f.picks.length, asked);
  assert.deepEqual(f.lease.queries, []);
});

test('go-v2.66 (A2): a saved finish of a listed result that now refuses a new check is offered through CH-N, to deliver', async (t) => {
  const f = await legacyFixture(t, { foreign: true, retryWindowMs: 400 });
  f.state.chargeFailedEstimate = true;
  f.state.estimateSpend = 40_000;
  f.state.rejectEstimateBeforeDispatch = true;
  f.state.finishOutages = Infinity;
  await assert.rejects(f.run('17', true), { code: 'STORAGE_UNAVAILABLE' });
  await f.saved('delivery.json');
  f.lease.target = { ...f.lease.target, available: false, refusal: 'lean_full', lean: 'full' };
  f.state.finishOutages = 0;
  f.options.targetResults = true;
  f.lease.listed = { results: [{ ...f.lease.target, outcome: 'standard_met' }], more: false };
  const asked = f.picks.length;
  assert.equal(await f.run('CH-40'), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(
    f.picks[asked]!.map(({ value }) => value),
    ['run:17']
  );
  assert.ok(await f.saved('published.json'));
  await assert.rejects(f.saved('closed.json'), { code: 'ENOENT' });
});

const draftPhases = ['verify_statement', 'verify_review', 'verify_backtranslate', 'verify_backjudge'];
type DraftRequest = { system: string; user: string };
const phaseInput = ({ user }: DraftRequest) => JSON.parse(user.split('\n').at(-1)!);

/** A drafted check whose proof is refused before it is sent, so a run that reaches the proof is seen to. */
let draftToolchain: ReturnType<typeof ensureVerificationToolchain> | undefined;
async function draftedFixture(t: TestContext, fixtureOptions: FixtureOptions) {
  // The installation's inventory is read once for these tests.
  const toolchain = await (draftToolchain ??= ensureVerificationToolchain({
    root: toolchainRoot!,
    signal: new AbortController().signal,
    confirm: async () => assert.fail('Use the verified fixture installation.'),
  }));
  assert.ok(toolchain);
  const f = await fixture(t, Object.assign(fixtureOptions, { toolchain }));
  delete f.options.onStatementCheckpoint;
  // Each check the service starts has its own ID, as its evidence folder needs.
  const service = f.options.service;
  const call = service.call.bind(service);
  let started = 0;
  service.call = ((operation: string, ...args: unknown[]) => {
    if (operation === 'startVerificationCheck') f.state.checkId = fixtureId(200 + started++);
    return (call as (...all: unknown[]) => unknown)(operation, ...args);
  }) as typeof service.call;
  const modelPhases = () => f.phases().filter((phase) => phase !== 'formalize');
  const proof = new Error('The proof was reached.');
  f.options.sessionBudget = {
    remainingMicrousd: 10_000_000,
    checkRequest(request) {
      if (request.task.launch.outputRole === 'formalize') throw proof;
    },
    async admit() {},
  };
  // A run that reached the proof was last seen in its round's folder, inside the check's.
  const approvedLabel = async () => {
    const file = path.join(path.dirname(f.state.lastDirectory), 'approval.json');
    return JSON.parse(await fs.readFile(file, 'utf8')).fidelity.label;
  };
  return { f, proof, modelPhases, approvedLabel };
}

test('a draft both checks call different is redrafted once from their objections, then stops before the proof under --yes', {
  skip: !toolchainRoot,
}, async (t) => {
  const issue = 'It is about the quotient groups, not the groups asked about.';
  const { f } = await draftedFixture(t, { verdict: 'differs', fidelity: fidelity('different', issue) });
  f.state.statementSpend = 400_000;
  f.state.reviewSpend = 100_000;
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), [...draftPhases, ...draftPhases], f.shown.join('\n'));
  // Two checks, each recorded with its label and without a proof; neither statement is approved for one.
  const finishes = f.state.finishBodies.map((body) => JSON.parse(body));
  assert.equal(finishes.length, 2);
  for (const finish of finishes) {
    assert.equal(finish.status, 'incomplete');
    assert.equal(finish.fidelity.label, 'different');
    assert.equal(finish.fidelity.redraft, null);
    assert.deepEqual(finish.proofExecutions, []);
    assert.equal(finish.spendMicrousd, 700_000);
  }
  assert.doesNotMatch(finishes[0].cause, /redrafted/);
  assert.match(finishes[1].cause, /redrafted Lean statement different from the catalog problem/);
  assert.equal(finishes[1].capMicrousd, finishes[0].capMicrousd - 700_000);
  assert.equal(f.state.checkpointBodies.length, 0);
  assert.deepEqual(f.prompts, []);
  // It ends with why nothing was proved, and the command that asks.
  assert.equal(
    f.shown.at(-1),
    `Nothing was proved: --yes never proves a statement both model checks call different from the problem. To go on, run ch verify ${f.index.attemptId}. It starts a new check, and asks you before it proves a statement that is still different.`
  );
  // Only the second drafter reads the first draft and the objections to it: both reviews stay blind to them.
  const drafts = f.requests.map((request) => 'earlierDraft' in phaseInput(request));
  assert.deepEqual(drafts, [false, false, false, false, true, false, false, false]);
  assert.doesNotMatch(f.requests[0]!.system, /earlierDraft/);
  assert.match(f.requests[4]!.system, /Do not resubmit the earlier statement/);
  const { earlierDraft } = phaseInput(f.requests[4]!);
  assert.equal(earlierDraft.declaration, 'exactClaim');
  assert.match(earlierDraft.source, /theorem exactClaim/);
  assert.deepEqual(earlierDraft.issues.length, 1);
  assert.ok(earlierDraft.issues[0].endsWith(issue));
  assert.equal(earlierDraft.backTranslation, 'Synthetic back-translation of the Lean type.');
  assert.equal(earlierDraft.judge, 'Synthetic judge of the back-translation.');
  // A later command starts from the recorded objections, its source read back, and drafts once.
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases().slice(8), draftPhases);
  assert.deepEqual(phaseInput(f.requests[8]!).earlierDraft, earlierDraft);
});

test('a redraft that matches goes on to its proof, and only two “different” verdicts ask for one', {
  skip: !toolchainRoot,
}, async (t) => {
  const redrafting: FixtureOptions = { verdict: 'differs', fidelity: fidelity('different') };
  const { f, proof, modelPhases, approvedLabel } = await draftedFixture(t, redrafting);
  const executor = f.options.executor;
  f.options.executor = (...args) => {
    const native = executor(...args);
    return {
      ...native,
      async dispatchLaunch(prepared, ...rest) {
        // The second draft is reviewed as a match.
        if (prepared.request.task.launch.outputRole === 'verify_statement' && f.state.finishBodies.length) {
          f.state.verdict = 'matches';
          redrafting.fidelity = fidelity();
        }
        return native.dispatchLaunch(prepared, ...rest);
      },
    };
  };
  await assert.rejects(f.run(f.index.attemptId, true), (error) => error === proof);
  assert.deepEqual(modelPhases(), [...draftPhases, ...draftPhases], f.shown.join('\n'));
  assert.equal(f.state.finishBodies.length, 1);
  assert.equal(await approvedLabel(), 'matches');

  // One “different” beside a weaker or faithful review is labelled, as before, and proved.
  for (const [target, label] of [
    ['weaker', 'different'],
    ['faithful', 'disputed'],
  ] as const) {
    const mixed = await draftedFixture(t, {
      verdict: target === 'weaker' ? 'weaker' : 'matches',
      fidelity: fidelity(target),
      judgeVerdict: 'different',
    });
    await assert.rejects(mixed.f.run(mixed.f.index.attemptId, true), (error) => error === mixed.proof);
    assert.deepEqual(mixed.modelPhases(), draftPhases);
    assert.equal(await mixed.approvedLabel(), label);
  }
});

test('in a terminal, a redraft that is still different asks before its proof, and keeps the check when unanswered', {
  skip: !toolchainRoot,
}, async (t) => {
  const { f, proof, modelPhases, approvedLabel } = await draftedFixture(t, {
    verdict: 'differs',
    fidelity: fidelity('different'),
  });
  const confirm = f.options.ui.confirm;
  f.options.ui.confirm = async () => null;
  f.budgetReplies.push('');
  assert.equal(await f.run(f.index.attemptId), EXIT.setup, f.shown.join('\n'));
  // The start is agreed to once, for both checks; the redraft's own question is the only other one.
  assert.deepEqual(f.prompts, ['Start Lean verification?']);
  assert.deepEqual(f.phases(), [...draftPhases, ...draftPhases]);
  assert.equal(f.state.finishBodies.length, 1);
  await assert.rejects(f.saved('delivery.json'), { code: 'ENOENT' });
  // Continued, the saved phases are not repeated, and the participant can still have it proved.
  f.options.ui.confirm = confirm;
  f.confirmReplies.push(true);
  await assert.rejects(f.run(f.index.attemptId), (error) => error === proof);
  assert.match(f.prompts.at(-1)!, /^Prove it anyway\?/);
  assert.equal(modelPhases().length, 8);
  assert.equal(await approvedLabel(), 'different');

  // Declined, it is recorded without a proof.
  const declined = await draftedFixture(t, { verdict: 'differs', fidelity: fidelity('different') });
  declined.f.budgetReplies.push('');
  assert.equal(await declined.f.run(declined.f.index.attemptId), EXIT.ok);
  assert.match(declined.f.prompts.at(-1)!, /^Prove it anyway\?/);
  assert.equal(declined.f.state.finishBodies.length, 2);
  assert.equal(JSON.parse(declined.f.state.finishBodies[1]!).fidelity.label, 'different');
});

test('only a check that drafted its statement holds objections for a redraft', () => {
  const check = {
    status: 'incomplete',
    proofExecutions: [],
    statement: { origin: { kind: 'written' } },
    review: { targetVerdict: 'different' },
    backTranslation: { judge: { verdict: 'different' } },
  } as unknown as Parameters<typeof stoppedAsDifferent>[0];
  assert.equal(stoppedAsDifferent(check), true);
  // A re-review judged an earlier check's statement, and an existing statement was not drafted.
  assert.equal(stoppedAsDifferent({ ...check, rereviewedFrom: fixtureId(7) }), false);
  const existing = { ...check.statement!, origin: { kind: 'existing' } } as typeof check.statement;
  assert.equal(stoppedAsDifferent({ ...check, statement: existing }), false);
});

test('a redraft whose start is interrupted continues from the same objections under what the first check left', {
  skip: !toolchainRoot,
}, async (t) => {
  const { f } = await draftedFixture(t, { verdict: 'differs', fidelity: fidelity('different') });
  f.state.statementSpend = 400_000;
  f.state.reviewSpend = 100_000;
  const service = f.options.service;
  const call = service.call.bind(service);
  let interrupted = false;
  service.call = ((operation: string, ...args: unknown[]) => {
    // The second check's journal is written; its start never reaches the service.
    if (operation === 'startVerificationCheck' && f.state.finishBodies.length === 1 && !interrupted) {
      interrupted = true;
      throw new Error('Interrupted before the second start.');
    }
    return (call as (...all: unknown[]) => unknown)(operation, ...args);
  }) as typeof service.call;
  await assert.rejects(f.run(f.index.attemptId, true), /Interrupted before the second start/);
  assert.deepEqual(f.phases(), draftPhases);
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), [...draftPhases, ...draftPhases], f.shown.join('\n'));
  assert.equal(phaseInput(f.requests[4]!).earlierDraft.declaration, 'exactClaim');
  const [first, second] = f.state.finishBodies.map((body) => JSON.parse(body));
  assert.equal(f.state.finishBodies.length, 2);
  assert.equal(second.capMicrousd, first.capMicrousd - first.spendMicrousd);
  assert.match(second.cause, /redrafted/);
});

test('a redraft keeps the providers its first check was agreed to with', { skip: !toolchainRoot }, async (t) => {
  const { f } = await draftedFixture(t, {
    sameProvider: true,
    verdict: 'differs',
    fidelity: fidelity('different'),
  });
  const only = f.options.routes;
  assert.equal(only.length, 1);
  // The first check stops after its draft, and another provider is set up before it is continued.
  const budget = f.options.sessionBudget!;
  let stopped = false;
  f.options.sessionBudget = {
    ...budget,
    checkRequest(request) {
      if (request.task.launch.outputRole === 'verify_review' && !stopped) {
        stopped = true;
        throw new Error('Stopped before the review.');
      }
    },
  };
  await assert.rejects(f.run(f.index.attemptId, true), /Stopped before the review/);
  const added = only[0]!.provider === 'openai' ? 'anthropic' : 'openai';
  f.options.routes = [...only, { provider: added, mode: 'subscription' }];
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok, f.shown.join('\n'));
  // The review stopped before it was sent is asked for again.
  const [draft, ...rest] = draftPhases;
  assert.deepEqual(f.phases(), [draft, 'verify_review', ...rest, ...draftPhases], f.shown.join('\n'));
  assert.equal(f.state.finishBodies.length, 2);
  const starts = f.startBodies as { routes: unknown }[];
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1]!.routes, starts[0]!.routes);
});

test('another participant’s result whose redraft was different is drafted once more by a later command, not twice', {
  skip: !toolchainRoot,
}, async (t) => {
  const { f } = await draftedFixture(t, { foreign: true, verdict: 'differs', fidelity: fidelity('different') });
  assert.equal(await f.run('17', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases(), [...draftPhases, ...draftPhases], f.shown.join('\n'));
  // The result has no run index entry here: this machine's own finished check holds the objections.
  assert.equal(await f.run('17', true), EXIT.ok, f.shown.join('\n'));
  assert.deepEqual(f.phases().slice(8), draftPhases);
  assert.equal(phaseInput(f.requests[8]!).earlierDraft.declaration, 'exactClaim');
  assert.equal(f.state.finishBodies.length, 3);
});

test('a redraft after a check whose usage was only partly measured goes on to its proof, unasked', {
  skip: !toolchainRoot,
}, async (t) => {
  for (const interrupted of [false, true])
    await t.test(interrupted ? 'its start interrupted' : 'in one command', async (subtest) => {
      const redrafting: FixtureOptions = { verdict: 'differs', fidelity: fidelity('different') };
      const { f, proof, modelPhases } = await draftedFixture(subtest, redrafting);
      const executor = f.options.executor;
      f.options.executor = (...args) => {
        const native = executor(...args);
        return {
          ...native,
          async dispatchLaunch(prepared, ...rest) {
            const role = prepared.request.task.launch.outputRole;
            // The second draft is reviewed as a match, so only the missing usage could hold its proof.
            if (role === 'verify_statement' && f.state.finishBodies.length) {
              f.state.verdict = 'matches';
              redrafting.fidelity = fidelity();
            }
            const returned = await native.dispatchLaunch(prepared, ...rest);
            if (role === 'verify_review' && !f.state.finishBodies.length)
              await writeUsageReport(prepared.directory, {
                accounting: 'lower_bound',
                lowerBound: true,
                reasons: ['attempts_without_usage'],
                estimateMicrousd: {
                  ordinaryInput: 100_000,
                  cacheRead: 0,
                  cacheWrite: { low: 0, high: 0 },
                  output: 0,
                  total: { low: 100_000, high: 100_000 },
                },
              });
            return returned;
          },
        };
      };
      if (interrupted) {
        const service = f.options.service;
        const call = service.call.bind(service);
        let stopped = false;
        service.call = ((operation: string, ...args: unknown[]) => {
          if (operation === 'startVerificationCheck' && f.state.finishBodies.length && !stopped) {
            stopped = true;
            throw new Error('Interrupted before the second start.');
          }
          return (call as (...all: unknown[]) => unknown)(operation, ...args);
        }) as typeof service.call;
        await assert.rejects(f.run(f.index.attemptId, true), /Interrupted before the second start/);
      }
      // Under --yes the redraft goes on to its proof; its records keep that the spend is a minimum.
      await assert.rejects(f.run(f.index.attemptId, true), (error) => error === proof, f.shown.join('\n'));
      assert.deepEqual(modelPhases(), [...draftPhases, ...draftPhases], f.shown.join('\n'));
      assert.equal(f.state.finishBodies.length, 1);
      assert.deepEqual(f.prompts, []);
      assert.equal(await spendIsMinimum(path.dirname(f.state.lastDirectory)), true);
    });
});

test('verify CH-N reads a result of its own made on another machine by its ID, not the whole account', async (t) => {
  const f = await fixture(t);
  f.options.routes = [];
  f.options.targetResults = true;
  const own = {
    ...f.lease.target,
    own: true,
    available: true,
    refusal: null,
    runNumber: 17,
    targetNo: 40,
    outcome: 'standard_met',
    resultRevisionId: f.index.eligibleResultId!,
  };
  // The index holds the account's attempts made here, none on CH-40; the attempt on it was made on another machine.
  const elsewhere = {
    ...f.index,
    attemptId: fixtureId(777),
    problem: { ...f.index.problem, target: 'CH-41', targetId: fixtureId(778) },
  };
  const away = () => {
    f.remote.push(...f.entries.splice(0).filter((entry) => entry !== elsewhere));
    f.entries.push(elsewhere);
  };
  away();
  f.lease.listed = { results: [own], more: false };
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.ok(f.shown.includes(warning), f.shown.join('\n'));
  assert.deepEqual(f.lookups, [[f.index.attemptId]]);
  assert.equal(f.refreshes(), 0);
  // The listing shown is the one the lookup read.
  assert.deepEqual(f.lease.listings, ['CH-40']);
  // Indexed now: the listing is read once more for the command, and nothing else is.
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual([f.lookups.length, f.refreshes(), f.lease.listings.length], [1, 0, 2]);
  // Where the listing cannot tell, the whole account is read as before: more results than it shows, ...
  away();
  f.lease.listed = { results: [own], more: true };
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual([f.lookups.length, f.refreshes()], [1, 1]);
  // ... no listing at all, ...
  away();
  f.lease.listed = 'missing';
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual([f.lookups.length, f.refreshes()], [1, 2]);
  // ... a listing that cannot be read, which says so once, where the listing would have been shown, ...
  away();
  f.lease.listed = 'forbidden';
  f.shown.length = 0;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual([f.lookups.length, f.refreshes()], [1, 3]);
  assert.equal(f.shown.filter((line) => line === "Couldn't read the public results on CH-40.").length, 1);
  // ... the same when the service cannot be reached for it, ...
  away();
  f.lease.listed = 'offline';
  f.shown.length = 0;
  assert.equal(await f.run('CH-40', true), EXIT.setup, f.shown.join('\n'));
  assert.deepEqual([f.lookups.length, f.refreshes()], [1, 4]);
  assert.equal(f.shown.filter((line) => line === "Couldn't read the public results on CH-40.").length, 1);
  // ... an index that can take nothing in by ID, ...
  away();
  f.lease.listed = { results: [own], more: false };
  f.lookup.refused = true;
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual([f.lookups.length, f.refreshes()], [2, 5]);
  // ... a lookup that fails, ...
  f.lookup.refused = false;
  f.lookup.fails = true;
  away();
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual([f.lookups.length, f.refreshes()], [3, 6]);
  // ... or a number that still names none of the account's attempts (one with no result to check is not listed).
  f.lookup.fails = false;
  away();
  f.lease.listed = { results: [], more: false };
  assert.equal(await f.run('CH-40', true), EXIT.setup);
  assert.deepEqual([f.lookups.length, f.refreshes()], [3, 7]);
  // An attempt this index holds with another result to check than the listing's was read before it changed: nothing
  // is taken in by ID, and the number that names it reads nothing more, as before.
  f.entries.push(...f.remote.splice(0));
  const held = f.entries.find(({ attemptId }) => attemptId === f.index.attemptId)!;
  f.entries[f.entries.indexOf(held)] = { ...held, eligibleResultId: fixtureId(779) };
  f.remote.push({ ...f.index, attemptId: fixtureId(780) });
  f.lease.listed = { results: [own, { ...own, attemptId: fixtureId(780), runNumber: 18 }], more: false };
  await f.run('CH-40', true);
  assert.deepEqual([f.lookups.length, f.refreshes()], [3, 7]);
  assert.equal(f.startBodies.length, 0);
});

test('the typical verification time resists an isolated 1,756 minute check', async () => {
  const { typicalVerificationTime } = await import('../src/launch/verification-inputs.ts');
  const estimate = (...minutes: (number | null)[]) =>
    typicalVerificationTime(minutes.map((m) => ({ elapsedMs: m === null ? null : m * 60000 })));
  assert.deepEqual(estimate(1756, 60, null, 90), { count: 3, estimate: 'about 1 h 30 min' });
  assert.deepEqual(estimate(90, 60, 150, 1756), { count: 4, estimate: 'about 2 h' });
  assert.deepEqual(estimate(90, null, 1756), { count: 2, estimate: null });
});

test('automatic Lean sees an incomplete check that arrived after selection', async (t) => {
  const f = await fixture(t);
  const resultRevisionId = f.index.eligibleResultId!;
  f.options.automaticResult = resultRevisionId;
  f.state.selected = { ...f.index, verified: [{ resultRevisionId, status: 'incomplete' } as never] };
  assert.equal(await f.run(f.index.attemptId, true), EXIT.ok);
  assert.match(f.shown.join(' '), /Skipping the Lean check/);
  assert.deepEqual(f.startBodies, []);
  assert.deepEqual(f.requests, []);
});
