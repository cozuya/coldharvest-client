// Runtime package rules shared by `pnpm check` (npm pack --dry-run) and `pnpm pack:local`.
// Development tooling — sources, tests, docs, Biome, hook and editor configuration, formatter and
// packaging scripts — must never ship in the installed client.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { CONTRACT_SOURCE } from '../src/service/contracts.ts';
import { checkContract } from './contracts.mts';

export const BUNDLED_ROOTS = ['node_modules/@coldharvest/contracts', 'node_modules/zod'] as const;

export const RUNTIME_FILES: readonly string[] = [
  'package.json',
  'README.md',
  'LICENSE',
  'NOTICE',
  'scripts/postinstall.mjs',
  'scripts/shortcut.mjs',
  CONTRACT_SOURCE.artifact,
];
const REQUIRED_FILES = [
  'package.json',
  'LICENSE',
  // The owner's licence of the bundled contract artifact (Apache-2.0), and Zod's.
  'NOTICE',
  'dist/cli.js',
  'dist/profile.js',
  // The `submit` tool's server (#57 R6): a harness starts this file of the installed package.
  'dist/launch/submit-server.js',
  'dist/launch/publish/retain-build.py',
  'dist/launch/publish/mathlib-hashes.py',
  'dist/providers/diagnostic.py',
  'dist/providers/macos-job.py',
  'dist/launch/verification-audit.lean',
  'dist/launch/verification-scratch-check.lean',
  'scripts/postinstall.mjs',
  'scripts/shortcut.mjs',
  CONTRACT_SOURCE.artifact,
  'node_modules/@coldharvest/contracts/package.json',
  'node_modules/@coldharvest/contracts/dist/go-v1/index.js',
  'node_modules/@coldharvest/contracts/dist/go-v2/index.js',
  'node_modules/zod/package.json',
];

export function isRuntimePath(file: string): boolean {
  return (
    RUNTIME_FILES.includes(file) ||
    file === 'dist/launch/publish/retain-build.py' ||
    file === 'dist/launch/publish/mathlib-hashes.py' ||
    file === 'dist/providers/diagnostic.py' ||
    file === 'dist/providers/macos-job.py' ||
    file === 'dist/launch/verification-audit.lean' ||
    file === 'dist/launch/verification-scratch-check.lean' ||
    /^dist\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.js$/.test(file) ||
    (BUNDLED_ROOTS.some((root) => file.startsWith(`${root}/`)) &&
      file.split('/').every((segment) => /^@?[\w.-]+$/.test(segment) && segment !== '.' && segment !== '..'))
  );
}

// Pack from an isolated materialized tree. npm's bundled-dependency walker otherwise follows
// pnpm's .pnpm layout, and a plain nested file: tarball can fail before global extraction.
// Only the accepted contract and pinned Zod are bundled; other runtime dependencies install normally.
export function withPackageStage<T>(root: string, action: (directory: string) => T): T {
  checkContract(root);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-package-stage-'));
  try {
    for (const file of [...RUNTIME_FILES, 'dist']) {
      const target = path.join(staging, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(path.join(root, file), target, { recursive: true });
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(staging, 'package.json'), 'utf8'));
    if (
      JSON.stringify(manifest.bundleDependencies) !== JSON.stringify(['@coldharvest/contracts', 'zod']) ||
      manifest.dependencies.zod !== '4.6.7'
    )
      throw new Error('The contract bundle must retain pinned Zod.');
    const contracts = path.join(staging, BUNDLED_ROOTS[0]);
    fs.mkdirSync(contracts, { recursive: true });
    const tarEnv = { ...process.env };
    delete tarEnv.TAR_OPTIONS;
    delete tarEnv.POSIXLY_CORRECT;
    const extracted = spawnSync(
      'tar',
      ['-xzf', path.join(root, CONTRACT_SOURCE.artifact), '--strip-components=1', '-C', contracts],
      { encoding: 'utf8', env: tarEnv, timeout: 30000 }
    );
    if (extracted.error || extracted.status !== 0)
      throw new Error('Could not materialize the accepted contract bundle.');
    const zod = fs.realpathSync(path.join(root, 'node_modules/zod'));
    if (JSON.parse(fs.readFileSync(path.join(zod, 'package.json'), 'utf8')).version !== '4.6.7')
      throw new Error('The installed Zod version does not match the pinned contract.');
    fs.cpSync(zod, path.join(staging, BUNDLED_ROOTS[1]), { recursive: true });
    return action(staging);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function packageProblems(files: readonly string[]): string[] {
  const problems = files.filter((file) => !isRuntimePath(file)).map((file) => `unexpected file: ${file}`);
  for (const file of REQUIRED_FILES) if (!files.includes(file)) problems.push(`missing file: ${file}`);
  return problems;
}

// pnpm exports script metadata as npm_* variables, and npm would read the npm_config_* ones as its
// own configuration (pnpm's user agent and node-gyp path). Drop exactly those; settings the user
// chose, such as NPM_CONFIG_PREFIX, a registry, or a cache, still reach npm.
const INJECTED =
  /^(?:npm_(?:command|execpath|node_execpath|config_user_agent|config_node_gyp|lifecycle_\w+|package_\w+)|pnpm_config_\w+|pnpm_script_src_dir)$/i;

export function npmEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !INJECTED.test(key)));
}

// On Windows npm is a .cmd shim that only runs through a shell, which would re-split arguments such
// as paths with spaces. Run npm's JavaScript entry with this Node instead, keeping each argument intact.
export function npmInvocation(
  args: readonly string[],
  { platform = process.platform, execPath = process.execPath }: { platform?: NodeJS.Platform; execPath?: string } = {}
): { readonly file: string; readonly args: string[] } {
  if (platform !== 'win32') return { file: 'npm', args: [...args] };
  const join = path.win32.join;
  return {
    file: execPath,
    args: [join(path.win32.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args],
  };
}

export function runNpm(
  args: readonly string[],
  { cwd, env = npmEnvironment() }: { cwd: string; env?: NodeJS.ProcessEnv }
): string {
  const invocation = npmInvocation(args);
  const script = invocation.file === 'npm' ? null : invocation.args[0];
  if (script && !fs.existsSync(script)) throw new Error(`Cannot find npm next to Node at ${script}.`);
  const result = spawnSync(invocation.file, invocation.args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 5 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.signal || result.status !== 0) {
    const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim().slice(-4000);
    throw new Error(
      `npm ${args[0]} failed (${result.error?.message || result.signal || result.status}).${detail ? `\n${detail}` : ''}`
    );
  }
  return result.stdout;
}
