// go-v1.10 (#54): classify a definite failure so it settles (`executionStatus: 'failed'`) instead of an uncertain
// interruption that would strand a non-laned invocation. The receipt carries the evidence the server checks: the
// request was submitted, the execution definitely ended (a bound native terminal, or the API provider's terminal
// response frame with its request ID and output usage), and the cause is either a budget the observation itself
// proves or a delivered answer that failed a named contract check. Anything less returns null and stays uncertain.
// Settling never accepts or repairs output; only go-v1.10 (execution-profile-v7) tasks settle.
import {
  hasLocalLimitStop,
  observedLimitFailures,
  type ExecutionProfile,
  type Settlement,
  type executionObservationSchema,
} from '@coldharvest/contracts/go-v1';
import type { z } from 'zod';
import { settledFailureProfile } from './profile-format.ts';
import type { ExecutionOutcome } from './types.ts';

type Observation = z.infer<typeof executionObservationSchema>;

export function definiteSettlement(
  profile: ExecutionProfile | undefined,
  outcome: Pick<ExecutionOutcome, 'state' | 'failure' | 'detail' | 'responseTerminal'>,
  observation: Observation,
  nativeSettled: boolean
): Settlement | null {
  const observed = observation.profile;
  if (!settledFailureProfile(profile) || !observed) return null;
  // A returned answer that then failed a check (the 2026-11-08 native screen over its output budget) is definite too.
  if (outcome.state === 'rejected_before_execution') return null;
  if (outcome.failure === null || ['model_rollback', 'refusal'].includes(outcome.failure)) return null;
  if (observed.providerSubmission !== 'submitted') return null;
  // A different served model or effort is a model rollback, never a settled failure of the pinned model.
  if (
    (observation.observedModelId !== null && observation.observedModelId !== profile.model.modelId) ||
    (observed.effective.effort !== null && observed.effective.effort !== profile.model.effort) ||
    (observed.effective.thinking !== null && observed.effective.thinking !== profile.thinking)
  )
    return null;
  const native = profile.model.mode === 'subscription';
  const terminal = observed.control?.terminal ?? null;
  if (native ? !nativeSettled || !terminal : !outcome.responseTerminal) return null;
  if (!native && (observation.providerRequestId === null || observation.usage.outputTokens === null)) return null;
  const limits = observedLimitFailures(profile, observed, observation.usage.outputTokens);
  if (limits.includes('output_budget')) return { cause: 'output_budget', check: null };
  if (limits.includes('reasoning_budget')) return { cause: 'reasoning_budget', check: null };
  if (limits.length || hasLocalLimitStop(observed)) return null;
  // A delivered answer that failed a named contract check (fixed contract text, never returned text).
  if (outcome.failure !== 'invalid_output' || !outcome.detail) return null;
  if (native && !['completed', 'success'].includes(terminal!.status)) return null;
  const check = outcome.detail.slice(0, 300).trim();
  return check ? { cause: 'output_contract', check } : null;
}
