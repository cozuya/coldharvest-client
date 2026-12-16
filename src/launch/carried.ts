// U2 (go-v2.35): a replacement solve held for `ch resume` carries the files its stopped session kept. Their bytes are
// public run files (the stopped session's snapshot); they are fetched into the prepared execution's private directory
// and the adapter places them, inert, in the new session's workspace under `continuation/interrupted/`.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  interruptedContextSchema,
  interruptedFilesRoot,
  snapshotManifestSchema,
  transportPathKey,
} from '@coldharvest/contracts/go-v2';
import { ProviderError, type LaunchExecutor } from '../providers/types.ts';
import type { LaunchTransfer } from './transfer.ts';

/** Where in a prepared execution's directory the carried files wait for the workspace. */
export const carriedDirectory = 'carried';
/** The index of what was carried: written last, so a preparation that stopped part-way has none. */
const carriedIndex = 'carried.json';
type CarriedIndex = { files: { path: string; byteLength: number; sha256: string }[] };
/**
 * Names a harness loads as instructions or configuration wherever it finds them in its workspace (Claude Code's
 * `CLAUDE.md`, `CLAUDE.local.md`, `.claude/` and `.mcp.json`; Codex's `AGENTS.md`, `AGENTS.override.md` and
 * `.codex/`; the shared `.agents/`), compared as the contract compares paths (`transportPathKey`: Unicode case folding
 * and NFC), so a name a case-insensitive volume would resolve to one of them is refused too.
 */
const instructionKeys = new Set(
  ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', '.claude', '.codex', '.agents', '.mcp.json'].map(
    transportPathKey
  )
);
/** Whether a carried entry's relative path is written: a plain relative path with no instruction-loading name. */
export function carriedPathAllowed(relativePath: string): boolean {
  const segments = relativePath.split('/');
  return segments.every(
    (part) => part !== '' && part !== '.' && part !== '..' && !instructionKeys.has(transportPathKey(part))
  );
}
const carriedPrefix = `${interruptedFilesRoot}/`;
/** A path's contract key (`transportPathKey`) and the keys of the directories above it. */
const keyOf = (relativePath: string) => transportPathKey(relativePath);
const ancestorKeys = (relativePath: string) => {
  const parts = relativePath.split('/');
  return parts.slice(1).map((_, index) => keyOf(parts.slice(0, index + 1).join('/')));
};
/**
 * Where each entry is written under the carried root, by entry index. A session that was itself resumed kept its own
 * carried files under `continuation/interrupted/`; they are carried at their first place again, not nested one level
 * deeper, unless that place collides (as the contract compares paths: the same key, or a file where the other needs a
 * directory) with a file the stopped session wrote itself, whose own file wins.
 */
export function carriedPlacements(entries: readonly { relativePath: string }[]): Map<string, number> {
  const placed = new Map<string, number>();
  const ownFiles = new Set<string>();
  const ownDirectories = new Set<string>();
  for (const { relativePath } of entries) {
    if (relativePath.startsWith(carriedPrefix)) continue;
    ownFiles.add(keyOf(relativePath));
    for (const key of ancestorKeys(relativePath)) ownDirectories.add(key);
  }
  entries.forEach((entry, index) => {
    const nested = entry.relativePath.startsWith(carriedPrefix);
    const target = nested ? entry.relativePath.slice(carriedPrefix.length) : entry.relativePath;
    const key = keyOf(target);
    if (
      nested &&
      (ownFiles.has(key) || ownDirectories.has(key) || ancestorKeys(target).some((ancestor) => ownFiles.has(ancestor)))
    )
      return;
    placed.set(target, index);
  });
  return placed;
}
async function carriedSnapshot(transfer: LaunchTransfer, context: unknown, signal: AbortSignal) {
  const interrupted =
    context !== null && typeof context === 'object' ? (context as { interrupted?: unknown }).interrupted : undefined;
  if (interrupted === undefined) return null;
  // A declaration that is present but does not parse is not "nothing was kept": the session does not start without it.
  const parsed = interruptedContextSchema.safeParse(interrupted);
  if (!parsed.success)
    throw new ProviderError(
      'unsupported_capability',
      'The files carried into this session are described in a form this client does not read.'
    );
  if (!parsed.data.snapshot) return null;
  return transfer.json(parsed.data.snapshot, snapshotManifestSchema, signal);
}
/**
 * #192: whether a solve's instructions carry files its stopped session kept (read from the declaration, nothing is
 * downloaded). A declaration this client does not read counts as carrying them.
 */
export function carriesFiles(context: unknown): boolean {
  const interrupted =
    context !== null && typeof context === 'object' ? (context as { interrupted?: unknown }).interrupted : undefined;
  if (interrupted === undefined) return false;
  const parsed = interruptedContextSchema.safeParse(interrupted);
  return !parsed.success || !!parsed.data.snapshot;
}
/** The artifact ids of a carried snapshot's entries, which a resumed solve's findings may cite (go-v2.35). */
export async function carriedArtifactIds(
  transfer: LaunchTransfer,
  context: unknown,
  signal: AbortSignal
): Promise<string[]> {
  const manifest = await carriedSnapshot(transfer, context, signal);
  return manifest ? manifest.entries.map((entry) => entry.artifact.id) : [];
}
async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
/**
 * Fetches the entries of a replacement solve's carried snapshot (`context.interrupted.snapshot`) into
 * `<directory>/carried/<relativePath>`, then writes the index the workspace copy is checked against. Nothing is
 * written for a task without a carried snapshot. The bytes are claimed with the executor's upload grant before they are
 * written, as a solve's own capture is. Each file is staged under a short name and renamed, so any name the snapshot
 * holds fits. Returns the entries written and those left out by name.
 */
