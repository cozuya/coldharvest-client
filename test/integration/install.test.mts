// Packed-install integration tests (issue #2 B02). Every install goes into a disposable npm prefix
// under the OS temporary directory; the owner's real global installation is never touched.
// Requires the installed npm CLI and access to the npm registry or cache for runtime dependencies.
import { fixtureToolchain } from '../helpers/toolchain.mts';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { ROOT } from '../../scripts/build.mts';
import { installLayout, verifyInstall } from '../../scripts/install-local.mts';
import { packLocal, retainPacked, type PackedClient } from '../../scripts/pack-local.mts';
import { npmEnvironment, runNpm, isRuntimePath } from '../../scripts/package-contents.mts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-install-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const tools = fixtureToolchain(tmp);
// A separate working directory outside the source checkout for every installed-command run.
const elsewhere = path.join(tmp, 'somewhere else');
fs.mkdirSync(elsewhere);
let packed: PackedClient;
let count = 0;

before(() => {
  packed = tools.withPath(() => packLocal(path.join(tmp, 'pack')));
});

function prefix() {
  count++;
  return installLayout(tools.prefix());
}
function searchPath(...dirs: string[]) {
  return tools.searchPath(...dirs);
}
function env(pathValue: string): NodeJS.ProcessEnv {
  return { ...npmEnvironment(), PATH: pathValue };
}
function npmInstall(layout: ReturnType<typeof installLayout>, pathValue: string, extra: string[] = []) {
  runNpm(
    [
      'install',
      '--global',
      '--prefix',
      layout.prefix,
      '--no-audit',
      '--no-fund',
      '--prefer-offline',
      ...extra,
      packed.tarball,
    ],
    { cwd: elsewhere, env: env(pathValue) }
  );
}
function cli(command: string, args: string[], pathValue: string): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    cwd: elsewhere,
    env: {
      ...env(pathValue),
      HOME: tmp,
      XDG_CONFIG_HOME: path.join(tmp, 'config'),
      XDG_STATE_HOME: path.join(tmp, 'state'),
      NODE_OPTIONS: `--import ${JSON.stringify(path.join(ROOT, 'test/helpers/network-guard.mjs'))}`,
    },
    encoding: 'utf8',
    timeout: 30000,
  });
}
function installLocal(layout: ReturnType<typeof installLayout>, pathValue: string) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts/install-local.mts'), '--prefix', layout.prefix], {
    cwd: elsewhere,
    env: env(pathValue),
    encoding: 'utf8',
    timeout: 5 * 60 * 1000,
  });
}
function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? [full, ...walk(full)] : [full];
  });
}

test('pack:local produces an allowlisted, private LOCAL DEVELOPMENT tarball', () => {
  assert.equal(packed.sha256, crypto.createHash('sha256').update(fs.readFileSync(packed.tarball)).digest('hex'));
  assert(packed.files.includes('dist/cli.js') && packed.files.includes('dist/profile.js'));
  for (const file of packed.files) assert(isRuntimePath(file), file);
  const listing = spawnSync('tar', ['-tvzf', packed.tarball], { encoding: 'utf8' }).stdout;
  assert.match(listing, /^-rwxr-xr-x .* package\/dist\/cli\.js$/m, 'the bin entry is executable inside the tarball');
});

