// Terminal wording for a go-v2 resolver proposal. Confirming binds the whole proposal by digest, so every
// field of the proposed target is shown before the question is asked: nothing truncated, nothing reflowed in
// the blocks that define the problem, and invisible characters shown as visible tokens.
import type { z } from 'zod';
import {
  breakRecordWorkType,
  refuteClaimWorkType,
  standingRecordLeanPlanSchema,
  standingRecordSchema,
  type StandingRecord,
  type proposalSchema,
  type targetCardSchema,
} from '@coldharvest/contracts/go-v2';
import { exactBlock, exactLine, type ProposalLine } from '../ui/target.ts';

type Output = z.infer<typeof proposalSchema>['output'];
type Source = Pick<NonNullable<Output['candidate']>['sources'][number], 'url' | 'title' | 'locator' | 'role'> & {
  sourceId?: string | null | undefined;
};
// #67 H02: a date is shown at the precision recorded, which its own form already says (2026, 2026-11, 2026-11-17).
const date = (value: { precision: string; value: string | null }) =>
  value.value === null ? 'not reported' : exactLine(value.value);
/**
 * An instant the model stated as midnight or noon UTC exactly is a day it recorded in an instant field (the
 * contract has no day-precision instant): it is shown as that day, and the recorded time is named as a
 * placeholder rather than read as an exact time of day. What Yes binds stays fully stated.
 */
export function instantLine(value: string): string {
  const day = /^(\d{4}-\d{2}-\d{2})T(00|12):00:00\.000Z$/.exec(value);
  return day ? `${day[1]} (recorded as ${day[2]}:00 UTC, a placeholder, not a time of day)` : exactLine(value);
}
/**
 * The documented status, with its as-of date unless the status text already says "as of" that exact date: the
 * same value, standing alone (`as of 2016` is not `as of 2016-05`, and `2016` inside `A201634` or `since 2016`
 * is not an as-of date). Yes binds the as-of field, so anything short of that statement shows it.
 */
function statusLine(status: string, asOf: { precision: string; value: string | null }): string {
  const value = asOf.value?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stated =
    value !== undefined && new RegExp(`(?:^|[^\\p{L}\\p{N}])as of ${value}(?![\\p{N}-])`, 'iu').test(status);
  return `Documented status: ${exactLine(status)}${stated ? '' : `, as of ${date(asOf)}`}`;
}
const source = (label: string, value: Source): ProposalLine => ({
  // go-v2.2 (#67 H05): a stated identifier of the work is part of what Yes binds.
  text: `${label} (${value.role}): ${exactLine(value.title ?? 'Untitled source')} — ${exactLine(value.url)}${value.locator ? ` (${exactLine(value.locator)})` : ''}${value.sourceId ? `; identifier ${exactLine(value.sourceId)}` : ''}`,
});
const list = (label: string, values: readonly string[]): ProposalLine[] =>
  values.length ? [{ text: `${label}: ${values.map(exactLine).join('; ')}` }] : [];

function standingRecordLines(
  { problem, baseline }: StandingRecord,
  leanEligible: boolean | null | undefined,
  leanPlan: z.infer<typeof standingRecordLeanPlanSchema> | null | undefined
): ProposalLine[] {
  const { numerator, denominator } = baseline.value;
  const value = denominator === '1' ? numerator : `${numerator}/${denominator}`;
  const direction = problem.metric.direction === 'minimize' ? 'less than' : 'greater than';
  const lines: ProposalLine[] = [
    { text: `Break a standing record. Source edition ${exactLine(baseline.sourceVersion)}.` },
    source('Incumbent source', baseline.source),
    {
      text: `Incumbent ${value} ${exactLine(problem.metric.unit)}. The new value must be strictly ${direction} ${value}.`,
    },
    { text: `Metric ${exactLine(problem.metric.quantity)} (${problem.metric.kind}).` },
    ...list('Incumbent holders', baseline.holders),
    ...exactBlock('Record family', problem.family),
    ...list(
      'Parameters',
      problem.parameters.map(({ name, value }) => `${name} = ${value}`)
    ),
    ...exactBlock('Domain', problem.domain),
    ...exactBlock('Constraints', problem.constraints),
    ...exactBlock('Permitted methods', problem.permittedMethods),
  ];
  if (baseline.sourceSnapshotSha256) lines.push({ text: `Source snapshot SHA-256 ${baseline.sourceSnapshotSha256}.` });
  const suitability = leanEligible === true ? 'eligible' : leanEligible === false ? 'ineligible' : 'undetermined';
  lines.push({ text: `Lean suitability forecast ${suitability}.` });
  if (leanPlan)
    lines.push(
      ...exactBlock('Lean theorem or certificate', leanPlan.statement),
      ...exactBlock('Lean checking method', leanPlan.method),
      ...exactBlock('Lean strict comparison', leanPlan.strictComparison)
    );
  return lines;
}