export async function materializeCarried(
  transfer: LaunchTransfer,
  executor: Pick<LaunchExecutor, 'reserveSolveUpload'>,
  context: unknown,
  directory: string,
  signal: AbortSignal
): Promise<{ written: number; skipped: string[] }> {
  const root = path.join(directory, carriedDirectory);
  // Downloads are staged beside the carried root, never inside it, where an entry could have a staging name.
  const stagingRoot = path.join(directory, `${carriedDirectory}-staging`);
  // A preparation that stopped part-way, or whose carried copy was disturbed, is begun again from nothing.
  for (const stale of [path.join(directory, carriedIndex), root, stagingRoot])
    await fs.rm(stale, { recursive: true, force: true });
  const manifest = await carriedSnapshot(transfer, context, signal);
  if (!manifest) return { written: 0, skipped: [] };
  await fs.mkdir(root, { mode: 0o700 });
  await fs.mkdir(stagingRoot, { mode: 0o700 });
  const skipped: string[] = [];
  const chosen: { target: string; entry: (typeof manifest.entries)[number] }[] = [];
  for (const [target, index] of carriedPlacements(manifest.entries)) {
    const entry = manifest.entries[index]!;
    if (carriedPathAllowed(target)) chosen.push({ target, entry });
    else skipped.push(entry.relativePath);
  }
  const bytes = chosen.reduce((sum, { entry }) => sum + entry.artifact.byteLength, 0);
  const grant = bytes ? await executor.reserveSolveUpload?.(directory, bytes) : undefined;
  const index: CarriedIndex = { files: [] };
  try {
    let staged = 0;
    for (const { target, entry } of chosen) {
      const destination = path.join(root, ...target.split('/'));
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const staging = path.join(stagingRoot, String(staged++));
      await transfer.downloadFile(entry.artifact, staging, signal);
      // The transfer verified the bytes against the manifest's digest; the index records that digest.
      index.files.push({ path: target, byteLength: entry.artifact.byteLength, sha256: entry.artifact.sha256 });
      await fs.rename(staging, destination);
    }
  } finally {
    await fs.rm(stagingRoot, { recursive: true, force: true });
    await grant?.release();
  }
  await fs.writeFile(path.join(directory, carriedIndex), JSON.stringify(index), { mode: 0o600, flag: 'wx' });
  return { written: chosen.length, skipped };
}
/**
 * Places the carried files in a new session's workspace at `continuation/interrupted/`, as the session's own copies
 * (a clone where the volume supports one). Exactly the files the index names are copied, each checked first: a regular
 * file (never a link) of the recorded length and digest under a real directory. Anything missing or changed refuses
 * the session before it starts (`storage`). The copy's bytes are claimed under the shared admission before any is
 * written.
 */
export async function placeCarried(
  prepared: string,
  scratch: string,
  reserve?: (bytes: number) => Promise<{ release(): Promise<void> }>
): Promise<void> {
  const source = path.join(prepared, carriedDirectory);
  const saved = await fs.readFile(path.join(prepared, carriedIndex), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (saved === null) {
    // No index: nothing was carried, unless a carried copy was left without one (a preparation stopped part-way).
    if (
      await fs.lstat(source).then(
        () => true,
        () => false
      )
    )
      throw new ProviderError('storage');
    return;
  }
  const index = JSON.parse(saved) as CarriedIndex;
  const real = await fs.lstat(source).catch(() => null);
  if (!real?.isDirectory()) throw new ProviderError('storage');
  let bytes = 0;
  for (const file of index.files) {
    if (!carriedPathAllowed(file.path)) throw new ProviderError('storage');
    let directory = source;
    for (const part of file.path.split('/').slice(0, -1)) {
      directory = path.join(directory, part);
      if (!(await fs.lstat(directory).catch(() => null))?.isDirectory()) throw new ProviderError('storage');
    }
    const at = path.join(source, ...file.path.split('/'));
    const stat = await fs.lstat(at).catch(() => null);
    if (!stat?.isFile() || stat.size !== file.byteLength || (await fileSha256(at)) !== file.sha256)
      throw new ProviderError('storage');
    bytes += file.byteLength;
  }
  const grant = bytes ? await reserve?.(bytes) : undefined;
  try {
    const target = path.join(scratch, ...interruptedFilesRoot.split('/'));
    for (const file of index.files) {
      const to = path.join(target, ...file.path.split('/'));
      await fs.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await fs.copyFile(
        path.join(source, ...file.path.split('/')),
        to,
        fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE
      );
    }
  } finally {
    await grant?.release();
  }
}
