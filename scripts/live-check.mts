// `pnpm test:live`: the live-backend integration target (issue #2 B05). It packs this checkout,
// installs that exact tarball into a disposable npm prefix, and runs the installed `coldharvest login`
// against the real fixed endpoint http://127.0.0.1:3030, which must be served by the companion
// backend (cozuya/coldharvest #5) started separately with its own `pnpm start`. It never starts,
// stops, or resets the backend or its MongoDB, and it is not part of CI.
//
// Exit status: 0 development receipt saved, 1 the check failed, 2 BLOCKED (no backend is listening).
// It installs no signal handlers: a Ctrl+C in the terminal stops it and its current child at once.
// Disposable files of a run stopped that way are removed by the next run.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from './build.mts';
import { installLayout } from './install-local.mts';
import { packLocal } from './pack-local.mts';
import { runNpm } from './package-contents.mts';
import { fixtureToolchain } from '../test/helpers/toolchain.mts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { displayPath } from '../src/text.ts';

const ENDPOINT = new URL(LOCAL_DEVELOPMENT.backendOrigin);

function git(cwd: string, args: string[]): string | null {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 10000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

// The commit a checkout is at, marked when it has uncommitted changes (they were tested too).
export function checkoutIdentity(cwd: string): string {
  const head = git(cwd, ['rev-parse', 'HEAD']);
  if (!head) return `${displayPath(cwd)} (not a Git checkout)`;
  const dirty = git(cwd, ['status', '--porcelain', '--untracked-files=normal']);
  return dirty ? `${head} plus uncommitted changes` : head;
}

export function listening(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function parseArgs(args: readonly string[]): { backendCheckout: string | null } {
  if (args.length === 0) return { backendCheckout: null };
  if (args.length === 2 && args[0] === '--backend-checkout' && args[1])
    return { backendCheckout: path.resolve(args[1]) };
  throw new Error('Usage: pnpm test:live [--backend-checkout <path to cozuya/coldharvest>]');
}

// What a finished `coldharvest login` run means for the live check. A run the 30-second limit had to
// kill (ETIMEDOUT) is a failure of the client, never mistaken for a user interruption.
export function interpretLogin(result: {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string | null;
  readonly error?: Error;
}): { readonly code: 0 | 1; readonly line: string } {
  if (result.error)
    return { code: 1, line: `LIVE_LOGIN_FAIL: the installed command did not finish (${result.error.message}).` };
  if (result.status === 0 && (result.stdout ?? '').includes('Development receipt saved.'))
    return { code: 0, line: 'LIVE_LOGIN_PASS: the installed client saved a development receipt.' };
  return { code: 1, line: `LIVE_LOGIN_FAIL: the installed client exited ${result.status ?? result.signal}.` };
}

// Every run keeps its disposable files in its own `<pid>-XXXXXX` directory under one parent private
// to this user, so a run stopped by a signal can be recognised later. Only such directories of runs
// whose process is gone are removed; another run still in progress keeps its files.
export function scratchParent(): string {
  const user = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(os.tmpdir(), `coldharvest-live-check-${user}`);
}

// Creates the parent (mode 0700) or accepts an existing one only if it is a real directory owned by
// this user that no one else can read or write. Anything else is refused, never used or swept.
export function privateParent(parent: string = scratchParent()): string {
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(parent);
  const refuse = (why: string) => new Error(`Refusing to use ${displayPath(parent)}: ${why}.`);
  if (!stat.isDirectory()) throw refuse('it is not a plain directory');
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw refuse('another user owns it');
    if ((stat.mode & 0o077) !== 0) throw refuse('other users can access it');
  }
  return parent;
}

const RUN_DIRECTORY = /^(\d+)-[A-Za-z0-9]{6}$/;

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}

// `parent` must already be validated by privateParent.
export function removeStaleScratch(parent: string): string[] {
  const removed: string[] = [];
  for (const name of fs.readdirSync(parent)) {
    const pid = Number(RUN_DIRECTORY.exec(name)?.[1]);
    if (!Number.isInteger(pid) || pid <= 0 || running(pid)) continue;
    const entry = path.join(parent, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entry);
    } catch (error) {
      // Another run's sweep may have removed it since the listing: it is already cleaned up.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isDirectory()) continue; // only run directories, never files or links
    fs.rmSync(entry, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

async function main(): Promise<number> {
  const { backendCheckout } = parseArgs(process.argv.slice(2));
  const parent = privateParent();
  const stale = removeStaleScratch(parent);
  if (stale.length)
    console.log(
      `Removed ${stale.length} leftover disposable director${stale.length === 1 ? 'y' : 'ies'} from interrupted runs.`
    );
  console.log(`Client commit:  ${checkoutIdentity(ROOT)}`);
  console.log(
    `Backend commit: ${backendCheckout ? checkoutIdentity(backendCheckout) : 'not recorded (pass --backend-checkout)'}`
  );
  console.log(`Node ${process.version}; endpoint ${ENDPOINT.origin}`);
  if (!(await listening(ENDPOINT.hostname, Number(ENDPOINT.port)))) {
    console.log(
      `LIVE_BACKEND_BLOCKED: nothing is listening on ${ENDPOINT.origin}. Start the cozuya/coldharvest backend ` +
        '(see its README; usually `pnpm start`) and run this again. This is not a pass.'
    );
    return 2;
  }
  const scratch = fs.mkdtempSync(path.join(parent, `${process.pid}-`));
  try {
    const tools = fixtureToolchain(scratch);
    const packed = tools.withPath(() => packLocal(path.join(scratch, 'pack')));
    const layout = installLayout(tools.prefix());
    runNpm(
      [
        'install',
        '--global',
        '--prefix',
        layout.prefix,
        '--no-audit',
        '--no-fund',
        '--prefer-offline',
        '--ignore-scripts',
        packed.tarball,
      ],
      { cwd: scratch, env: tools.environment() }
    );
    console.log(`Installed tarball SHA-256 ${packed.sha256} into a disposable prefix.`);
    // The installed command, from outside the checkout, talking to the real backend.
    const result = spawnSync(layout.canonical, ['login'], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...tools.environment({}, layout.binDir),
        HOME: scratch,
        XDG_CONFIG_HOME: path.join(scratch, 'config'),
        XDG_STATE_HOME: path.join(scratch, 'state'),
      },
    });
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    const outcome = interpretLogin(result);
    console.log(outcome.line);
    return outcome.code;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true }); // this run's disposable files
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
