import { createHash } from 'node:crypto';
import { constants, openAsBlob } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { jsonArtifactBytes, safeRelativePathSchema, sha256Schema } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { inspectPublicationAttachment } from './archive.ts';
import {
  certifyPublication,
  type PublicationPackage,
  type PublicationPackageFile,
  type PublicationSourceSnapshot,
} from './package.ts';
import {
  publicationScanner,
  publicationTextCheck,
  scanPublicationPath,
  type PublicationExclusions,
} from './privacy.ts';

/** P7 binds this to the confined #70 runner. Only the disposable copy may be mounted writable. */
export interface IsolatedPublicationRunner {
  proofExportSha256?: string;
  onScanned?(files: readonly PublicationPackageFile[]): Promise<void>;
  run(root: string, entry: './verify.sh'): Promise<{ exitCode: number | null; reason?: string }>;
}

declare const checkedPublication: unique symbol;
export type CheckedPublicationPackage = Readonly<PublicationPackage> & {
  readonly [checkedPublication]: true;
};

const checkedPackages = new WeakMap<CheckedPublicationPackage, (value: string) => void>();

export function publicationMetadataCheck(checked: CheckedPublicationPackage): (value: string) => void {
  const check = checkedPackages.get(checked);
  if (!check) throw new Error('Publication requires a scanned and replayed package.');
  return check;
}

const remove = (dir: string) => rm(dir, { force: true, recursive: true });
const changed = () => new Error('The staged publication package differs from its inventory.');

const phaseFileIdentity = z.strictObject({
  relativePath: safeRelativePathSchema,
  sha256: sha256Schema,
  byteLength: z.number().int().nonnegative().max(jsonArtifactBytes),
});
const phaseInventory = z.object({
  files: z.array(
    z.union([
      phaseFileIdentity.extend({ base64: z.string() }),
      phaseFileIdentity.extend({ artifactPath: safeRelativePathSchema }),
    ])
  ),
});
const verificationPhase = z.object({
  format: z.literal('coldharvest-verification-phase-v1'),
  checked: phaseInventory.optional(),
  rejectedInventory: phaseInventory.optional(),
});

async function inspectVerificationPhase(blob: Blob, scan: ReturnType<typeof publicationScanner>, signal?: AbortSignal) {
  if (blob.size > jsonArtifactBytes) throw new Error('Publication could not inspect the verification phase.');
  let source: unknown;
  try {
    source = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await blob.bytes()));
  } catch {
    throw new Error('Publication could not inspect the verification phase.');
  }
  const phase = verificationPhase.safeParse(source);
  if (!phase.success) throw new Error('Publication could not inspect the verification phase.');
  for (const inventory of [phase.data.checked, phase.data.rejectedInventory]) {
    for (const file of inventory?.files ?? []) {
      signal?.throwIfAborted();
      scanPublicationPath(file.relativePath);
      if (!('base64' in file)) continue;
      const bytes = Buffer.from(file.base64, 'base64');
      if (
        bytes.length !== file.byteLength ||
        bytes.toString('base64') !== file.base64 ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      )
        throw new Error('A verification phase attachment differs from its inventory.');
      scan.checkDigest(file.sha256);
      await inspectPublicationAttachment(file.relativePath, new Blob([bytes]), scan, signal);
    }
  }
}

// The isolated runner has exited before cleanup. Restore traversal only on its real directories.
async function removeReplay(path: string) {
  const repair = async (dir: string) => {
    if (!(await lstat(dir)).isDirectory()) return;
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await repair(join(dir, entry.name));
    }
  };
  try {
    await remove(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES' && (error as NodeJS.ErrnoException).code !== 'EPERM')
      throw error;
    await repair(path);
    await remove(path);
  }
}

async function inspectPackageFile(
  path: string,
  expected: PublicationPackageFile,
  scan: ReturnType<typeof publicationScanner>,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  scan.checkDigest(expected.sha256);
  const blob = await openAsBlob(path);
  await inspectPublicationAttachment(expected.path, blob, scan, signal);
  if (/^evidence\/phase-[a-f0-9-]{36}\.json$/u.test(expected.path)) await inspectVerificationPhase(blob, scan, signal);
}

/** Stops authoring if a recorded source already fails the whole-package privacy checks. */
export async function inspectPublicationSources(
  snapshot: PublicationSourceSnapshot,
  exclusions: PublicationExclusions,
  signal?: AbortSignal
) {
  const scan = publicationScanner(exclusions);
  for (const file of snapshot.files) await inspectPackageFile(join(snapshot.root, file.path), file, scan, signal);
}

