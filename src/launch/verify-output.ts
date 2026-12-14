// #92 B5: an attempt's stored Lean verification checks as the results folder's verify.md. Each check is the client's
// attestation of a local Lean check; the file says what was checked, by which route, how it ended and what it cost.
import type { VerificationCheck } from '@coldharvest/contracts/go-v2';
import { expandedStatementLink, leanSourceBlock, resultStatementFile } from './verification-statement-text.ts';
import { providerName } from '../ui/names.ts';

import { spendBasis } from './spend-label.ts';

export function verificationSpendBasis(check: Pick<VerificationCheck, 'formalizer' | 'review'>) {
  return spendBasis([check.formalizer.mode, check.review?.route.mode ?? check.formalizer.mode]);
}

const words = (value: string) => value.replaceAll('_', ' ');
/** go-v2.42 (VF): the fidelity checklist items, in the contract's order. */
export const checklistLabels = {
  quantifiers: 'Quantifiers',
  domainsAndTypes: 'Domains and types',
  hypotheses: 'Hypotheses',
  boundsAndConstants: 'Bounds and constants',
  edgeCases: 'Edge cases',
  junkValues: 'Lean junk values',
} as const;
const usd = (microusd: number) => '$' + (microusd / 1_000_000).toFixed(2);
const minutes = (ms: number) => (ms < 60_000 ? Math.round(ms / 1000) + ' s' : Math.round(ms / 60_000) + ' min');

type ClaimScope = NonNullable<NonNullable<VerificationCheck['statement']>['scope']>;

export function publishedHypothesis(item: ClaimScope['hypotheses'][number]) {
  return item.statement + ' (' + [item.paper, item.theorem, item.edition, item.url].join(', ') + ')';
}

export function verificationScopeDetails(scope: ClaimScope, passed = true) {
  return [
    { label: passed ? 'Checked conclusion' : 'Proposed conclusion', value: scope.checked },
    ...scope.omissions.map(({ claim }) => ({ label: 'Outside the Lean statement', value: claim })),
    ...scope.hypotheses.map((item) => ({
      label: passed ? 'Assuming' : 'Proposed hypothesis',
      value: publishedHypothesis(item),
    })),
  ];
}

export function scopedPassLabel(scope: ClaimScope) {
  return scope.hypotheses.length ? 'Lean-verified under cited hypotheses' : 'Lean-verified (core claim)';
}

/** go-v2.52: a passed check whose Lean type is stronger than the catalog problem proved more than it asks. */
export const provesMoreThanAsked = (check: Pick<VerificationCheck, 'status' | 'review'>) =>
  check.status === 'passed' && check.review?.targetVerdict === 'stronger';

