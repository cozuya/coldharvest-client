import { createHash } from 'node:crypto';
import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { EXIT } from '../../exit-codes.ts';
import { ImmutableFileError, publishImmutable, settlePublishedFile } from '../../persistence/atomic-file.ts';
import { privateDirectory } from '../../providers/storage.ts';
import type { LocalUi } from '../../ui/local.ts';
import type { NoveltyIndex, NoveltyIndexEntry } from '../novelty-index.ts';
import { publicationNovelty, publicationSearchLimits } from './evidence.ts';
import { formatRetainedPublicationOutreach, publicationDraft, type PublicationEmail } from './outreach.ts';
import { publicationScanner, publicationTextCheck } from './privacy.ts';
import {
  PublicationHandoffError,
  publicationOrder,
  publicationRecordSchema,
  type PublicationRecord,
} from './record.ts';

type HandoffUi = Pick<LocalUi, 'line' | 'path'>;

const missingHistory =
  'The saved publication needs its linked check history. Run coldharvest sync and try the draft again.';
export const noPublicationOutreach =
  'No author or poser could be read from the source. No draft created or email sent.';
/**
 * go-v2.57 (owner via main, 2026-12-14): no one is contacted about a result whose statement is in question, so a
 * statement labelled weaker, different or disputed is published without an email draft.
 */
export const outreachNotOffered = 'The statement match is in question. No draft created or email sent.';
/** Where the reason is not known (a recovered publication), only the fact. */
export const noPublicationDraft = 'This publication has no email draft.';
export function outreachOffered(label: string | undefined) {
  return label === undefined || label === 'matches' || label === 'stronger';
}
const oldMessage = /^Hi [^\n]*,\n\nLean 4 checked a proof of this exact statement:\n\n/u;

