import { dataCiteSearch } from './novelty-doi.ts';
import type { LookupReader } from './novelty-http.ts';
import { preparationIntent } from './journal.ts';
import { modelRefused, modelUnavailable } from './model-access.ts';
import { carriedArtifactIds, carriesFiles, materializeCarried } from './carried.ts';
import { usesNativeHarness } from '@coldharvest/contracts/go-v2';
// One go-v2 task from its instructions to an acknowledged delivery.
//
// Three phases, each resumable from the journal and the adapter's private receipt:
//   1. with the service: read the instructions, register the exact input, dispatch, register the request;
//   2. locally: run the provider. Nothing here depends on the service, so a lost lease or an expired
//      session never stops a provider that is already running (#57 R3d);
//   3. with the service: upload the output and deliver a completion or a settled failure.
// An output that exists is retained before phase 3 starts and is delivered by a later `resume` (#57 P1).
import { completedSubmission } from './submit.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  checkOutputReferences,
  completionRecordSchema,
  contentRefSchema,
  continuationSchema,
  snapshotManifestSchema,
  failureRecordSchema,
  invocationPlanSchema,
  taskOutputSchema,
  targetCardSchema,
  withoutRevisionDefaults,
  executionProfileSchema,
  nextRequestLimits,
  transportBytesDigest,
  transportDigest,
  type ExecutionObservation,
} from '@coldharvest/contracts/go-v2';
import { loadLaunchPrepared, privateInputTexts, readPrivate, writeExclusive } from '../providers/storage.ts';
import { privateCredentialCheck } from '../providers/credential-fingerprint.ts';
import { sendExecutionTelemetry, type TelemetrySession } from './telemetry.ts';
import { recoverCaptures } from '../providers/receipt.ts';
import {
  launchRequestSchema,
  ProviderError,
  type LaunchRefusal,
  providerLimits,
  type LaunchExecutionOutcome,
  type CapacityStop,
  type ScratchFile,
  type LaunchExecutor,
  type LaunchPrepared,
  type ProviderEvent,
} from '../providers/types.ts';
import { providerRefusal } from './refusal.ts';
import { reconcilePreAttempt, type PreAttemptReason, type RatingCheckpoint } from './checkpoint.ts';
import {
  leadRepairNeedsRetrieval,
  refusedOutputFile,
  repairExecutionId,
  repairRequest,
  repairMinimumMs,
  repairSetupReserveMs,
} from './repair.ts';
import {
  combineObservations,
  confirmedLocalStop,
  launchObservation,
  launchRequest,
  launchSettlement,
  requestAllowance,
  withheldSettlement,
  taskInstructionsSchema,
  type ResolvedInputs,
  type Settlement,
} from './engine.ts';
import type { LaunchExecution } from './journal.ts';
import { failedCheck, modelRole, preparedPromptBytes, type Normalization, type ValidationIssue } from './output.ts';
import { preparationKnownResult, type KnownResultCitation } from './ends.ts';
import {
  captureSolve,
  citedEvidencePaths,
  critiqueFileAllowance,
  critiqueFiles,
  type SnapshotManifest,
  SolveCaptureError,
  type SolveCapture,
} from './solve.ts';
import { launchMutation, LaunchServiceError } from './service.ts';
import type { LaunchSession, LaunchTask, LaunchWorkflow } from './session.ts';
import { settlingRefusals } from './session.ts';
import { scoutSource, type ScoutSource } from './target-source.ts';
import { ForeignRequestInput, type ContentRef, type DispatchProof, type LaunchTransfer } from './transfer.ts';

/**
 * The observation of a delivery record this journal already holds for the execution, read from the retained bytes
 * (no request is made for them), or null when it holds none.
 */
async function retainedObservation(session: LaunchSession, transfer: LaunchTransfer, id: string, signal: AbortSignal) {
  const uploads = (await session.entry()).uploads;
  const retained = (suffix: string) => {
    const upload = uploads.find((value) => value.label === `record:${id}:${suffix}`);
    return upload ? (upload.artifact ?? { id: upload.id, sha256: upload.sha256, byteLength: upload.byteLength }) : null;
  };
  // Bytes that can no longer be read (a lost local copy of an upload not yet registered) are rebuilt instead, as
  // before: the record is then built again from the same receipts.
  const read = <T>(value: Promise<T>) =>
    value.catch((error) => {
      if (signal.aborted) throw error;
      return null;
    });
  const completion = retained('complete');
  if (completion) return (await read(transfer.json(completion, completionRecordSchema, signal)))?.observation ?? null;
  const failure = retained('failure');
  if (failure) return (await read(transfer.json(failure, failureRecordSchema, signal)))?.observation ?? null;
  return null;
}
export class LaunchTaskError extends Error {
  readonly reason: /** The task is dispatched under an execution this journal does not hold. */
    | 'foreign_dispatch'
    /** The accepted input is not the input this client prepares for the task. */
    | 'input_mismatch'
    /** The provider started and left no receipt; `resume` settles it. */
    | 'no_receipt'
    /** This client does not execute the role yet. */
    | 'unsupported_role'
    /** The preparation this client saved for the execution can no longer be read. */
    | 'unreadable_preparation';
  constructor(reason: LaunchTaskError['reason']) {
    super(`The task cannot continue here: ${reason}.`);
    this.reason = reason;
  }
}
export type LaunchTaskEvent =
  /** `repairing`: a repair turn (R1c) for a refused output is registered and its session is being started. */
  | { kind: 'phase'; phase: 'preparing' | 'dispatching' | 'running' | 'repairing' | 'delivering' }
  | { kind: 'provider'; event: ProviderEvent }
  | { kind: 'provider-diagnostic'; detail: string }
  /** go-v2.14 (#93): what a scout's instructions pin about its source, before it is dispatched or run again. */
  | { kind: 'source'; source: ScoutSource }
  /**
   * U1c/U1b: the provider stopped at its usage limit, or a solve at its wall-clock limit, before the stop is delivered:
   * a scheduler starts nothing new from here, while the delivery decides what the stop was.
   */
  | { kind: 'limit'; limit: 'usage' | 'time' }
  /** #192: this solve runs without computation, because the host cannot start the computation sandbox. */
  | { kind: 'computation'; off: 'sandbox_unavailable'; detail?: string };
export interface LaunchTaskOptions {
  screenLookup?: LookupReader;
  session: LaunchSession;
  transfer: LaunchTransfer;
  executor: LaunchExecutor;
  beforeProviderStart?: () => void;
  /** The adapter's private execution root: receipts and captures live under it by client execution id. */
  executionsRoot: string;
  /** Cancels service work: the command's own signal joined with the lease scope. */
  scope: AbortSignal;
  /** Stops the provider: the participant's interrupt only, never a lost lease or session. */
  interrupt: AbortSignal;
  /**
   * This call holds no lease (a reconciliation of an uncertain task): it delivers, and may run a dispatch
   * that never started, but it starts no repair turn, which would be a new provider session with no lease
   * behind it and no signal when one is lost.
   */
  unleased?: boolean;
  retainedOnly?: true;
  events?: (event: LaunchTaskEvent) => void;
  /** #110: the account's other credentials (its provider keys), never uploaded in telemetry. */
  credentials?: readonly string[];
}
/** U1c: settlement causes of a stop at the provider's usage limit, which a go-v2.32 plan pauses for `ch resume`. */
export const usageStopCauses: readonly string[] = ['capacity_exhausted', 'billing_exhausted'];
export interface LaunchTaskResult {
  /** U1c: the delivered failure was a stop at the provider's usage limit; `resetsAt` as the provider stated it. */
  usageStop?: { readonly resetsAt: string | null } | undefined;
  largestScratchFile?: ScratchFile | undefined;
  capacityStop?: CapacityStop | undefined;
  diagnosticStop?: 'cleanup_unconfirmed' | 'hard_limit' | undefined;
  /** #147: the session was stopped because it kept running commands that do nothing. */
  emptyCommandStop?: true | undefined;
  /**
   * #193: a delivered failure the provider's safety check caused: the category of the refusal that stood, or null when
   * the last one recorded was continued past (the end that stood was not stated with one).
   */
  refusal?: { readonly category: string | null } | undefined;
  /**
   * #193: the plan refused the task's model (a typed `model_not_found` before any output), whatever cause closes the
   * attempt: the command records a probed model as unavailable.
   */
  modelRefused?: true | undefined;
  workflow: LaunchWorkflow;
  delivered: 'complete' | 'failure';
  /** `evidence_only`: the dispatch was closed or superseded, so the receipt changed no research state. */
  disposition: 'adopted' | 'evidence_only';
  settlement: Settlement | null;
  /** R1a: normalizations applied to the accepted output. */
  applied: readonly Normalization[];
  /**
   * A delivered solve's pre-attempt rating: `recorded` when its checkpoint was seen before the first
   * research tool call and repeated exactly, otherwise why the rating was omitted. Null for anything else.
   */
  preAttempt: 'recorded' | PreAttemptReason | null;
  /** R1d: the failed schema paths and rule names of an output the contract refused. */
  issues: readonly ValidationIssue[];
  observation: ExecutionObservation;
  /**
   * go-v2.64 (run 50): the known result a delivered preparation reported, which settles the target as stated: its
   * source and where in it. A GO's run closes on it; an explicit run is told and goes on.
   */
  knownResult?: KnownResultCitation | undefined;
}
const outcomeFile = 'outcome.json';
/** Present when this client refused to start the provider because the lease scope had closed. */
const notStartedFile = 'launch-not-started.json';
async function loadPrepared(root: string, executionId: string): Promise<LaunchPrepared | null> {
  try {
    return await loadLaunchPrepared(root, executionId);
  } catch {
    // Damaged bytes, a changed mode or an unsafe path blocks recovery for this task.
    throw new LaunchTaskError('unreadable_preparation');
  }
}
const contentRef = (value: unknown): ContentRef | null => {
  const parsed = contentRefSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};
