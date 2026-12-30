import { verifiedPlatformPin } from '../verification-inputs.ts';
import { publicationCollectionEntry } from './collection.ts';
import { verifiedKernelLog } from '../verification-export.ts';
import { verificationInventory } from '../verification-proof.ts';
import {
  publishedLeanInventory,
  readBoundRound,
  readVerificationRound,
  repairSeedStop,
  sourceAuditStop,
  suppliedCheckRound,
} from '../verification-delivery.ts';
import { secondCheckMissing } from '../verification-fidelity.ts';
import { scopeConfirmed, verificationScopeDetails } from '../verify-output.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  canonicalTransportJson,
  targetCardSchema,
  eligibleVerificationSolve,
  noveltyCheckSchema,
  noveltyHeadlineLines,
  resultViewSchema,
  verificationCheckSchema,
  verificationTypeDigest,
  verificationContextSchema,
  verifyManifestSchema,
  type ExactRecordValue,
  type NoveltyCheck,
  type VerificationCheck,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import {
  previousSignatureAuditDrivers,
  readVerificationRestatement,
  retainedMainTable,
} from '../verification-checker.ts';
import { publicationRestatement } from './restatement.ts';
import { privateDirectory, readPrivateBytes } from '../../providers/storage.ts';
import { readArtifactJson } from '../artifacts.ts';
import {
  checkNoveltyHeadline,
  checksRecordImprovement,
  needsNativeVerificationInventory,
  noveltyBlocksPublication,
  type NoveltyIndexEntry,
} from '../novelty-index.ts';
import { isOriginalNoveltySource, noveltyDeliverySourceKeys, participantPaperLimit } from '../novelty-source.ts';
import { noveltyLeanTarget, singleProviderSearchLimit } from '../novelty-report.ts';
import type { LaunchSession, LaunchWorkflow } from '../session.ts';
import { LaunchServiceError, type LaunchResponse, type LaunchService } from '../service.ts';
import type { LaunchTransfer } from '../transfer.ts';
import {
  verificationFinishedLocally,
  readVerificationRenewal,
  verificationLocalScopeSchema,
  verificationJournalStartSchema,
  verificationProvenanceRecordSchema,
} from '../verification-delivery.ts';
import { withoutRefusals } from '../verification-fallback.ts';
import { proofRoundDirectory, readVerificationJson } from '../verification-phase.ts';
import {
  convertedApprovalInventory,
  checkerLimitsRecheck,
  moduleFormRecheck,
  typeMatchRecheck,
  readModuleStatement,
  verificationApproval,
  verificationApprovalMatches,
  verificationStatementCheckpoint,
} from '../verification-proof.ts';
import { importsPinnedVerificationModule } from '../verification-inputs.ts';
import { archiveSchema, checkInformalProof } from '../verification-archive.ts';
import { captureVerificationSources, verificationSha256 } from '../verification-snapshot.ts';
import {
  isPublicationVerificationFile,
  verificationEvidenceUnusable,
  checkedEvidenceWorkspace,
} from '../verification-workspace.ts';
import type { LookupReader } from '../novelty-http.ts';
import { publicationPrivateInputs } from './evidence-private.ts';
import { reviewedPublicationSummary } from './scope.ts';
import type { PublicationCheckedClaim } from './outreach.ts';
import type { PublicationSourceFile } from './package.ts';
import { publicationOutreachSources, readPublicationPapers } from './paper.ts';
import { sourceUrl } from './links.ts';
import { publicationScanner, publicationTextCheck, type PublicationExclusions } from './privacy.ts';
import { publicationPoserAttribution } from './poser.ts';
import { modelDisplayName } from '../model-names.ts';
import {
  publicationReviewHistory,
  publicationProofInventory,
  publicationReviewedInput,
  statementSurface,
  type ReviewOrigin,
  publicationReviewUnavailable,
  publicationReviewedProofFromInput,
  PublicationLineageUnavailable,
  reviewedProofCitations,
} from './reviewed-proof.ts';
import type { PublicationAttempt, PublicationEvidence, PublicationSelection } from './workflow.ts';

export function publicationQuestionReference(
  sources: readonly { url: string; locator: string | null }[],
  reachable: ReadonlySet<string>,
  equivalents: ReadonlyMap<string, string>,
  targetLocator: string | null
) {
  const source =
    sources.find(({ locator, url }) => locator && reachable.has(url)) ??
    sources.find(({ locator, url }) => locator && equivalents.has(url)) ??
    sources.find(({ url }) => reachable.has(url)) ??
    sources.find(({ url }) => equivalents.has(url)) ??
    sources.find(({ locator }) => locator) ??
    sources[0];
  if (!source) return null;
  return {
    url: reachable.has(source.url) ? source.url : (equivalents.get(source.url) ?? source.url),
    locator: source.locator ?? targetLocator,
  };
}

function rows(entry: NoveltyIndexEntry) {
  const result = entry.solves.find(
    (solve) => solve.resultRevisionId === entry.eligibleResultId && eligibleVerificationSolve(solve)
  );
  if (!result || (result.outcome !== 'standard_met' && result.outcome !== 'partial')) return null;
  const verification = entry.verified?.at(-1);
  const novelty = entry.noveltyCheck.at(-1);
  return {
    result: result.outcome,
    verification: verification?.resultRevisionId === result.resultRevisionId ? verification : null,
    novelty: novelty?.resultRevisionId === result.resultRevisionId ? novelty : null,
  };
}

// The recipient email and published prior-art report consume these summaries. Saved authoring requests keep
// their original bytes, and operator diagnostics from direct lookups stay in the report.
function exactValue({ numerator, denominator }: ExactRecordValue) {
  return denominator === '1' ? numerator : numerator + '/' + denominator;
}

function recordDistance(first: ExactRecordValue, second: ExactRecordValue) {
  const difference =
    BigInt(first.numerator) * BigInt(second.denominator) - BigInt(second.numerator) * BigInt(first.denominator);
  const numerator = difference < 0n ? -difference : difference;
  const denominator = BigInt(first.denominator) * BigInt(second.denominator);
  let divisor = numerator;
  let remainder = denominator;
  while (remainder !== 0n) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  return exactValue({
    numerator: String(numerator / divisor),
    denominator: String(denominator / divisor),
  });
}

function publicationStandingRecord({
  problem,
  baseline,
  improvement,
}: NonNullable<z.infer<typeof verificationContextSchema>['attempt']['problem']['standingRecord']> & {
  improvement: ExactRecordValue | undefined;
}) {
  const prior = exactValue(baseline.value);
  const { metric, family } = problem;
  const holders = baseline.holders.join(', ');
  const incumbent =
    'The pinned incumbent for ' +
    family +
    ' is ' +
    prior +
    ' ' +
    metric.unit +
    ' (' +
    metric.quantity +
    '), credited to ' +
    holders +
    '.';
  return {
    sourceVersion: baseline.sourceVersion,
    incumbent,
    comparison: improvement
      ? 'The checked result establishes ' +
        exactValue(improvement) +
        ' ' +
        metric.unit +
        ', ' +
        recordDistance(baseline.value, improvement) +
        ' ' +
        metric.unit +
        (metric.direction === 'minimize' ? ' below' : ' above') +
        ' the incumbent under the recorded rules.'
      : null,
  };
}

