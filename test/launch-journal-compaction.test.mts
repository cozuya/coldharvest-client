// Compaction of the go-v2 account journal: settled attempts' operations and uploads move into private archive files,
// read back only for the attempt a command needs. Synthetic journals only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  isArchived,
  journalLimits,
  journalWriter,
  LaunchJournal,
  LaunchJournalError,
  launchInvocationSchema,
  localLaunchHistory,
  newLaunchInvocation,
  onJournalRecovery,
  onJournalSize,
  type JournalRecovery,
  type LaunchInvocation,
  writtenByNewer,
} from '../src/launch/journal.ts';
import { workflowFixture } from './helpers/launch-fixtures.mts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const settledWorkflow = {
  phase: 'finished',
  status: 'completed',
  lease: null,
  recovery: 'none',
  archive: 'complete',
} as const;
const refusedArchive = (invocationId: string) => (error: unknown) =>
  error instanceof LaunchJournalError &&
  error.reason === 'archive' &&
  error.archive?.invocationId === invocationId &&
  error.message.endsWith(`Attempt: ${invocationId}.`) &&
  path.basename(path.dirname(error.archive.file)).endsWith('.archive') &&
  path.basename(error.archive.file).startsWith(invocationId + '.');

/** An attempt shaped like a busy account's: its executions delivered, its uploads finalized, its operations acknowledged. */
function attempt(options: {
  uploads: number;
  operations: number;
  executions?: number;
  slot?: number;
  open?: boolean;
}): LaunchInvocation {
  const command = options.slot === undefined ? 'go' : 'run';
  const entry = newLaunchInvocation(command === 'go' ? { kind: 'go', path: null } : { kind: 'run' }, '/synthetic/cwd');
  if (options.slot !== undefined)
    entry.startRequest = {
      protocol: 'go-v2',
      idempotencyKey: entry.startKey,
      client: { name: 'coldharvest', version: 'synthetic', contractRevision: 'go-v2.50' },
      invocationId: entry.invocationId,
      workerId: entry.workerId,
      settings: { baseRevision: 1, change: null },
      routes: [{ provider: 'openai', mode: 'subscription' }],
      target: 7,
      fresh: false,
      screenProvider: null,
      slot: options.slot,
    } as unknown as LaunchInvocation['startRequest'];
  const workflow = workflowFixture({
    invocationId: entry.invocationId,
    command,
    revision: 3,
    ...(command === 'run' && { cycles: { consumed: 1, allowed: 1 } }),
    ...(options.open ? {} : settledWorkflow),
  });
  const executions = Array.from({ length: options.executions ?? 5 }, () => {
    const clientExecutionId = randomUUID();
    const dispatch = {
      executionId: randomUUID(),
      dispatchId: randomUUID(),
      clientExecutionId,
      inputId: randomUUID(),
      attempt: 1,
      dispatchedAt: '2026-11-10T00:00:00.000Z',
    };
    return {
      taskId: randomUUID(),
      clientExecutionId,
      provider: 'openai',
      mode: 'subscription' as const,
      dispatch,
      state: 'returned' as const,
      providerSessionId: null,
      outputFile: `executions/${clientExecutionId}/output.json`,
      requests: [
        {
          index: 1,
          kind: 'ordinary' as const,
          file: `blobs/${hash(clientExecutionId)}`,
          sha256: hash(clientExecutionId),
          byteLength: 3,
          inputId: dispatch.inputId,
          started: true,
        },
      ],
      delivered: 'complete' as const,
      harness: null,
    };
  });
  const uploads = Array.from({ length: options.uploads }, (_, index) => {
    const execution = executions[index % executions.length]!;
    const digest = hash(`${entry.invocationId}:${index}`);
    return {
      id: randomUUID(),
      taskId: execution.taskId,
      // Labels and paths as long as a deep research tree's: about 1 KB a record.
      label: `output:${execution.clientExecutionId}:research/${'section-'.repeat(50)}${index}.md`,
      purpose: 'research_output' as const,
      authority: {
        kind: 'dispatch' as const,
        executionId: execution.dispatch.executionId,
        dispatchId: execution.dispatch.dispatchId,
        clientExecutionId: execution.clientExecutionId,
      },
      mediaType: 'text/markdown',
      relativePath: `research/${Array.from({ length: 8 }, () => 'section-'.repeat(9)).join('/')}/${index}.md`,
      file: `blobs/${digest}`,
      sha256: digest,
      byteLength: 100,
      artifact: { id: randomUUID(), sha256: digest, byteLength: 100 },
      acknowledgedBytes: 100,
      finalized: !options.open,
    };
  });
  const operations = Array.from({ length: options.operations }, (_, index) => {
    const key = randomUUID();
    const pending = options.open && index === 0;
    return {
      key,
      label: `pause:${index}:${'x'.repeat(450)}`,
      operation: 'pause' as const,
      params: { workflowId: workflow.id },
      body: {
        protocol: 'go-v2',
        idempotencyKey: key,
        workflowRevision: 3,
        lease: { workerId: entry.workerId, generation: 1 },
        reason: 'participant_interrupted',
      },
      state: pending ? ('pending' as const) : ('acknowledged' as const),
      response: pending
        ? null
        : { protocol: 'go-v2', idempotencyKey: key, replayed: false, workflow: { id: workflow.id, revision: 3 } },
    };
  });
  return launchInvocationSchema.parse({ ...entry, workflow, executions, uploads, operations });
}

