import { usesNativeHarness } from '@coldharvest/contracts/go-v2';
import {
  nextRequestLimits,
  postSolveNoveltyOutputSchema,
  type PostSolveNoveltyOutput,
  type NoveltyLane,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { readPrivate } from '../providers/storage.ts';
import { providerLimits, type LaunchExecutionOutcome, type LaunchPrepared } from '../providers/types.ts';
import { launchAccounting, requestAllowance } from './engine.ts';
import { failedCheck, normalizeOutput } from './output.ts';
import { refusedOutputFile, repairRequest, repairMinimumMs, repairSetupReserveMs } from './repair.ts';

export type NoveltyTurn = { prepared: LaunchPrepared; result: LaunchExecutionOutcome | null };

function refusal(turn: NoveltyTurn) {
  const { result } = turn;
  return result?.failure === 'invalid_output' &&
    !result.research &&
    (result.state === 'returned' || result.state === 'interrupted')
    ? (result.launch?.issues ?? [])
    : [];
}
const refusedText = (turn: NoveltyTurn) =>
  readPrivate(turn.prepared.directory, refusedOutputFile, providerLimits.returnedBytes).catch(() => null);

export async function nextNoveltyRepair(
  profile: NoveltyLane['profile'],
  turns: readonly NoveltyTurn[],
  elapsedMs: number
) {
  const first = turns[0]!,
    last = turns.at(-1)!;
  const issues = refusal(last);
  if (!issues.length || first.result?.launch?.evidenced !== true) return null;
  const progress = {
    requests: 0,
    repairTurns: turns.length - 1,
    harnessRetries: 0,
    jointTokens: 0,
    toolCalls: 0,
    searchCalls: 0,
    fetchCalls: 0,
    elapsedMs,
    finalAnswerTurns: 0,
  };
  const api = !usesNativeHarness(profile);
  for (const { result } of turns) {
    if (!result) return null;
    const tokens = launchAccounting(profile, result).enforcedJointTokens;
    if (api && (result.launch?.requests == null || result.reportedUsage?.outputTokens == null || tokens === null))
      return null;
    progress.requests += api ? result.launch!.requests! : 1;
    progress.harnessRetries += result.launch?.harnessRetries ?? 0;
    progress.jointTokens += tokens ?? 0;
    progress.searchCalls += result.profile?.retrieval.searchCalls ?? 0;
    progress.fetchCalls += result.profile?.retrieval.fetchCalls ?? 0;
    progress.toolCalls += result.profile?.toolCalls ?? 0;
  }
  const limits = nextRequestLimits(profile, progress, 'repair', failedCheck(issues));
  if (!limits || limits.deadlineMs - repairSetupReserveMs < repairMinimumMs) return null;
  const grant = { ...limits, deadlineMs: limits.deadlineMs - repairSetupReserveMs };
  const raw = await refusedText(last);
  if (!raw) return null;
  return repairRequest(
    first.prepared.request,
    turns.length + 1,
    raw,
    issues,
    profile.turns.repairs - progress.repairTurns - progress.harnessRetries - 1,
    grant.deadlineMs,
    api ? requestAllowance(grant) : undefined
  );
}

const reportFields = z.strictObject(postSolveNoveltyOutputSchema.shape);
/** Kept for the deliveries and local notes an earlier client recorded with it. */
export const proofConflictWarning =
  'The model cited this as a proof of the same or a stronger result but did not conclude prior work was found. Read it before claiming novelty.';
export const sameOrStrongerProof = (source: PostSolveNoveltyOutput['sources'][number]) =>
  !['blocked', 'unavailable'].includes(source.access) &&
  source.evidenceKind === 'proof' &&
  (source.relation === 'same_result' || source.relation === 'stronger');
export const localNoveltyNoteSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('proof'),
    summary: reportFields.shape.summary,
    sources: reportFields.shape.sources,
  }),
  z.strictObject({ kind: z.literal('downgrade'), note: z.string().max(500) }),
  z.strictObject({ kind: z.literal('source_adjustment'), note: z.string().max(12_000) }),
]);
export type LocalNoveltyNote = z.infer<typeof localNoveltyNoteSchema>;

/**
 * The rules a client before go-v2.29 refused novelty reports under that client #48 retired. `novelty_finding_evidence`
 * also covered structural faults (a repeated finding, a missing source index); the current schema still refuses those,
 * and every recovered report is parsed with it.
 */
const retiredRules = new Set([
  'novelty_check_prior_evidence',
  'novelty_check_verdict_evidence',
  'novelty_check_coverage',
  'novelty_finding_evidence',
]);
/**
 * Client #48 (go-v2.29): a check pending across the upgrade may hold turns an earlier client refused only under the
 * retired rules, possibly followed by a repair turn that returned nothing usable. The newest such retained report that
 * the current schema accepts, and that binds the frozen task's findings and artifacts, is valid now, so recovery delivers
 * it instead of a failure; no turn is dispatched.
 */
export async function retiredRuleReport(
  turns: readonly NoveltyTurn[],
  artifactIds: readonly string[],
  findingIds: readonly string[]
): Promise<PostSolveNoveltyOutput | null> {
  if (turns[0]?.result?.launch?.evidenced !== true) return null;
  for (const turn of turns.toReversed()) {
    const issues = refusal(turn);
    if (!issues.length || !issues.every(({ rule }) => retiredRules.has(rule))) continue;
    const raw = await refusedText(turn);
    if (!raw) continue;
    try {
      const parsed = postSolveNoveltyOutputSchema.safeParse(normalizeOutput('novelty_check', JSON.parse(raw)).value);
      // A report that cites a finding or local artifact outside the frozen task is no report: look further back.
      if (
        parsed.success &&
        (parsed.data.findings ?? []).every(({ findingId }) => findingIds.includes(findingId)) &&
        parsed.data.lean.every(
          ({ url }) => !url.startsWith('/v2/artifacts/') || artifactIds.includes(url.slice('/v2/artifacts/'.length))
        )
      )
        return parsed.data;
    } catch {
      // An unreadable retained report is no report: look at the earlier turn.
    }
  }
  return null;
}