/** Reads what the instruction context references, so the model receives the content and not an id. */
export async function resolveInputs(
  transfer: LaunchTransfer,
  task: LaunchTask,
  context: unknown,
  signal: AbortSignal,
  hint: unknown = null
): Promise<{ resolved: ResolvedInputs; suppliedFindingIds: string[] }> {
  const refs = (context !== null && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  const resolved: ResolvedInputs = {};
  let suppliedFindingIds: string[] = [];
  const role = task.profile.role;
  // A solve binds its continuation on the task; its preparation is given the same reference in context.
  const continued = task.continuation ?? (role === 'solve_preparation' ? contentRef(refs.continuation) : null);
  if (continued) {
    const continuation = await transfer.json(continued, continuationSchema, signal);
    suppliedFindingIds = continuation.inputs.findingIds;
    // Findings and results are given in full. Attached files are named, not materialized: the model is
    // told which earlier files exist and that their content was not supplied.
    resolved.continuation = {
      fresh: continuation.fresh,
      findings: continuation.content.findings,
      results: continuation.content.results,
      filesNotSupplied: continuation.content.artifacts.map((artifact) => artifact.relativePath ?? artifact.artifact.id),
      omitted: continuation.omitted,
    };
    // go-v2.59: only use suggestions validated by the vendored continuation schema. Older inputs have none.
    const { content } = continuation;
    if (!continuation.fresh && 'priorHints' in content && Array.isArray(content.priorHints))
      resolved.priorHints = content.priorHints;
  }
  // The context names these inputs by key. A solve without its prepared prompt, or a critic with nothing to
  // review, would run and be paid for nothing, so a missing reference stops the task before dispatch.
  const prompt = role === 'solve' ? contentRef(refs.preparedPrompt) : null;
  if (role === 'solve' && !prompt) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getTask');
  if (prompt) {
    if (prompt.byteLength > preparedPromptBytes) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getContent');
    resolved.preparedPrompt = new TextDecoder('utf-8', { fatal: true }).decode(await transfer.download(prompt, signal));
  }
  const snapshot = role === 'critique' ? contentRef(refs.snapshot) : null;
  if (role === 'critique' && !snapshot) throw new LaunchServiceError('INVALID_RESPONSE', null, 'getTask');
  const manifest = snapshot && (await transfer.json(snapshot, snapshotManifestSchema, signal));
  if (manifest)
    resolved.reviewFiles = await critiqueFiles(
      transfer,
      manifest,
      signal,
      // K4: every critic's turn is bounded by its provider's context in tokens; a Codex turn also by its characters.
      // The turn also carries the task input, the critique's output references and any earlier research.
      critiqueFileAllowance(
        task.profile.model.provider,
        task.profile.model.provider === 'openai' && usesNativeHarness(task.profile),
        context,
        task.critiqueTarget ?? null,
        suppliedFindingIds,
        resolved.continuation ?? null,
        // go-v2.46: the plan's hint takes its share of the turn too; an unhinted critique's allowance is unchanged.
        ...(hint ? [hint] : [])
      ),
      citedArtifacts(refs.findings, refs.standingRecordResult, manifest)
    );
  return { resolved, suppliedFindingIds };
}
export async function runLaunchTask(options: LaunchTaskOptions, taskId: string): Promise<LaunchTaskResult | null> {
  try {
    return await runTask(options, taskId);
  } finally {
    // Preparations can be abandoned by registration, deadline or authority checks, including repairs.
    await options.executor.releasePreparedLaunch?.();
  }
}
async function runTask(options: LaunchTaskOptions, taskId: string): Promise<LaunchTaskResult | null> {
  const { session, transfer, executor, scope } = options;
  const emit = (event: LaunchTaskEvent) => options.events?.(event);
  const journal = (change: (execution: LaunchExecution, all: LaunchExecution[]) => void, id: string) =>
    session.journal.update(session.accountId, session.invocationId, (entry) => {
      const execution = entry.executions.find((value) => value.clientExecutionId === id);
      if (execution) change(execution, entry.executions);
    });
  let task = await session.task(taskId, scope);
  const entry = await session.entry();
  if (['returned', 'failed', 'closed'].includes(task.state)) {
    // The task is settled, but this journal may still hold a receipt the service never acknowledged: a
    // reply that was lost, or a provider that finished after its dispatch was closed or superseded. It is
    // delivered under its own dispatch, where the service keeps it as evidence or confirms the adoption.
    const retained = entry.executions.findLast(
      (value) => value.taskId === taskId && value.dispatch && !value.delivered && value.requests[0]?.started
    );
    const prepared = retained && (await loadPrepared(options.executionsRoot, retained.clientExecutionId));
    const outcome = prepared && (await executor.recoverLaunch(prepared));
    if (!retained || !prepared || !outcome) return null;
    emit({ kind: 'phase', phase: 'delivering' });
    const receipt = retained.dispatch!;
    // Repair sessions that ran under this dispatch are part of what it left (R1c). Nothing is run here.
    const sessions = [{ prepared, outcome }];
    for (
      let index = await firstRepairIndex(session, retained.clientExecutionId);
      retained.requests[index - 1];
      index++
    ) {
      const request = retained.requests[index - 1]!;
      if (!request.started) {
        // A repair that was being registered when its command stopped is never started later. One the service
        // does not hold leaves the execution as it stands; one it holds that this journal never decided on
        // may be running from another copy (#59): its receipt is delivered once found, and nothing before.
        const unsettled = await unsettledRepair(options, taskId, retained.clientExecutionId, index);
        if (unsettled === 'held') return null;
        if (!unsettled) break;
        sessions.push(unsettled);
        continue;
      }
      const child = await loadPrepared(options.executionsRoot, repairExecutionId(retained.clientExecutionId, index));
      const result = child && (await executor.recoverLaunch(child));
      // A repair that started and has left no receipt yet may still finish. Delivering the refusal it
      // follows would mark the execution delivered and lose its answer: nothing is delivered until every
      // started session has a receipt.
      if (!child || !result) return null;
      sessions.push({ prepared: child, outcome: result });
    }
    const last = sessions.at(-1)!;
    return deliver(
      options,
      task,
      last.prepared,
      last.outcome,
      {
        kind: 'dispatch',
        executionId: receipt.executionId,
        dispatchId: receipt.dispatchId,
        clientExecutionId: retained.clientExecutionId,
      },
      receipt.inputId,
      sessions.slice(0, -1)
    );
  }
  let execution = task.execution
    ? entry.executions.find((value) => value.clientExecutionId === task.execution!.clientExecutionId)
    : preparationIntent(
        entry.executions,
        taskId,
        task.state === 'awaiting_input',
        task.instructions.sha256,
        task.input ? entry.uploads.find((upload) => upload.artifact?.id === task.input!.artifact.id)?.label : undefined
      );
  if (
    options.retainedOnly &&
    (!execution?.dispatch || !execution.requests[0]?.started || ['intent', 'authorized'].includes(execution.state))
  )
    throw new LaunchTaskError('no_receipt');
  if (task.execution && !execution) throw new LaunchTaskError('foreign_dispatch');
  if (
    !usesNativeHarness(task.profile) &&
    (!execution || execution.state === 'intent' || execution.state === 'authorized')
  )
    throw new ProviderError(
      'unsupported_capability',
      'This saved direct-API plan cannot start a new request. Its retained evidence is available for recovery.'
    );
  // Settle already-reserved bytes under this lease, while they can still be
  // finalized. They remain subject to server withdrawal and are never
  // registered as the refreshed task's input.
  if (!task.execution && task.state === 'awaiting_input' && task.profile.role === 'solve') {
    const obsolete = new Set(
      entry.executions
        .filter(
          (e) =>
            e.taskId === taskId &&
            e.state === 'intent' &&
            e.instructionsSha256 &&
            e.instructionsSha256 !== task.instructions.sha256
        )
        .map((e) => 'input:' + e.clientExecutionId)
    );
    if (obsolete.size) await transfer.resumePending(scope, obsolete);
  }
  if (!execution) {
    const created: LaunchExecution = {
      taskId,
      clientExecutionId: randomUUID(),
      ...(task.profile.role === 'solve' ? { instructionsSha256: task.instructions.sha256 } : {}),
      provider: task.profile.model.provider,
      mode: task.profile.model.mode,
      dispatch: null,
      state: 'intent',
      providerSessionId: null,
      outputFile: null,
      requests: [],
      delivered: null,
      harness: null,
    };
    // The execution id is journaled before anything is prepared under it, so a retry reuses the directory.
    await session.journal.update(session.accountId, session.invocationId, (value) => {
      value.executions.push(created);
    });
    execution = created;
  }
  const id = execution.clientExecutionId;
  emit({ kind: 'phase', phase: 'preparing' });
  let prepared = await loadPrepared(options.executionsRoot, id);
  let sandboxDetail: string | undefined;
  if (options.retainedOnly && !prepared) throw new LaunchTaskError('no_receipt');
  if (!prepared && task.retryOfTaskId && task.input) {
    // R4: attempt 2 runs the input attempt 1 was accepted with. That preparation is adopted as it stands,
    // so a harness that changed version in between cannot alter the acknowledged bytes.
    const first = entry.executions.findLast((value) => value.taskId === task.retryOfTaskId && value.dispatch);
    const original = first && (await loadPrepared(options.executionsRoot, first.clientExecutionId));
    if (original && original.inputSha256 === task.input.artifact.sha256)
      prepared = await executor.adoptLaunch(original, id);
  }
  if (!prepared) {
    const workflow = (await session.entry()).workflow!;
    const instructions = await transfer.json(task.instructions, taskInstructionsSchema, scope);
    const plan = await transfer.json(workflow.plan, invocationPlanSchema, scope);
    const { resolved, suppliedFindingIds } = await resolveInputs(
      transfer,
      task,
      instructions.context,
      scope,
      plan.hint ?? null
    );
    if (
      task.profile.role === 'novelty' &&
      options.screenLookup &&
      (workflow.command === 'go' || workflow.command === 'run')
    ) {
      const context = instructions.context;
      const card = targetCardSchema.safeParse(
        context && typeof context === 'object' && 'target' in context ? context.target : null
      );
      if (card.success) {
        const { title, typeDetails, documentedStatus } = card.data;
        const statement =
          typeof typeDetails.statementMarkdown === 'string'
            ? typeDetails.statementMarkdown
            : documentedStatus.statement;
        const leads = await dataCiteSearch(
          title,
          statement,
          options.screenLookup,
          AbortSignal.any([scope, options.interrupt]),
          documentedStatus.sources,
          Array.isArray(typeDetails.attributedProblemAuthors)
            ? typeDetails.attributedProblemAuthors.filter((name): name is string => typeof name === 'string')
            : []
        );
        if (leads) resolved.dataCite = leads;
      }
    }
    const build = (computationOff?: 'sandbox_unavailable') =>
      launchRequest(
        task,
        instructions,
        id,
        {
          contractRevision: plan.contractRevision,
          selectedFieldKeys: plan.scouting.fields,
          // go-v2.46: from the server's plan, so a resumed or re-critiqued run gives the same hint.
          ...(plan.hint && { hint: plan.hint }),
          ...(['scout', 'quick_screen', 'target_resolution'].includes(task.profile.role)
            ? { selectedWorkTypeKeys: plan.scouting.workTypes }
            : {}),
          suppliedFindingIds,
        },
        computationOff ? { ...resolved, computationOff } : resolved
      );
    let request = await build();
    // #192: a solve that may compute first checks, with its own request, that this host can start the sandbox. A host
    // that cannot (one that refuses bubblewrap's user or network namespace) runs the solve without computation; the
    // sandbox is never bypassed. The choice is saved with the preparation, so a resume or retry keeps it.
    if (task.profile.role === 'solve' && task.profile.computation && executor.solveSandbox) {
      const sandbox = await executor.solveSandbox(request, AbortSignal.any([scope, options.interrupt]));
      if (!sandbox.available) {
        // A replacement solve's carried files are placed only in the sandbox's scratch: without it the session could
        // not reach the work it continues. It stops here, recoverable, as a solve that cannot prepare does.
        if (carriesFiles(instructions.context)) throw new ProviderError('unsupported_capability', sandbox.detail);
        sandboxDetail = sandbox.detail;
        request = await build('sandbox_unavailable');
      }
    }
    prepared = await executor.prepareLaunch(request, AbortSignal.any([scope, options.interrupt]));
  }
  // #192: said for a preparation resumed from disk or adopted from attempt 1 as well.
  if (prepared.request.task.launch.computationOff)
    emit({
      kind: 'computation',
      off: prepared.request.task.launch.computationOff,
      ...(sandboxDetail ? { detail: sandboxDetail } : {}),
    });
  // go-v2.14 (#93), display only: a scout's pinned source, also for a preparation resumed from disk or adopted from
  // attempt 1 (R4). The instructions are this task's own, already read into the private store; a read that fails
  // names nothing and changes nothing else.
  if (task.profile.role === 'scout') {
    const source = await transfer.json(task.instructions, taskInstructionsSchema, scope).then(
      (value) => scoutSource(value.context),
      () => null
    );
    if (source) emit({ kind: 'source', source });
  }
  // U2 (go-v2.35): a replacement solve carries the files its stopped session kept. They are placed in this
  // preparation before every dispatch attempt (whole, from the start), so a preparation resumed from disk has them too.
  if (task.profile.role === 'solve' && (execution.state === 'intent' || execution.state === 'authorized')) {
    const instructions = await transfer.json(task.instructions, taskInstructionsSchema, scope);
    await materializeCarried(
      transfer,
      executor,
      instructions.context,
      prepared.directory,
      AbortSignal.any([scope, options.interrupt])
    );
  }
  const input = Buffer.from(prepared.input);
  if (execution.state === 'intent') {
    emit({ kind: 'phase', phase: 'dispatching' });
    // Preparation (including a retained preparation) grants no permission to dispatch after Ctrl+C. The
    // interrupt is checked only between requests and never cancels one: a request cut off in flight would
    // stay journaled with its old lease and revision, and the service may already hold what it asked for.
    // A dispatch the service holds (the task names this execution, a lost reply included) is completed
    // rather than stopped: only a new dispatch is refused.
    const held = task.execution?.clientExecutionId === id;
    // Otherwise a dispatch, or an input registration the task still awaits, journaled under an earlier lease
    // was never applied: the task, read under this lease, shows neither. Replayed, its saved lease and
    // revision could only be refused, so it is settled and a new request is built. A late copy cannot apply
    // as well: each carries the task revision it was built for.
    if (!held) {
      const unapplied = [`dispatch:${id}`, ...(task.state === 'awaiting_input' ? [`register-input:${id}`] : [])];
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        for (const operation of value.operations)
          if (unapplied.includes(operation.label) && operation.state === 'pending') operation.state = 'rejected';
      });
    }
    const checkpoint = () => {
      scope.throwIfAborted();
      if (!held) options.interrupt.throwIfAborted();
    };
    checkpoint();
    if (task.state === 'awaiting_input') {
      const artifact = await transfer.upload(
        {
          label: `input:${id}`,
          taskId,
          purpose: 'input',
          scope: 'lease',
          mediaType: 'application/json',
          source: { bytes: input },
        },
        scope
      );
      checkpoint();
      await session.mutate(
        `register-input:${id}`,
        'registerInput',
        { taskId },
        async (key) => ({
          ...launchMutation(key),
          ...(await leaseFields(session, scope)),
          taskRevision: task.revision,
          artifact,
        }),
        scope
      );
      task = await session.task(taskId, scope);
    }
    // Attempt 2 arrives ready with attempt 1's accepted input; a dispatch always binds the accepted bytes.
    if (!task.input || task.input.artifact.sha256 !== prepared.inputSha256) throw new LaunchTaskError('input_mismatch');
    const accepted = task.input;
    const profileSha256 = await transportDigest(task.profile);
    // The last point a Ctrl+C stops a new dispatch; once its request is built and sent, it completes and its
    // receipt is journaled first.
    checkpoint();
    const dispatched = await session.mutate(
      `dispatch:${id}`,
      'dispatch',
      { taskId },
      async (key) => ({
        ...launchMutation(key),
        ...(await leaseFields(session, scope)),
        taskRevision: (await session.task(taskId, scope)).revision,
        inputId: accepted.id,
        clientExecutionId: id,
        profileSha256,
      }),
      scope
    );
    await journal((value) => {
      value.dispatch = dispatched.execution;
      value.state = 'authorized';
    }, id);
    execution = { ...execution, dispatch: dispatched.execution, state: 'authorized' };
  }
  const receipt = execution.dispatch!;
  const proof: DispatchProof = {
    kind: 'dispatch',
    executionId: receipt.executionId,
    dispatchId: receipt.dispatchId,
    clientExecutionId: id,
  };
  let outcome: LaunchExecutionOutcome | null;
  // Whether every session of this execution so far was started by this very call, under a lease it holds.
  // Only then may it start a repair turn: see `repairTurn`.
  let live = execution.state === 'authorized' && !options.unleased;
  if (execution.state === 'authorized') {
    // The physical request's input is registered and journaled before the provider sees it.
    const request = await transfer
      .upload(
        {
          label: `request:${id}:1`,
          taskId,
          purpose: 'input',
          scope: proof,
          mediaType: 'application/json',
          source: { bytes: input },
        },
        scope
      )
      .catch(async (error) => {
        if (!(error instanceof ForeignRequestInput)) throw error;
        const upload = (await session.entry()).uploads.find((value) => value.label === `request:${id}:1`)!;
        return upload.artifact!;
      });
    const upload = (await session.entry()).uploads.find((value) => value.label === `request:${id}:1`)!;
    // #59: the service registers a request input only once it is finalized. One this journal never asked to
    // finalize was finalized by another copy of this journal, which may have started the request: it is not
    // started again. That copy's receipt, where it is here, is its outcome; otherwise the task is held.
    const foreign = !(await session.entry()).operations.some((value) => value.label === `finalize:request:${id}:1`);
    const adopted = foreign ? await executor.recoverLaunch(prepared) : null;
    if (foreign && !adopted) throw new LaunchTaskError('no_receipt');
    await journal((value) => {
      if (!value.requests.length)
        value.requests.push({
          index: 1,
          kind: 'ordinary',
          file: upload.file,
          sha256: upload.sha256,
          byteLength: upload.byteLength,
          inputId: null,
          started: false,
        });
    }, id);
    const registered = await session.mutate(
      `request-input:${id}:1`,
      'registerRequestInput',
      { taskId },
      (key) => ({
        ...launchMutation(key),
        executionId: proof.executionId,
        dispatchId: proof.dispatchId,
        clientExecutionId: id,
        requestIndex: 1,
        kind: 'ordinary' as const,
        failedCheck: null,
        input: request,
      }),
      scope
    );
    if (adopted) {
      await journal((value) => {
        value.requests[0]!.inputId = registered.inputId;
        value.requests[0]!.started = true;
        value.state = 'started';
      }, id);
      outcome = adopted;
      live = false;
    } else {
      // A closed scope starts no provider (#57 R3d lets a running one finish; it does not start a new one).
      scope.throwIfAborted();
      // Even a lease-free recovery can start a provider. Check consent before marking the call started.
      options.beforeProviderStart?.();
      await journal((value) => {
        value.requests[0]!.inputId = registered.inputId;
        value.requests[0]!.started = true;
        value.state = 'started';
      }, id);
      // The start is journaled, so the adapter is always called and always leaves a receipt. A participant
      // who has already interrupted reaches it as an aborted signal, and so does a scope that closed during
      // that last write: it then starts nothing, and its definite receipt of a stop before the start is
      // delivered like any other (the service does not retry such a stop by itself).
      const authorityLost = scope.aborted && !options.interrupt.aborted;
      // Why nothing started is written beside the receipt before the adapter is called, so the delivery can
      // name it: a stop the participant did not ask for must not settle as their interrupt.
      if (authorityLost)
        await writeExclusive(prepared.directory, notStartedFile, JSON.stringify({ reason: 'authority_lost' })).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          }
        );
      const start = scope.aborted ? AbortSignal.abort(scope.reason) : options.interrupt;
      emit({ kind: 'phase', phase: 'running' });
      // From here the provider owns the wall clock: only the participant's interrupt reaches it.
      outcome = await executor.dispatchLaunch(prepared, start, async (event) => emit({ kind: 'provider', event }));
    }
  } else outcome = await executor.recoverLaunch(prepared);
  if (!outcome) throw new LaunchTaskError('no_receipt');
  const held = outcome;
  await journal((value) => {
    // The adapter's receipt is the retained output; the journal names it before anything is delivered.
    const state = held.state === 'returned' && !held.research ? 'interrupted' : held.state;
    if (value.state !== 'returned') value.state = state;
    if (state === 'returned') value.outputFile = outcomeFile;
    value.providerSessionId ??= held.identity.sessionId;
    if (!value.harness && held.harnessVersion)
      value.harness = { harness: value.provider === 'openai' ? 'codex' : 'claude', version: held.harnessVersion };
  }, id);
  // R1c: a refused output is corrected in a repair turn while the execution has corrections and time left.
  // Its request follows every request the first session issued (an API-key execution may have issued several).
  const sessions: Session[] = [{ prepared, outcome }];
  for (let index = await firstRepairIndex(session, id); ; index++) {
    const next = await repairTurn(options, task, proof, sessions, index, live, emit);
    if (!next) break;
    live &&= next.ran;
    sessions.push(next);
    const repaired = next.outcome;
    await journal((value) => {
      // An execution only moves forward: a repair that returned makes it returned; anything else leaves the
      // state its first session gave it.
      if (repaired.state === 'returned' && repaired.research && value.state !== 'returned') {
        value.state = 'returned';
        value.outputFile = outcomeFile;
      }
    }, id);
  }
  const last = sessions.at(-1)!;
  const limit = limitOf(task, last.outcome);
  if (limit) emit({ kind: 'limit', limit });
  emit({ kind: 'phase', phase: 'delivering' });
  return deliver(options, task, last.prepared, last.outcome, proof, receipt.inputId, sessions.slice(0, -1));
}
type Session = { prepared: LaunchPrepared; outcome: LaunchExecutionOutcome };
/** U1c/U1b: whether an outcome is a stop at the provider's usage limit, or a solve's session that ran to its deadline. */
function limitOf(task: LaunchTask, outcome: LaunchExecutionOutcome): 'usage' | 'time' | null {
  if (outcome.failure === 'allowance_exhausted') return 'usage';
  const elapsed = outcome.profile?.elapsedMs;
  return outcome.failure === 'timeout' &&
    task.profile.role === 'solve' &&
    elapsed != null &&
    elapsed >= task.profile.limits.deadlineMs
    ? 'time'
    : null;
}
/**
 * #110: sends one execution's private telemetry after its delivery. An API-key session's arguments are checked
 * against its local credential fingerprint; when that check cannot be loaded, no arguments are sent at all.
 */