export function publicationSearchLimits(check: NoveltyCheck): string[] {
  // Access describes what could be inspected. A non-material gap can still be
  // important to the reader even though it did not change the provider's verdict.
  const limits = new Set<string>();
  const singleProvider = singleProviderSearchLimit(check);
  if (singleProvider) limits.add(singleProvider);
  const paperLimit = participantPaperLimit(check);
  if (paperLimit) limits.add(paperLimit);
  const descriptions = {
    abstract_only: 'One or more searches accessed a source only through abstracts.',
    snippet_only: 'One or more searches accessed a source only through snippets.',
    paywall: 'A paywall limited access to a source.',
    unavailable: 'One or more searches could not access a source.',
    incomplete_search: 'Part of the search could not be completed.',
  };
  for (const { delivery } of check.providers) {
    const output = delivery.output;
    if (!output) {
      limits.add('One or more planned searches returned no usable report.');
      continue;
    }
    // Provider details are free-form and can discuss several services or negate a limit.
    // Only the client’s direct lookup records below bind a service to its failure.
    for (const gap of output.coverage) limits.add(descriptions[gap.kind]);
    for (const source of output.sources) {
      if (source.access === 'abstract') limits.add(descriptions.abstract_only);
      if (source.access === 'snippet') limits.add(descriptions.snippet_only);
      if (source.access === 'blocked' || source.access === 'unavailable') limits.add(descriptions.unavailable);
    }
  }
  const comparison = noveltyLeanTarget(check.input);
  // As in the headline, a Lean lead at the target's own source is never described as possible prior work.
  const originals = noveltyDeliverySourceKeys(check.input.problem);
  const formalLeads = [
    ...(check.input.lean ?? []),
    ...check.providers.flatMap(({ delivery }) => delivery.output?.lean ?? []),
  ].filter(({ url }) => !isOriginalNoveltySource(url, originals));
  for (const lead of formalLeads) {
    if (lead.kind === 'proof' && (lead.matchesTarget === 'exact' || lead.matchesTarget === 'stronger')) {
      const match = lead.matchesTarget === 'exact' ? comparison : 'a result stronger than ' + comparison;
      limits.add(
        'The search identified a Lean proof candidate for ' +
          match +
          '. The search itself did not verify the match or proof.'
      );
    }
    if (lead.matchesTarget === 'related') limits.add('Some Lean leads concern results related to ' + comparison + '.');
    if (lead.matchesTarget === 'unclear') limits.add('Some Lean leads had an uncertain match to ' + comparison + '.');
    if (lead.matchesTarget === 'weaker') limits.add('Some Lean leads concern a weaker claim than ' + comparison + '.');
    if (lead.kind === 'statement') limits.add('Some Lean leads gave a statement without a proof.');
    if (lead.kind === 'partial_proof') limits.add('Some Lean leads contained only a partial proof.');
  }
  for (const { service, limitation } of check.input.lookups) {
    if (!limitation) continue;
    const descriptions: [RegExp, string][] = [
      [/abstracts and metadata only/i, ' returned abstracts and metadata only.'],
      [/bibliographic records only/i, ' returned bibliographic records only.'],
      [/sequence matches provide leads/i, ' returned sequence matches as leads.'],
      [/per-file size limit|expanded Lean archive exceeded the size limit/i, ' had local archive inspection limits.'],
      [/first page|part of the reported matches|limited to three/i, ' covered only a subset of available records.'],
      [/time limit elapsed|could not be read|HTTP (?:4(?!29)|5)/i, ' could not complete a requested lookup.'],
    ];
    let recognized = false;
    if (/retains up to 32 distinct Lean leads/i.test(limitation)) {
      limits.add('The novelty check included at most 32 distinct Lean leads across all sources.');
      recognized = true;
    }
    if (/leads were omitted to fit the lookup input limit/i.test(limitation)) {
      limits.add(
        service === 'ColdHarvest'
          ? 'Some retrieved leads were omitted from the combined input to the novelty check.'
          : service + ' had retrieved leads omitted from the input to the novelty check.'
      );
      recognized = true;
    }
    for (const [pattern, summary] of descriptions) {
      if (!pattern.test(limitation)) continue;
      limits.add(service + summary);
      recognized = true;
    }
    if (/rate[- ]limit|HTTP 429/i.test(limitation)) {
      limits.add('Direct lookups were rate-limited for ' + service + '.');
      recognized = true;
    }
    if (/download(?: size)? limit|too large to download|Response exceeded the lookup size limit/i.test(limitation)) {
      limits.add('A download size limit applied to ' + service + '.');
      recognized = true;
    }
    if (!recognized) limits.add('A recorded limitation applied to the ' + service + ' lookup.');
  }
  return [...limits];
}

/**
 * N2b: whether two records of a check give the same publication text: the headline and, for prior_partial, the related
 * work and its distinction. Both are derived from their reports the same way; an index entry's own `headline` field is
 * only the one-line title, so it is never compared.
 */
export function samePublicationNovelty(indexed: NoveltyCheck, fetched: NoveltyCheck) {
  return isDeepStrictEqual(publicationNovelty(indexed), publicationNovelty(fetched));
}

export function publicationNovelty(check: NoveltyCheck) {
  const { verdict, checkedAt } = check;
  // go-v2.29 (N1): a check whose headline is found refuses publication, whatever its verdict labels say.
  const headline = checkNoveltyHeadline(check);
  if (verdict === 'prior_found' || noveltyBlocksPublication(check))
    return { id: check.id, verdict: 'prior_found', checkedAt } as const;
  // The publish task states the supplied headline exactly (policy v22).
  const paperLimit = participantPaperLimit(check);
  const record = {
    id: check.id,
    checkedAt,
    headline: noveltyHeadlineLines(headline).join('\n'),
    ...(paperLimit && { paperLimit }),
  };
  if (verdict !== 'prior_partial') return { ...record, verdict };
  // go-v2.29: the server admits a prior_partial check for a standard_met result without requiring its own partial
  // evidence, so the related work is the first readable partial result any report cites, if one does.
  const reports = check.providers.flatMap(({ delivery }) => (delivery.output ? [delivery.output] : []));
  // The target's own source is never earlier work, as in the headline.
  const originals = noveltyDeliverySourceKeys(check.input.problem);
  const independent = (url: string) => !isOriginalNoveltySource(url, originals);
  const related = reports
    .flatMap(({ sources }) => sources)
    .find(
      ({ url, evidenceKind, relation, access }) =>
        independent(url) &&
        access !== 'blocked' &&
        access !== 'unavailable' &&
        (evidenceKind === 'partial_result' ||
          (evidenceKind === 'proof' && (relation === 'weaker' || relation === 'related')))
    );
  // A Lean lead is stated with its own report's summary, never another lane's.
  const leanReport = related
    ? undefined
    : reports.find(({ lean }) =>
        lean.some(
          ({ url, kind, matchesTarget }) => independent(url) && kind === 'partial_proof' && matchesTarget !== 'unclear'
        )
      );
  const relatedLean = leanReport?.lean.find(
    ({ url, kind, matchesTarget }) => independent(url) && kind === 'partial_proof' && matchesTarget !== 'unclear'
  );
  const distinction =
    related?.evidence ??
    leanReport?.summary ??
    reports.find((report) => report.verdict === 'prior_partial')?.summary ??
    reports[0]?.summary;
  if (!distinction) return null;
  return {
    ...record,
    verdict,
    relatedWork: related?.title ?? relatedLean?.url ?? null,
    distinction,
  };
}