test('install:local installs the exact tarball; ch and coldharvest run from anywhere without dev tooling', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  const result = installLocal(layout, pathValue);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Installed ColdHarvest 0\.0\.0-dev\.0 \(LOCAL DEVELOPMENT\) from the local tarball/);
  assert.match(result.stdout, /^Artifact: "?.+\.tgz"?$/m, 'quoted when the checkout path needs it');
  assert.match(result.stdout, /^SHA-256: {2}[0-9a-f]{64}$/m);
  assert.match(result.stdout, /^Shortcut: `ch` is ready/m);

  const version = cli('ch', ['--version'], pathValue);
  assert.equal(version.stdout.trim(), packed.version, version.stderr);
  const help = cli('coldharvest', ['--help'], pathValue);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /LOCAL DEVELOPMENT/);
  assert.doesNotMatch(help.stdout, /\bseed\b/);
  assert.match(
    help.stdout,
    /^ {2}resume \[--now\] \[--slot N\]\n +Continue the latest invocation in the named or default slot\.$/m
  );
  assert.match(help.stdout, /^ {2}sync \[--path <directory> \[--attempt <ID>\]\] \[--relocate\]$/m);
  assert.match(
    help.stdout,
    /^ {2}verify \[CH-number, attempt ID or prefix\] \[--formalizer openai\|anthropic\] \[--yes\]$/m
  );
  assert.equal(cli('coldharvest', ['verify', 'CH-40', '--yes'], pathValue).status, 3);
  assert.equal(cli('coldharvest', ['resume', '--path', '.'], pathValue).status, 2);
  assert.equal(cli('coldharvest', ['resume', 'old-id'], pathValue).status, 2);
  assert.equal(cli('coldharvest', ['seed', '5'], pathValue).status, 3, 'signed-out admin entry is rejected offline');
  // `ch` is ready on this PATH, so instructions name it even when invoked canonically.
  assert.match(help.stdout, /^ {2}ch \[command\]$/m);
  assert.match(cli('coldharvest', [], pathValue).stdout, /Run `ch login` to begin\./);
  assert.match(cli('ch', [], pathValue).stdout, /Run `ch login` to begin\./);

  // The installed artifact is self-contained: no development tooling, no links back to the checkout.
  for (const file of [
    'src',
    'test',
    'biome.json',
    '.claude',
    '.codex',
    '.vscode',
    'scripts/format.mts',
    'scripts/native-smoke.mts',
    'scripts/api-smoke.mts',
  ]) {
    assert.equal(fs.existsSync(path.join(layout.packageDir, file)), false, file);
  }
  // The Markdown parser has production dependencies under @types (including hast).
  for (const dev of ['@biomejs/biome', 'typescript', '@types/node', '@types/tar-stream']) {
    assert.equal(fs.existsSync(path.join(layout.packageDir, 'node_modules', dev)), false, dev);
  }
  const checkout = fs.realpathSync(ROOT);
  for (const file of walk(layout.packageDir)) {
    assert.equal(
      fs.realpathSync(file).startsWith(`${checkout}${path.sep}`),
      false,
      `${file} resolves into the checkout`
    );
  }
  const entry = path.join(layout.packageDir, 'dist', 'cli.js');
  assert.equal(fs.readFileSync(entry, 'utf8').split('\n')[0], '#!/usr/bin/env node');
  assert.notEqual(fs.statSync(entry).mode & 0o111, 0);
  // Resolve from the installed package, outside the source checkout, without its devDependencies.
  const contract = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import {researchContractRevision,researchOperations} from '@coldharvest/contracts/go-v1'; console.log(researchContractRevision,Object.keys(researchOperations).length);",
    ],
    { cwd: layout.packageDir, env: env(pathValue), encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(contract.status, 0, contract.stderr);
  assert.equal(contract.stdout.trim(), 'go-v1.10 34');
  const nativeModules = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict';
       import {SubscriptionExecutor} from './dist/providers/subscription.js';
       import {outputSchema} from './dist/providers/types.js';
       import {NativeProcess} from './dist/providers/process.js';
       import {stagePublicationPackage} from './dist/launch/publish/package.js';
       import {validatePublicationPackage} from './dist/launch/publish/validation.js';
       import {connectPublicationGitHub} from './dist/launch/publish/github.js';
       import {publicationEmail} from './dist/launch/publish/outreach.js';
       import {runPublication} from './dist/launch/publish/workflow.js';
       import {promptPublicationSlug} from './dist/ui/publication.js';
       assert.equal(typeof connectPublicationGitHub, 'function');
       assert.equal(typeof publicationEmail, 'function');
       assert.equal(typeof runPublication, 'function');
       assert.equal(typeof promptPublicationSlug, 'function');
       assert.equal(typeof validatePublicationPackage, 'function');
       assert.equal(typeof stagePublicationPackage, 'function');
       await assert.rejects(import('./dist/providers/byok.js'), {code:'ERR_MODULE_NOT_FOUND'});
       console.log(typeof SubscriptionExecutor.prototype.dispatch, outputSchema('scout').properties.result.properties.kind.enum[0]);
       const native = new NativeProcess({binary:process.execPath, args:['-e','console.log("installed supervisor")'],
         cwd:process.cwd(), env:{}, signal:new AbortController().signal, timeoutMs:5000});
       native.end(); await native.done;
       assert.equal(native.failure,null); assert.equal(native.exitCode,0);
       console.log(native.stdout.trim());`,
    ],
    { cwd: layout.packageDir, env: env(pathValue), encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(nativeModules.status, 0, nativeModules.stderr);
  assert.equal(nativeModules.stdout.trim(), 'function scout\ninstalled supervisor');
});

test('repeated installs update the same install and keep the owned shortcut', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  assert.equal(installLocal(layout, pathValue).status, 0);
  const second = installLocal(layout, pathValue);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^Updated ColdHarvest/m);
  assert.match(second.stdout, /^Shortcut: `ch` is ready/m);
  assert.equal(cli('ch', ['--version'], pathValue).stdout.trim(), packed.version);
});

test('a foreign ch in the npm bin directory is never replaced or removed', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  const foreign = path.join(layout.binDir, 'ch');
  fs.writeFileSync(foreign, '#!/bin/sh\necho foreign\n', { mode: 0o755 });
  npmInstall(layout, pathValue);
  assert.equal(fs.readFileSync(foreign, 'utf8'), '#!/bin/sh\necho foreign\n');
  assert.equal(cli('coldharvest', ['--version'], pathValue).stdout.trim(), packed.version);
  assert.match(
    cli('coldharvest', [], pathValue).stdout,
    /Run `coldharvest login` to begin\./,
    'never point at a foreign ch'
  );
  assert.match(
    cli('coldharvest', ['alias', 'status'], pathValue).stdout,
    /belongs to another program; it was left unchanged/
  );
  const install = cli('coldharvest', ['alias', 'install'], pathValue);
  assert.equal(install.status, 0);
  assert.match(install.stdout, /belongs to another program; it was left unchanged\. Use `coldharvest`/);
  assert.match(cli('coldharvest', ['alias', 'remove'], pathValue).stdout, /nothing was removed/);
  assert.equal(fs.readFileSync(foreign, 'utf8'), '#!/bin/sh\necho foreign\n');
});

test('a dangling foreign ch symlink is preserved', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  const link = path.join(layout.binDir, 'ch');
  fs.symlinkSync(path.join(tmp, 'missing-program'), link);
  npmInstall(layout, pathValue);
  assert.equal(fs.readlinkSync(link), path.join(tmp, 'missing-program'));
  assert.match(cli('coldharvest', ['alias', 'status'], pathValue).stdout, /belongs to another program/);
  assert.match(cli('coldharvest', ['alias', 'install'], pathValue).stdout, /belongs to another program/);
  assert.equal(fs.readlinkSync(link), path.join(tmp, 'missing-program'));
});

test('another ch earlier on PATH is never executed or shadowed', () => {
  const layout = prefix();
  const other = path.join(tmp, `other bin ${count}`);
  const marker = path.join(tmp, `executed ${count}`);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'ch'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const pathValue = searchPath(other, layout.binDir);
  npmInstall(layout, pathValue);
  assert.equal(fs.existsSync(path.join(layout.binDir, 'ch')), false);
  assert.match(cli('coldharvest', ['alias', 'status'], pathValue).stdout, /Another `ch` .* comes first on PATH/);
  assert.match(cli('coldharvest', ['alias', 'install'], pathValue).stdout, /comes first on PATH/);
  assert.equal(fs.existsSync(path.join(layout.binDir, 'ch')), false);
  assert.equal(fs.existsSync(marker), false, 'the other ch must never be executed');
});

test('an npm install runs no script; its first command adds ch once, and alias remove keeps it away', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  npmInstall(layout, pathValue);
  const shortcut = path.join(layout.binDir, 'ch');
  assert.equal(fs.existsSync(shortcut), false, 'npm installs no ch and runs no install script');
  assert.equal(cli('coldharvest', ['--version'], pathValue).stdout.trim(), packed.version);
  assert.equal(fs.existsSync(shortcut), false, 'a version query changes nothing');
  const first = cli('coldharvest', ['--help'], pathValue);
  assert.equal(first.status, 0, first.stderr);
  assert.match(
    first.stderr,
    /^Added the short name `ch` for `coldharvest`\. `coldharvest alias remove` takes it away\.$/m
  );
  assert.equal(cli('ch', ['--version'], pathValue).stdout.trim(), packed.version);
  assert.doesNotMatch(cli('ch', ['--help'], pathValue).stderr, /Added the short name/, 'said once');
  assert.match(cli('coldharvest', ['alias', 'remove'], pathValue).stdout, /Removed ColdHarvest’s ch shortcut/);
  assert.equal(cli('coldharvest', ['--help'], pathValue).status, 0);
  assert.equal(fs.existsSync(shortcut), false, 'a removed shortcut is not added again');
  // An update (a reinstall) keeps that choice.
  npmInstall(layout, pathValue);
  assert.equal(cli('coldharvest', ['--help'], pathValue).status, 0);
  assert.equal(fs.existsSync(shortcut), false);
});

test('with install scripts disabled the canonical command works and alias install adds ch', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  npmInstall(layout, pathValue, ['--ignore-scripts']);
  assert.equal(fs.existsSync(path.join(layout.binDir, 'ch')), false);
  assert.equal(cli('coldharvest', ['--version'], pathValue).stdout.trim(), packed.version);
  assert.match(cli('coldharvest', ['alias', 'status'], pathValue).stdout, /No ch shortcut is installed/);
  const install = cli('coldharvest', ['alias', 'install'], pathValue);
  assert.equal(install.status, 0, install.stdout);
  assert.equal(cli('ch', ['--version'], pathValue).stdout.trim(), packed.version);
});

test('a shortcut outside PATH is reported, not claimed usable', () => {
  const layout = prefix();
  const pathValue = searchPath(); // The npm bin directory is deliberately absent.
  npmInstall(layout, pathValue);
  // 0.1.25: no install script; the first command adds the link, and claims nothing it cannot find by name.
  const first = cli(layout.canonical, ['--help'], pathValue);
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stderr, /Added the short name/);
  const status = cli(layout.canonical, ['alias', 'status'], pathValue);
  const guidance = `is not on PATH, so neither \`ch\` nor \`coldharvest\` can be found by name. Add that directory to PATH, or run ${JSON.stringify(layout.canonical)} directly.`;
  assert(status.stdout.includes(guidance), status.stdout);
  assert.doesNotMatch(
    status.stdout,
    /Use `coldharvest`/,
    'coldharvest is in the same directory and not on PATH either'
  );
  assert(cli(layout.canonical, ['alias', 'install'], pathValue).stdout.includes(guidance));
});

