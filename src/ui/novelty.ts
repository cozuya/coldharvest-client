import type { ResearchWorkflow } from '../workflow/selection.ts';

/** Receipt timing is service evidence; source access and model dates remain participant claims. */
export function noveltyTimingLines(standing: ResearchWorkflow['noveltyStanding']): string[] {
  if (!standing) return [];
  const time = standing.timing;
  return [
    `Current novelty standing: ${standing.verdict.replaceAll('_', ' ')}. Service recorded: ${time.recordedAt}.`,
    ...(standing.priorAssessmentId
      ? ['This reassessment preserves the historical verdicts and completed research.']
      : []),
    ...(time.dispatchedAt ? [`Novelty execution dispatched: ${time.dispatchedAt}.`] : []),
    ...(time.receivedAt ? [`Novelty response received: ${time.receivedAt}.`] : []),
    ...(time.modelClaimedCheckedAt ? [`Model-reported check date (unverified): ${time.modelClaimedCheckedAt}.`] : []),
    'Service times describe execution and receipt records; they do not establish when each cited source was fetched.',
    ...(standing.verdict === 'check_incomplete'
      ? ['Current novelty evidence is incomplete; manual review is needed before further solving.']
      : []),
    ...(standing.verdict === 'prior_resolution_found'
      ? ['Prior resolution is recorded; further solving is blocked.']
      : []),
  ];
}
