/**
 * go-v2.57 (Lean is the gate): what the recorded statement review and blind back-translation judge say about a Lean
 * statement's fidelity to the catalog problem. A label never stops a check; only the Lean checker does. The rule is
 * the contract's (`verificationFidelityLabel`, `verificationProofAdmitted`), so the client and the service agree.
 */
import {
  verificationBackTranslationApproves,
  researchContractRevision,
  supportsStrongerClaim,
  verificationStrongerClaim,
  verificationCheckApproves,
  verificationBlindUnavailable,
  verificationFidelityApproves,
  verificationFidelityLabel,
  verificationProofAdmitted,
  verificationRereviewApproves,
  type VerificationCheck,
  type VerifyBackTranslation,
} from '@coldharvest/contracts/go-v2';

type Statement = NonNullable<VerificationCheck['statement']>;
type Review = NonNullable<VerificationCheck['review']>;
export type Fidelity = NonNullable<VerificationCheck['fidelity']>;
export type FidelityLabel = Fidelity['label'];
export type UnreadCitation = Fidelity['unread'][number];
export { verificationFidelityLabel };
/** #179: why the blind check gave no verdict, where known: the run that saw it, or (go-v2.66) the record's `stopped`. */
export type BlindCheckCause = 'refusal' | null;

/** go-v2.66: the cause a record states for its blind check's missing output (`stopped`), or null when it says none. */
export function recordedBlindCause(backTranslation: VerifyBackTranslation | null | undefined): BlindCheckCause {
  if (!backTranslation) return null;
  const stopped =
    backTranslation.translation.statement === null
      ? backTranslation.translation.stopped
      : backTranslation.judge && !backTranslation.judge.verdict
        ? backTranslation.judge.stopped
        : undefined;
  return stopped === 'provider_refusal' ? 'refusal' : null;
}

/**
 * #179 (CH-5741, run 73): the blind check that gave no verdict on the frozen type: the translation the judge reads, or
 * the judge itself (its call failed, or its provider stopped it before it submitted one). Null when the judge gave a
 * verdict, or for a record without a back-translation of this type. A missing verdict is not a finding: it is shown
 * apart from a judge that disagreed.
 */
export function blindCheckUnavailable(
  statement: Statement | null | undefined,
  backTranslation: VerifyBackTranslation | null | undefined
): 'translation' | 'judge' | null {
  if (!statement || !backTranslation || backTranslation.typeSha256 !== statement.typeSha256) return null;
  if (backTranslation.translation.statement === null) return 'translation';
  return backTranslation.judge?.verdict ? null : 'judge';
}

/** A disputed label that stands only on a missing blind verdict reads as that, never as a disagreement. */
function unavailableText(which: 'translation' | 'judge', cause: BlindCheckCause) {
  return (
    (which === 'judge' ? 'judge unavailable' : 'back-translation unavailable') +
    (cause === 'refusal' ? ' (provider refusal)' : '')
  );
}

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

/**
 * Why compatible verdicts can still leave a dispute: a checklist issue, an answer that does not follow, or the claim.
 * "The full answer to the problem" is a proof of the catalog's assertion or of its negation, whichever the claim gives; no
 * record says which, so every sentence about `catalogClaim` holds for both.
 */
function disputedReason(review: Review) {
  const issues = Object.entries(review.checklist ?? {}).flatMap(([key, item]) =>
    item.verdict === 'issue' ? [key.replace(/[A-Z]/gu, (c) => ' ' + c.toLowerCase())] : []
  );
  if (issues.length) return 'the statement review found issues in ' + issues.join(', ');
  if (review.targetVerdict === 'stronger' && review.catalogClaim?.follows === false)
    return 'it is stronger than asked, and the review did not confirm that the full answer to the problem follows from it';
  if (review.targetVerdict === 'stronger' && !review.catalogClaim)
    return 'it is stronger than asked, and whether the full answer to the problem follows from it was not assessed';
  if (review.verdict === 'stronger') return 'it says more than the solve’s own claim';
  if (review.verdict === 'weaker') return 'it says less than the solve’s own claim';
  if (review.verdict === 'matches' || review.verdict === 'matches_scoped') return null;
  return 'the statement review did not match the solve’s claim (' + (review.verdict ?? 'no verdict') + ')';
}

