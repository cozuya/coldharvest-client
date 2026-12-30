// go-v2.55: which preferred models the participant's plan can use. The client probes them with one small subscription
// task at `setup` and `check`, keeps what it found with the account, and sends it with every start and run preview, so
// the service stages a preferred model (Mythos 5.2) only for a plan that has it, and the fallback (Fable 5.2) otherwise.
import { supportsModelAccess, type ExecutionProfile, type NoveltyLane } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import type { LaunchExecutionOutcome } from '../providers/types.ts';
import type { CheckRoute } from './route-check.ts';

/**
 * The models this client probes on a Claude subscription: Mythos 5.2, the preferred frontier route (go-v2.55), and
 * #193's Opus 5.6, each at the same small cost.
 */
export const probedModels = [
  { provider: 'anthropic', mode: 'subscription', model: 'claude-mythos-5-2' },
  { provider: 'anthropic', mode: 'subscription', model: 'claude-opus-5-6' },
] as const;
export type ProbedModel = (typeof probedModels)[number];
export const probedModelNames: Readonly<Record<string, string>> = {
  'claude-mythos-5-2': 'Mythos 5.2',
  'claude-opus-5-6': 'Opus 5.6',
};
/**
 * go-v2.55: the probed models whose refusal by the plan closes the attempt (`model_unavailable`), after which the
 * service stages its fallback, Fable 5.2. Only Mythos 5.2: the end line and the fallback are both about it.
 */
const closesUnavailable: ReadonlySet<string> = new Set(['claude-mythos-5-2']);

/** What a probe found, kept with the account. An inconclusive probe keeps nothing (and replaces nothing). */
export const storedModelAccessSchema = z
  .array(
    z.strictObject({
      provider: z.string().min(1).max(100),
      mode: z.string().min(1).max(100),
      model: z.string().min(1).max(200),
      access: z.enum(['available', 'unavailable']),
      probedAt: z.iso.datetime(),
    })
  )
  .max(8);
export type StoredModelAccess = z.infer<typeof storedModelAccessSchema>;
export type ModelAccessEntry = StoredModelAccess[number];

const sameModel = (a: { provider: string; mode: string; model: string }, b: typeof a) =>
  a.provider === b.provider && a.mode === b.mode && a.model === b.model;

/** The stored list with `entry` in place of an earlier result for its model; a newer one already kept stays. */
export const withModelAccess = (stored: StoredModelAccess | undefined, entry: ModelAccessEntry): StoredModelAccess =>
  (stored ?? []).some((value) => sameModel(value, entry) && Date.parse(value.probedAt) > Date.parse(entry.probedAt))
    ? [...(stored ?? [])]
    : [...(stored ?? []).filter((value) => !sameModel(value, entry)), entry];

/**
 * The `modelAccess` field of a start or preview body: every stored result for a model this client probes, only for a
 * session negotiated at go-v2.55 or later (an older session's service would refuse the field). Absent when there is
 * nothing to say, so the service stages its fallback.
 */
export function modelAccessBody(
  stored: StoredModelAccess | undefined,
  sessionRevision: string | undefined
): { modelAccess?: { provider: string; mode: string; model: string; access: 'available' | 'unavailable' }[] } {
  if (!sessionRevision || !supportsModelAccess(sessionRevision as Parameters<typeof supportsModelAccess>[0])) return {};
  const entries = (stored ?? [])
    .filter((entry) => probedModels.some((model) => sameModel(model, entry)))
    .map(({ provider, mode, model, access }) => ({ provider, mode, model, access }));
  return entries.length ? { modelAccess: entries } : {};
}

/** The probed model an execution profile runs, if it is one. */
export const probedModelOf = (profile: Pick<ExecutionProfile, 'model'>): ProbedModel | null =>
  probedModels.find(
    (model) =>
      model.provider === profile.model.provider &&
      model.mode === profile.model.mode &&
      model.model === profile.model.modelId
  ) ?? null;

/**
 * Whether an outcome is the provider refusing the model itself: the harness's typed `model_not_found` before any
 * model frame. Only that clear answer reads as `unavailable`; any other failure says nothing about the plan.
 */
export const modelRefused = (outcome: Pick<LaunchExecutionOutcome, 'failure' | 'detail' | 'launch'>): boolean =>
  outcome.failure === 'unsupported_capability' &&
  /\bmodel_not_found\b/u.test(outcome.detail ?? '') &&
  outcome.launch?.outputCaptured !== true;

/**
 * Whether a failed execution was the plan refusing the preferred model it ran: its settlement then carries the cause
 * `model_unavailable`, so the service closes the attempt instead of retrying the pinned model.
 */
export const modelUnavailable = (
  settlement: { readonly state: string },
  outcome: Pick<LaunchExecutionOutcome, 'failure' | 'detail' | 'launch'>,
  profile: Pick<ExecutionProfile, 'model'>
) =>
  settlement.state === 'failed' && modelRefused(outcome) && closesUnavailable.has(probedModelOf(profile)?.model ?? '');

/**
 * #179 W8h: Claude Code's own words, on its standard error, refusing the effort argument it was given: an argument
 * parser's error line (`error: …`) that calls the value invalid and names `--effort` and that value, quoted. Only such
 * words show that a harness which exited before it started a session refused the argument; an exit without them may
 * have followed a provider request.
 */
