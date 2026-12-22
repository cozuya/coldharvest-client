// #193 for `ch verify` (go-v2.74): a policy may name Opus 5.6 for a check's Claude steps, each with the ordinary model it
// falls back to (Fable 5.2). When Opus 5.6 declines a step, only that step is done again, on the same lane with that
// model; the finished steps are kept. A refusal is not a failed step and uses up no retry.
//
// This machine's records keep each declined call apart from the check's receipts (`RefusedStep`), with the provider's
// private request IDs. The wire is the second half of this file alone: how a lane names its fallback
// (`refusalFallbackModel`) and what the service is told of the declined calls (`withRefusedBy`, `refusalDetails`).
import {
  verifyExecutionReceiptSchema,
  type VerificationCheck,
  type VerificationLane,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { launchRefusalLimit, launchRefusalSchema, providerRequestIdSchema } from '../providers/types.ts';
import { stepDeclinedLine } from './solve-only.ts';

/** What a declined call's private receipt keeps: the public facts, then the provider's request IDs and explanation. */
export const stepRefusalSchema = z.strictObject({
  category: launchRefusalSchema.shape.category,
  beforeOutput: z.boolean(),
  providerRequestIds: z.array(providerRequestIdSchema).min(1).max(launchRefusalLimit).optional(),
  providerExplanation: launchRefusalSchema.shape.explanation.unwrap().optional(),
});

const phases = ['estimate', 'statement', 'review', 'backtranslate', 'backjudge', 'proof'] as const;
type Phase = (typeof phases)[number];
/**
 * One declined call of a check, kept in its private records only. `continuedBy` is the fallback's first execution of the
 * step; null when none ran (the fallback was declined too, or the check stopped first), and the call's receipt is then
 * the step's own.
 */
export const refusedStepSchema = z.strictObject({
  phase: z.enum(phases),
  refusal: stepRefusalSchema,
  receipt: verifyExecutionReceiptSchema,
  continuedBy: z.uuid().nullable(),
});
export type RefusedStep = z.infer<typeof refusedStepSchema>;

/**
 * Whether a declined call lets its step go on. Usage a stopped session never reported is no reason to stop a
 * subscription; an API key's is money, so its check waits for the amount as it always has.
 */
export const refusalContinues = ({ route, spendMicrousd }: RefusedStep['receipt']) =>
  spendMicrousd !== null || route.mode === 'subscription';

/** What the declined calls spent beside the check's own receipts. An amount the provider never reported counts as 0. */
export const refusedSpend = (steps: readonly RefusedStep[]) =>
  steps.reduce((sum, step) => sum + (step.continuedBy === null ? 0 : (step.receipt.spendMicrousd ?? 0)), 0);

/** An earlier check's declined calls, for one that borrows its receipts: their private details were sent with it. */
export const borrowedRefusals = (steps: readonly RefusedStep[]): RefusedStep[] =>
  steps.map(({ refusal: { category, beforeOutput }, ...step }) => ({ ...step, refusal: { category, beforeOutput } }));

const stepWords: Readonly<Record<Phase, string>> = {
  estimate: 'the planning estimate',
  statement: 'the statement draft',
  review: 'the statement review',
  backtranslate: 'the back-translation',
  backjudge: 'the back-translation check',
  proof: 'the proof',
};
/** “Opus 5.6 declined the statement review (cryptography-related math) · continuing on Fable 5.2”. */
export const refusedStepLine = ({ phase, refusal, receipt }: RefusedStep, lane: Pick<VerificationLane, 'profile'>) =>
  stepDeclinedLine(receipt.route.modelId, stepWords[phase], refusal.category, lane.profile.model.modelId);

// The wire (go-v2.74). The vendored contract does not have it yet: no lane it parses names a fallback, so no step is ever
// kept as declined, and nothing below adds anything.

const refusalFallbackSchema = z.object({ refusalFallback: z.object({ modelId: z.string().min(1).max(200) }) });
/** The model a lane's step goes on with when the lane's own declines it; null under a policy that names none. */
export function refusalFallbackModel(lane: object): string | null {
  const named = refusalFallbackSchema.safeParse(lane);
  return named.success ? named.data.refusalFallback.modelId : null;
}

/** The lane a declined step goes on with: the same one, with only its model replaced. */
export function fallbackLane<T extends Pick<VerificationLane, 'profile'>>(
  lane: T,
  modelOf: (lane: object) => string | null = refusalFallbackModel
): T | undefined {
  const modelId = modelOf(lane);
  if (modelId === null || modelId === lane.profile.model.modelId) return undefined;
  return { ...lane, profile: { ...lane.profile, model: { ...lane.profile.model, modelId } } };
}

type Receipt = z.infer<typeof verifyExecutionReceiptSchema>;
/** The parts of a check that hold receipts. */
type Receipts = {
  [K in
    | 'estimate'
    | 'statementExecution'
    | 'review'
    | 'backTranslation'
    | 'fidelity'
    | 'retriedExecutions'
    | 'proofExecutions']?: VerificationCheck[K] | null | undefined;
};

/** `result` with every receipt it holds, a retried call's and a superseded draft's included, passed through `change`. */
function eachReceipt<T extends Receipts>(result: T, change: <R extends Receipt>(receipt: R) => R): T {
  const translated = <B extends NonNullable<Receipts['backTranslation']>>(value: B): B => ({
    ...value,
    translation: change(value.translation),
    judge: value.judge && change(value.judge),
  });
  const { estimate, statementExecution, review, backTranslation, fidelity, retriedExecutions, proofExecutions } =
    result;
  const redraft = fidelity?.redraft;
  return {
    ...result,
    ...(estimate && { estimate: change(estimate) }),
    ...(statementExecution && { statementExecution: change(statementExecution) }),
    ...(review && { review: change(review) }),
    ...(backTranslation && { backTranslation: translated(backTranslation) }),
    ...(redraft && {
      fidelity: {
        ...fidelity,
        redraft: {
          ...redraft,
          statementExecution: redraft.statementExecution && change(redraft.statementExecution),
          review: change(redraft.review),
          backTranslation: redraft.backTranslation && translated(redraft.backTranslation),
        },
      },
    }),
    ...(retriedExecutions && {
      retriedExecutions: retriedExecutions.map((item) => ({ ...item, receipt: change(item.receipt) })),
    }),
    ...(proofExecutions && { proofExecutions: proofExecutions.map((receipt) => change(receipt)) }),
  };
}

/** The receipt's `refusedBy`: the declined call's own receipt, and why it was declined. Never the private details. */
function refusedBy({ receipt, refusal: { category, beforeOutput } }: RefusedStep) {
  const { elapsedMs, ...rest } = receipt;
  return { ...rest, ...(elapsedMs != null && { elapsedMs }), category, beforeOutput };
}

/**
 * A check's result as the service records it: each declined call as `refusedBy` on the fallback's first execution of its
 * step, wherever that is, and a total that holds what they spent. Each is billed with the receipt that carries it
 * (`billed`), so a borrowed one is not. An amount the provider never reported counts as 0 and makes the total a minimum;
 * a step's own unreported amount still leaves the total unknown.
 */
export function withRefusedBy<T extends Receipts & { spendMicrousd: number | null; spendMinimum?: true | undefined }>(
  result: T,
  steps: readonly RefusedStep[] | undefined,
  billed: readonly (Pick<Receipt, 'executionId'> | null)[]
): T {
  const declined = new Map((steps ?? []).flatMap((step) => (step.continuedBy ? [[step.continuedBy, step]] : [])));
  if (!declined.size) return result;
  const carried = eachReceipt(result, (receipt) => {
    const step = declined.get(receipt.executionId);
    return step ? { ...receipt, refusedBy: refusedBy(step) } : receipt;
  });
  const carriers = new Set(billed.map((receipt) => receipt?.executionId));
  const counted = [...declined].flatMap(([carrier, step]) => (carriers.has(carrier) ? [step] : []));
  if (result.spendMicrousd === null || !counted.length) return carried;
  const minimum = counted.some(({ receipt }) => receipt.spendMicrousd === null || receipt.spendMinimum);
  return {
    ...carried,
    spendMicrousd: result.spendMicrousd + refusedSpend(counted),
    ...(minimum && { spendMinimum: true as const }),
  };
}

/** A recorded check's receipts as this machine keeps them: without the declined calls they carry. */
export const withoutRefusals = <T extends Receipts>(check: T): T =>
  eachReceipt(check, <R extends Receipt>(receipt: R) => {
    const { refusedBy: _declined, ...own } = receipt as R & { refusedBy?: unknown };
    return own as unknown as R;
  });

/** The most refusals one finish names. */
const refusalDetailsLimit = 16;
/**
 * The private half of a check's refusals, sent with its finish only and kept out of its public record: the provider's
 * request IDs and explanation, by the declined call's execution. A declined call that is its step's own receipt has no
 * `refusedBy` to say why, so its category goes here too. The service refuses an execution the check does not hold.
 */
export function refusalDetails(result: Receipts, steps: readonly RefusedStep[] | undefined) {
  if (!steps?.length) return {};
  const held = new Set<string>();
  eachReceipt(result, (receipt) => {
    held.add(receipt.executionId);
    return receipt;
  });
  const details = steps.flatMap(({ receipt: { executionId }, refusal, continuedBy }) => {
    const { providerRequestIds, providerExplanation, category, beforeOutput } = refusal;
    if (!providerRequestIds || !held.has(continuedBy ?? executionId)) return [];
    return [
      {
        executionId,
        providerRequestIds,
        ...(providerExplanation && { providerExplanation }),
        ...(continuedBy === null && { category, beforeOutput }),
      },
    ];
  });
  return details.length ? { refusalDetails: details.slice(0, refusalDetailsLimit) } : {};
}

/** A finish as the check's public record repeats it: without the private details. */
export function recordedFinish<T extends object>(finish: T): Omit<T, 'refusalDetails'> {
  const { refusalDetails: _private, ...recorded } = finish as T & { refusalDetails?: unknown };
  return recorded;
}
