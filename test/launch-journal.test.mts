// The go-v2 account journal: durable identities and delivery state that only move forward (#50 B06).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { withInterrupt } from '../src/interrupt.ts';
import { randomUUID } from 'node:crypto';
import {
  preparationIntent,
  compactReceipt,
  LaunchJournal,
  restoreReceipt,
  LaunchJournalError,
  journalWriter,
  launchJournalRoot,
  launchMutationNames,
  localLaunchHistory,
  newLaunchInvocation,
  journalWait,
  onJournalRecovery,
  onJournalWait,
  writtenByNewer,
  type JournalRecovery,
  type LaunchInvocation,
} from '../src/launch/journal.ts';
import { researchContractRevision } from '@coldharvest/contracts/go-v2';
import { transportLimits } from '@coldharvest/contracts/go-v2';
import { transportLimits as legacyLimits } from '@coldharvest/contracts/go-v1';
import { JournalError, journalRoot } from '../src/persistence/journal.ts';
import { EvidenceStore } from '../src/persistence/evidence.ts';
import { launchEvidenceStore } from '../src/launch/transfer.ts';
import { sha, workflowFixture } from './helpers/launch-fixtures.mts';

const account = randomUUID();
async function journal(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-journal-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return new LaunchJournal(path.join(root, 'launch-journals'));
}
const conflict = (error: unknown) => error instanceof LaunchJournalError && error.reason === 'conflict';
const newer = (error: unknown) => error instanceof LaunchJournalError && error.reason === 'newer';
const damaged = (error: unknown) => error instanceof LaunchJournalError && error.reason === 'corrupt';
const receipt = (clientExecutionId: string) => ({
  executionId: randomUUID(),
  dispatchId: randomUUID(),
  clientExecutionId,
  inputId: randomUUID(),
  attempt: 1,
  dispatchedAt: '2026-11-10T00:00:00.000Z',
});

test('go-v2 journals live beside the go-v1 journals, never in them', () => {
  const env = { XDG_STATE_HOME: '/synthetic/state' };
  assert.equal(launchJournalRoot(env), '/synthetic/state/coldharvest/local-development/launch-journals');
  assert.notEqual(launchJournalRoot(env), journalRoot(env));
  assert.ok(!launchMutationNames.some((name) => ['devLogin', 'startGo', 'startRun'].includes(name)));
  assert.ok(
    ['dispatch', 'complete', 'failure', 'registerRequestInput', 'closeAttempt'].every((name) =>
      (launchMutationNames as string[]).includes(name)
    )
  );
});

test('an invocation is created once, privately, and becomes the latest', async (t) => {
  const j = await journal(t);
  assert.equal(await j.latest(account), null);
  const first = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  await j.create(account, first);
  await j.create(account, first); // idempotent
  const second = newLaunchInvocation({ kind: 'seed', count: 2 }, null);
  await j.create(account, second);
  assert.equal((await j.latest(account))!.invocationId, second.invocationId);
  // An old start replayed later never steals `latest`.
  await j.create(account, first);
  assert.equal((await j.latest(account))!.invocationId, second.invocationId);
  await assert.rejects(j.create(account, { ...first, cwd: '/other' }), conflict);
  const file = path.join(j.root, `${account}.json`);
  assert.equal((await fs.stat(file)).mode & 0o077, 0);
  assert.equal((await fs.stat(j.root)).mode & 0o077, 0);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).version, 2);
  // A run needs a destination or a directory, and only seed carries a count.
  assert.throws(() => newLaunchInvocation({ kind: 'run' }, null));
  assert.equal(newLaunchInvocation({ kind: 'go', path: 'out' }, '/synthetic/cwd').destination, '/synthetic/cwd/out');
});

test('a damaged or foreign journal is refused, and its bytes are kept', async (t) => {
  const j = await journal(t);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  const file = path.join(j.root, `${account}.json`);
  const saved = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, saved.replace('"version":2', '"version":1'));
  await assert.rejects(j.load(account), (e) => e instanceof LaunchJournalError && e.reason === 'corrupt');
  await fs.writeFile(file, '{not json');
  await assert.rejects(j.load(account), (e) => e instanceof LaunchJournalError && e.reason === 'corrupt');
  await assert.rejects(
    j.update(account, randomUUID(), () => {}),
    (e) => e instanceof LaunchJournalError
  );
  assert.equal(await fs.readFile(file, 'utf8'), '{not json');
  await fs.writeFile(file, saved);
  await fs.chmod(file, 0o644);
  await assert.rejects(j.load(account), (e) => e instanceof LaunchJournalError && e.reason === 'unsafe');
  await assert.rejects(j.load('not-an-id'), (e) => e instanceof LaunchJournalError && e.reason === 'unsafe');
  // 0.1.25: no stop calls the records corrupt.
  for (const reason of ['corrupt', 'unsafe', 'conflict', 'storage', 'newer'] as const)
    assert.doesNotMatch(new LaunchJournalError(reason).message, /corrupt|reconcile/i);
  assert.equal(
    new LaunchJournalError('corrupt').message,
    "This account's ColdHarvest records on this machine can't be read: the file is damaged. Nothing was changed."
  );
});