export const effortArgumentRefused = (stderr: string, effort: string): boolean =>
  stderr.split('\n').some(
    (line) =>
      /^error:/u.test(line.trim()) &&
      /\binvalid\b/iu.test(line) &&
      line.includes('--effort') &&
      // The refused value is quoted, as argument parsers print it; a list of allowed values is not.
      new RegExp(`(['"\`])${effort.replaceAll(/[^a-z]/gu, '')}\\1`, 'u').test(line)
  );

/**
 * #179 W8h: whether Claude Code refused a setting of the access probe's own (its low effort) before the model answered,
 * on affirmative evidence: it exited before it started a session saying it refused the effort argument
 * (`effortArgumentRefused`, from its standard error), or the session began at another effort than the one asked for
 * the model asked for. It says nothing about the plan: the probe is run once more at its lane's own effort, and never
 * read as unavailable. A request the provider refused is not such evidence (a typed `model_not_found` can arrive
 * without its code), so it stays what it was.
 */
export function settingRefused(
  outcome: Pick<LaunchExecutionOutcome, 'failure' | 'detail' | 'launch' | 'research' | 'identity'>,
  stderr = ''
): boolean {
  if (outcome.failure === null || outcome.research !== null || modelRefused(outcome)) return false;
  const { requestedModel, requestedEffort, effectiveModel, effectiveEffort, sessionId } = outcome.identity;
  // The adapter ends the session at the init frame that named the other effort; frames the harness wrote meanwhile
  // do not change why.
  if (outcome.failure === 'model_rollback')
    return (
      effectiveEffort !== null &&
      effectiveEffort !== requestedEffort &&
      (effectiveModel === null || effectiveModel === requestedModel)
    );
  // A refused argument comes before a model frame, which is the model answering (R4).
  if (outcome.launch?.outputCaptured === true) return false;
  return (
    outcome.failure === 'transport' &&
    sessionId === null &&
    effectiveEffort === null &&
    effortArgumentRefused(stderr, requestedEffort)
  );
}

/** What a probe's outcome says: the model answered (available), refused (unavailable), or nothing clear (null). */
export function probeVerdict(
  outcome: Pick<LaunchExecutionOutcome, 'failure' | 'detail' | 'launch' | 'research'> | null
): 'available' | 'unavailable' | null {
  if (!outcome) return null;
  if (modelRefused(outcome)) return 'unavailable';
  // Another model answered in its place: nothing is known about the probed one.
  if (outcome.failure === 'model_rollback') return null;
  return outcome.launch?.outputCaptured === true || outcome.research !== null ? 'available' : null;
}

/** #179: the effort a probe runs at, the lowest every launch provider's adapter accepts (`roleEffortValues`). */
export const probeEffort = 'low';

/**
 * The probe's task for a model: an access probe (`CheckRoute.access`) on an offered subscription lane of the same
 * provider and mode, with the probed model in its place at `probeEffort`, and the lane's own effort to run at once
 * more if the harness refuses that one (`settingRefused`). Null when no such lane is offered.
 */
export function probeRoute(model: ProbedModel, lanes: readonly NoveltyLane[]): CheckRoute | null {
  const lane = lanes.find(
    ({ profile }) => profile.model.provider === model.provider && profile.model.mode === model.mode
  );
  if (!lane) return null;
  const profile = { ...lane.profile, model: { ...lane.profile.model, modelId: model.model, effort: probeEffort } };
  return {
    provider: model.provider,
    modelId: model.model,
    effort: probeEffort,
    role: lane.outputRole,
    profile,
    access: true,
    ...(lane.profile.model.effort !== probeEffort ? { laneEffort: lane.profile.model.effort } : {}),
  };
}

/**
 * #179: what an earlier probe found for this model when it found the model in the plan, kept with the account on this
 * machine. A probe is not run again while it stands: a run the plan refused replaces it (`recordModelAccess`), and a
 * changed pinned model has no entry. Null otherwise (nothing kept, or the model was not in the plan then).
 */
export const knownAvailable = (stored: StoredModelAccess | undefined, model: ProbedModel): ModelAccessEntry | null =>
  stored?.find((entry) => sameModel(entry, model) && entry.access === 'available') ?? null;

/** 0.1.34: whether this machine has no answer at all about a model, so a start asks once itself. */
export const neverProbed = (stored: StoredModelAccess | undefined, model: ProbedModel): boolean =>
  !stored?.some((entry) => sameModel(entry, model));

/**
 * What a probe found, in the participant's words. Mythos 5.2 says what new runs start on; #193's Opus 5.6 only says
 * whether the plan has it.
 */
export function accessLine(model: string, access: 'available' | 'unavailable'): string {
  const label = probedModelNames[model] ?? model;
  if (!closesUnavailable.has(model))
    return access === 'available'
      ? `Your Claude plan includes ${label}`
      : `Your Claude plan doesn't include ${label} right now`;
  return access === 'available'
    ? `Your Claude plan includes ${label}; new runs can use it`
    : `Your Claude plan doesn't include ${label} right now; new runs start on Fable 5.2`;
}

/** go-v2.55: the participant's words when a run's model was refused by their plan. */
export const modelUnavailableLine = (model: string) =>
  `Your Claude plan can't use ${probedModelNames[model] ?? model} right now; run the same command again to start on Fable 5.2.`;