/**
 * `offered` is the catalog the resolver was shown, when it could be read: a choice of an entry that is not ready
 * for a solve is a completion (#67 H08), and Yes then adds a new version to that public entry, so it says so.
 */
export function launchProposalLines(
  output: Output,
  offered: readonly z.infer<typeof targetCardSchema>[] = []
): ProposalLine[] {
  const lines: ProposalLine[] = [{ text: `Resolver outcome: ${output.outcome}` }];
  const target = output.candidate;
  const chosen = output.catalogChoice === null ? null : offered.find((card) => card.targetId === output.catalogChoice);
  if (target) {
    lines.push({
      text:
        output.catalogChoice === null
          ? `Proposed target, recorded from your description: ${exactLine(target.title)}`
          : chosen && !chosen.solveReady
            ? `Proposed completion of catalog target CH-${chosen.targetNo} (catalog title: ${exactLine(chosen.title)}): ${exactLine(target.title)}. Confirming adds what follows as its next version, ready for a solve. Its earlier versions and history stay as they are.`
            : `Proposed existing catalog target: ${exactLine(target.title)}`,
    });
    lines.push(...exactBlock('Exact statement', target.statement));
    lines.push(...exactBlock('Assumptions', target.assumptions));
    lines.push(...exactBlock('Resolution criteria', target.resolutionCriteria));
    lines.push(...exactBlock('Success standard', target.successStandard));
    lines.push(...exactBlock('Scope', target.scope));
    lines.push(...exactBlock('Plain-language explanation', target.layExplanation));
    lines.push({ text: statusLine(target.documentedStatus.status, target.documentedStatus.asOf) });
    lines.push(...exactBlock('Status on record', target.documentedStatus.statement));
    for (const value of target.documentedStatus.sources) lines.push(source('Status source', value));
    lines.push(...exactBlock("Resolver's rationale", target.rationale));
    if (target.workType === refuteClaimWorkType) {
      lines.push({ text: `Work type: Refute an accepted claim. Source edition: ${exactLine(target.sourceVersion)}.` });
      lines.push({ text: `First asserted: ${date(target.firstPosed)}.` });
    } else if (target.workType === breakRecordWorkType) {
      lines.push(...standingRecordLines(target.standingRecord, target.leanEligible, target.leanPlan));
      lines.push({ text: `First recorded ${date(target.firstPosed)}.` });
    } else lines.push({ text: `Work type: ${target.workType}. First posed: ${date(target.firstPosed)}.` });
    lines.push(
      ...list(
        'Fields',
        target.fields.map((field) => `${field.key} (${field.originalLabel})`)
      )
    );
    lines.push(...list('Topics', target.topics));
    lines.push(...list('Also known as', target.aliases));
    lines.push(...list('Authors', target.authors));
    const locatorLabel =
      target.workType === refuteClaimWorkType
        ? 'Where the claim appears'
        : target.workType === breakRecordWorkType
          ? 'Where the record appears'
          : 'Where the question appears';
    lines.push({ text: `${locatorLabel}: ${exactLine(target.questionLocator)}` });
    lines.push(...list('Canonical source identifiers', target.canonicalSourceIds));
    for (const value of target.sources) lines.push(source('Source', value));
    // go-v2.2 (#67 H06): the candidate's stated relation to each near-duplicate it was shown.
    for (const related of target.relatedTargets)
      if (related.relation === 'possible_duplicate')
        lines.push({ text: `Possible duplicate of catalog target CH-${related.targetNo}` });
      // The distinction is free text that Yes binds: shown as written, line breaks included.
      else lines.push(...exactBlock(`Distinct from catalog target CH-${related.targetNo}`, related.distinction ?? ''));
  }
  if (output.catalogChoice !== null) lines.push({ text: `Catalog target chosen: ${exactLine(output.catalogChoice)}` });
  if (output.note) lines.push(...exactBlock(target ? 'Resolver note' : 'What is needed', output.note));
  for (const alternative of output.alternatives)
    lines.push(...exactBlock('Possible reading', `${alternative.summary}\nHow it differs: ${alternative.distinction}`));
  // What the resolver looked at is part of what Yes binds, including a source it found not to match.
  const { retrieval } = output;
  lines.push({ text: `Resolver's search, checked ${instantLine(retrieval.checkedAt)}` });
  lines.push(...exactBlock('What was checked', retrieval.checkScope));
  for (const value of retrieval.sources) {
    lines.push(source('Retrieved source', value));
    lines.push({
      text: `Retrieved ${instantLine(value.retrievedAt)}; matches the exact statement: ${value.matchesExactStatement ? 'yes' : 'no'}`,
    });
    lines.push(...exactBlock('Finding', value.finding));
  }
  for (const lead of retrieval.materialLeads) {
    lines.push({ text: `Lead ${exactLine(lead.id)}: ${lead.disposition}, access ${lead.access}` });
    lines.push(source('Lead source', lead.source));
    if (lead.comparison !== null) lines.push(...exactBlock('Comparison with the exact statement', lead.comparison));
  }
  for (const lead of retrieval.unresolvedLeads) lines.push(...exactBlock('Unresolved lead', lead));
  return lines;
}