/**
 * Why a supplied proof's cited premises stop it before Lean, or null. A drafted statement goes on and is labelled
 * weaker; a supplied one names its own citations, so one the review found to be the claim itself, impossible, or more
 * than the source proves is refused. A premise the review could not match to its source goes on, labelled weaker.
 */
export function refusedPremises(statement: Statement, review: Review): string | null {
  const refused = {
    restates_claim: 'is the claim itself',
    vacuous: 'cannot hold',
    overstrong: 'says more than its source',
  };
  if (statement.origin.kind !== 'supplied') return null;
  const found = (review.scopeReview?.assessments ?? []).flatMap(({ verdict, reason }, i) => {
    // An assessment is of the citation the review repeats beside it, which it may have listed in another order.
    const about = review.scopeReview!.scope.hypotheses[i];
    const same = (item: NonNullable<typeof about>) => JSON.stringify([item.binders, item.theorem, item.url]);
    const cited = about && statement.scope?.hypotheses.find((item) => same(item) === same(about));
    return cited && verdict in refused
      ? [cited.theorem + ' (' + cited.paper + ') ' + refused[verdict as keyof typeof refused] + ': ' + reason]
      : [];
  });
  if (!found.length) return null;
  // Within the receipt's limit, never cut inside a character.
  return ('The statement review refused a cited premise, so no proof was checked. ' + found.join(' '))
    .slice(0, 2000)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trimEnd();
}