async function sendTelemetry(
  session: LaunchSession,
  proof: DispatchProof,
  sessions: readonly LaunchPrepared[],
  credentials: readonly string[],
  signal: AbortSignal
) {
  const telemetrySessions: TelemetrySession[] = [];
  for (const value of sessions)
    telemetrySessions.push({
      directory: value.directory,
      // The session receipt is a credential too: no text naming it is ever uploaded (#110 R1).
      privateTexts: [...privateInputTexts(value.request), session.receipt, ...credentials],
      credential:
        value.request.task.model?.mode === 'api_key'
          ? await privateCredentialCheck(value.directory).catch(() => () => true)
          : null,
    });
  await sendExecutionTelemetry(
    (part) =>
      session.service.call(
        'recordTelemetry',
        { executionId: proof.executionId },
        {
          ...launchMutation(randomUUID()),
          dispatchId: proof.dispatchId,
          clientExecutionId: proof.clientExecutionId,
          part,
        },
        session.receipt,
        signal
      ),
    telemetrySessions
  );
}
/** The request index of an execution's first repair turn: after every request its first session issued. */
async function firstRepairIndex(session: LaunchSession, clientExecutionId: string): Promise<number> {
  const requests =
    (await session.entry()).executions.find((value) => value.clientExecutionId === clientExecutionId)?.requests ?? [];
  return requests.filter((request) => request.kind !== 'repair').length + 1;
}
/**
 * An API-key execution's requests after the first. CH sends each one, so each is granted its limits by the
 * contract (`nextRequestLimits`: the request count and its reserve, the tokens and tools left, the wall
 * clock) and its exact input is uploaded, journaled and registered before the provider sees it. A request
 * that is not granted, or whose registration fails, is never sent.
 *
 * Registration is bound to the dispatch, not to the lease: it is refused once a takeover has closed the
 * dispatch, and continues while a lease is only late, like the provider work itself (#57 R3d). The
 * participant's interrupt cancels it.
 */