test('0.1.25: each write stamps its writer, and records a newer client wrote are newer, never damaged', async (t) => {
  const j = await journal(t);
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  const file = path.join(j.root, `${account}.json`);
  const stamp = path.join(j.root, `${account}.writer.json`);
  assert.deepEqual(JSON.parse(await fs.readFile(stamp, 'utf8')), journalWriter());
  assert.equal((await fs.stat(stamp)).mode & 0o077, 0);
  // The journal format itself is unchanged, so an older client still reads what it can.
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(saved), ['version', 'accountId', 'latest', 'invocations']);
  // A field this client does not know, from its own (or an older) writer, is damage.
  saved.invocations[0].laterField = true;
  await fs.writeFile(file, JSON.stringify(saved));
  await assert.rejects(j.load(account), damaged);
  // The same bytes after a newer client's write ask for an update, and nothing is changed or written.
  await fs.writeFile(stamp, JSON.stringify({ client: '99.0.0', contractRevision: researchContractRevision }));
  await assert.rejects(j.load(account), newer);
  await assert.rejects(
    j.update(account, saved.invocations[0].invocationId, () => {}),
    newer
  );
  assert.equal(JSON.parse(await fs.readFile(stamp, 'utf8')).client, '99.0.0');
  // Without a stamp, an entry a newer client started says so.
  await fs.rm(stamp);
  saved.invocations[0].startRequest = {
    client: { name: 'coldharvest', version: '0.0.0', contractRevision: 'go-v2.999' },
  };
  await fs.writeFile(file, JSON.stringify(saved));
  await assert.rejects(j.load(account), newer);
  await assert.rejects(j.readOnly(account), newer);
  // An unreadable stamp explains nothing.
  delete saved.invocations[0].startRequest;
  await fs.writeFile(file, JSON.stringify(saved));
  await fs.writeFile(stamp, '{"client":');
  await assert.rejects(j.load(account), damaged);
});

test('0.1.25: a newer writer is a later release or contract revision, never an equal, older or development one', () => {
  const own = { client: '0.1.25', contractRevision: 'go-v2.68' };
  const by = (client: string, contractRevision = 'go-v2.68') => writtenByNewer({}, { client, contractRevision }, own);
  assert.equal(by('0.1.26'), true);
  assert.equal(by('0.2.0'), true);
  assert.equal(by('1.0.0'), true);
  assert.equal(by('0.1.25', 'go-v2.69'), true);
  assert.equal(by('0.1.25'), false);
  assert.equal(by('0.1.24'), false);
  assert.equal(by('0.0.9', 'go-v2.67'), false);
  assert.equal(by('0.0.0-dev.0'), false);
  // Prereleases of one version by SemVer precedence; its release comes after them all.
  const rc = { client: '0.1.25-rc.1', contractRevision: 'go-v2.68' };
  const byRc = (client: string) => writtenByNewer({}, { client, contractRevision: 'go-v2.68' }, rc);
  assert.equal(byRc('0.1.25-rc.2'), true);
  assert.equal(byRc('0.1.25-rc.10'), true);
  assert.equal(byRc('0.1.25'), true);
  assert.equal(byRc('0.1.25-rc.1'), false);
  assert.equal(byRc('0.1.25-beta.3'), false);
  assert.equal(byRc('0.1.25-rc'), false);
  assert.equal(byRc('0.1.25-rc.1.1'), true);
  assert.equal(by('0.1.25-rc.9'), false);
  assert.equal(by('0.1.25+build.7'), false);
  assert.equal(by('not a version', 'not a revision'), false);
  assert.equal(writtenByNewer({}, null, own), false);
  const started = (version: unknown, contractRevision: unknown) => ({
    invocations: [
      { startRequest: null },
      { startRequest: { client: { name: 'coldharvest', version, contractRevision } } },
    ],
  });
  assert.equal(writtenByNewer(started('0.1.30', 'go-v2.68'), null, own), true);
  assert.equal(writtenByNewer(started('0.1.20', 'go-v2.70'), null, own), true);
  assert.equal(writtenByNewer(started('0.1.20', 'go-v2.60'), null, own), false);
  assert.equal(writtenByNewer({ invocations: 'not a list' }, null, own), false);
  assert.equal(writtenByNewer('{not json', null, own), false);
});

