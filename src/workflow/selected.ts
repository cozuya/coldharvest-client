// go-v1.7 selected attempts: the read-only catalog preview before `run` starts. Reading history is never
// an authorization and never calls a provider.
import type { z } from 'zod';
import type { problemHistoryResponseSchema, problemRefSchema, workflowSchema } from '@coldharvest/contracts/go-v1';
import type { DevelopmentService } from '../development/service.ts';
import { ServiceError } from '../service/messages.ts';

export type ResearchWorkflow = z.infer<typeof workflowSchema>;
export type ProblemHistory = z.infer<typeof problemHistoryResponseSchema>;
export type ProblemRef = z.infer<typeof problemRefSchema>;

export const problemRefText = (ref: ProblemRef) => (ref.kind === 'number' ? String(ref.problemNo) : ref.problemId);
/** True only when a catalog problem is exactly the one the participant named (by number or by ID). */
export const problemRefMatches = (
  ref: ProblemRef,
  problem: { problemNo: number; problemId: string } | null | undefined
) => !!problem && (ref.kind === 'number' ? problem.problemNo === ref.problemNo : problem.problemId === ref.problemId);
/** A `target` start authorizes resolver work only: no problem is bound and nothing is admitted before Yes. */
export const targetStartBinds = (workflow: Pick<ResearchWorkflow, 'command' | 'selected' | 'phase'>) =>
  workflow.command === 'target' &&
  workflow.phase === 'resolving' &&
  workflow.selected?.source === 'user_target' &&
  workflow.selected.problem === null &&
  workflow.selected.admission === 'pending';
/** Any `target` reply, including one after the participant's Yes, belongs to the participant's own target. */
export const targetBinds = (workflow: Pick<ResearchWorkflow, 'command' | 'selected'>) =>
  workflow.command === 'target' && workflow.selected?.source === 'user_target';
/** A `run` reply authorizes work only on the named catalog problem: never another one, never a resolved target. */
export const runBindsProblem = (ref: ProblemRef, workflow: Pick<ResearchWorkflow, 'command' | 'selected'>) =>
  workflow.command === 'run' &&
  workflow.selected?.source === 'catalog_id' &&
  problemRefMatches(ref, workflow.selected.problem);

export async function problemHistory(
  service: DevelopmentService,
  receipt: string,
  ref: ProblemRef,
  signal: AbortSignal
): Promise<ProblemHistory> {
  const history = await service.call(
    'getProblemHistory',
    { problemRef: problemRefText(ref) },
    undefined,
    receipt,
    signal
  );
  // The preview is what the participant consents to; a reply about any other problem is never shown as it.
  if (!problemRefMatches(ref, history.problem)) throw new ServiceError('INVALID_RESPONSE');
  return history;
}