test('cleanup removes only owned files and never research or settings', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  assert.equal(installLocal(layout, pathValue).status, 0);
  const research = path.join(tmp, `research ${count}`);
  fs.mkdirSync(research);
  fs.writeFileSync(path.join(research, 'HANDOFF.md'), 'keep me\n');
  const removed = cli('coldharvest', ['alias', 'remove'], pathValue);
  assert.match(removed.stdout, /Removed ColdHarvest’s ch shortcut/);
  assert.equal(fs.existsSync(path.join(layout.binDir, 'ch')), false);
  runNpm(['uninstall', '--global', '--prefix', layout.prefix, 'coldharvest'], { cwd: elsewhere, env: env(pathValue) });
  assert.equal(fs.existsSync(layout.packageDir), false);
  assert.equal(fs.existsSync(layout.canonical), false);
  assert.equal(fs.readFileSync(path.join(research, 'HANDOFF.md'), 'utf8'), 'keep me\n');
});

test('install:local refuses to replace a different coldharvest package or command', () => {
  const layout = prefix();
  const pathValue = searchPath(layout.binDir);
  fs.mkdirSync(layout.packageDir, { recursive: true });
  const foreignManifest = JSON.stringify({ name: 'coldharvest', version: '1.2.3' });
  fs.writeFileSync(path.join(layout.packageDir, 'package.json'), foreignManifest);
  const refused = installLocal(layout, pathValue);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /A different coldharvest package is installed .* refusing to replace it/);
  assert.equal(fs.readFileSync(path.join(layout.packageDir, 'package.json'), 'utf8'), foreignManifest);

  const other = prefix();
  fs.writeFileSync(other.canonical, '#!/bin/sh\necho other\n', { mode: 0o755 });
  const command = installLocal(other, searchPath(other.binDir));
  assert.equal(command.status, 1);
  assert.match(command.stderr, /belongs to another program; refusing to replace it/);
  assert.equal(fs.readFileSync(other.canonical, 'utf8'), '#!/bin/sh\necho other\n');
  assert.equal(fs.existsSync(other.packageDir), false);
});

