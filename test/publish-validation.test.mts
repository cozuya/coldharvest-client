import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { crc32, deflateRawSync } from 'node:zlib';
import type { PublicationPackage, PublicationPackageFile } from '../src/launch/publish/package.ts';
import { inspectPublicationMarkdown } from '../src/launch/publish/archive.ts';
import { publicationScanner } from '../src/launch/publish/privacy.ts';
import { inspectPublicationSources, validatePublicationPackage } from '../src/launch/publish/validation.ts';

const exec = promisify(execFile);
const noExclusions = { privateTexts: [], privateFileSha256: [] };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('rendered Markdown is scanned for protected texts across inline markup', () => {
  const scan = publicationScanner({ privateTexts: ['private_fixture phrase'], privateFileSha256: [] });
  for (const text of [
    'private\\_fixture phrase',
    'private&lowbar;fixture phrase',
    'private_**fixture** phrase',
    '> private_fixture\n> phrase',
  ])
    assert.throws(() => inspectPublicationMarkdown(text, scan), /private material/i);
  assert.doesNotThrow(() => inspectPublicationMarkdown('An ordinary public **proof**.', scan));
});

async function fixture(t: TestContext, additions: Record<string, Buffer | string> = {}) {
  const parent = await mkdtemp(join(tmpdir(), 'publish-validation-'));
  t.after(() => rm(parent, { force: true, recursive: true }));
  const root = join(parent, 'staged');
  const files: PublicationPackageFile[] = [];
  const contents = {
    'verify.sh': '#!/bin/sh\nset -eu\ntest "$(cat original/result.txt)" = "public result"\necho replay > build.log\n',
    'original/result.txt': 'public result\n',
    ...additions,
  };
  for (const [path, content] of Object.entries(contents)) {
    const bytes = Buffer.from(content);
    const executable = path === 'verify.sh';
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 });
    await writeFile(join(root, path), bytes, { mode: executable ? 0o700 : 0o600 });
    files.push({ path, sha256: digest(bytes), byteLength: bytes.length, executable });
  }
  const staged: PublicationPackage = { title: 'Claim', root, files };
  return { parent, staged };
}

const neverReplay = {
  async run(): Promise<never> {
    assert.fail('unexpected verification');
  },
};

test('verification evidence attachments are decoded, authenticated and scanned before authoring or replay', async (t) => {
  const phasePath = 'evidence/phase-00000000-0000-4000-8000-000000000001.json';
  const protectedText = 'A private mathematical note retained only in a local proof phase.';
  const exclusions = { privateTexts: [protectedText], privateFileSha256: [] };
  const encodedPhase = (bytes: Buffer, sha256 = digest(bytes)) =>
    JSON.stringify({
      format: 'coldharvest-verification-phase-v1',
      rejectedInventory: {
        files: [
          { relativePath: 'evidence/build.log', byteLength: bytes.length, sha256, base64: bytes.toString('base64') },
        ],
      },
    });
  const privatePhase = await fixture(t, { [phasePath]: encodedPhase(Buffer.from(protectedText + '\n')) });
  await assert.rejects(inspectPublicationSources(privatePhase.staged, exclusions), /private material/);
  await assert.rejects(
    validatePublicationPackage(privatePhase.parent, privatePhase.staged, exclusions, neverReplay),
    /private material/
  );
  const publicLog = Buffer.from('The synthetic first proof attempt did not elaborate.\n');
  const valid = await fixture(t, { [phasePath]: encodedPhase(publicLog) });
  await inspectPublicationSources(valid.staged, exclusions);
  const invalid = await fixture(t, { [phasePath]: encodedPhase(publicLog, '0'.repeat(64)) });
  await assert.rejects(inspectPublicationSources(invalid.staged, exclusions), /differs from its inventory/);
});

test('a clean replay runs the fixture script and publishes the separately scanned bytes', async (t) => {
  const { parent, staged } = await fixture(t);
  let ran = false;
  const clean = await validatePublicationPackage(parent, staged, noExclusions, {
    async run(root, entry) {
      assert.notEqual(root, staged.root);
      // This test controls the script bytes. Product callers supply the #70 confined runner.
      await exec(entry, [], { cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root } });
      assert.equal(await readFile(join(root, 'build.log'), 'utf8'), 'replay\n');
      await writeFile(join(root, 'original/result.txt'), 'modified in runner');
      await writeFile(join(staged.root, 'original/result.txt'), 'modified after scanning');
      ran = true;
      return { exitCode: 0 };
    },
  });
  assert.ok(ran);
  assert.deepEqual(clean.files, staged.files);
  assert.equal(await readFile(join(clean.root, 'original/result.txt'), 'utf8'), 'public result\n');
  assert.deepEqual((await readdir(clean.root)).sort(), ['original', 'verify.sh']);
  assert.equal((await readdir(parent)).length, 2);
});

test('refuses content, length, mode, missing files, extra entries and links before replay', async (t) => {
  for (const mutate of [
    (path: string) => writeFile(path, 'PUBLIC RESULT\n'),
    (path: string) => writeFile(path, 'x'),
    (path: string) => chmod(path, 0o700),
    (path: string) => rm(path),
    (path: string) => mkdir(join(dirname(path), 'extra')),
    (path: string) => writeFile(join(dirname(path), 'extra'), ''),
    (path: string) => link(path, join(dirname(dirname(dirname(path))), 'external')),
    async (path: string) => {
      await rm(path);
      await symlink('../verify.sh', path);
    },
  ]) {
    const { parent, staged } = await fixture(t);
    await mutate(join(staged.root, 'original/result.txt'));
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /differs/);
    assert.ok((await readdir(parent)).every((name) => !name.startsWith('publication-')));
  }
});

test('scans public filenames and every file including binary and chunk boundaries without disclosing hits', async (t) => {
  const knownPaper = 'Private mathematical source '.repeat(4000) + 'End.';
  const credential = 'ghp_' + 'z'.repeat(34);
  const opaque = Buffer.from([0x91, 0x90, 0x88]);
  const exclusions = { privateTexts: [knownPaper, 'private"excerpt'], privateFileSha256: [digest(opaque)] };
  const privateHistory = {
    attemptId: 'a',
    publication: {
      repo: 'https://github.com/synthetic-user/checked-proof',
      visibilityAtCreation: 'private',
      verifyCheckId: 'v',
      noveltyCheckId: 'n',
      email: { to: [], subject: 'Synthetic draft', body: 'Copyable draft' },
    },
  };

  for (const [path, bytes] of [
    ['evidence/private.log', Buffer.concat([Buffer.alloc(65530), Buffer.from('coldharvestDevelopmentCheckout')])],
    ['scripts/install-lean.sh', 'export GH_TOKEN=' + credential],
    ['original/notes.txt', 'preface: ' + knownPaper + ' postscript'],
    ['original/notes.txt', JSON.stringify({ text: 'private"excerpt' })],
    ['original/source.bin', opaque],
    ['original/.ch/manifest.json', '{}'],
    ['original/.coldharvest', 'state'],
    ['original/usage-ledger.json', '{}'],
    ['original/publication-intent.json', '{}'],
    ['original/publication-history.json', '{}'],
    ['original/publication-receipt.json', '{}'],
    ['original/renamed.txt', JSON.stringify(privateHistory)],
    ['original/renamed.txt', JSON.stringify({ guestReceipt: 'g'.repeat(43) })],
    ['original/report.md', '# Synthetic request\n' + JSON.stringify({ guestReceipt: 'g'.repeat(43) })],
    ['original/renamed.json', '{"guest\\u0052eceipt":"' + 'g'.repeat(43) + '"}'],
    ['original/report.md', '# Report\n\n' + JSON.stringify(privateHistory, null, 2) + '\n'],
    [
      'original/renamed.txt',
      JSON.stringify({
        repo: 'https://github.com/synthetic-user/checked-proof',
        visibilityAtCreation: 'private',
        commit: 'a'.repeat(40),
      }),
    ],
    ['original/renamed.txt', '{"format":"coldharvest-usage-ledger-v1"}'],
    ['original/http-2.json', '{}'],
    ['evidence/response-2.finalizing.sse', 'fixture'],
    ['original/full-texts/source', 'fixture'],
    ['original/' + credential, 'benign'],
    ['REPRODUCE.md', '-----BEGIN OPENSSH PRIVATE KEY-----'],
  ] as const) {
    const { parent, staged } = await fixture(t, { [path]: bytes });
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), {
      message: 'Publication refused because the package contains private material.',
    });
    assert.deepEqual(await readdir(parent), ['staged']);
  }
});

