// #193 for `ch verify` (go-v2.74): a policy may name Opus 5.6 for a check's Claude steps, each with the ordinary model it
// falls back to (Fable 5.2). When Opus 5.6 declines a step, only that step is done again, on the same lane with that
// model; the finished steps are kept. A refusal is not a failed step and uses up no retry.
//
// This machine's records keep each declined call apart from the check's receipts (`RefusedStep`), with the provider's
// private request IDs. The second half of this file is what the service is told of them (`withRefusedBy`,
// `refusalDetails`).
import {
  verificationReceipts,
  verifyBilledMinimum,
  verifyBilledSpend,
  verifyExecutionReceiptSchema,
  type VerificationCheck,
  type VerificationLane,
  type VerifyRefusalDetail,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { launchRefusalLimit, launchRefusalSchema, providerRequestIdSchema } from '../providers/types.ts';
import { claudeModelName, stepDeclinedLine } from './solve-only.ts';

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

/**
 * What each declined call spent beside the check's own receipts, one by one: the next call's room is the largest single
 * one. An amount the provider never reported counts as 0.
 */
export const refusedSpends = (steps: readonly RefusedStep[]) =>
  steps.flatMap((step) => (step.continuedBy === null ? [] : [step.receipt.spendMicrousd ?? 0]));
export const refusedSpend = (steps: readonly RefusedStep[]) =>
  refusedSpends(steps).reduce((sum, amount) => sum + amount, 0);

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

/** Said when an API key's stop does not leave its declined step the room to go on. */
export const noRoomLine = (lane: Pick<VerificationLane, 'profile'>) =>
  'The stop on your API key leaves no room to do this step on ' + claudeModelName(lane.profile.model.modelId) + '.';

/** The lane a declined step goes on with: the same one, on the model it names for that. None when it names none. */
export function fallbackLane<T extends Pick<VerificationLane, 'profile' | 'refusalFallback'>>(lane: T): T | undefined {
  const { refusalFallback, ...rest } = lane;
  if (!refusalFallback) return undefined;
  const { profile } = lane;
  return { ...rest, profile: { ...profile, model: { ...profile.model, modelId: refusalFallback.modelId } } } as T;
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

type Billed = Receipts & Parameters<typeof verificationReceipts>[0] & { spendMicrousd: number | null };
/** The receipts a check pays for: all of them, but an earlier check's that it borrows. */
export const billedReceipts = (result: Billed) => verificationReceipts(result).billed;

/** go-v2.28: a check's known spend is a minimum exactly when a billed receipt's is, or a declined call's it names. */
export function withSpendMinimum<T extends Billed>(result: T): T & { spendMinimum?: true } {
  const { spendMinimum: _earlier, ...rest } = result as T & { spendMinimum?: true };
  return {
    ...(rest as T),
    ...(result.spendMicrousd !== null &&
      verifyBilledMinimum(billedReceipts(result)) && { spendMinimum: true as const }),
  };
}

/**
 * A check's result as the service records it: each declined call as `refusedBy` on the fallback's first execution of its
 * step, wherever that is, and a total that holds what they spent. Each is billed with the receipt that carries it, so a
 * borrowed one is not. An amount the provider never reported counts as 0 and makes the total a minimum; a step's own
 * unreported amount still leaves the total unknown. The private details never go here.
 */
export function withRefusedBy<T extends Billed>(result: T, steps: readonly RefusedStep[] | undefined) {
  const declined = new Map((steps ?? []).flatMap((step) => (step.continuedBy ? [[step.continuedBy, step]] : [])));
  if (!declined.size) return withSpendMinimum(result);
  const carried = eachReceipt(result, (receipt) => {
    const step = declined.get(receipt.executionId);
    if (!step) return receipt;
    const { category, beforeOutput } = step.refusal;
    return { ...receipt, refusedBy: { ...step.receipt, category, beforeOutput } };
  });
  return withSpendMinimum({
    ...carried,
    spendMicrousd: result.spendMicrousd === null ? null : verifyBilledSpend(billedReceipts(carried)),
  });
}

/** A recorded check's receipts as this machine keeps them: without the declined calls they carry. */
export const withoutRefusals = <T extends Receipts>(check: T): T =>
  eachReceipt(check, <R extends Receipt>({ refusedBy: _declined, ...own }: R) => own as R);

/**
 * The private half of a check's refusals, sent with its finish only and kept out of its public record: the provider's
 * request IDs and explanation, where it gave any, by the declined call's execution. A declined call that is its step's
 * own receipt has no `refusedBy` to say why, so its category goes here too. Only calls this check pays for are named: a
 * borrowed receipt's were sent with its own check.
 */
export function refusalDetails(result: Billed, steps: readonly RefusedStep[] | undefined) {
  if (!steps?.length) return {};
  const billed = new Set(billedReceipts(result).map(({ executionId }) => executionId));
  const details = steps.flatMap(({ receipt: { executionId }, refusal, continuedBy }): VerifyRefusalDetail[] => {
    const { providerRequestIds, providerExplanation, category, beforeOutput } = refusal;
    const said = {
      ...(providerRequestIds && { providerRequestIds }),
      ...(providerExplanation && { providerExplanation }),
      ...(continuedBy === null && { category, beforeOutput }),
    };
    return billed.has(continuedBy ?? executionId) && Object.keys(said).length ? [{ executionId, ...said }] : [];
  });
  return details.length ? { refusalDetails: details } : {};
}

/** A finish as the check's public record repeats it: without the private details. */
export function recordedFinish<T extends object>(finish: T): Omit<T, 'refusalDetails'> {
  const { refusalDetails: _private, ...recorded } = finish as T & { refusalDetails?: unknown };
  return recorded;
}