export function publicationAttempts(entries: readonly NoveltyIndexEntry[]): PublicationAttempt[] {
  return entries.flatMap((entry) => {
    const selected = rows(entry);
    if (!selected) return [];
    const { result, verification, novelty } = selected;
    return [
      {
        id: entry.attemptId,
        target: entry.problem.target,
        title: entry.problem.title,
        result,
        // An older revision's search cannot cover this result. A report that failed to qualify is still a check.
        missingSearch: !entry.noveltyCheck.some((check) => check.resultRevisionId === entry.eligibleResultId),
        latestVerification: verification && {
          id: verification.id,
          checkedAt: verification.checkedAt,
          passed: verification.status === 'passed',
          needsRecheck: needsNativeVerificationInventory(verification.checker),
        },
        // A check where no search returned a report searched nothing, so it cannot say that no record was found.
        latestNovelty:
          novelty &&
          novelty.providers.some(({ delivery }) => delivery.output) &&
          (novelty.verdict !== 'prior_partial' || result === 'standard_met')
            ? publicationNovelty(novelty)
            : null,
        earlierRepos: entry.published?.map(({ repo }) => repo) ?? [],
      },
    ];
  });
}

/** #179 (owner decision): what a participant who may not publish is told; the command is named nowhere else. */
export const publishUnavailableLine = "This command isn't available.";
/**
 * #179: the service's refusal of publishing to anyone but an administrator (coldharvest `PublishUnavailable`): FORBIDDEN
 * with no retry hint, which a request budget (FORBIDDEN with one, for an older contract) never is.
 */
export function publishUnavailable(error: unknown): boolean {
  return error instanceof LaunchServiceError && error.code === 'FORBIDDEN' && error.retryAfterSeconds === null;
}

/**
 * #92: whether publish can take this attempt now (its latest checks qualify). The same rule as publish's own selection;
 * since #179 no next-step hint names publish.
 */
export function publicationNextCommand(entry: NoveltyIndexEntry): 'publish' | null {
  const ready = publicationAttempts([entry]).some(
    ({ latestVerification: verify, latestNovelty: novelty, publicationBlock }) =>
      !publicationBlock && !!verify?.passed && !verify.needsRecheck && !!novelty && novelty.verdict !== 'prior_found'
  );
  // `publish <selector>` offers a named result whether or not it was published before.
  return ready ? 'publish' : null;
}

export const externalPublicationSource =
  'The checked project adopted external Lean source without recorded redistribution permission. A separately verified proof is required.';

type RecordedStatement = NonNullable<VerificationCheck['statement']>;

export function includesRetainedExternalSource(
  files: readonly { relativePath: string; artifact: { sha256: string } }[],
  earlier: readonly RecordedStatement[],
  /** #192 W8f: false for a supplied project, built from only its two files, where a shared name is not carryover. */
  byPath = true
) {
  const paths = new Set<string>();
  const digests = new Set<string>();
  for (const { origin, relativePath, source } of earlier) {
    if (origin.kind !== 'existing' || importsPinnedVerificationModule(origin, relativePath, source.sha256)) continue;
    paths.add(relativePath);
    digests.add(source.sha256);
  }
  return files.some(
    ({ relativePath, artifact }) =>
      relativePath.endsWith('.lean') && ((byPath && paths.has(relativePath)) || digests.has(artifact.sha256))
  );
}