test('records the scanned inputs before allocating a replay copy, and scans the resulting certificate', async (t) => {
  const { parent, staged } = await fixture(t, { 'evidence/verification.json': '{}', PACKAGE_SHA256SUMS: 'fixture' });
  const fingerprint = 'a'.repeat(64);
  const certificate = Buffer.from(
    JSON.stringify({
      format: 'coldharvest-proof-export-v1',
      receiptSha256: digest(Buffer.from('{}')),
      exportSha256: fingerprint,
    }) + '\n'
  );
  let cleared = false;
  const runner = {
    proofExportSha256: fingerprint,
    async onScanned(files: readonly PublicationPackageFile[]) {
      assert.equal(files.find((entry) => entry.path === 'evidence/proof-export.json')?.sha256, digest(certificate));
      assert.equal(
        (await readdir(parent)).some((name) => name.startsWith('publication-replay-')),
        false
      );
      cleared = true;
    },
    async run(root: string) {
      assert.deepEqual(await readFile(join(root, 'evidence/proof-export.json')), certificate);
      assert.ok(
        (await readFile(join(root, 'PACKAGE_SHA256SUMS'), 'utf8')).includes(
          digest(certificate) + '  evidence/proof-export.json'
        )
      );
      assert.equal(cleared, true);
      return { exitCode: 0 };
    },
  };
  await assert.rejects(
    validatePublicationPackage(parent, staged, { privateFileSha256: [digest(certificate)], privateTexts: [] }, runner),
    /private material/i
  );
  assert.equal(cleared, false);
  const checked = await validatePublicationPackage(parent, staged, noExclusions, runner);
  assert.deepEqual(await readFile(join(checked.root, 'evidence/proof-export.json')), certificate);
  assert.ok(
    (await readFile(join(checked.root, 'PACKAGE_SHA256SUMS'), 'utf8')).includes(
      digest(certificate) + '  evidence/proof-export.json'
    )
  );
});

test('runner failure and cancellation discard both copies and preserve the staged package', async (t) => {
  const { parent, staged } = await fixture(t);
  for (const run of [
    async () => ({ exitCode: 1 }),
    async () => ({ exitCode: null }),
    async () => {
      throw new Error('runner unavailable');
    },
  ]) {
    await assert.rejects(
      validatePublicationPackage(parent, staged, noExclusions, { run }),
      /verification failed|runner unavailable/
    );
    assert.deepEqual(await readdir(parent), ['staged']);
  }
});

test('accepts mathematical prose and public logs; fails closed on private launch state, native captures and decoded text', async (t) => {
  const phrase = 'α😀: private input';
  const escaped = '\\u03b1\\ud83d\\ude00: private input';
  const exclusions = { privateTexts: [phrase], privateFileSha256: [] };
  const { parent, staged } = await fixture(t, {
    'original/task-specific-heuristic.txt':
      'Basic inequalities. Basic decision-making. A risk-adjusted_bound_lemma_v2.',
    'evidence/computation.log': '{"format":"coldharvest-computation-log-v1"}',
  });
  await validatePublicationPackage(parent, staged, exclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  for (const [name, data] of [
    ['original/launch-accounts.json', '{}'],
    ['original/launch-journals/attempt', 'state'],
    ['original/.docker/config.json', '{"auths":{}}'],
    ['original/.kube/config', 'state'],
    ['evidence/build.log', '{"format":"coldharvest-computation-record-v4"}'],
    ['evidence/build.log', '{"method":"item/completed","params":{}}'],
    ['evidence/build.log', '{"message":{"content":[]},"parent_tool_use_id":null,"session_id":"x","type":"assistant"}'],
    ['evidence/build.log', 'Authorization: Basic YTpi'],
    ['evidence/build.log', 'https://' + 'a'.repeat(70000) + ':secret@private.test/'],
    ['original/paper.json', ' '.repeat(65533) + '"' + escaped + '"'],
    ['original/paper.json', JSON.stringify({ embedded: JSON.stringify({ encoded: escaped }) })],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, exclusions, neverReplay),
      /private material/
    );
  }
  await assert.rejects(
    validatePublicationPackage(parent, { ...staged, title: phrase }, exclusions, neverReplay),
    /private material/
  );
});

test('checks names, decoded bytes and digests in ZIP evidence and keeps clean original archives byte-exact', async (t) => {
  const { ZipWriter, Uint8ArrayWriter, Uint8ArrayReader } = await import('@zip.js/zip.js');
  async function zip(name: string, bytes: Buffer) {
    const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await writer.add(name, new Uint8ArrayReader(bytes));
    return Buffer.from(await writer.close());
  }
  const paper = Buffer.from('excluded binary material');
  const exclusions = { privateFileSha256: [digest(paper)], privateTexts: [] };
  for (const bytes of [
    await zip('report.txt', paper),
    await zip('nested.zip', await zip('renamed', paper)),
    await zip('.ch/state', Buffer.from('{}')),
    await zip('log', Buffer.from('coldharvestDevelopmentCheckout')),
  ]) {
    const { parent, staged } = await fixture(t, { 'original/data.bin': bytes });
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), /private material/);
  }
  const bytes = await zip('public-result.txt', Buffer.from('public result'));
  const { parent, staged } = await fixture(t, { 'original/artifacts.zip': bytes });
  const checked = await validatePublicationPackage(parent, staged, exclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  assert.deepEqual(await readFile(join(checked.root, 'original/artifacts.zip')), bytes);
});

test('supports UTF-16 reports and the public dependency and metadata spellings used in reproduction', async (t) => {
  const phrase = 'α and a protected excerpt';
  const exclusions = { privateTexts: [phrase], privateFileSha256: [] };
  for (const content of [
    Buffer.from('\ufeff' + phrase, 'utf16le'),
    Buffer.from('\ufeff' + phrase, 'utf16le').swap16(),
    '{"headers":[{"name":"Authorization","value":"Bearer fixture-only"}]}',
    '{"headers":[{"name":"Set-Cookie","value":"session=fixture"}]}',
    JSON.stringify({ outcomeSha256: '1'.repeat(64), execution: 'fixture' }),
    '{"type":"system","subtype":"init","session_id":"test-session"}',
  ]) {
    const { parent, staged } = await fixture(t, { 'evidence/build.log': content });
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), /private material/);
  }
  const { parent, staged } = await fixture(t, {
    'original/source.py': 'api_key = os.environ["OPENAI_API_KEY"]',
    'original/lookup.txt': 'Use api_key=YOUR_KEY or api_key=YOUR_API_KEY.',
    'lakefile.toml': 'url = "ssh://git@github.com/leanprover/lean4.git"',
    'evidence/build.log': Buffer.from('\ufeffpublic report', 'utf16le').swap16(),
  });
  await validatePublicationPackage(parent, staged, exclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
});