async function copyFile(
  src: string,
  dest: string,
  expected: PublicationPackageFile,
  scan: ReturnType<typeof publicationScanner>,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const mode = expected.executable ? 0o700 : 0o600;
  const source = await open(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await source.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== mode || stat.size !== expected.byteLength)
      throw changed();
    const hash = createHash('sha256');
    let length = 0;
    async function* checkedBytes() {
      for await (const chunk of source.createReadStream({ autoClose: false, signal })) {
        length += chunk.length;
        if (length > expected.byteLength) throw changed();
        hash.update(chunk);
        yield chunk;
      }
    }
    await writeFile(dest, checkedBytes(), { flag: 'wx', mode, signal });
    signal?.throwIfAborted();
    const actual = hash.digest('hex');
    if (length !== expected.byteLength || actual !== expected.sha256) throw changed();
    await inspectPackageFile(dest, expected, scan, signal);
  } finally {
    await source.close();
  }
}

/** Takes the in-memory P1 receipt. The caller owns the returned, scanned snapshot until Git consumes it. */
export async function validatePublicationPackage(
  parent: string,
  staged: PublicationPackage,
  exclusions: PublicationExclusions,
  runner: IsolatedPublicationRunner,
  signal?: AbortSignal
): Promise<CheckedPublicationPackage> {
  signal?.throwIfAborted();
  const { title, root } = staged;
  const files = staged.files.map((file) => ({ ...file }));
  const remaining = new Map(files.map((file) => [file.path, file]));
  if (remaining.size !== files.length || !remaining.get('verify.sh')?.executable) throw changed();
  const directories = new Set<string>();
  for (const file of files) {
    for (let dir = dirname(file.path); dir !== '.'; dir = dirname(dir)) {
      if (dir === dirname(dir)) throw changed();
      directories.add(dir);
    }
  }
  const scan = publicationScanner(exclusions);
  // Every entry on disk must be in this inventory, so complete inventory paths cover every name.
  for (const file of files) scanPublicationPath(file.path);
  const inspectTitle = scan.file();
  inspectTitle(title);
  inspectTitle();
  const approved = await mkdtemp(join(resolve(parent), 'publication-checked-'));
  async function visit(relative: string) {
    signal?.throwIfAborted();
    const dir = join(root, relative);
    if (!(await lstat(dir)).isDirectory()) throw changed();
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const path = relative ? relative + '/' + entry.name : entry.name;
      const inspectPath = scan.file();
      inspectPath(path);
      inspectPath();
      if (entry.isDirectory() && directories.delete(path)) {
        await mkdir(join(approved, path), { mode: 0o700 });
        await visit(path);
      } else {
        const file = remaining.get(path);
        if (!entry.isFile() || !file) throw changed();
        remaining.delete(path);
        await copyFile(join(root, path), join(approved, path), file, scan, signal);
      }
    }
  }
  try {
    await visit('');
    if (remaining.size || directories.size) throw changed();
    // Save clearance for the immutable inputs before even allocating the disposable replay copy.
    if (runner.proofExportSha256 !== undefined) {
      for (const file of await certifyPublication(approved, files, runner.proofExportSha256, signal)) {
        scanPublicationPath(file.path);
        await inspectPackageFile(join(approved, file.path), file, scan, signal);
      }
    }
    await runner.onScanned?.(files);
    signal?.throwIfAborted();
    const replay = await mkdtemp(join(parent, 'publication-replay-'));
    // The copy goes to a directory that does not exist yet: since Node 24.24 `cp` with `errorOnExist` refuses even an
    // empty existing target directory (ERR_FS_CP_EEXIST).
    const work = join(replay, 'package');
    try {
      await cp(approved, work, {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: () => {
          signal?.throwIfAborted();
          return true;
        },
      });
      signal?.throwIfAborted();
      const result = await runner.run(work, './verify.sh');
      signal?.throwIfAborted();
      if (result.exitCode !== 0)
        throw new Error('Clean-copy publication verification failed.' + (result.reason ? ' ' + result.reason : ''));
    } finally {
      await removeReplay(replay);
    }
    const checked = Object.freeze({
      title,
      root: approved,
      files: Object.freeze(files.map((file) => Object.freeze(file))),
    }) as CheckedPublicationPackage;
    checkedPackages.set(checked, publicationTextCheck(scan));
    return checked;
  } catch (error) {
    await remove(approved);
    throw error;
  }
}
