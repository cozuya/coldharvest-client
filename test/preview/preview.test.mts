import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspect } from '../../npm-preview/src/inspect.ts';
import { npmEnvironment, runNpm } from '../../scripts/package-contents.mts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-preview-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const privateMarker = 'PRIVATE_FIXTURE_MUST_NOT_APPEAR';

function put(directory: string, name: string, value: string | Buffer): void {
  const file = path.join(directory, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

function fixture(): string {
  const directory = fs.mkdtempSync(path.join(scratch, 'export with spaces-'));
  const summary = JSON.stringify({
    problemNo: 17,
    title: 'Synthetic problem',
    status: 'completed',
    scientificOutcome: 'no_candidate',
    stages: [{ role: 'solve', state: 'completed', identity: { token: privateMarker }, failure: privateMarker }],
    prompt: privateMarker,
  });
  put(directory, 'run-summary.json', summary);
  put(directory, 'evidence/sample.txt', privateMarker);
  put(directory, 'SHA256SUMS', `${hash(summary)}  run-summary.json\n${hash(privateMarker)}  evidence/sample.txt\n`);
  return directory;
}

function cli(args: string[], entry = path.join(root, 'npm-preview/dist/cli.js')) {
  return spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, NO_COLOR: '1', TERM: 'dumb' },
  });
}

test('CLI displays only recorded summary fields, checks all bytes and never modifies the export', () => {
  const directory = fixture();
  const before = fs.readFileSync(path.join(directory, 'run-summary.json'));
  const result = cli(['inspect', directory]);
  assert.equal(result.status, 0, result.stderr);
  for (const value of [
    'Problem: 17',
    'Synthetic problem',
    'Run status: completed',
    'no_candidate',
    'solve: completed',
    '2/2',
  ])
    assert.ok(result.stdout.includes(value), result.stdout);
  assert.ok(!result.stdout.includes(privateMarker));
  assert.deepEqual(fs.readFileSync(path.join(directory, 'run-summary.json')), before);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['SHA256SUMS', 'evidence', 'run-summary.json']);
  put(directory, 'evidence/sample.txt', 'changed');
  const modified = cli(['inspect', directory]);
  assert.equal(modified.status, 1);
  assert.match(modified.stdout, /MISMATCH: "evidence\/sample.txt"/);
  fs.unlinkSync(path.join(directory, 'evidence/sample.txt'));
  assert.equal(cli(['inspect', directory]).status, 1);
  assert.match(cli(['inspect', directory]).stdout, /MISSING:/);
});

test('help, version, usage, absent/malformed metadata and invalid directories have meaningful exits', () => {
  assert.match(cli(['--help']).stdout, /inspect <directory>/);
  assert.equal(cli(['--version']).stdout, '0.1.0-alpha.0\n');
  for (const args of [['inspect'], ['inspect', '.', 'extra'], ['login'], ['inspect', '--help']])
    assert.equal(cli(args).status, 2);
  assert.equal(cli(['inspect', path.join(scratch, 'absent')]).status, 2);
  const directory = fixture();
  put(directory, 'SHA256SUMS', `${hash(privateMarker)}  evidence/sample.txt\n`);
  fs.unlinkSync(path.join(directory, 'run-summary.json'));
  assert.equal(cli(['inspect', directory]).status, 0);
  assert.match(cli(['inspect', directory]).stdout, /summary unavailable/);
  for (const data of [
    '{bad',
    'null',
    '[]',
    '{"problemNo":-1}',
    '{"stages":[null]}',
    '{"status":{}}',
    '{"stages":[{"role":false}]}',
    'x'.repeat(1024 * 1024 + 1),
  ]) {
    put(directory, 'run-summary.json', data);
    assert.equal(cli(['inspect', directory]).status, 2);
    assert.match(cli(['inspect', directory]).stdout, /1\/1 listed files matched/);
  }
  fs.unlinkSync(path.join(directory, 'SHA256SUMS'));
  assert.equal(cli(['inspect', directory]).status, 2);
});