test('reports an uninspectable attachment and removes read-only output from the replay', async (t) => {
  for (const [path, value] of [
    ['original/notes.ipynb', '{"outputs":[{"data":{"application/pdf":"Zml4dHVyZQ=="}}]}'],
    ['original/unknown.bin', Buffer.from([0x89, 0x52, 0, 0x92])],
    ['original/public.pdf', '%PDF-1.7\n'],
  ] as const) {
    const { parent, staged } = await fixture(t, { [path]: value });
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /attachment/);
    assert.deepEqual(await readdir(parent), ['staged']);
  }
  const { parent, staged } = await fixture(t);
  const approved = await validatePublicationPackage(parent, staged, noExclusions, {
    async run(root) {
      await chmod(join(root, 'original'), 0o400);
      return { exitCode: 0 };
    },
  });
  assert.deepEqual(new Set(await readdir(parent)), new Set(['staged', approved.root.slice(parent.length + 1)]));
});

// Minimal ZIP writer for record shapes ordinary tools emit (Python's deflated directories)
// and for metadata outside the member streams.
function handZip(
  entries: {
    name: string;
    data?: Buffer;
    deflate?: boolean;
    extra?: Buffer;
    comment?: Buffer;
    size?: number;
    descriptor?: boolean;
    rawName?: Buffer;
  }[],
  beforeEnd = Buffer.alloc(0),
  archiveComment = Buffer.alloc(0)
) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data = Buffer.alloc(0), deflate = false, extra = Buffer.alloc(0), ...more } of entries) {
    const comment = more.comment ?? Buffer.alloc(0);
    const nameBytes = more.rawName ?? Buffer.from(name);
    const stored = deflate ? deflateRawSync(data) : data;
    const fields = (signature: number, size: number) => {
      const header = Buffer.alloc(size);
      header.writeUInt32LE(signature);
      return header;
    };
    const local = fields(0x04034b50, 30);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(more.size === undefined ? crc32(data) : 0, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(more.size ?? data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const central = fields(0x02014b50, 46);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    local.copy(central, 10, 8, 30);
    central.writeUInt16LE(comment.length, 32);
    central.writeUInt32LE(name.endsWith('/') ? 0x10 : 0, 38);
    central.writeUInt32LE(offset, 42);
    // Java-style streaming: sizes and CRC follow the data in a signed descriptor.
    const descriptor = Buffer.alloc(more.descriptor ? 16 : 0);
    if (more.descriptor) {
      central.writeUInt16LE(8, 8);
      local.writeUInt16LE(8, 6);
      local.copy(descriptor, 4, 14, 26);
      local.fill(0, 14, 26);
      descriptor.writeUInt32LE(0x08074b50);
    }
    const record = Buffer.concat([local, nameBytes, extra, stored, descriptor]);
    locals.push(record);
    centrals.push(Buffer.concat([central, nameBytes, extra, comment]));
    offset += record.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(archiveComment.length, 20);
  return Buffer.concat([...locals, directory, beforeEnd, end, archiveComment]);
}

test('accepts public solve logs, environment lookups, deflated directories and overlap context', async (t) => {
  const command = 'write_stdin ' + JSON.stringify({ session_id: '3', chars: 'print(1)\n' });
  const bytes = handZip([
    { name: 'results/', deflate: true },
    { name: 'results/public.txt', data: Buffer.from('public result'), deflate: true },
  ]);
  const { parent, staged } = await fixture(t, {
    'original/files/solve-1/.coldharvest/computation-log.json': JSON.stringify({ commands: [{ command }] }),
    'original/helper.py': 'api_key = os.getenv("OPENAI_API_KEY")',
    'original/notebook.ipynb':
      '{"cells":[{"outputs":[{"data":{"text/plain":"1","application/json":{},"image/svg+xml":"<svg/>"}}]}],"nbformat":4}',
    'original/results.zip': bytes,
  });
  const checked = await validatePublicationPackage(parent, staged, noExclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  assert.deepEqual(await readFile(join(checked.root, 'original/results.zip')), bytes);
  // File reads arrive in 64 KiB chunks; the retained overlap starts at varying characters of a benign word.
  for (let padding = 65140; padding < 65160; padding++) {
    const candidate = await fixture(t, {
      'original/lemma.txt': 'x'.repeat(padding) + 'risk-adjusted_bound_lemma_v2' + 'y'.repeat(1000),
    });
    await validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, {
      async run() {
        return { exitCode: 0 };
      },
    });
  }
});

test('refuses split long cookies, header and secret-key forms, private records and line-ending variants', async (t) => {
  const exclusions = { privateTexts: ['first protected line\nsecond protected line'], privateFileSha256: [] };
  for (const [name, data] of [
    ['evidence/build.log', 'x'.repeat(65036) + '{"cookie": "' + 's'.repeat(1000) + '"}'],
    ['evidence/build.log', 'GET / HTTP/1.1\nCookie: theme=dark; session=fixture'],
    ['evidence/build.log', 'INFO Set-Cookie: session=fixture; Secure'],
    ['evidence/build.log', 'AWS_SECRET_ACCESS_KEY=fixtureSecretValue0'],
    ['evidence/build.log', '{"inputSha256":"' + 'a'.repeat(64) + '","startedAt":"2026-11-20T00:00:00.000Z"}'],
    [
      'evidence/build.log',
      '{"command":"codex","harness":"codex","initializedVersion":null,"path":"/opt/codex","preparedVersion":"1","version":"1"}',
    ],
    ['original/dispatch.json', '{}'],
    ['original/harness.json', '{}'],
    ['original/files/solve-1/.coldharvest', 'index'],
    ['original/files/solve-1/.coldharvest/run.json', '{}'],
    ['original/notes.txt', 'first protected line\r\nsecond protected line'],
    ['original/notes.txt', 'x'.repeat(65536 - 21) + 'first protected line\r\nsecond protected line'],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, exclusions, neverReplay),
      /private material/,
      name
    );
  }
});

test('refuses attachments under any binary media type and ZIP metadata outside member streams', async (t) => {
  const signature = Buffer.concat([
    Buffer.from([0x50, 0x4b, 5, 5, 30, 0]),
    Buffer.from('coldharvestDevelopmentCheckout'),
  ]);
  const timestamp = Buffer.from([0x55, 0x54, 5, 0, 1, 0, 0, 0, 0]);
  for (const [path, value] of [
    ['original/notes.ipynb', '{"cells":[{"attachments":{"a.webp":{"image/webp":"Zml4dHVyZQ=="}}}]}'],
    ['original/report.md', '![x](data:;base64,Zml4dHVyZQ==)'],
    ['original/report.md', '![x](data:image/png;name=x.png;base64,Zml4dHVyZQ==)'],
    ['original/a.zip', handZip([{ name: 'public.txt', data: Buffer.from('public') }], signature)],
    [
      'original/a.zip',
      handZip([{ name: 'public.txt', data: Buffer.from('public'), extra: Buffer.concat([timestamp, timestamp]) }]),
    ],
  ] as const) {
    const { parent, staged } = await fixture(t, { [path]: value });
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /attachment/, path);
  }
});

