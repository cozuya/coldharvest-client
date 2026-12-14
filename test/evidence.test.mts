import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { researchFixtures, fixtureId } from '@coldharvest/contracts/go-v1/fixtures';
import { transportBytesDigest } from '@coldharvest/contracts/go-v1';
import { Journal, newInvocation, JournalError } from '../src/persistence/journal.ts';
import { EvidenceStore } from '../src/persistence/evidence.ts';
import { Workspace, WorkspaceError } from '../src/persistence/workspace.ts';
import { ResearchSession } from '../src/workflow/session.ts';
import { EvidenceTransfer } from '../src/workflow/transfer.ts';
import { DevelopmentService } from '../src/development/service.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { stagingPrefix, isStagedFile, publishImmutable } from '../src/persistence/atomic-file.ts';
import { syncResearch } from '../src/workflow/sync.ts';
import { ServiceError } from '../src/service/messages.ts';
import { TransportError } from '../src/http.ts';
import { pauseReason } from '../src/workflow/go.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function fixture(revealed = true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-evidence-'));
  roots.push(root);
  const shared = await researchFixtures(),
    accountId = fixtureId(900);
  const journal = new Journal(path.join(root, 'journals'));
  const invocation = newInvocation({ kind: 'go', path: 'results' }, root);
  invocation.invocationId = shared.workflow.invocationId;
  invocation.workflow = structuredClone(shared.workflow);
  if (revealed)
    Object.assign(invocation.workflow, {
      phase: 'archiving',
      tasks: [],
      runId: fixtureId(501),
      selection: { problemId: fixtureId(502), versionId: fixtureId(503), reservationId: fixtureId(504) },
      targetCard: { problemId: fixtureId(502), versionId: fixtureId(503), problemNo: 1, candidate: shared.candidate },
    });
  await journal.create(accountId, invocation);
  const service = new DevelopmentService(LOCAL_DEVELOPMENT, {
    async request() {
      throw new Error('This filesystem test must not make HTTP requests.');
    },
  });
  const session = new ResearchSession(journal, service, accountId, 'x'.repeat(43), invocation.invocationId);
  // These filesystem tests supply the current service view locally; paired tests exercise real reads.
  service.call = (async (operation: string) => {
    assert.equal(operation, 'getWorkflow', 'filesystem fixture permits only the current-view read');
    return { protocol: 'go-v1', workflow: (await session.entry()).workflow! };
  }) as typeof service.call;
  const store = new EvidenceStore(path.join(root, 'evidence'), accountId, invocation.invocationId);
  return { root, journal, session, store, transfer: new EvidenceTransfer(session, store), shared };
}
function standing(assessment = 910, verdict: 'check_passed' | 'check_incomplete' = 'check_passed') {
  return {
    format: 'novelty-standing-v1' as const,
    problemVersionId: fixtureId(503),
    assessmentId: fixtureId(assessment),
    priorAssessmentId: assessment === 910 ? null : fixtureId(910),
    verdict,
    reason: 'SYNTHETIC_PRIVATE_REASON',
    materialLeads: [],
    timing: {
      provenance: 'service_record' as const,
      recordedAt: '2026-10-01T12:00:00.000Z',
      executionId: null,
      dispatchedAt: null,
      receivedAt: null,
      modelClaimedCheckedAt: null,
    },
  };
}

test('a first reassessment arriving after archive recovery is observed even when cached standing is absent', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  assert.equal((await f.session.entry()).workflow!.noveltyStanding, undefined);
  let reads = 0;
  f.session.refresh = async () => {
    reads++;
    await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
      entry.workflow!.noveltyStanding = standing(911, 'check_incomplete');
    });
    return (await f.session.entry()).workflow!;
  };
  const inventory: any = { workflowId: workspace.workflowId, through: 0, entries: [], snapshots: [], files: {} };
  await workspace.publish(f.transfer, inventory);
  assert.equal(reads, 1);
  const observation = JSON.parse(await fs.readFile(path.join(workspace.root, '.ch/novelty/000000000001.json'), 'utf8'));
  assert.equal(observation.verdict, 'check_incomplete');
  assert.equal(observation.freshness, 'service_read');
  assert.equal(observation.assessmentId, standing(911).assessmentId);
});