// Older receipts stored the exact compiler type and solver notes inside the message.
export function legacyPublicationEmail(
  publication: PublicationRecord,
  entry: NoveltyIndexEntry | undefined,
  privateTexts: readonly string[]
) {
  const { email } = publication;
  if (!email || !oldMessage.test(email.body)) return email;
  if (!entry) throw new PublicationHandoffError(missingHistory);
  const verify = entry.verified?.find(({ id }) => id === publication.verifyCheckId);
  const noveltyCheck = entry.noveltyCheck.find(({ id }) => id === publication.noveltyCheckId);
  const novelty = noveltyCheck && publicationNovelty(noveltyCheck);
  const claim = noveltyCheck?.input.claim;
  // The old writer emitted both links in one paragraph. Other paragraphs contain
  // free-form evidence and may themselves quote a line beginning "Original question".
  const sections = email.body.split('\n\n');
  const citations = sections.filter((block) => block.startsWith('Repository: ' + publication.repo + '\n'));
  const question =
    citations.length === 1
      ? /^Original question \(([^\n]+)\): (https?:\/\/\S+)$/u.exec(citations[0]!.slice(citations[0]!.indexOf('\n') + 1))
      : null;
  if (
    verify?.status !== 'passed' ||
    !novelty ||
    novelty.verdict === 'prior_found' ||
    !claim ||
    claim.resultRevisionId !== verify.resultRevisionId ||
    !question
  )
    throw new PublicationHandoffError(missingHistory);

  const { coverage, description } = claim.scope;
  const scope =
    coverage === 'partial'
      ? ({ kind: coverage, remaining: 'The rest of the original question falls outside this formalization.' } as const)
      : { kind: coverage };
  // The original private exclusion set is unavailable offline. Reuse free-form text only
  // when the old writer already included the complete field under its proper label.
  const printed = (field: string | undefined | null) => field?.replace(/\r\n?/gu, '\n');
  // Historical prose may contain blank lines. Bound each field by the labels
  // emitted by the former writer, ending the evidence at its exact citation.
  const fields = email.body
    .slice(0, email.body.indexOf('\n\n' + citations[0]!))
    .split(
      /\n\n(?=The formalization refutes this statement:|The reviewed result states the (?:refutation|counterexample) as follows:|Scope of the checked result — |Recorded assumptions — |Outside the checked scope — |The reviewed result is conditional\.|The review leaves coverage of the original question undetermined\.|Original question assumptions — )/u
    );
  const matches = (label: string, value: string | null | undefined) => {
    const candidates = fields.filter((section) => section.startsWith(label));
    return value ? candidates.length === 1 && candidates[0] === label + printed(value) : !candidates.length;
  };
  const covered = printed(description);
  const statement = printed(claim.statement);
  const reviewed =
    statement &&
    (statement === covered ||
      ['counterexample', 'refutation'].some((kind) =>
        matches('The reviewed result states the ' + kind + ' as follows:\n\n', statement)
      ));
  // The B4 writer placed its dated verdict directly after the paired citations.
  // Bind all three outcomes to that immutable suffix before generating a new draft.
  const citationEnd = email.body.indexOf('\n\n' + citations[0]!) + 2 + citations[0]!.length;
  const prefix = '\n\nThe search on ' + novelty.checkedAt.slice(0, 10);
  const tail = email.body.slice(citationEnd);
  const disclaimer = 'The search provides no basis for a novelty claim.';
  const matchesVerdict =
    novelty.verdict === 'prior_partial'
      ? tail.startsWith(prefix + ' found related prior work: ') &&
        tail.includes('\nRelation to the checked claim: ') &&
        tail.endsWith('\n' + disclaimer)
      : tail ===
        prefix +
          (novelty.verdict === 'inconclusive'
            ? ' was inconclusive. '
            : ' found no earlier result for this checked claim within its coverage. ') +
          disclaimer;
  if (!matchesVerdict) throw new PublicationHandoffError(missingHistory);
  const assumptions = claim.scope.assumptions ?? [];
  const originalAssumptions = entry.problem.assumptions;
  const canReuse =
    matches('Scope of the checked result — ', covered) &&
    matches('Recorded assumptions — ', assumptions.map(printed).join('\n')) &&
    matches('Original question assumptions — ', originalAssumptions);
  const check = publicationTextCheck(publicationScanner({ privateTexts, privateFileSha256: [] }));
  return publicationDraft(
    email.to,
    {
      label: 'Lean-checked result',
      question: { location: question[1]!, url: question[2]!, assumptions: canReuse ? originalAssumptions : null },
      searchLimits: publicationSearchLimits(noveltyCheck!),
      statementReview: canReuse ? (verify.review?.note ?? null) : null,
      scope: { ...scope, ...(canReuse && covered ? { covered } : {}), assumptions: claim.scope.assumptions },
      novelty,
      outcome: claim.outcome,
      summary: canReuse && reviewed ? statement : undefined,
      formalType: fields[0]!.replace(oldMessage, ''),
    },
    publication.repo,
    check
  );
}

export async function publicationHandoffEmail(
  publication: PublicationRecord,
  index: Pick<NoveltyIndex, 'readPublicationHandoff'>,
  attemptId: string,
  signal: AbortSignal,
  privateTexts: readonly string[]
) {
  if (!publication.email || !oldMessage.test(publication.email.body)) return publication.email;
  const { entry } = await index.readPublicationHandoff(attemptId, signal, [], publication.githubRepositoryId);
  return legacyPublicationEmail(publication, entry, privateTexts);
}

export async function deliverPublicationHandoff(
  attemptId: string,
  directory: string,
  ui: Pick<LocalUi, 'line'>,
  signal: AbortSignal,
  handoff: () => Promise<void>,
  selector?: () => Promise<string>
) {
  try {
    await handoff();
    return true;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PublicationHandoffError) await ui.line(error.message);
    await ui.line(
      'The push is recorded. Open its email with coldharvest publish draft ' + ((await selector?.()) ?? attemptId)
    );
    await ui.line('Recovery files are at ' + directory);
    return false;
  }
}

