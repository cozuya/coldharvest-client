// `pnpm pack:binary [https origin]` (#169): the standalone ColdHarvest for this machine's platform, for people without
// Node.js. It is the audited release package (pack:release) with its lockfile's production dependencies, the official
// Node that runs this script (with its license) and a POSIX launcher, as one archive:
//
//   coldharvest-<version>-<platform>-<arch>/
//     bin/coldharvest   launcher: runs runtime/node on lib/dist/cli.js; follows a symlink (`ch`, ~/.local/bin)
//     runtime/node      the Node binary this build ran with (24.12.0), and runtime/LICENSE
//     lib/              the release package, with node_modules
//
// The client starts its supervisor, sandbox probe and submit server with `process.execPath`, so carrying Node beside
// the package keeps every one of those paths as an npm install has them. Dependencies come from the pnpm store
// offline (after `pnpm install --frozen-lockfile`), so packing reaches no network. Built for one platform at a time:
// CI builds each target on its own runner (.github/workflows/standalone.yml). Nothing is published.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './build.mts';
import { packRelease, RELEASE_VERSION } from './pack-release.mts';
import { sha256File } from './pack-local.mts';
import { RELEASE_ORIGIN, RELEASE_TERMS_VERSION } from '../src/profile.ts';

/** The Node every standalone archive carries: the version CI and development pin. */
export const STANDALONE_NODE_VERSION = '24.12.0';
export const STANDALONE_DESTINATION = path.join(ROOT, 'release-pack');
/**
 * The targets a standalone archive is built for: where solves run. Intel Macs cannot run them (and are not built, by
 * the owner's decision on #169); native Windows is not supported (WSL uses the Linux archive).
 */
export const STANDALONE_TARGETS = ['linux-x64', 'linux-arm64', 'darwin-arm64'] as const;

export const LAUNCHER = `#!/bin/sh
# ColdHarvest standalone launcher: runs the Node beside it on the client beside it. Nothing else on this machine is used.
unset CDPATH
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
root=$(cd -P -- "$(dirname -- "$self")/.." && pwd -P) || exit 1
exec "$root/runtime/node" "$root/lib/dist/cli.js" "$@"
`;

/** Why this machine cannot build a standalone archive, or null. */
export function standaloneProblem(
  version: string = process.version,
  platform: string = process.platform,
  arch: string = process.arch
): string | null {
  if (version !== `v${STANDALONE_NODE_VERSION}`)
    return `it carries the Node that runs it, which must be ${STANDALONE_NODE_VERSION} (this is ${version})`;
  if (!(STANDALONE_TARGETS as readonly string[]).includes(`${platform}-${arch}`))
    return `${platform}-${arch} is not a standalone target (${STANDALONE_TARGETS.join(', ')})`;
  return null;
}

/** The environment packing runs tools in: no inherited tar options (an exclude, a format) change what is packed. */
export function toolEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean.TAR_OPTIONS;
  delete clean.POSIXLY_CORRECT;
  return clean;
}

function run(command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) {
  const env = toolEnvironment(options.env);
  const result = spawnSync(command, args, { ...options, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0)
    throw new Error(
      `${path.basename(command)} ${args[0] ?? ''} failed: ${result.error?.message ?? result.stderr.trim().slice(-2000)}`
    );
  return result.stdout;
}

/** pnpm, as the running `pnpm` script names it, or the one on PATH. */
function pnpm(args: string[], cwd: string) {
  const execpath = process.env.npm_execpath;
  return execpath && /pnpm(\.[cm]?js)?$/.test(execpath)
    ? execpath.endsWith('js')
      ? run(process.execPath, [execpath, ...args], { cwd })
      : run(execpath, args, { cwd })
    : run('pnpm', args, { cwd });
}

/**
 * The production dependencies, exactly as the lockfile pins them, as plain directories: a hoisted install from the
 * pnpm store without network, scripts or links.
 */
function productionModules(work: string): string {
  const deps = path.join(work, 'deps');
  fs.mkdirSync(deps);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(deps, 'package.json'));
  fs.copyFileSync(path.join(ROOT, 'pnpm-lock.yaml'), path.join(deps, 'pnpm-lock.yaml'));
  for (const spec of Object.values(manifest.dependencies ?? {}))
    if (spec.startsWith('file:')) {
      const file = spec.slice('file:'.length);
      fs.mkdirSync(path.dirname(path.join(deps, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(deps, file));
    }
  pnpm(
    ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--offline', '--config.node-linker=hoisted'],
    deps
  );
  return path.join(deps, 'node_modules');
}

/** Packages of `from` that `into` lacks are moved in; one the release bundles (audited) is kept as packed. */
export function mergeModules(from: string, into: string): void {
  fs.mkdirSync(into, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    // pnpm's own state and its .bin links are not part of any package.
    if (name.startsWith('.')) continue;
    const source = path.join(from, name);
    const target = path.join(into, name);
    if (name.startsWith('@')) mergeModules(source, target);
    else if (!fs.existsSync(target)) fs.renameSync(source, target);
  }
}

/**
 * A PATH holding only what the launcher itself uses (`sh`, `readlink`, `dirname`), as links in `directory`: a run with
 * it proves that no Node from the machine is used, even where one is installed in /usr/bin.
 */
export function launcherOnlyPath(directory: string): string {
  fs.mkdirSync(directory, { recursive: true });
  for (const tool of ['sh', 'readlink', 'dirname']) {
    const found = ['/usr/bin', '/bin'].map((dir) => path.join(dir, tool)).find((file) => fs.existsSync(file));
    if (!found) throw new Error(`No ${tool} in /usr/bin or /bin.`);
    fs.symlinkSync(found, path.join(directory, tool));
  }
  return directory;
}

/** tar with neutral owners, and on macOS without AppleDouble files, so an extraction by root owns what it holds. */
export function archiveArgs(platform: string, archive: string, stage: string, name: string): string[] {
  const owners = platform === 'darwin' ? ['--uid', '0', '--gid', '0'] : ['--owner=0', '--group=0', '--numeric-owner'];
  return ['-czf', archive, ...owners, '-C', stage, name];
}

/** Every entry under `root` is a plain file or directory: an archive extracted anywhere holds nothing pointing out. */
export function linksUnder(root: string): string[] {
  const links: string[] = [];
  const walk = (directory: string) => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isSymbolicLink()) links.push(path.relative(root, file));
      else if (item.isDirectory()) walk(file);
    }
  };
  walk(root);
  return links;
}