test('an orphaned publication lock names its path and recorded process without deleting evidence or the lock', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing();
  });
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  const folder = path.join(workspace.root, '.ch', 'novelty');
  await fs.mkdir(folder);
  const lock = path.join(folder, 'publication.lock');
  const bytes = JSON.stringify({ pid: child.pid, acquiredAt: '2026-10-01T00:00:00.000Z' });
  await fs.writeFile(lock, bytes, { mode: 0o600 });
  const inventory: any = { workflowId: workspace.workflowId, through: 0, entries: [], snapshots: [], files: {} };
  await assert.rejects(workspace.publish(f.transfer, inventory), (error: unknown) => {
    assert(error instanceof WorkspaceError);
    assert.equal(error.reason, 'publication_locked');
    assert(error.message.includes('.ch/novelty/publication.lock'));
    assert(error.message.includes(String(child.pid)));
    assert.match(error.message, /Confirm that its writer has stopped/);
    return true;
  });
  assert.equal(await fs.readFile(lock, 'utf8'), bytes);
});

test('a transient novelty read defers only metadata; unchanged standing exports are idempotent', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing();
  });
  const bytes = Buffer.from('SYNTHETIC accepted proof\r\n'),
    file = await f.store.put(bytes);
  const artifact = { id: fixtureId(916), sha256: file.sha256, byteLength: file.byteLength };
  const inventory: any = {
    workflowId: workspace.workflowId,
    through: 1,
    snapshots: [],
    entries: [
      {
        kind: 'upload',
        sequence: 1,
        taskId: f.shared.task.id,
        executionId: null,
        inputId: null,
        purpose: 'research_output',
        artifact,
      },
    ],
    files: { [artifact.id]: file },
  };
  const folder = path.join(workspace.root, '.ch', 'novelty');
  for (const error of [
    new TransportError('timeout'),
    new TransportError('broken_body'),
    new ServiceError('INTERNAL_ERROR'),
    new ServiceError('MONGO_UNAVAILABLE'),
  ]) {
    f.session.refresh = async () => {
      throw error;
    };
    assert.deepEqual(await workspace.publish(f.transfer, inventory), { files: 1, withheld: 0 });
    assert.deepEqual(
      await fs.readFile(path.join(workspace.root, 'research', f.shared.task.id, 'artifacts', artifact.id)),
      bytes
    );
    assert.deepEqual(await fs.readdir(folder), []);
  }
  f.session.refresh = async () => (await f.session.entry()).workflow!;
  await workspace.publish(f.transfer, inventory);
  const first = await fs.readFile(path.join(folder, '000000000001.json'));
  await workspace.publish(f.transfer, inventory);
  assert.deepEqual((await fs.readdir(folder)).sort(), ['000000000001.json', 'README.txt']);
  assert.deepEqual(await fs.readFile(path.join(folder, '000000000001.json')), first);
  for (const error of [
    new ServiceError('FORBIDDEN'),
    new ServiceError('INVALID_RESPONSE'),
    new JournalError('conflict'),
    new DOMException('aborted', 'AbortError'),
  ]) {
    f.session.refresh = async () => {
      throw error;
    };
    await assert.rejects(workspace.publish(f.transfer, inventory), (actual) => actual === error);
    assert.deepEqual(await fs.readFile(path.join(folder, '000000000001.json')), first);
  }
});

for (const operation of ['writeFile', 'sync', 'readdir', 'close', 'unlink'] as const)
  test(`novelty publication ${operation} failures retain storage diagnostics`, async () => {
    const f = await fixture(),
      workspace = await Workspace.create(f.session);
    await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
      entry.workflow!.noveltyStanding = standing();
    });
    f.session.refresh = async () => (await f.session.entry()).workflow!;
    const folder = path.join(workspace.root, '.ch', 'novelty'),
      lock = path.join(folder, 'publication.lock');
    const inventory: any = { workflowId: workspace.workflowId, through: 0, entries: [], snapshots: [], files: {} };
    const open = filesystem.open,
      readdir = filesystem.readdir,
      unlink = filesystem.unlink;
    const fail = () => {
      throw Object.assign(new Error('synthetic filesystem failure'), {
        code: operation === 'writeFile' ? 'ENOSPC' : 'EIO',
      });
    };
    filesystem.open = async (...args: any[]) => {
      const handle = await (open as any)(...args);
      if (String(args[0]) === lock && args[1] === 'wx' && ['writeFile', 'sync', 'close'].includes(operation)) {
        const close = handle.close.bind(handle);
        (handle as any)[operation] = async () => {
          if (operation === 'close') await close();
          fail();
        };
      }
      return handle;
    };
    filesystem.readdir = (async (...args: any[]) => {
      if (operation === 'readdir' && String(args[0]) === folder) fail();
      return (readdir as any)(...args);
    }) as typeof readdir;
    filesystem.unlink = async (...args: any[]) => {
      if (operation === 'unlink' && String(args[0]) === lock) fail();
      return (unlink as any)(...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(workspace.publish(f.transfer, inventory), (error: unknown) => {
        assert(error instanceof WorkspaceError);
        assert.equal(error.reason, 'storage');
        assert.equal(pauseReason(error, false), 'local_storage');
        assert.match(error.message, /Workspace storage failed/);
        return true;
      });
    } finally {
      filesystem.open = open;
      filesystem.readdir = readdir;
      filesystem.unlink = unlink;
      syncBuiltinESMExports();
    }
  });

