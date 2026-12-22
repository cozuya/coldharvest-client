import {
  canonicalTransportJson,
  idSchema,
  verificationCheckSchema,
  verificationContextSchema,
  verifyManifestSchema,
  verifyApprovedStatementSchema,
  verifyReviewStoredOutputSchema,
  verifyStatementEvidenceSchema,
  type VerificationCheck,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { readArtifactJson } from '../artifacts.ts';
import { LaunchServiceError, type LaunchService } from '../service.ts';
import {
  archiveSchema,
  checkArchiveMembership,
  checkInformalProof,
  checkProofPrivacy,
  type InformalProof,
} from '../verification-archive.ts';
import { verificationProvenanceRecordSchema } from '../verification-delivery.ts';
import { verificationSha256 } from '../verification-snapshot.ts';
import { withoutRefusals } from '../verification-fallback.ts';
import { proofRoundDirectory, savedVerificationInput, readVerificationPhaseReceipt } from '../verification-phase.ts';
import type { VerificationContext } from '../verification-inputs.ts';
import { sourceUrl } from './links.ts';
import { publicationScanner, publicationTextCheck, scanPublicationPath } from './privacy.ts';
import { inspectPublicationMarkdown } from './archive.ts';

type Manifest = z.infer<typeof verifyManifestSchema>;
type Statement = NonNullable<VerificationCheck['statement']>;
const exact = (a: unknown, b: unknown) => canonicalTransportJson(a) === canonicalTransportJson(b);

export function statementSurface(statement: Statement) {
  const { source, ...rest } = statement;
  return { ...rest, source: { sha256: source.sha256, byteLength: source.byteLength } };
}

/** Findings may be attached to an immutable result after its first review. */
export function samePublicationClaimSurface(a: VerificationContext, b: VerificationContext) {
  const { findings: _a, ...claimA } = a.claim;
  const { findings: _b, ...claimB } = b.claim;
  return (
    a.attempt.attemptId === b.attempt.attemptId &&
    exact(a.attempt.problem, b.attempt.problem) &&
    a.attempt.eligibleResultId === b.attempt.eligibleResultId &&
    exact(claimA, claimB)
  );
}

export function samePublicationApproval(a: VerificationCheck, b: VerificationCheck) {
  return (
    a.attemptId === b.attemptId &&
    a.contributorId === b.contributorId &&
    a.targetVersionId === b.targetVersionId &&
    a.resultRevisionId === b.resultRevisionId &&
    !!a.statement &&
    !!b.statement &&
    !!a.review &&
    !!b.review &&
    exact(statementSurface(a.statement), statementSurface(b.statement)) &&
    exact(a.statementExecution, b.statementExecution) &&
    exact(a.review, b.review)
  );
}

class PublicationReviewUnavailable extends Error {}

/** The retained local evidence cannot establish the publication lineage of a passing
 * check. Its saved evidence is kept; an explicit recheck produces a new lineage. */
export class PublicationLineageUnavailable extends Error {}

export function publicationReviewUnavailable(error: unknown) {
  return (
    error instanceof PublicationReviewUnavailable ||
    (error instanceof LaunchServiceError && (error.code === 'NOT_FOUND' || error.code === 'UPLOAD_INCOMPLETE'))
  );
}

export type ReviewOrigin = {
  check: VerificationCheck;
  manifest: Manifest;
  context: VerificationContext;
  provenance?: z.infer<typeof verificationProvenanceRecordSchema>;
};
type ReadOptions = {
  service: Pick<LaunchService, 'call' | 'getContent'>;
  receipt: string;
  signal: AbortSignal;
};

export async function publicationReviewHistory(
  initial: ReviewOrigin,
  { service, receipt, signal }: ReadOptions
): Promise<ReviewOrigin[]> {
  const history = [initial];
  let current = initial;
  const seen = new Set([current.check.id]);
  while (current.check.reusedApprovalFrom) {
    signal.throwIfAborted();
    const id = current.check.reusedApprovalFrom;
    if (seen.has(id)) throw new Error('The publication approval history loops.');
    seen.add(id);
    const { check: ref } = await service.call('readVerificationCheck', { checkId: id }, undefined, receipt, signal);
    const check = await verificationCheckSchema.parseAsync(
      await readArtifactJson(service, receipt, ref, z.unknown(), signal)
    );
    if (
      check.id !== id ||
      check.status === 'passed' ||
      !check.proofExecutions.length ||
      !samePublicationApproval(initial.check, check)
    )
      throw new Error('The earlier publication approval differs from the selected result.');
    if (!check.manifest)
      throw new PublicationReviewUnavailable('The earlier publication approval manifest is unavailable.');
    const manifest = await readArtifactJson(service, receipt, check.manifest, verifyManifestSchema, signal);
    const provenanceRef = manifest.files.find(
      ({ relativePath }) => relativePath === 'evidence/provenance.json'
    )?.artifact;
    if (!provenanceRef)
      throw new PublicationReviewUnavailable('The earlier publication approval has no available bound context.');
    const provenance = await readArtifactJson(
      service,
      receipt,
      provenanceRef,
      verificationProvenanceRecordSchema,
      signal
    );
    const context = await readArtifactJson(service, receipt, provenance.context, verificationContextSchema, signal);
    if (!samePublicationClaimSurface(initial.context, context))
      throw new Error('The earlier reviewed claim or scope differs from the selected result.');
    current = { check, manifest, context, provenance };
    history.push(current);
  }
  return history;
}

export async function publicationReviewOrigin(initial: ReviewOrigin, options: ReadOptions): Promise<ReviewOrigin> {
  return (await publicationReviewHistory(initial, options)).at(-1)!;
}

const phaseSchema = z.object({
  format: z.literal('coldharvest-verification-phase-v1'),
  phase: z.literal('review'),
  executionId: idSchema,
  user: z.string(),
  // go-v2.42: an archived review before the fidelity review has none.
  output: verifyReviewStoredOutputSchema,
});

const withoutProofHint = ({ proofHint: _hint, ...context }: ReviewOrigin['context']) => context;

/** Use the actual input archived with the independent review, not a later
 * proof draft or novelty-search result. Absence supplies no citations. */
export async function publicationReviewedInput(origin: ReviewOrigin, options: ReadOptions) {
  const { check, manifest, context } = origin;
  const review = check.review;
  if (!review || !check.statement) return null;
  const ref = manifest.files.find(
    ({ relativePath }) => relativePath === 'evidence/phase-' + review.executionId + '.json'
  )?.artifact;
  if (!ref) return null;
  const { service, receipt, signal } = options;
  const phase = await readArtifactJson(service, receipt, ref, phaseSchema, signal).catch((error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof LaunchServiceError && (error.code === 'NOT_FOUND' || error.code === 'UPLOAD_INCOMPLETE'))
      return null;
    throw error;
  });
  if (!phase) return null;
  const input = savedVerificationInput(phase.user);
  const observed = verifyStatementEvidenceSchema.safeParse(input.statement);
  if (
    phase.executionId !== review.executionId ||
    input.phase !== 'review' ||
    input.typeRepresentation === undefined ||
    // go-v2.66: only the proof rounds read the check's hint; its review was given the context without it.
    !exact(input.context, withoutProofHint(context)) ||
    !observed.success ||
    !exact(statementSurface(observed.data), statementSurface(check.statement)) ||
    phase.output.verdict !== review.verdict ||
    phase.output.note !== review.note ||
    !exact(phase.output.scopeReview ?? null, review.scopeReview ?? null) ||
    // go-v2.42 (VF): the fidelity review too; both records lack it only for a review from before go-v2.42.
    !exact(phase.output.targetVerdict ?? null, review.targetVerdict ?? null) ||
    !exact(phase.output.targetNote ?? null, review.targetNote ?? null) ||
    !exact(phase.output.checklist ?? null, review.checklist ?? null) ||
    // go-v2.52: and the catalog-claim assessment of a stronger type (the stored review omits the reviewer's null).
    !exact(phase.output.catalogClaim ?? null, review.catalogClaim ?? null)
  )
    throw new Error('The archived independent review differs from its published approval.');
  // An unscoped independent reviewer deliberately receives no informal proof,
  // even if the other phases retained one. Keep omission distinct from an empty input.
  // Early compact previews omitted the separate label, but their compiler
  // table identifies its exact format. Legacy reprStr is not such a table.
  let representationFormat = input.typeRepresentationFormat;
  if (representationFormat === undefined && input.typeRepresentation.startsWith('{')) {
    try {
      if (
        z
          .object({
            format: z.literal('expr-table-v1'),
            theorem: z.array(z.unknown()),
            definitions: z.array(z.unknown()),
            nodes: z.array(z.unknown()),
          })
          .safeParse(JSON.parse(input.typeRepresentation)).success
      )
        representationFormat = 'expr-table-v1';
    } catch {
      /* Not a self-identifying expression table. */
    }
  }
  const representation = {
    typeRepresentationSha256: verificationSha256(input.typeRepresentation),
    typeRepresentationFormat: representationFormat,
  };
  if (input.informalProof === undefined) return { archive: null, ...representation };
  const archive = archiveSchema.parse({
    resultRevisionId: check.resultRevisionId,
    files: input.informalProof,
    omitted: 0,
  });
  checkInformalProof(archive, context, options);
  return { archive, ...representation };
}

