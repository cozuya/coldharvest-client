// What is on record for a target, as the participant is shown it: before a selected attempt works on it
// (earlier attempts and findings, and whether this attempt is given them) and when an attempt ends (what
// this run added, with each finding's standing after review). Display only: every line is built from the
// service's own records, and nothing here decides an attempt.
import {
  attemptHistorySchema,
  profileLimitRule,
  type ExecutionProfile,
  findingViewSchema,
  targetSummarySchema,
  type ExecutionObservation,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import type { CapacityStop, ScratchFile } from '../providers/types.ts';
import { difficultyText, outcomeWords } from './go-output.ts';
import { terminalShowsVerbatim } from '../text.ts';
import type { LaunchSession } from './session.ts';
import type { LaunchTransfer } from './transfer.ts';

type Summary = z.infer<typeof targetSummarySchema>;
type Finding = z.infer<typeof findingViewSchema>;
type Attempt = z.infer<typeof attemptHistorySchema>;
/** How a finding stands after review, in the participant's words. */
const standing: Record<Finding['status'], string> = {
  // A claim may have been reviewed inconclusively; the status alone does not say it was not reviewed.
  claimed: 'claimed',
  critic_supported: 'supported by the critic',
  critic_objected: 'objected to by the critic',
  formally_checked: 'formally checked',
};
const words = (value: string) => value.replaceAll('_', ' ');
const day = (instant: string) => instant.slice(0, 10);
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
/** One line of a finding's statement: its first line, shortened. */
const excerpt = (text: string, limit = 160) => {
  const line = text.split('\n', 1)[0]!.trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};
/** How many earlier findings and attempts are listed; the counts above them are always complete. */
export const shownFindings = 8,
  shownAttempts = 5;

export interface TargetRecord {
  summary: Summary;
  /** The target's findings and attempts, most recent first as the service orders them, up to what was asked. */
  findings: Finding[];
  attempts: Attempt[];
  /** Whether the target has more findings on record, by its summary's count, than were read. */
  more: boolean;
}
/** History pages read at most for one display; a page holds up to 100 records of each kind. */
const historyPages = 40;
/**
 * Reads a target's summary and its history, following the service's cursor until `shown` findings and
 * attempts are read or the history ends. A page mixes attempts, findings and results, so the findings of a
 * target with many attempts are not on its first page.
 */
export async function readTargetRecord(
  session: LaunchSession,
  transfer: LaunchTransfer,
  targetRef: string,
  signal: AbortSignal,
  shown: { findings: number; attempts: number; run?: string } = { findings: shownFindings, attempts: shownAttempts }
): Promise<TargetRecord> {
  const findings: Finding[] = [],
    attempts: Attempt[] = [];
  let summary: Summary | null = null,
    cursor: string | null = null,
    own = false,
    past = false;
  const read = (from: string | null) =>
    session.service.call(
      'getTargetHistory',
      { targetRef },
      undefined,
      session.receipt,
      signal,
      from === null ? {} : { cursor: from }
    );
  // The summary states how many findings and attempts exist, so the reading stops as soon as what was
  // asked for, or all there is, has been read: never page after page for records the target does not have.
  let wanted = { findings: shown.findings, attempts: shown.attempts },
    total = Number.POSITIVE_INFINITY;
  for (let page = 0; page < historyPages; page++) {
    const history = await read(cursor);
    if (summary === null) {
      summary = await transfer.json(history.summary, targetSummarySchema, signal);
      total = summary.findings.reduce((sum, entry) => sum + entry.count, 0);
      wanted = {
        findings: Math.min(shown.findings, total),
        attempts: Math.min(shown.attempts, summary.attemptCount),
      };
    }
    for (const entry of history.findings) {
      if (past || findings.length >= wanted.findings) continue;
      const finding = await transfer.json(entry.record, findingViewSchema, signal);
      findings.push(finding);
      // Findings come newest first, so once the run asked for has been read and an older run's finding
      // follows, all of that run's findings have been read: nothing more is fetched for the display.
      if (shown.run !== undefined && finding.runId === shown.run) own = true;
      else if (shown.run !== undefined && own) past = true;
    }
    for (const entry of history.attempts)
      if (attempts.length < wanted.attempts)
        attempts.push(await transfer.json(entry.record, attemptHistorySchema, signal));
    cursor = history.nextCursor;
    if (cursor === null || ((past || findings.length >= wanted.findings) && attempts.length >= wanted.attempts)) break;
  }
  // `more`: the target has findings on record beyond those read (by the summary's own count) that could
  // still matter: not when the run asked for was read to its end.
  return { summary: summary!, findings, attempts, more: !past && total > findings.length };
}

/** The counts of a target's record: attempts, standing outcome, ratings, findings by kind and standing. */
export function summaryLines(summary: Summary, refutes = false): string[] {
  const lines = [
    `On record for this target: ${plural(summary.attemptCount, 'attempt')}` +
      (summary.latestActivityAt ? `, latest activity ${day(summary.latestActivityAt)}` : '') +
      (summary.standingOutcome
        ? `; standing outcome: ${outcomeWords(summary.standingOutcome, refutes).toLowerCase()}`
        : '') +
      '.',
  ];
  if (summary.difficulty) {
    const view = summary.difficulty;
    lines.push('Difficulty: ' + difficultyText(view));
    const route = (r: { provider: string | null; model: string | null; effort: string | null }) =>
      [r.provider, r.model, r.effort].filter(Boolean).join(' ') || 'route unrecorded';
    for (const estimate of view.estimates)
      lines.push(
        '  ' +
          words(estimate.role) +
          ' estimate (' +
          route(estimate) +
          '): ' +
          estimate.stars +
          '/5' +
          (estimate.assumedSolve ? ', assuming ' + route(estimate.assumedSolve) : '') +
          '.'
      );
    for (const assessment of view.postAttempt)
      lines.push(
        '  After attempt (' + words(assessment.role) + ', ' + route(assessment) + '): ' + excerpt(assessment.rationale)
      );
  } else if (summary.combinedRating !== null || summary.adjudicatedRating !== null)
    lines.push(
      `Difficulty ratings (1–5): ${[
        summary.combinedRating === null ? null : `before attempts ${summary.combinedRating}`,
        summary.adjudicatedRating === null ? null : `after review ${summary.adjudicatedRating}`,
      ]
        .filter(Boolean)
        .join(', ')}.`
    );
  const total = summary.findings.reduce((sum, entry) => sum + entry.count, 0);
  lines.push(
    total
      ? `Findings on record: ${summary.findings
          .filter((entry) => entry.count > 0)
          .map((entry) => `${entry.count} ${words(entry.kind)} (${standing[entry.status]})`)
          .join('; ')}.`
      : 'No findings are on record yet.'
  );
  return lines;
}
const findingLine = (finding: Finding) =>
  `  - ${words(finding.kind)} (${standing[finding.status]}): ${excerpt(finding.statement)}`;
/**
 * What a selected attempt is shown before it works: the record's counts, the most recent findings and
 * attempts, and whether the models are given the earlier findings (`fresh` withholds them).
 */
export function previewLines(record: TargetRecord, fresh: boolean, refutes = false): string[] {
  const lines = summaryLines(record.summary, refutes);
  const total = record.summary.findings.reduce((sum, entry) => sum + entry.count, 0);
  if (record.findings.length) {
    lines.push(
      record.findings.length < total
        ? `Earlier findings (the most recent ${record.findings.length} of ${total}):`
        : 'Earlier findings:'
    );
    lines.push(...record.findings.map(findingLine));
  }
  if (record.attempts.length) {
    lines.push(
      record.attempts.length < record.summary.attemptCount
        ? `Earlier attempts (the most recent ${record.attempts.length} of ${record.summary.attemptCount}):`
        : 'Earlier attempts:'
    );
    for (const attempt of record.attempts)
      lines.push(
        `  - ${day(attempt.createdAt)} ${attempt.command}: ${words(attempt.status)}` +
          (attempt.resultIds.length ? `, ${plural(attempt.resultIds.length, 'result')}` : '') +
          (attempt.reason ? ` (${excerpt(attempt.reason, 80)})` : '')
      );
  }
  if (total)
    lines.push(
      fresh
        ? 'This attempt starts fresh: the earlier findings are not given to the models.'
        : // What is actually supplied is the attempt's own frozen selection: findings that do not fit its
          // input budget are left out, and the attempt records which.
          'The attempt builds on earlier findings: the models are given those that fit its input budget, and the attempt records which were supplied and which were left out.'
    );
  return lines;
}
function scratchSize(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = bytes;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit++;
  }
  return unit ? `${Number(scaled.toFixed(2))} ${units[unit]} (${bytes.toLocaleString('en-US')} bytes)` : `${bytes} B`;
}

