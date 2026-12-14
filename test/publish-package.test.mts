import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gitEnvironment } from '../src/launch/publish/github.ts';
import { publicationCitationKey, validatePublicationDocumentLinks } from '../src/launch/publish/readme.ts';
import { verificationLeanPin } from '../src/launch/verification-pins.ts';
import { publicationApacheLicense as license } from '../src/launch/publish/apache-license.ts';
import {
  type PublicationPackageInput,
  type PublicationSourceFile,
  publicationDocuments,
  stagePublicationPackage,
} from '../src/launch/publish/package.ts';

import { publicationReplayScript } from '../src/launch/publish/reproduction.ts';
import { readableVerificationStatement } from '../src/launch/verification-statement-text.ts';

test('the checked source quote preserves inner let assignments and resolves the declaration namespace', () => {
  const heading = 'theorem witness :\n  let n := 3\n  let text := ":= sorry"\n  n = 3';
  const bytes = Buffer.from(
    'namespace CH86\n/- theorem witness : False := sorry -/\n' + heading + ' := by\n  sorry\nend CH86\n'
  );
  assert.equal(
    readableVerificationStatement(bytes, 'CH86.witness', 'expanded'),
    'namespace CH86\n/- theorem witness : False := sorry -/\n' + heading
  );
  assert.equal(readableVerificationStatement(bytes, 'Other.witness', 'expanded'), 'expanded');
  assert.equal(
    readableVerificationStatement(Buffer.from('import Mathlib\n'), 'Mathlib.witness', 'expanded'),
    'expanded'
  );
});

test('a readable quotation retains ambient hypotheses and never includes unrelated proofs', () => {
  const context = 'variable (p : Prop) (h : p)\ninclude h\ntheorem main : p';
  const read = (source: string) => readableVerificationStatement(Buffer.from(source), 'main', 'exact expanded type');
  assert.equal(read('theorem main : True := True.intro\n theorem other : False := by sorry'), 'exact expanded type');
  assert.equal(readableVerificationStatement(Buffer.from([255]), 'main', 'exact expanded type'), 'exact expanded type');
  assert.equal(read(context + ' := by sorry'), context);
  assert.equal(
    read('import Mathlib\ntheorem main : True := by trivial\ntheorem other : True := by sorry'),
    'exact expanded type'
  );
  assert.equal(read('theorem main : True := by sorry\nnoncomputable def helper : Nat := sorry'), 'exact expanded type');
});

test('the shipped replay parser stops at the actual audit stderr boundary', {
  skip: spawnSync('python3', ['--version']).status !== 0,
}, () => {
  const parser = publicationReplayScript
    .split('\n')
    .find((line) => line.trimStart().startsWith('audit = json.loads('))!
    .trim();
  const ordinary = { declarations: [{ declaration: 'restated' }], hasRestatement: true };
  const report = '{}\nstdout:\n' + JSON.stringify(ordinary) + '\nstderr:\ndiagnostic\nstderr:\ncontinued diagnostic\n';
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      'import base64, json, sys; report=base64.b64decode(sys.argv[1]); ' + parser + '; print(json.dumps(audit))',
      Buffer.from(report).toString('base64'),
    ],
    {
      encoding: 'utf8',
      timeout: 10_000,
    }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ordinary);
});

test('the retained compiled library counts the combined file sizes against its allowance', {
  skip: spawnSync('python3', ['--version']).status !== 0 && 'Python 3 is unavailable on this host',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'publication-compiled-size-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'Nested'));
  await writeFile(join(root, 'first'), '1234');
  await writeFile(join(root, 'Nested', 'second'), '12345');
  const validate = (limit: number) =>
    spawnSync(
      'python3',
      [
        '-I',
        '-c',
        "import runpy, sys; from pathlib import Path; runpy.run_path(sys.argv[1])['check_compiled_library'](Path(sys.argv[2]), int(sys.argv[3]))",
        'src/launch/publish/retain-build.py',
        root,
        String(limit),
      ],
      { encoding: 'utf8' }
    );
  const exact = validate(9);
  assert.equal(exact.status, 0, exact.stderr);
  const over = validate(8);
  assert.equal(over.status, 1);
  assert.match(over.stderr, /compiled library exceeds the publication build size limit/);
});

test('the Lake cache repair leaves healthy metadata alone and rejects mismatched compiled bytes', {
  skip: spawnSync('python3', ['--version']).status !== 0 && 'Python 3 is unavailable on this host',
}, async (t) => {
  const root = await fixtureDirectory(t);
  const directory = join(root, 'packages/mathlib/.lake/build/lib/lean/Mathlib/Data/List');
  await mkdir(directory, { recursive: true });
  const artifact = join(directory, 'Find.olean.private');
  const sidecar = artifact + '.hash';
  await writeFile(artifact, 'different compiled bytes');
  const mounts = () =>
    spawnSync(
      'python3',
      [
        '-I',
        '-c',
        'import json, runpy, sys; print(json.dumps(runpy.run_path(sys.argv[1])["mathlib_hash_mounts"](*sys.argv[2:])))',
        'src/launch/publish/mathlib-hashes.py',
        join(root, 'packages'),
        root,
      ],
      { encoding: 'utf8' }
    );
  await writeFile(sidecar, '0195716609731108');
  const healthy = mounts();
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.deepEqual(JSON.parse(healthy.stdout), []);
  await writeFile(sidecar, '195716609731108');
  const mismatch = mounts();
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /Compiled Mathlib artifact differs from its pinned cache/);
  assert.equal(await readFile(sidecar, 'utf8'), '195716609731108');
});

test('recorded citations retain IPv6 authorities and percent-encoded resource identity through Markdown', () => {
  const record = 'https://[2606:4700:4700::1111]:8443/%c3%a9/a%2fb?x=%5b1%5d';
  const citations = new Set([publicationCitationKey(record)]);
  const verify = (url: string) =>
    validatePublicationDocumentLinks('[Paper](<' + url + '>)', new Set(), 'PROOF.md', citations);
  verify('https://[2606:4700:4700::1111]:8443/é/a%2Fb?x=%5B1%5D');
  assert.throws(() => verify(record.replace('%2f', '/')), /outside the recorded/);
  assert.throws(() => verify(record.replace(':8443', ':8444')), /outside the recorded/);
});

