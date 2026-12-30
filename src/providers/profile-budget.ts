import { nativeComputationPlatforms, supportsNativeComputation } from './computation-platform.ts';
import {
  executionObservationSchema,
  compactSolveDeadlineMs,
  observedLimitFailures,
  provablyUncalled,
  type ExecutionProfile,
  type ProfileObservation,
  type ExecutionControl,
} from '@coldharvest/contracts/go-v1';
import { findPreAttempt, type PreAttemptSeen } from '../launch/checkpoint.ts';
import type { z } from 'zod';
import { hasSettledNativeControl } from './native-control.ts';
import { profileBinding } from '../service/profiles.ts';
import {
  ProviderError,
  providerLimits,
  type AnyResearch,
  type FailureKind,
  type LaunchBlock,
  type ModelPlan,
  type ExecutionOutcome,
} from './types.ts';
import { apiEquivalentEstimate } from './usage-estimate.ts';
import { ComputationRecorder } from './computation.ts';
import { commandAllowanceProfile, compactProfile } from './profile-format.ts';
import { unavailableLedgerObservation, type LedgerHarness } from './usage-ledger.ts';
import { RoundTripRecorder } from './round-trips.ts';
import { emptyCommand, SolverNotices, type NoticeCounts } from './solver-notices.ts';

export type ReportedUsage = z.infer<typeof executionObservationSchema>['usage'];
export type RetrievalKind = 'search' | 'fetch';
type ToolKind = RetrievalKind | 'internal';
export const unavailableUsage = (): ReportedUsage => ({
  inputTokens: null,
  outputTokens: null,
  cachedTokens: null,
  costMicrousd: null,
});

// go-v1.4 rejections must prove the whole observation uncalled, even for capability failures.
// Elapsed time alone (including a pre-submission deadline) is not evidence of provider work.
export function submissionOutcome<S extends AnyResearch>(outcome: ExecutionOutcome<S>): ExecutionOutcome<S> {
  if (outcome.profile?.control) {
    const settled = hasSettledNativeControl(outcome.profile, outcome.identity);
    if (settled) {
      const status = outcome.profile.control.terminal!.status;
      if (outcome.state === 'returned' && ['completed', 'success'].includes(status)) return outcome;
      return { ...outcome, state: 'interrupted', failure: outcome.failure ?? 'invalid_output' };
    }
    if (outcome.state === 'returned' || outcome.state === 'interrupted')
      return { ...outcome, state: 'unknown', failure: outcome.failure ?? 'unknown' };
  }
  if (!outcome.profile?.providerSubmission || outcome.state === 'returned') return outcome;
  const uncalled = provablyUncalled({
    observedModelId: outcome.identity.effectiveModel,
    providerRequestId: outcome.identity.requestId,
    providerSessionId: outcome.identity.sessionId,
    observedTools: outcome.observedTools,
    usage: outcome.reportedUsage ?? unavailableUsage(),
    profile: outcome.profile,
  });
  return { ...outcome, state: uncalled ? 'rejected_before_execution' : 'unknown' };
}
export const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? (value === 0 ? 0 : value) : null;

export function publicEffort(provider: ModelPlan['provider'], effort: string | null): string | null {
  const supported =
    provider === 'openai'
      ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
      : ['low', 'medium', 'high', 'xhigh', 'max'];
  return effort !== null && supported.includes(effort) ? effort : null;
}

export function requireNativePlan(plan: ModelPlan): void {
  const openai = plan.provider === 'openai';
  if (
    !plan.capabilities.includes('isolated_context') ||
    !plan.capabilities.includes('structured_output') ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(plan.modelId) ||
    !(
      openai
        ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
        : ['low', 'medium', 'high', 'xhigh', 'max']
    ).includes(plan.effort) ||
    (!openai && ['default', 'opus', 'sonnet', 'haiku', 'fable', 'opusplan'].includes(plan.modelId))
  )
    throw new ProviderError('unsupported_capability');
}