/** Display the route's enforcement rule even when a completed answer survived a crossing. */
export function crossingLines(
  crossings: ExecutionObservation['crossings'],
  profile: ExecutionProfile,
  largest?: ScratchFile,
  capacity?: CapacityStop
): string[] {
  const lines: string[] = [];
  for (const { limit, observed, value } of crossings) {
    const rule = profileLimitRule(profile, limit);
    if (rule === 'not_applicable') continue;
    const label = rule === 'hard' ? 'hard limit' : rule === 'capture' ? 'capture limit' : 'guidance';
    if (limit !== 'scratchBytes') {
      lines.push(`observed ${limit} ${observed} (${label} ${value}).`);
      continue;
    }
    lines.push(`scratch usage ${scratchSize(observed)} exceeded the ${label} of ${scratchSize(value)}.`);
  }
  if (capacity) {
    const location =
      capacity.root === 'runtime'
        ? 'runtime volume'
        : capacity.root === 'research'
          ? 'workspace volume'
          : capacity.root === 'evidence'
            ? 'evidence volume'
            : 'shared scratch volume';
    lines.push(
      capacity.reason === 'already_reserved'
        ? `other solve lanes have reserved the available space on the ${location} (${scratchSize(capacity.observed)} free, protected space ${scratchSize(capacity.bound)}).`
        : capacity.reason === 'evidence_reserve'
          ? `${location} had ${scratchSize(capacity.observed)} free against ${scratchSize(capacity.bound)} needed for evidence and the host reserve.`
          : capacity.reason === 'host_reserve'
            ? `${location} had ${scratchSize(capacity.observed)} free against a host reserve of ${scratchSize(capacity.bound)}.`
            : `${location} used ${scratchSize(capacity.observed)} against a local scratch allowance of ${scratchSize(capacity.bound)}.`
    );
  }
  if (
    (capacity ||
      crossings.some((c) => c.limit === 'scratchBytes' && profileLimitRule(profile, c.limit) !== 'not_applicable')) &&
    largest &&
    terminalShowsVerbatim(largest.path) &&
    !/[\t\r\n]/u.test(largest.path)
  ) {
    const root = largest.root === 'runtime' ? 'runtime directory' : 'workspace';
    lines.push(
      `largest file at final capture (${root}): ${JSON.stringify(largest.path)}, ${scratchSize(largest.bytes)}.`
    );
  }
  return lines;
}