/**
 * Settles whether the service counts a repair input whose registration this journal never saw completed,
 * without starting anything: from the saved acknowledgment, or from a replay of the same bytes, which the
 * service answers or refuses for good. True when the service holds it.
 *
 * #59: such an input's start is ambiguous. This journal writes a registration's id together with the decision
 * to start it, so a registration it holds without that id was acknowledged to some other copy of this journal,
 * whose provider may be running it, or to this one just before it stopped. It is not journaled here, so every
 * later recovery reaches the same answer, and what it follows is held until that original outcome is known.
 */
async function settleRepairRegistration(
  session: LaunchSession,
  taskId: string,
  clientExecutionId: string,
  index: number,
  signal: AbortSignal
): Promise<string | null> {
  const label = `request-input:${clientExecutionId}:${index}`;
  const saved = (await session.entry()).operations.findLast(
    (value) => value.label === label && value.state !== 'rejected'
  );
  if (!saved) return null;
  const inputId = await session
    .mutate(
      label,
      'registerRequestInput',
      { taskId },
      () => {
        throw new LaunchServiceError('INVALID_REQUEST');
      },
      signal
    )
    .then(
      (reply) => reply.inputId,
      (error) => {
        if (error instanceof LaunchServiceError && settlingRefusals.includes(error.code)) return null;
        throw error;
      }
    );
  return inputId;
}
/**
 * #59: a repair registered and never started by this journal, which also never declined it. Null when the
 * service holds no registration for it (nothing ran). Otherwise another copy of this journal may have started
 * it: its receipt in the repair's own execution directory, for exactly the registered bytes, is its outcome and
 * is journaled as started; without one it is 'held', and nothing it follows is delivered.
 */
