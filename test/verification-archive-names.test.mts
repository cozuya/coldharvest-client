import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { checkInformalProof, informalProofPath, readInformalProofFiles } from '../src/launch/verification-archive.ts';

let next = 1;
const artifact = (bytes: Buffer) => ({
  id: `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  byteLength: bytes.byteLength,
});

test('CH-220218: the informal proof is every written solution file of the snapshot, not only proof.md', async () => {
  const files: Record<string, Buffer> = {
    'verify.py': Buffer.from('print(1)\n'),
    'non-tight-cover.md': Buffer.from('# A non-tight cover\n\nThe cycle matrix and its row swap.\n'),
    'interval-check.json': Buffer.from('{}'),
    '.coldharvest/computation-log.json': Buffer.from('{}'),
    '.coldharvest/notes.md': Buffer.from('harness record\n'),
    'notes/sketch.tex': Buffer.from('\\section{Sketch}\n'),
    'evidence/proof.md': Buffer.from('The proof.\n'),
    'tmp.lock': Buffer.alloc(0),
  };
  const entries = Object.entries(files).map(([relativePath, bytes]) => ({ relativePath, artifact: artifact(bytes) }));
  const byId = new Map(entries.map(({ relativePath, artifact }) => [artifact.id, files[relativePath]!]));
  const service = {
    getContent: async (query: { params: { artifactId: string }; query: { offset: string; bytes: string } }) => {
      const bytes = byId.get(query.params.artifactId)!;
      const offset = Number(query.query.offset);
      return bytes.subarray(offset, offset + Number(query.query.bytes));
    },
  };
  const result = await readInformalProofFiles(
    entries as never,
    service as never,
    'receipt',
    AbortSignal.timeout(10_000)
  );
  // A file named as the proof first; hidden harness records, code and data are not the informal proof.
  assert.deepEqual(
    result.files.map(({ relativePath }) => relativePath),
    ['evidence/proof.md', 'non-tight-cover.md', 'notes/sketch.tex']
  );
  assert.equal(result.omitted, 0);
  assert.equal(result.files[1]!.source, files['non-tight-cover.md']!.toString());
  for (const [path, expected] of [
    ['proof.md', true],
    ['Solution.TXT', true],
    ['writeup/main.markdown', true],
    ['.coldharvest/log.md', false],
    ['a/.hidden/b.md', false],
    ['verify.py', false],
    ['result.json', false],
  ] as const)
    assert.equal(informalProofPath(path), expected, path);
});

const serviceFor = (files: Record<string, Buffer>) => {
  const entries = Object.entries(files).map(([relativePath, bytes]) => ({ relativePath, artifact: artifact(bytes) }));
  const byId = new Map(entries.map(({ relativePath, artifact }) => [artifact.id, files[relativePath]!]));
  const service = {
    getContent: async (query: { params: { artifactId: string }; query: { offset: string; bytes: string } }) => {
      const bytes = byId.get(query.params.artifactId)!;
      const offset = Number(query.query.offset);
      return bytes.subarray(offset, offset + Number(query.query.bytes));
    },
  };
  return { entries, service };
};

test('a named proof in any written format, then written files, come before plain text at the limits', async () => {
  const files: Record<string, Buffer> = {};
  for (let i = 1; i <= 8; i++) files[`cases/case-${i}.txt`] = Buffer.from(`case ${i}\n`);
  files['writeup.md'] = Buffer.from('The write-up.\n');
  files['solution.tex'] = Buffer.from('\\begin{proof}\\end{proof}\n');
  const { entries, service } = serviceFor(files);
  const result = await readInformalProofFiles(entries as never, service as never, 'r', AbortSignal.timeout(10_000));
  assert.deepEqual(
    result.files.slice(0, 2).map(({ relativePath }) => relativePath),
    ['solution.tex', 'writeup.md']
  );
  assert.equal(result.files.length, 8);
  assert.equal(result.omitted, 2);
});

test('an inventory saved under the earlier filename rule, hidden folders included, stays valid', () => {
  const source = 'A proof saved before CH-220218.\n';
  const proof = {
    resultRevisionId: 'result',
    omitted: 0,
    files: [{ relativePath: '.drafts/proof.md', artifact: artifact(Buffer.from(source)), source }],
  };
  const context = { claim: { resultRevisionId: 'result' } };
  checkInformalProof(proof as never, context as never, {} as never);
  const renamed = { ...proof, files: [{ ...proof.files[0]!, relativePath: '.drafts/notes.md' }] };
  assert.throws(() => checkInformalProof(renamed as never, context as never, {} as never), /informal proof changed/);
});