const proofPhaseSchema = z.object({
  format: z.literal('coldharvest-verification-phase-v1'),
  phase: z.literal('proof'),
  executionId: idSchema,
  user: z.string().optional(),
});

/** The first actual proof dispatch began from the approved source inventory,
 * before any proof attempt could change that project. A historical receipt may
 * have no archived request; a present request must match its own published check. */
export async function publicationProofInventory(origin: ReviewOrigin, options: ReadOptions, directory: string) {
  const { check, manifest, context } = origin;
  if (!check.statement || !check.review) return null;
  const { service, receipt, signal } = options;
  for (const [i, execution] of check.proofExecutions.entries()) {
    signal.throwIfAborted();
    const ref = manifest.files.find(
      ({ relativePath }) => relativePath === 'evidence/phase-' + execution.executionId + '.json'
    )?.artifact;
    const phase = ref
      ? await readArtifactJson(service, receipt, ref, proofPhaseSchema, signal).catch((error: unknown) => {
          signal.throwIfAborted();
          if (error instanceof LaunchServiceError && error.code === 'NOT_FOUND')
            throw new PublicationLineageUnavailable('The recorded proof input of a published check is unavailable.');
          if (publicationReviewUnavailable(error))
            throw new Error(
              'The recorded proof input is unavailable. Retry publication when its artifact can be read.'
            );
          throw error;
        })
      : null;
    if (phase && phase.executionId !== execution.executionId)
      throw new Error('The archived proof execution differs from its published check.');
    if (phase?.user === undefined) {
      // A zero spend alone never proves an unsent attempt. Only its matching,
      // explicit local disposition permits advancing to a later dispatched input.
      const local = await readVerificationPhaseReceipt(
        await proofRoundDirectory(directory, execution.executionId, i + 1),
        'proof'
      );
      if (
        local?.unsent === true &&
        local.receipt.spendMicrousd === 0 &&
        local.output === null &&
        !local.computation &&
        exact(local.receipt, withoutRefusals({ proofExecutions: [execution] }).proofExecutions[0])
      )
        continue;
      return null; // No evidence proving a later request started from the initial project.
    }
    const input = savedVerificationInput(phase.user);
    const approved = await verifyApprovedStatementSchema.safeParseAsync(input.approved);
    if (
      input.phase !== 'proof' ||
      !exact(input.context, context) ||
      input.reusedApprovalFrom !== check.reusedApprovalFrom ||
      !approved.success ||
      !exact(statementSurface(approved.data.statement), statementSurface(check.statement)) ||
      !exact(approved.data.review, withoutRefusals(check).review) ||
      // go-v2.57: the label the proof ran under is the published check's.
      !exact(approved.data.fidelity ?? null, check.fidelity ?? null) ||
      !input.projectFiles
    )
      throw new Error('The archived proof input differs from its published approval.');
    return input.projectFiles;
  }
  return null;
}