test('novelty lock cleanup preserves the primary error and never removes a replacement lock', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing();
  });
  const folder = path.join(workspace.root, '.ch', 'novelty'),
    lock = path.join(folder, 'publication.lock');
  const inventory: any = { workflowId: workspace.workflowId, through: 0, entries: [], snapshots: [], files: {} };
  const primary = new ServiceError('FORBIDDEN');
  f.session.refresh = async () => {
    await fs.rename(lock, lock + '.preserved');
    await fs.writeFile(lock, 'replacement writer');
    throw primary;
  };
  await assert.rejects(workspace.publish(f.transfer, inventory), (error) => error === primary);
  assert.equal(await fs.readFile(lock, 'utf8'), 'replacement writer');
  await fs.unlink(lock); // Only this synthetic replacement, after its writer stopped.
  f.session.refresh = async () => {
    await fs.unlink(lock);
    return (await f.session.entry()).workflow!;
  };
  assert.deepEqual(await workspace.publish(f.transfer, inventory), { files: 0, withheld: 0 });
  assert.equal(JSON.parse(await fs.readFile(path.join(folder, '000000000001.json'), 'utf8')).verdict, 'check_passed');
});

test('a waiting publisher reloads the retired target standing after a newer observation is exported', {
  timeout: 10_000,
}, async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing();
  });
  const entered = Promise.withResolvers<void>(),
    waiting = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const entry = f.session.entry.bind(f.session);
  let reads = 0,
    refreshes = 0;
  f.session.entry = async () => {
    const value = await entry();
    if (++reads === 4) waiting.resolve(); // Second publisher's pre-lock scope contains the old head.
    return value;
  };
  f.session.refresh = async () => {
    if (++refreshes === 1) {
      entered.resolve();
      await release.promise;
      await f.journal.update(f.session.accountId, f.session.invocationId, (value) => {
        value.workflow!.noveltyStanding = standing(911, 'check_incomplete');
      });
    } else {
      await f.journal.update(f.session.accountId, f.session.invocationId, (value) => {
        value.workflow = { ...f.shared.workflow, revision: value.workflow!.revision + 1 };
      });
    }
    return (await entry()).workflow!;
  };
  const inventory: any = { workflowId: workspace.workflowId, through: 0, entries: [], snapshots: [], files: {} };
  const first = workspace.publish(f.transfer, inventory);
  await entered.promise;
  const second = workspace.publish(f.transfer, inventory);
  await waiting.promise;
  release.resolve();
  await Promise.all([first, second]);
  const folder = path.join(workspace.root, '.ch', 'novelty');
  const old = JSON.parse(await fs.readFile(path.join(folder, '000000000001.json'), 'utf8'));
  const latest = JSON.parse(await fs.readFile(path.join(folder, '000000000002.json'), 'utf8'));
  assert.equal(old.verdict, 'check_incomplete');
  assert.equal(latest.verdict, 'check_incomplete');
  assert.equal(latest.assessmentId, old.assessmentId);
  assert.equal(latest.freshness, 'historical_retired_target');
});
test('a retired workspace exports its cached standing with an explicit historical label', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing(911, 'check_incomplete');
  });
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow = { ...f.shared.workflow, revision: entry.workflow!.revision + 1 };
  });
  f.session.service.call = (async () => ({
    protocol: 'go-v1',
    workflow: (await f.session.entry()).workflow!,
  })) as typeof f.session.service.call;
  await workspace.publish(f.transfer, {
    workflowId: workspace.workflowId,
    through: 0,
    entries: [],
    snapshots: [],
    files: {},
  } as any);
  const metadata = JSON.parse(
    await fs.readFile(path.join(workspace.root, '.ch', 'novelty', '000000000001.json'), 'utf8')
  );
  assert.equal(metadata.freshness, 'historical_retired_target');
  assert.equal(metadata.verdict, 'check_incomplete');
  assert.equal(metadata.runId, workspace.runId);
  assert.equal((await f.session.entry()).workflow!.runId, null);
});