test('records only move forward: identities, the workflow, executions, uploads and operations', async (t) => {
  const j = await journal(t);
  const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  await j.create(account, entry);
  const update = (change: (entry: LaunchInvocation) => void) => j.update(account, entry.invocationId, change);
  const workflow = workflowFixture({ invocationId: entry.invocationId, revision: 3 });
  await update((e) => {
    e.workflow = workflow;
  });
  await assert.rejects(
    update((e) => {
      e.startKey = randomUUID();
    }),
    conflict
  );
  await assert.rejects(
    update((e) => {
      e.workflow = { ...workflow, revision: 2 };
    }),
    conflict
  );
  await assert.rejects(
    update((e) => {
      e.workflow = workflowFixture({ invocationId: entry.invocationId, revision: 9 });
    }),
    conflict,
    'another workflow'
  );
  await assert.rejects(
    update((e) => {
      e.workflow = { ...workflow, command: 'run' };
    }),
    conflict
  );
  const clientExecutionId = randomUUID(),
    taskId = randomUUID();
  const execution = {
    taskId,
    clientExecutionId,
    provider: 'openai',
    mode: 'subscription' as const,
    dispatch: null,
    state: 'intent' as const,
    providerSessionId: null,
    outputFile: null,
    requests: [],
    delivered: null,
    harness: null,
  };
  await update((e) => {
    e.executions.push({ ...execution, instructionsSha256: sha('a') });
  });
  const planned = { ...execution, instructionsSha256: sha('a') };
  assert.equal(preparationIntent([planned], taskId, true, sha('a')), planned);
  assert.equal(preparationIntent([planned], taskId, true, sha('b')), undefined);
  assert.equal(preparationIntent([planned], taskId, false, sha('b')), planned);
  assert.equal(preparationIntent([execution], taskId, true, sha('b')), execution);
  const stalled = { ...planned, clientExecutionId: randomUUID(), instructionsSha256: sha('b') };
  assert.equal(
    preparationIntent([planned, stalled], taskId, false, sha('a'), 'input:' + planned.clientExecutionId),
    planned
  );
  await assert.rejects(
    update((e) => {
      e.executions[0]!.instructionsSha256 = sha('b');
    }),
    conflict
  );
  // A provider start needs the dispatch receipt and the acknowledged request input.
  await assert.rejects(
    update((e) => {
      e.executions[0]!.state = 'started';
    }),
    conflict
  );
  const dispatch = receipt(clientExecutionId);
  const request = { index: 1, kind: 'ordinary' as const, file: 'blobs/x', sha256: sha('b'), byteLength: 3 };
  await assert.rejects(
    update((e) => {
      e.executions[0]!.dispatch = dispatch;
      e.executions[0]!.state = 'authorized';
      e.executions[0]!.requests.push({ ...request, inputId: null, started: true });
    }),
    conflict
  );
  await update((e) => {
    e.executions[0]!.dispatch = dispatch;
    e.executions[0]!.state = 'authorized';
    e.executions[0]!.requests.push({ ...request, inputId: randomUUID(), started: false });
  });
  await update((e) => {
    e.executions[0]!.requests[0]!.started = true;
    e.executions[0]!.state = 'started';
  });
  for (const change of [
    (e: LaunchInvocation) => {
      e.executions[0]!.state = 'authorized';
    },
    (e: LaunchInvocation) => {
      e.executions[0]!.requests[0]!.started = false;
    },
    (e: LaunchInvocation) => {
      e.executions[0]!.dispatch = receipt(clientExecutionId);
    },
    (e: LaunchInvocation) => {
      e.executions.pop();
    },
    (e: LaunchInvocation) => {
      e.executions[0]!.state = 'returned'; // no retained output
    },
    (e: LaunchInvocation) => {
      e.executions.push({ ...execution, state: 'authorized' }); // a duplicate identity, and no receipt
    },
  ])
    await assert.rejects(update(change), conflict);
  await update((e) => {
    e.executions[0]!.state = 'returned';
    e.executions[0]!.outputFile = 'executions/1/output.json';
    e.executions[0]!.delivered = 'complete';
  });
  await assert.rejects(
    update((e) => {
      e.executions[0]!.delivered = 'failure';
    }),
    conflict
  );
  // An acknowledged failure with an unknown outcome may be followed by the recovered completion, not the reverse.
  const recovered = { ...execution, clientExecutionId: randomUUID() };
  const second = receipt(recovered.clientExecutionId);
  await update((e) => {
    e.executions.push({
      ...recovered,
      dispatch: second,
      state: 'unknown',
      requests: [{ ...request, inputId: randomUUID(), started: true }],
      delivered: 'failure',
    });
  });
  await update((e) => {
    Object.assign(e.executions[1]!, {
      state: 'returned',
      outputFile: 'executions/2/output.json',
      delivered: 'complete',
    });
  });
  await assert.rejects(
    update((e) => {
      e.executions[1]!.delivered = 'failure';
    }),
    conflict
  );
  // Uploads: acknowledged bytes and finalization never go back; the bytes a label names never change.
  const upload = {
    id: randomUUID(),
    taskId,
    label: 'input:1',
    purpose: 'input' as const,
    authority: { kind: 'dispatch' as const, ...dispatch },
    mediaType: 'application/json',
    relativePath: null,
    file: `blobs/${sha('c')}`,
    sha256: sha('c'),
    byteLength: 10,
    artifact: null,
    acknowledgedBytes: 0,
    finalized: false,
  };
  const authority = {
    kind: 'dispatch' as const,
    executionId: dispatch.executionId,
    dispatchId: dispatch.dispatchId,
    clientExecutionId,
  };
  await update((e) => {
    e.uploads.push({ ...upload, authority });
  });
  const artifact = { id: randomUUID(), sha256: sha('c'), byteLength: 10 };
  await assert.rejects(
    update((e) => {
      e.uploads[0]!.finalized = true; // before every byte was acknowledged
    }),
    conflict
  );
  await update((e) => {
    Object.assign(e.uploads[0]!, { artifact, acknowledgedBytes: 10, finalized: true });
  });
  for (const change of [
    (e: LaunchInvocation) => {
      e.uploads[0]!.finalized = false;
    },
    (e: LaunchInvocation) => {
      e.uploads[0]!.artifact = { ...artifact, id: randomUUID() };
    },
    (e: LaunchInvocation) => {
      e.uploads[0]!.label = 'input:2';
    },
  ])
    await assert.rejects(update(change), conflict);
  // Operations: the journaled request is immutable, and a settled record never changes.
  const key = randomUUID();
  const body = {
    protocol: 'go-v2',
    idempotencyKey: key,
    workflowRevision: 3,
    lease: { workerId: entry.workerId, generation: 1 },
    reason: 'participant_interrupted',
  };
  const operation = {
    key,
    label: 'pause:1',
    operation: 'pause' as const,
    params: { workflowId: workflow.id },
    body,
    state: 'pending' as const,
    response: null,
  };
  await assert.rejects(
    update((e) => {
      e.operations.push({ ...operation, body: { ...body, idempotencyKey: randomUUID() } });
    }),
    conflict,
    'the body must carry the journaled key'
  );
  await update((e) => {
    e.operations.push(operation);
  });
  await assert.rejects(
    update((e) => {
      e.operations[0]!.body = { ...body, reason: 'other' };
    }),
    conflict
  );
  await update((e) => {
    e.operations[0]!.state = 'rejected';
  });
  await assert.rejects(
    update((e) => {
      e.operations[0]!.state = 'pending';
    }),
    conflict
  );
  // An acknowledged receipt holds a reference to the invocation's workflow, and must resolve to a valid receipt.
  const ackKey = randomUUID();
  const acknowledged = {
    ...operation,
    key: ackKey,
    label: 'pause:2',
    body: { ...body, idempotencyKey: ackKey },
    state: 'acknowledged' as const,
  };
  const receiptFor = (reference: object) => ({
    protocol: 'go-v2',
    idempotencyKey: ackKey,
    replayed: false,
    workflow: reference,
  });
  for (const reference of [{ id: randomUUID(), revision: 3 }, { id: workflow.id, revision: 4 }, { id: workflow.id }])
    await assert.rejects(
      update((e) => {
        e.operations.push({ ...acknowledged, response: receiptFor(reference) });
      }),
      conflict
    );
  await update((e) => {
    e.operations.push({ ...acknowledged, response: receiptFor({ id: workflow.id, revision: 3 }) });
  });
  assert.deepEqual(compactReceipt({ workflow, other: 1 }), { workflow: { id: workflow.id, revision: 3 }, other: 1 });
  assert.deepEqual(restoreReceipt({ workflow: { id: workflow.id, revision: 2 } }, workflow), { workflow });
  assert.deepEqual(restoreReceipt({ artifact: 1 }, null), { artifact: 1 });
  assert.throws(() => restoreReceipt({ workflow: { id: workflow.id, revision: 4 } }, workflow), conflict);
  const saved = (await j.load(account)).invocations[0]!;
  assert.deepEqual(
    [saved.executions.length, saved.uploads.length, saved.operations.length, saved.workflow!.revision],
    [2, 1, 2, 3]
  );
});

