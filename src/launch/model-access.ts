// go-v2.55: which preferred models the participant's plan can use. The client probes them with one small subscription
// task at `setup` and `check`, keeps what it found with the account, and sends it with every start and run preview, so
// the service stages a preferred model (Mythos 5.2) only for a plan that has it, and the fallback (Fable 5.2) otherwise.
import { supportsModelAccess, type ExecutionProfile, type NoveltyLane } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import type { LaunchExecutionOutcome } from '../providers/types.ts';
import type { CheckRoute } from './route-check.ts';

/** The preferred models this client can probe: today, Mythos 5.2 on a Claude subscription. */
export const probedModels = [{ provider: 'anthropic', mode: 'subscription', model: 'claude-mythos-5-2' }] as const;
export type ProbedModel = (typeof probedModels)[number];
export const probedModelNames: Readonly<Record<string, string>> = { 'claude-mythos-5-2': 'Mythos 5.2' };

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
) => settlement.state === 'failed' && modelRefused(outcome) && probedModelOf(profile) !== null;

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
 * provider and mode, with the probed model in its place at `probeEffort`. Null when no such lane is offered.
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
  };
}

/**
 * #179: what an earlier probe found for this model when it found the model in the plan, kept with the account on this
 * machine. A probe is not run again while it stands: a run the plan refused replaces it (`recordModelAccess`), and a
 * changed pinned model has no entry. Null otherwise (nothing kept, or the model was not in the plan then).
 */
export const knownAvailable = (stored: StoredModelAccess | undefined, model: ProbedModel): ModelAccessEntry | null =>
  stored?.find((entry) => sameModel(entry, model) && entry.access === 'available') ?? null;

/** go-v2.55: the participant's words when a run's model was refused by their plan. */
export const modelUnavailableLine = (model: string) =>
  `Your Claude plan can't use ${probedModelNames[model] ?? model} right now; run the same command again to start on Fable 5.2.`;
