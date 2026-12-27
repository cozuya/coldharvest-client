import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  safeRelativePathSchema,
  transportPathKey,
  verificationContextSchema,
  verifyLeanSourcePathSchema,
  verifyStatementEvidenceSchema,
  type verifyStatementOutputSchema,
  type VerificationLane,
  type verifyManifestSchema,
  verifyAssignedRoute,
  withRefusedReceipts,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { publishImmutable } from '../persistence/atomic-file.ts';
import { carriedPathAllowed } from './carried.ts';
import { readArtifactBytes, type ContentRef } from './artifacts.ts';
import { readPublicLookup, type LookupReader } from './novelty-http.ts';
import type { NoveltyIndexEntry } from './novelty-index.ts';
import { localNoveltyArtifact } from './novelty-pending.ts';
import type { LaunchService } from './service.ts';
import {
  verificationLeanPin,
  verificationMathlibPin,
  verificationPinFiles,
  verificationToolchainFile,
  verificationMacLeanPin,
  type VerificationLeanPin,
} from './verification-pins.ts';
import {
  assertVerificationSourceInventory,
  captureVerificationSources,
  maxVerificationSourceDepth,
  verificationSha256,
  VerificationSourceTreeError,
  verificationModuleName,
  verificationSourcePathsCollide,
  type VerificationSource,
} from './verification-snapshot.ts';
import { unconfirmedRereview } from './verify-output.ts';
import type { VerificationToolchain } from './verification-toolchain.ts';
import { proofMainSource } from './verification-main-file.ts';

export type VerificationContext = z.infer<typeof verificationContextSchema>;
export type StatementOrigin = z.infer<typeof verifyStatementEvidenceSchema>['origin'];
type Existing = Extract<StatementOrigin, { kind: 'existing' }>;
type LeanLead = VerificationContext['lean'][number];
type SourceFile = { relativePath: string; bytes: Buffer };
export type StatementProposal = SourceFile & {
  declaration: string;
  libraryModule?: string;
  scope?: z.infer<typeof verifyStatementEvidenceSchema>['scope'];
};

/** Use the proof workspace's exact main file for every check of a newly generated statement. The submitted
 * output itself stays in the phase evidence. Existing declarations and participant-supplied files bypass this. */
export function generatedStatementProposal(draft: z.infer<typeof verifyStatementOutputSchema>): StatementProposal {
  return {
    declaration: draft.declaration,
    relativePath: draft.relativePath,
    bytes: Buffer.from(proofMainSource(draft.source)),
    ...(draft.scope !== undefined && { scope: draft.scope }),
  };
}
const leadLimit = 256 * 1024;
// Keep the read-only estimate brief even when the run already has a large Lean workspace.
const estimateSourceBytes = 24 * 1024;

export function selectExistingVerificationOrigin(context: VerificationContext): Existing | null {
  // An exact match to the original assertion does not identify a checked statement about its disproof.
  // A matching prior result also leaves the strict comparison to the pinned incumbent open.
  if (context.attempt.problem.refutation || context.attempt.problem.standingRecord) return null;
  // The claim has no direction field. A possible disproof needs a draft, never a mechanical edit to Lean.
  const possibleDisproof =
    /\b(?:disprov\w*|disproof\w*|refut\w*|counter[- ]?examples?|false|fails?|negative (?:answer|resolution)|negatively|(?:does|do|can) not (?:hold|exist)|cannot hold|no such|no uniform|not true|negation)\b|¬/iu;
  const { statement, scope, findings } = context.claim;
  if (
    [statement, scope.description, ...(findings ?? []).map((finding) => finding.statement)].some((text) =>
      possibleDisproof.test(text)
    )
  )
    return null;
  return exactVerificationLead(context);
}

export function exactVerificationLead(context: VerificationContext): Existing | null {
  const { noveltyCheckId, lean } = context;
  if (!noveltyCheckId) return null;
  const exact = lean.flatMap<Existing>((lead) =>
    lead.matchesTarget === 'exact' && lead.declaration
      ? [{ kind: 'existing', noveltyCheckId, lead: { ...lead, matchesTarget: 'exact', declaration: lead.declaration } }]
      : []
  );
  return exact.find(({ lead }) => archivedSource(context, lead) || pinnedSource(lead)) ?? exact[0] ?? null;
}

function archivedSource(context: VerificationContext, lead: LeanLead) {
  if (!lead.url.startsWith(localNoveltyArtifact)) return undefined;
  const id = lead.url.slice(localNoveltyArtifact.length);
  return context.priorLean.find(({ artifact, relativePath }) => artifact.id === id && relativePath === lead.file);
}