/**
 * The target an attempt works on, shown once it is selected (for `go`, after the prior-resolution screen
 * passed). It asks nothing: the participant is told what the providers are now called for.
 */
export function targetCardLines(card: z.infer<typeof targetCardSchema>): ProposalLine[] {
  const lines: ProposalLine[] = [
    { text: `Selected target CH-${card.targetNo} (version ${card.versionNo}): ${exactLine(card.title)}` },
  ];
  const refutation = card.workType === refuteClaimWorkType;
  if (refutation && typeof card.typeDetails.sourceVersion === 'string') {
    lines.push({
      text: `Work type: Refute an accepted claim. Source edition: ${exactLine(card.typeDetails.sourceVersion)}.`,
    });
  }
  const record = card.workType === breakRecordWorkType;
  if (record) {
    const pinned = standingRecordSchema.safeParse(card.typeDetails.standingRecord).data;
    const plan = standingRecordLeanPlanSchema.safeParse(card.typeDetails.leanPlan).data;
    if (pinned) lines.push(...standingRecordLines(pinned, card.leanEligible, plan));
  }
  for (const [label, key] of [
    ['Exact statement', 'statementMarkdown'],
    ['Assumptions', 'assumptionsMarkdown'],
    ['Resolution criteria', 'resolutionCriteriaMarkdown'],
  ] as const) {
    const value = card.typeDetails[key];
    if (typeof value === 'string' && value) lines.push(...exactBlock(label, value));
  }
  if (card.successStandard) lines.push(...exactBlock('Success standard', card.successStandard));
  if (card.scope) lines.push(...exactBlock('Scope', card.scope));
  if (card.questionLocator) {
    const locatorLabel = refutation
      ? 'Where the claim appears'
      : record
        ? 'Where the record appears'
        : 'Where the question appears';
    lines.push({ text: `${locatorLabel}: ${exactLine(card.questionLocator)}` });
  }
  return lines;
}
