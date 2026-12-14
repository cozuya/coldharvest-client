// Development formatting only; adapted from one-time-research-original c0bf3d31 scripts/format.mts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { formatterRoot, formatFiles, formatterGitEnvironment } from './format-scope.mts';

// Biome's pinned npm launcher selects the native package for this OS/libc. Its current
// process.exitCode = result.status loses native signal failures (status is then null).
// Keep its platform selection, but propagate those failures through the Node driver.
// The launcher's own spawnSync has no deadline, and killing only this driver would orphan the
// native formatter, which could keep writing files. The driver therefore applies the caller's
// deadline to the native process itself and kills it when the deadline passes.
const NATIVE_TIMEOUT_ENV = 'CH_BIOME_NATIVE_TIMEOUT_MS';
const BIOME_DRIVER = `
const cp = require('node:child_process');
const spawn = cp.spawnSync;
const timeout = Number(process.env.${NATIVE_TIMEOUT_ENV});
delete process.env.${NATIVE_TIMEOUT_ENV};
cp.spawnSync = (file, args, options) => {
  const result = spawn(file, args, { ...options, ...(timeout > 0 ? { timeout, killSignal: 'SIGKILL' } : {}) });
  if (result.error && result.error.code === 'ETIMEDOUT') throw new Error('Biome native process timed out and was terminated');
  if (result.signal) throw new Error('Biome native process terminated with ' + result.signal);
  return result;
};
require(process.argv[1]);
`;
// The driver itself gets this much longer than the native process before it is killed.
const DRIVER_GRACE_MS = 5000;

// The repository-pinned Biome package: its exact version and the JS entry its launcher runs.
export interface LocalBiome {
  readonly version: string;
  readonly entry: string;
}

// The fields of the installed @biomejs/biome package.json this module reads.
interface BiomePackageManifest {
  readonly version: string;
  readonly bin: { readonly biome: string };
}

export interface BiomeInvocation {
  readonly file: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
}

// `nativeTimeoutMs` bounds the native Biome process; run the driver with a timeout of at least
// `nativeTimeoutMs + DRIVER_GRACE_MS` (see driverTimeout) so the native deadline fires first.
export function biomeInvocation(biome: LocalBiome, args: readonly string[], nativeTimeoutMs: number): BiomeInvocation {
  const env = formatterGitEnvironment();
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'BIOME_BINARY') delete env[key];
  env[NATIVE_TIMEOUT_ENV] = String(Math.max(1, Math.floor(nativeTimeoutMs)));
  return { file: process.execPath, args: ['--eval', BIOME_DRIVER, biome.entry, ...args], env };
}

export function driverTimeout(nativeTimeoutMs: number): number {
  return nativeTimeoutMs + DRIVER_GRACE_MS;
}

export function localBiome(root: string): LocalBiome {
  const expected = (
    JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      readonly devDependencies?: Readonly<Record<string, string>>;
    }
  ).devDependencies?.['@biomejs/biome'];
  if (expected === undefined || !/^\d+\.\d+\.\d+$/.test(expected))
    throw new Error('Pin @biomejs/biome to an exact devDependency version.');
  const packagePath = path.join(root, 'node_modules', '@biomejs', 'biome', 'package.json');
  let installed: BiomePackageManifest;
  try {
    installed = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as BiomePackageManifest;
  } catch {
    throw new Error(`Local Biome ${expected} is missing. Run pnpm install --frozen-lockfile in this checkout.`);
  }
  if (installed.version !== expected)
    throw new Error(
      `Local Biome ${installed.version} does not match pinned ${expected}. Run pnpm install --frozen-lockfile.`
    );
  return { version: expected, entry: path.resolve(path.dirname(packagePath), installed.bin.biome) };
}

export function runFormatter(
  root: string,
  files: readonly string[],
  { write = false, budgetMs = 45000 }: { write?: boolean; budgetMs?: number } = {}
): { files: number; version?: string } {
  if (!files.length) return { files: 0 };
  const biome = localBiome(root);
  // Bounded argv works with Windows' native process limit, including checkout paths with spaces.
  const batches: string[][] = [];
  let batch: string[] = [],
    length = 0;
  for (const file of files) {
    if (length + file.length > 12000 && batch.length) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(`./${file}`);
    length += file.length + 4;
  }
  if (batch.length) batches.push(batch);
  const deadline = Date.now() + budgetMs;
  const invoke = (paths: string[], writing: boolean) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Formatter exceeded its time budget; retry pnpm format in the terminal.');
    const nativeTimeout = Math.min(30000, remaining);
    const invocation = biomeInvocation(
      biome,
      [
        'format',
        '--config-path',
        path.join(root, 'biome.json'),
        '--error-on-warnings',
        '--max-diagnostics=20',
        ...(writing ? ['--write'] : []),
        ...paths,
      ],
      nativeTimeout
    );
    const result = spawnSync(invocation.file, invocation.args, {
      cwd: root,
      env: invocation.env,
      encoding: 'utf8',
      timeout: driverTimeout(nativeTimeout),
      maxBuffer: 1024 * 1024,
    });
    if (result.error || result.signal || result.status !== 0) {
      const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim().slice(0, 6000);
      throw new Error(
        `Biome ${writing ? 'formatting' : 'verification'} failed (${result.error?.message || result.signal || result.status}).\n${detail}`
      );
    }
  };
  if (write) for (const paths of batches) invoke(paths, true);
  for (const paths of batches) invoke(paths, false);
  return { files: files.length, version: biome.version };
}

export function main(args: readonly string[] = process.argv.slice(2)): void {
  const mode = args[0];
  if (args.length !== 1 || mode === undefined || !['--write', '--check', '--list'].includes(mode))
    throw new Error('Usage: node scripts/format.mts --write|--check|--list');
  const root = formatterRoot();
  if (!root) throw new Error('Run the formatter from a ColdHarvest client Git checkout.');
  const files = formatFiles(root);
  if (mode === '--list') {
    console.log(JSON.stringify(files, null, 2));
    return;
  }
  const result = runFormatter(root, files, { write: mode === '--write' });
  console.log(`FORMAT_${mode === '--write' ? 'WRITE' : 'CHECK'}_PASS files=${result.files}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
