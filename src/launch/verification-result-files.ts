import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalTransportJson,
  contentRefSchema,
  idSchema,
  safeRelativePathSchema,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { publishImmutable } from '../persistence/atomic-file.ts';
import { privateDirectory, readPrivateBytes } from '../providers/storage.ts';
import { readArtifactBytes } from './artifacts.ts';
import { LaunchServiceError } from './service.ts';
import { proofManifest, type ArchiveOptions } from './verification-archive.ts';
import {
  maxStagedResultBytes,
  maxStagedResultFileBytes,
  maxStagedResultFiles,
  stageableResultPath,
  stagedResultDirectory,
  type StagedResultFile,
  type VerificationContext,
} from './verification-inputs.ts';
import { dispatchedProofs, readVerificationJson, retainVerificationJson } from './verification-phase.ts';
import { VerificationSourceTreeError, verificationSha256 } from './verification-snapshot.ts';

/** How many left-out files the proof input names; the rest are counted. */
const maxListedUnavailable = 64;
/** Reads and downloaded bytes are bounded too, so files that are left out after reading cannot make a long fetch. */
const maxReads = 2 * maxStagedResultFiles;
const maxDownloadBytes = 2 * maxStagedResultBytes;
const inventoryName = 'result-files.json';
const bytesFolder = 'result-files';

const unavailableReason = z.enum([
  'count',
  'size',
  'total',
  'depth',
  'length',
  'instructions',
  'unreadable',
  'private',
]);
const inventorySchema = z.strictObject({
  resultRevisionId: idSchema,
  files: z
    .array(
      z.strictObject({
        relativePath: safeRelativePathSchema,
        artifact: contentRefSchema.refine(({ byteLength }) => byteLength <= maxStagedResultFileBytes),
      })
    )
    .max(maxStagedResultFiles)
    .refine((files) => files.reduce((sum, { artifact }) => sum + artifact.byteLength, 0) <= maxStagedResultBytes),
  unavailable: z
    .array(z.strictObject({ relativePath: safeRelativePathSchema, reason: unavailableReason }))
    .max(maxListedUnavailable),
  moreUnavailable: z.number().int().nonnegative(),
  /** Files left out because their path itself holds private material: counted, never named. */
  withheld: z.number().int().nonnegative(),
});
type Inventory = z.infer<typeof inventorySchema>;

/** #179 W8i: what a proof round is given of the result's own files: the copies, and what its input says of them. */
export type StagedResultFiles = {
  /** In the proof input as `resultFiles`: each staged file with its digest, and any left out with why. */
  inventory: {
    directory: string;
    files: { relativePath: string; sha256: string; byteLength: number }[];
    unavailable?: Inventory['unavailable'];
    moreUnavailable?: number;
    withheld?: number;
  };
  staged: StagedResultFile[];
};

type Check = ArchiveOptions['checkPublicEvidence'];

function passes(check: Check, values: readonly string[]) {
  try {
    for (const value of values) check?.(value);
    return true;
  } catch (error) {
    if (!(error instanceof VerificationSourceTreeError)) throw error;
    return false;
  }
}

/**
 * The public-evidence check over a file's contents: as UTF-8 text when it is, byte for byte otherwise (binary data or
 * another encoding), and also with NUL bytes removed (UTF-16 text of ASCII), as `checkProofPrivacy` reads a proof.
 */
function contentsPass(check: Check, bytes: Buffer) {
  if (!check) return true;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    text = bytes.toString('latin1');
  }
  return passes(check, text.includes('\0') ? [text, text.replaceAll('\0', '')] : [text]);
}

