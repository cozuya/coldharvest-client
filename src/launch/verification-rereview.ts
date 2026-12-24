// go-v2.42 (VF): a check approved before statement reviews compared the Lean type with the catalog problem is re-reviewed,
// not reused. The re-review judges the earlier check's exact frozen statement afresh (no re-drafting); when it approves
// a passing check, that check's proof stands unchanged (`inheritedProof`) and is carried as the same bytes.
import { z } from 'zod';
import {
  canonicalTransportJson,
  transportLimits,
  verifyManifestSchema,
  withRefusedReceipts,
  type VerificationCheck,
  type VerifyReceipt,
} from '@coldharvest/contracts/go-v2';
import { readArtifactBytes, readArtifactJson } from './artifacts.ts';
import type { LaunchService } from './service.ts';
import { citationEditionMatches, citationSources as citationSourcesSchema } from './verification-citations.ts';
import {
  judgeInstructionBeforeDirection,
  refutationInstruction,
  reviewOpeningBeforeDirection,
  savedVerificationInput,
} from './verification-phase.ts';
import { verificationSha256 } from './verification-snapshot.ts';

const provenancePath = 'evidence/provenance.json';
const phaseExecution = (relativePath: string) =>
  /^evidence\/phase-([0-9a-f-]+)\.json$/u.exec(relativePath)?.[1] ?? null;

const reviewPhase = z.object({ user: z.string() });

/** The statement as the review judged it: its source by digest, since a reference's ID may differ between records. */
function statementSurface(statement: unknown) {
  if (!statement || typeof statement !== 'object' || !('source' in statement)) return null;
  const { source, ...rest } = statement as { source: { sha256?: unknown; byteLength?: unknown } };
  return canonicalTransportJson({ ...rest, source: { sha256: source.sha256, byteLength: source.byteLength } });
}

/**
 * What a re-review needs from the service's record of the earlier check: the exact review input (the type
 * representation, cited sources and informal proof it was shown) and the files a passing proof carries unchanged
 * (every file except the provenance and the earlier estimate's and review's phase files). Null when the earlier
 * review's input cannot be read back.
 */
export async function rereviewInputs(
  service: Pick<LaunchService, 'getContent'>,
  receipt: string,
  prior: VerificationCheck,
  signal: AbortSignal
) {
  if (!prior.manifest || !prior.review || !prior.statement) return null;
  const manifest = await readArtifactJson(service, receipt, prior.manifest, verifyManifestSchema, signal);
  const reviewFile = manifest.files.find(
    ({ relativePath }) => relativePath === 'evidence/phase-' + prior.review!.executionId + '.json'
  );
  if (!reviewFile) return null;
  const reviewBytes = await readArtifactBytes(
    service,
    receipt,
    reviewFile.artifact,
    transportLimits.artifactBytes,
    signal
  );
  let extra: Record<string, unknown>;
  // A review input this client cannot read back (an older record format) cannot be re-reviewed.
  try {
    const saved = savedVerificationInput(reviewPhase.parse(JSON.parse(reviewBytes.toString('utf8'))).user);
    // The archived input must be the review of this exact frozen statement, with its compiler representation and one
    // source per cited hypothesis, in order; otherwise a reviewer could approve a different or unsupported proposition.
    const hypotheses = prior.statement.scope?.hypotheses ?? [];
    // The archived sources must have the shape a fresh review reads, each from the cited edition.
    const cited = citationSourcesSchema.safeParse(saved.citationSources ?? []);
    if (
      saved.phase !== 'review' ||
      statementSurface(saved.statement) !== statementSurface(prior.statement) ||
      typeof saved.typeRepresentation !== 'string' ||
      !cited.success ||
      cited.data.length !== hypotheses.length ||
      cited.data.some(
        (item, at) =>
          item.citationUrl !== hypotheses[at]!.url ||
          (item.source !== null && !citationEditionMatches(hypotheses[at]!, item.source.url))
      )
    )
      return null;
    const { typeRepresentation, typeRepresentationFormat, citationSources, informalProof } = saved;
    extra = {
      ...(typeRepresentation !== undefined && { typeRepresentation }),
      ...(typeRepresentationFormat !== undefined && { typeRepresentationFormat }),
      ...(citationSources !== undefined && { citationSources }),
      ...(informalProof !== undefined && { informalProof }),
    };
  } catch {
    return null;
  }
  // go-v2.74: with the calls a model declined for them (`refusedBy`; go-v2.77: and the capped ones, `limitedBy`): the
  // service counts their files as carried too.
  const executions = (receipts: readonly (VerifyReceipt | null)[]) =>
    withRefusedReceipts(receipts.filter((item) => item !== null)).map(({ executionId }) => executionId);
  const carried = new Set(executions([prior.statementExecution, ...prior.proofExecutions]));
  const files: { relativePath: string; bytes: Buffer; sha256: string }[] = [];
  for (const { relativePath, artifact } of manifest.files) {
    const phase = phaseExecution(relativePath);
    if (relativePath === provenancePath || (phase !== null && !carried.has(phase))) continue;
    const bytes = await readArtifactBytes(service, receipt, artifact, transportLimits.artifactBytes, signal);
    files.push({ relativePath, bytes, sha256: verificationSha256(bytes) });
  }
  const statementPath = files.some(({ relativePath }) => relativePath === 'evidence/statement.lean')
    ? 'evidence/statement.lean'
    : prior.statement.relativePath;
  // A review that does not approve publishes only the borrowed statement and its drafting record.
  const drafting = new Set(executions([prior.statementExecution]));
  const statementFiles = files.filter(
    ({ relativePath }) => relativePath === statementPath || drafting.has(phaseExecution(relativePath) ?? '')
  );
  if (!statementFiles.some(({ relativePath }) => relativePath === statementPath)) return null;
  // Cited sources an earlier review could not read leave the statement unapprovable, as in a first review.
  const sourcesAvailable = citationSourcesSchema
    .safeParse(extra.citationSources ?? [])
    .data?.every(({ source }) => source !== null);
  // go-v2.43 (VF2): the project's Lean sources, from which the back-translation reads the definitions the type uses.
  const project = files.filter(
    ({ relativePath }) => relativePath.endsWith('.lean') && !relativePath.startsWith('evidence/')
  );
  const inProject = project.some(({ relativePath }) => relativePath === prior.statement!.relativePath);
  const leanSources = (
    inProject ? project : [...project, ...files.filter(({ relativePath }) => relativePath === statementPath)]
  ).map(({ relativePath, bytes }) => ({ relativePath, text: bytes.toString('utf8') }));
  return {
    extra,
    files,
    statementFiles,
    leanSources,
    leanStatementPath: inProject ? prior.statement.relativePath : statementPath,
    sourcesAvailable: sourcesAvailable === true,
  };
}

