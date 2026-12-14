// `pnpm install:local`: packs the LOCAL DEVELOPMENT client and installs that exact tarball with the
// installed npm CLI into npm's global prefix — the owner's real installation. Tests and rehearsals pass
// `--prefix <directory>` to use a disposable prefix instead. This never uses --force, never replaces a
// different coldharvest package or command, and reports the optional `ch` shortcut truthfully.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packLocal, sha256File, type PackedClient } from './pack-local.mts';
import { runNpm, BUNDLED_ROOTS } from './package-contents.mts';
import { describeShortcut, firstCommand, shortcutStatus, type ShortcutResult } from './shortcut.mjs';
import { displayPath } from '../src/text.ts';

// Files that exist only for development and must never be part of the installed client.
const DEVELOPMENT_ONLY = [
  'biome.json',
  'tsconfig.json',
  'src',
  'test',
  '.claude',
  '.codex',
  '.vscode',
  'scripts/format.mts',
  'scripts/format-on-agent-stop.mts',
  'node_modules/@biomejs',
  'node_modules/typescript',
];

export interface InstallLayout {
  readonly prefix: string;
  readonly packageDir: string;
  readonly binDir: string;
  readonly canonical: string;
}

export function installLayout(prefix: string): InstallLayout {
  const binDir = path.join(prefix, 'bin');
  return {
    prefix,
    packageDir: path.join(prefix, 'lib', 'node_modules', 'coldharvest'),
    binDir,
    canonical: path.join(binDir, 'coldharvest'),
  };
}

function exists(file: string) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

// A previous ColdHarvest development install may be updated deliberately; anything else is refused.
export function preflight(layout: InstallLayout): 'new' | 'update' {
  let update = false;
  if (exists(layout.packageDir)) {
    let manifest: { name?: unknown; private?: unknown; version?: unknown } = {};
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(layout.packageDir, 'package.json'), 'utf8'));
    } catch {
      // Unreadable or malformed: not recognizably ours.
    }
    if (
      manifest.name !== 'coldharvest' ||
      manifest.private !== true ||
      typeof manifest.version !== 'string' ||
      !/^0\.0\.0-dev\./.test(manifest.version)
    ) {
      throw new Error(
        `A different coldharvest package is installed at ${layout.packageDir}; refusing to replace it. ` +
          'Remove it yourself if it is no longer needed. Nothing was changed.'
      );
    }
    update = true;
  }
  if (exists(layout.canonical)) {
    // npm's own bin link for this package, even if it dangles after an interrupted install.
    const target = path.join(layout.packageDir, 'dist', 'cli.js');
    let ours = false;
    try {
      ours = path.resolve(layout.binDir, fs.readlinkSync(layout.canonical)) === target;
    } catch {
      ours = false;
    }
    try {
      ours ||= fs.realpathSync(layout.canonical) === path.join(fs.realpathSync(layout.packageDir), 'dist', 'cli.js');
    } catch {
      // Not resolvable: decided by the link text above.
    }
    if (!ours)
      throw new Error(`${layout.canonical} belongs to another program; refusing to replace it. Nothing was changed.`);
  }
  return update ? 'update' : 'new';
}

function run(file: string, args: readonly string[]) {
  // Run from outside the source checkout so nothing resolves through development files.
  return spawnSync(file, args, { cwd: os.tmpdir(), encoding: 'utf8', timeout: 30000 });
}