test('accepts document anchors only within the recorded arXiv HTML paper', () => {
  const record = 'https://arxiv.org/html/2511.02442v3';
  function verify(recorded: string, cited: string) {
    validatePublicationDocumentLinks(
      '[Theorem](<' + cited + '>)',
      new Set(),
      'PROOF.md',
      new Set([publicationCitationKey(recorded)])
    );
  }
  verify(record, record + '#S2');
  verify(record + '#S2.Thm1', record + '#bib.bib12');
  verify('https://arxiv.org/html/math/0301234v1', 'https://arxiv.org/html/math/0301234v1#A1');
  for (const other of [
    record.replace('v3', 'v2'),
    record.replace('02442', '02441'),
    record + '?view=plain',
    record + '#code=other',
  ]) {
    assert.throws(() => verify(record, other), /outside the recorded/);
  }
  for (const other of [record.replace('arxiv.org', 'example.org'), record.replace('/html/', '/abs/')]) {
    assert.throws(() => verify(other, other + '#S2'), /outside the recorded/);
  }
});

const statement = 'theorem result : 1 = 1 := rfl';
const noveltyDate = '2026-11-18';
const correspondence =
  'Statement correspondence: a model assessed the Lean statement against the specific claim under review.';
const nativeField = 'Native evaluation (native_decide): ';
const trustCallout = (used: boolean) =>
  ['> **Trust model.**', '> - ' + correspondence, '> - ' + nativeField + (used ? 'used.' : 'not used.')].join('\n');
const readme = `# A synthetic proof

> **Lean-checked proof; no novelty claim**
> The novelty search ran on ${noveltyDate}.

\`\`\`lean
${statement}
\`\`\`

| Statement | Status | Lean declaration |
| --- | --- | --- |
| The checked statement | Formalized | \`Synthetic.result\` |
| Further claims | Not addressed | — |

## Trust model

${trustCallout(false)}

## Reproduction

| Component | Pin |
| --- | --- |
| Lean | \`4.35.0\` |
| Mathlib | \`bbbbbbbb\` |

See [the instructions](REPRODUCE.md).
`;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function source(path: string, text: string): PublicationSourceFile {
  return {
    path,
    sha256: digest(text),
    byteLength: Buffer.byteLength(text),
    async *open() {
      yield Buffer.from(text.slice(0, 4));
      yield Buffer.from(text.slice(4));
    },
  };
}

function fixture(): PublicationPackageInput {
  const documents = Object.fromEntries(publicationDocuments.map((name) => [name, `Generated ${name}\n`]));
  return {
    documents: { ...documents, 'README.md': readme, LICENSE: license, 'verify.sh': '#!/bin/sh\nexit 0\n' },
    checked: [
      source('Verification.lean', statement),
      source('Synthetic/Proof.lean', 'theorem proof : True := trivial\n'),
      source('lake-manifest.json', '{}\n'),
      source('lakefile.toml', 'name = "Synthetic"\n'),
      source('lean-toolchain', 'leanprover/lean4:v4.35.0\n'),
      source('TOOLCHAIN.json', '{}\n'),
      source('evidence/build.log', 'Fixture build\n'),
      source('evidence/kernel-check.log', 'Fixture replay\n'),
      source('evidence/verification.json', '{}\n'),
      source('Synthetic/exact.lean', '-- proof\r\n'),
      source('Synthetic/.gitignore', 'checked-source-pattern\n'),
    ],
    proof: {
      statement,
      declarations: ['Synthetic.result'],
      usesNativeDecide: false,
      leanVersion: '4.35.0',
      mathlibRevision: 'bbbbbbbb',
    },
    noveltyDate,
    embedsThirdPartyMaterial: false,
  };
}

test('the package supplies setup helpers that use its Lean selector and dependency manifest', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'publication-setup-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const checked = await stagePublicationPackage(parent, fixture());
  // Project audits can scan every Lean source in the published tree, including the reader helper.
  assert.doesNotMatch(await readFile(join(checked.root, 'scripts/export-root.lean'), 'utf8'), /\bunsafe\b/u);
  const bin = join(parent, 'bin');
  await mkdir(bin);
  const distribution = join(parent, 'lean');
  await mkdir(join(distribution, 'bin'), { recursive: true });
  await writeFile(join(bin, 'lake'), '#!/bin/sh\necho unexpected-PATH-lake >&2\nexit 1\n', { mode: 0o700 });
  await writeFile(
    join(distribution, 'bin/lake'),
    '#!/bin/sh\nset -eu\ntest "$*" = "exe cache get"\ntest ! -e Verification.lean\ntest -s lean-toolchain\ngrep -Fq "leanprover-community/mathlib4" lake-manifest.json\ntest "$https_proxy" = "http://proxy.example.test"\ntest "$SSL_CERT_FILE" = "/fixture/ca.pem"\ntest "$ALL_PROXY" = "http://all.example.test"\ntest "$CURL_CA_BUNDLE" = "/fixture/curl.pem"\ntest "$GIT_SSL_CAINFO" = "/fixture/git.pem"\ntest -z "${GH_TOKEN-}"\nmkdir -p .lake/packages\necho fixture > .lake/packages/example\necho "Decompressed 9031 file(s)"\n',
    { mode: 0o700 }
  );
  const run = (name: string) =>
    execFileSync(join(checked.root, 'scripts', name), [], {
      cwd: parent,
      env: {
        PATH: bin + ':/usr/bin:/bin',
        https_proxy: 'http://proxy.example.test',
        SSL_CERT_FILE: '/fixture/ca.pem',
        ALL_PROXY: 'http://all.example.test',
        CURL_CA_BUNDLE: '/fixture/curl.pem',
        GIT_SSL_CAINFO: '/fixture/git.pem',
        GH_TOKEN: 'fixture-unused',
      },
      encoding: 'utf8',
    })
      .trimEnd()
      .split('\n');
  await writeFile(join(bin, 'uname'), '#!/bin/sh\necho "Linux aarch64"\n', { mode: 0o700 });
  assert.throws(() => run('install-lean.sh'), /requires Linux x86-64/);
  await t.test(
    'fetch and reuse the dependency cache',
    { skip: spawnSync('python3', ['--version']).status !== 0 && 'Python 3 is unavailable on this host' },
    async () => {
      assert.throws(() => run('fetch-deps.sh'), /Install the checksum-verified Lean/);
      const state = join(checked.root, '.lake');
      await mkdir(state, { recursive: true });
      const hash = execFileSync(
        'python3',
        ['-I', join(checked.root, 'scripts/tree-digest.py'), '--lean', distribution],
        {
          encoding: 'utf8',
        }
      );
      await writeFile(join(state, 'publication-runtime.sha256'), '0'.repeat(64) + '\n' + distribution + '\n');
      assert.throws(() => run('fetch-deps.sh'), /acquired Lean runtime changed/);
      await writeFile(join(state, 'publication-runtime.sha256'), hash + distribution + '\n');
      assert.deepEqual(run('fetch-deps.sh'), ['Decompressed 9031 file(s)']);
      assert.deepEqual(run('fetch-deps.sh'), ['']);
      await writeFile(join(checked.root, '.lake/packages/example'), 'updated fixture');
      assert.throws(() => run('fetch-deps.sh'), /acquired dependency tree changed/);
    }
  );
});

