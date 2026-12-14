import { sanitizeTerminalText } from '../../text.ts';
import type { PublicationCheckedClaim } from './outreach.ts';

export function publicationResultScopeNote(scope: PublicationCheckedClaim['scope']) {
  if (scope.kind === 'unknown') return 'The scope of this result is unknown.';
  if (scope.kind === 'conditional' && scope.verificationKind !== 'conditional') return 'The result is conditional.';
  return '';
}

export function publicationTitle(value?: string | null) {
  return value
    ? sanitizeTerminalText(value, { maxLength: Number.MAX_SAFE_INTEGER })
        .replace(/\p{Cf}/gu, '')
        .trim()
    : '';
}

// Optional mathematical prose can contain layout or formatting controls. Never
// normalize away a character that could change what a recipient reads.
export function readablePublicationText(value: string) {
  return Boolean(value.trim()) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.replace(/[\r\n\t]/gu, ' '));
}

export interface ReviewedPublicationSummary {
  result: string;
  hypotheses?: string;
}

// Only the independent reviewer's designated final paragraph is intended for
// recipients. Earlier commentary and unlabeled historical judgments stay private to the review.
export function reviewedPublicationSummary(review?: { verdict: string | null; note: string | null } | null) {
  if (review?.verdict !== 'matches' || !review.note) return;
  const blocks = review.note.replace(/[ \t\r\n]+$/u, '').split(/\r?\n[ \t]*\r?\n/u);
  const last = blocks.pop()!;
  if (blocks.some((block) => /^(?:Publication result|Publication hypotheses):/mu.test(block))) return;
  const parts = /^Publication result: ([^\r\n]+)(?:\r?\nPublication hypotheses: ([^\r\n]+))?$/u.exec(last);
  if (!parts) return;
  if (![parts[1]!, ...(parts[2] ? [parts[2]] : [])].every(readablePublicationText)) return;
  const result = parts[1]!.trim();
  const hypotheses = parts[2]?.trim();
  if (parts[2] !== undefined && !hypotheses) return;
  return { result, ...(hypotheses && { hypotheses }) };
}

// These come from separate records. A reviewed conclusion cannot drop the domain
// or conditions that the original question or solve recorded separately.
export function publicationScopeDisclosure(
  scope: PublicationCheckedClaim['scope'],
  questionAssumptions?: string | null
) {
  if (!scope.formalDisclosure?.length) return [];
  return [
    ...scope.formalDisclosure,
    ...(scope.covered ? ['Scope stated by the solver: ' + scope.covered] : []),
    ...(scope.assumptions ?? []).map((assumption) => 'Assumption stated by the solver: ' + assumption),
    ...(questionAssumptions ? ['Original question assumptions: ' + questionAssumptions] : []),
  ];
}

// Coverage describes how much of the original question was checked. Every coverage
// category can still have hypotheses. Historical assumption lists can include solver
// commentary. Use a condition only when an independent complete statement affirms it.
export function publicationClaimSummary(
  result: string | undefined,
  scope: PublicationCheckedClaim['scope'],
  statementReview?: string | null,
  questionAssumptions?: string | null,
  reviewed?: ReviewedPublicationSummary,
  formalType?: string
) {
  const line = (value: string) => value.trim().replace(/\s+/gu, ' ');
  const statement = result ? line(result) : '';
  const originalDomain = scope.covered?.trim() ?? '';
  const covered = line(originalDomain);
  // Compare normalized prose, but retain the approved paragraph layout for the README.
  const originalConditions = new Map<string, string>();
  for (const text of [questionAssumptions, ...(scope.assumptions ?? [])]) {
    const value = text?.trim();
    if (value && !originalConditions.has(line(value))) originalConditions.set(line(value), value);
  }
  const conditions = [...originalConditions.keys()];
  // All of these strings originate in the solve or the original question. Only
  // present their assertions when the independent review attests the complete text.
  const domain = covered && covered !== statement ? covered : '';
  const restrictions = [...new Set([domain, ...conditions].filter(Boolean))];
  const assertions = [...new Set([statement, ...restrictions].filter(Boolean))];
  const affirmed = statementReview ? line(statementReview) : '';
  const plainClaim = (text: string) =>
    readablePublicationText(text) &&
    !/[`∀∃⊢]|:=|=>|https?:\/\/|\b(?:theorem|lemma|example)\s+[^.]*?:|\b(?:Nat|Int|Real|Finset|List)\.[a-zA-Z_]/u.test(
      text
    ) &&
    !text.trimEnd().endsWith('?') &&
    (!formalType || line(text) !== line(formalType));
  const selected = [result, scope.covered, questionAssumptions, ...(scope.assumptions ?? [])];
  const distinctConditions = conditions.filter((item) => item !== statement && item !== domain);
  if (reviewed) {
    const { result: publicResult, hypotheses } = reviewed;
    const unconditional = /^none[.]?$/iu.test(hypotheses ?? '');
    const condition = unconditional ? undefined : hypotheses;
    const publicLines = condition ? [publicResult, condition] : [publicResult];
    // The independent review can paraphrase the conclusion. The short published text
    // must also carry every separately recorded restriction. Match complete reviewed
    // sentences, so a negation or an unrelated hypothesis cannot stand in for one.
    const fullCoverageLabel =
      scope.kind === 'full' && /^(?:full(?: coverage)?|the entire question is answered)\.?$/iu.test(covered);
    const required = [...new Set([...conditions, ...(!fullCoverageLabel && domain ? [domain] : [])])];
    const sentences = (text: string) =>
      line(text)
        .split(/(?<=[.!?])\s+/u)
        .map((part) => part.replace(/\.$/u, ''));
    const fields = publicLines.map(sentences);
    const confirmed = (restriction: string) => {
      const parts = sentences(restriction);
      return fields.some((field) =>
        field.some((_, start) => parts.every((part, offset) => field[start + offset] === part))
      );
    };
    const qualified = condition
      ? line(condition) !== line(publicResult) && required.every(confirmed)
      : unconditional &&
        scope.kind !== 'conditional' &&
        !conditions.length &&
        (!covered || fullCoverageLabel || line(publicResult) === covered);
    if (qualified && publicLines.every(plainClaim) && publicLines.join(' ').length <= 900)
      return {
        statement: publicResult,
        qualifications: condition ? ['Checked condition — ' + condition] : [],
        canState: true,
      };
  }
  const supported =
    (!statementReview || readablePublicationText(statementReview)) &&
    selected.every((text) => !text || plainClaim(text)) &&
    assertions.length > 0 &&
    affirmed === assertions.join(' ');
  const qualifications = [
    ...(domain ? ['Checked scope — ' + originalDomain] : []),
    ...distinctConditions.map((item) => 'Checked condition — ' + originalConditions.get(item)!),
  ];
  const qualified = scope.kind !== 'conditional' || qualifications.length > 0;
  return {
    statement: result?.trim() ?? '',
    qualifications,
    canState: supported && qualified && Boolean(statement || domain),
  };
}