export async function publicationReviewedProof(origin: ReviewOrigin, options: ReadOptions): Promise<InformalProof> {
  return publicationReviewedProofFromInput(origin, options, await publicationReviewedInput(origin, options));
}

export async function publicationReviewedProofFromInput(
  origin: ReviewOrigin,
  options: ReadOptions,
  reviewed: Awaited<ReturnType<typeof publicationReviewedInput>>
): Promise<InformalProof> {
  const archive = reviewed?.archive;
  if (!archive?.files.length) return [];
  // The selected archive must be the proof actually attached to the reviewed
  // solve snapshot, not just bytes that happen to have a matching filename.
  return (await checkArchiveMembership(archive, origin.context, options, true)) ? archive.files : [];
}

export interface ReviewedProofCitation {
  path: string;
  label: string;
  locator: string;
  url: string;
}

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const locatorPattern =
  /\b(?:Theorems?|Propositions?)\s+(?:[A-Z]\.)?\d+(?:\.\d+)*(?:[a-z]|\([A-Za-z0-9]+\))*(?:(?:\s*,\s*|\s+and\s+)(?:[A-Z]\.)?\d+(?:\.\d+)*(?:[a-z]|\([A-Za-z0-9]+\))*)*$/iu;
const numberedReference = /\b(?:Theorems?|Propositions?)\s+(?:[A-Z]\.)?\d/iu;
// An explicitly linked lettered or Roman designation (Theorem A, Proposition IV)
// names one result too. Case-sensitive, so ordinary words are not locators.
// The designation must end the label, so linked prose such as "Theorem I used"
// is not a locator. Only the designation is the locator; the label stays as written.
const letteredReference =
  /(?<![\p{L}\p{N}])(?:Theorems?|Propositions?|THEOREMS?|PROPOSITIONS?)\s+(?:[A-Z]|(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3}))(?=[.,;:]?$)/u;

/** Only an explicit Markdown link with an explicit theorem/proposition locator
 * in the bound reviewed archive supplies a recorded source identity. Unlinked commentary is not evidence. */
