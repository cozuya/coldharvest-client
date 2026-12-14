// Source-only POSIX fixture tools. Never expose a tool's containing directory: Node commonly
// lives beside the owner's real ch. Link only selected executables into a fresh owned directory.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../../scripts/build.mts';
import { npmEnvironment } from '../../scripts/package-contents.mts';

const SYSTEM_TOOLS = [
  'sh',
  'bash',
  'env',
  'tar',
  'gzip',
  'git',
  'script',
  'stty',
  'touch',
  'mkdir',
  'rmdir',
  'rm',
  'readlink',
  'dirname',
  'sed',
  'uname',
];
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function executable(file: string): string {
  if (!path.isAbsolute(file)) throw new Error('Fixture tool paths must be absolute.');
  const target = fs.realpathSync.native(file);
  if (!fs.statSync(target).isFile()) throw new Error(`Fixture tool is not a file: ${file}`);
  fs.accessSync(target, fs.constants.X_OK);
  return target;
}

function selectedCommand(name: string, search: string): string {
  for (const directory of search.split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    try {
      const file = path.join(directory, name);
      executable(file);
      // Keep a shell shim's original location; copying or linking it can break its basedir.
      return file;
    } catch {}
  }
  throw new Error(`Missing fixture tool ${name}; run with the repository's installed toolchain.`);
}

function npmEntry(node: string): string {
  const bin = path.dirname(node);
  const candidates = [path.join(bin, 'npm'), path.join(bin, '../lib/node_modules/npm/bin/npm-cli.js')];
  for (const candidate of candidates) {
    try {
      const entry = fs.realpathSync.native(candidate);
      const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), '../package.json'), 'utf8'));
      if (path.basename(entry) === 'npm-cli.js' && manifest.name === 'npm') return entry;
    } catch {}
  }
  throw new Error('Cannot locate the npm JavaScript entry belonging to the selected Node installation.');
}

export function fixtureToolchain(
  parent: string,
  options: { node?: string; npm?: string; pnpm?: string | true; packageManagers?: boolean } = {}
) {
  if (process.platform === 'win32') throw new Error('These install/terminal fixtures require POSIX or WSL.');
  const node = executable(options.node ?? process.execPath);
  const root = fs.mkdtempSync(path.join(parent, 'toolchain-'));
  fs.chmodSync(root, 0o700);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const close = () => fs.rmSync(root, { recursive: true, force: true });
  const searchPath = (...directories: string[]) => {
    if (directories.some((directory) => !path.isAbsolute(directory)))
      throw new Error('Fixture PATH additions must be absolute case-owned directories.');
    return [...directories, bin].join(path.delimiter);
  };
  const environment = (extra: NodeJS.ProcessEnv = {}, ...directories: string[]): NodeJS.ProcessEnv => ({
    ...npmEnvironment(),
    ...extra,
    PATH: searchPath(...directories),
  });
  try {
    fs.symlinkSync(node, path.join(bin, 'node'));
    for (const name of SYSTEM_TOOLS) {
      const file = ['/usr/bin', '/bin']
        .map((directory) => path.join(directory, name))
        .find((file) => {
          try {
            executable(file);
            return true;
          } catch {
            return false;
          }
        });
      // Optional system tools keep existing platform limitations (notably util-linux script).
      if (file) fs.symlinkSync(file, path.join(bin, name));
    }
    let npm: string | undefined, pnpm: string | undefined;
    if (options.packageManagers !== false) {
      npm = fs.realpathSync.native(options.npm ?? npmEntry(node));
      const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(npm), '../package.json'), 'utf8'));
      if (path.basename(npm) !== 'npm-cli.js' || manifest.name !== 'npm')
        throw new Error('Fixture npm must be the installed npm package entry.');
      fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nexec ${quote(node)} ${quote(npm)} "$@"\n`, { mode: 0o700 });
    }
    // Most installation fixtures use only npm. Select pnpm explicitly when it is needed rather
    // than adding an unused module-load dependency (or triggering version management).
    if (options.pnpm) {
      // Preserve the original shim location, including temporary action-setup/offline layouts.
      pnpm = options.pnpm === true ? selectedCommand('pnpm', process.env.PATH ?? '') : options.pnpm;
      executable(pnpm);
      fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\nexec ${quote(pnpm)} "$@"\n`, { mode: 0o700 });
      const pinned = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
        .packageManager.split('+')[0]
        .slice(5);
      const version = spawnSync(path.join(bin, 'pnpm'), ['--version'], {
        cwd: ROOT,
        env: environment(),
        encoding: 'utf8',
        timeout: 30000,
        maxBuffer: 4096,
      });
      if (version.error || version.status !== 0 || version.stdout.trim() !== pinned)
        throw new Error(`Fixture pnpm must match the repository pin ${pinned}.`);
    }
    let prefixes = 0;
    return {
      root,
      bin,
      node,
      npm,
      pnpm,
      searchPath,
      environment,
      close,
      prefix() {
        const prefix = path.join(root, `prefix ${prefixes++}`);
        fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
        return prefix;
      },
      // Build/pack APIs are synchronous. Scope their inherited PATH to this worker only, restoring
      // it even on failure. Never use this around asynchronous work or another worker's build.
      withPath<T>(action: () => T): T {
        const previous = process.env.PATH;
        process.env.PATH = searchPath();
        try {
          return action();
        } finally {
          if (previous === undefined) delete process.env.PATH;
          else process.env.PATH = previous;
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