/** Every check, newest first. */
export function verifyMarkdown(
  checks: readonly VerificationCheck[],
  readable: ReadonlyMap<string, string> = new Map()
): string {
  const ordered = [...checks].sort((a, b) => b.checkedAt.localeCompare(a.checkedAt) || b.id.localeCompare(a.id));
  const out: string[] = [
    '# Lean verification',
    '',
    'Each check is attested by the client that ran Lean locally; it is not an independent certification.',
    '',
  ];
  for (const check of ordered) {
    const route = check.formalizer;
    const scope = check.statement?.scope;
    out.push(
      `## ${check.status === 'passed' && scope ? scopedPassLabel(scope) : words(check.status)} — ${check.checkedAt}`,
      '',
      `Check ${check.id}. Formalizer: ${providerName(route.provider)} ${route.modelId} (${route.effort}, ${words(route.mode)}).`,
      ''
    );
    if (scope)
      for (const { label, value } of verificationScopeDetails(scope, check.status === 'passed'))
        out.push(label + ': ' + value, '');
    if (provesMoreThanAsked(check))
      out.push('Proves more than asked: the catalog problem’s claim follows from the verified Lean statement.', '');
    if (check.cause) out.push(`Cause: ${check.cause}`, '');
    // go-v2.42 (VF): a re-review judged an earlier check's frozen statement afresh.
    if (check.rereviewedFrom)
      out.push(
        `Re-reviewed the statement of check ${check.rereviewedFrom}` +
          (check.inheritedProof ? '; the proof of that check stands unchanged.' : '.'),
        ''
      );
    if (check.statement) {
      out.push(
        `### Statement ${check.statement.declaration}`,
        '',
        `Source file: ${check.statement.relativePath}${check.statement.origin.kind === 'existing' ? ' (an existing declaration)' : ''}.`,
        '',
        ...(readable.has(check.id) ? [leanSourceBlock(readable.get(check.id)!), ''] : []),
        expandedStatementLink(
          resultStatementFile(check.id),
          check.statement.elaboratedType,
          check.status === 'passed' ? 'approved' : 'recorded'
        ),
        ''
      );
    }
    if (check.review) {
      const { route, verdict, note, scopeReview, targetVerdict, targetNote, checklist, catalogClaim } = check.review;
      // go-v2.42 (VF): the reviewer's model and effort, its verdict on the claim, and its fidelity review against the
      // catalog problem (target verdict, checklist and per-citation reasons).
      out.push(
        `Review by ${providerName(route.provider)} ${route.modelId} (${route.effort}, ${words(route.mode)}): ${verdict ? words(verdict) : 'none'}` +
          (note ? ` — ${note}` : ''),
        ''
      );
      scopeReview?.assessments.forEach(({ verdict: assessed, reason }, index) =>
        out.push(`Citation ${index + 1}: ${words(assessed)} — ${reason}`, '')
      );
      if (targetVerdict)
        out.push(`Against the catalog problem: ${targetVerdict}` + (targetNote ? ` — ${targetNote}` : ''), '');
      // go-v2.52: whether the catalog problem's claim follows from a stronger Lean type.
      if (catalogClaim)
        out.push(
          `The catalog problem’s claim ${catalogClaim.follows ? 'follows' : 'does not follow'} from it — ${catalogClaim.note}`,
          ''
        );
      if (checklist)
        out.push(
          'Fidelity checklist:',
          '',
          ...Object.entries(checklistLabels).map(
            ([key, label]) =>
              `- ${label}: ${checklist[key as keyof typeof checklistLabels].verdict} — ${checklist[key as keyof typeof checklistLabels].reason}`
          ),
          ''
        );
    }
    // go-v2.43 (VF2): the blind back-translation of the Lean type and its judge against the catalog problem.
    if (check.backTranslation) {
      const { translation, judge } = check.backTranslation;
      out.push(
        `Back-translation by ${providerName(translation.route.provider)} ${translation.route.modelId}, shown only the Lean type and its definitions: ` +
          (translation.statement ?? 'none'),
        ''
      );
      if (judge)
        out.push(
          `Back-translation judged against the catalog problem by ${providerName(judge.route.provider)} ${judge.route.modelId}: ${judge.verdict ?? 'none'}` +
            (judge.reason ? ` — ${judge.reason}` : ''),
          ''
        );
    }
    if (check.toolchain) out.push(`Toolchain: Lean ${check.toolchain.lean}, Mathlib ${check.toolchain.mathlib}.`, '');
    if (check.checker)
      out.push(
        `Checker: source audit ${words(check.checker.sourceAudit)}, nonvacuity ${words(check.checker.nonvacuity)}` +
          (check.checker.warnings === null ? '' : `, ${check.checker.warnings} warnings`) +
          '.',
        ''
      );
    out.push(
      `Proof attempts: ${check.proofExecutions.length}. Cap ${usd(check.capMicrousd)}; spent ` +
        // go-v2.28: the server's own label for a known spend that is only a minimum.
        (check.spendMicrousd === null
          ? 'unknown'
          : (check.spendMinimum ? 'at least ' : '') + usd(check.spendMicrousd)) +
        ` ${verificationSpendBasis(check)}; ${minutes(check.elapsedMs)}.`,
      ''
    );
  }
  return out.join('\n');
}
