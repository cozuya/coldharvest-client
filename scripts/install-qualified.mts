// Source-only: installs the retained artifact used in qualification, without rebuilding.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { sha256File, verifyTarball, type PackedClient } from './pack-local.mts';
import { packageProblems } from './package-contents.mts';
import { installPacked } from './install-local.mts';
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const relative = z
  .string()
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      value.split('/').every((part) => part && part !== '.' && part !== '..') &&
      !value.includes('\\')
  );
const receiptSchema = z.strictObject({
  tarball: z.string().refine(path.isAbsolute),
  sha256: sha,
  version: z.string().regex(/^0\.0\.0-dev\./),
  files: z.array(relative),
  hashes: z.record(relative, sha),
});
export function loadQualified(file: string, expectedReceiptSha256: string): PackedClient {
  if (
    !path.isAbsolute(file) ||
    !sha.safeParse(expectedReceiptSha256).success ||
    sha256File(file) !== expectedReceiptSha256
  )
    throw new Error('The qualification receipt does not match the approved SHA-256.');
  const packed = receiptSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (
    new Set(packed.files).size !== packed.files.length ||
    packageProblems(packed.files).length ||
    JSON.stringify([...packed.files].sort()) !== JSON.stringify(Object.keys(packed.hashes).sort()) ||
    sha256File(packed.tarball) !== packed.sha256
  )
    throw new Error('The qualified package or its manifest does not match the receipt.');
  const hashes = verifyTarball(packed.tarball, packed.version, packed.files);
  if (packed.files.some((file) => hashes[file] !== packed.hashes[file]))
    throw new Error('Qualified package contents changed.');
  return packed;
}
export async function installQualified(args: string[]): Promise<void> {
  if (
    ![4, 6].includes(args.length) ||
    args[0] !== '--receipt' ||
    args[2] !== '--receipt-sha256' ||
    (args.length === 6 && (args[4] !== '--prefix' || !path.isAbsolute(args[5]!)))
  )
    throw new Error(
      'Usage: node scripts/install-qualified.mts --receipt <absolute-packed.json> --receipt-sha256 <approved-sha256> [--prefix <absolute-disposable-prefix>]'
    );
  const packed = loadQualified(args[1]!, args[3]!);
  const result = await installPacked(packed, args[5] ? { prefix: args[5] } : {});
  console.log(`Installed qualified LOCAL DEVELOPMENT package SHA-256 ${packed.sha256}.`);
  console.log(result.shortcutMessage);
  console.log(result.next);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await installQualified(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Unknown installation error.');
    console.error(
      'Qualified installation stopped. Verify the receipt/hash, package and existing command ownership; preserve current journals.'
    );
    process.exitCode = 1;
  }
}
