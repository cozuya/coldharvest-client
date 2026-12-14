// `pnpm pack:local`: clean-builds the LOCAL DEVELOPMENT client and packs exactly that prebuilt
// JavaScript into an npm tarball for local installation. Nothing is published: the package must stay
// `private: true`, and the tarball is verified before its path is reported.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, build } from './build.mts';
import { packageProblems, runNpm, withPackageStage } from './package-contents.mts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { displayPath } from '../src/text.ts';

export const DEFAULT_DESTINATION = path.join(ROOT, 'local-pack');

export interface PackedClient {
  readonly tarball: string;
  readonly sha256: string;
  readonly version: string;
  readonly files: readonly string[];
  // SHA-256 of every packed file by package-relative path, used to verify an installation.
  readonly hashes: Readonly<Record<string, string>>;
}

export function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Preserve the exact tested tarball and a relocated manifest before fixture cleanup.
// A fresh directory prevents replacing another run's package/receipt.
export function retainPacked(packed: PackedClient, directory: string): string {
  if (!path.isAbsolute(directory) || sha256File(packed.tarball) !== packed.sha256)
    throw new Error('Retained package needs an absolute new directory and verified source bytes.');
  fs.mkdirSync(directory, { mode: 0o700 });
  const tarball = path.join(directory, path.basename(packed.tarball));
  fs.copyFileSync(packed.tarball, tarball, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(tarball, 0o600);
  if (sha256File(tarball) !== packed.sha256) throw new Error('Retained tarball failed verification.');
  const receipt = path.join(directory, 'packed.json');
  fs.writeFileSync(receipt, JSON.stringify({ ...packed, tarball }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return receipt;
}

interface PackageManifest {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly private?: unknown;
  readonly bin?: unknown;
}

function readManifest(file: string): PackageManifest {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as PackageManifest;
}

// Checks the packed bytes themselves, not only npm's file list, and returns their hashes.
export function verifyTarball(tarball: string, version: string, files: readonly string[]): Record<string, string> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-pack-verify-'));
  try {
    const extracted = spawnSync('tar', ['-xzf', tarball, '-C', scratch], { encoding: 'utf8' });
    if (extracted.error || extracted.status !== 0)
      throw new Error(`Cannot inspect ${tarball}: ${extracted.error?.message || extracted.stderr}`);
    const pkg = path.join(scratch, 'package');
    const manifest = readManifest(path.join(pkg, 'package.json'));
    if (manifest.name !== 'coldharvest' || manifest.private !== true || manifest.version !== version)
      throw new Error('The packed package.json is not the private ColdHarvest development package.');
    if (JSON.stringify(manifest.bin) !== JSON.stringify({ coldharvest: 'dist/cli.js' }))
      throw new Error('The packed package must declare only the canonical coldharvest bin.');
    const cli = path.join(pkg, 'dist', 'cli.js');
    if (!fs.readFileSync(cli, 'utf8').startsWith('#!/usr/bin/env node\n'))
      throw new Error('The packed CLI entry has no Node shebang.');
    if (process.platform !== 'win32' && (fs.statSync(cli).mode & 0o111) === 0)
      throw new Error('The packed CLI entry is not executable.');
    const profile = fs.readFileSync(path.join(pkg, 'dist', 'profile.js'), 'utf8');
    if (
      !profile.includes(String(LOCAL_DEVELOPMENT.label)) ||
      !profile.includes(LOCAL_DEVELOPMENT.backendOrigin) ||
      // The binding in effect, not only the constant: a release build keeps the constant and binds its own origin.
      // A development artifact from before release builds existed has no binding at all and stays verifiable.
      (profile.includes('BUILD_PROFILE') && !profile.includes('export const BUILD_PROFILE = LOCAL_DEVELOPMENT;'))
    )
      throw new Error('The packed build does not carry the LOCAL DEVELOPMENT profile.');
    return Object.fromEntries(files.map((file) => [file, sha256File(path.join(pkg, ...file.split('/')))]));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// `verify` is a seam for tests; the real check is verifyTarball.
export function packLocal(
  destination: string = DEFAULT_DESTINATION,
  root: string = ROOT,
  { verify = verifyTarball }: { verify?: typeof verifyTarball } = {}
): PackedClient {
  const manifest = readManifest(path.join(root, 'package.json'));
  if (manifest.name !== 'coldharvest' || manifest.private !== true || typeof manifest.version !== 'string')
    throw new Error('Refusing to pack: package.json must be the private coldharvest development package.');
  build(root);
  fs.mkdirSync(destination, { recursive: true });
  const [entry] = JSON.parse(
    withPackageStage(root, (stage) =>
      runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', path.resolve(destination)], { cwd: stage })
    )
  ) as Array<{ readonly filename: string; readonly files: ReadonlyArray<{ readonly path: string }> }>;
  if (!entry) throw new Error('npm pack reported no tarball.');
  const tarball = path.join(destination, entry.filename);
  const files = entry.files.map((file) => file.path);
  const problems = packageProblems(files);
  if (problems.length) {
    fs.rmSync(tarball, { force: true });
    throw new Error(`Package allowlist failed; the tarball was removed:\n${problems.join('\n')}`);
  }
  let hashes: Record<string, string>;
  try {
    hashes = verify(tarball, manifest.version, files);
  } catch (error) {
    // A rejected artifact must not stay at the well-known path where an installer would find it.
    fs.rmSync(tarball, { force: true });
    throw new Error(`${(error as Error).message} The tarball was removed.`);
  }
  return { tarball, sha256: sha256File(tarball), version: manifest.version, files, hashes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const packed = packLocal();
    console.log(`Packed the ColdHarvest ${LOCAL_DEVELOPMENT.label} client ${packed.version}.`);
    console.log(`Artifact: ${displayPath(packed.tarball)}`);
    console.log(`SHA-256:  ${packed.sha256}`);
    console.log(`Files:    ${packed.files.length} (runtime allowlist verified). Nothing was published.`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
