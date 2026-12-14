import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureShortcut, inferredGlobalPaths, shown } from './shortcut.mjs';

// Best effort only. No browser, auth, provider downloads, telemetry, or network.
// npm may suppress output or skip this script entirely; startup must stand alone.
const isGlobal = ['true', '1'].includes(process.env.npm_config_global ?? '');
if (isGlobal) {
  let command = 'coldharvest';
  let explanation = '';
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const paths = inferredGlobalPaths(root);
    if (paths) {
      const result = await ensureShortcut(paths);
      command = result.command;
      if (result.status === 'conflict') explanation = '`ch` is already in use; it was left unchanged.';
      else if (result.status === 'not_on_path') {
        // `coldharvest` is in the same directory, so neither name works until it is on PATH.
        explanation = `${shown(paths.binDir)} is not on PATH, so \`ch\` and \`coldharvest\` cannot be found by name yet. Add it to PATH, or use the full path below.`;
        command = shown(join(paths.binDir, 'coldharvest'));
      } else if (result.status !== 'ready')
        explanation = 'The optional `ch` shortcut could not be installed; use `coldharvest`.';
    } else {
      explanation = 'Use `coldharvest` on this installation; the optional `ch` shortcut is not installed.';
    }
  } catch {
    explanation = 'The optional `ch` shortcut could not be installed; use `coldharvest`.';
  }
  console.log('\nWelcome to ColdHarvest!');
  if (explanation) console.log(explanation);
  // The release build names its service; the development build says what it is.
  let release = false;
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const { BUILD_PROFILE } = await import(pathToFileURL(join(root, 'dist', 'profile.js')).href);
    release = BUILD_PROFILE?.kind === 'release';
  } catch {}
  if (release) console.log(`Run \`${command} go\` to begin, or \`${command} login\` to sign in.\n`);
  else {
    console.log(`Run \`${command} login\` to begin.`);
    console.log('This is a LOCAL DEVELOPMENT build for development login and local research.\n');
  }
}