async function fixtureDirectory(t: TestContext): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'publish-test-'));
  t.after(() => rm(parent, { force: true, recursive: true }));
  return parent;
}

const withReadme = (text: string, input = fixture()): PublicationPackageInput => ({
  ...input,
  documents: { ...input.documents, 'README.md': text },
});

test('stages model documents and exact source bytes with deterministic content manifests', async (t) => {
  const input = fixture();
  const parent = await fixtureDirectory(t);
  const packageData = await stagePublicationPackage(parent, input);
  const reordered = await stagePublicationPackage(parent, {
    ...input,
    checked: [...input.checked].reverse(),
  });
  assert.deepEqual(packageData.files, reordered.files);
  assert.equal(packageData.title, 'A synthetic proof');
  assert.notEqual(packageData.root, reordered.root);
  const { root } = packageData;
  for (const name of publicationDocuments) {
    if (
      [
        'README.md',
        'verify.sh',
        'scripts/audit.py',
        'scripts/install-lean.sh',
        'scripts/fetch-deps.sh',
        'scripts/check-package.py',
        'REPRODUCE.md',
      ].includes(name)
    )
      continue;
    assert.equal(await readFile(join(root, name), 'utf8'), input.documents[name]);
  }
  assert.equal(await readFile(join(root, 'Synthetic/exact.lean'), 'utf8'), '-- proof\r\n');
  assert.ok(!(await readdir(root)).includes('original'));
  for (const file of input.checked) {
    assert.equal(digest(await readFile(join(root, file.path))), file.sha256);
  }
  const lines = (await readFile(join(root, 'SOURCE_SHA256SUMS'), 'utf8')).trimEnd().split('\n');
  const hashed = lines.map((line) => line.slice(66));
  assert.ok(hashed.includes('Verification.lean'));
  assert.ok(hashed.includes('verify.sh'));
  assert.ok(hashed.includes('scripts/install-lean.sh'));
  assert.ok(hashed.includes('scripts/fetch-deps.sh'));
  assert.ok(!hashed.includes('README.md'));
  assert.ok(!hashed.includes('evidence/verification.json'));
  assert.ok(!hashed.includes('SOURCE_SHA256SUMS'));
  for (const line of lines) {
    const path = line.slice(66);
    assert.equal(line, `${digest(await readFile(join(root, path)))}  ${path}`);
  }
  if (process.platform !== 'win32') {
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(join(root, 'verify.sh'))).mode & 0o100, 0o100);
    assert.match(await readFile(join(root, 'verify.sh'), 'utf8'), /exec .+replay-lean\.sh/);
    assert.match(await readFile(join(root, 'scripts/audit.py'), 'utf8'), /os\.execv/);
    for (const helper of ['scripts/audit.py', 'scripts/check-package.py']) {
      assert.equal((await stat(join(root, helper))).mode & 0o100, 0o100);
      assert.equal(packageData.files.find((file) => file.path === helper)?.executable, true);
    }
    assert.equal((await stat(join(root, 'README.md'))).mode & 0o100, 0);
  }
});

