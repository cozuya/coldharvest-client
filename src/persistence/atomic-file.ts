// Immutable publication: incomplete writes keep their private staging name, never the final name.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export class ImmutableFileError extends Error {
  readonly reason: 'unsafe' | 'conflict';
  constructor(reason: ImmutableFileError['reason']) {
    super(`Immutable file ${reason}. Existing bytes were preserved.`);
    this.reason = reason;
  }
}
export async function syncDirectory(directory: string) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export function stagingPrefix(name: string) {
  return `.ch-stage-${createHash('sha256').update(name).digest('hex').slice(0, 32)}-`;
}
export function isStagedFile(name: string, target: string) {
  return (
    name.startsWith(stagingPrefix(target)) && /^[0-9a-f-]{36}\.tmp$/.test(name.slice(stagingPrefix(target).length))
  );
}
export async function settlePublishedFile(directory: string, name: string) {
  if (path.basename(name) !== name || name === '.' || name === '..') throw new ImmutableFileError('unsafe');
  const file = path.join(directory, name);
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || (process.platform !== 'win32' && info.uid !== process.getuid?.()))
    throw new ImmutableFileError('unsafe');
  if (info.nlink === 1) return;
  // link() atomically publishes without replacing a user file. A crash before unlinking its
  // staging name leaves two links to the same complete inode; remove only that redundant link.
  for (const candidate of await fs.readdir(directory)) {
    if (!isStagedFile(candidate, name)) continue;
    const staged = path.join(directory, candidate);
    const other = await fs.lstat(staged).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (other?.isFile() && !other.isSymbolicLink() && other.dev === info.dev && other.ino === info.ino) {
      await fs.unlink(staged).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
  await syncDirectory(directory);
  if ((await fs.lstat(file)).nlink !== 1) throw new ImmutableFileError('unsafe');
}
async function identical(directory: string, name: string, bytes: Buffer) {
  await settlePublishedFile(directory, name);
  const file = await fs.open(
    path.join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && info.uid !== process.getuid?.()))
      throw new ImmutableFileError('unsafe');
    if (info.size !== bytes.length || !(await file.readFile()).equals(bytes)) throw new ImmutableFileError('conflict');
    await file.sync();
  } finally {
    await file.close();
  }
}
export async function publishImmutable(directory: string, name: string, bytes: Buffer) {
  if (path.basename(name) !== name || name === '.' || name === '..') throw new ImmutableFileError('unsafe');
  try {
    await identical(directory, name, bytes);
    await syncDirectory(directory);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staged = path.join(directory, `${stagingPrefix(name)}${randomUUID()}.tmp`);
  const handle = await fs.open(staged, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // A failed write or publication keeps its staging bytes. They are never mistaken for a
  // returned artifact, and a later attempt may publish complete bytes under a new staging name.
  try {
    await fs.link(staged, path.join(directory, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    await identical(directory, name, bytes);
  }
  await syncDirectory(directory);
  await fs.unlink(staged).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await syncDirectory(directory);
}