export async function savePublicationHandoff(
  root: string,
  ui: HandoffUi,
  publication: PublicationRecord,
  render: () => PublicationEmail | null | Promise<PublicationEmail | null> = () => publication.email
) {
  if (!publication.email) {
    await ui.line(noPublicationDraft);
    return;
  }
  const directory = path.join(root, 'drafts');
  await privateDirectory(root, true);
  await privateDirectory(directory, true);
  // An editable older draft belongs to its original immutable publication. Its
  // path survives loss of the linked checks used for the first conversion.
  const legacy = oldMessage.test(publication.email.body);
  const identity = legacy
    ? JSON.stringify(publicationRecordSchema.parse(publication))
    : formatRetainedPublicationOutreach(publication.email) + '\n';
  const hash = createHash('sha256').update(identity).digest('hex');
  const name = publication.githubRepositoryId + '-' + (legacy ? hash : hash.slice(0, 16)) + '.txt';
  const file = path.join(directory, name);
  let status: 'new' | 'edited' | 'existing' = 'new';
  try {
    await settlePublishedFile(directory, name);
    status = 'existing';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!legacy || status === 'new') {
    const email = await render();
    if (!email) throw new PublicationHandoffError('The saved email could not be read.');
    const bytes = Buffer.from(formatRetainedPublicationOutreach(email) + '\n');
    try {
      await publishImmutable(directory, name, bytes);
    } catch (error) {
      if (!(error instanceof ImmutableFileError) || error.reason !== 'conflict') throw error;
      status = 'edited';
    }
  }
  // The participant may edit this working copy. Never overwrite it or print its contents.
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new PublicationHandoffError('The saved email draft must be a private file owned by this account.');
  await ui.path(
    file,
    status === 'edited'
      ? 'Existing edited email draft'
      : status === 'existing'
        ? 'Existing email draft'
        : 'Email draft saved'
  );
  await ui.line('The draft is local. No email sent.');
  const missing = publication.email.to.filter(({ email }) => !email).length;
  if (!publication.email.to.length) await ui.line('Verify the paper authors and their addresses before sending.');
  else if (missing > 0) {
    const authors = missing + (missing === 1 ? ' recipient' : ' recipients');
    await ui.line(
      status !== 'new'
        ? 'The paper supplied no verified address for ' + authors + '. Check the recipient line before sending.'
        : 'Add verified email addresses for ' + authors + ' before sending.'
    );
    await ui.line(
      publication.email.addressGuide === 'kourovka'
        ? 'For the Kourovka editors, see the correspondence note on page 2 of the Notebook, https://arxiv.org/pdf/1401.0300#page=2'
        : publication.email.addressGuide === 'proposer'
          ? 'Check the proposer’s credit in the original entry linked from the README. Verify their own address separately from the editors’ contact details.'
          : 'Check the correspondence details or author affiliations in the original paper linked from the README.'
    );
  }
  await ui.line('Review the repository and give the recipients access before sending.');
}

export async function openPublicationHandoff(options: {
  root: string;
  index: Pick<NoveltyIndex, 'readPublicationHandoff'>;
  signal: AbortSignal;
  attemptId: string;
  ui: HandoffUi;
  privateTexts: readonly string[];
  journals?: {
    receipts: readonly PublicationRecord[];
    incomplete: boolean;
    unconfirmed?: readonly PublicationRecord[];
  };
}) {
  const uncertain = async () => {
    await options.ui.line(
      'The latest push cannot be determined. Retry after publication finishes or reconcile the recovery folder.'
    );
    return EXIT.setup;
  };
  if (options.journals?.incomplete) return uncertain();
  const { entry, publication } = await options.index.readPublicationHandoff(
    options.attemptId,
    options.signal,
    options.journals?.receipts
  );
  // A created repository may already have been pushed. Only an independent
  // matching receipt or a conclusively newer publication resolves its status here.
  for (const candidate of options.journals?.unconfirmed ?? []) {
    if (
      !publication ||
      publicationOrder(candidate, publication) > 0 ||
      (candidate.githubRepositoryId === publication.githubRepositoryId &&
        JSON.stringify(candidate) !== JSON.stringify(publication))
    )
      return uncertain();
  }
  if (!publication) {
    await options.ui.line('No confirmed publication is available for this attempt in the readable local history.');
    return EXIT.setup;
  }
  await options.ui.line(publication.repo);
  await savePublicationHandoff(options.root, options.ui, publication, () =>
    legacyPublicationEmail(publication, entry, options.privateTexts)
  );
  return EXIT.ok;
}
