// What a critic is given of a solve's snapshot: text within a bound, every omission named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import {
  critiqueBounds,
  critiqueFileAllowance,
  critiqueFileRank,
  critiqueFiles,
  critiqueInputShare,
  encodedBytes,
  estimatedTokens,
  providerContextTokens,
} from '../src/launch/solve.ts';
import { codexTurnInputChars, turnSlackChars } from '../src/providers/types.ts';
import type { LaunchTransfer } from '../src/launch/transfer.ts';

function snapshot(files: Record<string, Buffer>) {
  const contents = new Map<string, Buffer>();
  const entries = Object.entries(files).map(([relativePath, bytes], index) => {
    const id = fixtureId(100 + index);
    contents.set(id, bytes);
    return {
      relativePath,
      artifact: { id, sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.byteLength },
    };
  });
  const downloads: string[] = [];
  const transfer = {
    async download(ref: { id: string }) {
      downloads.push(ref.id);
      return contents.get(ref.id)!;
    },
  } as unknown as LaunchTransfer;
  return { manifest: { entries }, transfer, downloads };
}
const signal = new AbortController().signal;

test('text files are given in full in value order, and what is left out is named with its reason', async () => {
  const s = snapshot({
    'b/notes.txt': Buffer.from('Synthetic notes.\n'),
    'a.py': Buffer.from('print(1)\n'),
    'data.bin': Buffer.from([0xff, 0xfe, 0x00, 0x01]),
    'nul.txt': Buffer.from('a\0b'),
    'large.txt': Buffer.alloc(critiqueBounds.fileBytes + 1, 0x61),
  });
  const given = await critiqueFiles(s.transfer, s.manifest, signal, critiqueBounds.encodedBytes);
  assert.deepEqual(given.files, [
    { path: 'a.py', text: 'print(1)\n' },
    { path: 'b/notes.txt', text: 'Synthetic notes.\n' },
  ]);
  // K4: offered smallest first within a rank, so the omissions follow that order; a file this large is bulk, last.
  assert.deepEqual(given.omitted, [
    { path: 'nul.txt', byteLength: 3, reason: 'not_text' },
    { path: 'data.bin', byteLength: 4, reason: 'not_text' },
    { path: 'large.txt', byteLength: critiqueBounds.fileBytes + 1, reason: 'file_bytes' },
  ]);
  assert.equal(given.omittedFiles, 3);
  // A file over the per-file bound is never fetched.
  assert.equal(s.downloads.length, 4);
});

test('the total and the file count are bounded, and the same snapshot always gives the same input', async () => {
  // Quote-heavy text quadruples when it is encoded twice: 500 KiB of it is about 2 MiB of the request.
  const chunk = Buffer.alloc(500 * 1024, 0x22);
  const many = snapshot(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, chunk])));
  const given = await critiqueFiles(many.transfer, many.manifest, signal, critiqueBounds.encodedBytes);
  assert.deepEqual(
    given.files.map((file) => file.path),
    ['f0.txt', 'f1.txt']
  );
  assert.deepEqual(
    given.omitted.map((file) => file.reason),
    ['total_bytes', 'total_bytes', 'total_bytes', 'total_bytes']
  );
  // What is admitted always fits the adapter's 8 MiB request, twice encoded.
  assert(encodedBytes(given) <= critiqueBounds.encodedBytes);
  const reversed = { entries: [...many.manifest.entries].reverse() };
  assert.deepEqual(await critiqueFiles(many.transfer, reversed, signal, critiqueBounds.encodedBytes), given);
  assert.deepEqual([given.commands, given.omittedCommands, given.commandEvidenceUnavailable], [[], null, true]);
  const small = snapshot(
    Object.fromEntries(
      Array.from({ length: critiqueBounds.files + 2 }, (_, i) => [`s${String(i).padStart(4, '0')}`, Buffer.from('x')])
    )
  );
  const counted = await critiqueFiles(small.transfer, small.manifest, signal, critiqueBounds.encodedBytes);
  assert.equal(counted.files.length, critiqueBounds.files);
  assert.deepEqual(
    counted.omitted.map((file) => file.reason),
    ['file_count', 'file_count']
  );
  // A full-size snapshot of long paths: omissions are counted, named only up to their bound, and the whole
  // value stays inside the request budget.
  const long = snapshot(
    Object.fromEntries(
      Array.from({ length: 4096 }, (_, i) => [
        `${'d'.repeat(200)}/${'n'.repeat(700)}-${String(i).padStart(4, '0')}`,
        Buffer.alloc(16 * 1024, 0x61),
      ])
    )
  );
  const bounded = await critiqueFiles(long.transfer, long.manifest, signal, critiqueBounds.encodedBytes);
  assert.equal(bounded.files.length + bounded.omittedFiles, 4096);
  assert(bounded.omitted.length <= critiqueBounds.namedOmissions);
  assert(encodedBytes(bounded) <= critiqueBounds.encodedBytes);
});

