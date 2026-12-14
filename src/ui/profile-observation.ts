import type { ExecutionOutcome } from '../providers/types.ts';
import type { ExecutionProfile } from '@coldharvest/contracts/go-v1';

// Render only normalized numeric fields and fixed labels; raw provider prose stays private.
export function profileObservation(outcome: ExecutionOutcome, profile?: ExecutionProfile): string | null {
  const p = outcome.profile;
  if (!p) return null;
  const count = (value: number | null | undefined) => (value == null ? 'unavailable' : String(value));
  const usd = (value: number | null) => (value === null ? 'unavailable' : `$${(value / 1000000).toFixed(6)}`);
  const usage = outcome.reportedUsage;
  const lines = [
    `Observed: ${count(p.retrieval.searchCalls)} searches (${count(p.retrieval.failedSearchCalls)} failed), ${count(p.retrieval.fetchCalls)} fetches (${count(p.retrieval.failedFetchCalls)} failed); ${count(p.elapsedMs)} ms.`,
    `Tokens: input ${count(usage?.inputTokens)}, output ${count(usage?.outputTokens)}, cached ${count(usage?.cachedTokens)}, reasoning ${count(p.reasoningTokens)}${p.outputAccounting === 'includes_reasoning' ? ' (included in output)' : ''}.`,
  ];
  const computation = p.computation;
  if (computation) {
    const accounting = computation.fileAccounting;
    if (accounting)
      lines.push(
        `Files: live peak at least ${count(accounting.livePeak?.files)}; final capture ${accounting.capture.enumeratedFiles} enumerated (${accounting.capture.complete ? 'complete' : `incomplete; ${accounting.capture.gaps} gaps`}).`
      );
    const limits = profile && 'computation' in profile ? profile.computation?.limits : undefined;
    if (computation.budget && limits) {
      const measures = {
        commands: ['commands', limits.maxCommands, computation.commands],
        command_wall_time: ['command time (ms)', limits.commandWallMs, computation.maxCommandWallMs],
        scratch_bytes: ['writable bytes', limits.scratchBytes, computation.scratchBytes],
        output_bytes: ['retained output bytes', limits.totalOutputBytes, computation.outputBytes],
        files: ['files', limits.maxFiles, computation.producedFiles],
      } as const;
      const [label, bound, observed] = measures[computation.budget];
      lines.push(`Computation stopped on ${label}: pinned bound ${bound}; observed ${count(observed)}.`);
    }
  }
  if (p.estimate)
    lines.push(
      `API-equivalent estimate (Standard/global rates, ${p.estimate.pricingAsOf}): tokens ${usd(p.estimate.tokenMicrousd)}, search tools ${usd(p.estimate.toolMicrousd)}. Separate components; unavailable is not zero. This is not a subscription charge.`
    );
  return lines.join('\n');
}