test('equal workflow revisions cannot let an older concurrent refresh overwrite a new reassessment', async () => {
  const f = await fixture();
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing();
  });
  const old = structuredClone((await f.session.entry()).workflow!);
  const next = { ...old, noveltyStanding: standing(911, 'check_incomplete') };
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  f.session.service.call = (async (
    _operation: string,
    _params: any,
    _body: any,
    _receipt: any,
    _signal: any,
    query: any
  ) => {
    assert.deepEqual(query, { includeNoveltyStanding: '1' });
    if (++calls === 1) {
      entered.resolve();
      await release.promise;
      return { protocol: 'go-v1', workflow: old };
    }
    return { protocol: 'go-v1', workflow: next };
  }) as typeof f.session.service.call;
  const second = new ResearchSession(
    f.journal,
    f.session.service,
    f.session.accountId,
    f.session.receipt,
    f.session.invocationId
  );
  const slow = f.session.refresh(new AbortController().signal);
  await entered.promise;
  await second.refresh(new AbortController().signal);
  release.resolve();
  assert.equal((await slow).noveltyStanding?.assessmentId, next.noveltyStanding.assessmentId);
  assert.equal(calls, 3); // Older equal-revision response forces a new service read.
  assert.equal((await f.session.entry()).workflow!.noveltyStanding?.verdict, 'check_incomplete');
  await assert.rejects(
    f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
      entry.workflow!.cycles.allowed++;
    }),
    { reason: 'conflict' }
  ); // Other equal-revision state remains immutable.
});