test('manifest parser supports portable checksum output and rejects malformed or escaping paths', () => {
  const directory = fixture();
  put(directory, 'space name.txt', 'synthetic');
  put(directory, 'SHA256SUMS', `${hash('synthetic').toUpperCase()} *./space name.txt\r\n`);
  assert.equal(inspect(directory).exitCode, 0);
  for (const name of [
    '../outside',
    '/etc/passwd',
    'C:/secret',
    'C:\\secret',
    '\\\\server\\share',
    'a/../../secret',
    'evidence/link:stream',
    'a//b',
    'a/./b',
    'NUL',
    'con.txt',
    'x/COM1',
    'name.',
    'name ',
    '././run-summary.json',
    'a\u001b[31m',
    'a\u202eb',
  ]) {
    put(directory, 'SHA256SUMS', `${hash('')}  ${name}\n`);
    assert.equal(inspect(directory).exitCode, 2, JSON.stringify(name));
  }
  for (const contents of [
    '',
    '\n',
    'garbage\n',
    `${'a'.repeat(63)}  x\n`,
    `${hash('')}  a\n${hash('')}  ./a\n`,
    `${hash('')}  x\n\n`,
    'x'.repeat(1024 * 1024 + 1),
  ]) {
    put(directory, 'SHA256SUMS', contents);
    assert.equal(inspect(directory).exitCode, 2);
  }
});

test('summary control characters are escaped; arbitrary objects are never rendered', () => {
  const directory = fixture();
  put(directory, 'run-summary.json', JSON.stringify({ title: '\u001b[2Jforged\nline\u202e', extra: privateMarker }));
  put(directory, 'SHA256SUMS', `${hash(privateMarker)}  evidence/sample.txt`);
  const result = cli(['inspect', directory]);
  assert.equal(result.status, 0);
  assert.ok(!result.stdout.includes('\u001b'));
  assert.ok(!result.stdout.includes('\u202e'));
  assert.ok(!result.stdout.includes(privateMarker));
  assert.match(result.stdout, /\\u\{1b\}/);
  assert.match(result.stdout, /Problem: not recorded/);
});

test('interactive terminal uses Clack without revealing private fields', (t) => {
  if (process.platform !== 'linux' || spawnSync('script', ['--version']).status !== 0) {
    t.skip('Requires util-linux script');
    return;
  }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const directory = fixture();
  const command =
    'stty cols 100 rows 40 && ' +
    [process.execPath, path.join(root, 'npm-preview/dist/cli.js'), 'inspect', directory].map(quote).join(' ');
  const result = spawnSync('script', ['-qefc', command, '/dev/null'], {
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: process.env.PATH, TERM: 'xterm', NO_COLOR: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Export inspection/);
  assert.match(result.stdout, /Integrity check passed/);
  assert.match(result.stdout, /solve: completed/);
  assert.ok(!result.stdout.includes(privateMarker));
  const narrow = spawnSync('script', ['-qefc', command.replace('cols 100', 'cols 20'), '/dev/null'], {
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: process.env.PATH, TERM: 'xterm', NO_COLOR: '1' },
  });
  assert.equal(narrow.status, 0, narrow.stderr);
  assert.match(narrow.stdout, /solve: completed/);
  assert.ok(!narrow.stdout.includes('Export inspection'));
});