test('accepts schemas, references and deeply escaped public source; refuses round-4 credential and attachment forms', async (t) => {
  const tex = 'write_stdin ' + JSON.stringify({ session_id: '3', chars: 'tex = tex.replace("\\\\\\\\frac", "/")\n' });
  const { parent, staged } = await fixture(t, {
    'original/files/solve-1/.coldharvest/computation-log.json': JSON.stringify({ commands: [{ command: tex }] }),
    'original/openapi.json': '{"responses":{"200":{"content":{"application/pdf":{"schema":{"type":"string"}}}}}}',
    'original/login.py': 'password = getpass.getpass()\nnext_token = lexer.advance()\n',
    'original/workflow.yml': 'password: ${{ secrets.DB_PASSWORD }}\n{"api_key": "${OPENAI_API_KEY}"}\n',
    'original/public.asc': '-----BEGIN PGP PUBLIC KEY BLOCK-----\n',
  });
  await validatePublicationPackage(parent, staged, noExclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  const exclusions = { privateTexts: ['first protected line\nsecond protected line'], privateFileSha256: [] };
  for (const [name, data] of [
    ['original/config.py', 'password = "a!b@c#d$e%"'],
    ['evidence/build.log', 'run --api-key fixtureValue123'],
    ['original/setup.py', 'env["API_KEY"] = "fixtureValue123"'],
    ['original/cookies.txt', '# Netscape HTTP Cookie File\n'],
    ['original/jar', '.example.com\tTRUE\t/\tFALSE\t1800000000\tsession\tfixture\n'],
    ['original/key.asc', '-----BEGIN PGP PRIVATE KEY BLOCK-----\n'],
    ['evidence/build.log', '{"apiKeySource":"none","session_id":"x","subtype":"init","type":"system"}'],
    ['evidence/build.log', 'Authorization: \x1b[1mBearer fixtureCredential\x1b[0m'],
    ['original/n.ipynb', JSON.stringify({ cells: [{ source: ['first protected line\n', 'second protected line'] }] })],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, exclusions, neverReplay),
      /private material/,
      name
    );
  }
  const zip64Surplus = Buffer.from([1, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  for (const [path, value] of [
    ['original/report.md', '![x](data:text/plain,private%20text)'],
    ['original/a.zip', handZip([{ name: 'p.txt', data: Buffer.from('public'), comment: Buffer.from([0, 1, 2]) }])],
    ['original/a.zip', handZip([{ name: 'p.txt', data: Buffer.from('public'), extra: zip64Surplus }])],
    ['original/a.zip', handZip([{ name: 'd/', data: Buffer.alloc(1 << 20), deflate: true, size: 0 }])],
  ] as const) {
    const candidate = await fixture(t, { [path]: value });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
      /attachment/,
      path
    );
  }
});

test('scans raw terminal bytes and long split signatures; separates declarations and references from literals', async (t) => {
  const exclusions = { privateTexts: ['first protected line'], privateFileSha256: [] };
  const jwt = 'eyJ' + 'h'.repeat(447) + '.eyJ' + 'p'.repeat(20);
  const jar = 'd'.repeat(200) + '.test\tTRUE\t/' + 'p'.repeat(200) + '\tFALSE\t1800000000\tsession\tfixture\n';
  for (const [name, data] of [
    ['evidence/build.log', '\x1b]0;GH_TOKEN=ghp_' + 'a'.repeat(36) + '\x1b\\'],
    ['evidence/build.log', '\x1b]8;;https://h.test/?access_token=abcdefgh12345\x1b\\link\x1b]8;;\x1b\\'],
    ['evidence/build.log', 'title \x1b]2;first protected line\x1b\\ end'],
    ['evidence/build.log', 'x'.repeat(65536 - 450) + ' ' + jwt],
    ['original/jar', 'x'.repeat(65130) + '\n' + jar + 'z'.repeat(1000)],
    ['original/config.py', 'password = "hunter2"'],
    ['original/session.json', '{"accessToken": "opaque", "refreshToken": "opaque"}'],
    ['original/config.py', 'password = "getpass(hunter2)"'],
    ['original/n.json', JSON.stringify({ cells: [{ source: ['first protected ', 'line'] }], nbformat: 4 })],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, exclusions, neverReplay),
      /private material/,
      name
    );
  }
  for (const [path, value] of [
    ['original/mail.eml', 'Content-Type: application/pdf\nContent-Transfer-Encoding: base64\n\nZml4dHVyZQ==\n'],
    ['original/note.asc', '-----BEGIN PGP MESSAGE-----\n\nhQEMA\n-----END PGP MESSAGE-----\n'],
  ] as const) {
    const candidate = await fixture(t, { [path]: value });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
      /attachment/,
      path
    );
  }
  const log = Buffer.from('{"commands":[]}');
  const { parent, staged } = await fixture(t, {
    'original/audit.py':
      'def f(api_key: Optional[str] = None):\n    x = {"api_key": cfg.api_key_value}\n    api_key = configuration.api_key\n',
    'original/Key.lean': 'structure Keys where\n  secret_key : ByteArray\n  private_key = publicKeyFn x\n',
    'original/openapi.json': '{"parameters":[{"name":"Authorization","in":"header","schema":{"type":"string"}}]}',
    'original/dialogue.json': '[{"type":"assistant","text":"The bound holds."}]',
    'original/solve.zip': handZip([
      { name: 'files/solve-1/.coldharvest/' },
      { name: 'files/solve-1/.coldharvest/computation-log.json', data: log },
    ]),
    'original/java.zip': handZip([
      { name: 'dir/', deflate: true, descriptor: true },
      { name: 'dir/public.txt', data: Buffer.from('public result'), deflate: true },
    ]),
  });
  await validatePublicationPackage(parent, staged, exclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
});

test('accepts compact code, header references, declared types, terminal titles and CP437 names; refuses round-6 forms', async (t) => {
  const { parent, staged } = await fixture(t, {
    'original/plot.py': 'def f(data:int, x): ...\nf = lambda data:sum(data), 1\n',
    'original/bundle.js': '({data:e,ok:!0});const o = {data:[1,2], b:3};',
    'original/client.py': 'headers = {"Authorization": "Bearer " + token}\n',
    'REPRODUCE.md': 'Send `Authorization: Bearer YOUR_TOKEN` or `Authorization: Bearer ...`.\n',
    'original/keys.ts': 'interface Keys { privateKey: Uint8Array }\n',
    'evidence/build.log': '\x1b]0;lake build\x07Build completed successfully.\n',
    'original/docker.json': '{"credsStore":"desktop","auths":{"ghcr.io":{}}}',
    'original/names.zip': handZip([
      { name: 'cafe.txt', rawName: Buffer.from([0x63, 0x61, 0x66, 0x82]), data: Buffer.from('public') },
    ]),
  });
  await validatePublicationPackage(parent, staged, noExclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  const exclusions = { privateTexts: ['\ufeffprotected source'], privateFileSha256: [] };
  for (const [name, data] of [
    ['evidence/build.log', 'mysql --password hunter'],
    ['original/session.har', '{"headers":[{"value":"Bearer opaque","name":"Authorization"}]}'],
    ['original/config.json', '{"auths":{"ghcr.io":{"auth":"dXNlcjpwYXNz"}}}'],
    ['original/refused.json', '{}'],
    ['original/report.txt', 'protected source and more'],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, exclusions, neverReplay),
      /private material/,
      name
    );
  }
  for (const [path, value] of [
    ['original/session.har', '{"content":{"mimeType":"application/pdf","text":"Zml4","encoding":"base64"}}'],
    [
      'original/large.json',
      Buffer.concat([Buffer.from('{"rows":"'), Buffer.alloc(64 * 1024 * 1024, 0x61), Buffer.from('"}')]),
    ],
  ] as const) {
    const candidate = await fixture(t, { [path]: value });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
      /attachment/,
      path
    );
  }
});