test('concurrent exports append ordered sanitized standing observations and preserve original research bytes', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing();
  });
  const original = Buffer.from('SYNTHETIC original proof\r\n');
  const file = await f.store.put(original);
  const inventory: any = {
    workflowId: workspace.workflowId,
    through: 1,
    snapshots: [],
    entries: [
      {
        kind: 'upload',
        sequence: 1,
        executionId: null,
        inputId: null,
        taskId: f.shared.task.id,
        purpose: 'research_output',
        artifact: { id: fixtureId(915), sha256: file.sha256, byteLength: file.byteLength },
      },
    ],
    files: { [fixtureId(915)]: file },
  };
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let reads = 0;
  f.session.service.call = (async () => {
    const count = ++reads;
    if (count === 1) {
      entered.resolve();
      await release.promise;
    }
    return {
      protocol: 'go-v1',
      workflow: {
        ...(await f.session.entry()).workflow!,
        noveltyStanding: count === 1 ? standing() : standing(911, 'check_incomplete'),
      },
    };
  }) as typeof f.session.service.call;
  const one = workspace.publish(f.transfer, inventory);
  await entered.promise;
  const two = workspace.publish(f.transfer, inventory);
  release.resolve();
  await Promise.all([one, two]);
  const folder = path.join(workspace.root, '.ch', 'novelty');
  const first = await fs.readFile(path.join(folder, '000000000001.json'), 'utf8');
  const latest = await fs.readFile(path.join(folder, '000000000002.json'), 'utf8');
  assert.equal(JSON.parse(first).verdict, 'check_passed');
  assert.equal(JSON.parse(latest).verdict, 'check_incomplete');
  assert.equal(JSON.parse(latest).freshness, 'service_read');
  assert.equal(JSON.parse(latest).priorAssessmentId, fixtureId(910));
  assert(!latest.includes('SYNTHETIC_PRIVATE_REASON'));
  assert(!latest.includes('materialLeads'));
  assert.deepEqual(
    await fs.readFile(path.join(workspace.root, 'research', f.shared.task.id, 'artifacts', fixtureId(915))),
    original
  );
  assert.equal(await fs.readFile(path.join(folder, '000000000001.json'), 'utf8'), first);
  assert.match(await fs.readFile(path.join(folder, 'README.txt'), 'utf8'), /largest numbered JSON/);
  await fs.rename(folder, folder + '-preserved');
  await fs.symlink(folder + '-preserved', folder);
  await assert.rejects(workspace.publish(f.transfer, inventory), { reason: 'unsafe' });
  assert.equal(await fs.readFile(path.join(folder + '-preserved', '000000000002.json'), 'utf8'), latest);
});
test('workspace is created only after novelty, excludes credentials, and never overwrites a conflicting destination', async () => {
  const f = await fixture(false);
  await assert.rejects(
    Workspace.create(f.session),
    (error) => error instanceof WorkspaceError && error.reason === 'not_ready'
  );
  await assert.rejects(fs.stat(path.join(f.root, 'results')), { code: 'ENOENT' });
  const ready = await fixture();
  await fs.mkdir(path.join(ready.root, 'results'));
  await fs.writeFile(path.join(ready.root, 'results', 'keep.txt'), 'keep');
  await assert.rejects(
    Workspace.create(ready.session),
    (error) => error instanceof WorkspaceError && error.reason === 'conflict'
  );
  assert.equal(await fs.readFile(path.join(ready.root, 'results', 'keep.txt'), 'utf8'), 'keep');
  assert.equal((await ready.session.entry()).workspace?.state, 'planned');
});
test('workspace identity rejects account mismatch, move and symlinked ancestors without changing files', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  const manifest = JSON.parse(await fs.readFile(path.join(workspace.root, '.ch', 'manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), [
    'accountId',
    'invocationId',
    'path',
    'runId',
    'version',
    'workflowId',
  ]);
  await assert.rejects(
    Workspace.open(workspace.root, fixtureId(901)),
    (error) => error instanceof WorkspaceError && error.reason === 'account'
  );
  await fs.rename(workspace.root, `${workspace.root}-moved`);
  await assert.rejects(
    Workspace.open(`${workspace.root}-moved`, f.session.accountId),
    (error) => error instanceof WorkspaceError && error.reason === 'moved'
  );
  await fs.symlink(`${workspace.root}-moved`, workspace.root);
  await assert.rejects(
    Workspace.create(f.session),
    (error) => error instanceof WorkspaceError && error.reason === 'unsafe'
  );
});
test('public reconstruction copies public content, quarantines hidden/control artifacts and preserves edited files', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  const secret = await f.store.put(Buffer.from('private exact input'));
  const publicFile = await f.store.put(Buffer.from('full useful research'));
  const ref = { id: fixtureId(510), sha256: publicFile.sha256, byteLength: publicFile.byteLength };
  const inventory: any = {
    workflowId: (await f.session.entry()).workflow!.id,
    through: 2,
    entries: [
      {
        sequence: 1,
        taskId: f.shared.task.id,
        executionId: null,
        kind: 'input',
        artifact: { id: fixtureId(511), sha256: secret.sha256, byteLength: secret.byteLength },
        purpose: 'private_input',
        inputId: fixtureId(512),
      },
      {
        sequence: 2,
        taskId: f.shared.task.id,
        executionId: f.shared.dispatch.executionId,
        kind: 'full_output',
        artifact: ref,
        purpose: 'research_output',
        inputId: null,
      },
    ],
    files: { [fixtureId(511)]: secret, [ref.id]: publicFile },
    snapshots: [],
  };
  assert.deepEqual(await workspace.publish(f.transfer, inventory), { files: 1, withheld: 0 });
  const file = path.join(workspace.root, `research/${f.shared.task.id}/artifacts/${ref.id}`);
  assert.equal(await fs.readFile(file, 'utf8'), 'full useful research');
  await fs.writeFile(file, 'user edited research');
  await assert.rejects(workspace.publish(f.transfer, inventory), WorkspaceError);
  assert.equal(await fs.readFile(file, 'utf8'), 'user edited research');
  for (const relativePath of ['../escape', '.gitignore', '.lake/config', 'AGENTS.md', 'proofs/CLAUDE.md']) {
    const useful = await f.store.put(Buffer.from('A separate safe result'));
    const safeRef = { id: fixtureId(514), sha256: useful.sha256, byteLength: useful.byteLength };
    const hostile = {
      ...inventory,
      files: { ...inventory.files, [safeRef.id]: useful },
      snapshots: [
        {
          taskId: f.shared.task.id,
          snapshotId: fixtureId(513),
          manifest: {
            entries: [
              { relativePath, artifact: ref },
              { relativePath: 'safe.txt', artifact: safeRef },
            ],
          },
        },
      ],
    };
    if (relativePath === '../escape') await assert.rejects(workspace.publish(f.transfer, hostile));
    else {
      assert.deepEqual(await workspace.publish(f.transfer, hostile), { files: 1, withheld: 1 });
      assert.equal(
        await fs.readFile(file, 'utf8'),
        'user edited research',
        'quarantined artifact also excluded from generic publication'
      );
    }
  }
});
test('hash-addressed evidence rejects symlink/hardlink/corrupt content and keeps partial bytes after disk failure', async () => {
  const f = await fixture(),
    bytes = Buffer.from('preserve useful private evidence');
  const retained = await f.store.put(bytes),
    file = path.join(f.store.root, retained.file);
  await fs.link(file, path.join(f.root, 'linked'));
  await assert.rejects(f.store.read(retained), JournalError);
  await fs.unlink(path.join(f.root, 'linked'));
  await fs.writeFile(file, Buffer.alloc(bytes.length, 0));
  await assert.rejects(f.store.read(retained), JournalError);
  await assert.rejects(f.store.put(bytes), JournalError);
  await fs.rename(file, `${file}.kept`);
  await fs.symlink(`${file}.kept`, file);
  await assert.rejects(f.store.read(retained));
  const partial = Buffer.from('incomplete future write'),
    hash = await transportBytesDigest(partial),
    original = filesystem.open;
  filesystem.open = async (...args: any[]) => {
    const handle = await (original as any)(...args);
    if (String(args[0]).startsWith(path.join(f.store.root, 'blobs', stagingPrefix(hash))) && args[1] === 'wx') {
      handle.writeFile = async () => {
        await handle.write(partial.subarray(0, 5));
        throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.store.put(partial), (error) => error instanceof JournalError && error.reason === 'storage');
  } finally {
    filesystem.open = original;
    syncBuiltinESMExports();
  }
  await assert.rejects(fs.stat(path.join(f.store.root, `blobs/${hash}`)), { code: 'ENOENT' });
  const staged = (await fs.readdir(path.join(f.store.root, 'blobs'))).find((name) => isStagedFile(name, hash))!;
  assert.equal(await fs.readFile(path.join(f.store.root, 'blobs', staged), 'utf8'), partial.subarray(0, 5).toString());
  assert.deepEqual(await f.store.read(await f.store.put(partial)), partial);
  assert.equal(await fs.readFile(path.join(f.store.root, 'blobs', staged), 'utf8'), partial.subarray(0, 5).toString());
});

test('immutable publication recovers a crash after linking without replacing edited or foreign linked files', async () => {
  const f = await fixture();
  const original = filesystem.unlink;
  filesystem.unlink = async (...args: any[]) => {
    if (isStagedFile(path.basename(String(args[0])), 'result.txt'))
      throw Object.assign(new Error('interrupted'), { code: 'EIO' });
    return (original as any)(...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(publishImmutable(f.root, 'result.txt', Buffer.from('complete result')));
  } finally {
    filesystem.unlink = original;
    syncBuiltinESMExports();
  }
  assert.equal((await fs.stat(path.join(f.root, 'result.txt'))).nlink, 2);
  await publishImmutable(f.root, 'result.txt', Buffer.from('complete result'));
  assert.equal((await fs.stat(path.join(f.root, 'result.txt'))).nlink, 1);
  await fs.writeFile(path.join(f.root, 'result.txt'), 'user change');
  await assert.rejects(publishImmutable(f.root, 'result.txt', Buffer.from('complete result')));
  assert.equal(await fs.readFile(path.join(f.root, 'result.txt'), 'utf8'), 'user change');
});

test('workspace creation retries interrupted control-directory and manifest writes using its durable claim', async () => {
  for (const boundary of ['directory', 'write']) {
    const f = await fixture();
    const open = filesystem.open,
      mkdir = filesystem.mkdir;
    filesystem.mkdir = async (...args: any[]) => {
      const result = await (mkdir as any)(...args);
      if (boundary === 'directory' && args[0] === path.join(f.root, 'results', '.ch'))
        throw Object.assign(new Error('interrupted after mkdir'), { code: 'EIO' });
      return result;
    };
    filesystem.open = async (...args: any[]) => {
      const handle = await (open as any)(...args);
      if (boundary === 'write' && isStagedFile(path.basename(String(args[0])), 'manifest.json') && args[1] === 'wx')
        handle.writeFile = async () => {
          await handle.write('{partial');
          throw Object.assign(new Error('full disk'), { code: 'ENOSPC' });
        };
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(Workspace.create(f.session), WorkspaceError);
    } finally {
      filesystem.open = open;
      filesystem.mkdir = mkdir;
      syncBuiltinESMExports();
    }
    assert((await f.session.entry()).workspace?.creationId);
    const workspace = await Workspace.create(f.session);
    assert.equal((await Workspace.open(workspace.root, f.session.accountId)).invocationId, f.session.invocationId);
    assert.equal((await f.session.entry()).workspace?.state, 'created');
    if (boundary === 'write')
      assert((await fs.readdir(path.join(workspace.root, '.ch'))).some((name) => isStagedFile(name, 'manifest.json')));
  }
  const foreign = await fixture();
  await fs.mkdir(path.join(foreign.root, 'results', '.ch'), { recursive: true });
  await assert.rejects(
    Workspace.create(foreign.session),
    (error) => error instanceof WorkspaceError && error.reason === 'conflict'
  );
});

test('sync without an acknowledged workflow is a neutral state and makes no network request', async () => {
  const f = await fixture();
  const journal = new Journal(path.join(f.root, 'empty-journal'));
  const signal = new AbortController().signal;
  assert.equal(
    (await syncResearch(journal, f.session.service, f.session.accountId, 'x'.repeat(43), signal)).state,
    'empty'
  );
  await journal.create(f.session.accountId, await f.session.entry());
  await journal.create(f.session.accountId, newInvocation({ kind: 'go', path: null }, f.root));
  assert.equal(
    (await syncResearch(journal, f.session.service, f.session.accountId, 'x'.repeat(43), signal)).state,
    'pending_start'
  );
});

test('explicit sync selects an unplanned historical destination or exact manifest invocation and rejects ambiguous missing history', async () => {
  const f = await fixture();
  const old = { root: path.join(f.root, 'results') };
  const oldEntry = await f.session.entry();
  assert.equal(oldEntry.workspace, null, 'interrupted before workspace planning');
  const newer = newInvocation({ kind: 'go', path: 'new-results' }, f.root);
  newer.workflow = { ...structuredClone(oldEntry.workflow!), id: fixtureId(920), invocationId: newer.invocationId };
  await f.journal.create(f.session.accountId, newer);
  const next = new ResearchSession(
    f.journal,
    f.session.service,
    f.session.accountId,
    f.session.receipt,
    newer.invocationId
  );
  await Workspace.create(next);
  const expected = new Error('Selection verified; stop before network.');
  let selected: string | undefined;
  f.session.service.call = (async (operation: string, params: any) => {
    if (operation === 'latestWorkflow') return { workflow: null };
    assert.equal(operation, 'getWorkflow');
    selected = params.workflowId;
    throw expected;
  }) as typeof f.session.service.call;
  await assert.rejects(
    syncResearch(
      f.journal,
      f.session.service,
      f.session.accountId,
      f.session.receipt,
      new AbortController().signal,
      old.root
    ),
    (error) => error === expected
  );
  assert.equal(selected, oldEntry.workflow!.id);
  const reused = newInvocation({ kind: 'go', path: 'results' }, f.root);
  reused.workflow = { ...structuredClone(oldEntry.workflow!), id: fixtureId(921), invocationId: reused.invocationId };
  await f.journal.create(f.session.accountId, reused);
  const reuseSession = new ResearchSession(
    f.journal,
    f.session.service,
    f.session.accountId,
    f.session.receipt,
    reused.invocationId
  );
  await Workspace.create(reuseSession);
  await assert.rejects(
    syncResearch(
      f.journal,
      f.session.service,
      f.session.accountId,
      f.session.receipt,
      new AbortController().signal,
      old.root
    ),
    (error) => error === expected
  );
  assert.equal(
    selected,
    reused.workflow.id,
    'manifest selects the newer invocation even though older history has the same path'
  );
  await fs.rm(old.root, { recursive: true });
  await assert.rejects(
    syncResearch(
      f.journal,
      f.session.service,
      f.session.accountId,
      f.session.receipt,
      new AbortController().signal,
      old.root
    ),
    (error) => error instanceof WorkspaceError && error.reason === 'ambiguous'
  );
});

test('workspace reconstruction honors cancellation between publications and preserves completed bytes', async () => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  const one = await f.store.put(Buffer.from('first safe result')),
    two = await f.store.put(Buffer.from('second safe result'));
  const refs = [one, two].map((file, index) => ({
    id: fixtureId(950 + index),
    sha256: file.sha256,
    byteLength: file.byteLength,
  }));
  const inventory: any = {
    workflowId: (await f.session.entry()).workflow!.id,
    through: 2,
    snapshots: [],
    entries: refs.map((artifact, index) => ({
      sequence: index + 1,
      taskId: f.shared.task.id,
      executionId: null,
      kind: 'upload',
      artifact,
      purpose: 'research_output',
      inputId: null,
    })),
    files: { [refs[0]!.id]: one, [refs[1]!.id]: two },
  };
  const controller = new AbortController(),
    original = filesystem.link;
  filesystem.link = async (...args: any[]) => {
    const result = await (original as any)(...args);
    if (String(args[1]).endsWith(refs[0]!.id)) controller.abort();
    return result;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      workspace.publish(f.transfer, inventory, controller.signal),
      (error: any) => error.name === 'AbortError'
    );
  } finally {
    filesystem.link = original;
    syncBuiltinESMExports();
  }
  const output = path.join(workspace.root, 'research', f.shared.task.id, 'artifacts');
  assert.equal(await fs.readFile(path.join(output, refs[0]!.id), 'utf8'), 'first safe result');
  await assert.rejects(fs.stat(path.join(output, refs[1]!.id)), { code: 'ENOENT' });
  assert.deepEqual(await workspace.publish(f.transfer, inventory, new AbortController().signal), {
    files: 2,
    withheld: 0,
  });
});