test('#156 N3R2-3: a re-critique adopts only a workflow of the result revision it was started for', async (t) => {
  const j = await journal(t);
  const entry = newLaunchInvocation({ kind: 'recritique' }, null);
  const resultRevisionId = randomUUID();
  entry.startRequest = {
    protocol: 'go-v2',
    idempotencyKey: entry.startKey,
    client: { name: 'coldharvest', version: 'synthetic', contractRevision: 'go-v2.50' },
    invocationId: entry.invocationId,
    workerId: entry.workerId,
    settings: { baseRevision: 1, change: null },
    routes: [{ provider: 'openai', mode: 'subscription' }],
    resultRevisionId,
  } as unknown as typeof entry.startRequest;
  await j.create(account, entry);
  const of = (id: string) =>
    workflowFixture({
      invocationId: entry.invocationId,
      command: 'recritique',
      phase: 'reviewing',
      cycles: { consumed: 1, allowed: 1 },
      results: [{ id, taskId: randomUUID(), outcome: 'partial', review: 'pending', targetMatch: null }],
    });
  await assert.rejects(
    j.update(account, entry.invocationId, (e) => {
      e.workflow = of(randomUUID());
    })
  );
  await j.update(account, entry.invocationId, (e) => {
    e.workflow = of(resultRevisionId);
  });
});

test('#106: a relocated results folder needs a run, may move again and is never forgotten', async (t) => {
  const j = await journal(t);
  const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  await j.create(account, entry);
  const update = (change: (entry: LaunchInvocation) => void) => j.update(account, entry.invocationId, change);
  await assert.rejects(
    update((e) => {
      e.relocated = '/synthetic/linux-results';
    })
  );
  const workflow = workflowFixture({
    invocationId: entry.invocationId,
    revision: 3,
    phase: 'novelty',
    runId: randomUUID(),
    targetCard: { id: randomUUID(), sha256: sha('c'), byteLength: 10 },
  });
  await update((e) => {
    e.workflow = workflow;
    e.workspace = { path: '/mnt/c/results', state: 'created' };
    e.relocated = '/synthetic/linux-results';
  });
  await update((e) => {
    e.relocated = '/synthetic/other-results';
  });
  await assert.rejects(
    update((e) => {
      delete e.relocated;
    }),
    conflict
  );
  // The folder first written stays recorded as it was.
  await assert.rejects(
    update((e) => {
      e.workspace = { path: '/synthetic/other-results', state: 'created' };
    }),
    conflict
  );
  const saved = (await j.load(account)).invocations.find((value) => value.invocationId === entry.invocationId)!;
  assert.deepEqual([saved.workspace?.path, saved.relocated], ['/mnt/c/results', '/synthetic/other-results']);
});