test('checks the complete package inventory and refuses missing, changed and unexpected public files', async (t) => {
  const input = fixture();
  const parent = await fixtureDirectory(t);
  const { root, files } = await stagePublicationPackage(parent, input);
  const manifest = await readFile(join(root, 'PACKAGE_SHA256SUMS'), 'utf8');
  assert.deepEqual(
    manifest
      .trimEnd()
      .split('\n')
      .map((line) => line.slice(66)),
    files.map((f) => f.path).filter((p) => p !== 'PACKAGE_SHA256SUMS')
  );
  assert.ok(files.every(({ path }) => !path.startsWith('.github/')));
  assert.doesNotMatch(manifest, /^.{66}\.github\//mu);
  const install = await readFile(join(root, 'scripts/install-lean.sh'), 'utf8');
  assert.ok(install.includes(verificationLeanPin.asset.url) && install.includes(verificationLeanPin.asset.sha256));
  const guide = await readFile(join(root, 'REPRODUCE.md'), 'utf8');
  assert.doesNotMatch(guide, /Actions|workflow/iu);
  for (const command of [
    '/usr/bin/python3 -I scripts/check-package.py',
    './scripts/install-lean.sh',
    './scripts/fetch-deps.sh',
    './scripts/replay-lean.sh',
  ]) {
    assert.ok(guide.includes(command), command);
  }
  await t.test(
    'execute the reader inventory check',
    { skip: spawnSync('python3', ['--version']).status !== 0 && 'Python 3 is unavailable on this host' },
    async () => {
      const env = gitEnvironment(process.env);
      const run = () => execFileSync('python3', ['-I', 'scripts/check-package.py'], { env, cwd: root, stdio: 'pipe' });
      run();
      execFileSync('git', ['init', '--quiet', '--template='], { env, cwd: root });
      execFileSync('git', ['add', '-f', '--', '.'], { env, cwd: root });
      execFileSync(
        'git',
        ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Package'],
        { env, cwd: root }
      );
      await mkdir(join(root, '.lake'));
      await writeFile(join(root, '.lake', 'tracked'), 'unselected state');
      execFileSync('git', ['add', '-f', '.lake/tracked'], { env, cwd: root });
      assert.throws(run, /Tracked Git entries differ/);
      execFileSync('git', ['rm', '-f', '.lake/tracked'], { env, cwd: root });
      const path = join(root, 'unselected.log');
      await writeFile(path, 'previous failed check');
      assert.throws(run, /Unexpected publication file/);
      await rm(path);
      await writeFile(join(root, 'PROOF.md'), 'changed');
      assert.throws(run, /Changed publication file/);
      execFileSync('git', ['add', 'PROOF.md'], { env, cwd: root });
      await writeFile(join(root, 'PROOF.md'), input.documents['PROOF.md']!);
      assert.throws(run, /Tracked Git entries differ/);
      execFileSync(
        'git',
        ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Staged edit'],
        { env, cwd: root }
      );
      assert.throws(run, /Working file differs/);
      await rm(join(root, 'PROOF.md'));
      assert.throws(run, /Missing publication files/);
    }
  );
  await assert.rejects(
    stagePublicationPackage(parent, {
      ...input,
      documents: { ...input.documents, 'PROOF.md': '[archived proof](original/proof.md)' },
    }),
    /PROOF.md links.*missing file/
  );
});

test('requires authored documents, complete Apache-2.0 terms and third-party NOTICE', async (t) => {
  const input = fixture();
  const parent = await fixtureDirectory(t);
  const { 'PROOF.md': _missing, ...documents } = input.documents;
  await assert.rejects(stagePublicationPackage(parent, { ...input, documents }), /PROOF.md/);
  const staged = await stagePublicationPackage(parent, {
    ...input,
    documents: { ...input.documents, LICENSE: license.slice(0, 120) },
  });
  assert.equal(await readFile(join(staged.root, 'LICENSE'), 'utf8'), license);
  await assert.rejects(stagePublicationPackage(parent, { ...input, embedsThirdPartyMaterial: true }), /NOTICE/);
  const rich = await stagePublicationPackage(parent, {
    ...input,
    embedsThirdPartyMaterial: true,
    documents: { ...input.documents, NOTICE: 'Third-party attribution\n' },
  });
  assert.ok(rich.files.some(({ path }) => path === 'NOTICE'));
  const extra = { ...input.documents, 'Verification.lean': 'unexpected model code' };
  await assert.rejects(stagePublicationPackage(parent, { ...input, documents: extra }), /unexpected/);
});

test('validates visible claims, every rendered table row, and complete named toolchain pins', async (t) => {
  const parent = await fixtureDirectory(t);
  const stage = (text: string) => stagePublicationPackage(parent, withReadme(text));
  const corrected = await stage(readme.replace('1 = 1', '0 = 0'));
  const checkedReadme = await readFile(join(corrected.root, 'README.md'), 'utf8');
  assert.ok(checkedReadme.includes(statement));
  assert.ok(!checkedReadme.includes('0 = 0'));
  await assert.rejects(stage(readme.replace('Synthetic.result', 'other')), /verified inventory/);
  await assert.rejects(
    stage(readme.replace('| Further claims | Not addressed | — |', 'Another claim | Formalized | `Missing.decl`')),
    /verified inventory/
  );
  await assert.rejects(
    stage(readme.replace('| Further claims | Not addressed | — |', 'Another claim | Formalized | `Missing.decl`\n---')),
    /verified inventory/
  );
  await assert.rejects(
    stage(
      readme.replace('| Further claims | Not addressed | — |', '1234567890. A claim | Formalized | `Missing.decl`')
    ),
    /verified inventory/
  );
  await assert.rejects(
    stage(
      readme.replace(
        `> The novelty search ran on ${noveltyDate}.`,
        `> See [the search report](https://example.test/${noveltyDate}).`
      )
    ),
    /novelty check date/
  );
  await assert.rejects(stage(readme.replace(noveltyDate, '2026-11-17')), /novelty check date/);
  await assert.rejects(stage(readme.replace('4.35.0', '4.35.0-rc1')), /exact pinned Lean/);
  await assert.rejects(stage(readme.replace('bbbbbbbb', 'latest')), /exact pinned Mathlib/);
  await assert.rejects(
    stage(readme.replace('## Trust model', '<details\nopen\n>\n\n## Trust model')),
    /without raw HTML/
  );
  await assert.rejects(stage(readme.replace('## Trust model', '<!--\n## Trust model') + '-->'), /without raw HTML/);
  await assert.rejects(
    stage(readme.replace('| Statement', '~~~text\n| Statement').replace('## Trust model', '~~~\n## Trust model')),
    /Statement \/ Status/
  );
  await assert.rejects(
    stage(readme.replace(correspondence, '[note]: https://example.test')),
    /disclose the trust model/
  );
  await assert.rejects(
    stage(readme.replace('## Reproduction', '```x``` inline text\n\n<div\nopen>\n\n```\n\n## Reproduction')),
    /without raw HTML|unclosed code block/
  );
  await assert.rejects(
    stage(readme.replace('## Reproduction', '- Scope\n    <details><summary>Scope</summary>\n\n## Reproduction')),
    /without raw HTML/
  );
  await assert.rejects(
    stage(readme.replace('| Lean | `4.35.0` |', '| Lean | [4.34.0](PROOF.md#4.35.0) |')),
    /exact pinned Lean/
  );
  for (const disguised of [
    'Costs $5 and <details> $6 total.',
    '\\`<details>hidden</details>\\`',
    'Cost: $5 <details> \\$',
  ]) {
    await assert.rejects(
      stage(readme.replace('## Reproduction', `${disguised}\n\n## Reproduction`)),
      /without raw HTML/
    );
  }
  const duplicateTable =
    '\n\n| **Statement** | **Status** | **Lean declaration** |\n| --- | --- | --- |\n| A false claim | Formalized | `Missing.decl` |';
  await assert.rejects(stage(readme + duplicateTable), /one Statement \/ Status/);
  const annotatedTable = duplicateTable
    .replace('declaration** |', 'declaration** | Notes |')
    .replace('| --- | --- | --- |', '| --- | --- | --- | --- |')
    .replace('Missing.decl` |', 'Missing.decl` | More detail |');
  await assert.rejects(stage(readme + annotatedTable), /one Statement/);
  await assert.rejects(stage(readme.replace('`Synthetic.result`', 'Synthetic&#46result')), /verified inventory/);
  await assert.rejects(stage(readme.replace('`4.35.0`', '`4.35.0`, `deadbeef`')), /exact pinned Lean/);
  await assert.rejects(stage(readme.replace('`bbbbbbbb`', 'v4.28.0, `bbbbbbbb`')), /exact pinned Mathlib/);
  for (const placeholder of ['> **Trust model.**', '### Background']) {
    await assert.rejects(stage(readme.replace(correspondence, placeholder)), /disclose the trust model/);
  }
  const disguisedTable = readme.replace(
    '| Statement | Status | Lean declaration |',
    '| Unrelated | Table | Headers |\n| --- | --- | --- |\n| Statement | Status | Lean declaration |'
  );
  await assert.rejects(stage(disguisedTable), /one Statement \/ Status/);
  await assert.rejects(stage(readme.replace('4.35.0', '4.35.0+local')), /exact pinned Lean/);
  await assert.rejects(stage(readme.replace('4.35.0', '4.28.0 (upgrade to 4.35.0 planned)')), /exact pinned Lean/);
  await assert.rejects(stage(readme.replace('| Formalized |', '| ~~Formalized~~ |')), /invalid statement status/);
  await assert.rejects(
    stage(readme + duplicateTable.replace('Lean declaration', 'Lean  declaration in `Synthetic`')),
    /one Statement/
  );
  const reorderedTable =
    '\n\n| Status | Statement | Lean declaration |\n| --- | --- | --- |\n| Formalized | A false claim | `Missing.decl` |';
  await assert.rejects(stage(readme + reorderedTable), /one Statement/);
  const extraToolchain = '\n\n| Pin | Component | Notes |\n| --- | --- | --- |\n| 3.0.0 | Lean | Earlier version |';
  await assert.rejects(stage(readme + extraToolchain), /toolchain table/);
  await assert.rejects(stage(readme.replace('REPRODUCE.md', 'missing.md')), /missing file/);
  await assert.rejects(stage(readme.replace('[the instructions](REPRODUCE.md)', 'the instructions')), /must link/);
  await assert.rejects(
    stage(
      readme.replace(
        `novelty search ran on ${noveltyDate}`,
        `novelty search ran on 2026-11-17. This README was prepared on ${noveltyDate}`
      )
    ),
    /novelty check date/
  );
  const exactPins = readme.replace('`4.35.0`', '`4.35.0`, `cccccccc`').replace('`bbbbbbbb`', 'v4.35.0, `bbbbbbbb`');
  const inputWithPins = fixture();
  assert.ok(
    await stagePublicationPackage(
      parent,
      withReadme(exactPins, {
        ...inputWithPins,
        proof: { ...inputWithPins.proof, leanRevision: 'cccccccc', mathlibRelease: 'v4.35.0' },
      })
    )
  );
  await assert.rejects(stage(readme.replace('REPRODUCE.md', 'PROOF.md')), /must link/);
  await assert.rejects(stage(readme + '\n[![Badge](badge.svg)](missing.md)'), /missing file/);
  const badgeLink = readme.replace(
    '[the instructions](REPRODUCE.md)',
    '[![Badge](https://example.test/badge.svg)](REPRODUCE.md)'
  );
  assert.ok(await stage(badgeLink));
  const pinnedByReference =
    '[guide]: REPRODUCE.md\n\n' + readme.replace('[the instructions](REPRODUCE.md)', '[the instructions][guide]');
  assert.ok(await stage(pinnedByReference));
  await assert.rejects(
    stage(readme.replace('| Mathlib | `bbbbbbbb` |', '| Mathlib | `bbbbbbbb` |\n| mathlib | earlier |')),
    /exact pinned Mathlib/
  );
  assert.ok(await stage(readme.replace('| Mathlib |', '| mathlib |')));
  const entityLink = readme + '\n\n[Notes](evidence/A&amp;B.md)';
  const entityInput = fixture();
  assert.ok(
    await stagePublicationPackage(
      parent,
      withReadme(entityLink, {
        ...entityInput,
        checked: [...entityInput.checked, source('evidence/A&B.md', 'notes')],
      })
    )
  );
  const quotedName = 'Synthetic.«proof,result»';
  const declarationInput = fixture();
  assert.ok(
    await stagePublicationPackage(
      parent,
      withReadme(readme.replace('`Synthetic.result`', `\`${quotedName}\`, \`Synthetic.result\``), {
        ...declarationInput,
        proof: { ...declarationInput.proof, declarations: ['Synthetic.result', quotedName] },
      })
    )
  );
  const namespaced = readme
    .replace('Lean declaration |', 'Lean declaration in `Synthetic` |')
    .replace('Synthetic.result', 'result')
    .replace('A synthetic proof', 'A &amp; B');
  assert.equal((await stage(namespaced)).title, 'A & B');
  const variant = readme
    .replace('proof; no novelty claim**\n> The', 'proof;\n> no novelty claim.** The')
    .replace('> **Lean-checked', '> [!IMPORTANT]\n> **Lean-checked')
    .replace(noveltyDate, 'November 18, 2026')
    .replace('novelty search ran on', '[novelty search](PRIOR_ART.md) ran on')
    .replace('| Statement | Status | Lean declaration |', '| **Statement** | **Status** | **Lean declaration** |')
    .replace('Further claims | Not addressed', 'Further claims | Informal proof only ([notes](evidence/build.log))')
    .replace(`\`\`\`lean\n${statement}\n\`\`\``, `  \`\`\`lean\n  ${statement}\n  \`\`\` `)
    .replace('— |\n\n## Trust model', '— |\n## Trust model')
    .replace('Lean declaration |', 'Lean declaration |  ')
    .replace('Further claims', 'Testing \\| escaped table separators')
    .replace(
      'See [the instructions](REPRODUCE.md).',
      'See [the instructions](REPRODUCE.md) or <https://example.test>. For $0<c$ and $n>3$, use inline code `a<b` and `c>d`.'
    );
  const input = fixture();
  assert.equal(
    (
      await stagePublicationPackage(
        parent,
        withReadme(variant, {
          ...input,
          proof: { ...input.proof, statement: `${statement}\n` },
        })
      )
    ).title,
    'A synthetic proof'
  );
});

test('requires both evidence fields together in a trust callout', async (t) => {
  const parent = await fixtureDirectory(t);
  const input = fixture();
  const native = { ...input, proof: { ...input.proof, usesNativeDecide: true } };
  const stage = (text: string) => stagePublicationPackage(parent, withReadme(text, native));
  const replace = (section: string) => readme.replace(trustCallout(false), section);
  await stage(replace(trustCallout(true)));
  for (const quote of [
    '> A different check might report the following. This proof uses native_decide.',
    '> **Trust model.**\n> This proof uses native_decide.',
    '> ' + correspondence + '\n\n> ' + nativeField + 'used.',
    '> ' + correspondence + '\n\n## Reproduction\n\n> ' + nativeField + 'used.',
    '> ' + correspondence + '\n> - ' + nativeField + 'not used.',
  ])
    await assert.rejects(stage(replace(quote)), /trust model/);
  await stage(replace('> [!NOTE]\n' + trustCallout(true)));
  await stage(replace('> ' + correspondence + '\n>\n> ' + nativeField + 'used.'));
});

test('rejects altered and incomplete checked evidence and removes partial staging on failure', async (t) => {
  const input = fixture();
  const parent = await fixtureDirectory(t);
  const first = input.checked[0];
  assert.ok(first);
  await assert.rejects(
    stagePublicationPackage(parent, {
      ...input,
      checked: [{ ...source(first.path, 'tampered'), sha256: first.sha256 }, ...input.checked.slice(1)],
    }),
    /recorded SHA-256/
  );
  for (const name of ['Verification.lean', 'lakefile.toml', 'evidence/verification.json']) {
    await assert.rejects(
      stagePublicationPackage(parent, { ...input, checked: input.checked.filter((file) => file.path !== name) }),
      /must supply the Lake project/
    );
  }
  await assert.rejects(
    stagePublicationPackage(parent, {
      ...input,
      checked: [
        ...input.checked,
        { ...source('evidence/locally-edited.txt', 'changed research'), sha256: digest('recorded research') },
      ],
    }),
    /recorded SHA-256/
  );
  for (const byteLength of [1, 20]) {
    const checked = [...input.checked, { ...source('evidence/wrong-length.txt', 'research'), byteLength }];
    await assert.rejects(stagePublicationPackage(parent, { ...input, checked }), /recorded byte length/);
  }
  const interrupted = {
    path: 'interrupted',
    sha256: digest('complete'),
    byteLength: 8,
    async *open() {
      yield Buffer.from('partial');
      throw new Error('fixture interrupted');
    },
  };
  await assert.rejects(
    stagePublicationPackage(parent, { ...input, checked: [...input.checked, interrupted] }),
    /fixture interrupted/
  );
  assert.deepEqual(await readdir(parent), []);
});

test('rejects unsafe and conflicting paths before opening any source', async (t) => {
  const input = fixture();
  const parent = await fixtureDirectory(t);
  const addSource = (path: string): PublicationSourceFile => ({
    path,
    sha256: digest('fixture'),
    byteLength: 7,
    async *open() {
      throw new Error('invalid path was opened');
    },
  });
  for (const path of ['README.MD', '.github/workflows/push.yml']) {
    await assert.rejects(
      stagePublicationPackage(parent, { ...input, checked: [...input.checked, addSource(path)] }),
      /reserved namespaces/
    );
  }
  for (const path of [
    '../secret',
    '/absolute',
    'a\\b.txt',
    'a/.GiT/config',
    'git~1/config',
    'AUX.log',
    'line\nbreak',
    'dir /name',
    '.svn/entries',
    'bad\ud800.txt',
    'line\u2028break.txt',
    'paragraph\u2029break.txt',
  ]) {
    await assert.rejects(
      stagePublicationPackage(parent, { ...input, checked: [...input.checked, addSource(path)] }),
      /unsafe/
    );
  }
  for (const path of [
    'Synthetic/exact.lean',
    'Synthetic/Exact.lean',
    'Synthetic/exact.lean/file',
    'SYNTHETIC/addendum.lean',
  ]) {
    await assert.rejects(
      stagePublicationPackage(parent, { ...input, checked: [...input.checked, addSource(path)] }),
      /conflicting/
    );
  }
  await assert.rejects(
    stagePublicationPackage(parent, {
      ...input,
      checked: [...input.checked, addSource('Σ.lean'), addSource('ς.lean')],
    }),
    /conflicting/
  );
  assert.deepEqual(await readdir(parent), []);
});

test('retains source receivers and snapshots reused input buffers before hashing and writing', async (t) => {
  const parent = await fixtureDirectory(t);
  class ReusedBuffer implements PublicationSourceFile {
    path = 'data.txt';
    sha256 = digest('aaaabbbbcccc');
    byteLength = 12;
    #bytes = Buffer.alloc(4);
    async *open() {
      assert.equal(this.path, 'data.txt');
      for (const value of ['aaaa', 'bbbb', 'cccc']) {
        this.#bytes.write(value);
        yield this.#bytes;
      }
      this.#bytes.fill(0);
    }
  }
  const input = fixture();
  const staged = await stagePublicationPackage(parent, { ...input, checked: [...input.checked, new ReusedBuffer()] });
  const actual = await readFile(join(staged.root, 'data.txt'));
  assert.equal(actual.toString(), 'aaaabbbbcccc');
  assert.equal(staged.files.find((file) => file.path === 'data.txt')?.sha256, digest(actual));
});

test('preserves the full checked source transport path allowance', {
  skip:
    process.platform !== 'linux' && 'Requires a filesystem with room for the full transport path and staging prefix.',
}, async (t) => {
  const parent = await fixtureDirectory(t);
  const name = 'a'.repeat(127);
  const path = [...Array.from({ length: 7 }, () => name), 'b'.repeat(128)].join('/');
  assert.equal(path.length, 1024);
  const input = fixture();
  const pkg = await stagePublicationPackage(parent, {
    ...input,
    checked: [...input.checked, source(path, 'deep source')],
  });
  assert.equal(await readFile(join(pkg.root, path), 'utf8'), 'deep source');
});

test('preserves exact source bytes through a local Git commit and clone', async (t) => {
  const parent = await fixtureDirectory(t);
  const input = fixture();
  const pkg = await stagePublicationPackage(parent, {
    ...input,
    checked: [
      ...input.checked.filter((file) => file.path !== 'Synthetic/.gitignore'),
      source('Synthetic/.gitignore', '*.json\n'),
      source('-', 'dash source'),
      source('ident.txt', '$Id$\n'),
      source('Synthetic/ignored.json', 'public\n'),
    ],
  });
  const clone = join(parent, 'clone');
  const globalAttributes = join(parent, 'git-attributes');
  await writeFile(globalAttributes, '* ident\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.autocrlf=true', '-c', `core.attributesfile=${globalAttributes}`, ...args], {
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        HOME: parent,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(parent, 'no-config'),
      },
      cwd: pkg.root,
      stdio: 'pipe',
    });
  git('init', '--quiet', '--template=');
  git('add', '--force', '--', ...pkg.files.map(({ path }) => path));
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Package');
  git('clone', '--quiet', '--', '.', clone);
  for (const file of pkg.files) {
    assert.equal(digest(await readFile(join(clone, file.path))), file.sha256, file.path);
  }
  const manifest = await readFile(join(clone, 'SOURCE_SHA256SUMS'), 'utf8');
  assert.ok(manifest.includes(`${digest('dash source')}  ./-\n`));
});

