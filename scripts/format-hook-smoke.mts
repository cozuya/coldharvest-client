// Disposable sentinel for a real interactive Stop-hook (or editor-save) check; adapted from
// one-time-research-original c0bf3d31. It never edits real source or harness configuration.
import fs from 'node:fs';
import path from 'node:path';
import { formatterRoot, isDevelopmentCheckout } from './format-scope.mts';
import { runFormatter } from './format.mts';

const sentinel = 'scripts/format-hook-smoke-sentinel.mjs';
const before = 'export const formatHookSmoke={answer:42}\n';
const after = 'export const formatHookSmoke = { answer: 42 };\n';

try {
  const root = formatterRoot();
  if (!root || !isDevelopmentCheckout(root))
    throw new Error('Run hooks:smoke from a ColdHarvest client development checkout.');
  const file = path.join(root, sentinel);
  const action = process.argv[2];
  if (action === 'prepare') {
    fs.writeFileSync(file, before, { flag: 'wx' });
    console.log(
      `Created ${sentinel}. In a fresh trusted interactive session, send:\nReply with exactly FORMAT_HOOK_SMOKE. Do not use tools or modify files.\nThen run pnpm hooks:smoke verify in this terminal.`
    );
  } else if (action === 'verify') {
    if (fs.readFileSync(file, 'utf8') !== after)
      throw new Error('Sentinel was not canonicalized. Check harness hook trust/dispatch; preserve it for inspection.');
    runFormatter(root, [sentinel]);
    fs.unlinkSync(file);
    console.log('FORMAT_HOOK_SMOKE_PASS: sentinel formatted and verified; owned sentinel removed.');
  } else if (action === 'cleanup') {
    const text = fs.readFileSync(file, 'utf8');
    if (text !== before && text !== after) throw new Error('Sentinel contains foreign edits; refusing cleanup.');
    fs.unlinkSync(file);
    console.log('Removed the owned smoke sentinel.');
  } else throw new Error('Usage: pnpm hooks:smoke prepare|verify|cleanup');
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