test('the go-v2 evidence store takes artifacts up to the go-v2 limit; the go-v1 store keeps its own', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(transportLimits.artifactBytes, 2 * 1024 * 1024 * 1024);
  assert.ok(legacyLimits.artifactBytes < transportLimits.artifactBytes);
  const ids = [randomUUID(), randomUUID()] as const;
  const bounded = new EvidenceStore(root, ...ids, 4);
  assert.equal((await bounded.put(Buffer.from('four'))).byteLength, 4);
  await assert.rejects(bounded.put(Buffer.from('five!')), (e) => e instanceof JournalError && e.reason === 'storage');
  // The same bytes are readable through a store with the go-v2 bound, and refused above a smaller one.
  const held = await launchEvidenceStore(root, ...ids).put(Buffer.from('five!'));
  assert.equal((await launchEvidenceStore(root, ...ids).read(held)).toString(), 'five!');
  await assert.rejects(bounded.read(held), (e) => e instanceof JournalError && e.reason === 'unsafe');
  // Many concurrent retentions of the same file settle each other's staging links and all succeed.
  const source = path.join(root, 'source.bin'),
    content = Buffer.alloc(3 * 1024 * 1024, 7);
  await fs.writeFile(source, content);
  const store = launchEvidenceStore(root, ...ids);
  const all = await Promise.all(Array.from({ length: 12 }, () => store.putFile(source)));
  assert.equal(new Set(all.map((r) => r.sha256)).size, 1);
  assert.ok((await store.read(all[0]!)).equals(content));
  assert.ok((await store.readRange(all[0]!, 1024, 10)).equals(content.subarray(1024, 1034)));
  await assert.rejects(store.readRange(all[0]!, content.length - 1, 2), (e) => e instanceof JournalError);
  const blobs = path.join(store.root, 'blobs');
  assert.deepEqual(
    (await fs.readdir(blobs)).filter((name) => name.endsWith('.tmp')),
    []
  );
  assert.equal((await fs.stat(path.join(blobs, all[0]!.sha256))).nlink, 1);
  await assert.rejects(bounded.putFile(source), (e) => e instanceof JournalError && e.reason === 'storage');
  await assert.rejects(store.putFile(path.join(root, 'missing')), (e) => e instanceof JournalError);
});

test('a journal written by the go-v2.1 client still loads, its requests kept byte for byte (#67 H05)', async (t) => {
  const j = await journal(t);
  const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  const client = { name: 'coldharvest', version: 'synthetic', contractRevision: 'go-v2.1' };
  entry.startRequest = {
    protocol: 'go-v2',
    idempotencyKey: entry.startKey,
    client,
    invocationId: entry.invocationId,
    workerId: entry.workerId,
    settings: { baseRevision: 1, change: null },
    routes: [{ provider: 'openai', mode: 'subscription' }],
    scouting: null,
  } as unknown as typeof entry.startRequest;
  await j.create(account, entry);
  // A resume journaled by the go-v2.1 client, its reply never seen.
  const resume = randomUUID();
  await j.update(account, entry.invocationId, (value) => {
    value.operations.push({
      key: resume,
      label: 'resume:synthetic',
      operation: 'resume',
      params: { workflowId: randomUUID() },
      body: {
        protocol: 'go-v2',
        idempotencyKey: resume,
        client,
        workflowRevision: 1,
        workerId: entry.workerId,
        takeover: false,
      },
      state: 'pending',
      response: null,
    });
  });
  const loaded = (await j.load(account)).invocations.find((value) => value.invocationId === entry.invocationId)!;
  assert.equal((loaded.startRequest as { client: { contractRevision: string } }).client.contractRevision, 'go-v2.1');
  assert.equal(
    (loaded.operations[0]!.body as { client: { contractRevision: string } }).client.contractRevision,
    'go-v2.1'
  );
  // Any other revision is still refused.
  const foreign = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  foreign.startRequest = { ...entry.startRequest, client: { ...client, contractRevision: 'go-v1.10' } } as never;
  await assert.rejects(j.create(account, foreign));
});

test('a pending request the go-v2.1 client journaled is settled, not replayed, and asked afresh (#67 H05)', async (t) => {
  const { LaunchSession } = await import('../src/launch/session.ts');
  const { LaunchServiceError } = await import('../src/launch/service.ts');
  const { researchContractRevision } = await import('@coldharvest/contracts/go-v2');
  const j = await journal(t);
  const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  await j.create(account, entry);
  const workflowId = randomUUID();
  const old = randomUUID();
  const client = { name: 'coldharvest' as const, version: 'synthetic', contractRevision: 'go-v2.1' };
  await j.update(account, entry.invocationId, (value) => {
    value.operations.push({
      key: old,
      label: 'resume:synthetic',
      operation: 'resume',
      params: { workflowId },
      body: {
        protocol: 'go-v2',
        idempotencyKey: old,
        client,
        workflowRevision: 1,
        workerId: entry.workerId,
        takeover: false,
      },
      state: 'pending',
      response: null,
    });
  });
  const sent: { client: { contractRevision: string }; idempotencyKey: string }[] = [];
  const service = {
    call: async (_operation: string, _params: unknown, body: (typeof sent)[number]) => {
      sent.push(body);
      throw new LaunchServiceError('LEASE_LOST', null, 'resume');
    },
  };
  const session = new LaunchSession(
    j,
    service as never,
    account,
    'synthetic-receipt',
    entry.invocationId,
    randomUUID()
  );
  await assert.rejects(
    session.mutate(
      'resume:synthetic',
      'resume',
      { workflowId },
      (key) => ({
        protocol: 'go-v2',
        idempotencyKey: key,
        client: { ...client, contractRevision: researchContractRevision },
        workflowRevision: 1,
        workerId: entry.workerId,
        takeover: false,
      }),
      AbortSignal.timeout(10000)
    ),
    (error: unknown) => error instanceof LaunchServiceError
  );
  // Only the fresh request was sent, under a new key; the old one is settled with its bytes as they were.
  assert.equal(sent.length, 1);
  assert.notEqual(sent[0]!.idempotencyKey, old);
  assert.equal(sent[0]!.client.contractRevision, researchContractRevision);
  const operations = (await j.load(account)).invocations.find(
    (value) => value.invocationId === entry.invocationId
  )!.operations;
  const kept = operations.find((value) => value.key === old)!;
  assert.equal(kept.state, 'rejected');
  assert.equal((kept.body as { client: { contractRevision: string } }).client.contractRevision, 'go-v2.1');
});

