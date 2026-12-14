import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { researchCompactFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { compactSolveLimits } from '@coldharvest/contracts/go-v1';
import { outputSchema, parseResearch, ProviderError, type ExecutionRequest } from '../src/providers/types.ts';
import { selectCompactFiles } from '../src/providers/compact.ts';
import { compactSnapshotFiles } from '../src/workflow/snapshot-files.ts';
import { digest } from '../src/providers/storage.ts';
import { retainScratch } from '../src/providers/computation.ts';

const captured = (path: string, bytes: Buffer, root: 'research' | 'runtime' = 'research') => ({
  path,
  shownPath: path,
  bytes,
  provenance: {
    root,
    original: { sha256: digest(bytes), byteLength: bytes.length },
    transformation: 'none' as const,
    execution: 'unverified' as const,
  },
});

test('compact grammar is limited to new native computation solves and never elicits file text', async () => {
  const f = await researchCompactFixtures();
  assert.equal(f.manifest.result.kind, 'solve');
  if (f.manifest.result.kind !== 'solve') throw new Error('fixture must be a solve');
  const request: ExecutionRequest = {
    executionId: randomUUID(),
    task: { ...f.legacy.solving.tasks[0]!, profile: f.profile },
    system: 'SYNTHETIC system',
    user: 'SYNTHETIC user',
  };
  request.task.problemVersionId = f.manifest.result.problemVersionId;
  const schema = outputSchema('solve', f.profile) as any;
  assert.deepEqual(schema.properties.format.enum, ['captured-solve-v1']);
  assert.deepEqual(Object.keys(schema.properties.files.items.properties), ['path']);
  assert.deepEqual(parseResearch(request, f.manifest), f.manifest);
  const inline = { result: f.manifest.result, files: [{ path: 'report.md', text: 'legacy inline report' }] };
  assert.throws(() => parseResearch(request, inline), ProviderError);
  for (const profile of [f.legacy.profile, { ...f.profile, computation: null }]) {
    const old = outputSchema('solve', profile) as any;
    assert.equal(old.properties.format, undefined);
    assert(old.properties.files.items.properties.text);
    assert.deepEqual(parseResearch({ ...request, task: { ...request.task, profile } }, inline), inline);
    assert.throws(() => parseResearch({ ...request, task: { ...request.task, profile } }, f.manifest), ProviderError);
  }
  for (const files of [
    [{ path: '../escape' }],
    [{ path: '.env' }],
    [{ path: 'AGENTS.md' }],
    [{ path: 'a' }, { path: 'A' }],
    [{ path: 'a' }, { path: 'a/b' }],
    [{ path: 'report.md', text: 'not a reference' }],
  ])
    assert.throws(() => parseResearch(request, { ...f.manifest, files }), ProviderError);
});

for (const provider of ['openai', 'anthropic'])
  test(`compact ${provider} snapshot selects exact large/binary capture bytes and excludes unselected/runtime files`, async () => {
    const f = await researchCompactFixtures();
    const prefix = provider === 'anthropic' ? 'scratch/' : '';
    const report = Buffer.from('SYNTHETIC report\r\n'.repeat(70_000)),
      binary = Buffer.from([0, 255, 13, 10, 128]);
    const files = [
      captured(prefix + 'report.md', report),
      captured(prefix + 'data.bin', binary),
      captured(prefix + 'not-selected.txt', Buffer.from('other research')),
      captured('runtime/cache.bin', Buffer.from('runtime'), 'runtime'),
    ];
    const log = { id: randomUUID(), sha256: digest('log'), byteLength: 3 };
    const selection = [{ path: 'report.md' }, { path: 'data.bin' }];
    assert(Buffer.byteLength(JSON.stringify({ ...f.manifest, files: selection })) < 8192);
    const result = compactSnapshotFiles(selection, provider, { log, files });
    assert.deepEqual(
      result.map((file) => file.path),
      ['data.bin', 'report.md']
    );
    assert.deepEqual(result[0]!.bytes, binary);
    assert.deepEqual(result[1]!.bytes, report);
    for (const file of result) {
      assert.equal(file.provenance!.origin, 'final_capture');
      assert.equal(file.provenance!.execution, 'unverified');
      assert('original' in file.provenance!);
      assert.equal(file.provenance.original.sha256, digest(file.bytes));
    }
    for (const path of ['unwritten.md', 'REPORT.md', 'runtime/cache.bin', '.private', '../report.md'])
      assert.throws(() => compactSnapshotFiles([{ path }], provider, { log, files }), ProviderError);
    const altered = { ...files[0]!, bytes: Buffer.from('changed') };
    assert.throws(
      () => compactSnapshotFiles([{ path: 'report.md' }], provider, { log, files: [altered] }),
      ProviderError
    );
    assert.throws(
      () =>
        compactSnapshotFiles([{ path: 'report.md' }], provider, {
          log,
          files: [{ ...files[0]!, shownPath: 'file-001' }],
        }),
      ProviderError
    );
  });

test('compact selection refuses ambiguous aliases, missing provenance and oversized or unavailable captured entries', () => {
  const file: { path: string; root: string | undefined; byteLength: number } = {
    path: 'report.md',
    root: 'research',
    byteLength: 10,
  };
  for (const files of [
    undefined,
    [],
    [{ ...file, root: 'runtime' }],
    [{ ...file, root: undefined }],
    [file, { ...file, path: 'REPORT.md' }],
    [{ ...file, byteLength: compactSolveLimits.fileBytes + 1 }],
  ])
    assert.throws(() => selectCompactFiles([{ path: 'report.md' }], 'openai', files), ProviderError);
});

test('compact manifest size depends on selected paths, not the captured report payloads', async () => {
  const f = await researchCompactFixtures();
  const payload = Buffer.from('SYNTHETIC retained scientific output\r\n'.repeat(30_000));
  const files = Array.from({ length: 200 }, (_, index) => captured(`worker-${index}.log`, payload));
  const selected = files.map(({ path }) => ({ path }));
  const manifest = { ...f.manifest, files: selected };
  const log = { id: randomUUID(), sha256: digest('log'), byteLength: 3 };
  assert(Buffer.byteLength(JSON.stringify(manifest)) < 16_384);
  const resolved = compactSnapshotFiles(selected, 'openai', { log, files });
  assert.equal(resolved.length, 200);
  assert(resolved.every((file) => file.bytes.equals(payload)));
});

test('compact selection cannot promote symlinks, runtime files or oversized omissions from actual final capture', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'compact-capture-'));
  try {
    const scratch = path.join(root, 'research'),
      runtime = path.join(root, 'runtime');
    await fs.mkdir(scratch);
    await fs.mkdir(runtime);
    await fs.writeFile(path.join(scratch, 'report.md'), 'SYNTHETIC\r\n');
    await fs.writeFile(path.join(scratch, 'large.bin'), Buffer.alloc(33));
    await fs.writeFile(path.join(runtime, 'private.txt'), 'SYNTHETIC runtime');
    await fs.symlink(path.join(runtime, 'private.txt'), path.join(scratch, 'selected-link.txt'));
    const retained = await retainScratch(
      [
        { directory: scratch, prefix: '', kind: 'research' },
        { directory: runtime, prefix: 'runtime', kind: 'runtime' },
      ],
      path.join(root, 'evidence', 'computation', 'files'),
      { maxFiles: 256, maxFileBytes: 32 },
      undefined,
      true
    );
    assert.equal(retained.omittedFiles.unsafePath, 1);
    assert.equal(retained.omittedFiles.sizeLimit, 1);
    assert.equal(selectCompactFiles([{ path: 'report.md' }], 'openai', retained.files).length, 1);
    for (const selected of ['selected-link.txt', 'large.bin', 'runtime/private.txt'])
      assert.throws(() => selectCompactFiles([{ path: selected }], 'openai', retained.files), ProviderError);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