function installedFiles(dir: string, prefix = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${prefix}${entry.name}`;
    if (!prefix && entry.name === 'node_modules') return []; // npm-installed runtime dependencies
    return entry.isDirectory() ? installedFiles(path.join(dir, entry.name), `${relative}/`) : [relative];
  });
}

// Every development build has the same version, so identity is proven by content: the installed
// package must contain exactly the packed files with the packed bytes.
export function verifyInstall(layout: InstallLayout, packed: PackedClient): void {
  const files = [
    ...installedFiles(layout.packageDir),
    ...BUNDLED_ROOTS.flatMap((root) => {
      const directory = path.join(layout.packageDir, root);
      return fs.existsSync(directory) ? installedFiles(directory, `${root}/`) : [];
    }),
  ].sort();
  const expected = Object.keys(packed.hashes).sort();
  const mismatched = [
    ...files.filter((file) => !(file in packed.hashes)).map((file) => `unexpected ${file}`),
    ...expected.filter((file) => !files.includes(file)).map((file) => `missing ${file}`),
    ...expected
      .filter((file) => files.includes(file))
      .filter((file) => sha256File(path.join(layout.packageDir, ...file.split('/'))) !== packed.hashes[file])
      .map((file) => `changed ${file}`),
  ];
  if (mismatched.length)
    throw new Error(
      `The installed package at ${layout.packageDir} is not the tarball that was just packed:\n${mismatched.join('\n')}`
    );
  const present = DEVELOPMENT_ONLY.filter((file) => exists(path.join(layout.packageDir, file)));
  if (present.length) throw new Error(`Development-only files were installed: ${present.join(', ')}`);
  const version = run(layout.canonical, ['--version']);
  if (version.status !== 0 || version.stdout.trim() !== packed.version)
    throw new Error(
      `${layout.canonical} --version did not report ${packed.version} (${version.error?.message || version.stderr.trim()}).`
    );
}

export interface LocalInstallation {
  readonly packed: PackedClient;
  readonly layout: InstallLayout;
  readonly mode: 'new' | 'update';
  readonly shortcut: ShortcutResult;
  readonly shortcutMessage: string;
  // What to run next from any directory, given the actual PATH.
  readonly next: string;
}

export async function installLocal(options: { prefix?: string } = {}): Promise<LocalInstallation> {
  return installPacked(packLocal(), options);
}

export async function installPacked(
  packed: PackedClient,
  { prefix }: { prefix?: string } = {}
): Promise<LocalInstallation> {
  if (process.platform === 'win32')
    throw new Error(
      'install:local supports POSIX/WSL npm installations. On native Windows, install the pack:local tarball with npm.'
    );
  const layout = installLayout(path.resolve(prefix ?? runNpm(['prefix', '--global'], { cwd: os.tmpdir() }).trim()));
  const mode = preflight(layout);
  runNpm(
    ['install', '--global', '--prefix', layout.prefix, '--no-audit', '--no-fund', '--prefer-offline', packed.tarball],
    { cwd: os.tmpdir() }
  );
  verifyInstall(layout, packed);
  // The installed helper creates or reuses the shortcut; its result is then read back independently.
  const alias = run(layout.canonical, ['alias', 'install']);
  if (alias.error || alias.status !== 0)
    throw new Error(
      `Installed, but \`coldharvest alias install\` failed (${alias.error?.message || alias.stderr.trim() || alias.status}).`
    );
  const pathValue = process.env.PATH ?? '';
  const target = path.join(fs.realpathSync(layout.packageDir), 'dist', 'cli.js');
  const shortcut = await shortcutStatus({ binDir: layout.binDir, target, pathValue });
  const canonicalOnPath = await firstCommand('coldharvest', pathValue);
  let next: string;
  if (shortcut.status === 'ready') next = 'Next: run `ch` from any directory.';
  else if (canonicalOnPath && fs.realpathSync(canonicalOnPath) === target)
    next = 'Next: run `coldharvest` from any directory.';
  else next = `Next: add ${displayPath(layout.binDir)} to PATH, or run ${displayPath(layout.canonical)} directly.`;
  return { packed, layout, mode, shortcut, shortcutMessage: describeShortcut(shortcut, layout.binDir), next };
}

function parseArgs(args: readonly string[]): { prefix?: string } {
  if (args.length === 0) return {};
  if (args.length === 2 && args[0] === '--prefix' && args[1]) return { prefix: args[1] };
  throw new Error('Usage: pnpm install:local [--prefix <disposable npm prefix>]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await installLocal(parseArgs(process.argv.slice(2)));
    const { packed, layout } = result;
    console.log(
      `${result.mode === 'update' ? 'Updated' : 'Installed'} ColdHarvest ${packed.version} (LOCAL DEVELOPMENT) ` +
        'from the local tarball. Nothing was published.'
    );
    console.log(`Artifact: ${displayPath(packed.tarball)}`);
    console.log(`SHA-256:  ${packed.sha256}`);
    console.log(`Package:  ${displayPath(layout.packageDir)}`);
    console.log(`Command:  ${displayPath(layout.canonical)}`);
    console.log(`Shortcut: ${result.shortcutMessage}`);
    console.log(result.next);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