test('validates rendered links, status claims, trust blocks and mathematical prose', async (t) => {
  const parent = await fixtureDirectory(t);
  const stage = (markdown: string, native = false) => {
    const input = fixture();
    return stagePublicationPackage(
      parent,
      withReadme(markdown, { ...input, proof: { ...input.proof, usesNativeDecide: native } })
    );
  };
  const guide = '[the instructions](REPRODUCE.md)';
  await assert.rejects(
    stage(readme.replace(guide, '![see [guide](REPRODUCE.md)](https://example.test/img.svg)')),
    /must link/
  );
  for (const image of [
    '![diagram](missing.png)',
    '![diagram](../../outside.svg)',
    '[![diagram](missing.svg)](REPRODUCE.md)',
  ]) {
    await assert.rejects(stage(readme + '\n' + image), /missing file/);
  }
  await stage(readme + '\n[package](./)');
  await assert.rejects(
    stage(readme + '\nStatement | Status\n--- | ---\nStronger claim | Formalized\n'),
    /Lean declaration/
  );
  const repeated = readme.replace(noveltyDate + '.', noveltyDate + '. Novelty check date: ' + noveltyDate + '.');
  await stage(repeated);
  await assert.rejects(
    stage(repeated.replace('Novelty check date: ' + noveltyDate, 'Novelty check date: 2026-11-17')),
    /novelty check date/
  );
  for (const block of ['$$i<j>k$$', '$$\ni<j>k\n$$']) {
    await stage(readme + '\n' + block);
    await assert.rejects(stage(readme + '\n' + block + '\n<details>'), /without raw HTML/);
  }
});