// Verification requires a private, owned, unlinked account directory and then resolves
// it, so a symlinked state ancestor is allowed. Journal and project links below it are
// still refused. An absent directory has no journals.
async function resolvedVerificationRoot(root: string) {
  try {
    await privateDirectory(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return root;
    throw error;
  }
  return fs.realpath(root);
}

/** Whether a passing check has a lineage that publication can establish on this
 * machine. Missing local evidence or a published receipt the service reports as absent
 * returns false, so verification offers an explicit recheck. A mismatch, an incomplete
 * upload or another failure returns true: publication then reports it, and no paid
 * recheck is offered for evidence that may still become readable. */
export async function publicationLineageAvailable(
  root: string,
  check: VerificationCheck,
  manifest: z.infer<typeof verifyManifestSchema>,
  options: { service: Pick<LaunchService, 'call' | 'getContent'>; receipt: string; signal: AbortSignal }
) {
  const provenanceRef = manifest.files.find(({ relativePath }) => relativePath === 'evidence/provenance.json');
  if (!provenanceRef) return false;
  try {
    const { service, receipt, signal } = options;
    const provenance = await readArtifactJson(
      service,
      receipt,
      provenanceRef.artifact,
      verificationProvenanceRecordSchema,
      signal
    );
    const context = await readArtifactJson(service, receipt, provenance.context, verificationContextSchema, signal);
    await retainedPublicationApproval(
      await resolvedVerificationRoot(root),
      { check, manifest, context, provenance },
      options
    );
    return true;
  } catch (error) {
    options.signal.throwIfAborted();
    return !(error instanceof PublicationLineageUnavailable || absentReceipt(error));
  }
}

// The service reports the receipt as absent. An incomplete upload can still finish.
function absentReceipt(error: unknown) {
  return publicationReviewUnavailable(error) && !uploadIncomplete(error);
}
function uploadIncomplete(error: unknown) {
  return error instanceof LaunchServiceError && error.code === 'UPLOAD_INCOMPLETE';
}

export { PublicationLineageUnavailable };

type VerificationJournal = { directory: string; publishedId: string | null; attemptId: string | null };

// One pass over the account's journals per publication. Each ancestor is then
// matched by its published check ID without rescanning every journal.
async function verificationJournals(root: string, signal: AbortSignal): Promise<VerificationJournal[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const journals: VerificationJournal[] = [];
  for (const item of entries) {
    signal.throwIfAborted();
    if (!item.isDirectory() || !item.name.startsWith('verify-')) continue;
    const directory = path.join(root, item.name);
    const published = await verificationFinishedLocally(directory).catch(() => null);
    const start = await readVerificationJson(directory, 'start.json', verificationJournalStartSchema).catch(() => null);
    journals.push({ directory, publishedId: published?.id ?? null, attemptId: start?.attemptId ?? null });
  }
  return journals;
}

async function retainedApproval(
  journals: readonly VerificationJournal[],
  { check, provenance, context }: ReviewOrigin,
  signal: AbortSignal,
  collectEarlier = false
) {
  let journalDirectory: string | undefined;
  let retained:
    | { approval: z.infer<typeof verificationApproval>; scope: z.infer<typeof verificationLocalScopeSchema> }
    | undefined;
  let approvedNote: string | null = null;
  const earlier: RecordedStatement[] = [];
  for (const { directory, publishedId, attemptId } of journals) {
    signal.throwIfAborted();
    if (publishedId !== check.id) {
      // Other journals of the same attempt can only add earlier statements, which
      // only the selected check reports.
      if (!collectEarlier || attemptId !== check.attemptId) continue;
      const retained =
        (await readVerificationJson(directory, 'approval.json', verificationApproval).catch(() => null)) ??
        (await readVerificationJson(directory, 'statement.json', verificationStatementCheckpoint).catch(() => null));
      if (retained?.statement.origin.kind === 'existing') earlier.push(retained.statement);
      continue;
    }
    if (journalDirectory) throw new Error('Multiple local journals name the same published verification.');
    const approval = await readVerificationJson(directory, 'approval.json', verificationApproval);
    const start = await readVerificationJson(directory, 'start.json', verificationJournalStartSchema);
    const scope = await readVerificationJson(directory, 'scope.json', verificationLocalScopeSchema);
    if (!approval || !start || !scope || !provenance)
      throw new PublicationLineageUnavailable('The retained verification approval or scope is missing.');
    const recorded = withoutRefusals(check);
    if (
      !verificationApprovalMatches(approval, check) ||
      !check.statement ||
      canonicalTransportJson(statementSurface(approval.statement)) !==
        canonicalTransportJson(statementSurface(check.statement)) ||
      canonicalTransportJson(approval.review) !== canonicalTransportJson(recorded.review) ||
      canonicalTransportJson(approval.statementExecution) !== canonicalTransportJson(recorded.statementExecution) ||
      approval.reusedApprovalFrom !== check.reusedApprovalFrom
    )
      throw new Error('The retained Lean approval differs from the recorded check.');
    if (
      start.attemptId !== check.attemptId ||
      start.resultRevisionId !== check.resultRevisionId ||
      canonicalTransportJson(scope.context) !== canonicalTransportJson(context)
    )
      throw new Error('The retained verification scope differs from the published context.');
    const terminal = await readVerificationRenewal(directory, scope.draft, start.idempotencyKey, signal);
    // A missing renewal receipt ends the local chain before the published check.
    if (terminal.id !== check.id)
      throw new PublicationLineageUnavailable(
        'The retained verification scope renewals do not reach the published check.'
      );
    if (
      canonicalTransportJson(terminal.context) !== canonicalTransportJson(provenance.context) ||
      canonicalTransportJson(terminal.lanes) !== canonicalTransportJson(provenance.lanes)
    )
      throw new Error('The published check is not the terminal descendant of its retained scope.');
    journalDirectory = directory;
    retained = { approval, scope };
    approvedNote = approval.review.note === check.review?.note ? approval.review.note : null;
  }
  if (!retained || !journalDirectory)
    throw new PublicationLineageUnavailable('This machine has no saved approval for the checked Lean statement.');
  return { ...retained, frozen: retained.approval.frozen, earlier, approvedNote, journalDirectory };
}

/** The selected check owns its delivery context; the original independent
 * approval owns the frozen statement, source inventory and review input.
 * A proof retry can change its final project and finding metadata. */
export async function retainedPublicationApproval(
  root: string,
  initial: ReviewOrigin,
  options: Parameters<typeof publicationReviewHistory>[1]
) {
  const history = await publicationReviewHistory(initial, options).catch((error: unknown) => {
    options.signal.throwIfAborted();
    if (uploadIncomplete(error))
      throw new Error(
        'An earlier published verification receipt has not finished uploading. Its saved evidence is kept; publish again after the upload completes.'
      );
    if (publicationReviewUnavailable(error))
      throw new PublicationLineageUnavailable('An earlier published verification receipt is unavailable.', {
        cause: error,
      });
    throw error;
  });
  const journals = await verificationJournals(root, options.signal);
  const selected = await retainedApproval(journals, initial, options.signal, true);
  const assertReviewedRepresentation = (
    reviewed: Awaited<ReturnType<typeof publicationReviewedInput>>,
    frozen: typeof selected.frozen
  ) => {
    if (
      reviewed &&
      (reviewed.typeRepresentationSha256 !== frozen.typeRepresentationSha256 ||
        reviewed.typeRepresentationFormat !== frozen.typeRepresentationFormat)
    )
      throw new Error('The archived compiler representation differs from the retained approval.');
  };
  const approvedSurface = (approval: typeof selected.approval) => ({
    frozen: approval.frozen,
    statement: statementSurface(approval.statement),
    statementExecution: approval.statementExecution,
    review: approval.review,
    sources: approval.sources,
    toolchain: approval.toolchain,
  });
  const origin = history.at(-1)!;
  let original = selected;
  for (const [i, record] of history.entries()) {
    const retained = i === 0 ? selected : await retainedApproval(journals, record, options.signal);
    const { approval } = retained;
    if (history.length > 1) {
      if (
        canonicalTransportJson(approvedSurface(approval)) !== canonicalTransportJson(approvedSurface(selected.approval))
      )
        throw new Error('The reused Lean approval or approved source inventory differs from its original.');
      const project = path.join(retained.journalDirectory, approval.projectDirectory ?? 'statement-project');
      const sources = await fs.lstat(project).then(
        () => captureVerificationSources(project),
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT')
            throw new PublicationLineageUnavailable('The approved Lean project of an earlier approval is missing.');
          throw error;
        }
      );
      const statement = sources.find(({ relativePath }) => relativePath === approval.statement.relativePath);
      if (
        !statement ||
        statement.sha256 !== approval.statement.source.sha256 ||
        statement.bytes.byteLength !== approval.statement.source.byteLength ||
        canonicalTransportJson(verificationInventory(sources)) !== canonicalTransportJson(approval.sources)
      )
        throw new Error('The retained approved Lean source inventory changed.');
    }
    const proofInventory = await publicationProofInventory(record, options, retained.journalDirectory);
    // Verify V2: a check that repaired the proof its reused approval's check left at the source audit starts from
    // that check's published Lean sources, which are the next record of this history.
    const repairedFrom = history[i + 1];
    // Only a predecessor the final checker refused at its source audit can seed a repair: the same rule as verify's
    // (#156 V 1, 9). A published check carries no round verdicts, so a cap stop is confirmed from the predecessor's
    // retained journal (which this lineage requires anyway), as verify read it.
    const stop =
      repairedFrom && record.check.reusedApprovalFrom === repairedFrom.check.id
        ? repairSeedStop(repairedFrom.check)
        : null;
    const seeded =
      stop === 'audit' ||
      (stop === 'cap' &&
        (await sourceAuditStop(
          (
            await retainedApproval(journals, repairedFrom!, options.signal)
          ).journalDirectory
        ).catch(() => null)))
        ? publishedLeanInventory(repairedFrom!.manifest.files)
        : [];
    // V3: a first proof round since V3 starts from the approved main file in module form.
    const converted =
      proofInventory && canonicalTransportJson(proofInventory) !== canonicalTransportJson(approval.sources)
        ? await convertedApprovalInventory(retained.journalDirectory, approval).catch(() => null)
        : null;
    if (
      proofInventory &&
      !acceptedFirstProofInventories(approval.sources, converted, seeded, approval.statement.relativePath).some(
        (inventory) => canonicalTransportJson(proofInventory) === canonicalTransportJson(inventory)
      )
    )
      throw new Error('The archived first proof input differs from the approved source inventory.');
    original = retained;
  }
  // Compare the archived review to its own saved scope, never to the proof
  // retry's scope. A missing optional phase/snapshot contributes no citations.
  const reviewed = await publicationReviewedInput(origin, options);
  assertReviewedRepresentation(reviewed, original.frozen);
  const archived =
    original.scope.informalProof ??
    (await readVerificationJson(original.journalDirectory, 'informal-proof.json', archiveSchema));
  if (archived) checkInformalProof(archived, origin.context, options);
  if (
    reviewed &&
    (origin.check.statement?.scope || reviewed.archive) &&
    canonicalTransportJson(reviewed.archive?.files ?? []) !== canonicalTransportJson(archived?.files ?? [])
  )
    throw new Error('The original saved informal proof inventory differs from the independent review.');
  return { ...selected, reviewOrigin: origin, reviewedInput: reviewed };
}

type InventoryEntry = { relativePath: string; sha256: string };

