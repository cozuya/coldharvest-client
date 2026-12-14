import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  snapshotManifestSchema,
  transportLimits,
  snapshotDigestPreimage,
  transportDigest,
} from '@coldharvest/contracts/go-v1';
import {
  snapshotFiles,
  snapshotResultPath,
  selectSnapshotEntries,
  snapshotFits,
} from '../src/workflow/snapshot-files.ts';
import { EvidenceTransfer, SnapshotLimitError } from '../src/workflow/transfer.ts';
import { digest } from '../src/providers/storage.ts';

const log = { id: randomUUID(), sha256: digest('log'), byteLength: 3 };
const captured = (name: string, bytes: Buffer, root: 'research' | 'runtime' = 'research') => ({
  path: name,
  shownPath: name,
  bytes,
  provenance: {
    root,
    original: { sha256: digest(bytes), byteLength: bytes.length },
    transformation: 'none' as const,
    execution: 'unverified' as const,
  },
});

test('metadata name stays valid when 245 captures occupy every legacy underscore name', async () => {
  const files = snapshotFiles([], 'openai', {
    log,
    files: Array.from({ length: 245 }, (_, index) => captured('_'.repeat(index) + 'result.json', Buffer.from('proof'))),
  });
  const name = snapshotResultPath(files);
  assert.equal(name, 'result-1.json');
  const entries = [
    ...files.map((file) => ({
      relativePath: file.path,
      artifact: { ...log, sha256: digest(file.bytes), byteLength: file.bytes.length },
      provenance: file.provenance,
    })),
    {
      relativePath: name,
      artifact: log,
      provenance: { origin: 'model_returned' as const, execution: 'unverified' as const },
    },
  ];
  const manifest = {
    manifestVersion: 1,
    entries,
    manifestSha256: await transportDigest(snapshotDigestPreimage(entries)),
  };
  assert(snapshotManifestSchema.safeParse(manifest).success);
  assert(
    !snapshotManifestSchema.safeParse({
      ...manifest,
      entries: [...entries.slice(0, -1), { ...entries.at(-1), relativePath: '_'.repeat(245) + 'result.json' }],
    }).success,
    'the former algorithm exceeds the 255-byte basename bound'
  );
  assert.equal(
    snapshotResultPath([...files, { path: 'RESULT-1.JSON/nested', bytes: Buffer.alloc(0) }]),
    'result-2.json'
  );
});

test('snapshot prefers CRLF and binary capture bytes over conflicting model text without claiming execution', () => {
  const proof = Buffer.from('proof\r\n');
  const binary = Buffer.from([0, 255, 13, 10]);
  const files = snapshotFiles(
    [
      { path: 'argument.txt', text: 'proof\n' },
      { path: 'missing.txt', text: 'model only' },
    ],
    'openai',
    {
      log,
      files: [
        captured('argument.txt', proof),
        captured('binary.bin', binary),
        captured('cache.bin', Buffer.from('runtime'), 'runtime'),
      ],
    }
  );
  assert.deepEqual(
    files.map((f) => f.path),
    ['argument.txt', 'binary.bin', 'missing.txt']
  );
  assert.deepEqual(files[0]!.bytes, proof);
  assert.deepEqual(files[1]!.bytes, binary);
  assert.equal(files[2]!.provenance?.origin, 'model_returned');
  assert(files.every((f) => f.provenance?.execution === 'unverified'));
  assert.deepEqual(files[0]!.provenance, {
    origin: 'final_capture',
    computationLog: log,
    path: 'argument.txt',
    original: { sha256: digest(proof), byteLength: proof.length },
    execution: 'unverified',
  });
});