test('a dead journal writer finishes one complete transaction, and partial bytes cannot erase earlier work', async (t) => {
  const j = await journal(t);
  const first = newLaunchInvocation({ kind: 'target' }, '/synthetic/cwd');
  await j.create(account, first);
  const committed = await j.load(account);
  const second = newLaunchInvocation({ kind: 'target' }, '/synthetic/cwd');
  const next = { ...committed, latest: second.invocationId, invocations: [...committed.invocations, second] };
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { LaunchJournal } from './src/launch/journal.ts';
    const [root, id, entry] = process.argv.slice(1);
    const j = new LaunchJournal(root, {rename: async () => process.exit(27)});
    await j.create(id, JSON.parse(entry));
  `,
      j.root,
      account,
      JSON.stringify(second),
    ],
    { timeout: 10000 }
  );
  assert.equal(child.status, 27, String(child.stderr));
  const file = path.join(j.root, account + '.json');
  const lock = file + '.lock';
  const saved = await fs.readFile(lock, 'utf8');
  const owner = JSON.parse(saved);
  const stage = file + '.' + owner.stage + '.tmp';
  assert.equal(owner.pid, child.pid);
  if (!owner.scope) {
    assert.deepEqual(await j.load(account), committed);
    await fs.access(stage);
    return;
  }
  for (const uncertain of [
    { ...owner, scope: 'another PID namespace' },
    { pid: owner.pid, acquiredAt: owner.acquiredAt },
  ]) {
    await fs.writeFile(lock, JSON.stringify(uncertain));
    assert.deepEqual(await j.load(account), committed);
    await fs.access(stage);
  }
  await fs.writeFile(lock, saved);
  // 0.1.25: each save this process finishes or sets aside is heard once.
  const heard: JournalRecovery[] = [];
  const stop = onJournalRecovery((recovery) => heard.push(recovery));
  t.after(stop);
  const snapshots = await Promise.all(Array.from({ length: 4 }, () => j.load(account)));
  for (const snapshot of snapshots) assert.deepEqual(snapshot, next);
  assert.deepEqual(heard, ['finished']);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
  await assert.rejects(fs.stat(stage), { code: 'ENOENT' });
  await fs.writeFile(lock, saved, { mode: 0o600 });
  await fs.writeFile(stage, JSON.stringify(committed), { mode: 0o600 });
  await assert.rejects(j.load(account), conflict);
  await fs.writeFile(stage, '{"version":');
  assert.deepEqual(await j.load(account), next);
  assert.ok((await fs.readdir(j.root)).some((name) => name.endsWith('.partial')));
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
  await assert.rejects(fs.stat(stage), { code: 'ENOENT' });
  assert.deepEqual(heard, ['finished', 'set_aside']);
  // A complete staged save a newer client left is newer, never damaged, and is kept as it is.
  await fs.writeFile(lock, saved, { mode: 0o600 });
  const later = { name: 'coldharvest', version: '99.0.0', contractRevision: 'go-v2.999' };
  await fs.writeFile(
    stage,
    JSON.stringify({ ...next, invocations: [...next.invocations, { startRequest: { client: later } }] }),
    { mode: 0o600 }
  );
  await assert.rejects(j.load(account), newer);
  await fs.access(stage);
  assert.deepEqual(heard, ['finished', 'set_aside']);
});

const quiet = (ms: number, noticeMs = 3_000, afterInterruptMs = 5_000) => ({ ms, noticeMs, afterInterruptMs });
const isBusy = (e: unknown) => e instanceof LaunchJournalError && e.reason === 'busy';
const go = () => newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');

test('0.1.29: a save waits for a live writer, is heard once when it waits long, and is still refused past the wait', async (t) => {
  // Parallel slots of one account queue for each whole-journal save; a paid lane's save is not refused within a minute.
  assert.deepEqual(journalWait, { ms: 60_000, noticeMs: 3_000, afterInterruptMs: 5_000 });
  const root = (await journal(t)).root;
  const first = go();
  await new LaunchJournal(root).create(account, first);
  const lock = path.join(root, account + '.json.lock');
  const heard: number[] = [];
  t.after(onJournalWait(() => heard.push(1)));
  // A quick save is not heard.
  const quick = go();
  await new LaunchJournal(root, {}, quiet(30_000, 100)).create(account, quick);
  assert.equal(heard.length, 0);
  // A writer whose owner record is not yet readable is live: it is waited for, never broken. It lets go once the
  // waiting save has been heard.
  await fs.writeFile(lock, '', { mode: 0o600 });
  const release = onJournalWait(() => void fs.unlink(lock));
  const second = go();
  await new LaunchJournal(root, {}, quiet(30_000, 100)).create(account, second);
  release();
  assert.equal(heard.length, 1);
  // Past the wait, a writer still holding the lock ends the save as `busy`, with nothing written.
  await fs.writeFile(lock, '', { mode: 0o600 });
  const tried = performance.now();
  await assert.rejects(new LaunchJournal(root, {}, quiet(300, 100)).create(account, go()), isBusy);
  assert.ok(performance.now() - tried >= 290);
  assert.equal(heard.length, 2);
  await fs.access(lock);
  await fs.unlink(lock);
  const ids = (await new LaunchJournal(root).load(account)).invocations.map((entry) => entry.invocationId);
  assert.deepEqual(ids, [first.invocationId, quick.invocationId, second.invocationId]);
});

test('0.1.29: a save outlasts a live writer that holds the lock past the old two seconds', async (t) => {
  const root = (await journal(t)).root;
  await new LaunchJournal(root).create(account, go());
  const lock = path.join(root, account + '.json.lock');
  await fs.writeFile(lock, '', { mode: 0o600 });
  const released = setTimeout(() => void fs.unlink(lock), 2_500);
  t.after(() => clearTimeout(released));
  const entry = go();
  await new LaunchJournal(root).create(account, entry);
  assert.equal((await new LaunchJournal(root).latest(account))?.invocationId, entry.invocationId);
});

test('0.1.29: saves queued in one process share one wait behind a stuck lock', async (t) => {
  const root = (await journal(t)).root;
  const j = new LaunchJournal(root, {}, quiet(500));
  await j.create(account, go());
  await fs.writeFile(path.join(root, account + '.json.lock'), '', { mode: 0o600 });
  const began = performance.now();
  const results = await Promise.allSettled([j.create(account, go()), j.create(account, go()), j.create(account, go())]);
  const elapsed = performance.now() - began;
  assert.ok(results.every((result) => result.status === 'rejected' && isBusy(result.reason)));
  // Each waiting anew would take three times as long.
  assert.ok(elapsed >= 480 && elapsed < 1_200, String(elapsed));
});

test('0.1.29: interrupts end a save still waiting for another command’s lock, but not one a dead writer blocks', async (t) => {
  const root = (await journal(t)).root;
  const first = go();
  await new LaunchJournal(root).create(account, first);
  const lock = path.join(root, account + '.json.lock');
  const exited: number[] = [];
  const exit = (code: number) => {
    exited.push(code);
    return undefined as never;
  };
  // The first interrupt leaves a waiting save a short grace; it is not waited out for the whole minute.
  await fs.writeFile(lock, '', { mode: 0o600 });
  let began = performance.now();
  await assert.rejects(
    withInterrupt(
      async () => {
        const save = new LaunchJournal(root, {}, quiet(30_000, 3_000, 300)).create(account, go());
        setTimeout(() => process.emit('SIGINT', 'SIGINT'), 100);
        await save;
      },
      { exit }
    ),
    isBusy
  );
  let elapsed = performance.now() - began;
  assert.ok(elapsed >= 380 && elapsed < 5_000, String(elapsed));
  assert.deepEqual(exited, []);
  // A second interrupt gives it up at once, leaving the other command's lock alone.
  began = performance.now();
  await assert.rejects(
    withInterrupt(
      async () => {
        const save = new LaunchJournal(root, {}, quiet(30_000)).create(account, go());
        setTimeout(() => {
          process.emit('SIGINT', 'SIGINT');
          process.emit('SIGINT', 'SIGINT');
        }, 100);
        await save;
      },
      { exit }
    ),
    isBusy
  );
  elapsed = performance.now() - began;
  assert.ok(elapsed < 5_000, String(elapsed));
  assert.deepEqual(exited, [130]);
  await fs.access(lock);
  await fs.unlink(lock);
  assert.deepEqual(
    (await new LaunchJournal(root).load(account)).invocations.map((entry) => entry.invocationId),
    [first.invocationId]
  );
  // A dead writer's lock is recovered and the save goes through even during a forced exit.
  const orphan = go();
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { LaunchJournal } from './src/launch/journal.ts';
    const [root, id, entry] = process.argv.slice(1);
    await new LaunchJournal(root, { rename: async () => process.exit(27) }).create(id, JSON.parse(entry));
  `,
      root,
      account,
      JSON.stringify(orphan),
    ],
    { timeout: 10000 }
  );
  assert.equal(child.status, 27, String(child.stderr));
  if (!JSON.parse(await fs.readFile(lock, 'utf8')).scope) return; // No boot identity here: never recovered.
  const saved = go();
  await withInterrupt(
    async () => {
      const save = new LaunchJournal(root, {}, quiet(30_000)).create(account, saved);
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      await save;
    },
    { exit }
  );
  assert.deepEqual(exited, [130, 130]);
  assert.deepEqual(
    (await new LaunchJournal(root).load(account)).invocations.map((entry) => entry.invocationId),
    [first.invocationId, orphan.invocationId, saved.invocationId]
  );
});