test('refuses client spool records, journals and round-7 credential forms; accepts slices, expansions and CP437 comments', async (t) => {
  const { parent, staged } = await fixture(t, {
    'original/slice.py': 'values[data:, :]\n',
    'original/client.json': '{"headers":{"Authorization": "Bearer ${API_TOKEN}"}}',
    'original/legacy.zip': handZip(
      [{ name: 'p.txt', data: Buffer.from('public') }],
      undefined,
      Buffer.from([0x63, 0x61, 0x66, 0x82])
    ),
  });
  await validatePublicationPackage(parent, staged, noExclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  for (const [name, data] of [
    ['original/submissions.ndjson', '{}\n'],
    ['original/submitted.json', '{}'],
    ['original/request.pending.json', '{}'],
    ['original/acct.json', '{"version":2,"accountId":"acct-1","latest":null,"invocations":[]}'],
    ['evidence/build.log', 'DB_PASSWORD=Summer2024'],
    ['evidence/build.log', 'Open http://localhost:8888/lab?token=0123abcd4567ef89'],
    ['evidence/argv.json', '["mysql","--password","opaque"]'],
    ['original/session.har', '{"headers":[{"name":"Authorization","comment":"captured","value":"Bearer opaque"}]}'],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
      /private material/,
      name
    );
  }
  for (const [path, value] of [
    ['original/report.rtf', '{\\rtf1{\\pict\\pngblip 89504e47}}'],
    ['original/report.zip', handZip([{ name: '[Content_Types].xml', data: Buffer.from('<Types/>') }])],
    ['original/padded.json', Buffer.concat([Buffer.alloc(64 * 1024 * 1024 + 1, 0x20), Buffer.from('{}')])],
  ] as const) {
    const candidate = await fixture(t, { [path]: value });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
      /attachment/,
      path
    );
  }
});

test('scans legacy archive comments and entity-encoded text; refuses client config records and document packages', async (t) => {
  const { parent, staged } = await fixture(t, {
    'original/har.json': '{"headers":[{"name":"Authorization","value":"Bearer ${API_TOKEN}"}]}',
    'original/login.py': 'pw = getpass.getpass("Password: ")\n',
  });
  await validatePublicationPackage(parent, staged, noExclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  const exclusions = { privateTexts: ['A < B holds'], privateFileSha256: [] };
  const legacy = Buffer.concat([Buffer.from([0x82, 0x20]), Buffer.from('GH_TOKEN=ghp_' + 'a'.repeat(36))]);
  for (const [name, data] of [
    ['original/legacy.zip', handZip([{ name: 'p.txt', data: Buffer.from('public') }], undefined, legacy)],
    ['original/har.json', '{"headers":[{"name":"Authorization","value":" Bearer opaque"}]}'],
    ['original/figure.svg', '<svg><text>A &lt; B holds</text></svg>'],
    ['original/config.yml', 'DB_PASSWORD: Summer2024\n'],
    ['original/route-check.json', '{}'],
    ['original/settlement.json', '{}'],
    ['original/SUBMISSIONS.NDJSON', '{}\n'],
    ['original/check.json', '{"format":"route-check-v1"}'],
    ['original/backup.json', '{"keys":{"openai":null,"anthropic":{"key":"opaque"}}}'],
  ] as const) {
    const candidate = await fixture(t, { [name]: data });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, exclusions, neverReplay),
      /private material/,
      name
    );
  }
  const odt = handZip([
    { name: 'mimetype', data: Buffer.from('application/vnd.oasis.opendocument.text') },
    { name: 'content.xml', data: Buffer.from('<text:p>public</text:p>') },
  ]);
  const candidate = await fixture(t, { 'original/report.odt': odt });
  await assert.rejects(
    validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
    /attachment/
  );
});

test('checks novelty journals, Codex frames, rendered markup, header shapes and config files; accepts compact code', async (t) => {
  const { parent, staged } = await fixture(t, {
    'original/slice.py': 'values[data:,0]\n',
    'original/app.js': 'const r={data:{"id":1}};\n',
    'original/cors.json': '{"allowHeaders":["Authorization","Content-Type"]}',
    'original/config.yml': 'password: null\napi_key: ${API_KEY}\n',
  });
  await validatePublicationPackage(parent, staged, noExclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  const exclusions = { privateTexts: ['protected passage'], privateFileSha256: [] };
  for (const [name, data] of [
    ['original/pending.json', '{"version":1,"check":{"id":"c1","attemptId":"a1"}}'],
    ['evidence/build.log', '{"method":"item/commandExecution/outputDelta","params":{}}'],
    ['original/figure.svg', '<svg><text><tspan>protected </tspan><tspan>passage</tspan></text></svg>'],
    ['original/docker.json', '{"auths":{"a.io":{},"b.io":{"auth":"dXNlcjpwYXNz"}}}'],
    ['original/session.har', '{"headers":[{"name":"x-api-key","value":"opaque"}]}'],
    ['original/headers.json', '{"authorization":["Bearer opaque"]}'],
    ['original/raw.json', '{"rawHeaders":["Cookie","sid=abcdef0123456789"]}'],
    ['original/client.py', 'headers=[("Authorization", "Bearer abcdef0123456789")]\n'],
    ['original/npmrc.txt', '//registry.npmjs.org/:_authToken=abcdef0123456789\n'],
    ['evidence/log.ndjson', '{"a":1}\n{"headers":[{"name":"Authorization","comment":"x","value":"Bearer opaque"}]}\n'],
    ['original/docker-compose.yml', 'environment:\n  POSTGRES_PASSWORD: lettersonly\n'],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, exclusions, neverReplay),
      /private material/,
      name
    );
  }
  for (const [path, value] of [
    ['original/page.html', '<img src="data:image/png;base64,\niVBORw0KGgo=">'],
    ['original/buffer.json', '{"type":"Buffer","data":[1,2,3]}'],
  ] as const) {
    const candidate = await fixture(t, { [path]: value });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
      /attachment/,
      path
    );
  }
});

