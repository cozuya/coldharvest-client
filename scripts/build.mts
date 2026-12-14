// Clean build of the runtime JavaScript in dist/. Removing the previous output first means a
// deleted source module can never be packed from a stale dist/ file.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkContract } from './contracts.mts';
import { RELEASE_ORIGIN, releaseProfile } from '../src/profile.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEVELOPMENT_LINE = 'export const BUILD_PROFILE = LOCAL_DEVELOPMENT;';

/**
 * A release build's `dist/profile.js`: the compiled development profile with its one `BUILD_PROFILE` line replaced
 * by the release origin given at build time (validated: a bare https origin, or the build is refused).
 */
export function releaseProfileSource(compiled: string, origin: string): string {
  const profile = releaseProfile(origin);
  if (compiled.split(DEVELOPMENT_LINE).length !== 2)
    throw new Error('dist/profile.js does not hold exactly one development BUILD_PROFILE line.');
  // A callback, so the origin is inserted literally (no `$` replacement patterns).
  return compiled.replace(
    DEVELOPMENT_LINE,
    () => `export const BUILD_PROFILE = releaseProfile(${JSON.stringify(profile.backendOrigin)});`
  );
}

/** `release`: the public https origin a release build talks to; without it, the LOCAL DEVELOPMENT build. */
export function build(root: string = ROOT, { release }: { release?: string } = {}): void {
  // Refused before anything is removed or compiled.
  if (release !== undefined) releaseProfile(release);
  checkContract(root);
  fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = spawnSync(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.build.json')], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error || result.signal || result.status !== 0)
    throw new Error(`TypeScript build failed (${result.error?.message || result.signal || result.status}).`);
  for (const name of ['verification-audit.lean', 'verification-scratch-check.lean'])
    fs.copyFileSync(path.join(root, 'src', 'launch', name), path.join(root, 'dist', 'launch', name));
  for (const name of ['retain-build.py', 'mathlib-hashes.py'])
    fs.copyFileSync(path.join(root, 'src/launch/publish', name), path.join(root, 'dist/launch/publish', name));
  for (const name of ['diagnostic.py', 'macos-job.py'])
    fs.copyFileSync(path.join(root, 'src/providers', name), path.join(root, 'dist/providers', name));
  if (release !== undefined) {
    const file = path.join(root, 'dist', 'profile.js');
    fs.writeFileSync(file, releaseProfileSource(fs.readFileSync(file, 'utf8'), release));
  }
  // The bin entry is executable in the packed tarball as well as after npm links it.
  fs.chmodSync(path.join(root, 'dist', 'cli.js'), 0o755);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    // `--release [https origin]`: the release build, for RELEASE_ORIGIN unless another origin follows. There is no
    // environment variable for it.
    const flag = process.argv.indexOf('--release');
    build(ROOT, flag >= 0 ? { release: process.argv[flag + 1] ?? RELEASE_ORIGIN } : {});
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