test('the files take only the room the task input leaves in a Codex turn', async () => {
  // The Codex character limit and the token budget both bound it; a large task input shrinks it, never below zero.
  const codex = (...parts: unknown[]) => critiqueFileAllowance('openai', true, ...parts);
  const small = codex({ findings: [] });
  assert(small > 0 && small < codexTurnInputChars - turnSlackChars);
  const findings = Array.from({ length: 5 }, (_, i) => ({ id: String(i), text: 'f'.repeat(20_000) }));
  const context = { findings };
  const allowance = codex(context);
  assert(allowance < small);
  assert.equal(codex({ text: 'c'.repeat(codexTurnInputChars) }), 0);
  const files = snapshot({ 'a.txt': Buffer.alloc(100 * 1024, 0x61), 'b.txt': Buffer.alloc(39 * 1024, 0x61) });
  const given = await critiqueFiles(files.transfer, files.manifest, signal, allowance);
  assert(encodedBytes(given) <= allowance);
  // Each part is counted: the task input and the references beside it leave less room together.
  assert(codex(context, { findingIds: ['a'.repeat(100_000)] }) < allowance);
  // The task input, its headings and the files fit, with a repair's share to spare.
  const turn = JSON.stringify(context).length + JSON.stringify(given).length + turnSlackChars;
  assert(turn + 64 * 1024 <= codexTurnInputChars);
});

test("K4: every critic's files fit its context in tokens, at the dense-table rate", () => {
  for (const provider of ['anthropic', 'openai', 'unknown']) {
    const window = providerContextTokens[provider] ?? 200_000;
    const allowance = critiqueFileAllowance(provider, false, { findings: [] });
    // Even text that tokenizes at the assumed worst rate takes at most the input share of the window.
    assert(estimatedTokens(allowance) <= window * critiqueInputShare, provider);
    assert(allowance > 0, provider);
  }
  // CH-153: about 1.99 MB of dense tables was about 1.34M tokens, over Claude's 1,000,000. The allowance never
  // admits that much again, and is well under the 4 MiB byte bound that used to apply to Claude alone.
  const claude = critiqueFileAllowance('anthropic', false, { findings: [] });
  assert(claude < 1_990_000 / 2);
  assert(claude < critiqueBounds.encodedBytes);
  assert(estimatedTokens(1_990_000) > 1_338_387);
});