test('keeps parsed JSON Lines records, Codex raw frames, typed initializers and index rows; accepts header lists and shell lookups', async (t) => {
  const { parent, staged } = await fixture(t, {
    'original/cors.json': '{"allowHeaders":["Authorization","Content-MD5"]}',
    'original/app.js': 'const value = { data: {"id": 1} };\n',
    'original/run.sh': 'api_key="$(read_password)"\n',
    'original/config.yml': 'password:\nusername: researcher\n',
    'original/figure.svg': '<svg><text>a<b and c<d</text></svg>',
  });
  await validatePublicationPackage(parent, staged, noExclusions, {
    async run() {
      return { exitCode: 0 };
    },
  });
  for (const [name, data] of [
    [
      'evidence/log.ndjson',
      '{"value":"Bearer abcdefghijklmnop123","comment":"x","name":"Authorization"}\n{"truncated":\n',
    ],
    [
      'evidence/build.log',
      '[INFO] start\n{"headers":[{"name":"Authorization","comment":"x","value":"Bearer opaque"}]}\n',
    ],
    [
      'evidence/runner.log',
      'Build started\r\n' +
        ' '.repeat(65536 - 30) +
        '{"name":"Authorization","trace":"fixture","value":"opaque-session-fixture"}',
    ],
    ['evidence/codex.log', '{"method":"rawResponseItem/completed","params":{}}'],
    ['original/client.py', 'api_key: str = "opaque-literal"\n'],
    [
      'original/index.jsonl',
      '{"version":1,"participantId":"p1","resultsPath":"/home/x/run","noveltyCheck":[],"verified":null}\n',
    ],
  ]) {
    const candidate = await fixture(t, { [name!]: data! });
    await assert.rejects(
      validatePublicationPackage(candidate.parent, candidate.staged, noExclusions, neverReplay),
      /private material/,
      name
    );
  }
});

test('refuses signed URLs in copied files and ZIP members before replay', async (t) => {
  const signature = 'https://files.example.test/file?%58-Amz-Signature=synthetic-fixture';
  for (const additions of [
    { 'docs/result.md': 'x'.repeat(65536 - signature.indexOf('Signature')) + ' ' + signature },
    {
      'original/redirect.md':
        'https://papers.example.test/?url=' +
        encodeURIComponent('https://files.example.test/file?sig=synthetic-fixture&edition=2'),
    },
    {
      'original/empty-field-redirect.md':
        'https://papers.example.test/?url=' +
        encodeURIComponent('https://files.example.test/file?page=&X-Amz-Signature=synthetic-fixture'),
    },
    { 'original/relative.html': '<a href="./file?page=1&sig=synthetic-fixture">Reference</a>' },
    { 'original/query-only.html': '<a href="?sig=synthetic-fixture">Reference</a>' },
    { 'original/long.txt': 'https://files.example.test/' + 'a'.repeat(70_000) + '?sig=synthetic-fixture' },
    { 'original/archive.zip': handZip([{ name: 'source.md', data: Buffer.from('See ' + signature), deflate: true }]) },
  ] as Record<string, string | Buffer>[]) {
    const { parent, staged } = await fixture(t, additions);
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /shareable URL/);
  }
});

test('allows source-language references with the same spelling as URL parameters', async (t) => {
  const code = 'int &sig=result;\n';
  const { parent, staged } = await fixture(t, { 'original/result.cpp': code });
  const checked = await validatePublicationPackage(parent, staged, noExclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  assert.equal(await readFile(join(checked.root, 'original/result.cpp'), 'utf8'), code);
});

test('applies the publication URL policy to materialized text and archive members', async (t) => {
  const protectedText = 'A synthetic excluded passage';
  const exclusions = { ...noExclusions, privateTexts: [protectedText] };
  const publicUrl = 'https://papers.example.test/reference?edition=2';
  const withSession = publicUrl + '&PHPSESSID=synthetic-fixture';
  const params = 'note=' + encodeURIComponent(protectedText);
  const cases = [
    { 'PROOF.md': '[Paper](' + withSession + ')' },
    { 'original/reference.txt': 'x'.repeat(65536 - 12) + ' ' + publicUrl + '&' + params },
    { 'original/reference.md': '[Paper](appendix.html?' + params + ')' },
    { 'original/reference.html': '<a href="appendix.html?' + params + '">Paper</a>' },
    {
      'original/archive.zip': handZip([{ name: 'source.md', data: Buffer.from('See ' + withSession), deflate: true }]),
    },
  ] as Record<string, string | Buffer>[];
  for (const additions of cases) {
    const { parent, staged } = await fixture(t, additions);
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), /shareable URL/);
  }
  const content = '[Paper](' + publicUrl + ')\n';
  const { parent, staged } = await fixture(t, { 'PROOF.md': content, 'original/source.cpp': 'int &PHPSESSID=result;' });
  const checked = await validatePublicationPackage(parent, staged, exclusions, { run: async () => ({ exitCode: 0 }) });
  assert.equal(await readFile(join(checked.root, 'PROOF.md'), 'utf8'), content);
});

test('scans materialized Markdown excerpts and decoded archive comments before replay', async (t) => {
  const excerpt = 'Exact synthetic digest-protected source\r\n';
  const exclusions = { ...noExclusions, privateFileSha256: [digest(Buffer.from(excerpt))] };
  const yaml = 'Public notes.\n\n```yaml\npassword: syntheticfixture\n```\n';
  const json =
    'Public notes.\n\n```json\n{\n  "name": "Authorization",\n  "trace": "fixture",\n  "value": "opaque-session-fixture"\n}\n```\n';
  const archive = (value: string) => handZip([{ name: 'readme.md', data: Buffer.from(value) }]);
  for (const additions of [
    { 'REPRODUCE.md': yaml },
    { 'PROOF.md': json },
    { 'PROOF.md': 'Public notes.\r\n\r\n```text\r\n' + excerpt + '```\r\n' },
    { 'PROOF.md': '    ' + excerpt },
    { 'original/evidence.zip': archive(yaml) },
    { 'original/publication-created.json': '{}' },
  ] as Record<string, string | Buffer>[]) {
    const { parent, staged } = await fixture(t, additions);
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), /private material/);
  }

  const publicComment = Buffer.concat([
    Buffer.from([0x82, 0x20]),
    Buffer.from('See https://papers.example.test/reference'),
  ]);
  const session = handZip(
    [{ name: 'readme.txt', data: Buffer.from('public archive entry') }],
    undefined,
    Buffer.concat([publicComment, Buffer.from('?PHPSESSID=synthetic-fixture')])
  );
  const refused = await fixture(t, { 'original/legacy.zip': session });
  await assert.rejects(
    validatePublicationPackage(refused.parent, refused.staged, exclusions, neverReplay),
    /shareable URL/
  );

  const acceptedZip = handZip([{ name: 'readme.txt' }], undefined, publicComment);
  const accepted = await fixture(t, {
    'original/legacy.zip': acceptedZip,
    'REPRODUCE.md': 'Public notes.\n\n```yaml\npassword: ${PASSWORD}\n```\n',
  });
  const result = await validatePublicationPackage(accepted.parent, accepted.staged, exclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  assert.deepEqual(await readFile(join(result.root, 'original/legacy.zip')), acceptedZip);
});

test('validates relative links in structured JSON and inert HTML template fragments', async (t) => {
  const session = '/appendix?PHPSESSID=synthetic-fixture';
  const shareable = '/appendix?edition=2';
  for (const additions of [
    { 'original/report.json': JSON.stringify({ download: { href: session } }) },
    { 'original/report.json': JSON.stringify({ downloadUrls: [shareable, session] }) },
    { 'original/report.html': '<template><template><a href="' + session + '">Paper</a></template></template>' },
  ] as Record<string, string>[]) {
    const { parent, staged } = await fixture(t, additions);
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /shareable URL/);
  }
  const json = JSON.stringify({ download: { href: shareable }, source: 'arbitrary text' });
  const html = '<template><a href="' + shareable + '">Paper</a></template>';
  const { parent, staged } = await fixture(t, { 'original/report.json': json, 'original/report.html': html });
  const result = await validatePublicationPackage(parent, staged, noExclusions, { run: async () => ({ exitCode: 0 }) });
  assert.equal(await readFile(join(result.root, 'original/report.json'), 'utf8'), json);
  assert.equal(await readFile(join(result.root, 'original/report.html'), 'utf8'), html);
});

