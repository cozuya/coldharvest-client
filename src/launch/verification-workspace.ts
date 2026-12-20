import * as fs from 'node:fs/promises';
import path from 'node:path';
import { privateDirectory, readPrivateBytes } from '../providers/storage.ts';
import type { NoveltyIndexEntry } from './novelty-index.ts';
import { resultsFolderWorkflow } from './results.ts';
import { verificationPinFiles } from './verification-pins.ts';
import { verificationSha256 } from './verification-snapshot.ts';

// Only the caller knows whether this is the attempt's public folder or a private verification workspace.
export const verificationWorkspaceMessage = (reason: 'missing' | 'foreign' | 'unsafe', restore?: string) =>
  ({
    missing: 'The results folder is missing.' + (restore ? ` Run ${restore} first.` : ''),
    foreign:
      'The results folder belongs to another attempt or has no ColdHarvest ownership record. Restore the original folder before retrying.',
    unsafe: 'The results folder or its lean workspace is a link or is not a directory.',
  })[reason];

export class VerificationWorkspaceError extends Error {
  readonly reason: 'missing' | 'foreign' | 'unsafe';
  constructor(reason: 'missing' | 'foreign' | 'unsafe') {
    super(verificationWorkspaceMessage(reason));
    this.reason = reason;
  }
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
async function directoryInfo(directory: string) {
  return fs.lstat(directory).catch((error) => {
    if (missing(error)) return null;
    throw error;
  });
}

/**
 * The attempt's Lean workspace, `<results folder>/lean`. HW-C2: another participant's result has no results folder; its
 * workspace is a private directory with no folder record (`ownFolder` false), held to the same link checks.
 */
export async function verificationWorkspace(
  entry: Pick<NoveltyIndexEntry, 'attemptId' | 'resultsPath'>,
  create = false,
  ownFolder = true
): Promise<{ resultsPath: string; leanPath: string }> {
  if (!entry.resultsPath) throw new VerificationWorkspaceError('missing');
  if (!path.isAbsolute(entry.resultsPath)) throw new VerificationWorkspaceError('unsafe');
  const results = await directoryInfo(entry.resultsPath);
  if (!results) throw new VerificationWorkspaceError('missing');
  if (!results.isDirectory() || results.isSymbolicLink()) throw new VerificationWorkspaceError('unsafe');
  const resultsPath = await fs.realpath(entry.resultsPath);
  if (ownFolder && (await resultsFolderWorkflow(resultsPath)) !== entry.attemptId)
    throw new VerificationWorkspaceError('foreign');
  const leanPath = path.join(resultsPath, 'lean');
  if (create) {
    await fs.mkdir(leanPath, { mode: 0o700 }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
  }
  const lean = await directoryInfo(leanPath);
  if ((create && !lean) || (lean && (!lean.isDirectory() || lean.isSymbolicLink())))
    throw new VerificationWorkspaceError('unsafe');
  return { resultsPath, leanPath };
}

type EvidenceIdentity = { byteLength: number; sha256: string };

/** The private workspace an own attempt with no results folder on this machine is checked in (`own/<attempt>`). */
export async function ownVerificationWorkspace(verificationRoot: string, attemptId: string): Promise<string> {
  return path.join(await fs.realpath(verificationRoot), 'own', attemptId);
}

/**
 * Where this machine keeps an own attempt's checked Lean evidence for `checkId`: the attempt's results folder, or else
 * the private workspace a check without a results folder ran in. Null when neither holds it.
 */
export async function checkedEvidenceWorkspace(
  entry: Pick<NoveltyIndexEntry, 'attemptId' | 'resultsPath'>,
  checkId: string,
  verificationRoot: string
): Promise<{ resultsPath: string; leanPath: string; ownFolder: boolean } | null> {
  const holds = async (leanPath: string) =>
    (
      await fs.lstat(path.join(leanPath, 'evidence', checkId, 'evidence', 'verification.json')).catch(() => null)
    )?.isFile() ?? false;
  const unavailable = (error: unknown) => {
    if (error instanceof VerificationWorkspaceError) return null;
    throw error;
  };
  const folder = await verificationWorkspace(entry).catch(unavailable);
  if (folder && (await holds(folder.leanPath))) return { ...folder, ownFolder: true };
  const own = await ownVerificationWorkspace(verificationRoot, entry.attemptId).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  );
  // Both levels are private directories of this user, not links, as verification made them.
  const owned =
    !!own &&
    (await privateDirectory(path.dirname(own))
      .then(() => privateDirectory(own))
      .then(
        () => true,
        () => false
      ));
  const workspace =
    owned &&
    (await verificationWorkspace({ attemptId: entry.attemptId, resultsPath: own! }, false, false).catch(unavailable));
  if (workspace && (await holds(workspace.leanPath))) return { ...workspace, ownFolder: false };
  return null;
}

export async function verificationEvidenceUnusable(
  entry: Pick<NoveltyIndexEntry, 'attemptId' | 'resultsPath'>,
  checkId: string,
  manifest: EvidenceIdentity,
  files: readonly { relativePath: string; artifact: EvidenceIdentity }[],
  /** Whether `entry.resultsPath` is the attempt's own results folder (false: a private workspace). */
  ownFolder = true
): Promise<boolean> {
  const workspace = await verificationWorkspace(entry, false, ownFolder).catch((error) => {
    if (error instanceof VerificationWorkspaceError) return null;
    throw error;
  });
  if (!workspace) return false;
  const root = path.join(workspace.leanPath, 'evidence', checkId);
  const required = [
    { relativePath: 'evidence/verification.json', artifact: manifest },
    ...files.filter(isPublicationVerificationFile),
  ];
  for (const { relativePath, artifact } of required) {
    const file = path.join(root, relativePath);
    const parent = path.dirname(file);
    try {
      if ((await fs.realpath(parent)) !== parent) return true;
      const bytes = await readPrivateBytes(parent, path.basename(file), artifact.byteLength);
      if (bytes.byteLength !== artifact.byteLength || verificationSha256(bytes) !== artifact.sha256) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Whether a pass's checked evidence is unusable here, looked for where publication looks for it: the results folder,
 * or else the private workspace of a check run without one. When neither holds it, the results folder decides, as
 * before (a folder that is missing here leaves nothing to recheck in it).
 */
export async function checkedEvidenceUnusable(
  entry: Pick<NoveltyIndexEntry, 'attemptId' | 'resultsPath'>,
  checkId: string,
  manifest: EvidenceIdentity,
  files: readonly { relativePath: string; artifact: EvidenceIdentity }[],
  verificationRoot: string
): Promise<boolean> {
  const workspace = await checkedEvidenceWorkspace(entry, checkId, verificationRoot);
  return workspace
    ? verificationEvidenceUnusable(
        { attemptId: entry.attemptId, resultsPath: workspace.resultsPath },
        checkId,
        manifest,
        files,
        workspace.ownFolder
      )
    : verificationEvidenceUnusable(entry, checkId, manifest, files);
}

export function isPublicationVerificationFile({ relativePath }: { relativePath: string }): boolean {
  return (
    (!relativePath.startsWith('evidence/') && relativePath.endsWith('.lean')) ||
    Object.hasOwn(verificationPinFiles, relativePath) ||
    relativePath === 'INSTANCE-CONTEXT.json' ||
    relativePath === 'evidence/build.log' ||
    relativePath === 'evidence/kernel-check.log'
  );
}
