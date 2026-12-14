// Profile shapes and canonical identity are owned by the pinned service contract.
import { createHash } from 'node:crypto';
import {
  canonicalTransportJson,
  executionProfileSchema,
  modernContractRevisions,
  solvingCommand as contractSolvingCommand,
  supportsInvocationPlan,
  type InvocationPlan,
  type ResearchTaskDto,
} from '@coldharvest/contracts/go-v1';

export function profileBinding(task: Pick<ResearchTaskDto, 'profile'>): { profileSha256?: string } {
  if (!task.profile) return {};
  return {
    profileSha256: createHash('sha256')
      .update(canonicalTransportJson(executionProfileSchema.parse(task.profile)))
      .digest('hex'),
  };
}

// New logins/starts/takeovers advertise the supported contract, including account seed settings.
// Replays continue to use the exact original retained request. Issue 28 B07: new work negotiates go-v1.6
// (compact solves, 400-minute solve deadline, execution controls); go-v1.4/v1.5 plans resume as pinned.
// #41: go-v1.7 (selected attempts). #46: new work negotiates go-v1.8 (target recovery, joint-cap API-key screens,
// the native computation file budget); go-v1.4–v1.7 plans resume under their own revision. #48: new work negotiates
// go-v1.9 (the 400-command allowance, task-budget-v3 status, computation-log-v4 and provider-request accounting);
// go-v1.4–v1.8 plans resume under their own revision, limits and receipt semantics. #54: new work negotiates go-v1.10
// (settled definite failures, native joint screen budgets, model-facing rules); go-v1.4–v1.9 plans resume as pinned.
export type ClientContractRevision = 'go-v1.4' | 'go-v1.5' | 'go-v1.6' | 'go-v1.7' | 'go-v1.8' | 'go-v1.9' | 'go-v1.10';
export function clientCapabilities(version: string, contractRevision: ClientContractRevision = 'go-v1.10') {
  return { name: 'coldharvest' as const, version, contractRevision };
}
// Negotiation is exact (server #24 S01): this client starts or resumes work only under plans it
// implements. Older profiled plans stay readable and transferable but are never dispatched again.
export function supportsPlan(plan: Pick<InvocationPlan, 'roleProfiles' | 'contractRevision'>): boolean {
  const revision = planClientRevision(plan);
  return supportsInvocationPlan(clientCapabilities('plan-check', revision), plan);
}
/** The exact revision to advertise when continuing a pinned plan; unpinned (legacy) plans use this client's. */
export function planClientRevision(plan: Pick<InvocationPlan, 'contractRevision'>): ClientContractRevision {
  return plan.contractRevision === 'go-v1.4' ||
    plan.contractRevision === 'go-v1.5' ||
    plan.contractRevision === 'go-v1.6' ||
    plan.contractRevision === 'go-v1.7' ||
    plan.contractRevision === 'go-v1.8' ||
    plan.contractRevision === 'go-v1.9'
    ? plan.contractRevision
    : 'go-v1.10';
}

/** Plans with lanes, pinned solve input and explicit abandonment (go-v1.4 and later). */
export const lanedRevision = (revision: string | undefined): boolean =>
  revision !== undefined && modernContractRevisions.includes(revision);
/** Commands that run the initial solve round (the contract's rule): go and the go-v1.7 selected attempts. */
export const solvingCommand = (command: Parameters<typeof contractSolvingCommand>[0] | undefined): boolean =>
  command !== undefined && contractSolvingCommand(command);