test('refuses renamed local sandbox receipts while preserving unrelated research records', async (t) => {
  for (const record of [
    { executionId: '10000000-0000-4000-8000-000000000001', scratch: '/fixture/scratch', runtime: '/fixture/runtime' },
    { retainedRuntime: '/fixture/runtime', copy: '/fixture/evidence/runtime.partial', complete: false },
    { retainedRuntime: '/fixture/runtime', copy: 'runtime.partial', complete: false },
    { retainedRuntime: '/fixture/runtime', copy: 'runtime', complete: true },
  ]) {
    const { parent, staged } = await fixture(t, { 'original/restored.json': JSON.stringify(record) });
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /private material/);
  }
  const files = {
    'original/sandbox.json': '{"mode":"public experiment"}',
    'original/runtime-retained.json': '{"runtime":"a metric"}',
  };
  const { parent, staged } = await fixture(t, files);
  const result = await validatePublicationPackage(parent, staged, noExclusions, { run: async () => ({ exitCode: 0 }) });
  for (const [path, content] of Object.entries(files))
    assert.equal(await readFile(join(result.root, path), 'utf8'), content);
});

test('keeps URL credential placeholders byte-exact in copied source', async (t) => {
  const url = 'https://papers.example.test/reproduction?api_key=';
  const content = 'printf "%s\\n" "' + url + 'YOUR_API_KEY"\n';
  const safe = await fixture(t, { 'original/reproduce.sh': content });
  const result = await validatePublicationPackage(safe.parent, safe.staged, noExclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  assert.equal(await readFile(join(result.root, 'original/reproduce.sh'), 'utf8'), content);
  const literal = await fixture(t, { 'original/reproduce.sh': content.replace('YOUR_API_KEY', 'synthetic-secret') });
  await assert.rejects(
    validatePublicationPackage(literal.parent, literal.staged, noExclusions, neverReplay),
    /shareable URL|private material/
  );
});

test('rejects private account, preparation and digest-excluded JSON values regardless of filename', async (t) => {
  const executionId = '10000000-0000-4000-8000-000000000001';
  const input = 'Synthetic provider request.';
  const excluded = 'Synthetic digest-excluded source\r\n';
  const exclusions = { privateTexts: [], privateFileSha256: [digest(Buffer.from(excluded))] };
  const login = {
    version: 1,
    active: null,
    accounts: [],
    loginAttempt: {
      idempotencyKey: executionId,
      client: { name: 'coldharvest', version: '1.0.0', contractRevision: 'go-v2.3' },
    },
  };
  const preparation = {
    request: { executionId, system: 'Synthetic system prompt.' },
    input,
    inputSha256: digest(Buffer.from(input)),
    adapterVersion: 'fixture',
    controls: {},
    directory: '/fixture/executions/' + executionId,
  };
  const contentRecord = JSON.stringify({ content: excluded });
  for (const [path, content] of [
    ['original/backup.json', JSON.stringify(login)],
    ['original/checkpoint.json', JSON.stringify(preparation)],
    ['original/results.json', contentRecord],
    ['original/digest.json', JSON.stringify(excluded)],
    ['evidence/rows.jsonl', '"Public observation"\n' + JSON.stringify(excluded) + '\n'],

    ['evidence/build.log', 'Build started\r\n' + contentRecord + '\r\n'],
    ['original/results.json', JSON.stringify({ excerpts: ['A public result', excluded] })],
  ] as const) {
    const { parent, staged } = await fixture(t, { [path]: content });
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), /private material/);
  }
  const publicResult = '{ "version":1, "accounts":[], "request":{"method":"GET"}, "content":"Public result" }';
  const { parent, staged } = await fixture(t, { 'original/results.json': publicResult });
  const result = await validatePublicationPackage(parent, staged, exclusions, { run: async () => ({ exitCode: 0 }) });
  assert.equal(await readFile(join(result.root, 'original/results.json'), 'utf8'), publicResult);
});

test('checks relative destination maps, refreshes and inline HTML documents', async (t) => {
  const session = '/appendix?PHPSESSID=synthetic-fixture';
  const publicUrl = '/appendix?edition=2';
  const iframe = (url: string) => '<iframe srcdoc="&lt;a href=&quot;' + url + '&quot;&gt;paper&lt;/a&gt;"></iframe>';
  for (const [path, content] of [
    ['original/result.json', JSON.stringify({ links: { self: session } })],
    ['original/figure.html', '<meta http-equiv="refresh" content="0; URL=' + session + '">'],
    ['original/figure.html', "<meta http-equiv='REFRESH' content='0.5, url=&quot;" + session + "&quot;'>"],
    ['original/figure.html', iframe(session)],
  ] as const) {
    const { parent, staged } = await fixture(t, { [path]: content });
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /shareable URL/);
  }
  const markup =
    '<meta http-equiv="refresh" content="3"><meta name="reference" content="edition 2">' + iframe(publicUrl);
  const { parent, staged } = await fixture(t, {
    'original/result.json': JSON.stringify({ links: { self: publicUrl } }),
    'original/figure.html': markup,
  });
  const result = await validatePublicationPackage(parent, staged, noExclusions, { run: async () => ({ exitCode: 0 }) });
  assert.equal(await readFile(join(result.root, 'original/figure.html'), 'utf8'), markup);
});

test('refuses short configuration secrets and preserves empty settings and code attribute lookups', async (t) => {
  for (const [path, content] of [
    ['original/repro.properties', 'password=a\n'],
    ['original/repro.yml', 'password: ab\n'],
    ['original/repro.env', 'PASSWORD=123\n'],
    ['original/repro.yml', 'api_key: config.v2.api_key\n'],
  ] as const) {
    const { parent, staged } = await fixture(t, { [path]: content });
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /private material/);
  }
  const source = {
    'original/repro.py': 'api_key = config.v2.api_key\n',
    'original/repro.env': 'PASSWORD=\r\nX=public\r\n',
    'original/repro.yml': 'password:\nnextKey: public\nother_password: YOUR_PASSWORD\n',
  };
  const { parent, staged } = await fixture(t, source);
  const result = await validatePublicationPackage(parent, staged, noExclusions, { run: async () => ({ exitCode: 0 }) });
  for (const [path, content] of Object.entries(source))
    assert.equal(await readFile(join(result.root, path), 'utf8'), content);
});

test('checks the digest of notebook cell text and allows unrelated empty metadata', async (t) => {
  const lines = ['Exact synthetic source\r\n', 'second line, excluded by digest.\r\n'];
  const exclusions = {
    privateTexts: [],
    privateFileSha256: [digest(Buffer.from(lines.join(''))), digest(Buffer.alloc(0))],
  };
  const notebook = (source: string[]) =>
    JSON.stringify({
      nbformat: 4,
      cells: [{ cell_type: 'code', source }],
      metadata: { stderr: '' },
    });
  for (const additions of [{ 'original/result.ipynb': notebook(lines) }, { 'original/empty-source.txt': '' }] as Record<
    string,
    string
  >[]) {
    const { parent, staged } = await fixture(t, additions);
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), /private material/);
  }
  const content = notebook(['public first line\n', 'public second line\n']);
  const { parent, staged } = await fixture(t, { 'original/result.ipynb': content });
  const result = await validatePublicationPackage(parent, staged, exclusions, { run: async () => ({ exitCode: 0 }) });
  assert.equal(await readFile(join(result.root, 'original/result.ipynb'), 'utf8'), content);
});

