// go-v2.82: solveModel also pins preparation and critique. The server assigns each refused step
// to the plan's fallback in the same run. The refusal history below applies only to older plans.
// #193 (go-v2.69): Opus 5.6 as a start's solve-only model. A `go` or `run` whose only route is a Claude subscription,
// on a plan this machine's probe found includes Opus 5.6, names it for the solve (`solveModel`); every other role runs
// the ordinary route (Mythos 5.2, or Fable 5.2). When Opus 5.6 declines the problem, the same target continues on the
// ordinary route (the fallback, on unless the participant turned it off in `setup`), and this machine keeps the refusal
// with the account: a later start of the same target version skips Opus 5.6 for 30 days. From go-v2.71 a start with a
// Claude subscription and Codex runs Opus 5.6 as the Claude lane beside Codex: a refusal ends only that lane, the run goes
// on with Codex, and nothing continues it. A refusal never excludes a
// problem for good, and someone else's refusal (the public record) never decides this participant's route.
import { supportsSolveOnlyLanes, supportsSolveOnlyRoutes, type startRouteSchema } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { probedModelNames, type StoredModelAccess } from './model-access.ts';
import { modelDisplayName } from './model-names.ts';
import { sanitizeTerminalText } from '../text.ts';

/** The solve-only model of go-v2.69's policy: the exact model ID a refusal kept here is keyed to. */
export const solveOnlyModel = 'claude-opus-5-6';
/** How long a refusal kept on this machine keeps a start of the same target version off the solve-only model. */
export const declinedSkipMs = 30 * 24 * 60 * 60 * 1000;
/** At most this many refusals are kept per account; the oldest goes first. */
export const solveRefusalLimit = 64;

/** The refusals of the solve-only model kept for one account, as this machine saw them. Private; never uploaded. */
export const storedSolveRefusalsSchema = z
  .array(
    z.strictObject({
      model: z.string().min(1).max(200),
      targetVersionId: z.string().min(1).max(200),
      /** The catalog number the target had then, for the line that names it (null when it had none). */
      targetNo: z.number().int().positive().nullable(),
      refusedAt: z.iso.datetime(),
    })
  )
  .max(solveRefusalLimit);
export type StoredSolveRefusals = z.infer<typeof storedSolveRefusalsSchema>;
export type SolveRefusalEntry = StoredSolveRefusals[number];

type Route = { readonly provider: string; readonly mode: string };
export type StartRoute = z.infer<typeof startRouteSchema>;

const probed = (access: StoredModelAccess | undefined, model: string) =>
  (access ?? []).some(
    (entry) =>
      entry.provider === 'anthropic' &&
      entry.mode === 'subscription' &&
      entry.model === model &&
      entry.access === 'available'
  );

/** Whether this machine's probe found that the account's Claude plan includes the solve-only model. */
export const solveOnlyOffered = (access: StoredModelAccess | undefined) => probed(access, solveOnlyModel);

type Revision = Parameters<typeof supportsSolveOnlyRoutes>[0];
/**
 * The routes a `go` or `run` start sends: the Claude subscription route names `solveModel` when this machine's probe
 * found the plan includes Opus 5.6 and either it is the start's only route (a session negotiated at go-v2.69 or later)
 * or (go-v2.71 or later) the start's other route is another provider's (Codex); otherwise they are sent as they are.
 */
export function solveOnlyRoutes(
  routes: readonly Route[],
  access: StoredModelAccess | undefined,
  sessionRevision: string | undefined
): StartRoute[] {
  const plain = routes.map(({ provider, mode }) => ({ provider, mode }));
  const claude = (route: Route) => route.provider === 'anthropic' && route.mode === 'subscription';
  const shape =
    routes.length === 1
      ? claude(routes[0]!) && supportsSolveOnlyRoutes(sessionRevision as Revision)
      : routes.length === 2 &&
        routes.filter(claude).length === 1 &&
        routes[0]!.provider !== routes[1]!.provider &&
        supportsSolveOnlyLanes(sessionRevision as Revision);
  if (!sessionRevision || !shape || !solveOnlyOffered(access)) return plain;
  return plain.map((route) => (claude(route) ? { ...route, solveModel: solveOnlyModel } : route));
}

/** Whether a start runs Opus 5.6 as one lane beside another provider's (go-v2.71): its refusal ends only that lane. */
export const solveOnlyLane = (routes: readonly Partial<StartRoute>[] | undefined) =>
  (routes ?? []).length === 2 && namesSolveOnly(routes);

/** Whether a start's routes name the solve-only model. */
export const namesSolveOnly = (routes: readonly Partial<StartRoute>[] | undefined) =>
  (routes ?? []).some((route) => route.solveModel === solveOnlyModel);

/** The same routes without the solve-only model. */
export const ordinaryRoutes = (routes: readonly StartRoute[]): StartRoute[] =>
  routes.map(({ provider, mode }) => ({ provider, mode }));

/** The refusal kept for this target version within the last 30 days, if any. */
export function declinedEarlier(
  stored: StoredSolveRefusals | undefined,
  targetVersionId: string | null | undefined,
  now = Date.now()
): SolveRefusalEntry | undefined {
  if (!targetVersionId) return undefined;
  return (stored ?? []).findLast(
    (entry) =>
      entry.model === solveOnlyModel &&
      entry.targetVersionId === targetVersionId &&
      now - Date.parse(entry.refusedAt) < declinedSkipMs
  );
}