test('install:local honors the user npm prefix setting and reports PATH problems truthfully', () => {
  const layout = prefix();
  // No --prefix: npm's own configuration chooses the global prefix. pnpm-injected variables are ignored.
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts/install-local.mts')], {
    cwd: elsewhere,
    env: {
      ...npmEnvironment(),
      NPM_CONFIG_PREFIX: layout.prefix,
      npm_config_user_agent: 'pnpm/11.25.0 npm/? node/v24.12.0 linux x64',
      npm_lifecycle_event: 'install:local',
      npm_package_name: 'coldharvest',
      PATH: searchPath(), // npm's bin directory is deliberately not on PATH
    },
    encoding: 'utf8',
    timeout: 5 * 60 * 1000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(layout.packageDir, 'package.json')), true, 'installed under NPM_CONFIG_PREFIX');
  assert.match(result.stdout, /^Shortcut: .* is not on PATH/m);
  assert(
    result.stdout.includes(
      `Next: add ${JSON.stringify(layout.binDir)} to PATH, or run ${JSON.stringify(layout.canonical)} directly.`
    ),
    'paths with spaces are shown quoted'
  );
});

test('the installed package must match the packed bytes exactly', () => {
  const layout = prefix();
  npmInstall(layout, searchPath(layout.binDir), ['--ignore-scripts']);
  verifyInstall(layout, packed);
  const entry = path.join(layout.packageDir, 'dist', 'app.js');
  const original = fs.readFileSync(entry);
  fs.writeFileSync(entry, `${original}\n// stale\n`);
  assert.throws(() => verifyInstall(layout, packed), /not the tarball that was just packed:\nchanged dist\/app\.js/);
  fs.writeFileSync(entry, original);
  fs.writeFileSync(path.join(layout.packageDir, 'dist', 'leftover.js'), '');
  assert.throws(() => verifyInstall(layout, packed), /unexpected dist\/leftover\.js/);
});