test('workspace reconstruction reports missing parent with a specific recovery diagnostic', async () => {
  const f = await fixture();
  const entry = newInvocation({ kind: 'go', path: 'deleted-parent/results' }, f.root);
  entry.workflow = {
    ...structuredClone((await f.session.entry()).workflow!),
    id: fixtureId(960),
    invocationId: entry.invocationId,
  };
  await f.journal.create(f.session.accountId, entry);
  const session = new ResearchSession(
    f.journal,
    f.session.service,
    f.session.accountId,
    f.session.receipt,
    entry.invocationId
  );
  await assert.rejects(
    Workspace.create(session),
    (error) => error instanceof WorkspaceError && error.reason === 'missing'
  );
});

test('a publisher acquires a lock released between its owner read and dead-PID probe', async (t) => {
  const f = await fixture(),
    workspace = await Workspace.create(f.session);
  await f.journal.update(f.session.accountId, f.session.invocationId, (entry) => {
    entry.workflow!.noveltyStanding = standing();
  });
  const folder = path.join(workspace.root, '.ch', 'novelty');
  await fs.mkdir(folder);
  const lock = path.join(folder, 'publication.lock');
  await fs.writeFile(lock, JSON.stringify({ pid: 2147483647 }), { mode: 0o600 });
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    assert.equal(pid, 2147483647);
    assert.equal(signal, 0);
    unlinkSync(lock);
    throw Object.assign(new Error('Synthetic owner exited after release'), { code: 'ESRCH' });
  });
  const inventory: any = { workflowId: workspace.workflowId, through: 0, entries: [], snapshots: [], files: {} };
  assert.deepEqual(await workspace.publish(f.transfer, inventory), { files: 0, withheld: 0 });
  assert.equal(JSON.parse(await fs.readFile(path.join(folder, '000000000001.json'), 'utf8')).verdict, 'check_passed');
  await assert.rejects(fs.access(lock));
});