/** The CLI's one line for a check Lean passed: the label describes the statement, never the checkers. */
export function fidelityLine(
  label: FidelityLabel,
  review: Review | null | undefined,
  backTranslation: VerifyBackTranslation | null | undefined,
  unread: readonly UnreadCitation[],
  statement: Statement,
  /** Before the proof, the line describes the statement alone. */
  prefix = 'Lean-checked',
  cause: BlindCheckCause = null
) {
  cause ??= recordedBlindCause(backTranslation);
  const rests = statement.scope?.hypotheses.length
    ? '; it rests on ' + statement.scope.hypotheses.map((item) => item.theorem + ' (' + item.paper + ')').join(', ')
    : '';
  switch (label) {
    case 'matches':
      // A match within a scope is no proof of the whole problem: it says what it rests on or that it leaves something
      // out, never "as stated".
      return rests
        ? prefix + ' · weaker than asked' + rests.replace('; ', ': ') + ', which the review confirmed'
        : statement.scope?.omissions.length
          ? prefix + ' · weaker than asked: it proves only the core claim, which the review confirmed'
          : prefix + ' · matches the problem as stated';
    case 'stronger':
      // The review says the answer follows only when it assessed that; otherwise the judge found it stronger.
      return (
        prefix +
        (review?.catalogClaim?.follows === true
          ? ' · proves more than asked; the full answer to the problem follows from it'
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
      // The review approved it: only the missing blind verdict keeps the label from a match. A review that disputed it
      // is reported as before, with whatever the judge gave.
      const unavailable =
        review && verificationFidelityApproves(statement, review)
          ? blindCheckUnavailable(statement, backTranslation)
          : null;
      if (unavailable && review)
        return (
          prefix +
          ' · ' +
          unavailableText(unavailable, cause) +
          '; the statement review found it ' +
          review.targetVerdict
        );
      const reviewer = review?.targetVerdict ?? 'no verdict';
      const judge =
        backTranslation?.translation.statement != null
          ? (backTranslation.judge?.verdict ?? 'no verdict')
          : 'no verdict';
      // Stronger and faithful can agree on the answer even when the review disputes the solve's claim.
      const compatible =
        reviewer === judge ||
        (reviewer === 'stronger' && judge === 'faithful') ||
        (reviewer === 'faithful' && judge === 'stronger');
      const reason = compatible && review && disputedReason(review);
      if (reason) return prefix + ' · fidelity disputed: ' + reason;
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
export function fidelityTitle(
  label: FidelityLabel,
  unavailable: 'translation' | 'judge' | null = null,
  /** The check's statement, whose scope a match is within. */
  statement: Statement | null = null
) {
  return (
    'Lean-checked · ' +
    (label === 'disputed' && unavailable
      ? unavailableText(unavailable, null)
      : label === 'matches' && statement?.scope?.hypotheses.length
        ? 'weaker than asked, under cited hypotheses'
        : label === 'matches' && statement?.scope?.omissions.length
          ? 'weaker than asked (core claim)'
          : {
              matches: 'matches the problem as stated',
              stronger: 'proves more than asked',
              disputed: 'fidelity disputed',
              weaker: 'weaker than asked',
              different: 'a different statement',
            }[label])
  );
}

/** #179: the blind check a disputed label stands on the absence of, or null. */
export function disputedByUnavailable(
  check: Pick<VerificationCheck, 'statement' | 'review' | 'backTranslation' | 'fidelity'>
) {
  return check.fidelity?.label === 'disputed' &&
    check.review &&
    check.statement &&
    verificationFidelityApproves(check.statement, check.review)
    ? blindCheckUnavailable(check.statement, check.backTranslation)
    : null;
}

/** 0.1.34: what the one review said, when a disputed label stands only on the second check's missing verdict. */
export function secondCheckMissing(
  check: Pick<VerificationCheck, 'statement' | 'review' | 'backTranslation' | 'fidelity'>
): 'approved' | 'stronger' | 'weaker' | null {
  const { statement, review, backTranslation, fidelity } = check;
  const approved = disputedByUnavailable(check) !== null;
  if (!approved && !verificationBlindUnavailable(statement, review ?? null, backTranslation, fidelity)) return null;
  return review!.targetVerdict === 'stronger' ? 'stronger' : approved ? 'approved' : 'weaker';
}

export function statementFidelity(
  statement: Statement,
  review: Review,
  backTranslation: VerifyBackTranslation | null | undefined,
  unread: UnreadCitation[],
  revision: string | null = researchContractRevision
): Fidelity {
  const fidelity: Fidelity = {
    label: verificationFidelityLabel(statement, review, backTranslation, unread),
    unread,
    redraft: null,
  };
  if (
    !supportsStrongerClaim(revision) &&
    verificationStrongerClaim({ statement, review, backTranslation: backTranslation ?? null, fidelity })
  )
    fidelity.label = 'disputed';
  return fidelity;
}

/**
 * go-v2.78 (CH-124317): the label a re-review's two model checks give the frozen statement, by the full check's rule. A
 * re-review whose cited sources were not all read is never approved, so none is unread here.
 */
export const rereviewFidelity = (
  statement: Statement,
  review: Review,
  backTranslation: VerifyBackTranslation | null | undefined,
  revision?: string | null
): Fidelity => statementFidelity(statement, review, backTranslation, [], revision);

/**
 * Whether a re-review's two model checks leave the earlier proof standing (the contract's rule, which the service
 * applies too): the label counts, also where the reviewer and the judge differ (stronger and faithful). Never without a
 * back-translation, which that rule still allows for records from before go-v2.43.
 */
export const rereviewConfirms = (
  statement: Statement,
  review: Review,
  backTranslation: VerifyBackTranslation | null | undefined,
  revision?: string | null
) =>
  !!backTranslation &&
  verificationRereviewApproves(
    statement,
    review,
    backTranslation,
    rereviewFidelity(statement, review, backTranslation, revision)
  );

/** Whether a re-review's own review can still end confirmed: it does when the blind judge agrees with it. */
export const rereviewMayConfirm = (statement: Statement, review: Review) =>
  !!review.targetVerdict &&
  rereviewConfirms(statement, review, {
    typeSha256: statement.typeSha256,
    translation: { statement: '' },
    judge: { verdict: review.targetVerdict },
  } as VerifyBackTranslation);

/**
 * Whether the one thing against a stronger statement is that the answer to the problem was not found to follow from it: the
 * review could end confirmed had it said so.
 */
export const onlyAnswerUnconfirmed = (statement: Statement, review: Review) =>
  review.targetVerdict === 'stronger' &&
  review.catalogClaim?.follows === false &&
  rereviewMayConfirm(statement, { ...review, catalogClaim: { ...review.catalogClaim, follows: true } });

/**
 * A re-review declined for that alone. When its review ran before it was told the claim's direction
 * (`reviewedWithoutDirection`), a disproof was declined by the question, not by what the statement says.
 */
export const declinedForAnswer = (
  check: Pick<
    VerificationCheck,
    'status' | 'rereviewedFrom' | 'statement' | 'review' | 'backTranslation' | 'proofExecutions' | 'checker'
  >
) =>
  check.status === 'failed' &&
  !!check.rereviewedFrom &&
  !!check.statement &&
  !!check.review &&
  !check.backTranslation &&
  !check.checker &&
  !check.proofExecutions.length &&
  onlyAnswerUnconfirmed(check.statement, check.review);

/**
 * A pass labelled disputed for that alone: its review said the answer to the problem does not follow, and its label would
 * count (matches or stronger) had it said it does. Nothing else, such as a judge that disagreed or gave no verdict, may
 * dispute it. Offered a re-review when that review ran without the claim's direction, as `declinedForAnswer` is.
 */
export const disputedForAnswer = ({
  statement,
  review,
  backTranslation,
  fidelity,
}: Pick<VerificationCheck, 'statement' | 'review' | 'backTranslation' | 'fidelity'>) =>
  fidelity?.label === 'disputed' &&
  !!statement &&
  review?.targetVerdict === 'stronger' &&
  review.catalogClaim?.follows === false &&
  ['matches', 'stronger'].includes(
    verificationFidelityLabel(
      statement,
      { ...review, catalogClaim: { ...review.catalogClaim, follows: true } },
      backTranslation,
      fidelity.unread
    )
  );

/** A re-review declined before go-v2.78 only because its two model checks differed, where their label counts. */
export const declinedByAgreement = (
  check: Pick<
    VerificationCheck,
    'status' | 'rereviewedFrom' | 'statement' | 'review' | 'backTranslation' | 'proofExecutions' | 'checker'
  >
) =>
  check.status === 'failed' &&
  !!check.rereviewedFrom &&
  !!check.statement &&
  !!check.review &&
  !!check.backTranslation?.judge?.verdict &&
  // One whose checks agreed went on to a proof of its own, which is what failed.
  !check.checker &&
  !check.proofExecutions.length &&
  !verificationBackTranslationApproves(check.statement, check.review, check.backTranslation) &&
  rereviewConfirms(check.statement, check.review, check.backTranslation);

/** A passed go-v2.57 check's fidelity heading and sentence, or null for any other check. */
export function passedFidelity(
  check: Pick<VerificationCheck, 'status' | 'statement' | 'review' | 'backTranslation' | 'fidelity'>,
  cause: BlindCheckCause = null
) {
  const { fidelity, statement } = check;
  if (check.status !== 'passed' || !fidelity || !statement) return null;
  return {
    title: fidelityTitle(fidelity.label, disputedByUnavailable(check), statement),
    line: fidelityLine(
      fidelity.label,
      check.review,
      check.backTranslation,
      fidelity.unread,
      statement,
      undefined,
      cause
    ),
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