async function unsettledRepair(
  options: LaunchTaskOptions,
  taskId: string,
  clientExecutionId: string,
  index: number
): Promise<Session | 'held' | null> {
  const { session, executor, scope } = options;
  const request = (await session.entry()).executions.find((value) => value.clientExecutionId === clientExecutionId)!
    .requests[index - 1]!;
  if (request.declined) return null;
  // An id written without a decision is an earlier client's settlement: what happened since is as unknown.
  const inputId = request.inputId ?? (await settleRepairRegistration(session, taskId, clientExecutionId, index, scope));
  if (!inputId) return null;
  const child = await loadPrepared(options.executionsRoot, repairExecutionId(clientExecutionId, index));
  if (!child || createHash('sha256').update(child.input).digest('hex') !== request.sha256) return 'held';
  const outcome = await executor.recoverLaunch(child);
  if (!outcome) return 'held';
  await session.journal.update(session.accountId, session.invocationId, (value) => {
    const item = value.executions.find((execution) => execution.clientExecutionId === clientExecutionId)?.requests[
      index - 1
    ];
    if (item && !item.started) Object.assign(item, { inputId, started: true });
  });
  return { prepared: child, outcome };
}
/**
 * Runs, or recovers, the repair turn that is request `index` of an execution (R1c). Returns null when no
 * repair is due: the last session's output was not refused, the role cannot be corrected without its tools,
 * the corrections or the wall clock are spent, or this command may not start anything any more.
 *
 * It follows the first request's order exactly: the request input is uploaded and registered, the start is
 * journaled, and only then does the provider see it. Once the start is journaled the adapter is always
 * called, so the request always has a receipt.
 */
