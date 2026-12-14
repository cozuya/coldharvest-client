import { PublicationHandoffError } from './record.ts';
import { z } from 'zod';
import type { PublicationOutreachInput } from './outreach.ts';
import { publicationClaimSummary, publicationTitle } from './scope.ts';

const topic = z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}$/u);
export const publicationTopics = z.array(topic).min(1).max(20);

export class PublicationTopicConflict extends Error {
  readonly reason: 'identity' | 'capacity' | 'missing';
  readonly missing: readonly string[];
  constructor(reason: PublicationTopicConflict['reason'], missing: readonly string[] = []) {
    super(
      {
        identity: 'The publication repository identity changed.',
        capacity: 'The combined topics exceed GitHub’s limit.',
        missing: 'The recorded publication topics are incomplete.',
      }[reason]
    );
    this.reason = reason;
    this.missing = missing;
  }
}

export function pendingTopicMessage(error: unknown, repo: string, directory: string) {
  if (error instanceof PublicationHandoffError) return error.message;
  if (error instanceof PublicationTopicConflict) {
    if (error.reason === 'identity')
      return (
        'The push is recorded. Check the GitHub account, repository name and ownership for ' +
        repo +
        '. Reconcile the saved receipt in ' +
        directory +
        ' before retrying.'
      );
    const capacity =
      error.reason === 'capacity' ? 'Remove optional topics to stay within GitHub’s 20-topic limit. ' : '';
    return (
      'The push is recorded. ' +
      capacity +
      'Add the missing topics in GitHub for ' +
      repo +
      ': ' +
      error.missing.join(', ') +
      '. Run coldharvest publish to confirm.'
    );
  }
  return (
    'The push is recorded. GitHub topics are pending. Check GitHub access and run coldharvest publish to see which topics to add for ' +
    repo +
    '.'
  );
}

export function publicationAbout(
  outreach: Pick<
    PublicationOutreachInput,
    'reviewedResult' | 'title' | 'claim' | 'statementReview' | 'reviewedSummary'
  > & {
    question?: PublicationOutreachInput['question'];
  },
  native: boolean,
  subjects: readonly string[]
) {
  const { claim } = outreach;
  const requirements = [
    claim.scope.verificationKind === 'conditional'
      ? 'Lean-checked under cited hypotheses.'
      : claim.scope.verificationKind === 'core'
        ? 'Lean-checked (core claim).'
        : 'Lean-checked.',
    'Scope: ' + claim.scope.kind + '.',
    claim.outcome === 'partial' && claim.scope.kind !== 'partial' ? 'Partial result.' : '',
    native ? 'Native evaluation relies on the Lean compiler and runtime.' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const scope = publicationClaimSummary(
    outreach.reviewedResult,
    claim.scope,
    outreach.statementReview,
    outreach.question?.assumptions,
    outreach.reviewedSummary,
    claim.statement
  );
  const complete = [scope.statement, ...scope.qualifications, requirements]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/gu, ' ');
  // GitHub caps About at 350 characters. Keep the mathematical result and all its
  // qualifications together; only the name of the topic may be shortened.
  let description = complete;
  if (claim.scope.formalDisclosure?.length || !scope.canState || complete.length > 350) {
    const suffix = ' See the formal statement for the result and its hypotheses. ' + requirements;
    const title = publicationTitle(outreach.title) || 'the original question';
    const prefix = 'Formalization of “';
    const lead = (text: string) => prefix + text + '”.';
    const budget = 350 - lead('').length - suffix.length;
    const shown =
      title.length <= budget
        ? title
        : title
            .slice(0, budget - 1)
            .replace(/[\uD800-\uDBFF]$/u, '')
            .trimEnd() + '…';
    description = lead(shown) + suffix;
  }
  return { description, topics: publicationSubjectTopics(subjects) };
}

export function publicationSubjectTopics(subjects: readonly string[]) {
  const topics = new Set(['lean4', 'mathlib', 'formal-proof']);
  for (const subject of subjects) {
    const name = subject
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '');
    if (topic.safeParse(name).success) topics.add(name);
    if (topics.size === 20) break;
  }
  return [...topics];
}
