/**
 * go-v2.57 (Lean is the gate): what the recorded statement review and blind back-translation judge say about a Lean
 * statement's fidelity to the catalog problem. A label never stops a check; only the Lean checker does. The rule is
 * the contract's (`verificationFidelityLabel`, `verificationProofAdmitted`), so the client and the service agree.
 */
import {
  verificationBackTranslationApproves,
  verificationCheckApproves,
  verificationFidelityLabel,
  verificationProofAdmitted,
  type VerificationCheck,
  type VerifyBackTranslation,
} from '@coldharvest/contracts/go-v2';

type Statement = NonNullable<VerificationCheck['statement']>;
type Review = NonNullable<VerificationCheck['review']>;
export type Fidelity = NonNullable<VerificationCheck['fidelity']>;
export type FidelityLabel = Fidelity['label'];
export type UnreadCitation = Fidelity['unread'][number];
export { verificationFidelityLabel };

/** The cited editions the review could not read, by the citation's own locator. */
export function unreadCitations(
  statement: Statement,
  citations: readonly { citationUrl: string; source: unknown }[]
): UnreadCitation[] {
  const hypotheses = statement.scope?.hypotheses ?? [];
  // Two hypotheses may cite one theorem for disjoint binders; the label names each unread theorem once.
  const seen = new Set<string>();
  return hypotheses.flatMap((citation, i) => {
    const key = JSON.stringify([citation.url, citation.theorem]);
    if (citations[i]?.source || seen.has(key)) return [];
    seen.add(key);
    return [{ url: citation.url, theorem: citation.theorem }];
  });
}

/**
 * Why a statement with nothing unread is weaker: a cited theorem the review did not confirm or did not assess (the
 * contract's rule 3), else what the review said of the statement itself (both checks found it weaker).
 */
function weakerReason(review: Review | null | undefined, statement: Statement) {
  const cited = statement.scope?.hypotheses ?? [];
  const named = (items: typeof cited) => items.map((item) => item.theorem + ' (' + item.paper + ')').join(', ');
  // The contract asks for an assessment of exactly the frozen scope; both are parsed by the same schema. An assessment
  // of another scope says nothing about these citations, so they count as unassessed.
  const scopeReview = review?.scopeReview;
  if (cited.length && (!scopeReview || JSON.stringify(scopeReview.scope) !== JSON.stringify(statement.scope)))
    return 'it rests on ' + named(cited) + ', which the review did not assess';
  const assessed = scopeReview?.assessments ?? [];
  const unconfirmed = cited.filter((_, i) => assessed[i] && assessed[i].verdict !== 'faithful');
  if (unconfirmed.length) return 'it rests on ' + named(unconfirmed) + ', which the review did not confirm';
  return review?.targetNote ?? 'the statement review and judge agree';
}

/** Why a statement both checks found the same is disputed: a checklist issue, a claim that does not follow, or the claim. */
function disputedReason(review: Review) {
  const issues = Object.entries(review.checklist ?? {}).flatMap(([key, item]) =>
    item.verdict === 'issue' ? [key.replace(/[A-Z]/gu, (c) => ' ' + c.toLowerCase())] : []
  );
  if (issues.length) return 'the statement review found issues in ' + issues.join(', ');
  if (review.targetVerdict === 'stronger' && review.catalogClaim?.follows === false)
    return 'it is stronger than asked, and the problem’s claim does not follow from it';
  if (review.targetVerdict === 'stronger' && !review.catalogClaim)
    return 'it is stronger than asked, and whether the problem’s claim follows from it was not assessed';
  return 'the statement review did not match the solve’s claim (' + (review.verdict ?? 'no verdict') + ')';
}