export function packStandalone(
  origin: string = RELEASE_ORIGIN,
  destination: string = STANDALONE_DESTINATION,
  terms: string = RELEASE_TERMS_VERSION
) {
  const problem = standaloneProblem();
  if (problem) throw new Error(`The standalone archive cannot be built here: ${problem}.`);
  const nodeLicense = path.join(path.dirname(path.dirname(process.execPath)), 'LICENSE');
  if (!fs.existsSync(nodeLicense))
    throw new Error(`The running Node has no LICENSE beside it (${nodeLicense}); use an official Node build.`);
  const target = path.resolve(destination);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const work = fs.mkdtempSync(path.join(target, '.standalone-'));
  try {
    const release = packRelease(origin, path.join(work, 'release'), terms);
    const name = `coldharvest-${RELEASE_VERSION}-${process.platform}-${process.arch}`;
    const stage = path.join(work, 'stage');
    const top = path.join(stage, name);
    fs.mkdirSync(path.join(top, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(top, 'runtime'));
    const unpacked = path.join(work, 'unpacked');
    fs.mkdirSync(unpacked);
    run('tar', ['-xzf', release.tarball, '-C', unpacked], { cwd: work });
    fs.renameSync(path.join(unpacked, 'package'), path.join(top, 'lib'));
    mergeModules(productionModules(work), path.join(top, 'lib', 'node_modules'));
    fs.copyFileSync(process.execPath, path.join(top, 'runtime', 'node'));
    fs.chmodSync(path.join(top, 'runtime', 'node'), 0o755);
    fs.copyFileSync(nodeLicense, path.join(top, 'runtime', 'LICENSE'));
    fs.writeFileSync(path.join(top, 'bin', 'coldharvest'), LAUNCHER, { mode: 0o755 });
    const links = linksUnder(top);
    if (links.length) throw new Error(`The standalone tree holds links: ${links.slice(0, 5).join(', ')}`);
    // The archive is checked as a user receives it: extracted elsewhere and run with no Node on PATH.
    const archive = path.join(work, `${name}.tar.gz`);
    run('tar', archiveArgs(process.platform, archive, stage, name), {
      cwd: work,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    const check = path.join(work, 'check');
    fs.mkdirSync(check);
    run('tar', ['-xzf', archive, '-C', check], { cwd: work });
    const home = path.join(work, 'home');
    fs.mkdirSync(home);
    const version = run(path.join(check, name, 'bin', 'coldharvest'), ['--version'], {
      cwd: home,
      env: { HOME: home, PATH: launcherOnlyPath(path.join(work, 'tools')), NO_COLOR: '1', TERM: 'dumb' },
    }).trim();
    if (version !== RELEASE_VERSION) throw new Error(`The extracted archive reports version ${version}.`);
    const final = path.join(target, `${name}.tar.gz`);
    fs.renameSync(archive, final);
    return { archive: final, sha256: sha256File(final), name, origin: release.origin, node: process.version };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const packed = packStandalone(process.argv[2] ?? RELEASE_ORIGIN);
    console.log(
      `Packed the standalone ColdHarvest ${RELEASE_VERSION} for ${packed.origin} (${os.platform()}-${os.arch()}, Node ${packed.node}).`
    );
    console.log(`Artifact: ${packed.archive}`);
    console.log(`SHA-256:  ${packed.sha256}`);
    console.log('Checked:  extracted and run with no Node on PATH. Nothing was published.');
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