/** Whether any refusal kept for the account may still skip the solve-only model (a target read is worth it). */
export const anyDeclined = (stored: StoredSolveRefusals | undefined, now = Date.now()) =>
  (stored ?? []).some((entry) => entry.model === solveOnlyModel && now - Date.parse(entry.refusedAt) < declinedSkipMs);

/** The kept list with `entry` in place of an earlier refusal of the same model and target version; expired ones go. */
export function withSolveRefusal(
  stored: StoredSolveRefusals | undefined,
  entry: SolveRefusalEntry,
  now = Date.now()
): StoredSolveRefusals {
  return [
    ...(stored ?? []).filter(
      (value) =>
        !(value.model === entry.model && value.targetVersionId === entry.targetVersionId) &&
        now - Date.parse(value.refusedAt) < declinedSkipMs
    ),
    entry,
  ].slice(-solveRefusalLimit);
}

/** The model the ordinary Claude route runs: Mythos 5.2 when this machine's probe found the plan has it, else Fable 5.2. */
export const ordinaryModelName = (access: StoredModelAccess | undefined) =>
  probed(access, 'claude-mythos-5-2') ? probedModelNames['claude-mythos-5-2']! : 'Fable 5.2';

const solveOnlyName = probedModelNames[solveOnlyModel]!;
const target = (targetNo: number | null) => (targetNo === null ? 'this problem' : `CH-${targetNo}`);
/** The provider's refusal categories in plain words; another is said as its key, and none is not said. */
const categoryWords: Readonly<Record<string, string>> = { cryptanalysis: 'cryptography-related math' };
const categoryText = (category: string | null) =>
  category === null
    ? ''
    : ` (${Object.hasOwn(categoryWords, category) ? categoryWords[category] : sanitizeTerminalText(category.replaceAll('_', ' '), { maxLength: 100 })})`;

/** The line a refused run ends with when the same target continues on the ordinary route at once. */
export const fallbackLine = (targetNo: number | null, category: string | null, model: string) =>
  `${solveOnlyName} declined ${target(targetNo)}${categoryText(category)}. Continuing on ${model}…`;

/** The line a start says when a refusal kept here sends the target to the ordinary route. */
export function declinedLine(entry: SolveRefusalEntry, targetNo: number | null, model: string): string {
  const day = new Date(entry.refusedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${solveOnlyName} declined ${target(targetNo ?? entry.targetNo)} on ${day} · running on ${model}`;
}

/** With the fallback turned off: how to run the declined target on the ordinary route (`run` is the command to type). */
export const declinedRunLine = (run: string, model: string) =>
  `Run ${run} to run it on ${model}, which uses about twice as much usage per token.`;

/** The fallback could not start or be admitted: what to type instead. */
export function fallbackFailedLine(
  reason: 'changed' | 'unavailable' | 'not_admitted',
  targetNo: number | null,
  run: string,
  model: string
): string {
  const why =
    reason === 'changed'
      ? `${target(targetNo)} or its earlier work changed after ${solveOnlyName} declined it`
      : reason === 'not_admitted'
        ? `the run on ${model} could not be admitted`
        : `the declined run can no longer be continued`;
  return `${target(targetNo)} did not continue on ${model}: ${why}. Run ${run} to start it on ${model}.`;
}

/** `setup`: the question about the fallback, and its help. */
export const fallbackQuestion = (model: string) =>
  `If ${solveOnlyName} declines a problem, continue on ${model}${model === 'Fable 5.2' ? '' : ' (or Fable 5.2)'}?`;
export const fallbackHelp =
  'Applies when Claude is your only provider. Mythos and Fable use about twice as much usage per token.';
/** `check`: the saved answer. */
export const fallbackCheckLine = (on: boolean, steps = false) =>
  steps
    ? `If ${solveOnlyName} declines a step, ${on ? 'continue on Fable 5.2' : 'pause this run'} (change it with setup)`
    : `If ${solveOnlyName} declines a problem (when Claude is your only provider): ${on ? 'continue on Mythos 5.2 or Fable 5.2' : 'stop and say so'} (change it with setup)`;
/** go-v2.71: Opus 5.6's lane declined the target; the run goes on with the other lane (`model`, its display name). */
/** Null: the other lane has already ended, so nothing is said to continue. */
export const laneDeclinedLine = (targetNo: number | null, category: string | null, model: string | null) =>
  `${solveOnlyName} declined ${target(targetNo)}${categoryText(category)}` +
  (model === null ? '' : ` · ${sanitizeTerminalText(model, { maxLength: 60 })} continues`);
/** The terminal says Mythos 5.2 where the website names the Fable family (`modelDisplayName`). */
export const claudeModelName = (modelId: string) =>
  probedModelNames[modelId] ?? sanitizeTerminalText(modelDisplayName(modelId), { maxLength: 60 });
/** `verify`: `declined` declined one step of a check, which goes on with `model` doing that step (both model IDs). */
export const stepDeclinedLine = (declined: string, step: string, category: string | null, model: string) =>
  `${claudeModelName(declined)} declined ${step}${categoryText(category)} · continuing on ${claudeModelName(model)}`;
/** The service offers no solve-only model now (the policy names none): the start goes on the ordinary route. */
export const solveOnlyUnofferedLine = (model: string) =>
  `${solveOnlyName} isn't offered for research right now, so this runs on ${model}.`;