export function reviewedProofCitations(
  files: InformalProof,
  scan: ReturnType<typeof publicationScanner>,
  signal?: AbortSignal
): ReviewedProofCitation[] {
  const checkReference = publicationTextCheck(scan);
  const found = new Map<string, ReviewedProofCitation>();
  for (const { relativePath, source } of files) {
    if (!/\.(?:md|markdown|txt)$/iu.test(relativePath)) continue;
    try {
      scanPublicationPath(relativePath);
      checkProofPrivacy(relativePath, source, checkReference);
      inspectPublicationMarkdown(source, scan, signal);
    } catch {
      signal?.throwIfAborted();
      continue; // Never derive public citations from an excluded proof file.
    }
    const tree = markdown.parse(source);
    type Node =
      | typeof tree
      | (typeof tree.children)[number]
      | { type: string; children?: Node[]; value?: string; url?: string; identifier?: string };
    // A raw HTML wrapper can span adjacent Markdown nodes, including a link
    // inside a deleted passage. Only comments and explicit line breaks are
    // interpreted here; decline citations from other HTML rather than invent
    // a visible theorem number from unanalyzed markup.
    const htmlBreak = /^<br(?:\s[^>]*|\/)?>$/iu;
    const unsupportedHtml = (node: Node): boolean =>
      (node.type === 'html' &&
        'value' in node &&
        typeof node.value === 'string' &&
        !htmlBreak.test(node.value) &&
        !/^<!--[\s\S]*-->$/u.test(node.value)) ||
      ('children' in node && !!node.children?.some(unsupportedHtml));
    if (unsupportedHtml(tree)) continue;
    const definitions = new Map<string, string>();
    const footnotes = new Map<string, Node>();
    function collect(node: Node) {
      if (
        node.type === 'footnoteDefinition' &&
        'identifier' in node &&
        typeof node.identifier === 'string' &&
        !footnotes.has(node.identifier)
      )
        footnotes.set(node.identifier, node);
      if (
        node.type === 'definition' &&
        'identifier' in node &&
        typeof node.identifier === 'string' &&
        'url' in node &&
        typeof node.url === 'string' &&
        !definitions.has(node.identifier)
      )
        definitions.set(node.identifier, node.url);
      if ('children' in node && node.children) node.children.forEach(collect);
    }
    collect(tree);
    const text = (node: Node): string =>
      node.type === 'break' ||
      (node.type === 'html' && 'value' in node && typeof node.value === 'string' && htmlBreak.test(node.value))
        ? ' '
        : node.type === 'html' || node.type === 'delete'
          ? ''
          : (node.type === 'image' || node.type === 'imageReference') && 'alt' in node && typeof node.alt === 'string'
            ? node.alt
            : 'value' in node && typeof node.value === 'string'
              ? node.value
              : 'children' in node && node.children
                ? node.children.map(text).join('')
                : '';
    const unlabelledImage = (node: Node): boolean =>
      ((node.type === 'image' || node.type === 'imageReference') &&
        (!('alt' in node) || typeof node.alt !== 'string' || !node.alt.trim())) ||
      ('children' in node && !!node.children?.some(unlabelledImage));
    const visitedFootnotes = new Set<string>();
    const visit = (node: Node) => {
      if (node.type === 'footnoteDefinition' || node.type === 'delete') return;
      if (
        node.type === 'footnoteReference' &&
        'identifier' in node &&
        typeof node.identifier === 'string' &&
        !visitedFootnotes.has(node.identifier)
      ) {
        visitedFootnotes.add(node.identifier);
        const definition = footnotes.get(node.identifier);
        if (definition && 'children' in definition && definition.children) definition.children.forEach(visit);
      }
      const url =
        node.type === 'link' && 'url' in node && typeof node.url === 'string'
          ? node.url
          : node.type === 'linkReference' && 'identifier' in node && typeof node.identifier === 'string'
            ? definitions.get(node.identifier)
            : undefined;
      if (url && !unlabelledImage(node)) {
        const label = text(node).replace(/\s+/gu, ' ').trim();
        // Keep an unusual numbered label intact rather than guessing a
        // locator by dropping its part number or appendix suffix.
        const first = numberedReference.exec(label);
        const suffix = locatorPattern.exec(label);
        const locator = !first
          ? letteredReference.exec(label)?.[0].replace(/\s+/gu, ' ')
          : suffix?.index === first.index
            ? suffix[0]
            : label;
        if (locator) {
          try {
            sourceUrl(url, checkReference);
            checkReference(relativePath);
            checkReference(label);
            const item = { path: relativePath, label, locator, url };
            found.set(canonicalTransportJson(item), item);
          } catch {
            /* A private or unusable reference is not a publication citation. */
          }
        }
      }
      if ('children' in node && node.children) node.children.forEach(visit);
    };
    visit(tree);
  }
  return [...found.values()];
}