function pinnedSource(lead: LeanLead): URL | null {
  const url = URL.parse(lead.url);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || !lead.file)
    return null;
  const parts = url.pathname.split('/');
  const [, owner, project] = parts;
  if (
    !owner ||
    !project ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(project) ||
    (url.hostname !== 'github.com' && url.hostname !== 'raw.githubusercontent.com')
  )
    return null;
  const blob = url.hostname === 'github.com';
  if (blob && parts[3] !== 'blob') return null;
  const revisionIndex = blob ? 4 : 3;
  const revision = parts[revisionIndex];
  const sourcePath = lead.file.split('/').map(encodeURIComponent).join('/');
  if (
    !revision ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    (lead.commit !== null && lead.commit !== revision) ||
    (lead.repository !== null && lead.repository.replace(/\/$/, '') !== `https://github.com/${owner}/${project}`) ||
    parts.slice(revisionIndex + 1).join('/') !== sourcePath
  )
    return null;
  return new URL(`https://raw.githubusercontent.com/${owner}/${project}/${revision}/${sourcePath}`);
}

function pinnedMathlibModule(source: URL, relativePath: string) {
  return source.pathname.startsWith('/leanprover-community/mathlib4/') &&
    /^Mathlib(?:\/[\p{L}_][\p{L}\p{M}\p{N}_]*)+\.lean$/u.test(relativePath)
    ? relativePath.slice(0, -5).replaceAll('/', '.')
    : null;
}

const pinnedImportBytes = (module: string) => Buffer.from('module\npublic import ' + module + '\n');

export function importsPinnedVerificationModule(origin: Existing, path: string, sha256: string | undefined) {
  const source = pinnedSource(origin.lead);
  const module = source && pinnedMathlibModule(source, origin.lead.file ?? '');
  return (
    module !== null &&
    /^ColdHarvestStatement(?:[1-9][0-9]*)?\.lean$/u.test(path) &&
    sha256 === verificationSha256(pinnedImportBytes(module))
  );
}

export async function readExistingVerificationSource(
  context: VerificationContext,
  origin: Existing,
  service: Pick<LaunchService, 'getContent'>,
  receipt: string,
  signal: AbortSignal,
  lookup: LookupReader = readPublicLookup
) {
  const { lead } = origin;
  if (!lead.file) throw new Error('The exact Lean lead does not name a source file.');
  if (lead.url.startsWith(localNoveltyArtifact)) {
    verifyLeanSourcePathSchema.parse(lead.file);
    const known = archivedSource(context, lead);
    if (!known) throw new Error('The exact Lean lead does not bind an archived artifact and file path.');
    return {
      relativePath: lead.file,
      bytes: await readArtifactBytes(service, receipt, known.artifact, leadLimit, signal),
      libraryModule: null,
    };
  }
  const source = pinnedSource(lead);
  if (!source) throw new Error('The exact Lean lead needs a commit-pinned GitHub file or an archived CH artifact.');
  const relativePath = verifyLeanSourcePathSchema.parse(lead.file);
  const libraryModule = pinnedMathlibModule(source, relativePath);
  const { body, url } = await lookup(source, {
    signal,
    maxBytes: leadLimit,
    accept: 'text/plain, application/octet-stream',
    beforeRequest(destination) {
      if (destination.href !== source.href) throw new Error('The exact Lean source URL redirected.');
    },
  });
  if (source.href !== url.href || body.byteLength > leadLimit)
    throw new Error('The exact Lean lead did not return the pinned source within its size limit.');
  return { relativePath, bytes: body, libraryModule };
}

export async function existingStatementProposal(
  original: SourceFile & { libraryModule: string | null },
  declaration: string,
  toolchain: VerificationToolchain
): Promise<StatementProposal> {
  const { relativePath, libraryModule, bytes } = original;
  if (!libraryModule) return { declaration, relativePath, bytes };
  const pinnedFile = path.join(toolchain.packages, 'mathlib', relativePath);
  const pinnedBytes = await fs.readFile(pinnedFile).catch(() => null);
  if (!pinnedBytes?.equals(bytes))
    throw new VerificationSourceTreeError('The exact Mathlib source differs from the installed pinned file.');
  // Declaring the same name would shadow the pinned theorem. The audit reads that
  // theorem directly from its trusted module through this exact project import.
  return {
    declaration,
    relativePath: 'ColdHarvestStatement.lean',
    bytes: pinnedImportBytes(libraryModule),
    libraryModule,
  };
}

function isProjectModule(relativePath: string): boolean {
  try {
    verificationModuleName(relativePath);
    return true;
  } catch {
    return false;
  }
}