test('a tarball that fails verification is removed from the artifact path', () => {
  const destination = path.join(tmp, 'rejected pack');
  assert.throws(
    () =>
      packLocal(destination, ROOT, {
        verify: () => {
          throw new Error('The packed CLI entry has no Node shebang.');
        },
      }),
    /no Node shebang\. The tarball was removed\./
  );
  assert.deepEqual(fs.readdirSync(destination), []);
});

test('qualified installer verifies the retained receipt and installs those exact bytes without repacking', () => {
  const layout = prefix();
  const saved = path.join(tmp, 'qualified-package');
  const receipt = retainPacked(packed, saved);
  assert.throws(() => retainPacked(packed, saved));
  const retained = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.deepEqual(fs.readFileSync(retained.tarball), fs.readFileSync(packed.tarball));
  const hash = crypto.createHash('sha256').update(fs.readFileSync(receipt)).digest('hex');
  const command = [
    path.join(ROOT, 'scripts/install-qualified.mts'),
    '--receipt',
    receipt,
    '--receipt-sha256',
    hash,
    '--prefix',
    layout.prefix,
  ];
  const options = { cwd: elsewhere, env: env(searchPath(layout.binDir)), encoding: 'utf8' as const, timeout: 120000 };
  const accepted = spawnSync(process.execPath, command, options);
  assert.equal(accepted.status, 0, accepted.stderr);
  verifyInstall(layout, packed);
  const before = fs.readFileSync(layout.canonical);
  fs.appendFileSync(receipt, '\n');
  const rejected = spawnSync(process.execPath, command, options);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /receipt does not match the approved SHA-256/);
  assert.deepEqual(fs.readFileSync(layout.canonical), before);
  const missing = spawnSync(process.execPath, command.slice(0, 3), options);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Usage: node scripts\/install-qualified.mts/);
});