export function requireNativeProfile(profile: ExecutionProfile, launch = false): void {
  requireNativePlan(profile.model);
  if (
    profile.thinking !== 'provider_default' ||
    profile.limits.tokenEnforcement === 'provider_cap' ||
    // A go-v2 profile was validated against its own role ceilings (screens and resolvers up to three hours);
    // here only the adapter's absolute bound applies to it.
    profile.limits.deadlineMs >
      (launch || (compactProfile(profile) && profile.role === 'solve')
        ? compactSolveDeadlineMs
        : providerLimits.timeoutMs) ||
    // go-v2 observes the tool count on a subscription route (#57 R2), so no adapter ceiling applies to it.
    (!launch && profile.limits.maxToolCalls > providerLimits.toolCalls)
  )
    throw new ProviderError('unsupported_capability');
  const computation = profileComputation(profile);
  if (computation) {
    if (profile.role !== 'solve' || computation.mode !== 'native_sandbox' || computation.network !== 'denied')
      throw new ProviderError('unsupported_capability', 'sandboxed computation outside a native solve');
    if (!supportsNativeComputation())
      throw new ProviderError(
        'unsupported_capability',
        'native sandbox computation requires ' + nativeComputationPlatforms
      );
  }
}
// go-v1.3 profiles have no computation field; go-v1.4 profiles declare it, null when absent.
export function profileComputation(profile: ExecutionProfile) {
  return 'computation' in profile ? profile.computation : null;
}

// A native task owns one fresh, nonpersistent session. Repeated frames update the same
// observed call/cumulative usage; recovery reads the saved outcome and never restarts it.
export class ProfileBudget {
  readonly profile: ExecutionProfile;
  readonly startedAt: number;
  control: ExecutionControl | undefined;
  private finishedAt: number | null = null;
  readonly usage = unavailableUsage();
  tokenEstimate: number | null = null;
  private reasoning: number | null = null;
  private outputLowerBound = 0;
  private reasoningLowerBound = 0;
  private readonly knownUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  private accounting: ProfileObservation['outputAccounting'] = 'unavailable';
  private termination: ProfileObservation['termination'] = null;
  // go-v1.4 adapter evidence: whether a provider turn/request was submitted at all (#23 §1.3).
  providerSubmission: 'not_submitted' | 'submitted' | 'unknown' = 'not_submitted';
  // A computation solve's commands and its sandbox identity, once the sandbox is known.
  readonly computation: ComputationRecorder | null;
  sandbox: NonNullable<ProfileObservation['computation']>['sandbox'] | null = null;
  // Client #32: the native harness whose raw capture the private usage ledger replays (subscription mode only).
  readonly ledgerHarness: LedgerHarness | null;
  // Client #32 B04: live arrival times of tool calls and responses of a native computation solve (private record).
  readonly roundTrips: RoundTripRecorder | null;
  // go-v1.9 (#48): the aggregate provider-request ledger a native v6 receipt states with its control evidence.
  usageLedger: ProfileObservation['usageLedger'] | null = null;
  private readonly calls = new Map<string, { kind: ToolKind | null; failed: boolean | null; completed: boolean }>();
  // Native sandbox commands and input to a running command: their own budget kind, never tool calls.
  private readonly commands = new Map<string, { kind: 'command' | 'input'; completed: boolean }>();