test('checks GitHub footnotes, inline math, and corroboration of claims outside the primary table', async (t) => {
  const parent = await fixtureDirectory(t);
  const stage = (value: string) => stagePublicationPackage(parent, withReadme(value));
  const cited = readme.replace('[the instructions](REPRODUCE.md)', 'the instructions[^guide]');
  await stage(cited + '\n[^guide]: [Read the guide](REPRODUCE.md)');
  await assert.rejects(stage(cited + '\n[^guide]: REPRODUCE.md'), /must link/);
  await assert.rejects(
    stage(readme + '\nClaim | Status | Lean declaration\n---|---|---\nStronger result | Formalized | Missing.decl'),
    /Statement/
  );
  for (const math of ['Assume $a<b>c$.', 'For $0<x>y$, the conclusion follows.']) await stage(readme + '\n' + math);
  await assert.rejects(stage(readme + '\n$$x$$ <details> $$'), /without raw HTML/);
  await assert.rejects(stage(readme + '\n$$x$$ [secret](../../outside.md) $$'), /missing file/);
  for (const image of ['![diagram](#trust-model)', '![diagram](mailto:authors@example.test)']) {
    await assert.rejects(stage(readme + '\n' + image), /missing file/);
  }
  await assert.rejects(stage(readme.replace('REPRODUCE.md)', 'REPRODUCE.md/)')), /missing file/);
  await assert.rejects(stage(readme + '\nAudit summary. ' + nativeField + 'used.'), /native_decide/);
  await stage(readme + '\nThere is no native_decide, compiler-trust axiom, or added axiom in these proofs.');
});

