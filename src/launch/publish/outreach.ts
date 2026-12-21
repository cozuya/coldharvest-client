import { noveltyHeadlineText } from '@coldharvest/contracts/go-v2';
import { type CollectionCredit, collectionCreditLine } from './collection.ts';
import { publicationPoserDisplayName } from './poser.ts';
import { publicationRunUrl } from './readme.ts';
import { domainToASCII } from 'node:url';
import {
  publicationClaimSummary,
  publicationScopeDisclosure,
  publicationTitle,
  readablePublicationText,
  type ReviewedPublicationSummary,
} from './scope.ts';
import {
  checkPublicationWebLinks,
  PublicationReferenceRefusal,
  publicationReferenceCheck,
  sourceUrl,
} from './links.ts';
import { publicationScanner, publicationTextCheck, type PublicationExclusions } from './privacy.ts';
import { publicationMetadataCheck, type CheckedPublicationPackage } from './validation.ts';

interface PaperTextSpan {
  start: number;
  end: number;
}

/** Offsets are into the supplied paper text. Contact spans are scoped to an author by the paper's layout. */
export interface PublicationPaperEvidence {
  collectionCredit?: CollectionCredit;
  text: string;
  authors: readonly { name: PaperTextSpan; contact?: PaperTextSpan }[];
}
export interface PublicationRecipient {
  name: string;
  email: string | null;
}

export type PublicationCheckedClaim = {
  /** The text approved for the recorded check, including its exact qualifiers. */
  statement: string;
  outcome?: 'standard_met' | 'partial';
  scope: ({ kind: 'full' | 'conditional' | 'unknown' } | { kind: 'partial'; remaining: string }) & {
    covered?: string;
    formalDisclosure?: readonly string[];
    verificationKind?: 'core' | 'conditional';
    assumptions?: readonly string[];
  };
} & (
  | { kind: 'proof' | 'checked_statement' }
  | { kind: 'counterexample' | 'refutation'; refutedStatement: string }
  | { kind: 'counterexample' | 'refutation'; refutedStatement: null; reviewedClaim: string }
);

export type PublicationNovelty = (
  | { verdict: 'no_prior_found' | 'inconclusive'; checkedAt: string }
  | { verdict: 'prior_partial'; checkedAt: string; relatedWork: string | null; distinction: string }
) & {
  /** go-v2.29 (N1): the check's headline as the contract's plain-text lines (`noveltyHeadlineLines`). */
  headline?: string;
  /** An access gap for the explicitly requested DOI, independent of the stored verdict. */
  paperLimit?: string;
};

export interface PublicationOutreachInput {
  poserNames?: readonly string[] | undefined;
  collectionCredit?: CollectionCredit;
  reviewedResult?: string;
  reviewedSummary?: ReviewedPublicationSummary | undefined;
  paperTitle?: string | null;
  sourceCitations?: readonly string[];
  searchLimits?: readonly string[];
  statementReview?: string | null;
  title?: string;
  papers: readonly PublicationPaperEvidence[];
  question: {
    url: string;
    location: string;
    assumptions?: string | null;
    assertion?: { statement: string; sourceVersion: string };
    record?: { sourceVersion: string; incumbent: string; comparison: string | null };
  };
  claim: PublicationCheckedClaim;
  novelty: PublicationNovelty;
}

export interface PublicationEmail {
  readonly to: readonly Readonly<PublicationRecipient>[];
  readonly subject: string;
  readonly body: string;
  /** Owner-only address lookup. Never part of the message or the recipient addresses. */
  readonly addressGuide?: 'kourovka' | 'proposer' | undefined;
}

