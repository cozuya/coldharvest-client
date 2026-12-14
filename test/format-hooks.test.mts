// Formatter and Stop-hook regression tests in temporary Git fixtures (issue #2 §2A). Adapted from
// one-time-research-original c0bf3d31 tests/smoke-agent-format.mts. The default run uses a
// deterministic fake local Biome for discovery, dispatch, scope, and bounded failure.
// `pnpm format:test` adds --real and also drives the pinned real Biome through both launchers.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  formatterRoot,
  formatFiles,
  isDevelopmentCheckout,
  isFormatPath,
  scopeRules,
} from '../scripts/format-scope.mts';
import { localBiome, runFormatter } from '../scripts/format.mts';
import { editorConfig, hookConfig, type HookHandler } from '../scripts/hooks-doctor.mts';

const real = process.argv.includes('--real');
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-format-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const emptyConfig = path.join(tmp, 'empty-git-config');
const emptyHooks = path.join(tmp, 'empty-hooks');
fs.writeFileSync(emptyConfig, '');
fs.mkdirSync(emptyHooks);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
for (const key of Object.keys(env))
  if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(key))
    delete env[key];
const raw = 'export const answer={value:42}\n';
const canonical = 'export const answer = { value: 42 };\n';
const owned = [
  'biome.json',
  'package.json',
  '.codex/hooks.json',
  '.claude/settings.json',
  'scripts/format-scope.mts',
  'scripts/format.mts',
  'scripts/format-on-agent-stop.mts',
];
let count = 0;