test('refuses malformed structured links and preserves inert shell URL templates', async (t) => {
  const bad = 'https://bad[host.test/appendix?PHPSESSID=synthetic-fixture';
  for (const [path, content] of [
    ['original/result.json', JSON.stringify({ href: bad })],
    ['original/result.html', '<a href="' + bad + '">paper</a>'],
    ['original/result.md', '[paper](' + bad + ')'],
  ] as const) {
    const { parent, staged } = await fixture(t, { [path]: content });
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /shareable URL/);
  }
  const shell = 'url="https://papers.example.test/appendix?api_key=${API_KEY}"\n';
  const pad = '#' + ' '.repeat(65536 - shell.indexOf('{') - 2) + '\n';
  const source = { 'original/repro.sh': pad + shell, 'original/proof.lean': 'def token := "//x%2=0"\n' };
  const { parent, staged } = await fixture(t, source);
  const result = await validatePublicationPackage(parent, staged, noExclusions, { run: async () => ({ exitCode: 0 }) });
  for (const [path, content] of Object.entries(source))
    assert.equal(await readFile(join(result.root, path), 'utf8'), content);
});

test('refuses a private workspace manifest copied into a selected result', async (t) => {
  const id = '10000000-0000-4000-8000-000000000001';
  const manifest = {
    version: 1,
    accountId: id,
    invocationId: id,
    workflowId: id,
    runId: id,
    path: '/fixture/workspace',
  };
  const { parent, staged } = await fixture(t, { 'original/result.json': JSON.stringify(manifest) });
  await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /private material/);
  const content = JSON.stringify({ version: 1, runId: id, path: 'original/result' });
  const control = await fixture(t, { 'original/result.json': content });
  const result = await validatePublicationPackage(control.parent, control.staged, noExclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  assert.equal(await readFile(join(result.root, 'original/result.json'), 'utf8'), content);
});

test('uses the Markdown reference checks on notebook cell strings and line lists', async (t) => {
  const notebook = (source: string | string[]) =>
    JSON.stringify({
      nbformat: 4,
      cells: [{ cell_type: 'markdown', source }],
    });
  const record = ['Public note\n', '[paper](/appendix?PHPSESSID=synthetic-fixture)\n'];
  for (const source of [record, record.join('')]) {
    const { parent, staged } = await fixture(t, { 'original/result.ipynb': notebook(source) });
    await assert.rejects(validatePublicationPackage(parent, staged, noExclusions, neverReplay), /shareable URL/);
  }
  const legitimate = notebook(['Public note\n', '[paper](/appendix?edition=2)\n']);
  const { parent, staged } = await fixture(t, { 'original/result.ipynb': legitimate });
  const checked = await validatePublicationPackage(parent, staged, noExclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  assert.equal(await readFile(join(checked.root, 'original/result.ipynb'), 'utf8'), legitimate);
});

test('permits placeholders and header names in parsed arrays without approving literal credentials', async (t) => {
  const content = JSON.stringify(['Authorization', 'Bearer YOUR_TOKEN']);
  const { parent, staged } = await fixture(t, {
    'original/headers.json': content,
    'original/schema.json': JSON.stringify(['Authorization', 'Content-Type']),
    'original/comment.json': '"A public note"',
  });
  const checked = await validatePublicationPackage(parent, staged, noExclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  assert.equal(await readFile(join(checked.root, 'original/headers.json'), 'utf8'), content);
  const literal = await fixture(t, {
    'original/headers.json': JSON.stringify(['Authorization', 'Bearer synthetic-literal']),
  });
  await assert.rejects(
    validatePublicationPackage(literal.parent, literal.staged, noExclusions, neverReplay),
    /private material/
  );
});

test('refuses token authentication in transcripts and accepts fully redacted headers', async (t) => {
  const redacted = {
    'original/http.log': '> Authorization: token [REDACTED]\r\n',
    'original/header-map.json': JSON.stringify({ Authorization: '[REDACTED]' }),
    'original/header-pair.json': JSON.stringify(['Authorization', 'Bearer [REDACTED]']),
  };
  const { parent, staged } = await fixture(t, redacted);
  const checked = await validatePublicationPackage(parent, staged, noExclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  for (const [path, content] of Object.entries(redacted))
    assert.equal(await readFile(join(checked.root, path), 'utf8'), content);
  for (const [path, content] of [
    ['original/http.log', '> Authorization: token synthetic-opaque-credential\r\n'],
    ['original/http.log', 'Authorization: token [REDACTED]opaque\n'],
    ['original/header-map.json', JSON.stringify({ Authorization: '[REDACTED]opaque' })],
  ] as const) {
    const literal = await fixture(t, { [path]: content });
    await assert.rejects(
      validatePublicationPackage(literal.parent, literal.staged, noExclusions, neverReplay),
      /private material/
    );
  }
});

test('refuses copied execution locks, stopped receipts and digest-excluded ZIP comments', async (t) => {
  const comment = Buffer.concat([Buffer.from([0x82, 0x20]), Buffer.from('synthetic excluded comment.\r\n')]);
  const exclusions = { ...noExclusions, privateFileSha256: [digest(comment)] };
  const ordinary = { name: 'result.txt', data: Buffer.from('Public evidence') };
  for (const additions of [
    { 'original/state/preparation.lock': '{}' },
    {
      'original/state.zip': handZip([{ name: 'launch-not-started.json', data: Buffer.from('{}') }]),
    },
    { 'original/evidence.zip': handZip([ordinary], undefined, comment) },
    { 'original/evidence.zip': handZip([{ ...ordinary, comment }]) },
  ] as Record<string, string | Buffer>[]) {
    const { parent, staged } = await fixture(t, additions);
    await assert.rejects(validatePublicationPackage(parent, staged, exclusions, neverReplay), /private material/);
  }
  const archive = handZip([ordinary], undefined, Buffer.from('A public comment.'));
  const { parent, staged } = await fixture(t, { 'original/evidence.zip': archive });
  const checked = await validatePublicationPackage(parent, staged, exclusions, { run: async () => ({ exitCode: 0 }) });
  assert.deepEqual(await readFile(join(checked.root, 'original/evidence.zip')), archive);
});

test('preserves sentence punctuation after a signature placeholder in prose', async (t) => {
  const example = 'https://papers.example.test/reproduction?sig=YOUR_SIGNATURE';
  const content = 'See ' + example + '.';
  const { parent, staged } = await fixture(t, { 'original/notes.md': content });
  const checked = await validatePublicationPackage(parent, staged, noExclusions, {
    run: async () => ({ exitCode: 0 }),
  });
  assert.equal(await readFile(join(checked.root, 'original/notes.md'), 'utf8'), content);
  for (const value of ['[paper](' + example + '.)', 'See ' + example + '.literal']) {
    const literal = await fixture(t, { 'original/notes.md': value });
    await assert.rejects(
      validatePublicationPackage(literal.parent, literal.staged, noExclusions, neverReplay),
      /shareable URL/
    );
  }
});