const checkedDrafts = new WeakSet<PublicationEmail>();
const explicitWebLink = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'{}]+/gi;
const contactOnlyLink =
  /(?:\bmailto:|(?<![\w.@-])(?=[a-z0-9.-]{1,253}[/?#])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}[/?#])[^\s<>"'{}]*/gi;

const localAtom = "[\\p{L}\\p{M}\\p{N}\\p{Pd}’·!#$%&'*+=?^_`|~]+";
const printedEmail = new RegExp(
  "(?<![\\p{L}\\p{M}\\p{N}\\p{Pd}’@.!#$%&'*+/=?^_`|}~\\\\]|[^\\x00-\\x7f\\s\\p{Ps}\\p{Pi}\\p{Pe}\\p{Pf}：])" +
    localAtom +
    '(?:\\.' +
    localAtom +
    ')*' +
    '@(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{M}\\p{N}\\p{Pd}]*[\\p{L}\\p{M}\\p{N}])?\\.)+(?:[\\p{L}][\\p{L}\\p{M}]+|xn--[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)' +
    '(?![\\p{L}\\p{M}\\p{N}\\p{Pd}@·]|[.。．｡][\\p{L}\\p{M}\\p{N}_.。．｡])',
  'gu'
);

/** The outreach link check, naming which part of the outreach held a refused link (CH-55532). */
function outreachLinks(value: string, check: (value: string) => void, where: string) {
  try {
    check(value);
    checkPublicationWebLinks(value, publicationReferenceCheck(check));
  } catch (error) {
    if (error instanceof PublicationReferenceRefusal && !error.where) error.where = where;
    throw error;
  }
}

function oneLine(value: string, allowScriptJoiners = false): string {
  return prose(value, allowScriptJoiners).trim().replace(/\s+/gu, ' ');
}

function prose(value: string, allowScriptJoiners = false): string {
  const visible = allowScriptJoiners ? value.replace(/[\u200c\u200d]/g, '') : value;
  if (!readablePublicationText(visible)) throw new Error('Publication outreach requires readable text.');
  return value.replace(/\r\n?/g, '\n');
}

function paperSpan(text: string, { start, end }: PaperTextSpan): string {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > text.length)
    throw new Error('A publication author span is outside the paper text.');
  return text.slice(start, end);
}

function addressKey(address: string): string {
  const at = address.lastIndexOf('@');
  return address.slice(0, at + 1) + domainToASCII(address.slice(at + 1));
}

function printedMailboxes(text: string) {
  // Quoted local parts can themselves contain a complete-looking address. Only a
  // literal dot-atom mailbox is supported, never a fragment of a quoted local part.
  const quotedLocals = [...text.matchAll(/"(?:\\.|[^"\\\r\n])*"@/gu)];
  const links = [...text.matchAll(explicitWebLink), ...text.matchAll(contactOnlyLink)];
  const mailboxes: { address: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(printedEmail)) {
    let address = match[0];
    let start = match.index;
    const end = start + address.length;
    if (quotedLocals.some((quoted) => start > quoted.index && start < quoted.index + quoted[0].length)) continue;
    const link = links.find(({ index, 0: value }) => start >= index && start < index + value.length);
    if (link) {
      const addressLink = link[0].slice('mailto:'.length);
      if (
        !link[0].toLowerCase().startsWith('mailto:') ||
        start !== link.index + 'mailto:'.length ||
        /[%?,]/.test(addressLink)
      )
        continue;
    }
    const wrapper = /^(['`*|=~_])\1*/.exec(address)?.[0];
    if (text[end] === '_' && (!wrapper?.startsWith('_') || !text.startsWith(wrapper, end))) continue;
    if (wrapper && text.startsWith(wrapper, end)) {
      start += wrapper.length;
      address = address.slice(wrapper.length);
    } else if (wrapper && /^['*=~]/.test(wrapper)) {
      continue;
    }
    const contactLabel = /^e[-‐]?mail[–—]/iu.exec(address)?.[0];
    if (contactLabel) {
      start += contactLabel.length;
      address = address.slice(contactLabel.length);
    }
    if (address.startsWith('@') || !domainToASCII(address.slice(address.lastIndexOf('@') + 1))) continue;
    mailboxes.push({ address, start, end });
  }
  return mailboxes;
}

export function extractPublicationRecipients(papers: readonly PublicationPaperEvidence[]): PublicationRecipient[] {
  const recipients: PublicationRecipient[] = [];
  const seenPapers = new Set<string>();
  const seenAddresses = new Set<string>();
  for (const paper of papers) {
    const key = JSON.stringify([paper.text, paper.authors]);
    if (seenPapers.has(key)) continue;
    seenPapers.add(key);
    const addresses = printedMailboxes(paper.text);
    for (const author of paper.authors) {
      const name = oneLine(paperSpan(paper.text, author.name), true);
      const contact = author.contact;
      const matched: string[] = [];
      if (contact) {
        paperSpan(paper.text, contact);
        for (const { address, start, end } of addresses) {
          if (start >= contact.start && end <= contact.end) matched.push(address);
        }
      }
      const first = matched[0];
      const email = first && matched.every((address) => addressKey(first) === addressKey(address)) ? first : null;
      if (email) {
        // A shared printed name across papers is ambiguous. Deduplicate only exact name and mailbox pairs.
        const address = JSON.stringify([name, addressKey(email)]);
        if (seenAddresses.has(address)) continue;
        seenAddresses.add(address);
      }
      recipients.push({ name, email });
    }
  }
  if (!recipients.length) throw new Error('No author names were supplied from the source paper.');
  return recipients;
}

function greeting(recipients: readonly PublicationRecipient[], salutation = 'Hi'): string {
  const names = [...new Set(recipients.map(({ name }) => name))];
  const last = names.pop();
  if (!last) return 'Hello,';
  return salutation + ' ' + (names.length ? names.join(', ') + ' and ' : '') + last + ',';
}

/** Describe the search, without treating the contract's binary publication gate as a priority claim. */
export function publicationSearchSummary(novelty: PublicationNovelty, comparisonShown = false) {
  const related =
    novelty.verdict === 'prior_partial' && novelty.relatedWork && !comparisonShown
      ? 'The search found related or weaker prior work.'
      : '';
  if (novelty.paperLimit) return [related, 'The search was incomplete.', novelty.paperLimit].filter(Boolean).join(' ');
  // go-v2.66: an unread source that may settle the claim has its own headline line.
  const limited = novelty.headline
    ?.split('\n')
    .some(
      (line) =>
        line.startsWith(noveltyHeadlineText.couldNotCheck) || line.startsWith(noveltyHeadlineText.unreadDecisive)
    );
  if (novelty.verdict === 'inconclusive')
    return 'The search was incomplete. Whether an earlier result covers the full claim remains open.';
  if (novelty.verdict === 'prior_partial' && novelty.relatedWork)
    return [related, limited && 'Parts of the search were incomplete.'].filter(Boolean).join(' ');
  if (novelty.verdict === 'prior_partial')
    return 'The search could not establish how much of this result was already known.';
  return (
    'The search found no earlier result covering the full claim in the sources checked.' +
    (limited ? ' Parts of the search were incomplete.' : '')
  );
}

function noveltyParagraph(novelty: PublicationNovelty, repository: string | null): string {
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(novelty.checkedAt);
  const date = match?.[1];
  const calendar = date ? new Date(date) : null;
  if (!date || !calendar || !Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== date)
    throw new Error('The recorded novelty check needs a valid date.');
  return (
    publicationSearchSummary(novelty) +
    ' The prior-art review records the search on ' +
    date +
    ' and its limits' +
    (repository ? ' (' + repository + '/blob/HEAD/PRIOR_ART.md)' : '') +
    '. I make no claim of priority.'
  );
}

function shortSubject(label: string, title: string): string {
  const words = [...oneLine(title)];
  const available = 100 - label.length - 2;
  const topic =
    words.length <= available
      ? words.join('')
      : words
          .slice(0, available - 1)
          .join('')
          .trimEnd() + '…';
  return label + ': ' + topic;
}

export function publicationDraft(
  to: PublicationEmail['to'],
  input: Pick<
    PublicationOutreachInput,
    | 'title'
    | 'paperTitle'
    | 'collectionCredit'
    | 'searchLimits'
    | 'statementReview'
    | 'reviewedSummary'
    | 'question'
    | 'novelty'
  > & {
    label: string;
    scope: PublicationCheckedClaim['scope'];
    outcome?: PublicationCheckedClaim['outcome'];
    summary?: string | undefined;
    formalType?: string;
  },
  repository: string | null,
  check: (value: string) => void
): PublicationEmail {
  const { question, scope } = input;
  for (const value of [input.title, input.paperTitle]) {
    if (!value) continue;
    outreachLinks(value, check, value === input.title ? 'the result title' : 'the original paper title');
    const visible = publicationTitle(value);
    if (visible) outreachLinks(visible, check, value === input.title ? 'the result title' : 'the original paper title');
  }
  const title = publicationTitle(input.title);
  const claim = publicationClaimSummary(
    input.summary,
    scope,
    input.statementReview,
    question.assumptions,
    input.reviewedSummary,
    input.formalType
  );
  const summary = claim.canState
    ? [claim.statement, ...claim.qualifications].filter(Boolean).map((text) => oneLine(text))
    : [];
  const canSummarize = summary.length > 0 && summary.join(' ').length <= 900;
  const location = oneLine(question.location);
  const neutral =
    !canSummarize || scope.kind === 'unknown' || !title || (title.length > 75 && !!publicationTitle(input.paperTitle));
  const label = neutral
    ? scope.kind === 'partial' || input.outcome === 'partial'
      ? 'Partial progress'
      : 'Lean-checked result'
    : input.label;
  const subject = shortSubject(label, neutral ? location : title);
  const body = [
    greeting(to),
    ...(input.collectionCredit ? [collectionCreditLine(input.collectionCredit)] : []),
    input.collectionCredit
      ? 'I wanted to share a Lean-checked result for this problem. The repository includes the exact Lean statement, proof, and reproduction instructions.'
      : question.record
        ? 'I wanted to share a Lean-checked result for the standing record in your paper. The repository includes the exact Lean statement, proof and reproduction instructions.'
        : question.assertion
          ? 'I wanted to share a Lean-checked result about the published claim in your paper. The repository includes the exact Lean statement, proof and reproduction instructions.'
          : 'I wanted to share a Lean-checked result for the question in your paper. The repository includes the exact Lean statement, proof, and reproduction instructions.',
    ...(scope.formalDisclosure?.length
      ? publicationScopeDisclosure(scope, question.assumptions).map((line) => prose(line))
      : canSummarize
        ? summary
        : [
            'The formal statement in the repository gives the full hypotheses and the conclusion that follows from them.',
          ]),
    ...(scope.kind === 'partial'
      ? ['Outside the checked scope — ' + prose(scope.remaining)]
      : input.outcome === 'partial'
        ? [
            question.record
              ? 'The reviewed result covers part of the frozen record problem.'
              : question.assertion
                ? 'The reviewed result has limited scope.'
                : 'The reviewed result covers part of the original question.',
          ]
        : []),
    ...(scope.kind === 'conditional' || scope.verificationKind === 'conditional'
      ? ['The reviewed result is conditional. See the hypotheses in the linked proof.']
      : []),
    ...(scope.kind === 'unknown'
      ? [
          question.assertion
            ? 'The review leaves coverage of the published claim undetermined.'
            : 'The review leaves coverage of the original question undetermined.',
        ]
      : []),
    ...(question.record
      ? [
          oneLine(question.record.incumbent),
          ...(question.record.comparison ? [oneLine(question.record.comparison)] : []),
        ]
      : []),
    ...(repository === null ? [] : ['Repository: ' + sourceUrl(repository, check)]),
    question.record
      ? 'Standing record (' +
        location +
        ', ' +
        oneLine(question.record.sourceVersion) +
        '): ' +
        sourceUrl(question.url, check)
      : question.assertion
        ? 'Published assertion (' +
          location +
          ', ' +
          oneLine(question.assertion.sourceVersion) +
          '): ' +
          sourceUrl(question.url, check)
        : 'Original question (' + location + '): ' + sourceUrl(question.url, check),
    noveltyParagraph(input.novelty, repository),
    ...(input.searchLimits?.length
      ? [
          'Search coverage: ' +
            input.searchLimits.join(' ') +
            ' The repository includes a summary of the prior-art search.',
        ]
      : []),
    'I’d welcome any feedback on the formalization.',
  ].join('\n\n');
  return checkedEmail({ to, subject, body }, check);
}

function checkedEmail(email: PublicationEmail, check: (value: string) => void) {
  const { to, subject, body } = email;
  outreachLinks(subject, check, 'the email subject');
  check(body);
  outreachLinks(recipientLine(to), check, 'the email recipients');
  for (const { name, email } of to) {
    outreachLinks(name, check, 'a recipient name');
    if (email) outreachLinks(email, check, 'a recipient address');
  }
  outreachLinks(body, check, 'the email draft');
  return email;
}

interface OutreachPresentation {
  author: string;
  status: string;
  coreOnly?: boolean;
  headline?: string | undefined;
  runNumber?: number;
  quotes?: { answer?: string; comparison?: string };
}

function outreachDraft(
  input: PublicationOutreachInput,
  repository: string | null,
  check: (value: string) => void,
  presentation: OutreachPresentation
): PublicationEmail {
  const to = input.poserNames?.length
    ? input.poserNames.map((name) => ({ name: publicationPoserDisplayName(name), email: null }))
    : input.papers.length
      ? extractPublicationRecipients(input.papers)
      : [];
  const { claim } = input;
  // Keep checking the exact publication inputs before spending or creating a repository.
  const fields: [string, string | false | null | undefined][] = [
    ['the result title', input.title],
    ['the original paper title', input.paperTitle],
    ['the collection credit', input.collectionCredit && collectionCreditLine(input.collectionCredit)],
    ['the statement review', input.statementReview],
    ...(input.searchLimits ?? []).map((value, i) => ['search limit ' + (i + 1), value] as [string, string]),
    ['the headline', presentation.headline],
    ['the reviewed answer', presentation.quotes?.answer],
    ['the reviewed comparison', presentation.quotes?.comparison],
    ['the reviewed result', input.reviewedResult],
    ['the reviewed summary’s result', input.reviewedSummary?.result],
    ['the reviewed summary’s hypotheses', input.reviewedSummary?.hypotheses],
    ...(input.novelty.verdict === 'prior_partial'
      ? ([
          ['the novelty review’s related work', input.novelty.relatedWork],
          ['the novelty review’s distinction', input.novelty.distinction],
        ] as [string, string][])
      : []),
    ['the original question’s location', input.question.location],
    ['the original question’s assumptions', input.question.assumptions],
    ['the original question’s statement', input.question.assertion?.statement],
    ['the original question’s source version', input.question.assertion?.sourceVersion],
    ['the record’s source version', input.question.record?.sourceVersion],
    ['the record’s incumbent', input.question.record?.incumbent],
    ['the record’s comparison', input.question.record?.comparison],
    ['the claim', claim.statement],
    ['the claim’s covered scope', claim.scope.covered],
    ['the claim’s remaining scope', claim.scope.kind === 'partial' && claim.scope.remaining],
    ...(claim.scope.formalDisclosure ?? []).map(
      (value) => ['the claim’s formal disclosure', value] as [string, string]
    ),
    ...(claim.scope.assumptions ?? []).map((value) => ['the claim’s assumptions', value] as [string, string]),
    ['the reviewed claim', 'reviewedClaim' in claim ? claim.reviewedClaim : null],
    ['the refuted statement', 'refutedStatement' in claim ? claim.refutedStatement : null],
  ];
  for (const [where, value] of fields) if (value) outreachLinks(value, check, where);
  const { question } = input;
  for (const label of [
    question.location,
    question.assertion?.sourceVersion,
    question.record?.sourceVersion,
    question.record?.incumbent,
    question.record?.comparison,
  ]) {
    if (label) oneLine(label);
  }
  for (const disclosure of publicationScopeDisclosure(claim.scope, question.assumptions)) prose(disclosure);
  const paperTitle = publicationTitle(input.paperTitle);
  if (paperTitle) outreachLinks(paperTitle, check, 'the original paper title');
  let privateText = false;
  try {
    sourceUrl(question.url, (part) => {
      try {
        check(part);
      } catch (error) {
        privateText = true;
        throw error;
      }
    });
  } catch (error) {
    // CH-55532: the original question's link is named like any other refused link.
    if (error instanceof PublicationReferenceRefusal) {
      error.where ??= 'the original question’s source address';
      throw error;
    }
    const refusal = new PublicationReferenceRefusal(question.url, privateText ? 'private' : 'address');
    refusal.where = 'the original question’s source address';
    throw refusal;
  }
  noveltyParagraph(input.novelty, null);
  const { scope } = claim;
  const partial = claim.outcome === 'partial' || scope.kind === 'partial';
  const conditional = scope.kind === 'conditional' || scope.verificationKind === 'conditional';
  const limits = [
    conditional ? 'depends on the stated hypotheses' : '',
    partial ? 'addresses only part of the original question' : '',
    presentation.coreOnly ? 'is Lean-checked only for the formalized part' : '',
  ].filter(Boolean);
  const resultKind = claim.kind === 'refutation' || claim.kind === 'counterexample' ? claim.kind : 'result';
  const scopeSentence =
    scope.kind === 'unknown'
      ? 'The review leaves coverage of the original question undetermined' +
        (resultKind === 'result' ? '' : ' for this checked ' + resultKind) +
        (limits.length ? ', and the ' + resultKind + ' ' + limits.join(' and ') : '') +
        '.'
      : limits.length
        ? 'The ' + resultKind + ' ' + limits.join(' and ') + '.'
        : 'The checked statement gives the exact scope and hypotheses' +
          (resultKind === 'result' ? '.' : ' of the ' + resultKind + '.');
  const title = publicationTitle(input.title);
  const reviewedHeadline = presentation.headline && oneLine(presentation.headline);
  if (title) check(title);
  if (reviewedHeadline) check(reviewedHeadline);
  const author = oneLine(presentation.author, true);
  if (!author) throw new Error('Publication outreach requires the author’s name.');
  const subject = 'Lean-checked result: ' + (title || 'the selected target');
  const result = reviewedHeadline ?? 'I’m writing about a Lean-checked result for ' + (title || 'the selected target');
  const run = publicationRunUrl(presentation.runNumber);
  const { answer, comparison } = presentation.quotes ?? {};
  const body = [
    greeting(to, 'Dear'),
    /[.!?]$/u.test(result) ? result : result + '.',
    answer && 'The README states “' + answer + '”',
    presentation.status !== 'Lean-checked' && presentation.status,
    [repository && 'Repository: ' + sourceUrl(repository, check), run && 'ColdHarvest run: ' + sourceUrl(run, check)]
      .filter(Boolean)
      .join('\n'),
    (!answer || scope.kind !== 'full' || limits.length > 0) && scopeSentence,
    comparison && input.novelty.verdict === 'prior_partial' && 'On earlier work, the README notes “' + comparison + '”',
    [publicationSearchSummary(input.novelty, !!comparison), 'I make no claim of priority.'].filter(Boolean).join(' '),
    'I’d welcome any feedback on the formalization.',
    'Best regards,\n' + author,
  ]
    .filter(Boolean)
    .join('\n\n');
  const addressGuide = input.poserNames?.length
    ? 'proposer'
    : /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/1401\.0300(?:v\d+)?(?:\.pdf)?\/?(?:[?#].*)?$/iu.test(
          question.url
        )
      ? 'kourovka'
      : undefined;
  return checkedEmail(
    { to, subject, body, ...(addressGuide && to.some(({ email }) => !email) && { addressGuide }) },
    check
  );
}

export function validatePublicationOutreach(
  input: PublicationOutreachInput,
  exclusions: PublicationExclusions,
  presentation: OutreachPresentation
) {
  return outreachDraft(input, null, publicationTextCheck(publicationScanner(exclusions)), presentation);
}

export function publicationEmail(
  input: PublicationOutreachInput,
  repository: string,
  checked: CheckedPublicationPackage,
  presentation: OutreachPresentation
): PublicationEmail {
  const email = outreachDraft(input, repository, publicationMetadataCheck(checked), presentation);
  const draft = Object.freeze({ ...email, to: Object.freeze(email.to.map((recipient) => Object.freeze(recipient))) });
  checkedDrafts.add(draft);
  return draft;
}

function recipientLine(to: PublicationEmail['to']): string {
  return to
    .map(({ name, email }) => {
      const display = /[,;:@<>"\\()[\]]/.test(name) ? '"' + name.replace(/["\\]/g, '\\$&') + '"' : name;
      return email ? display + ' <' + email + '>' : display;
    })
    .join(', ');
}

export function formatPublicationOutreach(draft: PublicationEmail): string {
  if (!checkedDrafts.has(draft)) throw new Error('Publication outreach requires a checked draft.');
  return formatRetainedPublicationOutreach(draft);
}

export function formatRetainedPublicationOutreach(draft: PublicationEmail): string {
  return 'To: ' + recipientLine(draft.to) + '\nSubject: ' + draft.subject + '\n\n' + draft.body;
}
