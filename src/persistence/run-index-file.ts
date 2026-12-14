import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { syncDirectory } from './atomic-file.ts';
import { acquirePathLock } from './path-lock.ts';
import { BUILD_PROFILE, LOCAL_DEVELOPMENT, releaseStateFolder, type BuildProfile } from '../profile.ts';

/**
 * c#160: a release origin's own folder inside the shared private `~/.coldharvest.locks`: its state folder's name, with
 * the host shortened so the name stays well inside a file name's limit (the digest of the whole origin is kept).
 */
export function releaseIndexFolder(profile: BuildProfile): string {
  const folder = releaseStateFolder(profile);
  return folder.length <= 96 ? folder : `${folder.slice(0, 96 - 13)}-${folder.slice(-12)}`;
}
/**
 * The home run index's name for a build. The development build's is `~/.coldharvest`; a release build keeps its own
 * beside it, named for its origin (`~/.coldharvest-release-<host>-<digest>`), so no two services' runs share one
 * index, even ones with the same participant identifiers (c#160).
 */
export const runIndexNameFor = (profile: BuildProfile) =>
  profile.kind === 'release' ? `.coldharvest-${releaseIndexFolder(profile)}` : '.coldharvest';
export const runIndexName = runIndexNameFor(BUILD_PROFILE);
/**
 * Every build's private index data lives under this one folder, which Codex solve sandboxes deny and publication
 * refuses: the development build's directly, each release origin's in its own folder inside it (c#160).
 */
export const runIndexLockName = '.coldharvest.locks';
export const runIndexLockDirFor = (profile: BuildProfile) =>
  profile.kind === 'release' ? path.join(runIndexLockName, releaseIndexFolder(profile)) : runIndexLockName;
/** Where one build keeps its index: the link's name in the home, and its private folder there. */
export interface RunIndexLayout {
  readonly name: string;
  readonly lockDir: string;
  readonly link: string;
}
export const runIndexLayoutFor = (profile: BuildProfile): RunIndexLayout => {
  const lockDir = runIndexLockDirFor(profile);
  return { name: runIndexNameFor(profile), lockDir, link: path.join(lockDir, 'index.jsonl') };
};
const current = runIndexLayoutFor(BUILD_PROFILE);
export const runIndexLink = current.link;

export const runIndexRoot = (file: string, layout: RunIndexLayout = current) =>
  path.join(path.dirname(file), layout.lockDir);
export const runIndexData = (file: string, layout: RunIndexLayout = current) =>
  path.join(path.dirname(file), layout.link);
export const missingRunIndexPath = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export class UnsafeRunIndexPath extends Error {}

function privateToUser(info: { uid: number; mode: number }): boolean {
  return process.platform === 'win32' || (info.uid === process.getuid?.() && (info.mode & 0o077) === 0);
}

export async function requireRunIndexRoot(
  file: string,
  create: boolean,
  layout: RunIndexLayout = current
): Promise<void> {
  const root = runIndexRoot(file, layout);
  // A release origin's folder and the shared folder holding it are both private to this account. The shared one is
  // checked before anything is made inside it, so a link in its place is refused without writing through it.
  const shared = path.join(path.dirname(file), runIndexLockName);
  // The home the index lives in (a disposable gate's index folder may not exist yet).
  if (create) await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  for (const directory of root === shared ? [root] : [shared, root]) {
    if (create)
      await fs.mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || !privateToUser(info)) throw new UnsafeRunIndexPath();
  }
}

export async function runIndexReadPath(
  file: string,
  recoverDetached = false,
  layout: RunIndexLayout = current
): Promise<string | null> {
  const info = await fs.lstat(file).catch((error) => {
    if (!missingRunIndexPath(error)) throw error;
    return null;
  });
  if (!info) {
    if (!recoverDetached) return null;
    // Detached data is read only from folders that pass the same checks as an intact link's; absent ones hold none.
    await requireRunIndexRoot(file, false, layout).catch((error: unknown) => {
      if (!missingRunIndexPath(error)) throw error;
    });
    return runIndexData(file, layout);
  }
  if (info.isFile()) return file;
  if (!info.isSymbolicLink() || (await fs.readlink(file)) !== layout.link) throw new UnsafeRunIndexPath();
  await requireRunIndexRoot(file, false, layout);
  return runIndexData(file, layout);
}

export async function openRunIndexData(file: string) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1 || !privateToUser(info)) throw new UnsafeRunIndexPath();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function publishRunIndexLink(file: string, layout: RunIndexLayout = current): Promise<void> {
  if ((await runIndexReadPath(file, false, layout)) === runIndexData(file, layout)) return;
  const root = runIndexRoot(file, layout);
  const staged = path.join(root, randomUUID() + '.link');
  await fs.symlink(layout.link, staged);
  try {
    await fs.rename(staged, file);
    await syncDirectory(root);
    await syncDirectory(path.dirname(file));
  } finally {
    await fs.unlink(staged).catch((error) => {
      if (!missingRunIndexPath(error)) throw error;
    });
  }
}

// A directory mask survives atomic replacement of the JSONL. Relocate an existing plain
// file before sandbox dispatch, retaining its bytes if publication is interrupted.
async function protectLayout(home: string, layout: RunIndexLayout, keepExisting = false): Promise<void> {
  const file = path.join(home, layout.name);
  await requireRunIndexRoot(file, true, layout);
  if ((await runIndexReadPath(file, false, layout)) !== file) return;
  const unlock = await acquirePathLock(runIndexRoot(file, layout), file);
  try {
    if ((await runIndexReadPath(file, false, layout)) !== file) return;
    const handle = await openRunIndexData(file);
    await handle.close();
    // Another origin's folder may already hold its data (a write interrupted before its link was published): both
    // copies are kept, the plain one beside it under a name of its own, and its link leads to the data already there.
    const data = runIndexData(file, layout);
    const occupied =
      keepExisting &&
      (await fs.lstat(data).then(
        () => true,
        (error: unknown) => {
          if (missingRunIndexPath(error)) return false;
          throw error;
        }
      ));
    await fs.rename(file, occupied ? path.join(path.dirname(data), `index.plain-${randomUUID()}.jsonl`) : data);
    await publishRunIndexLink(file, layout);
  } finally {
    await unlock();
  }
}
/** A release origin's home index name (`.coldharvest-release-<host>-<digest>`), and its folder's name. */
const releaseIndexName = /^\.coldharvest-(release-[a-z0-9._-]+-[0-9a-f]{12})$/;
/**
 * Before a Codex solve, this build's index, and (c#160) also the development build's older plain `~/.coldharvest` and
 * any other release origin's plain index (#156), are moved behind their links into the denied `~/.coldharvest.locks`,
 * exactly as each build moves its own; no row is read or carried between them.
 */
export async function protectRunIndexHome(home: string, profile: BuildProfile = BUILD_PROFILE): Promise<void> {
  const own = runIndexLayoutFor(profile);
  await protectLayout(home, own);
  if (profile.kind === 'release') await protectLayout(home, runIndexLayoutFor(LOCAL_DEVELOPMENT));
  for (const entry of await fs.readdir(home, { withFileTypes: true })) {
    const folder = releaseIndexName.exec(entry.name)?.[1];
    if (!folder || entry.name === own.name || !entry.isFile()) continue;
    const lockDir = path.join(runIndexLockName, folder);
    await protectLayout(home, { name: entry.name, lockDir, link: path.join(lockDir, 'index.jsonl') }, true);
  }
}