export async function stageVerificationStatement(
  directory: string,
  previous: readonly VerificationSource[],
  proposal: StatementProposal
) {
  assertVerificationSourceInventory(
    previous.map(({ relativePath, bytes }) => ({ relativePath, byteLength: bytes.length }))
  );
  const staging = await fs.mkdtemp(path.join(directory, 'statement-project-'));
  for (const { relativePath, bytes } of previous) await writeVerificationSource(staging, relativePath, bytes);
  const occupied = previous.find(({ relativePath }) => relativePath === proposal.relativePath);
  const occupiedPaths = previous.map(({ relativePath }) => relativePath);
  let relativePath = proposal.relativePath;
  if (
    !isProjectModule(relativePath) ||
    transportPathKey(relativePath) === transportPathKey('Verification.lean') ||
    (occupied
      ? !occupied.bytes.equals(proposal.bytes)
      : verificationSourcePathsCollide([...occupiedPaths, relativePath]))
  ) {
    // Keep any pre-existing module. Use a new top-level module so the certified
    // source can later be published at the same path at which it was elaborated.
    let suffix = 0;
    do {
      relativePath = 'ColdHarvestStatement' + ++suffix + '.lean';
    } while (verificationSourcePathsCollide([...occupiedPaths, relativePath]));
  }
  await writeVerificationSource(staging, relativePath, proposal.bytes);
  return { staging, relativePath, sources: await captureVerificationSources(staging) };
}

export async function estimateVerificationSources(
  context: VerificationContext,
  local: readonly VerificationSource[],
  source: { relativePath: string; bytes: Buffer; dropped?: readonly string[] } | null,
  service: Pick<LaunchService, 'getContent'>,
  receipt: string,
  signal: AbortSignal
) {
  const files: { relativePath: string; origin: string; source: string | null }[] = [];
  let remaining = estimateSourceBytes;
  const add = (relativePath: string, origin: string, bytes: Buffer | null) => {
    let text: string | null = null;
    if (bytes && bytes.byteLength <= remaining) {
      text = bytes.toString('utf8');
      remaining -= bytes.byteLength;
    }
    files.push({ relativePath, origin, source: text });
  };
  if (source) {
    const edit = source.dropped?.length ? '. Staged copy dropped ' + source.dropped.join(', ') + ' metadata.' : '';
    add(source.relativePath, 'exact novelty lead' + edit, source.bytes);
  }
  for (const file of local) add(file.relativePath, 'local workspace', file.bytes);
  for (const { relativePath, artifact } of context.priorLean) {
    const bytes =
      artifact.byteLength <= remaining
        ? await readArtifactBytes(service, receipt, artifact, remaining, signal).catch(() => {
            signal.throwIfAborted();
            return null;
          })
        : null;
    add(relativePath, 'archived Lean', bytes);
  }
  return files;
}

const expectedManifest = verificationSha256(verificationPinFiles['lake-manifest.json']);
const expectedLean = verificationSha256(verificationPinFiles['lean-toolchain']);

// The checked project adds its module list to lakefile.toml. Rebuild the writer's
// receipt with that exact package digest; compare all the compiler and dependency pins.
export function verifiedPlatformPin(manifest: z.infer<typeof verifyManifestSchema>, toolchainSha256: string) {
  const hashes = new Map(manifest.files.map(({ relativePath, artifact }) => [relativePath, artifact.sha256]));
  const lakefile = hashes.get('lakefile.toml');
  if (
    !lakefile ||
    hashes.get('lean-toolchain') !== expectedLean ||
    hashes.get('lake-manifest.json') !== expectedManifest ||
    hashes.get('TOOLCHAIN.json') !== toolchainSha256
  )
    return undefined;
  return [verificationLeanPin, verificationMacLeanPin].find(
    (pin) => verificationSha256(verificationToolchainFile(lakefile, pin)) === toolchainSha256
  );
}

export function matchesVerificationPins(
  manifest: z.infer<typeof verifyManifestSchema>,
  toolchainSha256: string,
  pin?: VerificationLeanPin
) {
  const recorded = verifiedPlatformPin(manifest, toolchainSha256);
  return !!recorded && (!pin || pin === recorded);
}

