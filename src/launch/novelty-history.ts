import type { NoveltyCheck } from '@coldharvest/contracts/go-v2';
import { LaunchServiceError, type LaunchResponse, type LaunchService } from './service.ts';

type CheckRef = LaunchResponse<'readNoveltyCheck'>['check'];

/**
 * Every novelty check the service lists for an attempt: for one's own, the checks one ran; for another participant's
 * public result, everyone's. An attempt the service does not offer for novelty checks (not completed, or no eligible
 * solve) has none.
 */
export async function attemptNoveltyChecks(
  service: LaunchService,
  receipt: string,
  attemptId: string,
  read: (ref: CheckRef) => Promise<NoveltyCheck>,
  signal: AbortSignal
): Promise<NoveltyCheck[]> {
  const checks = new Map<string, NoveltyCheck>();
  let after: string | null = null;
  try {
    do {
      const page: LaunchResponse<'listAttemptNoveltyChecks'> = await service.call(
        'listAttemptNoveltyChecks',
        { attemptId },
        undefined,
        receipt,
        signal,
        after ? { after } : {}
      );
      if (after && page.next && page.next <= after)
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptNoveltyChecks');
      after = page.next;
      for (const summary of page.checks) {
        const { check: ref } = await service.call(
          'readNoveltyCheck',
          { checkId: summary.id },
          undefined,
          receipt,
          signal
        );
        const check = await read(ref);
        if (check.id !== summary.id || check.attemptId !== attemptId)
          throw new LaunchServiceError('INVALID_RESPONSE', null, 'readNoveltyCheck');
        checks.set(check.id, check);
      }
    } while (after !== null);
  } catch (error) {
    // The attempt itself is not offered for novelty checks (not completed, no eligible solve): it has none. A check
    // that is listed but cannot be read is a failure to read, not an absence.
    if (
      error instanceof LaunchServiceError &&
      error.code === 'NOT_FOUND' &&
      error.operation === 'listAttemptNoveltyChecks'
    )
      return [];
    throw error;
  }
  return [...checks.values()];
}