test('snapshot preserves colliding capture aliases and labels public redaction with original identity', () => {
  const original = Buffer.from('private location\r\n');
  const file = {
    ...captured('scratch/a', original),
    bytes: Buffer.from('redacted\r\n'),
    provenance: { ...captured('scratch/a', original).provenance, transformation: 'host_path_redaction' as const },
  };
  const files = snapshotFiles([{ path: 'A/nested', text: 'model conflict' }], 'anthropic', {
    log,
    files: [file, captured('a', Buffer.from('other'))],
  });
  assert.equal(files.length, 2);
  assert(files.some((f) => f.path.startsWith('captured-')));
  const redacted = files.find((f) => f.provenance?.origin === 'derived_capture')!;
  assert.equal(redacted.bytes.toString(), 'redacted\r\n');
  assert.deepEqual(redacted.provenance, {
    origin: 'derived_capture',
    computationLog: log,
    path: 'scratch/a',
    original: { sha256: digest(original), byteLength: original.length },
    execution: 'unverified',
    transformation: 'host_path_redaction',
  });
  const uncaptured = snapshotFiles([{ path: 'proof.txt', text: 'unverified' }], 'openai');
  assert.deepEqual(uncaptured[0]!.provenance, { origin: 'model_returned', execution: 'unverified' });
});

test('snapshot capacity refuses new oversized manifests before journaling while replay retains the saved body', async () => {
  let pending: any;
  let builds = 0;
  const session = {
    entry: async () => ({ workflow: { id: randomUUID() } }),
    mutation: (key: string) => ({ idempotencyKey: key }),
    mutate: async (_label: string, _operation: string, _params: unknown, build: (key: string) => Promise<unknown>) => {
      if (pending) return pending;
      builds++;
      pending = await build(randomUUID());
      return pending;
    },
  };
  const transfer = new EvidenceTransfer(session as any, {} as any);
  const entry = { relativePath: 'file', artifact: log };
  const signal = new AbortController().signal;
  const send = (entries: any[]) => transfer.snapshot(randomUUID(), 'snapshot', entries, {} as any, signal);
  await assert.rejects(
    send(
      Array.from({ length: transportLimits.snapshotEntries + 1 }, (_, i) => ({ ...entry, relativePath: String(i) }))
    ),
    SnapshotLimitError
  );
  await assert.rejects(
    send([{ ...entry, artifact: { ...log, byteLength: transportLimits.snapshotBytes + 1 } }]),
    SnapshotLimitError
  );
  assert.equal(pending, undefined);
  const result = await send([entry]);
  const before = builds;
  assert.deepEqual(await send(Array.from({ length: transportLimits.snapshotEntries + 1 }, () => entry)), result);
  assert.equal(builds, before, 'replay does not reconstruct or validate a replacement manifest');
  const entries = Array.from({ length: transportLimits.snapshotEntries }, (_, i) => ({
    relativePath: String(i),
    artifact: log,
    provenance: { origin: 'model_returned' as const, execution: 'unverified' as const },
  }));
  assert(
    snapshotManifestSchema.safeParse({
      manifestVersion: 1,
      entries,
      manifestSha256: await transportDigest(snapshotDigestPreimage(entries)),
    }).success
  );
});

test('long provenance paths select a bounded useful snapshot while retaining every omitted logical reference', async () => {
  const prefix = Array.from({ length: 4 }, () => 'a'.repeat(240)).join('/');
  const files = Array.from({ length: 256 }, (_, i) => captured(`${prefix}/f-${i}.bin`, Buffer.from('proof')));
  const all = snapshotFiles([], 'openai', { log, files });
  const entries = [
    { relativePath: 'result.json', artifact: log },
    ...all.map((file) => ({
      relativePath: file.path,
      artifact: { id: randomUUID(), sha256: digest(file.bytes), byteLength: file.bytes.length },
      provenance: file.provenance,
    })),
  ];
  assert.equal(snapshotFits(entries), false);
  const selection = selectSnapshotEntries(entries)!;
  assert(selection.selected.length > 1 && selection.selected.length < entries.length);
  assert.equal(selection.selected[0]!.relativePath, 'result.json');
  assert.equal(selection.metadata.provenance, undefined, 'client metadata never claims model-returned provenance');
  assert(snapshotFits([...selection.selected, selection.metadata]));
  const metadata = JSON.parse(selection.bytes.toString());
  assert.deepEqual([...selection.selected, ...metadata.omitted], entries);
  assert.deepEqual(
    metadata.selectedPaths,
    selection.selected.map((entry) => entry.relativePath)
  );
  assert.equal(selection.metadata.artifact.sha256, digest(selection.bytes));
  assert.deepEqual(selectSnapshotEntries(entries), selection);
  assert.equal(selectSnapshotEntries(entries.slice(0, 2)), null);
});