test('symlinks, parent symlinks, hard links, directories and special files cannot be inspected', (t) => {
  const directory = fixture();
  const outside = path.join(scratch, 'outside');
  put(scratch, 'outside', privateMarker);
  try {
    fs.symlinkSync(outside, path.join(directory, 'link'));
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Windows symlink privileges unavailable');
      return;
    }
    throw error;
  }
  fs.symlinkSync(scratch, path.join(directory, 'parent'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.linkSync(outside, path.join(directory, 'hardlink'));
  for (const name of ['link', 'parent/outside', 'hardlink', 'evidence']) {
    put(directory, 'SHA256SUMS', `${hash(privateMarker)}  ${name}\n`);
    const result = cli(['inspect', directory]);
    assert.equal(result.status, 1, name);
    assert.match(result.stdout, /UNSAFE OR UNREADABLE/);
    assert.ok(!result.stdout.includes(privateMarker));
  }
  const rootLink = path.join(scratch, 'root-link');
  fs.symlinkSync(directory, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(cli(['inspect', rootLink]).status, 2);
  fs.unlinkSync(path.join(directory, 'run-summary.json'));
  fs.symlinkSync(outside, path.join(directory, 'run-summary.json'));
  assert.equal(cli(['inspect', directory]).status, 2);
  fs.unlinkSync(path.join(directory, 'SHA256SUMS'));
  fs.symlinkSync(outside, path.join(directory, 'SHA256SUMS'));
  assert.equal(cli(['inspect', directory]).status, 2);
  if (process.platform !== 'win32') {
    const fifo = path.join(directory, 'pipe');
    const made = spawnSync('mkfifo', [fifo]);
    assert.equal(made.status, 0);
    fs.unlinkSync(path.join(directory, 'SHA256SUMS'));
    put(directory, 'SHA256SUMS', `${hash('')}  pipe\n`);
    assert.equal(inspect(directory).files[0]?.status, 'unsafe or unreadable');
  }
});

test('exact public tarball installs and launches in a disposable prefix without development artifacts', () => {
  const preview = path.join(root, 'npm-preview');
  const userConfig = path.join(scratch, 'empty.npmrc');
  put(scratch, 'empty.npmrc', '');
  const env = { ...npmEnvironment(), NPM_CONFIG_USERCONFIG: userConfig };
  const [packed] = JSON.parse(
    runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', scratch], { cwd: preview, env })
  ) as { filename: string; files: { path: string }[] }[];
  assert.ok(packed);
  const expected = ['LICENSE', 'README.md', 'dist/cli.js', 'dist/inspect.js', 'dist/ui.js', 'package.json'];
  assert.deepEqual(packed.files.map((file) => file.path).sort(), expected);
  const tarball = path.join(scratch, packed.filename);
  const listing = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  assert.deepEqual(listing.stdout.trim().split('\n').sort(), expected.map((file) => `package/${file}`).sort());
  const prefix = path.join(scratch, 'prefix');
  runNpm(
    [
      'install',
      '--global',
      '--prefix',
      prefix,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--registry=https://registry.npmjs.org/',
      tarball,
    ],
    { cwd: scratch, env }
  );
  const installed = path.join(
    prefix,
    process.platform === 'win32' ? 'node_modules/coldharvest' : 'lib/node_modules/coldharvest'
  );
  for (const file of expected)
    assert.deepEqual(fs.readFileSync(path.join(installed, file)), fs.readFileSync(path.join(preview, file)), file);
  const pkg = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.bin, { coldharvest: 'dist/cli.js' });
  assert.deepEqual(pkg.dependencies, { '@clack/prompts': '1.8.1' });
  assert.equal(pkg.scripts, undefined);
  assert.equal(pkg.publishConfig.tag, 'next');
  const entry = path.join(installed, 'dist/cli.js');
  assert.equal(cli(['--version'], entry).stdout, '0.1.0-alpha.0\n');
  assert.equal(cli(['--help'], entry).status, 0);
  const directory = fixture();
  assert.equal(cli(['inspect', directory], entry).status, 0);
  put(directory, 'evidence/sample.txt', 'changed');
  assert.equal(cli(['inspect', directory], entry).status, 1);
  fs.unlinkSync(path.join(directory, 'evidence/sample.txt'));
  assert.equal(cli(['inspect', directory], entry).status, 1);
  put(directory, 'SHA256SUMS', 'malformed');
  assert.equal(cli(['inspect', directory], entry).status, 2);
  if (process.platform !== 'win32') {
    const launch = spawnSync(path.join(prefix, 'bin/coldharvest'), ['--version'], { encoding: 'utf8' });
    assert.equal(launch.status, 0, launch.stderr);
    assert.equal(launch.stdout, '0.1.0-alpha.0\n');
    assert.ok(!fs.existsSync(path.join(prefix, 'bin/ch')));
  }
});
