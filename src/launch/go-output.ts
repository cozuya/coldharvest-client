// #92 B2: the selected target's card and the card an attempt ends on. Each is built from the service's
// records alone; the full statement and the full findings are in the results folder (target.md, README.md).
import {
  breakRecordWorkType,
  refuteClaimWorkType,
  type DifficultyView,
  type targetCardSchema,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import type { Card, CardRow, CardTone, NextAction } from '../ui/card.ts';
import { sanitizeTerminalText } from '../text.ts';
import type { LaunchWorkflow } from './session.ts';
import { displaySourceText, isOeisRecord } from './source-text.ts';
import { sharesRunHistory } from './shared-history.ts';

type TargetCard = z.infer<typeof targetCardSchema>;
export const targetSubject = (card: { title: string; targetNo: number | null }) =>
  [
    card.targetNo === null ? '' : `CH-${card.targetNo}`,
    sanitizeTerminalText(displaySourceText(card.title), { maxLength: 76 }),
  ]
    .filter(Boolean)
    .join(' · ');
type Result = LaunchWorkflow['results'][number];
const words = (value: string) => value.replaceAll('_', ' ');
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
/** A locator that is itself an address (`https://…`), possibly followed by where in it (`(item 2 in the source)`). */
const addressLocator = (locator: string) => /^https?:\/\/\S/i.test(locator);
/**
 * A seed's record path (`rows/2602.01252#2.json`): a relative file in its snapshot, not a place in the source. An
 * address is never one (#156 F–I 1).
 */
const recordPath = (locator: string) =>
  !addressLocator(locator) &&
  !/^[a-z][a-z0-9+.-]*:/i.test(locator) &&
  !/\s/.test(locator) &&
  /\/|\.(?:json|md|ya?ml|txt|tsv|csv)(?:#|$)/i.test(locator);
/** The same words, ignoring only case, spacing and trailing punctuation: `A, B, C` is not `A + B = C` (#156 F–I 8). */
const sameText = (a: string, b: string) => {
  const key = (text: string) => {
    const spaced = text.toLowerCase().replace(/\s+/gu, ' ');
    // Trailing punctuation and spaces, found by one backward scan (an end-anchored pattern is quadratic).
    let end = spaced.length;
    while (end > 0 && ' .,;:!?…'.includes(spaced[end - 1]!)) end--;
    return spaced.slice(0, end).trimStart();
  };
  return key(a) === key(b);
};
type Source = { url: string; role: string; locator: string | null };
/** An absolute http(s) address, as the catalog's source contract requires; `typeDetails` is free JSON. */
const webAddress = (value: string) => {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};
const sourceList = (value: unknown): Source[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is Source =>
          typeof item === 'object' &&
          item !== null &&
          typeof item.url === 'string' &&
          webAddress(item.url) &&
          typeof item.role === 'string' &&
          (item.locator === null || item.locator === undefined || typeof item.locator === 'string')
      )
    : [];
/**
 * #156 F–I 2: the source the question appears in. Among the target's original sources (its own `sourceRefs`, then the
 * status evidence), the one the question's locator belongs to; else the only one. Ambiguous: none.
 */
function questionSource(card: TargetCard): Source | null {
  const originals = [...sourceList(card.typeDetails.sourceRefs), ...card.documentedStatus.sources].filter(
    (source) => source.role === 'original'
  );
  // Matched by locator first, across every citation; then one address, however often it is cited, decides.
  const one = (sources: Source[]) => (new Set(sources.map((source) => source.url)).size === 1 ? sources[0]! : null);
  const located = card.questionLocator ? originals.filter((source) => source.locator === card.questionLocator) : [];
  return located.length ? one(located) : one(originals);
}

/**
 * The server's stand-in explanation for a catalog entry whose source gives none (inventory-menu.ts `noSummary`), matched
 * whole: a real description that begins with the same words is shown.
 */
const noSummaryStandIn = 'The source gives no plain-language summary; the exact statement is the question.';

/**
 * The card of a selected open-problem target: its title, a plain-language explanation when the catalog has
 * one, its documented status and where the question appears. Null for the work types that show their own
 * typed details (refutation, standing record), which keep the full exact display.
 */
export function selectedTargetCard(card: TargetCard): Card | null {
  if (card.workType === refuteClaimWorkType || card.workType === breakRecordWorkType) return null;
  const rows: CardRow[] = [];
  // The claim on screen: the plain-language explanation, or else the opening of the exact statement.
  // An explanation that only repeats the title (a seed row without one) is not shown twice. K2 (CH-144): one that is
  // a copied OEIS record (`%N A386863 …`, `%F …`) is the source's context, not an explanation, so the statement shows.
  // Both read as the website shows them: plain author names and thin spaces, labelled OEIS lines.
  const statement = card.typeDetails.statementMarkdown;
  // The owner's CH-1 run: the catalog's stand-in for a source without a summary is no explanation either; the
  // statement shows instead. (A model gloss, as the website shows, is not in the target card.)
  const explanation =
    card.layExplanation &&
    card.layExplanation.trim() !== noSummaryStandIn &&
    !isOeisRecord(card.layExplanation) &&
    !sameText(displaySourceText(card.layExplanation), displaySourceText(card.title))
      ? displaySourceText(card.layExplanation)
      : null;
  if (explanation) rows.push(sanitizeTerminalText(explanation, { maxLength: 600 }));
  else if (typeof statement === 'string' && statement)
    rows.push({ label: 'Statement', value: sanitizeTerminalText(displaySourceText(statement), { maxLength: 280 }) });
  const status = card.documentedStatus;
  const asOf = status.asOf.value ? ` as of ${status.asOf.value}` : '';
  rows.push({ label: 'Status', value: `${words(status.status)}${asOf}` });
  // Where a reader finds the question: its original source's address, with a locator a reader can follow (a section,
  // a theorem), never the seed's internal record path. A locator that is already an address (the seed's "<link>
  // (item 2 in the source)") is shown as it is. Only the question's own source: other status evidence (a later
  // survey) is a different document.
  const locator = card.questionLocator && !recordPath(card.questionLocator) ? card.questionLocator : null;
  const source = locator && addressLocator(locator) ? null : questionSource(card);
  if (locator && addressLocator(locator)) rows.push({ label: 'Where', value: locator, exact: !/\s/.test(locator) });
  else if (source)
    rows.push({ label: 'Where', value: locator ? `${source.url} (${locator})` : source.url, exact: !locator });
  else if (locator) rows.push({ label: 'Where', value: locator });
  rows.push({
    label: 'Full text',
    value: 'saved as target.md in the results folder; if no folder can be written, shown here when the command ends',
  });
  return { tone: 'info', title: `CH-${card.targetNo} · ${card.title}`, rows };
}

/**
 * The owner's outcome words (2026-12-09), for every outcome the CLI prints: a result that meets its standard is
 * "Solved as stated", or "Refuted as stated" for a target whose standard is a disproof (refute_claim). The stored
 * outcome values are unchanged. `refutes` null: the target's work type could not be read, so the words are neutral
 * (#156 HW-C1 4).
 */
export function outcomeWords(outcome: string, refutes: boolean | null = false): string {
  if (outcome === 'standard_met')
    return refutes === null ? 'Standard met as stated' : refutes ? 'Refuted as stated' : 'Solved as stated';
  if (outcome === 'partial') return 'Partial progress';
  if (outcome === 'not_met') return 'Not solved';
  if (outcome === 'inconclusive') return 'Inconclusive';
  return words(outcome);
}
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * A solve's own outcome, qualified by its reviewed result: a claim of the standard is said as solved (or refuted) only
 * when its result met it, as the end card says it.
 */
export function solveOutcomeWords(
  outcome: string,
  result: Result | undefined,
  refutes: boolean | null = false
): string {
  if (outcome !== 'standard_met' || (result && resultMet(result))) return outcomeWords(outcome, refutes);
  return (
    `Claimed ${lower(outcomeWords(outcome, refutes))}, not confirmed` +
    (result
      ? ` (review: ${words(result.review)}${result.targetMatch ? `, target match: ${words(result.targetMatch)}` : ''})`
      : '')
  );
}

/** Whether a result met its standard: the critic supports it and the match is exact or implies the target. */
export const resultMet = (result: Pick<Result, 'outcome' | 'targetMatch'> & { review: Result['review'] | null }) =>
  result.outcome === 'standard_met' &&
  result.review === 'supports' &&
  ['exact', 'implies_target'].includes(result.targetMatch ?? '');

/**
 * The headline of an attempt's results and the tone of its card. `complete`: the headline states the whole
 * verdict (outcome, review and target match) of every result, so no result row needs to repeat it.
 */
export function resultHeadline(
  results: readonly Result[],
  refutes: boolean | null = false
): { title: string; tone: CardTone; complete: boolean } | null {
  if (!results.length) return null;
  const kinds = new Set(results.map((result) => resultText(result, refutes))).size;
  const met = results.find(resultMet);
  if (met)
    return {
      tone: 'success',
      title: `${outcomeWords('standard_met', refutes)} · supported by critique${kinds === 1 ? (met.targetMatch === 'implies_target' ? ' (implies target)' : ' (exact target match)') : ''}`,
      complete: kinds === 1,
    };
  const claimed = results.find((result) => result.outcome === 'standard_met');
  // A result is not shown as solved without a supporting exact review: say which of the two is missing.
  if (claimed)
    return {
      tone: 'warning',
      title:
        `Claimed ${lower(outcomeWords('standard_met', refutes))}, not confirmed — review: ${words(claimed.review)}` +
        (claimed.targetMatch ? `, target match: ${words(claimed.targetMatch)}` : ''),
      complete: kinds === 1,
    };
  const partial = results.find((result) => result.outcome === 'partial');
  if (partial)
    return {
      tone: 'info',
      title:
        partial.review === 'supports'
          ? 'Partial progress — this run left the full problem open'
          : `${outcomeWords('partial')} — review: ${words(partial.review)}`,
      complete: false,
    };
  // Neither solved nor partial: not solved when any result says so, otherwise inconclusive.
  const notMet = results.some((result) => result.outcome === 'not_met');
  return { tone: 'warning', title: outcomeWords(notMet ? 'not_met' : results[0]!.outcome), complete: false };
}
// #156 HW-C1 5: a claim of the standard without a supporting exact review is said as a claim from its first word, as
// the headline says it.
const resultText = (result: Result, refutes: boolean | null) =>
  (result.outcome === 'standard_met' && !resultMet(result)
    ? `claimed ${lower(outcomeWords(result.outcome, refutes))}, not confirmed`
    : lower(outcomeWords(result.outcome, refutes))) +
  ` · ${result.review === 'supports' ? 'supported' : 'review: ' + words(result.review)}` +
  (result.targetMatch
    ? ` · ${result.targetMatch === 'implies_target' ? 'implies target' : result.targetMatch === 'weaker' ? 'weaker claim' : words(result.targetMatch) + ' match'}`
    : '');

/** Whether the result a headline describes (the best ranked) is partial progress: no result met or claimed the standard. */
export const headlinePartial = (results: readonly Result[]) =>
  results.length > 0 && Math.min(...results.map(headlineRank)) === 2;

/** Runs on the same problem share progress whether or not the next participant has a hint. */
export function continuationStep(command: string, target: string): NextAction {
  const label = sharesRunHistory()
    ? 'Build on earlier work. A new hint is optional.'
    : 'To include work from hinted runs, give a hint at the prompt or with --hint.';
  return { label, command: `${command} run ${target}` };
}

/** The order the headline picks a result in: met, claimed, partial, not solved, then the rest. */
const headlineRank = (result: Result) =>
  resultMet(result)
    ? 0
    : result.outcome === 'standard_met'
      ? 1
      : result.outcome === 'partial'
        ? 2
        : result.outcome === 'not_met'
          ? 3
          : 4;

/**
 * Every distinct result, said as it is recorded (outcome, review and target match), unless the headline already
 * states all of it. A headline never hides a verdict detail such as a different target match. The owner's CH-1 run:
 * each row is labelled with its solver as the website names it (`solvers`, by the result's task), the headline's
 * result first; a result whose solver could not be read is labelled as before.
 */
export function resultRows(
  results: readonly Result[],
  headlineComplete: boolean,
  refutes: boolean | null = false,
  solvers: ReadonlyMap<string, string> = new Map()
): CardRow[] {
  if (headlineComplete) return [];
  const rows = new Map<string, { label: string; text: string; count: number }>();
  // Every row says whether its result is solved by the same rule as the headline: a claim without a supporting exact
  // (or implying) review is never shown as solved.
  for (const result of [...results].sort((a, b) => headlineRank(a) - headlineRank(b))) {
    const solver = solvers.get(result.taskId);
    const label = solver ? sanitizeTerminalText(solver, { maxLength: 60 }) : 'Result';
    const text = resultText(result, refutes);
    const key = label + '\u0000' + text;
    const row = rows.get(key);
    if (row) row.count++;
    else rows.set(key, { label, text, count: 1 });
  }
  return [...rows.values()].map(({ label, text, count }) => ({
    label,
    value: count > 1 ? `${text} (${count} results)` : text,
  }));
}

/** R2: a re-critique's verdict on the result it reviewed, as its review is recorded. */
export function verdictRows(results: readonly Result[]): CardRow[] {
  return results.map((result) => ({
    label: 'Verdict',
    value: verdictWords[result.review] ?? words(result.review),
  }));
}
const verdictWords: Record<string, string> = {
  supports: 'the critic supports the result',
  blocking_objection: 'the critic raised a blocking objection',
  inconclusive: 'the critique was inconclusive',
  unavailable: 'no review: the critique did not complete, and another may be requested',
  pending: 'not yet reviewed',
};

export interface FindingView {
  readonly kind: string;
  readonly status: string;
  readonly statement: string;
}
const standing: Record<string, string> = {
  claimed: 'claimed',
  critic_supported: 'supported',
  critic_objected: 'objected to',
  formally_checked: 'formally checked',
};

/** 0.1.34: what a solved run showed, in its solver's own sentences: the first row of its card. */
export const answerRow = (answer: string): CardRow => ({
  label: 'Answer',
  value: sanitizeTerminalText(answer, { maxLength: 300 }),
  highlight: true,
});

/**
 * The headline proof of a run (supported first) and its findings counted by kind and standing. A solved run's headline
 * is never an approach that failed on the way (CH-206096).
 */
export function findingRows(findings: readonly FindingView[], complete: boolean, solved = false): CardRow[] {
  // Unread findings say nothing about this attempt: it may have added none.
  if (!findings.length)
    return complete
      ? []
      : [{ label: 'Findings', value: 'none among the most recent read; the target has more on record than were read' }];
  const rows: CardRow[] = [];
  const supported = (finding: FindingView) =>
    finding.status === 'critic_supported' || finding.status === 'formally_checked';
  const lead =
    findings.find((item) => item.kind === 'proof' && supported(item)) ??
    findings.find((item) => supported(item) && !(solved && ['failed_approach', 'obstacle'].includes(item.kind))) ??
    findings.find((item) => item.kind === 'proof');
  if (lead) {
    const kind = words(lead.kind);
    const status = standing[lead.status] ?? words(lead.status);
    rows.push({
      label:
        lead.status === 'critic_objected'
          ? 'Proof contested by critic'
          : status.charAt(0).toUpperCase() + status.slice(1) + ' ' + kind,
      value: sanitizeTerminalText(lead.statement, { maxLength: 200 }),
      // Keep disputed or unconfirmed claims with the findings list, out of the headline.
      highlight: supported(lead),
    });
  }
  const counts = new Map<string, number>();
  for (const finding of findings) {
    const key = `${words(finding.kind)} ${standing[finding.status] ?? words(finding.status)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  rows.push({
    label: 'Findings',
    value:
      [...counts].map(([key, count]) => `${count} ${key}`).join(' · ') +
      (complete ? '' : ' (more may be on record)') +
      ' — full list in README.md',
  });
  return rows;
}

export interface SummaryView {
  readonly attemptCount: number;
  readonly difficulty?: DifficultyView | undefined;
  readonly standingOutcome: string | null;
  readonly combinedRating: number | null;
  readonly adjudicatedRating: number | null;
}
/** The target's difficulty change, and its record when it has more than this attempt. */
export function difficultyText(view: DifficultyView): string {
  const estimate = view.estimatedStars === null ? 'unrated' : view.estimatedStars + '/5';
  return (
    'Estimated ' +
    estimate +
    ' · Demonstrated: ' +
    (view.band ? words(view.band) : 'unknown') +
    (view.critique ? ' · Critique: ' + words(view.critique) : '') +
    (view.lean ? ' · Lean: ' + view.lean : '')
  );
}
export function summaryRows(summary: SummaryView, refutes = false, hinted = false): CardRow[] {
  const rows: CardRow[] = [];
  // The owner's CH-1 run: a hinted run leaves the target unattempted, as the website says, and the card says why.
  if (summary.difficulty)
    rows.push({
      label: 'Difficulty',
      value:
        difficultyText(summary.difficulty) +
        (hinted && summary.difficulty.band === 'unattempted'
          ? " (no unhinted attempts on the target's current version: hinted runs do not count toward difficulty)"
          : ''),
    });
  else if (summary.combinedRating !== null || summary.adjudicatedRating !== null)
    rows.push({
      label: 'Difficulty',
      value:
        summary.combinedRating !== null && summary.adjudicatedRating !== null
          ? `${summary.combinedRating} → ${summary.adjudicatedRating} (1–5, before → after review)`
          : summary.combinedRating !== null
            ? `${summary.combinedRating} before attempts (1–5)`
            : `${summary.adjudicatedRating} after review (1–5)`,
    });
  if (summary.attemptCount > 1)
    rows.push({
      label: 'Record',
      value:
        `${plural(summary.attemptCount, 'attempt')} on this target` +
        (summary.standingOutcome ? `; standing outcome: ${lower(outcomeWords(summary.standingOutcome, refutes))}` : ''),
    });
  return rows;
}

/** A single recommendation, based on what is known about the attempt, never a promise of publication. */
export function runAction(
  command: string,
  selector: string | null,
  guest: boolean,
  continuation: NextAction | null,
  /** go-v2.63: what the novelty check names to keep an attempt's narrowing (`--formalizer <provider>`), or ''. */
  noveltyFlags = ''
): NextAction | null {
  if (selector && guest)
    return {
      label: 'Sign in or create an account here and choose to attach this guest research before checking it.',
      command: `${command} login`,
    };
  if (continuation) return continuation;
  return selector
    ? { label: 'Search for earlier work on this result', command: `${command} novelty ${selector}${noveltyFlags}` }
    : null;
}
