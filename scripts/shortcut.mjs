/**
 * Optional POSIX/WSL shortcut. npm owns only the canonical `coldharvest` bin.
 * Never overwrite another `ch`, execute an unknown command, or edit shell files.
 * Native Windows shortcut installation is deliberately deferred; npm's canonical
 * coldharvest.cmd remains available there. See the issue's support matrix.
 */
import { constants } from 'node:fs';
import { access, lstat, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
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
    console.log(
      (await removeShortcut(paths))
        ? 'Removed ColdHarvest’s ch shortcut. Nothing else was changed.'
        : 'No ColdHarvest-owned ch shortcut was found; nothing was removed.'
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
