// go-v1.7 selected attempts (`run`, later `target`): terminal wording for problem history and admission.
// Every server string is untrusted terminal text and is sanitized before display.
import type { ProblemHistory, ResearchWorkflow } from '../workflow/selected.ts';
import { sanitizeTerminalText } from '../text.ts';
import type { Invocation } from '../persistence/journal.ts';

type Reason = NonNullable<NonNullable<ResearchWorkflow['selected']>['reason']>;
export const selectedReasons: Record<Reason, string> = {
  catalog_excluded: 'the catalog excludes this problem',
  catalog_duplicate: 'the catalog marks this problem as a duplicate',
  catalog_prior_resolved: 'the catalog records this problem as already resolved',
  not_solve_ready:
    'this catalog version is not ready for a new solve (it needs an exact statement, assumptions, criteria and a source locator)',
  prior_resolution_found: 'a prior resolution of this exact statement has been recorded',
  screening_ineligible: 'its screening assessment rules it out of scope',
  difficulty_exceeds_policy: 'its recorded difficulty is above the four-star limit',
  duplicate_relation: 'it is recorded as equivalent to or a duplicate of another problem',
  check_incomplete: 'its prior-resolution check is incomplete and needs an operator reassessment',
  // go-v1.10 (#54): an attempt that ended after a definite failure, or that the participant closed.
  screen_failed: 'its prior-resolution screen failed definitely; its evidence is kept and nothing was repeated',
  preparation_failed: 'its solve preparation failed definitely; its evidence is kept and nothing was repeated',
  attempt_closed: 'you closed its interrupted step; its evidence is kept and nothing was repeated',
};

/** Each run's created results workspace, from current and retired scopes of this account's journaled invocations. */
export function recordedWorkspaces(
  invocations: readonly Pick<Invocation, 'workflow' | 'workspace' | 'retired'>[]
): Map<string, string> {
  const workspaces = new Map<string, string>();
  for (const entry of invocations)
    for (const scope of [{ workflow: entry.workflow, workspace: entry.workspace }, ...(entry.retired ?? [])])
      if (scope.workflow?.runId && scope.workspace?.state === 'created')
        workspaces.set(scope.workflow.runId, scope.workspace.path);
  return workspaces;
}
/** One preview line; `path` is an exact results location, shown with the exact path renderer after the line. */
export type PreviewLine = { text: string; path?: string };
/**
 * `workspaces` maps a run ID to the created results workspace this account journal recorded for it. Run IDs, not
 * workflow IDs: a retired pre-solve run and its replacement share one workflow.
 */
export function problemPreviewLines(
  history: ProblemHistory,
  workspaces: ReadonlyMap<string, string> = new Map()
): PreviewLine[] {
  const p = history.problem;
  const lines: PreviewLine[] = [
    { text: `Problem CH-${p.problemNo}: ${sanitizeTerminalText(p.title)}` },
    { text: sanitizeTerminalText(p.statement, { maxLength: 600, multiline: true }) },
  ];
  const others = history.counts.others ? ` Other recorded attempts: ${history.counts.others}.` : '';
  lines.push({ text: `Your earlier attempts on this problem: ${history.counts.own}.${others}` });
  const shown = history.attempts.slice(0, 3);
  for (const attempt of shown) {
    const outcome = attempt.admission && attempt.admission !== 'admitted' ? attempt.admission : attempt.status;
    const results = attempt.results
      .map((result) => `${result.kind.replaceAll('_', ' ')}, review ${result.review.replaceAll('_', ' ')}`)
      .join('; ');
    // Only a location this machine actually created is named (a go path may be custom; another machine's is unknown).
    const recorded = attempt.runId ? workspaces.get(attempt.runId) : undefined;
    lines.push({
      text: `- ${attempt.createdAt.slice(0, 10)} ${attempt.command}: ${outcome.replaceAll('_', ' ')}${results ? ` (${results})` : ''}`,
      ...(recorded ? { path: recorded } : {}),
    });
  }
  if (history.counts.own > shown.length)
    lines.push({ text: `(Showing the newest ${shown.length} of ${history.counts.own}.)` });
  lines.push({
    text:
      history.admission.state === 'eligible'
        ? 'A new attempt starts with a fresh prior-resolution screen, then the same independent solves and critiques as go. It never searches for another problem, and earlier attempts stay as they are.'
        : `This attempt will be recorded but not started: ${selectedReasons[history.admission.reason!]}. Nothing else will be attempted.`,
  });
  return lines;
}

/** The final admission outcome of a selected attempt, or null while it is still admitted work. */
export function selectedOutcomeLine(workflow: ResearchWorkflow): string | null {
  const selected = workflow.selected;
  if (!selected) return null;
  const id = `Attempt ${workflow.id}`;
  if (selected.admission === 'refused')
    return `${id} was recorded but not started: ${selectedReasons[selected.reason!]}. No solver ran and no other problem was attempted.`;
  if (selected.admission === 'screened_out')
    return `${id} stopped at its prior-resolution screen: ${selectedReasons[selected.reason!]}. No solve was started and no other problem was attempted.`;
  if (selected.admission === 'withdrawn') return `${id} was withdrawn before any problem was confirmed.`;
  // go-v1.10 (#54): a settled screen or preparation failure, or the participant's closure, ended the attempt.
  if (selected.admission === 'ended')
    return `${id} ended: ${selectedReasons[selected.reason!]}. No solve was started and no other problem was attempted.`;
  return null;
}
