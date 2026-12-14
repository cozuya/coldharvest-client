import type { Stats } from 'node:fs';
import { lstat, stat, type FileHandle } from 'node:fs/promises';

// Keep the handle open for every operation using this path. A directory renamed while a
// solve is being collected still resolves to the same object. Never fall back to its old name.
export const supportsDirectoryHandles = process.platform === 'linux' || process.platform === 'darwin';

export async function directoryHandlePath(handle: FileHandle): Promise<string> {
  if (process.platform === 'linux') return `/proc/self/fd/${handle.fd}`;
  if (process.platform === 'darwin') {
    const { dev, ino } = await handle.stat({ bigint: true });
    const location = `/.vol/${dev}/${ino}`;
    let actual;
    try {
      actual = await stat(location, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (await handle.stat()).nlink === 0) throw error;
      throw Object.assign(new Error('The volume could not locate the open directory by file ID.', { cause: error }), {
        code: 'EIO',
      });
    }
    if (!actual.isDirectory() || actual.dev !== dev || actual.ino !== ino)
      throw Object.assign(new Error('This volume does not provide stable directory file-ID lookup.'), { code: 'EIO' });
    return location;
  }
  throw new Error('Directory handle paths are unavailable on this host.');
}

/** The wire format stores one byte stream per path. Measure Darwin's other fork by the
 * regular file's identity so a swapped symlink cannot redirect the metadata lookup. */
export async function resourceForkBytes(file: FileHandle): Promise<number> {
  if (process.platform !== 'darwin') return 0;
  const info = await file.stat({ bigint: true });
  if (!info.isFile()) throw Object.assign(new Error('File changed during fork accounting.'), { code: 'EIO' });
  const location = `/.vol/${info.dev}/${info.ino}`;
  try {
    return (await stat(location + '/..namedfork/rsrc')).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // An absent fork and an unavailable file-ID lookup can both return ENOENT.
  // Only report zero if this volume still resolves the pinned regular file.
  let base;
  try {
    base = await stat(location, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (await file.stat()).nlink === 0) throw error;
    throw Object.assign(new Error('Volume could not resolve open file by ID.', { cause: error }), { code: 'EIO' });
  }
  if (!base.isFile() || base.dev !== info.dev || base.ino !== info.ino)
    throw Object.assign(new Error('Unstable resource fork identity.'), { code: 'EIO' });
  return 0;
}

// Inventory needs only metadata for a write-only file. Work from its ID under the pinned
// parent and check the name again after the fork stat. An unstable observation stays unknown.
export async function unreadableFileForkBytes(file: Buffer, observed: Stats): Promise<number | null> {
  try {
    const before = await lstat(file, { bigint: true });
    if (
      !before.isFile() ||
      Number(before.ino) !== observed.ino ||
      Number(before.dev) !== observed.dev ||
      Number(before.size) !== observed.size
    )
      return null;
    const anchor = '/.vol/' + before.dev + '/' + before.ino;
    let size = 0;
    try {
      size = (await stat(anchor + '/..namedfork/rsrc')).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const lookup = await stat(anchor, { bigint: true });
    if (lookup.dev !== before.dev || lookup.ino !== before.ino || lookup.ctimeNs !== before.ctimeNs || !lookup.isFile())
      return null;
    const after = await lstat(file, { bigint: true });
    return after.dev === before.dev && after.ino === before.ino && after.ctimeNs === before.ctimeNs ? size : null;
  } catch {
    return null;
  }
}