  /**
   * go-v2 (#57 R2): on a subscription route only the wall clock, a command's wall time, the scratch size and a run
   * of commands that do nothing (#147) stop work. Every other count is observed: it is reported, the session is told
   * once, and the launch layer records the crossing.
   */
  readonly launch: LaunchBlock | null;
  /**
   * #147: what this session is told while it runs, and its count of commands that do nothing. Null for a request
   * without the mark (`launch.notices`): one prepared before it existed runs as it did.
   */
  readonly notices: SolverNotices | null;
  /** Commands that do nothing, started and not finished. */
  private readonly emptyCommands = new Set<string>();
  private toolStarted = false;
  private firstMessage: string | null = null;
  private checkpoint: PreAttemptSeen | null = null;
  constructor(
    profile: ExecutionProfile,
    startedAt = Date.now(),
    privateTexts: readonly string[] = [],
    launch: LaunchBlock | null = null
  ) {
    this.profile = profile;
    this.launch = launch;
    this.startedAt = startedAt;
    this.computation = profileComputation(profile) ? new ComputationRecorder(profile, privateTexts) : null;
    this.ledgerHarness =
      profile.model.mode === 'subscription' || launch?.submit
        ? profile.model.provider === 'openai'
          ? 'codex'
          : 'claude_code'
        : null;
    this.roundTrips = this.ledgerHarness && this.computation ? new RoundTripRecorder(this.ledgerHarness) : null;
    const computed = profileComputation(profile)?.limits;
    this.notices =
      this.observes && this.launch?.notices && this.launch.repair === undefined
        ? new SolverNotices({
            jointTokens: profile.limits.maxOutputTokens,
            toolCalls: profile.limits.maxToolCalls,
            searchCalls: profile.limits.maxSearchCalls,
            fetchCalls: profile.limits.maxFetchCalls,
            maxCommands: computed?.maxCommands ?? null,
            maxFiles: computed?.maxFiles ?? null,
          })
        : null;
  }

  get finished(): boolean {
    return this.finishedAt !== null;
  }
  finish(at = Date.now()): void {
    // One terminal observation must keep the same elapsed time during validation,
    // parsing, notification delivery and durable receipt persistence.
    this.finishedAt ??= at;
    this.notices?.close();
    this.computation?.stop(this.finishedAt);
  }

  /**
   * go-v2 solves: the pre-attempt checkpoint as the stream showed it. `undefined` when this execution does
   * not look for one; `null` when it looked and found none.
   */
  get preAttempt(): PreAttemptSeen | null | undefined {
    return this.watchesPreAttempt ? this.checkpoint : undefined;
  }
  private get watchesPreAttempt(): boolean {
    // A repair turn (R1c) corrects an answer after the work: nothing it states is a rating from before it.
    return (
      !this.launch?.repair &&
      (this.launch?.outputRole === 'compact_solve' || this.launch?.outputRole === 'inline_solve')
    );
  }
  /**
   * A piece of assistant text, in stream order with the tool starts; `message` is the provider's id of the
   * assistant message it belongs to. The first checkpoint found is the one observed. It was stated first
   * only if it is in the session's first assistant message with any text and no tool call of any kind
   * had started by then: a rating given after an argument or a computation is not one from before the
   * attempt, whichever tool or none produced that work. Both facts are fixed at that moment.
   */
  assistantText(text: string, message: string): void {
    if (!this.watchesPreAttempt || this.checkpoint || !text.trim()) return;
    this.firstMessage ??= message;
    const found = findPreAttempt(text);
    if (found) this.checkpoint = { rating: found.rating, first: !this.toolStarted && this.firstMessage === message };
  }

  /** `text`: the command as the model gave it; null for input to a running one, or when it cannot be read. */
  startCommand(id: string, kind: 'command' | 'input', text: string | null = null): void {
    const previous = this.commands.get(id);
    if (this.calls.has(id) || (previous && previous.kind !== kind)) throw new ProviderError('invalid_output');
    this.toolStarted = true;
    if (previous) return;
    this.commands.set(id, { kind, completed: false });
    if (kind === 'command' && text !== null && emptyCommand(text)) this.emptyCommands.add(id);
    else this.notices?.worked();
  }

  /** `succeeded`: whether the harness reported the command as one that ran and did not fail. */
  completeCommand(id: string, succeeded: boolean): void {
    const command = this.commands.get(id);
    if (!command) throw new ProviderError('invalid_output');
    command.completed = true;
    if (!this.emptyCommands.delete(id)) return;
    if (succeeded) this.notices?.emptied();
    else this.notices?.worked();
  }