async function repairTurn(
  options: LaunchTaskOptions,
  task: LaunchTask,
  proof: DispatchProof,
  sessions: readonly Session[],
  index: number,
  /** Whether every earlier session of the execution was started by this very call. */
  live: boolean,
  emit: (event: LaunchTaskEvent) => void
): Promise<(Session & { ran: boolean }) | null> {
  const { session, transfer, executor, scope } = options;
  const id = proof.clientExecutionId,
    childId = repairExecutionId(id, index);
  const mine = async () =>
    (await session.entry()).executions.find((value) => value.clientExecutionId === id)!.requests[index - 1];
  const update = (change: (request: LaunchExecution['requests'][number] | undefined, all: LaunchExecution) => void) =>
    session.journal.update(session.accountId, session.invocationId, (entry) => {
      const execution = entry.executions.find((value) => value.clientExecutionId === id);
      if (execution) change(execution.requests[index - 1], execution);
    });
  const recorded = await mine();
  if (recorded?.started) {
    const held = await loadPrepared(options.executionsRoot, childId);
    const outcome = held && (await executor.recoverLaunch(held));
    if (!held || !outcome) throw new LaunchTaskError('no_receipt');
    return { prepared: held, outcome, ran: false };
  }
  // A repair is only ever started by the call that started every session before it, the first one
  // included, under a lease it holds. A call that found the execution already run (a later command, a
  // second process) or that holds no lease (a reconciliation) starts none: the
  // dispatch may have been closed by a takeover since, the deadline was set then, the delivery may have
  // begun without it, and another process may be the one running it. Such a call only reads what is
  // there. A repair left unstarted has its registration settled, so that what is delivered states the
  // counts the service holds; the execution is then delivered as it stands.
  if (recorded) {
    // #59: a registration this journal never decided on is ambiguous; nothing it follows is delivered yet.
    const unsettled = await unsettledRepair(options, task.id, id, index);
    if (unsettled === 'held') throw new LaunchTaskError('no_receipt');
    return unsettled && { ...unsettled, ran: false };
  }
  if (!live) return null;
  const first = sessions[0]!,
    previous = sessions.at(-1)!;
  const issues = previous.outcome.launch?.issues ?? [];
  const profile = executionProfileSchema.parse(task.profile);
  // A computing solve's correction would need the files of its sandbox, which a session without tools does
  // not have. A solve with no sandbox (an API-key route, or #192 a host that could not start it) names no file and is
  // corrected like any output.
  if (modelRole(profile) === 'compact_solve' && !first.prepared.request.task.launch.computationOff) return null;
  // Only an output the contract refused, from a session that ended definitely, is corrected.
  if (
    previous.outcome.research ||
    previous.outcome.failure !== 'invalid_output' ||
    !issues.length ||
    !['returned', 'interrupted'].includes(previous.outcome.state)
  )
    return null;
  // The corrected output rests on what the first session retrieved: without that evidence there is nothing
  // a session without tools could make good.
  if (first.outcome.launch?.evidenced !== true) return null;
  const observation = combineObservations(
    task,
    await Promise.all(sessions.map((value) => launchObservation(task, value.prepared, value.outcome))),
    // Every request before this one: the first session may have issued several on an API-key route.
    { requests: index - 1, repairs: sessions.length - 1 }
  );
  // On an API-key route the token cap is hard: a repair is granted only against known usage, which is
  // every earlier request's reported output total (a partial or reasoning-only count is a lower bound).
  if (
    !usesNativeHarness(profile) &&
    (observation.accounting.enforcedJointTokens === null ||
      sessions.some((value) => (value.outcome.reportedUsage?.outputTokens ?? null) === null))
  )
    return null;
  const check = failedCheck(issues);
  // The contract decides: one allowance shared with the harness's own retries, and the wall clock.
  const limits = nextRequestLimits(
    profile,
    {
      requests: observation.requests,
      jointTokens: observation.accounting.enforcedJointTokens ?? 0,
      toolCalls: observation.toolCalls,
      searchCalls: observation.searchCalls,
      fetchCalls: observation.fetchCalls,
      elapsedMs: observation.elapsedMs,
      finalAnswerTurns: observation.finalAnswerTurns,
      repairTurns: observation.repairTurns,
      harnessRetries: observation.harnessRetries,
    },
    'repair',
    check
  );
  if (!limits) return null;
  // A closed scope or the participant's interrupt starts nothing new.
  if (scope.aborted || options.interrupt.aborted) return null;
  // The execution's deadline is a point on the wall clock, counted from its first session's start: the
  // time between sessions counts, and so does what preparing and registering this request takes. The
  // session is granted what is left less a reserve for those steps, and is not started at all if by then
  // its grant would end after that point.
  // The start is the one the adapter wrote down before the provider was launched. A receipt's end time is
  // stamped after its output was processed and would place the start too late.
  const firstStarted = await readPrivate(first.prepared.directory, 'dispatch.json', 4096).then(
    (text) => Date.parse(String((JSON.parse(text) as { startedAt?: unknown }).startedAt)),
    () => Number.NaN
  );
  if (!Number.isFinite(firstStarted)) return null;
  const deadlineAt = Math.min(Date.now() + limits.deadlineMs, firstStarted + profile.limits.deadlineMs);
  const granted = Math.floor(deadlineAt - Date.now() - repairSetupReserveMs);
  if (granted < repairMinimumMs) return null;
  const refused = await readPrivate(previous.prepared.directory, refusedOutputFile, providerLimits.returnedBytes).catch(
    () => null
  );
  if (
    profile.role === 'novelty' &&
    first.prepared.request.task.launch.priorLeads?.length &&
    issues.some((issue) => issue.rule === 'material_lead_source') &&
    leadRepairNeedsRetrieval(refused)
  )
    return null;
  let child: LaunchPrepared;
  try {
    child = await executor.prepareLaunch(
      repairRequest(
        launchRequestSchema.parse(first.prepared.request),
        index,
        refused,
        issues,
        profile.turns.repairs - observation.repairTurns - observation.harnessRetries - 1,
        granted,
        // An API-key repair is one request under the contract's limits for it (no tools).
        !usesNativeHarness(profile) ? requestAllowance(limits) : undefined
      ),
      AbortSignal.any([scope, options.interrupt])
    );
  } catch (error) {
    // A repair that cannot be prepared (its input would pass the adapter's bound, the harness is no
    // longer usable) is not this task's blocker: nothing was registered for it, and the refusal it would
    // have corrected is delivered as it stands.
    if (error instanceof ProviderError && !scope.aborted && !options.interrupt.aborted) return null;
    throw error;
  }
  const request = await transfer.upload(
    {
      label: `request:${id}:${index}`,
      taskId: task.id,
      purpose: 'input',
      scope: proof,
      mediaType: 'application/json',
      source: { bytes: Buffer.from(child.input) },
    },
    scope
  );
  const upload = (await session.entry()).uploads.find((value) => value.label === `request:${id}:${index}`)!;
  await update((recorded, execution) => {
    if (!recorded && execution.requests.length === index - 1)
      execution.requests.push({
        index,
        kind: 'repair',
        file: upload.file,
        sha256: upload.sha256,
        byteLength: upload.byteLength,
        inputId: null,
        started: false,
      });
  });
  const registered = await session
    .mutate(
      `request-input:${id}:${index}`,
      'registerRequestInput',
      { taskId: task.id },
      (key) => ({
        ...launchMutation(key),
        executionId: proof.executionId,
        dispatchId: proof.dispatchId,
        clientExecutionId: id,
        requestIndex: index,
        kind: 'repair' as const,
        failedCheck: check,
        input: request,
      }),
      scope
    )
    .catch((error) => {
      // The service refused the repair for good (the task settled or moved meanwhile). Nothing was registered
      // and nothing is started: the refusal it would have corrected is delivered as it stands, and the
      // service decides what that delivery is worth. A lost lease is this command's stop, as everywhere.
      if (error instanceof LaunchServiceError && settlingRefusals.includes(error.code) && error.code !== 'LEASE_LOST')
        return null;
      throw error;
    });
  if (!registered) return null;
  // A closed scope starts nothing: this journal declines the request it registered (#59).
  if (scope.aborted) {
    await update((recorded) => {
      if (recorded) Object.assign(recorded, { inputId: registered.inputId, declined: true as const });
    });
    scope.throwIfAborted();
  }
  // Too late to run inside the execution's deadline: the request stays registered and unstarted, the
  // service counts it, and the refusal is delivered.
  const late = Date.now() + granted > deadlineAt;
  // Nor does a participant who interrupted while the request was being registered get a session started
  // for them: the refusal they were shown is what is delivered, not a cancelled correction.
  const start = !late && !options.interrupt.aborted;
  await update((recorded) => {
    if (recorded) {
      recorded.inputId = registered.inputId;
      recorded.started = start;
      if (!start) recorded.declined = true;
    }
  });
  if (!start) return null;
  // As for the first request: a scope that closed during that last write starts nothing, and why is written
  // beside the receipt first, so the stop does not settle as the participant's interrupt.
  if (scope.aborted && !options.interrupt.aborted)
    await writeExclusive(child.directory, notStartedFile, JSON.stringify({ reason: 'authority_lost' })).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      }
    );
  emit({ kind: 'phase', phase: 'repairing' });
  const signal = scope.aborted ? AbortSignal.abort(scope.reason) : options.interrupt;
  const outcome = await executor.dispatchLaunch(child, signal, async (event) => emit({ kind: 'provider', event }));
  return { prepared: child, outcome, ran: true };
}
async function leaseFields(session: LaunchSession, signal: AbortSignal) {
  const authority = await session.authority(signal);
  return { workflowRevision: authority.workflowRevision, lease: authority.lease };
}
async function deliver(
  options: LaunchTaskOptions,
  task: LaunchTask,
  prepared: LaunchPrepared,
  outcome: LaunchExecutionOutcome,
  proof: DispatchProof,
  inputId: string,
  /** R1c: the sessions before the one whose outcome is delivered, when the execution ran repair turns. */
  earlier: readonly Session[] = []
): Promise<LaunchTaskResult> {
  // Show the local preflight cause before the service can refuse delivery.
  const diagnostic =
    outcome.state === 'rejected_before_execution'
      ? (outcome.detail ?? outcome.failure)
      : outcome.failure === 'unsupported_capability'
        ? outcome.detail
        : undefined;
  if (diagnostic) options.events?.({ kind: 'provider-diagnostic', detail: diagnostic });
  const { session, transfer, scope } = options;
  const id = proof.clientExecutionId,
    taskId = task.id;
  // Any request whose registration this journal never saw completed is settled first (a continuation of
  // an API-key execution cut off while it was being registered), so the counts are the service's.
  for (const request of (await session.entry()).executions.find((value) => value.clientExecutionId === id)!.requests)
    if (request.index > 1 && request.inputId === null) {
      const inputId = await settleRepairRegistration(session, taskId, id, request.index, scope);
      if (!inputId) continue;
      // #59: a repair is the one continuation another copy could have started; the callers above hold it.
      if (request.kind === 'repair') throw new LaunchTaskError('no_receipt');
      await session.journal.update(session.accountId, session.invocationId, (value) => {
        const item = value.executions.find((execution) => execution.clientExecutionId === id)?.requests[
          request.index - 1
        ];
        if (item) item.inputId = inputId;
      });
    }
  const registered = (await session.entry()).executions
    .find((value) => value.clientExecutionId === id)!
    .requests.filter((request) => request.inputId !== null);
  const issued = registered.length;
  // One observation for the whole execution: every session's counts, the last session's output. #67 H07: a
  // delivery record this journal already holds states it as it was first built (an earlier client version may have
  // estimated differently): the resumed delivery sends the same bytes, which the journal requires of a label.
  const observation =
    (await retainedObservation(session, transfer, id, scope)) ??
    combineObservations(
      task,
      await Promise.all(
        [...earlier, { prepared, outcome }].map((value) =>
          launchObservation(task, value.prepared, value.outcome, issued)
        )
      ),
      { requests: issued, repairs: registered.filter((request) => request.kind === 'repair').length }
    );
  // go-v2.69 (#193): the provider's explanation of a refusal goes only in the failure body, kept privately; the public
  // evidence keeps each refusal's category and whether the harness continued.
  const publicRefusals = (refusals: readonly LaunchRefusal[]) =>
    prepared.request.task.launch?.reportRefusal
      ? refusals.map(({ category, continued }) => ({ category, continued }))
      : refusals;
  const captures = (await recoverCaptures(options.executionsRoot, prepared)) ?? [];
  // The first session's requests start at 1; each repair is one request after all of those.
  const repairBase = await firstRepairIndex(session, id);
  const before = await Promise.all(
    earlier.map(async (value, at) => ({
      requestIndex: at === 0 ? 1 : repairBase + at - 1,
      state: value.outcome.state,
      failure: value.outcome.failure,
      terminalStatus: value.outcome.launch?.terminalStatus ?? null,
      outputCaptured: value.outcome.launch?.outputCaptured ?? false,
      validationIssues: value.outcome.launch?.issues ?? [],
      // #67 H01: a refusal of a session a repair turn followed stays on the record.
      ...(value.outcome.launch?.refusals ? { refusals: publicRefusals(value.outcome.launch.refusals) } : {}),
      captures: (await recoverCaptures(options.executionsRoot, value.prepared)) ?? [],
    }))
  );
  // Shape-only evidence. The raw harness stream stays in private local state: it names host paths and the
  // native account, and everything the service stores is public.
  const evidence = await transfer.uploadJson(
    {
      label: `evidence:${id}`,
      taskId,
      purpose: 'provider_evidence',
      scope: proof,
      value: {
        format: 'launch-execution-evidence-v1',
        clientExecutionId: id,
        state: outcome.state,
        failure: outcome.failure,
        terminalStatus: outcome.launch?.terminalStatus ?? null,
        outputCaptured: outcome.launch?.outputCaptured ?? false,
        normalizations: outcome.research?.applied ?? [],
        validationIssues: outcome.launch?.issues ?? [],
        // #57 R3a/R3c: what the adapter skipped or only observed, when it counted any.
        ...(outcome.launch?.unknownFrames ? { unknownFrames: outcome.launch.unknownFrames } : {}),
        ...(outcome.launch?.transportRetries ? { transportRetries: outcome.launch.transportRetries } : {}),
        // #67 H01: each response the provider's safeguards stopped: its category and explanation, and whether
        // the harness continued. The provider's fixed labels only, never refused content.
        ...(outcome.launch?.refusals ? { refusals: publicRefusals(outcome.launch.refusals) } : {}),
        captures,
        // The sessions a repair turn followed, by shape: what each ended with and what was wrong.
        ...(before.length ? { earlier: before } : {}),
      },
    },
    scope
  );
  const binding = {
    executionId: proof.executionId,
    clientExecutionId: id,
    dispatchAuditSha256: await transportBytesDigest(new TextEncoder().encode(proof.dispatchId)),
    inputId,
  };
  const request = (key: string, record: { id: string; sha256: string; byteLength: number }) => ({
    ...launchMutation(key),
    executionId: proof.executionId,
    dispatchId: proof.dispatchId,
    clientExecutionId: id,
    inputId,
    record,
  });
  // A solve's pre-attempt rating, once its answer and the observed checkpoint were brought together.
  let rated: { reason: PreAttemptReason | null; checkpoint: RatingCheckpoint | null } | null = null;
  // The same first computation session supplies the counts in combineObservations.
  const computationSession = [...earlier, { outcome }].find(({ outcome }) => outcome.profile?.computation)?.outcome
    .launch;
  const done = async (
    delivered: 'complete' | 'failure',
    response: { workflow: LaunchWorkflow; disposition: 'adopted' | 'evidence_only' },
    settlement: Settlement | null,
    issues: readonly ValidationIssue[]
  ): Promise<LaunchTaskResult> => {
    // Only an adopted stop changes scheduling: a late receipt kept as evidence never gates `resume`.
    const usageStop =
      delivered === 'failure' &&
      response.disposition === 'adopted' &&
      settlement?.state === 'failed' &&
      usageStopCauses.includes(settlement.cause ?? '')
        ? { resetsAt: outcome.launch?.usageResetsAt ?? null }
        : undefined;
    await session.journal.update(session.accountId, session.invocationId, (entry) => {
      const execution = entry.executions.find((value) => value.clientExecutionId === id);
      if (execution && execution.delivered !== 'complete') execution.delivered = delivered;
      if (execution && usageStop) execution.usageStop = usageStop;
    });
    // #110: private telemetry follows an accepted delivery, best-effort; it never changes the outcome.
    await sendTelemetry(
      session,
      proof,
      [...earlier.map((value) => value.prepared), prepared],
      options.credentials ?? [],
      scope
    );
    const refused = outcome.launch?.refusals?.at(-1);
    const captured = [...earlier.map((value) => value.outcome), outcome].some((value) => value.launch?.outputCaptured);
    return {
      ...(usageStop && { usageStop }),
      ...(delivered === 'failure' &&
        settlement?.cause === 'provider_refusal' && {
          refusal: { category: refused && !refused.continued ? refused.category : null },
        }),
      ...(delivered === 'failure' &&
        settlement?.state === 'failed' &&
        !captured &&
        modelRefused(outcome) && { modelRefused: true as const }),
      workflow: response.workflow,
      delivered,
      disposition: response.disposition,
      settlement,
      applied: delivered === 'complete' ? (outcome.research?.applied ?? []) : [],
      largestScratchFile: computationSession?.largestScratchFile,
      capacityStop: computationSession?.capacityStop ?? outcome.launch?.capacityStop,
      diagnosticStop: computationSession?.diagnosticStop ?? outcome.launch?.diagnosticStop,
      emptyCommandStop: computationSession?.emptyCommandStop ?? outcome.launch?.emptyCommandStop,
      preAttempt: delivered === 'complete' && rated ? (rated.reason ?? 'recorded') : null,
      issues,
      observation,
      ...(delivered === 'complete' && { knownResult: preparationKnownResult(outcome.research?.output) }),
    };
  };
  // A solve's produced files and command record are delivered whether or not it returned a valid answer.
  const solving = task.profile.role === 'solve' && task.runId !== null;
  let capture: SolveCapture | null = null,
    captureFailure: SolveCaptureError['reason'] | null = null,
    uploadedEvidence: readonly string[] = [];
  if (solving && outcome.profile?.providerSubmission !== 'not_submitted')
    try {
      capture = await captureSolve(
        transfer,
        prepared,
        outcome,
        proof,
        task.runId!,
        scope,
        options.executor.reserveSolveUpload?.bind(options.executor),
        citedEvidencePaths(outcome.research?.output)
      );
    } catch (error) {
      if (!(error instanceof SolveCaptureError)) throw error;
      captureFailure = error.reason;
      uploadedEvidence = error.evidenceArtifactIds;
    }
  const evidenceArtifactIds = [evidence.id, ...(capture?.evidenceArtifactIds ?? uploadedEvidence)];
  /**
   * go-v2.69 (#193): a refused execution's failure states the refusal on its public record: the category of the refusal
   * that stood and whether no response completed before it (no earlier session, nothing submitted). The provider's
   * request IDs and explanation travel only in the failure body, which the service keeps privately, so the record's
   * observation names no request ID. A Codex terminal must name its request, so a Codex refusal is not reported this way.
   */
  const refusalReport = (settlement: Settlement) => {
    if (
      !prepared.request.task.launch?.reportRefusal ||
      settlement.state !== 'failed' ||
      settlement.cause !== 'provider_refusal' ||
      observation.control?.terminal?.harness === 'codex'
    )
      return null;
    return providerRefusal([...earlier.map((value) => value.outcome), outcome], observation.submissions.accepted !== 0);
  };
  const fail = async (settlement: Settlement) => {
    const refusal = refusalReport(settlement);
    const record = await transfer.uploadJson(
      {
        label: `record:${id}:failure`,
        taskId,
        purpose: 'provider_evidence',
        scope: proof,
        value: failureRecordSchema.parse({
          ...binding,
          settlement,
          // A failure never states an output source: nothing was accepted as the output.
          observation: {
            ...observation,
            outputSource: null,
            // go-v2.69: a refusal's request IDs are named only in the failure body.
            ...(refusal && {
              providerRequestId: null,
              control: observation.control && {
                ...observation.control,
                terminal: observation.control.terminal && { ...observation.control.terminal, providerRequestId: null },
              },
            }),
          },
          evidenceArtifactIds,
          ...(refusal && { refusal: refusal.record }),
        }),
      },
      scope
    );
    const response = await session.mutate(
      `failure:${id}`,
      'failure',
      { taskId },
      (key) => ({ ...request(key, record), ...refusal?.body }),
      scope
    );
    return done('failure', response, settlement, settlement.validationIssues);
  };
  // R2c: an answer that arrived is delivered. A limit that was crossed as the harness finished stays on the
  // observation; it does not void a complete, valid output.
  const limitOnly = outcome.failure === 'timeout' || outcome.failure === 'computation_budget';
  // On an API-key route an answer the provider finished is likewise kept, when the required retrieval
  // evidence stands behind it. A response that completed (`returned`) keeps it whatever followed (a limit
  // found in its final usage, a stream that broke after the terminal frame), except what makes the
  // session not the one that was authorized, the participant's own stop, or a local record that cannot
  // be trusted. A response that ended without completing (`interrupted`) keeps a complete answer only when
  // it ended at a provider or request limit. `output_limit` there is the provider's cap on one request; an
  // answer too large to keep is never read as research at all.
  const apiKept =
    !usesNativeHarness(task.profile) &&
    outcome.launch?.evidenced === true &&
    !!outcome.failure &&
    (outcome.state === 'returned'
      ? // (`invalid_output` beside valid research is a fault in what followed the answer, a malformed
        // trailing frame; an answer the contract refuses, or one that carried the key, is not research.)
        !['model_rollback', 'unsupported_capability', 'cancelled', 'storage', 'refusal'].includes(outcome.failure)
      : outcome.state === 'interrupted' &&
        ['output_budget', 'output_limit', 'tool_limit', 'continuation_limit'].includes(outcome.failure));
  // The same holds for an output the harness gave up correcting but this client reads as valid after
  // normalization (R1a): the corrections it spent are counted, and the answer is not discarded.
  const refusedByHarness =
    outcome.failure === 'invalid_output' && outcome.launch?.terminalStatus === 'error_max_structured_output_retries';
  // `interrupted` is a definite end with a bound terminal frame, like `returned`; an uncertain execution
  // never completes from here.
  // A confirmed local stop is definite too: a limit that stopped the process after the answer was captured
  // does not discard the answer (P1).
  // (R6) So is an accepted submission, whatever the session did after the tool took it: a provider error
  // in a later request, a refused or missing final envelope, a lost connection, a process that simply
  // exited. The first accepted submission is the output. Only what makes the session itself not the one
  // that was authorized (another model, an ungranted capability), the participant's own stop, or a local
  // record that cannot be trusted still withholds it.
  const afterAcceptance =
    outcome.launch?.submitted === true &&
    !!outcome.failure &&
    !['model_rollback', 'unsupported_capability', 'cancelled', 'storage'].includes(outcome.failure);
  const research =
    ((outcome.state === 'returned' || outcome.state === 'interrupted') &&
      (!outcome.failure || limitOnly || refusedByHarness || afterAcceptance || apiKept)) ||
    completedSubmission(outcome) ||
    (confirmedLocalStop(outcome) && (limitOnly || afterAcceptance))
      ? outcome.research
      : null;
  const stop = { ...binding, evidenceArtifactIds: [evidence.id] };
  if (!research) {
    // The settlement is the last session's; whether the execution captured any provider output is a fact of
    // all its sessions (a repair that produced nothing follows a session that did).
    const captured = [...earlier.map((value) => value.outcome), outcome].some((value) => value.launch?.outputCaptured);
    const combined = outcome.launch ? { ...outcome, launch: { ...outcome.launch, outputCaptured: captured } } : outcome;
    const settlement = launchSettlement(combined, stop);
    // The provider was never started because this worker's authority ended first. That is a confirmed stop
    // with nothing captured and not the participant's interrupt, so the service may retry it once (R4).
    const authorityLost =
      outcome.state === 'rejected_before_execution' &&
      outcome.failure === 'cancelled' &&
      (await readPrivate(prepared.directory, notStartedFile, 1024).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        }
      ));
    // go-v2.55: the plan refused a preferred model (Mythos 5.2) before it answered. The cause tells the service to close
    // the attempt rather than retry the pinned model; the command records the model as unavailable.
    return fail(
      authorityLost
        ? { ...settlement, cause: 'authority_lost_before_start' }
        : modelUnavailable(settlement, combined, task.profile)
          ? { ...settlement, cause: 'model_unavailable' }
          : settlement
    );
  }
  let output: unknown = research.output;
  if (research.role === 'solve_preparation') {
    // go-v2.64: a known result that ends the run comes with no prompt, and nothing is uploaded for it.
    const text = (research.output as { preparedPrompt: string | null }).preparedPrompt;
    const prompt =
      text === null
        ? null
        : await transfer.upload(
            {
              label: `prepared-prompt:${id}`,
              taskId,
              purpose: 'research_output',
              scope: proof,
              mediaType: 'text/plain',
              source: { bytes: Buffer.from(text) },
            },
            scope
          );
    output = { ...research.output, preparedPrompt: prompt };
  }
  if (research.role === 'compact_solve' || research.role === 'inline_solve') {
    // The private capture could not be published: the answer stays retained locally and the task settles.
    if (!capture) return fail(withheldSettlement(outcome, stop, captureFailure ?? 'capture_missing'));
    const result =
      research.role === 'compact_solve'
        ? (research.output as { result: Record<string, unknown> }).result
        : research.output;
    output = { ...result, snapshotId: capture.snapshotId };
    // A receipt that states what the stream showed of the pre-attempt checkpoint decides whether the
    // answer keeps its rating. A receipt from before the checkpoint was looked for is delivered as it
    // was then: the answer untouched, the checkpoint stated as unobserved.
    // It is the first session's: the one that did the work.
    const seen = (earlier[0]?.outcome ?? outcome).launch?.preAttempt;
    if (seen !== undefined) {
      const reconciled = reconcilePreAttempt(
        output as { preAttempt: RatingCheckpoint['rating'] | null; preAttemptUnavailable: PreAttemptReason | null },
        seen
      );
      output = reconciled.output;
      rated = { reason: reconciled.reason, checkpoint: reconciled.checkpoint };
    }
    // Evidence paths and references are bound to what was actually captured, as the service binds them.
    const bound = taskOutputSchema.safeParse(output);
    // A continued solve may cite the findings and the artifacts it was given.
    const continued = task.continuation
      ? (await transfer.json(task.continuation, continuationSchema, scope)).inputs
      : { findingIds: [], artifactIds: [] };
    // go-v2.35 (U2): a resumed solve may also cite the files its stopped session kept, by their artifact ids.
    const carried =
      task.profile.role === 'solve'
        ? await carriedArtifactIds(
            transfer,
            (await transfer.json(task.instructions, taskInstructionsSchema, scope)).context,
            scope
          )
        : [];
    // Two carried paths may hold one artifact: the ids are given once each.
    const supplied = {
      findingIds: continued.findingIds,
      artifactIds: [...new Set([...continued.artifactIds, ...carried])],
    };
    if (
      !bound.success ||
      !checkOutputReferences(bound.data, {
        ...prepared.request.task.launch.context,
        snapshotId: capture.snapshotId,
        producedPaths: capture.producedPaths,
        findingIds: supplied.findingIds,
        artifactIds: supplied.artifactIds,
      })
    )
      return fail(
        launchSettlement(
          {
            ...outcome,
            failure: 'invalid_output',
            launch: { ...outcome.launch!, issues: [{ path: 'findings', rule: 'reference_binding' }] },
          },
          stop
        )
      );
  }
  const parsed = taskOutputSchema.parse(output);
  // Preserve old journaled bytes only when the chosen wire form still carries the same accepted output.
  // A standing-record incumbent's sourceId is required even when its value is null.
  const compactWire = withoutRevisionDefaults(parsed);
  const roundTrip = taskOutputSchema.safeParse(compactWire);
  const wireOutput = roundTrip.success && isDeepStrictEqual(roundTrip.data, parsed) ? compactWire : parsed;
  const outputArtifact = await transfer.uploadJson(
    {
      label: `output:${id}`,
      taskId,
      purpose: 'research_output',
      scope: proof,
      value: wireOutput,
    },
    scope
  );
  // The checkpoint the service compares with the answer's rating before it records one.
  const observed: { reason: PreAttemptReason | null; checkpoint: RatingCheckpoint | null } | null = rated;
  const checkpoint = observed?.checkpoint
    ? await transfer.uploadJson(
        { label: `checkpoint:${id}`, taskId, purpose: 'provider_evidence', scope: proof, value: observed.checkpoint },
        scope
      )
    : null;
  const completion = completionRecordSchema.parse({
    ...binding,
    output: parsed,
    outputArtifact,
    observation,
    evidenceArtifactIds,
    preAttemptObservation:
      parsed.kind !== 'solve'
        ? null
        : checkpoint
          ? { checkpointArtifactId: checkpoint.id, beforeFirstTool: true, reason: null }
          : { checkpointArtifactId: null, beforeFirstTool: false, reason: observed?.reason ?? 'missing' },
  });
  const record = await transfer.uploadJson(
    {
      label: `record:${id}:complete`,
      taskId,
      purpose: 'provider_evidence',
      scope: proof,
      value: { ...completion, output: wireOutput },
    },
    scope
  );
  try {
    const response = await session.mutate(
      `complete:${id}`,
      'complete',
      { taskId },
      (key) => request(key, record),
      scope
    );
    return done('complete', response, null, []);
  } catch (error) {
    // The service binds the output to stored state the client cannot see in full. A refusal there is a
    // contract failure of this output, and it settles like one instead of leaving the task dispatched.
    if (!(error instanceof LaunchServiceError) || error.code !== 'OUTPUT_INVALID') throw error;
    return fail(
      launchSettlement(
        {
          ...outcome,
          failure: 'invalid_output',
          launch: { ...outcome.launch!, issues: [{ path: '(root)', rule: 'reference_binding' }] },
        },
        // The same exit evidence as any other failure of this receipt.
        stop
      )
    );
  }
}

/**
 * K4: the snapshot artifacts a critique's task input cites as evidence: its findings' evidence artifacts, and the
 * witness files its standing-record result (beside `result` in the context) names by path.
 */
export function citedArtifacts(findings: unknown, standing: unknown, manifest: SnapshotManifest): Set<string> {
  const ids = new Set<string>();
  const record = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});
  const paths = record(standing).evidencePaths;
  if (Array.isArray(paths))
    for (const entry of manifest.entries) if (paths.includes(entry.relativePath)) ids.add(entry.artifact.id);
  if (!Array.isArray(findings)) return ids;
  for (const finding of findings) {
    const cited =
      finding && typeof finding === 'object'
        ? (finding as { evidenceArtifactIds?: unknown }).evidenceArtifactIds
        : null;
    if (Array.isArray(cited)) for (const id of cited) if (typeof id === 'string') ids.add(id);
  }
  return ids;
}