/** The CLI's one line for a check Lean passed: the label describes the statement, never the checkers. */
export function fidelityLine(
  label: FidelityLabel,
  review: Review | null | undefined,
  backTranslation: VerifyBackTranslation | null | undefined,
  unread: readonly UnreadCitation[],
  statement: Statement,
  /** Before the proof, the line describes the statement alone. */
  prefix = 'Lean-checked'
) {
  const rests = statement.scope?.hypotheses.length
    ? '; it rests on ' + statement.scope.hypotheses.map((item) => item.theorem + ' (' + item.paper + ')').join(', ')
    : '';
  switch (label) {
    case 'matches':
      return prefix + ' · matches the problem as stated' + rests;
    case 'stronger':
      // The review says the problem's claim follows only when it assessed that; otherwise the judge found it stronger.
      return (
        prefix +
        (review?.catalogClaim?.follows === true
          ? ' · proves more than asked; the problem’s claim follows from it'
          : ' · proves more than asked: the independent judge found it stronger than the problem') +
        rests
      );
    case 'weaker':
      return unread.length
        ? prefix +
            ' · weaker than asked: it rests on ' +
            unread.map((item) => item.theorem + ' at ' + item.url).join(', ') +
            ', which the review could not read'
        : prefix + ' · weaker than asked: ' + weakerReason(review, statement);
    case 'different': {
      // The note of whichever check found it different: the reviewer's, else the judge's.
      const note =
        review?.targetVerdict === 'different'
          ? review.targetNote
          : (backTranslation?.judge?.reason ?? review?.targetNote);
      return prefix + ' · this proves a different statement from the catalog problem' + (note ? ': ' + note : '');
    }
    case 'disputed': {
      const reviewer = review?.targetVerdict ?? 'no verdict';
      const judge =
        backTranslation?.translation.statement != null
          ? (backTranslation.judge?.verdict ?? 'no verdict')
          : 'no verdict';
      // Where the two verdicts agree, the dispute is in what the review found besides them (the contract's rule 7).
      if (reviewer === judge && review) return prefix + ' · fidelity disputed: ' + disputedReason(review);
      return (
        prefix +
        ' · fidelity disputed: the statement review found it ' +
        reviewer +
        '; the independent judge found it ' +
        judge
      );
    }
  }
}

/**
 * The statement a proof may stand on: with a go-v2.57 fidelity label, a complete record of both model checks whatever
 * they found (Lean is the gate); without one, the rule it was approved under.
 */
export const verificationStatementStands = verificationProofAdmitted;

/** The short heading for a check Lean passed; `fidelityLine` gives the whole sentence. */
export function fidelityTitle(label: FidelityLabel) {
  return (
    'Lean-checked · ' +
    {
      matches: 'matches the problem as stated',
      stronger: 'proves more than asked',
      disputed: 'fidelity disputed',
      weaker: 'weaker than asked',
      different: 'a different statement',
    }[label]
  );
}

/** A passed go-v2.57 check's fidelity heading and sentence, or null for any other check. */
export function passedFidelity(
  check: Pick<VerificationCheck, 'status' | 'statement' | 'review' | 'backTranslation' | 'fidelity'>
) {
  const { fidelity, statement } = check;
  if (check.status !== 'passed' || !fidelity || !statement) return null;
  return {
    title: fidelityTitle(fidelity.label),
    line: fidelityLine(fidelity.label, check.review, check.backTranslation, fidelity.unread, statement),
  };
}

/**
 * A statement a later check may reuse for a new proof: a labelled one only when its label counts (matches or stronger),
 * an earlier one under the back-translation rule it was approved by. go-v2.57 still finishes a reused check only under
 * the agreement rule (`verificationCheckApproves`), so a `stronger` label the two model checks reached apart is drafted
 * afresh rather than reused: its proof could otherwise be paid for and never delivered.
 */
export function verificationStatementReusable(
  statement: Statement | null | undefined,
  review: Review | null | undefined,
  backTranslation: VerifyBackTranslation | null | undefined,
  fidelity: Fidelity | null | undefined
): boolean {
  if (!fidelity)
    return !!statement && verificationBackTranslationApproves(statement, review ?? null, backTranslation ?? null);
  return (
    (fidelity.label === 'matches' || fidelity.label === 'stronger') &&
    !!statement &&
    verificationCheckApproves(statement, review ?? null, backTranslation ?? null) &&
    verificationStatementStands(statement ?? null, review ?? null, backTranslation ?? null, fidelity)
  );
}
