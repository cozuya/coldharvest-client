// go-v2.53 (#162): how long each part of a long command usually takes, said once as the part starts. The service
// computes the figures from finished runs and checks; a part it does not list (too few samples) is not mentioned.
import { type StageEstimate, stageEstimateFor, stageEstimateWords } from '@coldharvest/contracts/go-v2';
import type { LaunchService } from './service.ts';

/** How long the read may hold up a command before it goes on without estimates. */
const readDeadlineMs = 5000;

export type StageConfiguration = { provider: string; model: string } | null;
/** The owner's line for a part ("This part takes on average …, and on the slower end, …."), or null. */
export type StageEstimateLine = (part: string, configuration?: StageConfiguration) => Promise<string | null>;

/**
 * Reads the service's estimates at most once per command. Any failure, a session that cannot read them, or a deadline
 * passed leaves the command without estimates: nothing is said, and the command is not held up or stopped.
 */
export function stageEstimateReader(
  service: Pick<LaunchService, 'call'>,
  receipt: string | null,
  signal: AbortSignal
): { line: StageEstimateLine; estimates(): Promise<readonly StageEstimate[]> } {
  let read: Promise<readonly StageEstimate[]> | undefined;
  const estimates = () =>
    (read ??= (async () => {
      if (receipt === null || signal.aborted) return [];
      try {
        const { estimates } = await service.call(
          'readStageEstimates',
          {},
          undefined,
          receipt,
          AbortSignal.any([signal, AbortSignal.timeout(readDeadlineMs)])
        );
        return estimates;
      } catch {
        return [];
      }
    })());
  return {
    estimates,
    async line(part, configuration = null) {
      const estimate = stageEstimateFor(await estimates(), part, configuration);
      return estimate ? stageEstimateWords.part(estimate) : null;
    },
  };
}

/**
 * The overall range for a sequence of parts: the sums of their medians and of their slower ends. Null unless every part
 * has an estimate, so a partial sum is never passed off as the whole.
 */
export function overallEstimate(
  estimates: readonly StageEstimate[],
  parts: readonly { part: string; configuration?: StageConfiguration }[]
): { medianMs: number; p80Ms: number } | null {
  let medianMs = 0;
  let p80Ms = 0;
  for (const { part, configuration } of parts) {
    const estimate = stageEstimateFor(estimates, part, configuration ?? null);
    if (!estimate) return null;
    medianMs += estimate.medianMs;
    p80Ms += estimate.p80Ms;
  }
  return parts.length ? { medianMs, p80Ms } : null;
}

/** The parts every run goes through, in order (a GO scouts first). */
export const runParts = ['novelty', 'solve_preparation', 'solve', 'critique'] as const;

/** The owner's wording for the whole run. */
export const overallEstimateWords = (overall: { medianMs: number; p80Ms: number }) =>
  `The whole run takes on average ${stageEstimateWords.duration(overall.medianMs)}, and on the slower end, ${stageEstimateWords.duration(overall.p80Ms)}.`;