test('cache-only packed installs work when the running Node has an incompatible ch beside it', () => {
  // Populate the caller's effective cache just as normal installs do; the child must use it
  // with --offline even though its installed CLI receives an isolated HOME.
  const seed = prefix();
  npmInstall(seed, searchPath(seed.binDir));
  const ambient = path.join(tmp, 'ambient Node');
  fs.mkdirSync(ambient);
  const node = path.join(ambient, 'node');
  fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(node, 0o700);
  fs.symlinkSync(tools.npm!, path.join(ambient, 'npm'));
  const alien = path.join(ambient, 'ch');
  const bytes = '#!/bin/sh\nexit 37\n';
  fs.writeFileSync(alien, bytes, { mode: 0o700 });
  const stat = fs.statSync(alien);
  const script = path.join(tmp, 'isolated-install.mjs');
  fs.writeFileSync(
    script,
    `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixtureToolchain } from ${JSON.stringify(new URL('../helpers/toolchain.mts', import.meta.url).href)};
import { runNpm } from ${JSON.stringify(new URL('../../scripts/package-contents.mts', import.meta.url).href)};
import { installLayout, verifyInstall } from ${JSON.stringify(new URL('../../scripts/install-local.mts', import.meta.url).href)};
const tools = fixtureToolchain(${JSON.stringify(tmp)}, {pnpm:${JSON.stringify(tools.pnpm)}});
assert.equal(process.execPath, ${JSON.stringify(node)});
const layout = installLayout(tools.prefix());
const npmEnv = tools.environment({}, layout.binDir);
const env = tools.environment({HOME:${JSON.stringify(tmp)},XDG_CONFIG_HOME:${JSON.stringify(path.join(tmp, 'config'))}}, layout.binDir);
const packed = ${JSON.stringify(packed)};
runNpm(['install','--global','--prefix',layout.prefix,'--no-audit','--no-fund','--offline',packed.tarball], {cwd:${JSON.stringify(elsewhere)},env:npmEnv});
tools.withPath(() => verifyInstall(layout, packed));
// 0.1.25: the first command adds ch (npm runs no install script of ours).
assert.match(spawnSync('coldharvest',['--help'],{env,encoding:'utf8'}).stderr, /Added the short name \`ch\`/);
for(const name of ['ch','coldharvest']) {
 const result=spawnSync(name,['--version'],{env,encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);assert.equal(result.stdout.trim(),packed.version);
}
assert.match(spawnSync('coldharvest',['alias','status'],{env,encoding:'utf8'}).stdout, /ready/);
runNpm(['uninstall','--global','--prefix',layout.prefix,'coldharvest'],{cwd:${JSON.stringify(elsewhere)},env:npmEnv});
assert.equal(fs.existsSync(layout.canonical),false);
tools.close();
assert.equal(fs.existsSync(tools.root),false);
console.log('isolated packed install passed');
`
  );
  const result = spawnSync(node, [script], {
    cwd: elsewhere,
    env: { ...npmEnvironment(), PATH: ambient },
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'isolated packed install passed');
  assert.equal(fs.readFileSync(alien, 'utf8'), bytes);
  assert.equal(fs.statSync(alien).ino, stat.ino);
  assert.equal(fs.statSync(alien).mode, stat.mode);
});