for (const existing of [false, true])
  test(`export aliases preserve every logical reference and existing files (existing=${existing})`, async () => {
    const f = await fixture(),
      workspace = await Workspace.create(f.session);
    const bytes = Buffer.from('SYNTHETIC proof\r\n'),
      retained = await f.store.put(bytes);
    const refs = [fixtureId(951), fixtureId(952), fixtureId(953)].map((id) => ({
      id,
      sha256: retained.sha256,
      byteLength: retained.byteLength,
    }));
    const otherTask = fixtureId(954);
    const entries = refs.map((artifact, index) => ({
      sequence: index + 1,
      kind: 'upload',
      taskId: index === 2 ? otherTask : f.shared.task.id,
      executionId: null,
      inputId: null,
      purpose: 'research_output',
      artifact,
    }));
    const inventory: any = {
      workflowId: workspace.workflowId,
      through: 2,
      entries,
      files: Object.fromEntries(refs.map((ref) => [ref.id, retained])),
      snapshots: [
        {
          taskId: f.shared.task.id,
          snapshotId: fixtureId(955),
          manifest: {
            entries: [
              { relativePath: 'a.txt', artifact: refs[0] },
              { relativePath: 'b.txt', artifact: refs[1] },
            ],
          },
        },
      ],
    };
    const legacyPath = path.join(workspace.root, `research/${f.shared.task.id}/artifacts/${refs[0]!.id}`);
    if (existing)
      await workspace.publish(f.transfer, { ...inventory, through: 1, snapshots: [], entries: entries.slice(0, 1) });
    const published = await workspace.publish(f.transfer, inventory);
    assert.equal(published.files, existing ? 4 : 3);
    if (existing) assert.deepEqual(await fs.readFile(legacyPath), bytes);
    else await assert.rejects(fs.access(legacyPath));
    const folder = path.join(workspace.root, '.ch/exports');
    const indices = await Promise.all(
      (await fs.readdir(folder))
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8')))
    );
    const current = indices.find((index) => index.through === 2)!;
    assert.equal(current.aliases.length, 5);
    for (const alias of current.aliases) {
      const exported = await fs.readFile(path.join(workspace.root, alias.physicalPath));
      assert.equal(await transportBytesDigest(exported), alias.artifact.sha256);
      assert.equal(exported.length, alias.artifact.byteLength);
    }
    const other = current.aliases.find((alias: any) => alias.taskId === otherTask);
    assert(other.physicalPath.startsWith(`research/${otherTask}/`));
    assert.deepEqual(await workspace.publish(f.transfer, inventory), published);
    assert.equal((await fs.readdir(folder)).filter((name) => name.endsWith('.json')).length, indices.length);
  });