test('K4: the report, cited evidence and programs come before bulk tables and logs', async () => {
  // The shape of CH-153's snapshot: a root report, programs, big strategy tables and table dumps, an out/ file.
  const table = (bytes: number) => Buffer.from('0 1 '.repeat(Math.ceil(bytes / 4)).slice(0, bytes));
  const s = snapshot({
    'REPORT.md': Buffer.from('# Report\n'),
    'evidence/strategy_4x5.txt': table(266_000),
    'evidence/tables/tt4_table_3x14.txt': table(103_000),
    'evidence/tables/tt4_table_3x6.txt': table(9_000),
    'out/big': table(86_000),
    'run.log': table(2_000),
    'src/tt4.cpp': Buffer.from('int main() { return 0; }\n'),
    'src/proof.md': Buffer.from('Lemma 1.\n'),
  });
  const citedEntry = s.manifest.entries.find((entry) => entry.relativePath === 'evidence/tables/tt4_table_3x6.txt')!;
  const order = (
    await critiqueFiles(s.transfer, s.manifest, signal, critiqueBounds.encodedBytes, new Set([citedEntry.artifact.id]))
  ).files.map((file) => file.path);
  assert.deepEqual(order.slice(0, 4), [
    'REPORT.md',
    'evidence/tables/tt4_table_3x6.txt',
    'src/proof.md',
    'src/tt4.cpp',
  ]);
  assert.deepEqual(
    new Set(order.slice(4)),
    new Set(['run.log', 'out/big', 'evidence/tables/tt4_table_3x14.txt', 'evidence/strategy_4x5.txt'])
  );
  // A budget that admits only part of it keeps the report, the cited table and the programs, and names the rest.
  const tight = await critiqueFiles(s.transfer, s.manifest, signal, 20_000, new Set([citedEntry.artifact.id]));
  assert.deepEqual(
    tight.files.map((file) => file.path),
    ['REPORT.md', 'evidence/tables/tt4_table_3x6.txt', 'src/proof.md', 'src/tt4.cpp', 'run.log']
  );
  assert.equal(tight.omittedFiles, 3);
  assert.deepEqual(
    new Set(tight.omitted.map((omission) => omission.path)),
    new Set(['out/big', 'evidence/tables/tt4_table_3x14.txt', 'evidence/strategy_4x5.txt'])
  );
  assert.equal(critiqueFileRank('REPORT.md', 43_548, false), 0);
  assert.equal(critiqueFileRank('evidence/strategy_4x5.txt', 265_853, true), 1);
  assert.equal(critiqueFileRank('evidence/strategy_4x5.txt', 265_853, false), 3);
  assert.equal(critiqueFileRank('src/big.cpp', 30_519, false), 2);
});

test("K4: a critique's cited evidence is its findings' artifacts and its standing-record witness paths", async () => {
  const { citedArtifacts } = await import('../src/launch/task.ts');
  const s = snapshot({
    'witness.csv': Buffer.from('1,2\n'),
    'proof.txt': Buffer.from('p'),
    'other.txt': Buffer.from('o'),
  });
  const [witness, proof] = s.manifest.entries;
  // The server's critique context: `standingRecordResult` beside `result`, findings with evidence artifact ids.
  const cited = citedArtifacts(
    [{ id: 'f', evidenceArtifactIds: [proof!.artifact.id] }],
    { evidencePaths: ['witness.csv'] },
    s.manifest as never
  );
  assert.deepEqual([...cited].sort(), [witness!.artifact.id, proof!.artifact.id].sort());
  assert.equal(citedArtifacts(undefined, undefined, s.manifest as never).size, 0);
});

test('K4: the Codex critic window is the one Codex reports for its recorded launch routes', async () => {
  const { readFile } = await import('node:fs/promises');
  const { gunzipSync } = await import('node:zlib');
  for (const name of ['codex-0.173.0-gpt-6.2-astra-route.json.gz', 'codex-0.173.0-gpt-6-luna-route.json.gz']) {
    const text = gunzipSync(await readFile(new URL(`./fixtures/streams/${name}`, import.meta.url))).toString('utf8');
    const windows = [...text.matchAll(/"modelContextWindow":(\d+)/g)].map((match) => Number(match[1]));
    assert.ok(windows.length, name);
    for (const window of windows) assert.ok(providerContextTokens.openai! <= window, `${name}: ${window}`);
  }
});