  start(id: string, kind: ToolKind | null): void {
    if (this.commands.has(id)) throw new ProviderError('invalid_output');
    this.toolStarted = true;
    const previous = this.calls.get(id);
    if (previous) {
      if (previous.kind !== null && kind !== null && previous.kind !== kind) throw new ProviderError('invalid_output');
      previous.kind ??= kind;
    } else {
      this.calls.set(id, { kind, failed: null, completed: false });
      // An internal call says nothing by itself: Codex's `exec` wrapper can carry an empty command. A submission is
      // named by the adapter (`notices.worked`).
      if (kind !== 'internal') this.notices?.worked();
    }
  }
  /** Whether a run of commands that do nothing is what stopped this session. */
  get stoppedOnEmptyCommands(): boolean {
    return this.notices?.exhausted === true && this.termination === null;
  }
  private noticeCounts(): NoticeCounts {
    // As the observation counts them: the harness's own and the output calls are not research tools.
    const calls = [...this.calls.values()].filter((call) => call.kind !== 'internal');
    return {
      jointTokens: this.outputLowerBound,
      toolCalls: calls.length,
      searchCalls: calls.filter((call) => call.kind === 'search').length,
      fetchCalls: calls.filter((call) => call.kind === 'fetch').length,
      ...(this.computation ? { maxCommands: this.computation.commandCount, maxFiles: this.computation.liveFiles } : {}),
    };
  }

  complete(id: string, failed: boolean | null): void {
    const call = this.calls.get(id);
    if (!call) throw new ProviderError('invalid_output');
    if (failed !== null) {
      if (call.failed !== null && call.failed !== failed) throw new ProviderError('invalid_output');
      call.failed = failed;
    }
    call.completed = true;
  }

  totals(
    usage: ReportedUsage,
    reasoning: number | null,
    accounting: ProfileObservation['outputAccounting'],
    lowerBounds?: { outputTokens: number; reasoningTokens: number }
  ): void {
    // Keep consumption lower bounds for enforcement, but never publish an earlier
    // subtotal as a complete total when the latest aggregate is missing or regresses.
    for (const key of ['inputTokens', 'outputTokens', 'cachedTokens'] as const) {
      const value = usage[key];
      this.knownUsage[key] = Math.max(this.knownUsage[key], value ?? 0);
      if (key === 'outputTokens') this.knownUsage[key] = Math.max(this.knownUsage[key], lowerBounds?.outputTokens ?? 0);
      this.usage[key] = value !== null && value >= this.knownUsage[key] ? value : null;
    }
    if (accounting !== 'unavailable') this.accounting = accounting;
    // A partially reported aggregate still proves consumption. These internal lower
    // bounds can stop work, but must never be published as measured totals.
    this.outputLowerBound = Math.max(this.outputLowerBound, usage.outputTokens ?? 0, lowerBounds?.outputTokens ?? 0);
    this.reasoningLowerBound = Math.max(this.reasoningLowerBound, reasoning ?? 0, lowerBounds?.reasoningTokens ?? 0);
    this.reasoning = reasoning !== null && reasoning >= this.reasoningLowerBound ? reasoning : null;
  }