/** #179 W8i: what this check's saved proof rounds were told of the result's files (each input's `resultFiles`). */
export async function dispatchedResultFiles(directory: string) {
  const told: unknown[] = [];
  const rounds = (await fs.readdir(directory, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && /^proof-[1-9][0-9]*$/u.test(entry.name)
  );
  for (const round of rounds)
    for await (const input of dispatchedProofs(path.join(directory, round.name), 'proof'))
      if (input.resultFiles !== undefined) told.push(input.resultFiles);
  return told;
}

/**
 * #179 W8i (CH-55352): the selected result's produced files, chosen once per check from its public research snapshot
 * (the solve's own files, which the proof workspace never held). Hidden folders are the harness's records and are
 * passed over. A path that fails the public-evidence check is counted, never named. Other files are left out, and
 * named with why: past the file count, the read or byte budgets, nested too deeply, a harness instruction file, not
 * readable, or with private material in their contents. The chosen bytes are kept privately in the check,
 * digest-bound.
 */
async function chooseResultFiles(directory: string, context: VerificationContext, options: ArchiveOptions) {
  const manifest = await proofManifest(context, options);
  const entries = (manifest?.entries ?? [])
    .filter(({ relativePath }) => stageableResultPath(relativePath) !== 'hidden')
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  const inventory: Inventory = {
    resultRevisionId: context.claim.resultRevisionId,
    files: [],
    unavailable: [],
    moreUnavailable: 0,
    withheld: 0,
  };
  const leaveOut = (relativePath: string, reason: z.infer<typeof unavailableReason>) => {
    if (inventory.unavailable.length < maxListedUnavailable) inventory.unavailable.push({ relativePath, reason });
    else inventory.moreUnavailable++;
  };
  const store = path.join(directory, bytesFolder);
  let total = 0;
  let reads = 0;
  let downloaded = 0;
  for (const { relativePath, artifact } of entries) {
    if (!passes(options.checkPublicEvidence, [relativePath])) {
      inventory.withheld++;
      continue;
    }
    // Hidden paths were passed over above.
    const shape = stageableResultPath(relativePath) as 'instructions' | 'depth' | 'length' | null;
    if (shape) {
      leaveOut(relativePath, shape);
      continue;
    }
    if (inventory.files.length >= maxStagedResultFiles || (artifact.byteLength > 0 && reads >= maxReads)) {
      leaveOut(relativePath, 'count');
      continue;
    }
    if (artifact.byteLength > maxStagedResultFileBytes) {
      leaveOut(relativePath, 'size');
      continue;
    }
    if (total + artifact.byteLength > maxStagedResultBytes || downloaded + artifact.byteLength > maxDownloadBytes) {
      leaveOut(relativePath, 'total');
      continue;
    }
    let bytes: Buffer | null = Buffer.alloc(0);
    if (artifact.byteLength > 0) {
      reads++;
      downloaded += artifact.byteLength;
      try {
        bytes = await readArtifactBytes(
          options.service,
          options.receipt,
          artifact,
          artifact.byteLength,
          options.signal
        );
      } catch (error) {
        // One file the service lacks, has not finished, or serves with the wrong length or digest is left out.
        if (
          !(error instanceof LaunchServiceError) ||
          (error.code !== 'NOT_FOUND' && error.code !== 'UPLOAD_INCOMPLETE' && error.code !== 'INVALID_RESPONSE')
        )
          throw error;
        bytes = null;
      }
    }
    if (!bytes || bytes.byteLength !== artifact.byteLength || verificationSha256(bytes) !== artifact.sha256) {
      leaveOut(relativePath, 'unreadable');
      continue;
    }
    if (!contentsPass(options.checkPublicEvidence, bytes)) {
      leaveOut(relativePath, 'private');
      continue;
    }
    await privateDirectory(store, true);
    await publishImmutable(store, artifact.sha256, bytes);
    inventory.files.push({ relativePath, artifact });
    total += bytes.byteLength;
  }
  return inventory;
}

/**
 * #179 W8i: the result files every proof round of this check is given, chosen when its first round under this client
 * starts and kept with the check, so later rounds and a resumed check see the same files. A kept choice is checked
 * again (its bytes against their digests, its paths and contents against the current public-evidence check) and against
 * what earlier proof rounds were told (`dispatched`, each round's `resultFiles` input); one that no longer holds is
 * refused, never chosen again. Null when there is nothing to name.
 */
export async function retainedResultFiles(
  directory: string,
  context: VerificationContext,
  options: ArchiveOptions,
  dispatched: readonly unknown[] = []
): Promise<StagedResultFiles | null> {
  let inventory = await readVerificationJson(directory, inventoryName, inventorySchema);
  if (!inventory) {
    if (dispatched.length)
      throw new VerificationSourceTreeError(
        'The result files an earlier proof round of this check was given are no longer kept with it.'
      );
    inventory = await chooseResultFiles(directory, context, options);
    await retainVerificationJson(directory, inventoryName, inventory);
  }
  if (inventory.resultRevisionId !== context.claim.resultRevisionId)
    throw new VerificationSourceTreeError('The saved result files belong to another result.');
  const staged: StagedResultFile[] = [];
  for (const { relativePath, artifact } of inventory.files) {
    const bytes = await readPrivateBytes(path.join(directory, bytesFolder), artifact.sha256, artifact.byteLength).catch(
      () => null
    );
    if (!bytes || bytes.byteLength !== artifact.byteLength || verificationSha256(bytes) !== artifact.sha256)
      throw new VerificationSourceTreeError('A saved result file of this check is missing or changed.');
    if (
      stageableResultPath(relativePath) ||
      !passes(options.checkPublicEvidence, [relativePath]) ||
      !contentsPass(options.checkPublicEvidence, bytes)
    )
      throw new VerificationSourceTreeError('A saved result file of this check now fails the public-evidence check.');
    staged.push({ relativePath, bytes });
  }
  if (
    !passes(
      options.checkPublicEvidence,
      inventory.unavailable.map(({ relativePath }) => relativePath)
    )
  )
    throw new VerificationSourceTreeError('A saved result file of this check now fails the public-evidence check.');
  const result: StagedResultFiles = {
    inventory: {
      directory: stagedResultDirectory,
      files: inventory.files.map(({ relativePath, artifact }) => ({
        relativePath,
        sha256: artifact.sha256,
        byteLength: artifact.byteLength,
      })),
      ...(inventory.unavailable.length ? { unavailable: inventory.unavailable } : {}),
      ...(inventory.moreUnavailable ? { moreUnavailable: inventory.moreUnavailable } : {}),
      ...(inventory.withheld ? { withheld: inventory.withheld } : {}),
    },
    staged,
  };
  const named = staged.length || inventory.unavailable.length || inventory.moreUnavailable || inventory.withheld;
  const told = named ? canonicalTransportJson(result.inventory) : null;
  if (dispatched.some((earlier) => canonicalTransportJson(earlier) !== told))
    throw new VerificationSourceTreeError(
      'An earlier proof round of this check was given other result files than the check keeps.'
    );
  return named ? result : null;
}