test('0.1.29: a save queued well after the first interrupt still has its own grace behind another command’s lock', async (t) => {
  const root = (await journal(t)).root;
  const first = go();
  await new LaunchJournal(root).create(account, first);
  const lock = path.join(root, account + '.json.lock');
  // A lane's drained work is saved after the interrupt's grace has passed, while another command holds the lock; that
  // command lets go as soon as the save has had to wait.
  const release = onJournalWait(() => void fs.unlink(lock).catch(() => {}));
  t.after(release);
  const late = go();
  const exited: number[] = [];
  await withInterrupt(
    async () => {
      process.emit('SIGINT', 'SIGINT');
      await delay(1_300);
      await fs.writeFile(lock, '', { mode: 0o600 });
      await new LaunchJournal(root, {}, quiet(30_000, 0, 1_000)).create(account, late);
    },
    {
      exit: (code) => {
        exited.push(code);
        return undefined as never;
      },
    }
  );
  assert.deepEqual(exited, []);
  assert.deepEqual(
    (await new LaunchJournal(root).load(account)).invocations.map((entry) => entry.invocationId),
    [first.invocationId, late.invocationId]
  );
});

test('0.1.29: five processes saving to one 20 MB account journal at once all land, none refused', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-journal-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'launch-journals');
  await fs.mkdir(root, { mode: 0o700 });
  const id = randomUUID();
  // A busy account's history: thousands of earlier attempts, past 20 MB, read and rewritten whole on every save.
  const template = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/' + 'p'.repeat(1500));
  const earlier = Array.from({ length: 12_000 }, () => ({
    ...template,
    invocationId: randomUUID(),
    startKey: randomUUID(),
    workerId: randomUUID(),
  }));
  const bytes = JSON.stringify({
    version: 2,
    accountId: id,
    latest: earlier.at(-1)!.invocationId,
    invocations: earlier,
  });
  assert.ok(bytes.length > 20 * 1024 * 1024);
  await fs.writeFile(path.join(root, id + '.json'), bytes, { mode: 0o600 });
  const start = path.join(parent, 'start');
  // Each process is ready before any saves, then all start together; every save that had to wait is counted.
  const script = `
    import * as fs from 'node:fs';
    import { LaunchJournal, LaunchJournalError, newLaunchInvocation, onJournalWait } from './src/launch/journal.ts';
    const [root, id, start] = process.argv.slice(1);
    let waited = 0;
    onJournalWait(() => waited++);
    const j = new LaunchJournal(root, {}, { ms: 60_000, noticeMs: 0, afterInterruptMs: 5_000 });
    process.stdout.write('ready\\n');
    while (!fs.existsSync(start)) await new Promise((resolve) => setTimeout(resolve, 2));
    const ids = [];
    try {
      for (let i = 0; i < 2; i++) {
        const entry = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/slot');
        await j.create(id, entry);
        ids.push(entry.invocationId);
      }
    } catch (error) {
      process.stdout.write(JSON.stringify({ ids, waited, refused: error instanceof LaunchJournalError ? error.reason : String(error) }));
      process.exit(3);
    }
    process.stdout.write(JSON.stringify({ ids, waited }));
  `;
  const children = Array.from({ length: 5 }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, root, id, start], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let ready: () => void;
    const isReady = new Promise<void>((resolve) => (ready = resolve));
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.startsWith('ready\n')) ready();
    });
    child.stderr.on('data', (chunk) => (err += chunk));
    const closed = once(child, 'close').then(([code]) => ({ code, out: out.replace(/^ready\n/u, ''), err }));
    return { child, isReady, closed };
  });
  try {
    const deadline = AbortSignal.timeout(60_000);
    await Promise.race([
      Promise.all(children.map(({ isReady }) => isReady)),
      once(deadline, 'abort').then(() => assert.fail('the writers never became ready')),
    ]);
    const began = performance.now();
    await fs.writeFile(start, '');
    const results = await Promise.all(children.map(({ closed }) => closed));
    const reports = results.map(({ code, out, err }) => {
      assert.equal(code, 0, out + err);
      return JSON.parse(out) as { ids: string[]; waited: number };
    });
    const waited = reports.reduce((sum, report) => sum + report.waited, 0);
    t.diagnostic(
      `${(bytes.length / 1024 / 1024).toFixed(1)} MB; 10 saves in ${Math.round(performance.now() - began)} ms; ${waited} waited for another's`
    );
    assert.ok(waited >= 1);
    const saved = await new LaunchJournal(root).load(id);
    const ids = new Set(saved.invocations.map((entry) => entry.invocationId));
    const added = reports.flatMap((report) => report.ids);
    assert.equal(added.length, 10);
    for (const entry of added) assert.ok(ids.has(entry));
    assert.equal(saved.invocations.length, earlier.length + 10);
    assert.ok(added.includes(saved.latest!));
    assert.deepEqual(
      (await fs.readdir(root)).filter((name) => name.endsWith('.lock') || name.endsWith('.tmp')),
      []
    );
  } finally {
    // No writer outlives the test or its fixture.
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.allSettled(children.map(({ closed }) => closed));
  }
});