/**
 * The inventories a check's first proof round may start from: the approved sources; since V3 the same with the main
 * file converted (`convertedApprovalInventory`); for a repair (Verify V2), its seed, or since V3 that seed with its
 * main file restored to the converted approved text.
 */
export function acceptedFirstProofInventories(
  approved: readonly InventoryEntry[],
  converted: readonly InventoryEntry[] | null,
  seeded: readonly InventoryEntry[],
  mainPath: string
): (readonly InventoryEntry[])[] {
  const main = converted?.find(({ relativePath }) => relativePath === mainPath);
  const restoredSeed =
    seeded.length && main
      ? [...seeded.filter(({ relativePath }) => relativePath !== mainPath), main].sort((a, b) =>
          a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0
        )
      : null;
  return [
    approved,
    ...(converted ? [converted] : []),
    ...(seeded.length ? [seeded] : []),
    ...(restoredSeed ? [restoredSeed] : []),
  ];
}

async function exactResult(
  service: Pick<LaunchService, 'call' | 'getContent'>,
  receipt: string,
  targetRef: string,
  resultId: string,
  runId: string,
  signal: AbortSignal
) {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page: LaunchResponse<'getTargetHistory'> = await service.call(
      'getTargetHistory',
      { targetRef },
      undefined,
      receipt,
      signal,
      cursor ? { cursor } : {}
    );
    const result = page.results.find(({ id }) => id === resultId);
    if (result) {
      const view = await readArtifactJson(service, receipt, result.record, resultViewSchema, signal);
      if (view.id === resultId && view.runId === runId) return view;
      break;
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) break;
    if (cursor) seen.add(cursor);
  } while (cursor);
  throw new Error('Could not bind the publication to the stored result and run.');
}

// The immutable revision identifies the result. Later clients can attach findings to the same claim.
export function matchesPublicationResult(
  claim: NoveltyCheck['input']['claim'],
  result: Pick<z.infer<typeof resultViewSchema>, 'id' | 'outcome' | 'scope'>
) {
  return (
    claim.resultRevisionId === result.id &&
    claim.outcome === result.outcome &&
    canonicalTransportJson(claim.scope) === canonicalTransportJson(result.scope)
  );
}

interface EvidenceOptions {
  attemptSelector?: string;
  /** The command this run was invoked by (`ch`, `coldharvest` or `npx coldharvest`), for the hints it prints. */
  commandName: string;
  entry: NoveltyIndexEntry;
  selection: PublicationSelection;
  session: LaunchSession;
  transfer: LaunchTransfer;
  workflow: LaunchWorkflow;
  verificationRoot: string;
  exclusions: PublicationExclusions;
  signal: AbortSignal;
  paperLookup?: LookupReader;
}

export async function publicationExclusions(
  session: LaunchSession,
  transfer: LaunchTransfer,
  privateTexts: readonly string[],
  signal: AbortSignal
) {
  const journal = await session.entry();
  const privateInputs = await publicationPrivateInputs(transfer, journal.uploads, signal);
  return {
    privateTexts: [...privateTexts, ...privateInputs.texts],
    privateFileSha256: privateInputs.digests,
  };
}

/**
 * An attempt solved on another machine: its Lean check may be here (one run without a results folder), but the
 * publication scan excludes the solve's private inputs, which only the machine that ran it has a record of.
 */
export const solvedElsewhere =
  'This attempt was solved on another machine. Publishing scans for its solve’s private inputs, which only that machine has a record of, so it cannot be published from this one.';

/**
 * The verdict a round was last checked again to, beside its first. Verify checks a round again for the module-form
 * table, then for the corrected type match, then after this machine's checker stopped a build (#179 W8o), each from the
 * verdict before it: the latest one saved is the round's verdict.
 */
export async function latestRecheck<T>(round: string, bound: (directory: string) => Promise<T | null>) {
  for (const name of [checkerLimitsRecheck, typeMatchRecheck, moduleFormRecheck]) {
    const recheck = path.join(round, name);
    const rechecked = await bound(recheck);
    if (rechecked) return { recheck, rechecked };
  }
  return { recheck: round, rechecked: null };
}

