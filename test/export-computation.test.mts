import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { canonicalTransportJson, computationLogSchema } from '@coldharvest/contracts/go-v1';
import { researchReliabilityFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { digest } from '../src/providers/storage.ts';
import { exportComputation, ExportInventoryError, readableCaptures } from '../src/persistence/export-computation.ts';

async function fixture(legacy = false) {
  const taskId = randomUUID(),
    executionId = randomUUID();
  const contents = new Map<string, Buffer>();
  const files: Record<string, any> = {};
  const entries: any[] = [];
  const artifact = (bytes: Buffer, kind = 'upload') => {
    const ref = { id: randomUUID(), sha256: digest(bytes), byteLength: bytes.length };
    contents.set(ref.sha256, bytes);
    files[ref.id] = { file: ref.sha256, sha256: ref.sha256, byteLength: ref.byteLength };
    entries.push({
      kind,
      taskId,
      executionId,
      sequence: entries.length + 1,
      inputId: null,
      purpose: 'research_output',
      artifact: ref,
    });
    return ref;
  };
  const proof = artifact(Buffer.from('SYNTHETIC proof\r\n')),
    runtime = artifact(Buffer.from('SYNTHETIC runtime cache'));
  const output = artifact(Buffer.from('SYNTHETIC output'));
  const f = await researchReliabilityFixtures();
  const accounting = structuredClone(f.log.fileAccounting!);
  accounting.capture.totalFiles = 2;
  accounting.capture.enumeratedFiles = 2;
  accounting.livePeak!.files = 2;
  const fullCommand = 'x'.repeat(9000);
  const log = computationLogSchema.parse({
    format: 'computation-log-v2',
    mode: 'native_sandbox',
    fileAccounting: accounting,
    commands: [
      {
        sequence: 1,
        command: fullCommand.slice(0, 8192),
        commandTruncated: true,
        commandBytes: 9000,
        commandSha256: digest(fullCommand),
        cwd: '<scratch>',
        exitCode: null,
        durationMs: null,
        output: { combined: output },
        truncated: false,
      },
    ],
    omittedCommands: 0,
    omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
    files: [
      {
        path: 'scratch/proof.txt',
        artifact: proof,
        provenance: {
          root: 'research',
          original: { sha256: proof.sha256, byteLength: proof.byteLength },
          transformation: 'none',
          execution: 'unverified',
        },
      },
      {
        path: 'runtime/cache.bin',
        artifact: runtime,
        provenance: {
          root: 'runtime',
          original: { sha256: runtime.sha256, byteLength: runtime.byteLength },
          transformation: 'none',
          execution: 'unverified',
        },
      },
    ],
  });
  if (legacy) {
    log.format = 'computation-log-v1';
    delete log.fileAccounting;
    for (const file of log.files) delete file.provenance;
    computationLogSchema.parse(log);
  }
  const logRef = artifact(Buffer.from(canonicalTransportJson(log)), 'computation_log');
  const inventory: any = { workflowId: randomUUID(), through: entries.length, entries, files, snapshots: [] };
  const transfer: any = { store: { read: async (file: any) => contents.get(file.sha256)! } };
  return { taskId, executionId, inventory, transfer, proof, runtime, logRef };
}

test('authoritative computation logs classify runtime files and explain bounded commands and unknown durations', async () => {
  const f = await fixture();
  const result = await exportComputation(f.transfer, f.inventory);
  assert.equal(result.captures.get(f.proof.id)![0]!.root, 'research');
  assert.equal(result.captures.get(f.runtime.id)![0]!.root, 'runtime');
  const text = result.summaries[0]!.bytes.toString();
  assert(text.includes('TRUNCATED display prefix'));
  assert(text.includes('Complete public command identity (host paths tokenized)'));
  assert(!text.includes('Original command identity'));
  assert(text.includes('Duration: unknown; exit code: unknown'));
  assert(text.includes('9000 bytes; SHA-256 ' + digest('x'.repeat(9000))));
  assert(text.includes(f.executionId));
  assert(text.includes('does not certify full-text availability'));
  assert(!text.includes('Duration: 0'));
});

test('arbitrary research JSON never classifies captures; foreign or missing log references fail closed', async () => {
  const f = await fixture();
  const ordinary = structuredClone(f.inventory);
  ordinary.entries.at(-1).kind = 'upload';
  assert.equal((await exportComputation(f.transfer, ordinary)).captures.size, 0);
  const foreign = structuredClone(f.inventory);
  foreign.entries[0].taskId = randomUUID();
  await assert.rejects(exportComputation(f.transfer, foreign), ExportInventoryError);
  const missing = structuredClone(f.inventory);
  delete missing.files[f.runtime.id];
  await assert.rejects(exportComputation(f.transfer, missing), ExportInventoryError);
});

test('legacy logs keep command summaries without inventing capture roots, alongside independent new logs', async () => {
  const old = await fixture(true);
  const modern = await fixture();
  const oldResult = await exportComputation(old.transfer, old.inventory);
  assert.equal(oldResult.captures.size, 0);
  assert.equal(oldResult.summaries.length, 1);
  const inventory = {
    ...modern.inventory,
    entries: [...old.inventory.entries, ...modern.inventory.entries],
    files: { ...old.inventory.files, ...modern.inventory.files },
  };
  const transfer = {
    store: { read: async (file: any) => (await modern.transfer.store.read(file)) ?? old.transfer.store.read(file) },
  } as any;
  const both = await exportComputation(transfer, inventory);
  assert.equal(both.summaries.length, 2);
  assert.equal(new Set(both.summaries.map((item) => item.relativePath)).size, 2);
  assert.equal(both.captures.size, 2);
  assert.equal(both.captures.has(old.proof.id), false);
});

test('each log becomes an execution view: accepted only with an accepted returned result for that execution', async () => {
  const f = await fixture();
  let { executions } = await exportComputation(f.transfer, f.inventory);
  assert.equal(executions.length, 1);
  const [view] = executions;
  assert.deepEqual(
    [view!.taskId, view!.executionId, view!.accepted, view!.log.id],
    [f.taskId, f.executionId, false, f.logRef.id]
  );
  assert.deepEqual(
    view!.files.map((file) => [file.path, file.provenance?.root]),
    [
      ['scratch/proof.txt', 'research'],
      ['runtime/cache.bin', 'runtime'],
    ]
  );
  assert.equal(view!.fileAccounting!.capture.enumeratedFiles, 2);
  // A finalized snapshot alone (completion may still have failed), a partial output, or another execution's
  // or task's accepted result does not accept this one. The service appends full_output only on acceptance.
  const entry = (kind: string, taskId: string, executionId: string) => ({
    kind,
    taskId,
    executionId,
    sequence: f.inventory.entries.length + 1,
    ...(kind === 'snapshot'
      ? { snapshotId: randomUUID() }
      : {
          inputId: null,
          purpose: 'research_output',
          artifact: { id: randomUUID(), sha256: 'a'.repeat(64), byteLength: 1 },
        }),
  });
  f.inventory.entries.push(
    entry('snapshot', f.taskId, f.executionId),
    entry('partial_output', f.taskId, f.executionId),
    entry('full_output', f.taskId, randomUUID()),
    entry('full_output', randomUUID(), f.executionId)
  );
  ({ executions } = await exportComputation(f.transfer, f.inventory));
  assert.equal(executions[0]!.accepted, false);
  f.inventory.entries.push(entry('full_output', f.taskId, f.executionId));
  ({ executions } = await exportComputation(f.transfer, f.inventory));
  assert.equal(executions[0]!.accepted, true);
  // Legacy logs remain views without accounting or provenance; the publisher keeps artifact paths only.
  const legacy = await fixture(true);
  const old = (await exportComputation(legacy.transfer, legacy.inventory)).executions[0]!;
  assert.equal(old.fileAccounting, null);
  assert(old.files.every((file) => file.provenance === undefined));
});

test('readable captures skip accepted bytes, controlled names, legacy captures and directory-name collisions', () => {
  const ref = (n: number) => ({ id: randomUUID(), sha256: String(n).padStart(64, '0'), byteLength: n });
  const provenance = (root: 'research' | 'runtime') => ({
    root,
    original: { sha256: 'f'.repeat(64), byteLength: 1 },
    transformation: 'none' as const,
    execution: 'unverified' as const,
  });
  const files = [
    { path: 'scratch/report.md', artifact: ref(1), provenance: provenance('research') },
    // Public host-path aliases can name both a file and a directory of another capture.
    { path: 'scratch/file-001', artifact: ref(2), provenance: provenance('research') },
    { path: 'scratch/FILE-001/child.txt', artifact: ref(3), provenance: provenance('research') },
    { path: 'scratch/selected.txt', artifact: ref(4), provenance: provenance('research') },
    { path: 'scratch/.hidden', artifact: ref(5), provenance: provenance('research') },
    // U+017F folds to `s`: on a case-insensitive filesystem this name would open as AGENTS.md.
    { path: 'scratch/AGENT\u017f.md', artifact: ref(8), provenance: provenance('research') },
    { path: 'legacy.txt', artifact: ref(6), provenance: undefined },
    // The same name in another root is a different folder, never a collision.
    { path: 'runtime/file-001', artifact: ref(7), provenance: provenance('runtime') },
  ];
  const execution: any = {
    taskId: 't',
    executionId: 'e',
    log: ref(9),
    accepted: true,
    fileAccounting: null,
    omittedFiles: {},
    files,
  };
  // The accepted snapshot selected the same bytes under a different artifact ID.
  const controlled = (path: string) =>
    path
      .split('/')
      .some((part) => part.startsWith('.') || /^(AGENTS(?:\.override)?|CLAUDE(?:\.local)?)\.md$/i.test(part));
  // The accepted snapshot selected scratch/selected.txt through its capture binding; a model-returned file
  // without capture provenance selects by bytes. A byte-identical copy elsewhere stays readable.
  files.push({
    path: 'scratch/copy/selected.txt',
    artifact: { ...ref(4), id: randomUUID() },
    provenance: provenance('research'),
  });
  const view = readableCaptures(
    execution,
    new Set([`bind:${execution.log.id}:scratch/selected.txt`, `bytes:${'1'.padStart(64, '0')}:1`]),
    controlled
  );
  assert.deepEqual(
    view.named.map((file) => [file.top, file.path]),
    [
      ['research', 'scratch/FILE-001/child.txt'],
      ['runtime', 'runtime/file-001'],
      ['research', 'scratch/copy/selected.txt'],
    ]
  );
  // report.md matches the byte fallback (an unbound returned file); selected.txt matches its binding.
  assert.deepEqual([view.inResult, view.withheld, view.legacy, view.unnamed], [2, 2, 1, 1]);
  assert(!view.named.some((file) => file.path.includes('\u017f')));
});