test('keeps checked values distinct from Markdown presentation', async (t) => {
  const parent = await fixtureDirectory(t);
  const input = fixture();
  const stage = (value: string, proof = input.proof) =>
    stagePublicationPackage(parent, withReadme(value, { ...input, proof }));
  const cited =
    readme.replace('| Lean | `4.35.0` |', '| Lean | `4.35.0`[^one] |') + '\n[^one]: [Toolchain](TOOLCHAIN.json)';
  await stage(cited);
  await assert.rejects(stage(cited, { ...input.proof, leanVersion: '4.35.01' }), /exact pinned Lean/);
  const spaced = 'Synthetic.«two  spaces»';
  await stage(readme.replace('Synthetic.result', spaced), { ...input.proof, declarations: [spaced] });
  await assert.rejects(
    stage(readme.replace('Synthetic.result', spaced), { ...input.proof, declarations: [spaced.replace('  ', ' ')] }),
    /verified inventory/
  );
  const multiline = 'theorem result :\n  1 = 1 := rfl';
  await stage(readme.replace(statement, multiline).replaceAll('\n', '\r\n'), { ...input.proof, statement: multiline });
  await assert.rejects(stage(readme + '\n### Summary. ' + nativeField + 'used.'), /native_decide/);
  await assert.rejects(
    stage(readme.replace(correspondence, '> This proof uses native_decide. See the reproduction guide.'), {
      ...input.proof,
      usesNativeDecide: true,
    }),
    /trust model/
  );
  await assert.rejects(
    stage(readme + '\nClaim | Lean declaration\n--- | ---\nExtra | Missing.decl'),
    /verified inventory/
  );
  await assert.rejects(
    stage(readme + '\nStatement | Status\n--- | ---\nCheck | Formalized negative control'),
    /Lean declaration/
  );
  await stage(readme.replace('](REPRODUCE.md)', '](/REPRODUCE.md)'));
  for (const math of ['$$$\nx\n$$', '$$\nx\n> $$', '$$\nx\n    $$']) {
    await assert.rejects(stage(readme + '\n' + math), /close its display math/);
  }
  await assert.rejects(stage(readme + '\nClaim $ <!-- hidden -->$ end.'), /without raw HTML/);
});