export async function publicationEvidence(options: EvidenceOptions) {
  const { entry, selection, session, transfer, workflow, signal } = options;
  const selector = options.attemptSelector ?? selection.attemptId;
  const verifyAgain = 'Run ' + options.commandName + ' verify ' + selector;
  const selected = rows(entry);
  if (
    !selected ||
    selected.verification?.status !== 'passed' ||
    selected.verification.id !== selection.verifyCheckId ||
    selected.novelty?.id !== selection.noveltyCheckId ||
    entry.attemptId !== selection.attemptId ||
    workflow.id !== selection.attemptId ||
    !workflow.runId ||
    !workflow.targetCard
  )
    throw new Error('The selected publication checks changed.');
  const { service, receipt } = session;
  const { check: verifyRef } = await service.call(
    'readVerificationCheck',
    { checkId: selection.verifyCheckId },
    undefined,
    receipt,
    signal
  );
  const check = await verificationCheckSchema.parseAsync(
    await readArtifactJson(service, receipt, verifyRef, z.unknown(), signal)
  );
  const { check: noveltyRef } = await service.call(
    'readNoveltyCheck',
    { checkId: selection.noveltyCheckId },
    undefined,
    receipt,
    signal
  );
  const novelty = await readArtifactJson(service, receipt, noveltyRef, noveltyCheckSchema, signal);
  if (
    check.status !== 'passed' ||
    !check.statement ||
    !check.checker ||
    !check.manifest ||
    !check.toolchain ||
    check.id !== selected.verification.id ||
    check.attemptId !== entry.attemptId ||
    check.contributorId !== entry.participantId ||
    check.targetVersionId !== entry.problem.targetVersionId ||
    check.resultRevisionId !== entry.eligibleResultId ||
    novelty.id !== selected.novelty.id ||
    novelty.attemptId !== entry.attemptId ||
    novelty.resultRevisionId !== check.resultRevisionId ||
    novelty.verdict !== selected.novelty.verdict ||
    novelty.checkedAt !== selected.novelty.checkedAt ||
    noveltyBlocksPublication(novelty) ||
    // The author states the headline and distinction derived from the indexed check exactly, so they must be the
    // fetched check's own.
    !samePublicationNovelty(selected.novelty, novelty) ||
    (novelty.verdict === 'prior_partial' && selected.result !== 'standard_met')
  )
    throw new Error('The recorded publication checks do not bind the current exact result.');
  // The results folder holds the check's evidence, or (a check run without one on this machine) its private workspace.
  const workspace = await checkedEvidenceWorkspace(
    entry,
    check.id,
    await resolvedVerificationRoot(options.verificationRoot)
  );
  if (!workspace) throw new Error('The verified results folder for this attempt is unavailable.');
  const { leanPath } = workspace;
  const evidencePath = path.join(leanPath, 'evidence', check.id);
  const manifest = await readArtifactJson(service, receipt, check.manifest, verifyManifestSchema, signal);
  if (
    await verificationEvidenceUnusable(
      { attemptId: entry.attemptId, resultsPath: workspace.resultsPath },
      check.id,
      check.manifest,
      manifest.files,
      workspace.ownFolder
    )
  )
    throw new Error('The checked Lean evidence is incomplete. ' + verifyAgain + ' to check it again.');
  if ((await fs.realpath(evidencePath)) !== evidencePath) throw new Error('The verified evidence path is unsafe.');
  const platformPin = verifiedPlatformPin(manifest, check.toolchain.toolchainSha256);
  const verifiedFiles = new Map(manifest.files.map(({ relativePath, artifact }) => [relativePath, artifact]));
  // #192 W8f: a supplied formalization is published as it was checked: its main file is the exact source it supplied.
  const suppliedOrigin = check.statement.origin.kind === 'supplied' ? check.statement.origin : null;
  if (suppliedOrigin && verifiedFiles.get(check.statement.relativePath)?.sha256 !== suppliedOrigin.sourceSha256)
    throw new Error('The checked main file differs from the supplied source, so this check cannot be published.');
  if (suppliedOrigin && (check.formalizer !== null || !check.review))
    throw new Error('The recorded check of the supplied formalization is incomplete.');
  // The public reader can resolve existing theorems only through the pinned Mathlib import wrapper.
  if (
    check.statement.origin.kind === 'existing' &&
    !importsPinnedVerificationModule(
      check.statement.origin,
      check.statement.relativePath,
      verifiedFiles.get(check.statement.relativePath)?.sha256
    )
  )
    throw new Error(externalPublicationSource);
  const provenanceRef = verifiedFiles.get('evidence/provenance.json');
  if (!provenanceRef)
    throw new Error(
      'This earlier check has no publication provenance. ' + verifyAgain + ' to check the exact result again.'
    );
  const provenance = await readArtifactJson(
    service,
    receipt,
    provenanceRef,
    verificationProvenanceRecordSchema,
    signal
  );
  const context = await readArtifactJson(service, receipt, provenance.context, verificationContextSchema, signal);
  const result = await exactResult(
    service,
    receipt,
    entry.problem.targetId,
    check.resultRevisionId,
    workflow.runId,
    signal
  );
  if (
    context.attempt.attemptId !== entry.attemptId ||
    !matchesPublicationResult(context.claim, result) ||
    !matchesPublicationResult(novelty.input.claim, result)
  )
    throw new Error('The publication scope differs from the reviewed result and novelty check.');

  const sourcePaths = manifest.files
    .map(({ relativePath }) => relativePath)
    .filter((name) => !name.startsWith('evidence/') && name.endsWith('.lean'));
  const files = manifest.files.filter(isPublicationVerificationFile);
  for (const [name, original] of [
    ['evidence/build.log', check.checker.build?.log],
    ['evidence/kernel-check.log', check.checker.kernelReplay?.log],
  ] as const)
    if (!original || canonicalTransportJson(verifiedFiles.get(name) ?? null) !== canonicalTransportJson(original))
      throw new Error('The passing verification log references do not match the checked project.');
  const actual = await captureVerificationSources(evidencePath);
  if (
    actual.length !== sourcePaths.length ||
    actual.some(
      ({ relativePath, sha256 }) =>
        !sourcePaths.includes(relativePath) || verifiedFiles.get(relativePath)?.sha256 !== sha256
    )
  )
    throw new Error('The Lean sources differ from the passed check.');
  const checked: PublicationSourceFile[] = files.map(({ relativePath, artifact }) => ({
    path: relativePath,
    sha256: artifact.sha256,
    byteLength: artifact.byteLength,
    async *open(localSignal = signal) {
      const file = path.join(evidencePath, relativePath);
      if ((await fs.realpath(path.dirname(file))) !== path.dirname(file))
        throw new Error('A checked publication file has an unsafe path.');
      const bytes = await readPrivateBytes(path.dirname(file), path.basename(file), artifact.byteLength);
      localSignal.throwIfAborted();
      if (bytes.byteLength !== artifact.byteLength || verificationSha256(bytes) !== artifact.sha256)
        throw new Error('A checked publication file differs from its receipt.');
      yield bytes;
    },
  }));
  const {
    approval,
    frozen,
    earlier,
    approvedNote,
    journalDirectory,
    reviewOrigin,
    reviewedInput,
    scope: retainedScope,
  } = await retainedPublicationApproval(
    await resolvedVerificationRoot(options.verificationRoot),
    { check, manifest, context, provenance },
    { service, receipt, signal }
  ).catch((error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof PublicationLineageUnavailable)
      throw new Error(
        error.message +
          ' This passing check cannot be published without its original approval lineage. Its saved evidence is kept. ' +
          verifyAgain +
          ' to check the exact result again.',
        { cause: error }
      );
    throw error;
  });
  for (const past of entry.verified ?? []) {
    if (past.id !== check.id && past.statement) earlier.push(past.statement);
  }
  const finalExecution = check.proofExecutions.at(-1);
  // #192 W8f: a supplied check has no proof rounds; its one Lean round is kept under its saved scope's draft id, which a
  // renewal at delivery may have succeeded (the lineage above reaches the published check from it).
  const roundExecutionId = suppliedOrigin ? retainedScope.draft.id : finalExecution?.executionId;
  const finalRound = suppliedOrigin
    ? path.join(journalDirectory, suppliedCheckRound)
    : await proofRoundDirectory(journalDirectory, finalExecution?.executionId, check.proofExecutions.length);
  const actualSha256 = verificationSha256(canonicalTransportJson(verificationInventory(actual)));
  const bound = (directory: string) => readBoundRound(directory, roundExecutionId!, actualSha256).catch(() => null);
  // V3: a round checked again against the module-form table keeps its passing verdict beside the first, and so does a
  // round checked again after an earlier audit's restatement comparison (CH-55532), or after this machine's checker
  // stopped its build (#179 W8o).
  const { recheck, rechecked } = finalExecution
    ? await latestRecheck(finalRound, bound)
    : { recheck: finalRound, rechecked: null };
  const round = rechecked ?? (roundExecutionId ? await bound(finalRound) : null);
  // V3: a proof held to the client's module-form table (not the frozen one) carries that derivation, so the package's
  // reader compares exactly with it. Unknown when the round is unreadable, so carried then too when one exists.
  const local =
    round &&
    (await readVerificationRound(rechecked ? recheck : finalRound, roundExecutionId!, actualSha256).catch(() => null));
  const passingTable = local && retainedMainTable(local);
  const moduleStatement =
    !passingTable || verificationSha256(passingTable) !== frozen.typeRepresentationSha256
      ? await readModuleStatement(journalDirectory, approval)
      : null;
  const verifiedProofExport =
    round?.proofExportSha256 &&
    round.checker.kernelReplay &&
    verificationSha256(verifiedKernelLog(round.checker.kernelReplay, round.proofExportSha256)) ===
      check.checker.kernelReplay?.log.sha256
      ? round.proofExportSha256
      : undefined;
  if (includesRetainedExternalSource(files, earlier, !suppliedOrigin)) throw new Error(externalPublicationSource);
  // The original manifest also inventories earlier proof attempts. This package has a separate,
  // final-proof inventory with an explicit link to the original verification receipt.
  const { source: originalStatementSource, ...statementEvidence } = check.statement;
  const publicationReceipt = Buffer.from(
    canonicalTransportJson({
      format: 'coldharvest-publication-verification-v1',
      checkId: check.id,
      resultRevisionId: check.resultRevisionId,
      status: check.status,
      // go-v2.57: the statement's fidelity label and any cited theorem the review could not read, as recorded.
      ...(check.fidelity && { fidelity: check.fidelity }),
      checkedAt: check.checkedAt,
      originalManifest: check.manifest,
      ...(verifiedProofExport && { verifiedProofExport }),
      statement: statementEvidence,
      originalStatementSource,
      typeRepresentationSha256: frozen.typeRepresentationSha256,
      ...(frozen.typeRepresentationFormat && { typeRepresentationFormat: frozen.typeRepresentationFormat }),
      ...(frozen.typeRenderingFormat && { typeRenderingFormat: frozen.typeRenderingFormat }),
      ...(frozen.instanceElision && { instanceElision: frozen.instanceElision }),
      ...(moduleStatement && {
        moduleStatement: {
          converter: moduleStatement.converter,
          approvedSourceSha256: moduleStatement.approvedSourceSha256,
          convertedSourceSha256: moduleStatement.convertedSourceSha256,
          typeRepresentationSha256: moduleStatement.typeRepresentationSha256,
          approvedTypeRepresentationSha256: moduleStatement.approvedTypeRepresentationSha256,
          auxiliaryProofs: moduleStatement.auxiliaryProofs,
        },
      }),
      checker: check.checker,
      checkerSource: verifiedFiles.get('evidence/checker.lean') ?? null,
      originalProvenance: provenanceRef,
      toolchain: check.toolchain,
      files,
    }) + '\n'
  );
  checked.push({
    path: 'evidence/verification.json',
    sha256: verificationSha256(publicationReceipt),
    byteLength: publicationReceipt.byteLength,
    async *open() {
      yield publicationReceipt;
    },
  });
  const card = await transfer.json(workflow.targetCard, targetCardSchema, signal);
  if (card.versionId !== context.attempt.problem.targetVersionId)
    throw new Error('The original question locator is for a different target version.');
  const { exclusions } = options;
  const sourceScanner = publicationScanner(exclusions);
  const checkReference = publicationTextCheck(sourceScanner);
  const problem = context.attempt.problem;
  const { refutation, standingRecord } = problem;
  const sources = problem.sources.filter(({ role }) => role === 'original');
  const originalUrls = sources.map(({ url }) => url);
  const sourceUrls = standingRecord
    ? [...new Set([standingRecord.baseline.source.url, ...originalUrls])]
    : (refutation?.bylineUrls ?? originalUrls);
  if (!sourceUrls.length) throw new Error('The checked target has no recorded original source.');
  const { papers, unreadPapers, unreadUrls, reachableUrls, equivalentUrls } = await readPublicationPapers(
    sourceUrls,
    signal,
    options.paperLookup,
    (url) => {
      sourceUrl(url, checkReference);
    },
    (url) => {
      const source = sources.find((ref) => ref.url === url);
      return source && publicationCollectionEntry(problem.title, source.title, source.locator ?? card.questionLocator);
    }
  );
  // A reachable copy may supply the byline, while the refutation citation stays on the pinned edition.
  const question = standingRecord
    ? { url: standingRecord.baseline.source.url, locator: standingRecord.baseline.source.locator }
    : refutation
      ? { url: refutation.sourceUrl, locator: refutation.locator }
      : publicationQuestionReference(sources, reachableUrls, equivalentUrls, card.questionLocator);
  if (!question) throw new Error('The checked target has no readable original paper.');
  const claimScope = context.claim.scope;
  const formalScope = check.statement.scope;
  const recordedScope = {
    ...(formalScope && {
      verificationKind: formalScope.hypotheses.length ? ('conditional' as const) : ('core' as const),
      formalDisclosure: verificationScopeDetails(formalScope, scopeConfirmed(check)).map(
        ({ label, value }) => label + ': ' + value
      ),
    }),
    covered: claimScope.description,
    assumptions: claimScope.assumptions,
  };
  const scope: PublicationCheckedClaim['scope'] =
    claimScope.coverage === 'partial'
      ? {
          kind: 'partial',
          ...recordedScope,
          remaining: standingRecord
            ? 'The rest of the record problem falls outside this formalization.'
            : refutation
              ? 'The rest of the published assertion falls outside this formalization.'
              : 'The rest of the original question falls outside this formalization.',
        }
      : { kind: claimScope.coverage, ...recordedScope };
  const restatement = check.checker.declarations.find((entry) => entry.role === 'restatement');
  const verification = checked.find((file) => file.path === 'Verification.lean');
  if (!verification) throw new Error('The checked project is missing Verification.lean.');
  const chunks: Uint8Array[] = [];
  for await (const chunk of verification.open(signal)) chunks.push(chunk);
  const readableStatement = publicationRestatement(Buffer.concat(chunks), restatement?.declaration ?? '');
  let restatementSignature: string | undefined;
  let restatementSignatureNameChecked = false;
  const boundRoundFile = (relativePath: string) => {
    const artifact = verifiedFiles.get(relativePath);
    return (
      artifact &&
      round?.status === 'passed' &&
      round.files.some(
        (file) =>
          file.relativePath === relativePath &&
          file.sha256 === artifact.sha256 &&
          file.byteLength === artifact.byteLength
      )
    );
  };
  const driver = verifiedFiles.get('evidence/checker.lean')?.sha256;
  // The optional signature comes from the original passing audit. Compare the
  // retained round's log and driver with the immutable server receipt before quoting it.
  if (
    boundRoundFile('evidence/build.log') &&
    boundRoundFile('evidence/checker.lean') &&
    driver &&
    (previousSignatureAuditDrivers.includes(driver) ||
      driver === verificationSha256(await fs.readFile(new URL('../verification-audit.lean', import.meta.url))))
  ) {
    const buildLog = checked.find((file) => file.path === 'evidence/build.log')!;
    const logChunks: Uint8Array[] = [];
    for await (const chunk of buildLog.open(signal)) logChunks.push(chunk);
    const signature = readVerificationRestatement(Buffer.concat(logChunks));
    if (
      signature &&
      (signature.declaration !== restatement?.declaration ||
        (await verificationTypeDigest(signature.elaboratedType)) !== restatement.typeSha256)
    )
      throw new Error('The Lean restatement signature differs from the passing declaration and source receipt.');
    restatementSignature = signature?.signature;
    restatementSignatureNameChecked = signature?.nameChecked === true;
  }
  const statement = check.statement.elaboratedType;
  const { claimKind } = result;
  const outcome = context.claim.outcome;
  const record = standingRecord && {
    ...standingRecord,
    // go-v2.57: only a statement the reviews confirmed establishes the solve's improvement; one labelled weaker,
    // different or disputed states the incumbent alone.
    improvement:
      scopeConfirmed(check) && checksRecordImprovement({ problem, claim: context.claim })
        ? context.claim.standingRecordResult?.value
        : undefined,
  };
  const claim: PublicationCheckedClaim =
    claimKind === 'counterexample' || claimKind === 'refutation'
      ? {
          kind: claimKind,
          statement,
          scope,
          outcome,
          refutedStatement: null,
          reviewedClaim: formalScope?.checked ?? context.claim.statement,
        }
      : { kind: claimKind === 'proof' ? 'proof' : 'checked_statement', statement, scope, outcome };
  const main = check.checker.declarations.find(({ declaration }) => declaration === check.statement!.declaration);
  if (!main) throw new Error('The passing verification audit must include the approved declaration.');
  const importedSource = check.statement.origin.kind === 'existing' ? check.statement.origin.lead.url : undefined;
  const importedRepository = check.statement.origin.kind === 'existing' ? check.statement.origin.lead.repository : null;
  const optionalLeads = [
    ...(importedRepository ? [importedRepository] : []),
    ...problem.sources.filter(({ role }) => role !== 'original').map(({ url }) => url),
    ...novelty.input.lean.flatMap((lead) => (lead.repository ? [lead.url, lead.repository] : [lead.url])),
    ...novelty.providers.flatMap(
      ({ delivery }) => delivery.output?.lean.flatMap((lead) => (lead.repository ? [lead.repository] : [])) ?? []
    ),
    ...novelty.input.lookups.flatMap((lookup) => lookup.results.map((lead) => lead.url)),
  ].filter((url) => {
    try {
      sourceUrl(url, checkReference);
      return true;
    } catch {
      return false;
    }
  });
  const citationUrls = [
    ...(formalScope?.hypotheses.map(({ url }) => url) ?? []),
    question.url,
    ...sourceUrls,
    ...novelty.providers.flatMap(({ delivery: { output } }) =>
      output
        ? [
            ...output.sources.map((source) => source.url),
            ...output.lean.map((lead) => lead.url),
            ...output.coverage.flatMap((gap) => (gap.url ? [gap.url] : [])),
          ]
        : []
    ),
    ...optionalLeads,
    ...(importedSource ? [importedSource] : []),
  ].filter((url) => /^https?:\/\//i.test(url));
  const reviewedProof = await (async () => {
    return publicationReviewedProofFromInput(reviewOrigin, { service, receipt, signal }, reviewedInput);
  })().catch((error: unknown) => {
    signal.throwIfAborted();
    if (publicationReviewUnavailable(error)) return [];
    throw error;
  });
  const informalCitations = reviewedProofCitations(reviewedProof, sourceScanner, signal);
  const poserAttribution = publicationPoserAttribution(card);
  const evidence: PublicationEvidence = {
    ...(verifiedProofExport && { verifiedProofExport }),
    selection,
    ...(() => {
      const text = publicationNovelty(novelty);
      return text && { novelty: text };
    })(),
    ...(informalCitations.length && { informalCitations }),
    ...(poserAttribution && { poserAttribution }),
    recordedCitations: {
      urls: [...new Set(citationUrls)],
      originals: sources
        .filter(({ url }) => citationUrls.includes(url))
        .map(({ url, title }) => ({ url, title: title ?? null })),
    },
    subjects: card.fields.map(({ label }) => label),
    // Presentation receives the same selected records as the author; it never reopens a verification.
    formalScope,
    // #192 W8f: no ColdHarvest model wrote a supplied formalization; the publication names its reviewer and the
    // reviewer's verdict on the original question (`targetVerdict`; `verdict` compares with the solve's claim).
    ...(suppliedOrigin &&
      check.review && {
        suppliedFormalization: {
          reviewer: modelDisplayName(check.review.route.modelId),
          verdict: check.review.targetVerdict ?? null,
        },
      }),
    ...(check.fidelity && { fidelity: check.fidelity }),
    ...(secondCheckMissing(check) && { secondCheckMissing: secondCheckMissing(check)! }),
    literature: novelty.providers.flatMap(
      ({ delivery }) =>
        delivery.output?.sources.filter(
          (s) => s.access !== 'blocked' && s.access !== 'unavailable' && citationUrls.includes(s.url)
        ) ?? []
    ),
    resultFacts: {
      reviewedResult: context.claim.statement,
      mainDeclaration: main.declaration,
      declarationFile: check.statement.relativePath,
      axioms: main.axioms,
      restatementAxioms: restatement?.axioms ?? [],
      nativeAxioms: check.checker.nativeDecideAxioms ?? [],
      nonvacuity: check.checker.nonvacuity,
      witnesses: check.checker.declarations
        .filter((entry) => entry.role === 'witness')
        .map((entry) => entry.declaration),
      ...(importedSource && { importedSource }),
      ...(check.checker.nativeDecideAxioms && {
        mainUsesNative: main.axioms.some((axiom) => check.checker!.nativeDecideAxioms!.includes(axiom)),
      }),
    },
    package: {
      citationUrls: [
        ...new Set([...citationUrls, ...equivalentUrls.values(), ...informalCitations.map(({ url }) => url)]),
      ],
      checked,
      proof: {
        statement: check.statement.elaboratedType,
        readableStatement,
        ...(frozen.instanceElision && { instancePlaceholders: true }),
        ...(restatementSignature && { restatementSignature, restatementSignatureNameChecked }),
        restatementDeclaration: restatement?.declaration ?? '',
        declarations: check.checker.declarations.map(({ declaration }) => declaration),
        usesNativeDecide: check.checker.usesNativeDecide,
        leanVersion: check.toolchain.lean,
        mathlibRevision: check.toolchain.mathlib,
        ...(platformPin?.platform === 'darwin' && { verifiedPlatform: 'macOS arm64' as const }),
      },
      embedsThirdPartyMaterial: check.statement.origin.kind === 'existing',
    },
    outreach: {
      sourceCitations: originalUrls.filter((url) => reachableUrls.has(url)),
      paperTitle:
        sources.find(({ url }) => url === question.url || equivalentUrls.get(url) === question.url)?.title ??
        standingRecord?.baseline.source.title ??
        (refutation ? problem.title : null),
      searchLimits: publicationSearchLimits(novelty),
      statementReview: approvedNote,
      reviewedSummary: reviewedPublicationSummary({ verdict: check.review?.verdict ?? null, note: approvedNote }),
      ...publicationOutreachSources(papers),
      claim,
      question: {
        url: question.url,
        location: question.locator ?? problem.title,
        assumptions: problem.assumptions,
        ...(refutation ? { assertion: { statement: problem.statement, sourceVersion: refutation.sourceVersion } } : {}),
        ...(record ? { record: publicationStandingRecord(record) } : {}),
      },
    },
    exclusions,
    publicEvidence: [
      canonicalTransportJson(context.claim),
      canonicalTransportJson({
        originalQuestion: {
          statement: problem.statement,
          assumptions: problem.assumptions,
          successStandard: problem.successStandard,
          source: question.url,
          locator: question.locator,
          ...(refutation ? { workType: card.workType, sourceVersion: refutation.sourceVersion } : {}),
          ...(standingRecord ? { workType: 'break_record', standingRecord } : {}),
        },
      }),
      canonicalTransportJson({ result, verdict: novelty.verdict, checkedAt: novelty.checkedAt }),
      canonicalTransportJson({
        solve: entry.solves.find(({ resultRevisionId }) => resultRevisionId === result.id),
        novelty: novelty.providers.map(({ profile: { model }, delivery }) => ({
          provider: model.provider,
          model: model.modelId,
          report: delivery.output,
        })),
      }),
      canonicalTransportJson({
        verification: check.id,
        estimated: check.estimate,
        ...(check.reusedApprovalFrom && { reusedApprovalFrom: check.reusedApprovalFrom }),
        ...(check.retriedExecutions && { retriedExecutions: check.retriedExecutions }),
        statement: check.statementExecution,
        formalizer: check.formalizer,
        statementOrigin: check.statement.origin,
        review: check.review,
        ...(check.fidelity && { fidelity: check.fidelity }),
        proofExecutions: check.proofExecutions,
        checkedAt: check.checkedAt,
      }),
    ],
  };
  return {
    evidence,
    frozen,
    checkerSourceSha256: driver,
    sourcePaths,
    check,
    round,
    verifiedProofExport,
    moduleTypeRepresentation: moduleStatement?.typeRepresentation,
    receiptSha256: verificationSha256(publicationReceipt),
    unreadPapers,
    unreadUrls,
  };
}