test('two interrupts during a staged write wait for the rename and lock cleanup', async (t) => {
  const root = (await journal(t)).root;
  const exited: number[] = [];
  const j = new LaunchJournal(root, {
    rename: async (from, to) => {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      assert.deepEqual(exited, []);
      await fs.rename(from, to);
    },
  });
  const entry = newLaunchInvocation({ kind: 'target' }, '/synthetic/cwd');
  await withInterrupt(() => j.create(account, entry), {
    exit: (code) => {
      exited.push(code);
      return undefined as never;
    },
  });
  assert.deepEqual(exited, [130]);
  // 0.1.25: the writer stamp sits beside the journal.
  assert.deepEqual((await fs.readdir(root)).sort(), [account + '.json', account + '.writer.json']);
  assert.equal((await j.latest(account))?.invocationId, entry.invocationId);
});

test('a damaged claimed guest journal is reported as that journal, not the account’s own', async (t) => {
  const j = await journal(t);
  const guest = randomUUID();
  await j.create(account, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  await j.create(guest, newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'));
  await fs.writeFile(path.join(j.root, `${guest}.json`), '{not json');
  await assert.rejects(
    localLaunchHistory(j, account, [guest]),
    (e) => e instanceof LaunchJournalError && e.reason === 'corrupt' && e.accountId === guest
  );
  await fs.writeFile(path.join(j.root, `${account}.json`), '{not json');
  await assert.rejects(
    localLaunchHistory(j, account, [guest]),
    (e) => e instanceof LaunchJournalError && e.reason === 'corrupt' && e.accountId === account
  );
});
