import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { inspect } from 'node:util';
import { test } from 'node:test';
import {
  captureEvidence,
  evidenceView,
  headIdentity,
  DEFAULT_BYTES,
  DEFAULT_LINES,
  type EvidenceKind,
  redact,
} from '../scripts/evidence.mts';
const source = { head: 'a'.repeat(40), headTree: 'b'.repeat(40), dirty: true };
function fixture(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, input: path.join(root, 'input') };
}
function bounded(view: string) {
  assert.ok(Buffer.byteLength(view) <= DEFAULT_BYTES);
  assert.ok(view.trimEnd().split('\n').length <= DEFAULT_LINES);
  assert.ok(!view.includes('\ufffd'));
}
test('selected GitHub fields retain exact raw bytes, private modes and recorded source', async (t) => {
  const { root, input } = fixture(t);
  const bytes = Buffer.from(
    JSON.stringify({
      number: 22,
      title: 'Hi',
      state: 'open',
      html_url: 'https://github.com/o/r/issues/22',
      secret: 'never-display',
      body: 'unselected'.repeat(10000),
    }) + '\n'
  );
  fs.writeFileSync(input, bytes);
  const r = await captureEvidence(input, { directory: root, kind: 'github', source, exitCode: 0 });
  assert.deepEqual(fs.readFileSync(r.raw), bytes);
  assert.equal(r.rawSha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(r.source, source);
  assert.equal(r.capture, 'complete');
  assert.equal(r.selection, 'complete');
  assert.equal(fs.statSync(path.dirname(r.raw)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(r.raw).mode & 0o777, 0o600);
  assert.equal(fs.statSync(r.receipt).mode & 0o777, 0o600);
  const view = evidenceView(r);
  bounded(view);
  assert.match(view, /22/);
  assert.ok(!view.includes('never-display'));
  assert.ok(!view.includes('unselected'));
  assert.deepEqual(JSON.parse(fs.readFileSync(r.receipt, 'utf8')), r);
});
test('large review, diff and test logs have bounded marked UTF-8 views and lossless raw diagnostics', async (t) => {
  const { root, input } = fixture(t);
  const bytes = Buffer.from(('test 😊 '.repeat(1000) + '\n').repeat(500));
  fs.writeFileSync(input, bytes);
  for (const kind of ['review', 'diff', 'tests'] as EvidenceKind[]) {
    const r = await captureEvidence(input, { directory: root, kind, source, exitCode: 1 });
    const view = evidenceView(r);
    bounded(view);
    assert.match(view, /TRUNCATED VIEW/);
    assert.match(view, /command-failed/);
    assert.deepEqual(fs.readFileSync(r.raw), bytes);
  }
});
test('API failure, missing fields, malformed JSON and unknown exit never imply command success', async (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(input, '{"message":"denied","status":403}');
  let r = await captureEvidence(input, { directory: root, kind: 'github', source, exitCode: 1 });
  assert.equal(r.selection, 'missing-fields');
  assert.match(evidenceView(r), /MISSING/);
  assert.ok(r.problems.includes('command-failed'));
  fs.writeFileSync(input, '{"token":"do-not-echo-malformed');
  r = await captureEvidence(input, { directory: root, kind: 'github', source });
  assert.equal(r.selection, 'unavailable');
  assert.ok(r.problems.includes('malformed-json'));
  assert.ok(r.problems.includes('command-exit-unknown'));
  assert.ok(!evidenceView(r).includes('do-not-echo'));
  fs.rmSync(input);
  r = await captureEvidence(input, { directory: root, kind: 'github', source, exitCode: 0 });
  assert.equal(r.capture, 'incomplete');
  assert.ok(r.problems.includes('input-missing'));
});
test('JSON pointers handle escaped keys, redact sensitive fields and require child selection', async (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(
    input,
    JSON.stringify({
      'a/b': { '~key': 'valid' },
      token: { value: 'hidden' },
      data: { password: 'hidden' },
      title: 'Bearer abc-secret\u001b[31m',
      long: '😊'.repeat(10000),
    })
  );
  const r = await captureEvidence(input, {
    directory: root,
    kind: 'json',
    source,
    exitCode: 0,
    fields: ['/a~1b/~0key', '/token', '/data', '/title', '/long'],
  });
  const view = evidenceView(r);
  bounded(view);
  assert.match(view, /valid/);
  assert.match(view, /REDACTED/);
  assert.match(view, /select child fields/);
  assert.match(view, /TRUNCATED FIELD/);
  assert.ok(!view.includes('hidden'));
  assert.ok(!view.includes('abc-secret'));
  assert.ok(!view.includes('\u001b'));
});
test('selected JSON numbers that would round, overflow or change literal spelling are explicitly unavailable', async (t) => {
  const { root, input } = fixture(t);
  const raw =
    '{"id":9007199254740993,"count":1e400,"fraction":1.234567890123456789,"negativeZero":-0,"noncanonical":1.0,"safe":42,"decimal":0.5,"stringId":"9007199254740993","nested":[9007199254740993]}';
  fs.writeFileSync(input, raw);
  const fields = [
    '/id',
    '/count',
    '/fraction',
    '/negativeZero',
    '/noncanonical',
    '/safe',
    '/decimal',
    '/stringId',
    '/nested/0',
  ];
  const r = await captureEvidence(input, { directory: root, kind: 'json', source, exitCode: 0, fields });
  assert.equal(r.capture, 'complete');
  assert.equal(r.selection, 'unavailable');
  assert.equal(r.omitted, true);
  assert.ok(r.problems.includes('numeric-rendering-would-change'));
  const view = evidenceView(r);
  assert.equal(r.view.filter((line) => line.includes('UNAVAILABLE NUMBER')).length, 6);
  assert.match(view, /"\/safe": 42/);
  assert.match(view, /"\/decimal": 0\.5/);
  assert.match(view, /"\/stringId": "9007199254740993"/);
  assert.ok(!view.includes('9007199254740992'));
  assert.ok(!view.includes('null'));
  assert.equal(fs.readFileSync(r.raw, 'utf8'), raw);
  bounded(view);
  const cli = spawnSync(
    process.execPath,
    [
      'scripts/evidence.mts',
      '--input',
      input,
      '--run-dir',
      root,
      '--kind',
      'json',
      '--exit-code',
      '0',
      '--field',
      '/id',
    ],
    { encoding: 'utf8' }
  );
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /selection=unavailable/);
  assert.match(cli.stdout, /UNAVAILABLE NUMBER/);
  bounded(cli.stdout);
  // An unselected unsafe number does not invalidate exact, explicitly selected metadata.
  const safe = await captureEvidence(input, { directory: root, kind: 'json', source, exitCode: 0, fields: ['/safe'] });
  assert.equal(safe.selection, 'complete');
  assert.deepEqual(safe.problems, []);
});
test('text redaction covers multiline private keys, known tokens and terminal control escapes', async (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(
    input,
    '-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----\npassword="hidden value"\nBearer hidden-bearer\nghp_abcdefgh1234\n\u001b[31mhello\u202eevil'
  );
  const r = await captureEvidence(input, { directory: root, kind: 'review', source, exitCode: 0 });
  const view = evidenceView(r);
  bounded(view);
  for (const secret of ['private-material', 'hidden value', 'hidden-bearer', 'ghp_abcdefgh1234', '\u001b', '\u202e'])
    assert.ok(!view.includes(secret));
  fs.writeFileSync(input, 'hello\u202eevil');
  const controls = await captureEvidence(input, { directory: root, kind: 'review', source, exitCode: 0 });
  assert.match(evidenceView(controls), /\\u202e/);
});
test('oversized JSON and invalid UTF-8 are preserved but never partially parsed', async (t) => {
  const { root, input } = fixture(t);
  for (const bytes of [
    Buffer.from(JSON.stringify({ title: 'x'.repeat(9 * 1024 * 1024) })),
    Buffer.from([0xff, 0xfe]),
  ]) {
    fs.writeFileSync(input, bytes);
    const r = await captureEvidence(input, { directory: root, kind: 'github', source, exitCode: 0 });
    assert.equal(r.selection, 'unavailable');
    assert.deepEqual(fs.readFileSync(r.raw), bytes);
    bounded(evidenceView(r));
  }
});
test('capture rejects unsafe directories, invalid identities, pointers and budgets', async (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(input, '{}');
  const base = { directory: root, kind: 'github' as const, source, exitCode: 0 };
  await assert.rejects(captureEvidence(input, { ...base, source: { ...source, head: 'stale' } }), /identity/);
  await assert.rejects(captureEvidence(input, { ...base, fields: ['/bad~2'] }), /pointers/);
  await assert.rejects(captureEvidence(input, { ...base, exitCode: NaN }), /exit code/);
  fs.chmodSync(root, 0o755);
  await assert.rejects(captureEvidence(input, base), /private/);
  fs.chmodSync(root, 0o700);
  const r = await captureEvidence(input, base);
  assert.throws(() => evidenceView(r, { bytes: 1, lines: 2 }), /budget/);
  assert.throws(() => evidenceView({ ...r, raw: 'x'.repeat(5000) }), /provenance/);
});
test('CLI captures real Git source identity and returns nonzero for incomplete API evidence', (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(input, '{}');
  const result = spawnSync(
    process.execPath,
    ['scripts/evidence.mts', '--input', input, '--run-dir', root, '--kind', 'github', '--exit-code', '0'],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 1);
  bounded(result.stdout);
  assert.match(result.stdout, /missing-fields/);
  const identity = headIdentity(process.cwd());
  assert.match(result.stdout, new RegExp(identity.head));
  assert.match(result.stdout, /not a qualification binding/);
});

test('CLI error output stays bounded and does not echo hostile input paths', (t) => {
  const { input } = fixture(t);
  fs.writeFileSync(input, '{}');
  const result = spawnSync(
    process.execPath,
    ['scripts/evidence.mts', '--input', input, '--run-dir', '/' + 'sensitive'.repeat(10000), '--kind', 'github'],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 1);
  assert.ok(result.stderr.length < 1024);
  assert.ok(!result.stderr.includes('sensitive'));
});
test('JSON-shaped log credentials are redacted while raw evidence remains exact', async (t) => {
  const { root, input } = fixture(t);
  const raw = '{"token":"hidden-json-token","password":"hidden-json-password"}';
  fs.writeFileSync(input, raw);
  const r = await captureEvidence(input, { directory: root, kind: 'tests', source, exitCode: 0 });
  assert.ok(!evidenceView(r).includes('hidden-json'));
  assert.equal(fs.readFileSync(r.raw, 'utf8'), raw);
});

test('complete rendered log secrets stay hidden for compound names, cookie headers and escaped quotes', async (t) => {
  const { root, input } = fixture(t);
  const raw = [
    'AWS_SECRET_ACCESS_KEY=sentinel-aws',
    'SECRET_KEY=sentinel-key',
    'credential=sentinel-credential',
    'private_key: sentinel-private',
    'private-key: sentinel-hyphen',
    'Cookie: theme=dark; session=sentinel-cookie',
    '+Cookie: theme=dark; session=sentinel-diff-cookie',
    '-Authorization: Bearer sentinel-deleted-header',
    '+Authorization: Bearer sentinel-added-header',
    "curl -H 'Cookie: theme=dark; session=sentinel-curl-cookie'",
    'X-Auth-Token: Bearer sentinel-compound-auth',
    'api_key: Basic sentinel-basic-credential',
    'INFO Set-Cookie: session=sentinel-set-cookie; Secure',
    JSON.stringify({ password: 'prefix"sentinel-quoted-tail', token: 'prefix\\"sentinel-backslash-tail' }),
    "password='prefix\\'sentinel-single-tail'",
    'GH_TOKEN=ghp_sentinel_known',
    'Basic test coverage is fine. The bearer of bad news.',
  ].join('\n');
  fs.writeFileSync(input, raw);
  for (const kind of ['review', 'diff', 'tests'] as EvidenceKind[]) {
    const r = await captureEvidence(input, { directory: root, kind, source, exitCode: 0 });
    const view = evidenceView(r);
    bounded(view);
    assert.ok(!view.includes('sentinel'));
    assert.match(view, /sensitive assignment present/);
    assert.deepEqual(fs.readFileSync(r.raw), Buffer.from(raw));
  }
});
test('JSON pointers reject array metadata and noncanonical indices but preserve object members', async (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(input, '{"jobs":["ok"],"object":{"length":7}}');
  for (const field of [
    '/jobs/length',
    '/jobs/00',
    '/jobs/01',
    '/jobs/-',
    '/jobs/1',
    '/jobs/1e0',
    '/jobs/9007199254740992',
  ]) {
    const r = await captureEvidence(input, { directory: root, kind: 'json', source, exitCode: 0, fields: [field] });
    assert.equal(r.selection, 'missing-fields', field);
    assert.match(evidenceView(r), /MISSING/);
  }
  const r = await captureEvidence(input, {
    directory: root,
    kind: 'json',
    source,
    exitCode: 0,
    fields: ['/jobs/0', '/object/length'],
  });
  assert.equal(r.selection, 'complete');
  assert.match(evidenceView(r), /"ok"/);
  assert.match(evidenceView(r), /7/);
});
test('source dirtiness includes new files even when Git config hides them', (t) => {
  const { root } = fixture(t);
  const repo = path.join(root, 'repository');
  fs.mkdirSync(repo);
  const emptyConfig = path.join(root, 'empty-config');
  fs.writeFileSync(emptyConfig, '');
  const emptyTemplate = path.join(root, 'empty-template');
  fs.mkdirSync(emptyTemplate);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  );
  Object.assign(env, { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TEMPLATE_DIR: emptyTemplate });
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const identity = () => {
    const script = `import {headIdentity} from ${JSON.stringify(path.resolve('scripts/evidence.mts'))}; console.log(JSON.stringify(headIdentity(process.argv[1])));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, repo], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as ReturnType<typeof headIdentity>;
  };
  git('init', '-q');
  const tracked = path.join(repo, 'tracked');
  fs.writeFileSync(tracked, 'tracked');
  git('add', 'tracked');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture'
  );
  git('config', '--local', 'status.showUntrackedFiles', 'no');
  const index = fs.readFileSync(path.join(repo, '.git', 'index'));
  const changedAt = new Date(Date.now() + 2000);
  fs.utimesSync(tracked, changedAt, changedAt);
  assert.equal(identity().dirty, false);
  assert.deepEqual(
    fs.readFileSync(path.join(repo, '.git', 'index')),
    index,
    'read-only identity must not refresh the index'
  );
  fs.writeFileSync(path.join(repo, 'new-file'), 'new');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(identity().dirty, true);
});
test('text fields and symlinked artifact directories fail explicitly', async (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(input, '{}');
  await assert.rejects(
    captureEvidence(input, { directory: root, kind: 'review', source, fields: ['/status'] }),
    /only to JSON/
  );
  const link = path.join(root, 'link');
  fs.symlinkSync(root, link, 'dir');
  await assert.rejects(captureEvidence(input, { directory: link, kind: 'github', source }), /private/);
});
test('symlinked CLI entry runs capture and propagates failed evidence status', (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(input, '{}');
  const link = path.join(root, 'reader.mts');
  fs.symlinkSync(path.resolve('scripts/evidence.mts'), link);
  const r = spawnSync(
    process.execPath,
    [link, '--input', input, '--run-dir', root, '--kind', 'github', '--exit-code', '0'],
    { encoding: 'utf8' }
  );
  assert.equal(r.status, 1);
  assert.match(r.stdout, /missing-fields/);
  assert.match(r.stdout, /receipt=/);
  bounded(r.stdout);
});

test('a source changed during streaming is retained as incomplete evidence', async (t) => {
  const { root, input } = fixture(t);
  fs.writeFileSync(input, 'x'.repeat(200000));
  const original = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file: fs.PathLike, options?: Parameters<typeof fs.createReadStream>[1]) => {
    const stream = original(file, options);
    if (file === input) stream.once('data', () => fs.appendFileSync(input, 'changed'));
    return stream;
  });
  const r = await captureEvidence(input, { directory: root, kind: 'tests', source, exitCode: 0 });
  assert.equal(r.capture, 'incomplete');
  assert.equal(r.selection, 'unavailable');
  assert.ok(r.problems.includes('input-read-failed-or-changed'));
  const retained = fs.readFileSync(r.raw);
  assert.equal(r.rawBytes, retained.length);
  assert.equal(r.rawSha256, createHash('sha256').update(retained).digest('hex'));
});
test('repeated sensitive and non-sensitive name fragments do not stall redaction', () => {
  const r = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import {redact} from './scripts/evidence.mts'; for(const fragment of ['a.','token.','secret_','token']) {const value=fragment.repeat(100000); if(redact(value)!==value || redact(value+'=sentinel').includes('sentinel') && fragment!=='a.') process.exit(1);} const spaces='password'+' '.repeat(100000); if(redact(spaces)!==spaces) process.exit(1);",
    ],
    { encoding: 'utf8', timeout: 5000 }
  );
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0);
});

test('sensitive structured, escaped, styled and multiline text is withheld as a whole', async (t) => {
  const { root, input } = fixture(t);
  const samples = [
    JSON.stringify({ msg: JSON.stringify({ password: 'sentinel-nested' }) }),
    JSON.stringify({ token: ['sentinel-first', 'sentinel-second'] }),
    JSON.stringify({ credential: { nested: ['sentinel-array', 'sentinel-tail'] } }),
    inspect({ password: 'first sentinel-colored-tail' }, { colors: true }),
    'const password = `first\nsentinel-template-tail`;',
    'password => "sentinel-arrow"',
    'password == "sentinel-equals"',
    '{"password"\n: "sentinel-newline"}',
    '{"password"\r\n\t: "sentinel-json-whitespace"}',
    '+  token: string;',
    'docker login --password sentinel-flag',
    'gh auth login --token sentinel-flag',
    'client -api-key sentinel-short-flag',
    'os.environ["API_KEY"] = "sentinel-environ"',
    'config["password"] = "sentinel-bracket"',
    'fatal: unable to access https://deploy:sentinel-url@github.com/',
    'postgres://admin:sentinel-url@db.internal:5432/app',
    'https://sentinel-userinfo@github.com/',
    'https://admin:sentinel%40encoded@github.com/',
    JSON.stringify({ stdout: '\u001b[31mpassword\u001b[0m=sentinel-colored-json' }),
    JSON.stringify({ stdout: '\u001b[31mBearer\u001b[0m sentinel-colored-json' }),
    JSON.stringify(JSON.stringify({ stdout: '\u001b[31mpassword\u001b[0m=sentinel-nested-color' })),
    "docker login '--password' 'sentinel-quoted-flag'",
    JSON.stringify(['--password', 'sentinel-argv']),
    JSON.stringify({ args: ['--api-key', 'sentinel-argv'] }),
    '{"url":"https:\\/\\/user:sentinel-escaped-url@host/"}',
    '\\u{1b}[31mpassword\\u{1b}[0m=sentinel-rust',
    '\\e[31mpassword\\e[0m=sentinel-ruby',
    '\\033[31mtoken\\033[0m: sentinel-octal',
    '\\23331mpassword\\2330m=sentinel-c1-octal',
    '{"\\u0070assword":"sentinel-encoded-name"}',
    '\u001b]8;;https://user:sentinel-hyperlink@host/\u0007label\u001b]8;;\u0007',
    '\u009d8;;https://user:sentinel-c1-hyperlink@host/\u009clabel',
    '\u001bPpassword=sentinel-dcs\u001b\\',
    '\u001b[31mordinary colored output\u001b[0m',
    ...['+', '-', '', '[', '(', ',', ';', '=', '\t', '\n', '"', "'", '`'].map(
      (prefix) => `${prefix}--password sentinel-prefixed-flag`
    ),
    'spawn docker,login,--password,sentinel-unquoted-array',
    'run(--token sentinel-parenthesized)',
  ];
  for (const raw of samples) {
    fs.writeFileSync(input, raw);
    for (const kind of ['review', 'diff', 'tests'] as EvidenceKind[]) {
      const r = await captureEvidence(input, { directory: root, kind, source, exitCode: 0 });
      assert.ok(!evidenceView(r).includes('sentinel'));
      assert.match(evidenceView(r), /REDACTED/);
      assert.equal(r.omitted, true);
      assert.match(evidenceView(r), /TRUNCATED VIEW/);
      assert.equal(fs.readFileSync(r.raw, 'utf8'), raw);
    }
    fs.writeFileSync(input, JSON.stringify({ body: raw }));
    const r = await captureEvidence(input, { directory: root, kind: 'json', source, exitCode: 0, fields: ['/body'] });
    assert.ok(!evidenceView(r).includes('sentinel'));
    assert.match(evidenceView(r), /REDACTED/);
    assert.equal(r.omitted, true);
    assert.match(evidenceView(r), /TRUNCATED VIEW/);
  }
});
test('Unicode controls, invisible marks and supplementary tags are visible escapes in content and artifact paths', async (t) => {
  const { root, input } = fixture(t);
  const chars = '\u200b\u200c\u200d\u200e\u200f\u2060\u2064\ufeff\u00ad\u{e0041}';
  for (const kind of ['review', 'json'] as const) {
    fs.writeFileSync(
      input,
      kind === 'json' ? JSON.stringify({ title: 'LGTM' + chars + ' approve' }) : 'LGTM' + chars + ' approve'
    );
    const r = await captureEvidence(input, {
      directory: root,
      kind,
      source,
      exitCode: 0,
      ...(kind === 'json' ? { fields: ['/title'] } : {}),
    });
    const view = evidenceView({ ...r, raw: r.raw + chars });
    assert.match(view, /\\u200b/);
    assert.match(view, /\\u\{e0041\}/);
    for (const char of chars) assert.ok(!view.includes(char));
    assert.match(view, /LGTM/);
    assert.match(view, /approve/);
    bounded(view);
  }
});
test('HTTP credential schemes, short Basic pairs and ANSI styling are withheld in text and selected strings', async (t) => {
  const { root, input } = fixture(t);
  for (const raw of [
    'bearer abcdefgh123456',
    'bEaReR x',
    ...[' ', '\t', ' \t ', '\r\n', '\u00a0'].map((suffix) => 'Bearer abc123' + suffix),
    'Basic dXNlcjpwYXNz',
    'basic Og==',
    'BASIC dTpw',
    'Bearer \u001b[32mabcdefgh123456\u001b[0m',
    '\u001b[31mBa\u001b[0msic \u001b[32mdXNlcjpwYXNz\u001b[0m',
    'ghp_abcd\u001b[32mefgh1234\u001b[0m',
  ]) {
    assert.match(redact(raw), /^\[REDACTED/);
    for (const kind of ['tests', 'json'] as const) {
      fs.writeFileSync(input, kind === 'json' ? JSON.stringify({ message: raw }) : raw);
      const r = await captureEvidence(input, {
        directory: root,
        kind,
        source,
        exitCode: 0,
        ...(kind === 'json' ? { fields: ['/message'] } : {}),
      });
      assert.equal(r.omitted, true);
      assert.match(evidenceView(r), /TRUNCATED VIEW/);
      for (const secret of ['abcdefgh123456', 'abc123', 'dXNlcjpwYXNz', 'Og==', 'dTpw', 'abcdefgh1234'])
        assert.ok(!evidenceView(r).includes(secret));
      assert.equal(fs.readFileSync(r.raw, 'utf8'), fs.readFileSync(input, 'utf8'));
      bounded(evidenceView(r));
    }
  }
});
test('numeric usage counters and clean prose stay visible, while secret ancestors stay hidden', async (t) => {
  const { root, input } = fixture(t);
  const text = 'usage: input_tokens=120 output_tokens=30\nmax_tokens: 4096\n"total_tokens": 55';
  assert.equal(redact(text), text);
  assert.match(redact('input_tokens=' + '1'.repeat(128) + 'sentinel'), /REDACTED/);
  assert.equal(
    redact('Basic test coverage is fine. The bearer of bad news.'),
    'Basic test coverage is fine. The bearer of bad news.'
  );
  fs.writeFileSync(
    input,
    JSON.stringify({
      usage: { input_tokens: 120 },
      budget: { outputTokens: 30 },
      token: { input_tokens: 123456 },
      max_tokens: 'sentinel-not-a-number',
    })
  );
  const r = await captureEvidence(input, {
    directory: root,
    kind: 'json',
    source,
    exitCode: 0,
    fields: ['/usage/input_tokens', '/budget/outputTokens', '/token/input_tokens', '/max_tokens'],
  });
  const view = evidenceView(r);
  assert.match(view, /120/);
  assert.match(view, /30/);
  assert.ok(!view.includes('123456'));
  assert.ok(!view.includes('sentinel'));
  assert.match(view, /REDACTED/);
});