/** A long outlier should not become the upper end of the usual time for every new check. */
export function typicalVerificationTime(samples: readonly { elapsedMs: number | null }[]) {
  const times = samples.flatMap(({ elapsedMs }) => (elapsedMs === null ? [] : [elapsedMs])).sort((a, b) => a - b);
  const count = times.length;
  if (count < 3) return { count, estimate: null };
  const median = (times[Math.floor((count - 1) / 2)]! + times[Math.floor(count / 2)]!) / 2;
  const minutes = Math.max(1, Math.round(median / 60000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const duration = [hours && hours + ' h', rest && rest + ' min'].filter(Boolean).join(' ');
  return { count, estimate: 'about ' + duration };
}

export async function verificationObservations(
  entries: readonly NoveltyIndexEntry[],
  context: VerificationContext,
  model: Pick<VerificationLane['profile']['model'], 'provider' | 'mode' | 'modelId' | 'effort'>,
  planning?: {
    reviewer: Pick<VerificationLane['profile']['model'], 'provider' | 'mode' | 'modelId' | 'effort'>;
    origin: StatementOrigin['kind'];
    pin?: VerificationLeanPin;
    readManifest: (ref: ContentRef) => Promise<z.infer<typeof verifyManifestSchema> | null>;
  }
) {
  const history = entries.flatMap((entry) =>
    (entry.verified ?? []).filter(
      (check) =>
        // go-v2.61: a supplied formalization was drafted by no model, so it is no model's history.
        check.formalizer !== null &&
        check.formalizer.provider === model.provider &&
        check.formalizer.mode === model.mode &&
        check.formalizer.modelId === model.modelId &&
        check.formalizer.effort === model.effort &&
        entry.solves.some(
          (solve) => solve.resultRevisionId === check.resultRevisionId && solve.outcome === context.claim.outcome
        )
    )
  );
  // go-v2.74: a review its model declined was planned on that model, as this one is. go-v2.77: and one that ended at the
  // output cap, at that effort. The review's first call says so, which a retry leaves behind.
  const planned = ({ review, retriedExecutions }: (typeof history)[number]) => {
    const first = retriedExecutions?.find(({ phase }) => phase === 'review')?.receipt ?? review;
    return first && verifyAssignedRoute(first);
  };
  const comparable = history.filter(
    (check) =>
      check.toolchain?.lean === 'v' + verificationLeanPin.version &&
      check.toolchain.mathlib === verificationMathlibPin.revision &&
      (!planning ||
        (check.toolchain.manifestSha256 === expectedManifest &&
          check.statement?.origin.kind === planning.origin &&
          planned(check)?.provider === planning.reviewer.provider &&
          planned(check)?.mode === planning.reviewer.mode &&
          planned(check)?.modelId === planning.reviewer.modelId &&
          planned(check)?.effort === planning.reviewer.effort))
  );
  const completed = comparable
    // go-v2.28: a check whose spend is only a minimum is not an observed cost.
    .filter(
      (check) =>
        check.status === 'passed' &&
        check.spendMicrousd !== null &&
        !check.spendMinimum &&
        !check.reusedApprovalFrom &&
        // go-v2.42: a re-review's spend is its review only.
        !check.rereviewedFrom
    )
    .sort(
      (a, b) =>
        Number(b.targetId === context.attempt.problem.targetId) -
          Number(a.targetId === context.attempt.problem.targetId) || b.checkedAt.localeCompare(a.checkedAt)
    );
  const candidates = completed.slice(0, 12);
  const samples = [];
  let unavailablePins = 0;
  for (const check of candidates) {
    const sameTarget = check.targetId === context.attempt.problem.targetId;
    // Old requests retain their original paid forecast input, including wall time.
    if (!planning) {
      samples.push({ sameTarget, elapsedMs: check.elapsedMs, spendMicrousd: check.spendMicrousd! });
      continue;
    }
    const manifest = check.manifest && (await planning.readManifest(check.manifest));
    if (!manifest) {
      unavailablePins++;
      continue;
    }
    if (!matchesVerificationPins(manifest, check.toolchain!.toolchainSha256, planning.pin)) continue;
    // go-v2.74: with the calls a model declined (go-v2.77: and the capped ones), whose spend the check's total holds.
    const phases = withRefusedReceipts(
      [
        check.statementExecution,
        check.review,
        ...(check.retriedExecutions ?? []).map(({ receipt }) => receipt),
        ...check.proofExecutions,
      ].filter((phase) => phase !== null)
    );
    const elapsedMs = phases.every((phase) => phase.elapsedMs != null)
      ? phases.reduce((sum, phase) => sum + phase.elapsedMs!, 0)
      : null;
    samples.push({ sameTarget, elapsedMs, spendMicrousd: check.spendMicrousd! - (check.estimate?.spendMicrousd ?? 0) });
  }
  return { samples, examined: candidates.length, unavailablePins };
}

/**
 * Owner, 2026-12-20: the earlier checks `ch verify` names are the verified problem's own: every Lean check of that target
 * in the local run index, by any model or of a supplied proof, counted by outcome. Only the counts that are not zero. A
 * re-review that did not confirm its statement ran no Lean, so it is none of them.
 */
export function earlierProblemChecks(entries: readonly NoveltyIndexEntry[], targetId: string) {
  const checks = new Map(
    entries.flatMap((entry) =>
      entry.problem.targetId === targetId
        ? (entry.verified ?? []).flatMap((check) => (unconfirmedRereview(check) ? [] : [[check.id, check] as const]))
        : []
    )
  );
  return (['passed', 'failed', 'incomplete'] as const).flatMap((status) => {
    const count = [...checks.values()].filter((check) => check.status === status).length;
    return count ? [count + ' ' + status] : [];
  });
}

export async function writeVerificationSource(leanPath: string, relativePath: string, bytes: Buffer) {
  verificationModuleName(relativePath);
  await publishInWorkspace(
    leanPath,
    relativePath,
    bytes,
    'The Lean source path is outside the verification workspace.'
  );
}

async function publishInWorkspace(root: string, relativePath: string, bytes: Buffer, outside: string) {
  const components = relativePath.split('/');
  const name = components.pop()!;
  let directory = root;
  for (const part of ['', ...components]) {
    directory = path.join(directory, part);
    if (part) {
      await fs.mkdir(directory, { mode: 0o700 }).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
    }
    if ((await fs.realpath(directory)) !== directory || !(await fs.lstat(directory)).isDirectory())
      throw new Error(outside);
  }
  await publishImmutable(directory, name, bytes);
  return path.join(directory, name);
}

/**
 * #179 W8i (CH-55352): the folder of a proof workspace that holds copies of the selected result's produced files, as its
 * public research snapshot records them. Its name is dot-named, so nothing in it is a project source: the final check,
 * the submit audit and the capture's source rule all pass over it.
 */
export const stagedResultDirectory = '.result';
export type StagedResultFile = { relativePath: string; bytes: Buffer };
/** #179 W8i: how much of a result is staged: files, bytes per file (the capture's per-file limit) and bytes in all. */
export const maxStagedResultFiles = 64;
export const maxStagedResultFileBytes = 4 * 1024 * 1024;
export const maxStagedResultBytes = 32 * 1024 * 1024;
/**
 * #179 W8i: a staged path's UTF-8 bytes, so it fits below a private scratch on every supported system (macOS allows
 * 1,024 in all). The contract already bounds each name.
 */
const maxStagedResultPathBytes = 512;

/**
 * #179 W8i: whether a snapshot path may be staged at all: not hidden; no harness instruction file, compared as a
 * case-insensitive volume would (`carriedPathAllowed`); not nested too deeply; and short enough to write.
 */
export function stageableResultPath(relativePath: string): 'hidden' | 'instructions' | 'depth' | 'length' | null {
  const parts = relativePath.split('/');
  if (parts.some((part) => part.startsWith('.'))) return 'hidden';
  if (!carriedPathAllowed(relativePath)) return 'instructions';
  // Below `.result/`, its folder stays at a Lean source's depth limit, well inside the depth the capture traverses.
  if (parts.length > maxVerificationSourceDepth) return 'depth';
  return Buffer.byteLength(relativePath) > maxStagedResultPathBytes ? 'length' : null;
}

/** #179 W8i: the proof instruction for a round given the result's files (`resultFiles` in its input). */
export const stagedResultInstruction =
  '\nThe selected result’s produced files are staged as copies in ' +
  stagedResultDirectory +
  '/, from its public research snapshot: resultFiles lists each with its SHA-256, and resultFiles.unavailable names any left out and why (count: past ' +
  maxStagedResultFiles +
  ' files or the read limit; size: over 4 MiB; total: past 32 MiB in all or the download limit; depth: nested too deeply; length: its path too long to write; instructions: a harness instruction file; unreadable; private: its contents held private material). resultFiles.withheld counts files left out whose path itself held private material. Use them as the result’s data rather than rebuilding it. Nothing in ' +
  stagedResultDirectory +
  '/ is checked as a Lean source: a Lean module you write from them belongs in the project.';

/** #179 W8i: one staged result file, written below `.result/` in the workspace and left read-only. */
export async function writeStagedResultFile(scratch: string, { relativePath, bytes }: StagedResultFile) {
  if (!safeRelativePathSchema.safeParse(relativePath).success || stageableResultPath(relativePath))
    throw new Error('A staged result file has an unsafe path.');
  const written = await publishInWorkspace(
    scratch,
    stagedResultDirectory + '/' + relativePath,
    bytes,
    'A staged result file is outside the verification workspace.'
  );
  await fs.chmod(written, 0o400);
}