const publishedPhase = z.object({
  format: z.literal('coldharvest-verification-phase-v1'),
  phase: z.enum(['review', 'backjudge']),
  executionId: z.string(),
  system: z.string(),
});

/** Answers already read in this process, by the manifest's digest and the phase's execution: both are immutable. */
const directionRead = new Map<string, boolean>();

/**
 * Whether a check's published phase file, bound to that phase and execution, holds a text that `matches`. False when the
 * manifest names no such file, or it is bound to another execution or cannot be parsed. A failed read is thrown.
 */
async function phaseSystemMatches(
  service: Pick<LaunchService, 'getContent'>,
  receipt: string,
  manifestRef: NonNullable<VerificationCheck['manifest']>,
  phase: 'review' | 'backjudge',
  executionId: string,
  matches: (system: string) => boolean,
  signal: AbortSignal
) {
  const key = manifestRef.sha256 + ':' + executionId;
  const known = directionRead.get(key);
  if (known !== undefined) return known;
  const manifest = await readArtifactJson(service, receipt, manifestRef, verifyManifestSchema, signal);
  const file = manifest.files.find(({ relativePath }) => relativePath === 'evidence/phase-' + executionId + '.json');
  let found = false;
  if (file) {
    const bytes = await readArtifactBytes(service, receipt, file.artifact, transportLimits.artifactBytes, signal);
    try {
      const saved = publishedPhase.parse(JSON.parse(bytes.toString('utf8')));
      found = saved.phase === phase && saved.executionId === executionId && matches(saved.system);
    } catch {
      // Not a phase file this client can read: it identifies nothing.
    }
  }
  directionRead.set(key, found);
  return found;
}

/**
 * Whether the back-translation judge of a check ran before it was told the claim's direction. Its published phase file,
 * bound to that judge's execution, holds `judgeInstructionBeforeDirection` and not `refutationInstruction` (a
 * refutation target's judge was given the direction by it). False when the check names no judge, or the file is
 * missing, bound to another execution or cannot be read: it only decides an optional re-review, so nothing else waits
 * on it. An abort is thrown.
 */
export async function judgedWithoutDirection(
  service: Pick<LaunchService, 'getContent'>,
  receipt: string,
  check: Pick<VerificationCheck, 'manifest' | 'backTranslation'>,
  signal: AbortSignal
) {
  const judge = check.backTranslation?.judge;
  if (!check.manifest || !judge) return false;
  try {
    return await phaseSystemMatches(
      service,
      receipt,
      check.manifest,
      'backjudge',
      judge.executionId,
      (system) => system.includes(judgeInstructionBeforeDirection) && !system.includes(refutationInstruction),
      signal
    );
  } catch (error) {
    if (signal.aborted) throw error;
    return false;
  }
}

/**
 * Whether a check's statement review ran before it was told the claim's direction: its published phase file, bound to
 * that review's execution, holds `reviewOpeningBeforeDirection`. A refutation target's review did too: its instruction
 * gave a direction to the statement, not to what `catalogClaim` asks. False when the manifest names no such file. Unlike
 * the judge's, a read the service failed, a named file it does not have included, is thrown: taking it for a no would
 * start a full new check in the re-review's place.
 */
export async function reviewedWithoutDirection(
  service: Pick<LaunchService, 'getContent'>,
  receipt: string,
  check: Pick<VerificationCheck, 'manifest' | 'review'>,
  signal: AbortSignal
) {
  if (!check.manifest || !check.review) return false;
  return phaseSystemMatches(
    service,
    receipt,
    check.manifest,
    'review',
    check.review.executionId,
    (system) => system.includes(reviewOpeningBeforeDirection),
    signal
  );
}