function put(root: string, name: string, text: string | Buffer) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function read(root: string, name: string) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}
function git(root: string, args: string[]) {
  const r = spawnSync('git', ['-C', root, '-c', `core.hooksPath=${emptyHooks}`, ...args], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
function fixture() {
  const root = path.join(tmp, `checkout space & quote' ${count++}`);
  fs.mkdirSync(root);
  for (const file of owned) put(root, file, fs.readFileSync(path.join(source, file)));
  put(root, '.gitignore', 'node_modules\n.ch-test/\nsrc/ignored*\nresearch/\n');
  put(root, '.gitattributes', '* text=auto\n*.ts text eol=lf\nsrc/byte-bound.ts -text\n');
  put(root, 'src/tracked.ts', canonical);
  git(root, ['init', '-q']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture']);
  return root;
}
function fakeBiome(root: string) {
  const pkg = JSON.parse(read(root, 'package.json')) as { devDependencies: Record<string, string> };
  put(
    root,
    'node_modules/@biomejs/biome/package.json',
    JSON.stringify({ version: pkg.devDependencies['@biomejs/biome'], bin: { biome: 'cli.cjs' } })
  );
  // Writes canonical output for the raw sample; verification fails while any raw sample remains,
  // like Biome's own check. Every invocation is logged for dispatch assertions.
  put(
    root,
    'node_modules/@biomejs/biome/cli.cjs',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.mkdirSync('.ch-test', { recursive: true });
fs.appendFileSync('.ch-test/formatter-calls.jsonl', JSON.stringify(args) + '\\n');
const writing = args.includes('--write');
const files = args.filter(a => a.startsWith('./'));
if (process.env.BIOME_BINARY) { console.error('unexpected binary override'); process.exit(1); }
if (process.env.TEST_FORMATTER_MODE === 'native-signal') {
  const result = require('node:child_process').spawnSync(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")']);
  process.exitCode = result.status;
  return;
}
if (process.env.TEST_FORMATTER_MODE === 'native-hang') {
  const late = 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "late"), 1500)';
  const result = require('node:child_process').spawnSync(process.execPath, ['-e', late, process.env.TEST_FORMATTER_MARKER]);
  process.exitCode = result.status;
  return;
}
if (process.env.TEST_FORMATTER_MODE === 'fail' || (!writing && process.env.TEST_FORMATTER_MODE === 'verify-fail')) { console.error('intentional formatter failure'); process.exit(1); }
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  if (text !== ${JSON.stringify(raw)}) continue;
  if (writing) fs.writeFileSync(file, ${JSON.stringify(canonical)});
  else { console.error(file + ': formatter would have printed different content'); process.exit(1); }
}
`
  );
}
function call(root: string, event: Record<string, unknown> = {}, options: { env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(process.execPath, [path.join(source, 'scripts/format-on-agent-stop.mts')], {
    cwd: root,
    env: { ...env, ...options.env },
    encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: root, ...event }),
  });
}
function manual(root: string, mode: '--write' | '--check' | '--list') {
  return spawnSync(process.execPath, [path.join(root, 'scripts/format.mts'), mode], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
}
function passes(r: SpawnSyncReturns<string>) {
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.equal(r.stdout, '');
}
function calls(root: string) {
  const log = path.join(root, '.ch-test/formatter-calls.jsonl');
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[]);
}
// Runs the checkout's committed hook definition the way each harness would.
function launch(
  root: string,
  product: 'codex' | 'claude',
  { cwd = path.join(root, 'src'), active = false, extraEnv = {} as NodeJS.ProcessEnv } = {}
) {
  const hook = (hookConfig(source, product) as { readonly hook: HookHandler }).hook;
  const input = JSON.stringify({ hook_event_name: 'Stop', cwd, stop_hook_active: active });
  const options = { cwd, env: { ...env, ...extraEnv }, input, encoding: 'utf8' as const };
  if (product === 'claude')
    return spawnSync(
      process.execPath,
      (hook.args ?? []).map((arg) => arg.replace('${CLAUDE_PROJECT_DIR}', root)),
      options
    );
  if (process.platform === 'win32')
    return spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(hook.commandWindows ?? '', 'utf16le').toString('base64'),
      ],
      options
    );
  return spawnSync('/bin/sh', ['-c', hook.command ?? ''], options);
}
function snapshot(root: string, files: readonly string[]) {
  return Object.fromEntries(files.map((file) => [file, read(root, file)]));
}

test('no eligible changes and .git-free directories are cheap no-ops', () => {
  const clean = fixture();
  passes(call(clean)); // No node_modules, and no eligible changes.
  const outside = path.join(tmp, 'git-free-view');
  fs.mkdirSync(outside);
  passes(call(outside));
  assert.equal(formatterRoot(outside), null);
});

test('the Stop hook requires an affirmative ColdHarvest development checkout', () => {
  const variants: Array<[string, (root: string) => void]> = [
    ['other package name', (root) => put(root, 'package.json', JSON.stringify({ name: 'not-coldharvest' }))],
    [
      'no pinned formatter',
      (root) => {
        const pkg = JSON.parse(read(root, 'package.json')) as { devDependencies: Record<string, string> };
        delete pkg.devDependencies['@biomejs/biome'];
        put(root, 'package.json', JSON.stringify(pkg));
      },
    ],
    ['malformed package.json', (root) => put(root, 'package.json', '{broken json')],
    ['null package.json', (root) => put(root, 'package.json', 'null')],
    ['missing package.json', (root) => fs.unlinkSync(path.join(root, 'package.json'))],
    ['missing hook script', (root) => fs.unlinkSync(path.join(root, 'scripts/format-on-agent-stop.mts'))],
    ['missing biome.json', (root) => fs.unlinkSync(path.join(root, 'biome.json'))],
  ];
  for (const [label, mutate] of variants) {
    const root = fixture();
    fakeBiome(root);
    put(root, 'src/tracked.ts', raw);
    put(root, 'src/new.ts', raw);
    mutate(root);
    assert.equal(isDevelopmentCheckout(root), false, label);
    for (const stop_hook_active of [false, true])
      passes(call(root, { stop_hook_active }, { env: { ...env, PATH: '' } }));
    passes(launch(root, 'codex'));
    assert.equal(read(root, 'src/tracked.ts'), raw, label);
    assert.equal(read(root, 'src/new.ts'), raw, label);
    assert.deepEqual(calls(root), [], label);
  }
  const positive = fixture();
  assert.equal(isDevelopmentCheckout(positive), true);
});

test('participant workspaces, other repositories, and installed packages are never formatted', () => {
  // A research workspace is its own repository with CH metadata but no client development identity.
  const workspace = path.join(tmp, 'participant workspace');
  put(workspace, '.ch/manifest.json', '{"manifestVersion":1}');
  put(workspace, 'src/analysis.ts', raw);
  git(workspace, ['init', '-q']);
  passes(call(workspace));
  for (const product of ['codex', 'claude'] as const) {
    const developer = fixture();
    fakeBiome(developer);
    passes(launch(developer, product, { cwd: workspace }));
    assert.deepEqual(calls(developer), []);
  }
  assert.equal(read(workspace, 'src/analysis.ts'), raw);

  // A globally installed package has the client's package.json but no Git checkout.
  const installed = path.join(tmp, 'prefix/lib/node_modules/coldharvest');
  for (const file of owned) put(installed, file, fs.readFileSync(path.join(source, file)));
  put(installed, 'dist/cli.js', raw);
  if (formatterRoot(installed) === null) {
    passes(call(installed));
    assert.equal(read(installed, 'dist/cli.js'), raw);
  }

  // Research output nested inside the development checkout stays outside the formatter scope.
  const developer = fixture();
  fakeBiome(developer);
  put(developer, 'results/example/analysis.mjs', raw);
  put(developer, 'research/notes.mjs', raw);
  passes(call(developer));
  assert.equal(read(developer, 'results/example/analysis.mjs'), raw);
  assert.equal(read(developer, 'research/notes.mjs'), raw);
});

test('formatter scope covers client source and configs and excludes protected paths', () => {
  const clean = fixture();
  const rules = scopeRules(clean);
  for (const file of [
    'src/cli.ts',
    'src/nested/dir/module.ts',
    'scripts/format.mts',
    'scripts/shortcut.mjs',
    'test/cli.test.mjs',
    'test/args.test.mts',
    'types/env.d.mts',
    'package.json',
    'biome.json',
    'tsconfig.json',
    'tsconfig.build.json',
    '.codex/hooks.json',
    '.claude/settings.json',
    '.vscode/settings.json',
    '.vscode/extensions.json',
  ]) {
    assert.equal(isFormatPath(file, rules), true, file);
  }
  const excluded = [
    'dist/cli.js',
    'node_modules/pkg/index.js',
    'pnpm-lock.yaml',
    'coldharvest-0.0.0-dev.0.tgz',
    'docs/example.json',
    'research/0001/script.mjs',
    'results/example/.ch/manifest.json',
    '.ch/manifest.json',
    '.coldharvest/state.json',
    'artifacts/out.json',
    'private-inputs/prompt.json',
    'coverage/report.js',
    'test/fixtures/byte-exact.json',
    '.crbuddy/config.json',
    '.github/workflows/ci.yml',
    'README.md',
    'unapproved-root.json',
  ];
  for (const file of excluded) {
    assert.equal(isFormatPath(file, rules), false, file);
    put(clean, file, raw);
  }
  put(clean, 'src/byte-bound.ts', raw);
  put(clean, 'src/ignored-new.ts', raw);
  passes(call(clean));
  assert.deepEqual(formatFiles(clean, { changed: true }), []);
  for (const file of [...excluded, 'src/byte-bound.ts', 'src/ignored-new.ts'])
    assert.equal(read(clean, file), raw, file);
});

test('missing or mismatched local Biome fails visibly', () => {
  const missing = fixture();
  put(missing, 'src/new.ts', raw);
  const missingResult = call(missing);
  assert.equal(missingResult.status, 2);
  assert.match(missingResult.stderr, /CH_FORMAT_FAILED: Local Biome .* is missing/);
  assert.match(missingResult.stderr, /pnpm install --frozen-lockfile/);
  fakeBiome(missing);
  const versionPath = path.join(missing, 'node_modules/@biomejs/biome/package.json');
  const version = JSON.parse(fs.readFileSync(versionPath, 'utf8')) as { version: string };
  version.version = '0.0.0';
  fs.writeFileSync(versionPath, JSON.stringify(version));
  assert.match(call(missing).stderr, /does not match pinned/);
  assert.equal(manual(missing, '--check').status, 1);
});

test('tracked changes are formatted without staging, verified, and idempotent', () => {
  const tracked = fixture();
  fakeBiome(tracked);
  put(tracked, 'src/tracked.ts', raw);
  git(tracked, ['add', 'src/tracked.ts']);
  passes(call(tracked, {}, { env: { ...env, BIOME_BINARY: '/not-the-pinned-biome' } }));
  assert.equal(read(tracked, 'src/tracked.ts'), canonical);
  assert.equal(git(tracked, ['show', ':src/tracked.ts']), raw, 'formatting never stages its writes');
  const diff = git(tracked, ['diff']);
  passes(call(tracked, { stop_hook_active: true }));
  assert.equal(git(tracked, ['diff']), diff);
  assert(
    calls(tracked).some((args) => !args.includes('--write')),
    'post-format verification must run'
  );
});

test('untracked, spaced, renamed, and deleted paths are handled', () => {
  const untracked = fixture();
  fakeBiome(untracked);
  const names = ["src/new space & quote' $literal.ts", 'src/-leading.ts', 'test/deep/sub dir/case.test.mts'];
  if (process.platform !== 'win32') names.push('src/new\nline.ts');
  for (const file of names) put(untracked, file, raw);
  passes(call(untracked));
  for (const file of names) assert.equal(read(untracked, file), canonical, file);
  const passedFiles = calls(untracked).flatMap((args) => args.filter((arg) => arg.startsWith('./')));
  for (const name of names) assert(passedFiles.includes(`./${name}`), name);
  git(untracked, ['mv', 'src/tracked.ts', 'src/renamed.ts']);
  put(untracked, 'src/renamed.ts', raw);
  passes(call(untracked));
  assert.equal(read(untracked, 'src/renamed.ts'), canonical);
  fs.unlinkSync(path.join(untracked, 'src/renamed.ts'));
  passes(call(untracked));
});

test('the event cwd selects the checkout, including subdirectories and linked worktrees', () => {
  const tracked = fixture();
  fakeBiome(tracked);
  const target = fixture();
  fakeBiome(target);
  put(target, 'src/tracked.ts', raw);
  passes(
    call(
      tracked,
      { cwd: target },
      { env: { ...env, CLAUDE_PROJECT_DIR: tracked, GIT_DIR: path.join(tracked, '.git'), GIT_WORK_TREE: tracked } }
    )
  );
  assert.equal(read(target, 'src/tracked.ts'), canonical, 'event cwd owns formatting');

  const linked = path.join(tmp, 'linked worktree');
  git(tracked, ['worktree', 'add', '-q', '--detach', linked, 'HEAD']);
  assert(fs.lstatSync(path.join(linked, '.git')).isFile(), 'a linked worktree has a Git pointer file');
  fakeBiome(linked);
  put(linked, 'src/tracked.ts', raw);
  passes(call(tracked, { cwd: path.join(linked, 'src'), stop_hook_active: true }));
  assert.equal(read(linked, 'src/tracked.ts'), canonical);
  assert.equal(git(tracked, ['show', ':src/tracked.ts']), canonical, 'the other worktree index stays untouched');
});

test('formatter failures request one repair continuation, then stop visibly', () => {
  const failing = fixture();
  fakeBiome(failing);
  put(failing, 'src/new.ts', raw);
  for (const mode of ['fail', 'verify-fail']) {
    const result = call(failing, {}, { env: { ...env, TEST_FORMATTER_MODE: mode } });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /^CH_FORMAT_FAILED: [\s\S]*Formatting is incomplete/);
    const repeat = call(failing, { stop_hook_active: true }, { env: { ...env, TEST_FORMATTER_MODE: mode } });
    assert.equal(repeat.status, 0);
    const output = JSON.parse(repeat.stdout) as { continue: boolean; stopReason: string; systemMessage: string };
    assert.equal(output.continue, false);
    assert.match(output.stopReason, /Formatting is incomplete/);
    assert(output.systemMessage);
  }
  passes(call(failing, { stop_hook_active: true }));
  if (process.platform !== 'win32') {
    put(failing, 'src/new.ts', raw);
    const nativeSignal = call(failing, {}, { env: { ...env, TEST_FORMATTER_MODE: 'native-signal' } });
    assert.equal(nativeSignal.status, 2, 'a killed native formatter may not look successful through the npm launcher');
    assert.match(nativeSignal.stderr, /Biome native process terminated with SIGTERM/);
  }
  const malformed = spawnSync(process.execPath, [path.join(source, 'scripts/format-on-agent-stop.mts')], {
    cwd: failing,
    env,
    encoding: 'utf8',
    input: '[]',
  });
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /Expected a JSON hook event object/);
});

test('both committed launchers dispatch, fail boundedly, and ignore non-checkouts', () => {
  const codex = hookConfig(source, 'codex'),
    claude = hookConfig(source, 'claude');
  assert(codex.configured && claude.configured);
  assert.equal(
    codex.hook?.command,
    codex.hook?.commandWindows,
    'the Node bootstrap is portable without a separate Windows formatter'
  );
  for (const product of ['codex', 'claude'] as const) {
    const root = fixture();
    fakeBiome(root);
    put(root, 'src/new.ts', raw);
    passes(launch(root, product));
    assert.equal(read(root, 'src/new.ts'), canonical, product);

    put(root, 'src/new.ts', raw);
    const failed = launch(root, product, { extraEnv: { TEST_FORMATTER_MODE: 'fail' } });
    assert.equal(failed.status, 2, `${product}: ${failed.stderr}`);
    assert.match(failed.stderr, /Formatting is incomplete/);
    const stopped = launch(root, product, { active: true, extraEnv: { TEST_FORMATTER_MODE: 'fail' } });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal((JSON.parse(stopped.stdout) as { continue: boolean }).continue, false);
  }
  const outside = path.join(tmp, 'launcher outside');
  fs.mkdirSync(outside);
  passes(launch(outside, 'codex', { cwd: outside }));
});

test('a hook module that cannot load still gets one repair continuation, then stops', () => {
  const broken = 'export const = ;\n';
  const bounded = (result: SpawnSyncReturns<string>, active: boolean, label: string) => {
    if (!active) {
      assert.equal(result.status, 2, `${label}: ${result.stderr}`);
      assert.match(result.stderr, /^CH_FORMAT_FAILED: [\s\S]*Formatting is incomplete/, label);
      return;
    }
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const output = JSON.parse(result.stdout) as { continue: boolean; stopReason: string };
    assert.equal(output.continue, false, label);
    assert.match(output.stopReason, /Formatting is incomplete/, label);
  };
  // A broken formatter dependency is caught inside the shared entry script for both products.
  for (const product of ['codex', 'claude'] as const) {
    for (const module of ['scripts/format.mts', 'scripts/format-scope.mts']) {
      const root = fixture();
      put(root, module, broken);
      for (const active of [false, true]) bounded(launch(root, product, { active }), active, `${product} ${module}`);
    }
  }
  // The Codex bootstrap applies the same rule when the entry script itself cannot load.
  const root = fixture();
  put(root, 'scripts/format-on-agent-stop.mts', broken);
  for (const active of [false, true]) bounded(launch(root, 'codex', { active }), active, 'codex entry');
  // Claude runs the entry script directly; a load failure is a visible non-zero hook error, never a pass.
  const claude = launch(root, 'claude');
  assert.notEqual(claude.status, 0);
  assert.notEqual(claude.stderr, '');
});

test('a formatter timeout also stops the native process it launched', async () => {
  const root = fixture();
  fakeBiome(root);
  put(root, 'src/new.ts', raw);
  const marker = path.join(tmp, 'native-wrote-late.txt');
  process.env.TEST_FORMATTER_MODE = 'native-hang';
  process.env.TEST_FORMATTER_MARKER = marker;
  try {
    assert.throws(
      () => runFormatter(root, ['src/new.ts'], { write: true, budgetMs: 300 }),
      /timed out and was terminated/
    );
  } finally {
    delete process.env.TEST_FORMATTER_MODE;
    delete process.env.TEST_FORMATTER_MARKER;
  }
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(fs.existsSync(marker), false, 'the native process must not outlive the reported failure');
  assert.equal(read(root, 'src/new.ts'), raw);
});

test('the Codex launcher never imports an entry script from a non-ColdHarvest checkout', () => {
  const marker =
    'export function main() {}\nimport fs from "node:fs";\nfs.writeFileSync(new URL("../imported.txt", import.meta.url), "x");\n';
  const foreign = path.join(tmp, 'foreign repository');
  put(
    foreign,
    'package.json',
    JSON.stringify({ name: 'something-else', devDependencies: { '@biomejs/biome': '1.0.0' } })
  );
  put(foreign, 'scripts/format-on-agent-stop.mts', marker);
  git(foreign, ['init', '-q']);
  passes(launch(foreign, 'codex', { cwd: foreign }));
  assert.equal(fs.existsSync(path.join(foreign, 'imported.txt')), false);

  // A client-looking checkout whose entry script (or scripts directory) is a symlink is refused too.
  const outsideDir = path.join(tmp, 'outside scripts');
  put(outsideDir, 'format-on-agent-stop.mts', marker);
  const roots: string[] = [];
  // Windows developer mode/privilege is not assumed for file symlinks; the junction case still runs there.
  if (process.platform !== 'win32') {
    const linkedEntry = fixture();
    fs.rmSync(path.join(linkedEntry, 'scripts/format-on-agent-stop.mts'));
    fs.symlinkSync(
      path.join(outsideDir, 'format-on-agent-stop.mts'),
      path.join(linkedEntry, 'scripts/format-on-agent-stop.mts')
    );
    roots.push(linkedEntry);
  }
  const linkedDir = fixture();
  fs.rmSync(path.join(linkedDir, 'scripts'), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(linkedDir, 'scripts'), process.platform === 'win32' ? 'junction' : 'dir');
  roots.push(linkedDir);
  for (const root of roots) {
    passes(launch(root, 'codex', { cwd: root }));
    assert.equal(fs.existsSync(path.join(tmp, 'imported.txt')), false);
  }
});

test('symlinked files and directories are never followed', () => {
  const linkRoot = fixture();
  fakeBiome(linkRoot);
  const linkTarget = path.join(tmp, 'foreign.ts');
  fs.writeFileSync(linkTarget, raw);
  // Windows developer mode/privilege is not assumed; junctions still exercise parent-link refusal.
  if (process.platform !== 'win32') {
    fs.symlinkSync(linkTarget, path.join(linkRoot, 'src/link.ts'));
    passes(call(linkRoot));
    assert.equal(fs.readFileSync(linkTarget, 'utf8'), raw);
  }
  const linkedDir = path.join(tmp, 'foreign-directory');
  fs.mkdirSync(linkedDir);
  fs.writeFileSync(path.join(linkedDir, 'file.ts'), raw);
  fs.symlinkSync(linkedDir, path.join(linkRoot, 'src/linked'), process.platform === 'win32' ? 'junction' : 'dir');
  passes(call(linkRoot));
  assert.equal(fs.readFileSync(path.join(linkedDir, 'file.ts'), 'utf8'), raw);
});

test('format:check detects drift without writing; format repairs; a second pass is a no-op', () => {
  const root = fixture();
  fakeBiome(root);
  const files = ['src/tracked.ts', 'src/new space.ts', 'test/case.test.mts'];
  for (const file of files) put(root, file, raw);
  put(root, 'src/byte-bound.ts', raw);
  const check = manual(root, '--check');
  assert.equal(check.status, 1, check.stdout);
  assert.deepEqual(snapshot(root, files), Object.fromEntries(files.map((f) => [f, raw])), 'check never writes');
  const write = manual(root, '--write');
  assert.equal(write.status, 0, write.stderr);
  assert.match(write.stdout, /FORMAT_WRITE_PASS files=/);
  const formatted = snapshot(root, files);
  assert.deepEqual(formatted, Object.fromEntries(files.map((f) => [f, canonical])));
  assert.equal(manual(root, '--write').status, 0);
  assert.deepEqual(snapshot(root, files), formatted, 'second pass changes nothing');
  assert.equal(manual(root, '--check').status, 0);
  assert.equal(read(root, 'src/byte-bound.ts'), raw, '-text files keep their bytes');
  const listed = JSON.parse(manual(root, '--list').stdout) as string[];
  assert(listed.includes('src/new space.ts') && !listed.includes('src/byte-bound.ts'));
});

test('workspace editor settings make Biome the save formatter without fix-all or import sorting', () => {
  const report = editorConfig(source);
  assert.deepEqual(report, { parseable: true, configured: true, missing: [] });
  const settings = JSON.parse(read(source, '.vscode/settings.json')) as Record<string, unknown>;
  assert.equal(settings['editor.formatOnSave'], true);
  const actions = settings['editor.codeActionsOnSave'] as Record<string, string>;
  for (const value of Object.values(actions)) assert.equal(value, 'never');
  const biome = JSON.parse(read(source, 'biome.json')) as {
    linter: { enabled: boolean };
    assist: { enabled: boolean };
  };
  assert.equal(biome.linter.enabled, false);
  assert.equal(biome.assist.enabled, false);
});

test('real pinned Biome formats through both launchers', { skip: !real && 'run pnpm format:test' }, () => {
  localBiome(source); // Fail, do not silently skip a requested real formatter smoke.
  for (const product of ['codex', 'claude'] as const) {
    const root = fixture();
    fs.symlinkSync(
      path.join(source, 'node_modules'),
      path.join(root, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    put(root, 'src/tracked.ts', raw);
    put(root, 'src/new space.ts', raw);
    put(root, 'src/byte-bound.ts', raw);
    put(root, 'docs/untouched.json', '{broken json');
    passes(launch(root, product));
    assert.equal(read(root, 'src/tracked.ts'), canonical);
    assert.equal(read(root, 'src/new space.ts'), canonical);
    assert.equal(read(root, 'src/byte-bound.ts'), raw);
    assert.equal(read(root, 'docs/untouched.json'), '{broken json');
    passes(call(root, { stop_hook_active: true }));
    put(root, 'src/broken.ts', 'export const = ;');
    const broken = call(root);
    assert.equal(broken.status, 2);
    assert.match(broken.stderr, /Biome formatting failed/);
    fs.unlinkSync(path.join(root, 'src/broken.ts'));
  }
});

test('real pinned Biome: check, repair, and idempotence', { skip: !real && 'run pnpm format:test' }, () => {
  const root = fixture();
  fs.symlinkSync(
    path.join(source, 'node_modules'),
    path.join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  const files = ['src/tracked.ts', 'test/case test.mts', 'tsconfig.json'];
  put(root, 'src/tracked.ts', raw);
  put(root, 'test/case test.mts', 'import x from "y"\nexport default x\n');
  put(root, 'tsconfig.json', '{"compilerOptions":{"strict":true}}');
  const before = snapshot(root, files);
  const check = manual(root, '--check');
  assert.equal(check.status, 1, check.stdout);
  assert.deepEqual(snapshot(root, files), before, 'check never writes');
  assert.equal(manual(root, '--write').status, 0);
  const formatted = snapshot(root, files);
  assert.equal(formatted['src/tracked.ts'], canonical);
  assert.equal(formatted['test/case test.mts'], "import x from 'y';\nexport default x;\n");
  assert.equal(manual(root, '--write').status, 0);
  assert.deepEqual(snapshot(root, files), formatted, 'second pass changes nothing');
  assert.equal(manual(root, '--check').status, 0);
});
