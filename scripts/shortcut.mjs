/**
 * Optional POSIX/WSL shortcut. npm owns only the canonical `coldharvest` bin.
 * Never overwrite another `ch`, execute an unknown command, or edit shell files.
 * Native Windows shortcut installation is deliberately deferred; npm's canonical
 * coldharvest.cmd remains available there. See the issue's support matrix.
 */
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

async function info(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function firstCommand(name, pathValue = process.env.PATH ?? '') {
  // Check PATH in order and stop at the first match, like a shell; later (possibly slow) entries are
  // never touched. A relative or empty entry needs the current directory, which may be gone.
  for (const part of pathValue.split(delimiter)) {
    try {
      const path = resolve(part || '.', name);
      await access(path, constants.X_OK);
      if (!(await lstat(path)).isDirectory()) return path;
    } catch {
      /* Unreadable/missing PATH entries are not commands. */
    }
  }
  return null;
}

export async function ownsShortcut(shortcut, target) {
  const current = await info(shortcut);
  if (!current?.isSymbolicLink()) return false;
  return resolve(dirname(shortcut), await readlink(shortcut)) === resolve(target);
}

// Whether a resolved `ch` runs this ColdHarvest CLI: our own link, or any path to the same file.
async function runsColdHarvest(command, target) {
  if (await ownsShortcut(command, target)) return true;
  try {
    return (await realpath(command)) === (await realpath(target));
  } catch {
    return false;
  }
}

export async function ensureShortcut({ binDir, target, pathValue = process.env.PATH ?? '' }) {
  const shortcut = join(binDir, 'ch');
  if (!(await info(target))) return { status: 'unavailable', command: 'coldharvest' };
  const entry = await info(shortcut);
  if (entry && !(await ownsShortcut(shortcut, target))) {
    return { status: 'conflict', command: 'coldharvest', path: shortcut };
  }
  const resolved = await firstCommand('ch', pathValue);
  if (resolved && !(await runsColdHarvest(resolved, target))) {
    return { status: 'conflict', command: 'coldharvest', path: resolved };
  }
  if (!entry) {
    try {
      // symlink is exclusive: no remove/replace step, including in a race.
      await symlink(target, shortcut);
    } catch (error) {
      if (error.code === 'EEXIST' && (await ownsShortcut(shortcut, target))) {
        // A concurrent install created our exact link.
      } else {
        return { status: 'unavailable', command: 'coldharvest', reason: error.code ?? 'unknown' };
      }
    }
  }
  const first = await firstCommand('ch', pathValue);
  if (first && (await runsColdHarvest(first, target))) {
    return { status: 'ready', command: 'ch', path: first };
  }
  return { status: 'not_on_path', command: 'coldharvest', path: shortcut };
}

export async function removeShortcut({ binDir, target }) {
  const shortcut = join(binDir, 'ch');
  if (!(await ownsShortcut(shortcut, target))) return false;
  await unlink(shortcut);
  return true;
}

export function inferredGlobalPaths(packageRoot, platform = process.platform) {
  if (platform === 'win32') return null;
  const root = resolve(packageRoot);
  const prefix = resolve(root, '../../..');
  // Do not alter a developer checkout or a project-local installation.
  if (root !== join(prefix, 'lib', 'node_modules', 'coldharvest')) return null;
  return { binDir: join(prefix, 'bin'), target: join(root, 'dist', 'cli.js') };
}

// Local paths can contain arbitrary bytes; never print terminal control characters from them.
export function shown(path) {
  return JSON.stringify(String(path).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?'));
}

// Read-only report: `ready`, `absent`, `conflict` (another program owns `ch` at the shortcut path),
// `shadowed` (a different `ch` comes first on PATH), or `not_on_path`. Never executes any `ch`.
export async function shortcutStatus({ binDir, target, pathValue = process.env.PATH ?? '' }) {
  const shortcut = join(binDir, 'ch');
  const entry = await info(shortcut);
  const owned = Boolean(entry) && (await ownsShortcut(shortcut, target));
  if (entry && !owned) return { status: 'conflict', path: shortcut };
  const first = await firstCommand('ch', pathValue);
  if (first && (await runsColdHarvest(first, target))) return { status: 'ready', path: first };
  if (first) return { status: 'shadowed', path: first };
  return owned ? { status: 'not_on_path', path: shortcut } : { status: 'absent', path: shortcut };
}

const FALLBACK = 'Use `coldharvest` for every command.';

export function describeShortcut(result, binDir) {
  switch (result.status) {
    case 'ready':
      return `\`ch\` is ready (${shown(result.path)}). Shell aliases or functions named ch can still take precedence.`;
    case 'absent':
      return `No ch shortcut is installed. Run \`coldharvest alias install\` to add one. ${FALLBACK}`;
    case 'conflict':
      return `\`ch\` at ${shown(result.path)} belongs to another program; it was left unchanged. ${FALLBACK}`;
    case 'shadowed':
      return `Another \`ch\` (${shown(result.path)}) comes first on PATH; it was left unchanged. ${FALLBACK}`;
    case 'not_on_path':
      // npm's canonical `coldharvest` link is in the same directory, so it is not on PATH either.
      return (
        `The ch shortcut ${shown(result.path)} exists, but ${shown(binDir)} is not on PATH, so neither \`ch\` ` +
        `nor \`coldharvest\` can be found by name. Add that directory to PATH, or run ` +
        `${shown(join(binDir, 'coldharvest'))} directly.`
      );
    default:
      return `The ch shortcut could not be installed in ${shown(binDir)}${result.reason ? ` (${result.reason})` : ''}. ${FALLBACK}`;
  }
}

// 0.1.25: npm runs no install script of ours (npm 11 warns about any it is not told to allow), so a standard global
// POSIX/WSL install adds `ch` on its first command instead, once for each npm bin directory of this user. The bin
// directories already handled are kept in the user's config, so `alias remove` stays removed across updates.
export function shortcutRecordFile(env = process.env) {
  const configured = env.XDG_CONFIG_HOME;
  const root = configured && isAbsolute(configured) ? configured : join(homedir(), '.config');
  return join(root, 'coldharvest', 'shortcut.json');
}
// Read without following a link or waiting on a pipe, and only a small regular file: the record is optional.
async function handledBinDirs(file) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > 65536) return new Set();
    const value = JSON.parse(await handle.readFile('utf8'));
    return new Set(Array.isArray(value?.handled) ? value.handled.filter((entry) => typeof entry === 'string') : []);
  } catch {
    return new Set();
  } finally {
    await handle?.close().catch(() => {});
  }
}
export async function rememberShortcut(binDir, file = shortcutRecordFile()) {
  const handled = await handledBinDirs(file);
  if (handled.has(binDir)) return;
  handled.add(binDir);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.part`;
  await writeFile(temporary, JSON.stringify({ version: 1, handled: [...handled] }), { flag: 'wx', mode: 0o600 });
  await rename(temporary, file).catch(async (error) => {
    await unlink(temporary).catch(() => {});
    throw error;
  });
}
/**
 * The line to show when the first command of this installation added `ch`, else null. Never touches another
 * program's `ch`, never runs one, and never fails the command: `coldharvest` always works.
 */
export async function firstRunShortcut({ paths, env = process.env } = {}) {
  try {
    const found = paths ?? inferredGlobalPaths(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
    if (!found) return null;
    // Only the npm bin directory whose `coldharvest` is this package: a lookalike project layout is left alone.
    if (!paths && !(await runsColdHarvest(join(found.binDir, 'coldharvest'), found.target))) return null;
    const file = shortcutRecordFile(env);
    if ((await handledBinDirs(file)).has(found.binDir)) return null;
    const pathValue = env.PATH ?? '';
    const current = await shortcutStatus({ ...found, pathValue });
    const result = current.status === 'absent' ? await ensureShortcut({ ...found, pathValue }) : null;
    await rememberShortcut(found.binDir, file).catch(() => {});
    return result?.status === 'ready'
      ? 'Added the short name `ch` for `coldharvest`. `coldharvest alias remove` takes it away.'
      : null;
  } catch {
    return null;
  }
}

// Exit 0 whenever the request was handled, including a refusal to touch another program's `ch`; the
// printed status says whether `ch` is usable. The canonical command always keeps working.
export async function shortcutCommand(action) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const paths = inferredGlobalPaths(root);
  if (!['install', 'remove', 'status'].includes(action ?? '')) {
    console.error('`alias` needs exactly one action: install, status, or remove.');
    return 2;
  }
  if (!paths) {
    console.log('The optional ch shortcut is supported only for a standard global POSIX/WSL npm installation.');
    console.log(`No files were changed. ${FALLBACK}`);
    return 0;
  }
  if (action === 'remove') {
    // A removed shortcut is not added again by a later first command (0.1.25): remembered before it is removed.
    const remembered = await rememberShortcut(paths.binDir).then(
      () => true,
      () => false
    );
    const removed = await removeShortcut(paths);
    console.log(
      removed
        ? 'Removed ColdHarvest’s ch shortcut. Nothing else was changed.'
        : 'No ColdHarvest-owned ch shortcut was found; nothing was removed.'
    );
    if (!remembered)
      console.log(
        `This could not be remembered in ${shown(shortcutRecordFile())}, so a later coldharvest command may add ch again.`
      );
    return 0;
  }
  if (action === 'status') {
    console.log(describeShortcut(await shortcutStatus(paths), paths.binDir));
    return 0;
  }
  const result = await ensureShortcut(paths);
  console.log(describeShortcut(result.status === 'conflict' ? await shortcutStatus(paths) : result, paths.binDir));
  return 0;
}