  snapshot(effort: string | null, thinking: ProfileObservation['effective']['thinking'] = null): ProfileObservation {
    const calls = [...this.calls.values()];
    const unknownAction = calls.some((call) => call.kind === null);
    const count = (kind: RetrievalKind, failed = false) =>
      // go-v2 observes these counts: the calls already classified are a known lower bound, and one
      // unclassified call must not erase them or the crossings they show.
      !this.launch && (unknownAction || (failed && calls.some((call) => call.kind === kind && call.failed === null)))
        ? null
        : calls.filter((call) => call.kind === kind && (!failed || call.failed)).length;
    const retrieval = {
      searchCalls: count('search'),
      fetchCalls: count('fetch'),
      failedSearchCalls: count('search', true),
      failedFetchCalls: count('fetch', true),
    };
    return {
      profileSha256: this.launch?.profileSha256 ?? profileBinding({ profile: this.profile }).profileSha256!,
      ...(compactProfile(this.profile) && this.control ? { control: this.control } : {}),
      // go-v1.9: a native v6 receipt states its accounting together with its control evidence (unavailable when nothing
      // was submitted or nothing could be read back); no older format or route carries it.
      ...(commandAllowanceProfile(this.profile) && this.ledgerHarness && this.control
        ? {
            usageLedger:
              this.providerSubmission === 'not_submitted' || !this.usageLedger
                ? unavailableLedgerObservation(this.ledgerHarness)
                : this.usageLedger,
          }
        : {}),
      role: this.profile.role,
      provider: this.profile.model.provider,
      mode: this.profile.model.mode,
      requested: {
        modelId: this.profile.model.modelId,
        effort: this.profile.model.effort,
        thinking: this.profile.thinking,
      },
      // Unexpected provider metadata stays in the private capture/identity only.
      effective: { effort: publicEffort(this.profile.model.provider, effort), thinking },
      elapsedMs: Math.max(0, (this.finishedAt ?? Date.now()) - this.startedAt),
      // go-v2 counts research tools: the harness's own answer and end-of-turn calls are not among them.
      toolCalls: this.launch ? calls.filter((call) => call.kind !== 'internal').length : calls.length,
      retrieval,
      reasoningTokens: this.reasoning,
      outputAccounting: this.accounting,
      termination: this.termination,
      // An unsubmitted go-v1.4 attempt has no cost estimate, even a zero-tool placeholder.
      estimate:
        'computation' in this.profile && this.providerSubmission === 'not_submitted'
          ? null
          : apiEquivalentEstimate(
              this.profile,
              this.tokenEstimate,
              retrieval,
              this.launch?.outputRole === 'verify_review' ||
                this.launch?.outputRole === 'verify_backtranslate' ||
                this.launch?.outputRole === 'verify_backjudge' ||
                this.launch?.outputRole === 'publish'
            ),
      // go-v1.3 observations keep their frozen shape; go-v1.4 receipts state submission.
      ...('computation' in this.profile ? { providerSubmission: this.providerSubmission } : {}),
      ...(this.computation && this.sandbox
        ? {
            computation: {
              mode: 'native_sandbox' as const,
              sandbox: this.sandbox,
              // Observation covers commands and writable trees; yielded sessions disclose the timing gap.
              enforcement: {
                commands: 'observed' as const,
                commandWallTime: this.computation.wallTimeEnforcement,
                scratchBytes: 'observed' as const,
                outputBytes: 'observed' as const,
                files: 'observed' as const,
              },
              ...this.computation.counters(),
              budget:
                this.termination === 'computation_budget'
                  ? this.observes
                    ? this.computation.hardBudget
                    : this.computation.budget
                  : null,
            },
          }
        : {}),
    };
  }

  /** Whether this execution observes its counts instead of stopping on them. */
  get observes(): boolean {
    return this.launch !== null && (this.profile.model.mode === 'subscription' || this.launch.submit === true);
  }
  check(): FailureKind | null {
    if (this.observes) {
      this.computation?.check();
      this.notices?.observe(this.noticeCounts());
      if (this.computation?.hardBudget) this.termination ??= 'computation_budget';
      else if ((this.finishedAt ?? Date.now()) - this.startedAt > this.profile.limits.deadlineMs)
        this.termination ??= 'task_timeout';
      // Like a stop for capacity, this is the client's own: a contract termination names a limit that was crossed.
      if (this.stoppedOnEmptyCommands) return 'computation_budget';
      return this.termination === 'task_timeout'
        ? 'timeout'
        : this.termination === 'tool_budget'
          ? 'tool_limit'
          : this.termination;
    }
    if (this.computation?.check()) this.termination ??= 'computation_budget';
    const calls = [...this.calls.values()];
    if (
      calls.some((call) => call.completed && call.kind === null) &&
      (this.profile.limits.maxSearchCalls !== null || this.profile.limits.maxFetchCalls !== null)
    )
      this.termination ??= 'unsupported_capability';
    this.termination ??=
      observedLimitFailures(
        this.profile,
        {
          ...this.snapshot(null),
          reasoningTokens: this.reasoningLowerBound,
          // Pending unclassified calls cannot hide a known split-limit overrun.
          retrieval: {
            searchCalls: calls.filter((call) => call.kind === 'search').length,
            fetchCalls: calls.filter((call) => call.kind === 'fetch').length,
            failedSearchCalls: calls.filter((call) => call.kind === 'search' && call.failed).length,
            failedFetchCalls: calls.filter((call) => call.kind === 'fetch' && call.failed).length,
          },
        },
        this.outputLowerBound
      ).find((reason) => reason !== 'computation_budget') ?? null;
    // A computation stop names its own observed limit (a later reported breach cannot rename it).
    return this.termination === 'tool_budget'
      ? 'tool_limit'
      : this.termination === 'task_timeout'
        ? 'timeout'
        : this.termination;
  }