test('compares explicit trust fields with evidence and leaves the surrounding author prose free', async (t) => {
  const parent = await fixtureDirectory(t);
  const input = fixture();
  const stage = (value: string, native = false) =>
    stagePublicationPackage(
      parent,
      withReadme(value, { ...input, proof: { ...input.proof, usesNativeDecide: native } })
    );
  const trust = (used: boolean) => readme.replace(trustCallout(false), trustCallout(used));
  for (const used of [true, false]) {
    await stage(trust(used), used);
    await assert.rejects(stage(trust(used), !used), /trust model/);
    await assert.rejects(
      stage(trust(used).replace(correspondence, 'A theorem was not checked by the Lean kernel.'), used),
      /trust model/
    );
  }
  await stage(trust(false) + '\nWe used native_decide during prototyping, then removed it before the checked build.');
  await stage(
    trust(false) + '\nOn statement correspondence: an independent model reviewed the theorem against the claim.'
  );
  await assert.rejects(
    stage(trust(false) + '\nAudit summary. Statement correspondence: a human referee checked the theorem.'),
    /trust.model/
  );
  await assert.rejects(
    stage(trust(false) + '\nAudit summary Statement correspondence: a human referee checked the theorem.'),
    /trust.model/
  );
  await stage(trust(false) + '\n\nOn **statement correspondence**: a model reviewed the formalization.');
  for (const spaces of ['  ', '\t', '\u00a0', '\n'])
    await stage(trust(false) + '\n\nOn statement' + spaces + 'correspondence: a model reviewed the formalization.');
  for (const prefix of ['## On ', 'An `audit` on ', 'An [audit](REPRODUCE.md) on ']) {
    await assert.rejects(
      stage(trust(false) + '\n\n' + prefix + 'statement correspondence: a human reviewed it.'),
      /trust.model/
    );
  }
  await assert.rejects(
    stage(trust(false) + '\n\nOn **statement correspondence**: see the report. Statement correspondence: no review.'),
    /trust.model/
  );
  for (const used of [true, false]) {
    const opposite = used ? 'not used.' : 'used.';
    for (const lead of ['> Trust model ', 'The audit summary is ']) {
      await assert.rejects(stage(trust(used) + '\n\n' + lead + nativeField + opposite, used), /native_decide/);
    }
  }
  for (const lead of ['Audit summary\n', 'The audit summary is ']) {
    await assert.rejects(
      stage(trust(true) + '\n' + lead + '**Native evaluation (native_decide):** not used.', true),
      /native_decide/
    );
  }
  await stage(trust(true) + '\nThere is no native_decide in the auxiliary lemma.', true);
  for (const br of ['  \n', '\\\n']) {
    await assert.rejects(
      stage(trust(true) + '\nAuditor summary:' + br + 'Native evaluation (native_decide): not used.', true),
      /native_decide/
    );
  }
  await assert.rejects(
    stage(
      trust(false).replace(
        correspondence,
        'Statement correspondence: a model judged that the Lean statement matches the original problem.'
      )
    ),
    /trust model/
  );
  await assert.rejects(
    stage(trust(false).replace(noveltyDate + '.', noveltyDate + '. The search established that this proof is novel.')),
    /novelty check date/
  );
  await stage(trust(false) + '\nThe audit would fail if the proof used native_decide.');
  await assert.rejects(
    stage(trust(false) + '\nAudit summary. **Native evaluation** (native_decide): used.'),
    /native_decide/
  );
  await assert.rejects(
    stage(trust(true) + '\nAudit summary. Native evaluation (native_decide): not used.', true),
    /native_decide/
  );
  await assert.rejects(stage(trust(false).replace('not used.', 'unknown.')), /trust model/);
  await assert.rejects(
    stage(readme.replace(correspondence, 'The proof was checked by the Lean kernel.')),
    /trust model/
  );
  await assert.rejects(
    stage(readme + '\nStatement | Proof status | Lean declarations\n---|---|---\nStronger | Formalized | Missing.decl'),
    /one Statement/
  );
  for (const url of ['ftp://mirror.example/../../REPRODUCE.md', '//mirror.example/../../REPRODUCE.md']) {
    await assert.rejects(stage(readme.replace('](REPRODUCE.md)', '](' + url + ')')), /URI|must link/);
  }
  const pkg = await stagePublicationPackage(parent, {
    ...input,
    checked: [...input.checked, source('evidence/COM0.txt', 'one'), source('evidence/LPT0', 'two')],
  });
  assert.equal(await readFile(join(pkg.root, 'evidence/COM0.txt'), 'utf8'), 'one');
});
