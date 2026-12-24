// #92 B5: an attempt's stored Lean verification checks as the results folder's verify.md. Each check is the client's
// attestation of a local Lean check; the file says what was checked, by which route, how it ended and what it cost.
import type { VerificationCheck } from '@coldharvest/contracts/go-v2';
import { expandedStatementLink, leanSourceBlock, resultStatementFile } from './verification-statement-text.ts';
import { providerName } from '../ui/names.ts';
import type { CardRow, CardTone } from '../ui/card.ts';
import { disputedByUnavailable, passedFidelity, fidelityLine } from './verification-fidelity.ts';

import { spendBasis } from './spend-label.ts';

export function verificationSpendBasis(
  check: Pick<VerificationCheck, 'formalizer' | 'review'> &
    Partial<Pick<VerificationCheck, 'reusedApprovalFrom' | 'rereviewedFrom'>>
) {
  // go-v2.61: a supplied formalization spends only its review; #179 W8l: a re-review only its review lane, and a
  // reused approval's check only its proof.
  return spendBasis(
    [
      check.rereviewedFrom ? undefined : check.formalizer?.mode,
      check.reusedApprovalFrom ? undefined : (check.review?.route.mode ?? check.formalizer?.mode),
    ].filter((mode): mode is NonNullable<typeof mode> => mode !== undefined)
  );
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

/**
 * Whether a check's scope prose describes what Lean checked: a pass whose statement the reviews confirmed. go-v2.57: a
 * pass labelled weaker, different or disputed may rest on a scope the review rejected, which stays proposed.
 */
export const scopeConfirmed = (check: Pick<VerificationCheck, 'status' | 'fidelity'>) =>
  check.status === 'passed' &&
  (!check.fidelity || check.fidelity.label === 'matches' || check.fidelity.label === 'stronger');

export function scopedPassLabel(scope: ClaimScope) {
  return scope.hypotheses.length ? 'Lean-checked under cited hypotheses' : 'Lean-checked (core claim)';
}

/**
 * A re-review that ended without approving the statement, as a heading and what it leaves standing; null for any other
 * check. It ran no Lean, so it is never a failed Lean check, and the earlier check keeps its own record.
 */
export function unconfirmedRereview(
  check: Pick<VerificationCheck, 'status'> &
    Partial<Pick<VerificationCheck, 'rereviewedFrom' | 'proofExecutions' | 'checker'>>
) {
  if (!check.rereviewedFrom || check.status === 'passed' || check.checker || check.proofExecutions?.length) return null;
  return {
    title: check.status === 'failed' ? 'The re-review did not confirm the statement' : 'The re-review did not finish',
    earlier: 'Check ' + check.rereviewedFrom + ' keeps its Lean pass and its record. This re-review did not run Lean.',
  };
}

/** A mechanical pass and agreement about the statement are independent facts. Leave the report unchanged. */
export function verificationOutcome(
  check: Pick<VerificationCheck, 'status' | 'statement' | 'review' | 'backTranslation' | 'fidelity'> &
    Parameters<typeof unconfirmedRereview>[0]
) {
  const rows: CardRow[] = [];
  const { status, statement, fidelity } = check;
  const scope = statement?.scope;
  let tone: CardTone = status === 'passed' ? 'success' : status === 'failed' ? 'stop' : 'warning';
  let title = status === 'passed' && scope ? scopedPassLabel(scope) : 'Lean verification ' + status;
  if (status === 'passed' && fidelity && statement) {
    // #179: a label disputed only by a missing blind verdict says so; it is not a disagreement.
    const unavailable = disputedByUnavailable(check);
    // Resting on cited theorems or leaving something out, even a match is no full proof.
    const scoped = scope?.hypotheses.length || scope?.omissions.length ? scopedPassLabel(scope) : null;
    const limitation = {
      matches: scoped,
      stronger: scoped,
      weaker: 'Weaker than the original claim',
      different: 'Different from the original claim',
      disputed: unavailable
        ? unavailable === 'judge'
          ? 'Statement match unconfirmed: judge unavailable'
          : 'Statement match unconfirmed: back-translation unavailable'
        : 'Statement match disputed',
    }[fidelity.label];
    title = limitation ?? 'Lean checked the proof locally';
    if (limitation) {
      tone = 'warning';
      rows.push({ label: 'Proof', value: 'Passed local Lean check' });
    }
    rows.push({
      label: 'Statement',
      value: fidelityLine(
        fidelity.label,
        check.review,
        check.backTranslation,
        fidelity.unread,
        statement,
        'Model review'
      ),
    });
  }
  const unconfirmed = unconfirmedRereview(check);
  if (unconfirmed) {
    tone = 'warning';
    title = unconfirmed.title;
    rows.push({ label: 'Earlier check', value: unconfirmed.earlier });
  }
  if (scope) rows.push(...verificationScopeDetails(scope, scopeConfirmed(check)));
  return { tone, title, rows };
}

/**
 * A pass whose review found the statement stronger with the answer to the catalog problem following from it. go-v2.57:
 * such a statement may carry another label (the judge disagreed), and one whose answer does not follow can pass too;
 * neither proves more than asked.
 */
export const provesMoreThanAsked = (check: Pick<VerificationCheck, 'status' | 'review' | 'fidelity'>) =>
  check.status === 'passed' &&
  check.review?.targetVerdict === 'stronger' &&
  check.review.catalogClaim?.follows === true &&
  (!check.fidelity || check.fidelity.label === 'stronger');

/**
 * What a review of a stronger statement said of the answer to the catalog problem, for a proof and a disproof alike. An
 * earlier review of a disproof was asked about the assertion it refutes, so a `false` is said as what was not confirmed.
 */
export const catalogClaimText = ({ follows }: { follows: boolean }) =>
  follows
    ? 'The full answer to the catalog problem follows from it'
    : 'The review did not confirm that the full answer to the catalog problem follows from it';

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
      `## ${unconfirmedRereview(check)?.title ?? passedFidelity(check)?.title ?? (check.status === 'passed' && scope ? scopedPassLabel(scope) : words(check.status))} — ${check.checkedAt}`,
      '',
      route
        ? `Check ${check.id}. Formalizer: ${providerName(route.provider)} ${route.modelId} (${route.effort}, ${words(route.mode)}).`
        : `Check ${check.id}. Formalization supplied by the participant.`,
      ''
    );
    if (scope)
      for (const { label, value } of verificationScopeDetails(scope, scopeConfirmed(check)))
        out.push(label + ': ' + value, '');
    const fidelity = passedFidelity(check);
    if (fidelity) out.push(fidelity.line + '.', '');
    if (provesMoreThanAsked(check))
      out.push(
        'Proves more than asked: the full answer to the catalog problem follows from the verified Lean statement.',
        ''
      );
    if (check.cause) out.push(`Cause: ${check.cause}`, '');
    // go-v2.42 (VF): a re-review judged an earlier check's frozen statement afresh.
    if (check.rereviewedFrom)
      out.push(
        `Re-reviewed the statement of check ${check.rereviewedFrom}` +
          (check.inheritedProof
            ? '; the proof of that check stands unchanged.'
            : unconfirmedRereview(check)
              ? '. That check keeps its Lean pass and its record; this re-review did not run Lean.'
              : '.'),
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
      // go-v2.52: whether the answer to the catalog problem follows from a stronger Lean type.
      if (catalogClaim) out.push(`${catalogClaimText(catalogClaim)} — ${catalogClaim.note}`, '');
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