  hasBudgetFailure(): boolean {
    if (this.observes) return this.termination === 'task_timeout' || this.termination === 'computation_budget';
    // Receipt state must consider every observed breach, even when an earlier
    // capability failure remains the primary termination reason.
    return observedLimitFailures(this.profile, this.snapshot(null), this.usage.outputTokens).some(
      (reason) => reason !== 'unsupported_capability'
    );
  }

  // Keep the stop time through readiness cleanup and the adapter's final handoff.
  watchReadinessInterrupt(signal: AbortSignal, deadline: number): () => void {
    const onAbort = () => {
      const at = Date.now();
      if (at < deadline) this.finish(at);
    };
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  }

  checkDispatchDeadline(deadline: number): void {
    if ((this.finishedAt ?? Date.now()) >= deadline) {
      this.stopped('timeout', true);
      throw new ProviderError('timeout');
    }
  }

  // Readiness jobs drain before returning. Record the first abort's cause and
  // preserve any independent capability or teardown error established by the job.
  async checkReadiness(
    signal: AbortSignal,
    deadline: number,
    check: (signal: AbortSignal) => Promise<void>
  ): Promise<void> {
    // On a participant interrupt the unsubmitted task stops consuming its wall
    // allowance immediately. Draining its readiness process can take longer.
    const finishCancelled = () => this.finish(Math.min(Date.now(), deadline));
    this.checkDispatchDeadline(deadline);
    const remaining = Math.max(0, deadline - Date.now());
    const expired = new ProviderError('timeout', null, deadline);
    if (signal.aborted) {
      finishCancelled();
      throw new ProviderError('cancelled');
    }
    const clock = new AbortController();
    const readiness = AbortSignal.any([signal, clock.signal]);
    let deadlineWon = false;
    const onAbort = () => {
      deadlineWon = readiness.reason === expired || (this.finishedAt ?? Date.now()) >= deadline;
      if (!deadlineWon) finishCancelled();
    };
    readiness.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => clock.abort(expired), remaining);
    try {
      await check(readiness);
      readiness.throwIfAborted();
    } catch (error) {
      if (
        readiness.aborted &&
        (error === readiness.reason || (error instanceof ProviderError && error.kind === 'cancelled'))
      ) {
        if (!deadlineWon) throw new ProviderError('cancelled');
        this.stopped('timeout', true);
        throw expired;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      readiness.removeEventListener('abort', onAbort);
    }
  }

  stopped(failure: FailureKind | null, taskDeadlineExpired = false): void {
    // An observed count never becomes a termination; a hard computation stop was recorded by `check`.
    if (this.observes && failure !== 'unsupported_capability' && !(failure === 'timeout' && taskDeadlineExpired))
      return;
    const termination =
      failure === 'tool_limit'
        ? 'tool_budget'
        : failure === 'timeout' && taskDeadlineExpired
          ? 'task_timeout'
          : failure === 'output_budget' ||
              failure === 'reasoning_budget' ||
              failure === 'unsupported_capability' ||
              (failure === 'computation_budget' && this.computation?.budget)
            ? failure
            : null;
    this.termination ??= termination;
  }
}
