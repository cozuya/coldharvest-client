// Build only the public offline utility. No imports from the development client or contracts.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
fs.rmSync(path.join(root, 'npm-preview/dist'), { recursive: true, force: true });
const built = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'npm-preview/tsconfig.json'], {
  cwd: root,
  stdio: 'inherit',
});
if (built.error || built.status !== 0) throw new Error('Public preview build failed.');
fs.chmodSync(path.join(root, 'npm-preview/dist/cli.js'), 0o755);