async function journalRoot(t: test.TestContext) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-journal-compaction-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'launch-journals');
  await fs.mkdir(root, { mode: 0o700 });
  return root;
}
async function write(root: string, account: string, invocations: LaunchInvocation[]) {
  const own = invocations.filter((entry) => !entry.adoptedFrom);
  const bytes = JSON.stringify({ version: 2, accountId: account, latest: own.at(-1)!.invocationId, invocations });
  await fs.writeFile(path.join(root, account + '.json'), bytes, { mode: 0o600 });
  return bytes.length;
}
/**
 * A writer killed after staging a compacting save (its archives written), before the account file is replaced. False
 * (and the test skipped) on a host without a boot identity, where a dead writer is never recovered automatically.
 */
async function dieDuringCompactingSave(t: test.TestContext, root: string, account: string, entry: LaunchInvocation) {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { LaunchJournal } from './src/launch/journal.ts';
    const [root, id, entry] = process.argv.slice(1);
    const limits = { compactAt: 1024, noticeAt: 48 * 1024 * 1024, max: 64 * 1024 * 1024 };
    await new LaunchJournal(root, { rename: async () => process.exit(27) }, undefined, limits).create(id, JSON.parse(entry));
  `,
      root,
      account,
      JSON.stringify(entry),
    ],
    { timeout: 20000 }
  );
  assert.equal(child.status, 27, String(child.stderr));
  if (JSON.parse(await fs.readFile(path.join(root, account + '.json.lock'), 'utf8')).scope) return true;
  t.skip('no boot identity on this host: a dead writer is never recovered automatically');
  return false;
}
const whole = async (j: LaunchJournal, account: string) =>
  Promise.all((await j.load(account)).invocations.map((entry) => j.restore(account, entry)));
const small = { compactAt: 1024, noticeAt: journalLimits.noticeAt, max: journalLimits.max };

test('a journal shaped like a busy account is compacted past 16 MB, and every attempt reads back the same', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  // A busy account's shape: 95 attempts, about 480 executions, 8,000 uploads and 7,000 operations, past 21 MB.
  const settled = Array.from({ length: 90 }, () => attempt({ uploads: 89, operations: 78, executions: 5 }));
  const slotTwo = attempt({ uploads: 40, operations: 20, slot: 2 });
  const unsettled = attempt({ uploads: 40, operations: 20, open: true });
  const latest = attempt({ uploads: 40, operations: 20, open: true });
  const history = [...settled, slotTwo, unsettled, latest];
  const size = await write(root, account, history);
  assert.ok(size > 21 * 1024 * 1024, String(size));
  const j = new LaunchJournal(root);
  const before = await whole(j, account);
  assert.deepEqual(before, history);
  // The next save compacts: every settled attempt but the newest of its slot and the latest.
  const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  let began = performance.now();
  await j.create(account, entry);
  const compacting = performance.now() - began;
  const file = path.join(root, account + '.json');
  const after = (await fs.stat(file)).size;
  const stored = await j.load(account);
  assert.deepEqual(
    stored.invocations.map((item) => isArchived(item)),
    [...settled.map(() => true), false, false, false, false]
  );
  assert.ok(after < 2 * 1024 * 1024, String(after));
  const archives = path.join(root, account + '.archive');
  assert.equal((await fs.stat(archives)).mode & 0o777, 0o700);
  const names = await fs.readdir(archives);
  assert.equal(names.length, settled.length);
  for (const name of names) assert.equal((await fs.stat(path.join(archives, name))).mode & 0o777, 0o600);
  // Read back whole, every attempt is exactly what it was.
  assert.deepEqual((await whole(j, account)).slice(0, history.length), history);
  assert.deepEqual(await new LaunchJournal(root).entry(account, settled[7]!.invocationId), settled[7]);
  // Later saves are small, and leave the archives alone.
  began = performance.now();
  await j.update(account, entry.invocationId, () => {});
  const ordinary = performance.now() - began;
  assert.deepEqual(await fs.readdir(archives), names);
  t.diagnostic(
    `${(size / 1048576).toFixed(1)} MB -> ${(after / 1048576).toFixed(2)} MB; the compacting save ${Math.round(compacting)} ms, the next ${Math.round(ordinary)} ms`
  );
  // Listing the account's attempts opens no archive: with every archive gone, the list and new saves still work,
  // and only an attempt read back whole is refused, by name.
  await fs.rename(archives, archives + '.away');
  assert.equal((await localLaunchHistory(new LaunchJournal(root), account)).length, history.length + 1);
  await new LaunchJournal(root).create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  await assert.rejects(
    new LaunchJournal(root).entry(account, settled[0]!.invocationId),
    refusedArchive(settled[0]!.invocationId)
  );
  assert.deepEqual(await new LaunchJournal(root).entry(account, slotTwo.invocationId), slotTwo);
  await fs.rename(archives + '.away', archives);
  assert.deepEqual(await new LaunchJournal(root).entry(account, settled[0]!.invocationId), settled[0]);
});

test('one damaged archive refuses its attempt alone, by name; other attempts and new saves are unaffected', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [
    ...Array.from({ length: 4 }, () => attempt({ uploads: 6, operations: 4 })),
    attempt({ uploads: 2, operations: 1, open: true }),
  ];
  await write(root, account, history);
  const j = new LaunchJournal(root, {}, undefined, small);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  const stored = await j.load(account);
  assert.equal(stored.invocations.filter((entry) => isArchived(entry)).length, 4);
  const archives = path.join(root, account + '.archive');
  const fileOf = async (invocationId: string) =>
    path.join(archives, (await fs.readdir(archives)).find((name) => name.startsWith(invocationId + '.'))!);
  const [damaged, other, third, fourth] = history as [
    LaunchInvocation,
    LaunchInvocation,
    LaunchInvocation,
    LaunchInvocation,
  ];
  // Each way an archive can fail its checks refuses that attempt, and only it.
  const target = await fileOf(damaged.invocationId);
  const original = await fs.readFile(target);
  const flipped = Buffer.from(original);
  flipped[flipped.length - 10]! ^= 1;
  const otherFile = await fileOf(other.invocationId);
  for (const [label, damage] of [
    ['a changed byte', () => fs.writeFile(target, flipped)],
    ['a cut file', () => fs.writeFile(target, original.subarray(0, original.length - 1))],
    ['a missing file', () => fs.rm(target)],
    ['another attempt’s archive', () => fs.copyFile(otherFile, target)],
    [
      'a file others can read',
      () => fs.writeFile(target, original, { mode: 0o644 }).then(() => fs.chmod(target, 0o644)),
    ],
  ] as const) {
    await damage();
    const fresh = new LaunchJournal(root, {}, undefined, small);
    await assert.rejects(fresh.entry(account, damaged.invocationId), refusedArchive(damaged.invocationId), label);
    assert.deepEqual(await fresh.entry(account, other.invocationId), other, label);
    await fs.rm(target, { force: true });
    await fs.writeFile(target, original, { mode: 0o600 });
  }
  // With the damage in place: saves go on, another archived attempt is changed (it becomes whole again), and changing
  // the damaged one is refused with nothing written.
  await fs.writeFile(target, flipped);
  const fresh = new LaunchJournal(root, {}, undefined, small);
  await fresh.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  await fresh.update(account, third.invocationId, () => {});
  const saved = await fs.readFile(path.join(root, account + '.json'));
  await assert.rejects(
    fresh.update(account, damaged.invocationId, () => {}),
    refusedArchive(damaged.invocationId)
  );
  assert.deepEqual(await fs.readFile(path.join(root, account + '.json')), saved);
  assert.deepEqual(await fresh.entry(account, fourth.invocationId), fourth);
  await fs.writeFile(target, original);
  assert.deepEqual(await fresh.entry(account, damaged.invocationId), damaged);
});

test('a compacted attempt that is changed becomes whole again, and is compacted anew into the same archive', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [attempt({ uploads: 6, operations: 4 }), attempt({ uploads: 2, operations: 1, open: true })];
  await write(root, account, history);
  const j = new LaunchJournal(root, {}, undefined, small);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  const first = (await j.load(account)).invocations[0]!;
  assert.ok(isArchived(first));
  // The save that changes it keeps it whole; the next one compacts it again, unchanged, into the very same file.
  await j.update(account, history[0]!.invocationId, () => {});
  assert.equal(isArchived((await j.load(account)).invocations[0]!), false);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  const again = (await j.load(account)).invocations[0]!;
  assert.ok(isArchived(again));
  assert.deepEqual(again, first);
  assert.equal((await fs.readdir(path.join(root, account + '.archive'))).length, 1);
});

test('a crash during a compacting save leaves a whole journal; a dead writer’s compacting save is finished', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [
    ...Array.from({ length: 3 }, () => attempt({ uploads: 6, operations: 4 })),
    attempt({ uploads: 2, operations: 1, open: true }),
  ];
  await write(root, account, history);
  const file = path.join(root, account + '.json');
  const original = await fs.readFile(file);
  // A save that stops after writing its archives, before the account file is replaced: the journal is whole and the
  // archives are unused.
  const failing = new LaunchJournal(
    root,
    {
      rename: async () => {
        throw Object.assign(new Error('synthetic'), { code: 'EIO' });
      },
    },
    undefined,
    small
  );
  await assert.rejects(failing.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd')));
  assert.deepEqual(await fs.readFile(file), original);
  assert.equal((await fs.readdir(path.join(root, account + '.archive'))).length, 3);
  for (const name of await fs.readdir(root)) if (name.endsWith('.tmp')) await fs.rm(path.join(root, name));
  assert.deepEqual(await whole(new LaunchJournal(root), account), history);
  // A writer killed at the same point leaves its staged account: the next read checks every compacted attempt against
  // its archive and installs it.
  const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  if (!(await dieDuringCompactingSave(t, root, account, entry))) return;
  const heard: JournalRecovery[] = [];
  t.after(onJournalRecovery((recovery) => heard.push(recovery)));
  const j = new LaunchJournal(root);
  const stored = await j.load(account);
  assert.deepEqual(heard, ['finished']);
  assert.deepEqual(
    stored.invocations.map((item) => isArchived(item)),
    [true, true, true, false, false]
  );
  assert.deepEqual(await whole(j, account), [...history, entry]);
});

test('a save past 48 MB is heard, a read is not; past the limit a save is refused as full, never as damaged', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const limits = { compactAt: 1024 * 1024, noticeAt: 4 * 1024, max: 8 * 1024 };
  const j = new LaunchJournal(root, {}, undefined, limits);
  const heard: number[] = [];
  t.after(onJournalSize((bytes) => heard.push(bytes)));
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  assert.deepEqual(heard, []);
  const file = path.join(root, account + '.json');
  let refused: unknown;
  for (let index = 0; index < 40 && !refused; index++)
    await j
      .create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/' + 'p'.repeat(200)))
      .catch((error: unknown) => {
        refused = error;
      });
  assert.ok(refused instanceof LaunchJournalError && refused.reason === 'full', String(refused));
  assert.ok(heard.length > 0 && heard.every((bytes) => bytes >= limits.noticeAt));
  assert.ok((await fs.stat(file)).size <= limits.max);
  const saves = heard.length;
  await new LaunchJournal(root, {}, undefined, limits).load(account);
  assert.equal(heard.length, saves, 'a read is not announced');
  // A file already past the limit is refused as full when read.
  const bytes = await fs.readFile(file);
  await fs.writeFile(file, Buffer.concat([bytes, Buffer.from(' '.repeat(limits.max))]));
  await assert.rejects(
    new LaunchJournal(root, {}, undefined, limits).load(account),
    (error) => error instanceof LaunchJournalError && error.reason === 'full'
  );
});

test('a save compacts only once this client’s writer stamp is in place, so an older client refuses it as newer', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [attempt({ uploads: 6, operations: 4 }), attempt({ uploads: 2, operations: 1, open: true })];
  await write(root, account, history);
  // A stamp that cannot be written: the save goes through whole, and nothing is archived.
  const stamp = path.join(root, account + '.writer.json');
  await fs.mkdir(path.join(stamp, 'blocked'), { recursive: true });
  const j = new LaunchJournal(root, {}, undefined, small);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  assert.equal((await j.load(account)).invocations.filter((entry) => isArchived(entry)).length, 0);
  await assert.rejects(fs.readdir(path.join(root, account + '.archive')), { code: 'ENOENT' });
  await fs.rm(stamp, { recursive: true });
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  assert.equal((await j.load(account)).invocations.filter((entry) => isArchived(entry)).length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(stamp, 'utf8')), journalWriter());
  // What a client without compaction sees: bytes its schema refuses, stamped by a newer release.
  const value = JSON.parse(await fs.readFile(path.join(root, account + '.json'), 'utf8'));
  const older = { client: '0.1.29', contractRevision: journalWriter().contractRevision };
  assert.ok(writtenByNewer(value, { ...journalWriter(), client: '0.1.30' }, older));
});

test('recovery writes a missing archive again from the whole attempt, and refuses one that was not compactable', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [
    ...Array.from({ length: 3 }, () => attempt({ uploads: 6, operations: 4 })),
    attempt({ uploads: 2, operations: 1, open: true }),
  ];
  await write(root, account, history);
  const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  if (!(await dieDuringCompactingSave(t, root, account, entry))) return;
  // One archive gone and one damaged after the writer died: both are written again, exactly, and the save installed.
  const archives = path.join(root, account + '.archive');
  const [gone, damaged] = (await fs.readdir(archives)).sort();
  await fs.rm(path.join(archives, gone!));
  await fs.writeFile(path.join(archives, damaged!), '{}');
  const heard: JournalRecovery[] = [];
  t.after(onJournalRecovery((recovery) => heard.push(recovery)));
  const j = new LaunchJournal(root);
  assert.deepEqual(
    (await j.load(account)).invocations.map((item) => isArchived(item)),
    [true, true, true, false, false]
  );
  assert.deepEqual(heard, ['finished']);
  assert.deepEqual(await whole(new LaunchJournal(root), account), [...history, entry]);
  // A staged save that compacted an attempt with work still pending is refused, and nothing is installed.
  const other = await journalRoot(t);
  await write(other, account, history);
  if (!(await dieDuringCompactingSave(t, other, account, entry))) return;
  const file = path.join(other, account + '.json');
  const staged = (await fs.readdir(other)).find(
    (name) => name.startsWith(account + '.json.') && name.endsWith('.tmp')
  )!;
  const value = JSON.parse(await fs.readFile(path.join(other, staged), 'utf8'));
  const open = JSON.parse(await fs.readFile(file, 'utf8')).invocations[3];
  const bytes = Buffer.from(JSON.stringify(open));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(path.join(other, account + '.archive', `${open.invocationId}.${sha256}.json`), bytes, {
    mode: 0o600,
  });
  const { operations, uploads, ...kept } = open;
  value.invocations[3] = {
    ...kept,
    archived: { sha256, byteLength: bytes.length, operations: operations.length, uploads: uploads.length },
  };
  await fs.writeFile(path.join(other, staged), JSON.stringify(value));
  const before = await fs.readFile(file);
  await assert.rejects(
    new LaunchJournal(other).load(account),
    (error) => error instanceof LaunchJournalError && error.reason === 'conflict'
  );
  assert.deepEqual(await fs.readFile(file), before);
});

test('an adopted attempt stays whole in the save that adds it; a read-back attempt is checked against its file each time', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [attempt({ uploads: 6, operations: 4 }), attempt({ uploads: 2, operations: 1, open: true })];
  await write(root, account, history);
  const j = new LaunchJournal(root, {}, undefined, small);
  const adopted = { ...attempt({ uploads: 6, operations: 4 }), adoptedFrom: 'local-development' as const };
  assert.equal(await j.adopt(account, adopted), true);
  const stored = (await j.load(account)).invocations;
  assert.deepEqual(
    stored.map((item) => isArchived(item)),
    [true, false, false]
  );
  // Read back once, then the file removed, damaged or its stub's length changed: each later read refuses.
  const first = stored[0]!;
  assert.deepEqual(await j.restore(account, first), history[0]);
  const archive = path.join(root, account + '.archive', (await fs.readdir(path.join(root, account + '.archive')))[0]!);
  const bytes = await fs.readFile(archive);
  await fs.rm(archive);
  await assert.rejects(j.restore(account, first), refusedArchive(first.invocationId));
  await fs.writeFile(archive, bytes, { mode: 0o600 });
  assert.deepEqual(await j.restore(account, first), history[0]);
  assert.ok(isArchived(first));
  await assert.rejects(
    j.restore(account, { ...first, archived: { ...first.archived, byteLength: first.archived.byteLength + 1 } }),
    refusedArchive(first.invocationId)
  );
  const flipped = Buffer.from(bytes);
  flipped[flipped.length - 5]! ^= 1;
  await fs.writeFile(archive, flipped);
  await assert.rejects(j.restore(account, first), refusedArchive(first.invocationId));
});

test('an archive folder that cannot be used leaves the save whole; a later save compacts', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [attempt({ uploads: 6, operations: 4 }), attempt({ uploads: 2, operations: 1, open: true })];
  await write(root, account, history);
  const archives = path.join(root, account + '.archive');
  await fs.mkdir(archives, { mode: 0o755 });
  await fs.chmod(archives, 0o755);
  const j = new LaunchJournal(root, {}, undefined, small);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  assert.equal((await j.load(account)).invocations.filter((item) => isArchived(item)).length, 0);
  await fs.chmod(archives, 0o700);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  assert.equal((await j.load(account)).invocations.filter((item) => isArchived(item)).length, 1);
  assert.deepEqual((await whole(j, account)).slice(0, 2), history);
});

test('recovery finishes a change to a compacted attempt whose archive was lost after its writer died', async (t) => {
  const root = await journalRoot(t);
  const account = randomUUID();
  const history = [
    attempt({ uploads: 6, operations: 4 }),
    attempt({ uploads: 6, operations: 4 }),
    attempt({ uploads: 2, operations: 1, open: true }),
  ];
  await write(root, account, history);
  await new LaunchJournal(root, {}, undefined, small).create(
    account,
    newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd')
  );
  const target = history[0]!;
  // The writer records a newer revision of the attempt's workflow (read back whole first; neither its operations nor
  // its uploads change), then dies before the account is replaced.
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { LaunchJournal } from './src/launch/journal.ts';
    const [root, id, invocationId] = process.argv.slice(1);
    const limits = { compactAt: 1024, noticeAt: 48 * 1024 * 1024, max: 64 * 1024 * 1024 };
    await new LaunchJournal(root, { rename: async () => process.exit(27) }, undefined, limits).update(id, invocationId, (e) => {
      e.workflow = { ...e.workflow, revision: e.workflow.revision + 1 };
    });
  `,
      root,
      account,
      target.invocationId,
    ],
    { timeout: 20000 }
  );
  assert.equal(child.status, 27, String(child.stderr));
  if (!JSON.parse(await fs.readFile(path.join(root, account + '.json.lock'), 'utf8')).scope) {
    t.skip('no boot identity on this host: a dead writer is never recovered automatically');
    return;
  }
  const archives = path.join(root, account + '.archive');
  const lost = (await fs.readdir(archives)).find((name) => name.startsWith(target.invocationId + '.'))!;
  await fs.rm(path.join(archives, lost));
  const heard: JournalRecovery[] = [];
  t.after(onJournalRecovery((recovery) => heard.push(recovery)));
  const j = new LaunchJournal(root);
  const stored = await j.load(account);
  assert.deepEqual(heard, ['finished']);
  assert.equal(isArchived(stored.invocations[0]!), false);
  assert.deepEqual(await j.entry(account, target.invocationId), {
    ...target,
    workflow: { ...target.workflow!, revision: target.workflow!.revision + 1 },
  });
  assert.deepEqual(await j.entry(account, history[1]!.invocationId), history[1]);
  // The archive was written again exactly (an unused file now), not a different one.
  assert.ok((await fs.readdir(archives)).includes(lost));
  // A change that touched the attempt's uploads cannot be checked without its archive: refused, nothing installed or
  // written, the staged save kept.
  const other = await journalRoot(t);
  await write(other, account, history);
  await new LaunchJournal(other, {}, undefined, small).create(
    account,
    newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd')
  );
  const grown = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { LaunchJournal } from './src/launch/journal.ts';
    const [root, id, invocationId] = process.argv.slice(1);
    const limits = { compactAt: 1024, noticeAt: 48 * 1024 * 1024, max: 64 * 1024 * 1024 };
    await new LaunchJournal(root, { rename: async () => process.exit(27) }, undefined, limits).update(id, invocationId, (e) => {
      e.uploads.push({ ...e.uploads[0], id: crypto.randomUUID(), label: e.uploads[0].label + ':again' });
    });
  `,
      other,
      account,
      target.invocationId,
    ],
    { timeout: 20000 }
  );
  assert.equal(grown.status, 27, String(grown.stderr));
  const otherArchives = path.join(other, account + '.archive');
  await fs.rm(path.join(otherArchives, lost));
  const file = path.join(other, account + '.json');
  const before = await fs.readFile(file);
  await assert.rejects(
    new LaunchJournal(other).load(account),
    (error) => error instanceof LaunchJournalError && error.reason === 'conflict'
  );
  assert.deepEqual(await fs.readFile(file), before);
  assert.equal((await fs.readdir(otherArchives)).includes(lost), false);
  assert.equal((await fs.readdir(other)).filter((name) => name.endsWith('.tmp')).length, 1);
});
