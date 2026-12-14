import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureId, researchFixtures, researchProfileFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { researchOperations } from '@coldharvest/contracts/go-v1';
import { Journal, JournalError, newInvocation, invocationSchema } from '../src/persistence/journal.ts';

const directories: string[] = [];
afterEach(async () => {
  for (const root of directories.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-journal-'));
  directories.push(root);
  return { root, journal: new Journal(path.join(root, 'state')) };
}
const account = fixtureId(900);
const other = fixtureId(901);

for (const first of ['provider', 'recovery'] as const)
  test(`the journal atomically excludes a pre-call rejection and provider start when ${first} wins`, async () => {
    const { root, journal } = await fixture();
    const shared = await researchFixtures();
    const entry = newInvocation({ kind: 'go', path: null }, root);
    entry.invocationId = shared.workflow.invocationId;
    entry.workflow = shared.workflow;
    entry.executions = [
      {
        taskId: shared.task.id,
        clientExecutionId: shared.dispatch.clientExecutionId,
        provider: 'openai',
        dispatch: shared.dispatch,
        state: 'authorized',
        providerRequestId: null,
        providerSessionId: null,
        outputFile: null,
        inputs: [
          {
            sequence: 0,
            file: 'input/initial.json',
            sha256: shared.blob.sha256,
            byteLength: shared.blob.byteLength,
            receipt: { sequence: 0, ...shared.operations.registerInput.response.input },
            started: false,
          },
        ],
      },
    ];
    await journal.create(account, entry);
    const provider = () =>
      journal.update(account, entry.invocationId, (value) => {
        value.executions[0]!.state = 'started';
        value.executions[0]!.inputs![0]!.started = true;
      });
    const recovery = () =>
      journal.update(account, entry.invocationId, (value) => {
        value.operations = [
          {
            key: shared.operations.failure.body.idempotencyKey,
            label: `failure:${shared.dispatch.clientExecutionId}`,
            operation: 'failure',
            params: { taskId: shared.task.id },
            state: 'pending',
            response: null,
            body: {
              ...shared.operations.failure.body,
              reason: 'participant_interrupted',
              executionStatus: 'rejected_before_execution',
              observation: { ...shared.operations.failure.body.observation, adapter: 'client-pre-dispatch' },
            },
          },
        ];
      });
    await (first === 'provider' ? provider() : recovery());
    const accepted = await journal.latest(account);
    await assert.rejects(first === 'provider' ? recovery() : provider(), JournalError);
    assert.deepEqual(await journal.latest(account), accepted, 'the losing writer preserves the exact winning record');
  });

test('an invocation exists before a target/run and publishes latest with its journal atomically', async () => {
  const { root, journal } = await fixture();
  const entry = newInvocation({ kind: 'go', path: 'results/with space' }, root);
  await journal.create(account, entry);
  assert.deepEqual(await journal.latest(account), entry);
  assert.equal(entry.destination, path.join(root, 'results/with space'));
  assert.equal(entry.workflow, null);
  assert.equal(entry.workspace, null);
  await assert.rejects(fs.stat(entry.destination!), { code: 'ENOENT' });
  assert.equal((await fs.stat(journal.root)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(journal.root, `${account}.json`))).mode & 0o777, 0o600);
  // Read the real file through a fresh Node process, with no state shared with this test.
  const module = new URL('../src/persistence/journal.ts', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {Journal} from ${JSON.stringify(module)}; const j = new Journal(process.argv[1]); console.log((await j.latest(process.argv[2])).invocationId);`,
      journal.root,
      account,
    ],
    { encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), entry.invocationId);
});

test('latest is account-partitioned; replay/late updates never select an older invocation', async () => {
  const { root, journal } = await fixture();
  const a = newInvocation({ kind: 'go', path: null }, root);
  const b = newInvocation({ kind: 'seed', count: 5 }, root);
  await journal.create(account, a);
  await journal.create(account, b);
  await journal.create(other, a);
  await journal.create(account, a);
  await journal.update(account, a.invocationId, (entry) => {
    entry.workerId = fixtureId(902);
  });
  assert.equal((await journal.latest(account))?.invocationId, b.invocationId);
  assert.equal((await journal.latest(other))?.invocationId, a.invocationId);
  assert.equal((await journal.load(account)).invocations.length, 2);
  assert.equal(await journal.latest(fixtureId(903)), null);
  await assert.rejects(journal.load('../escape'), (e) => e instanceof JournalError && e.reason === 'unsafe');
});

test('an absolute destination preserves an unavailable original cwd without inventing one', async () => {
  const { root, journal } = await fixture();
  const destination = path.join(root, 'absolute-results');
  const entry = newInvocation({ kind: 'go', path: `${destination}/` }, null);
  await journal.create(account, entry);
  assert.equal((await journal.latest(account))!.cwd, null);
  assert.equal((await journal.latest(account))!.destination, destination);
  assert.equal(newInvocation({ kind: 'go', path: `${destination}/` }, root).destination, destination);
  assert.throws(() => newInvocation({ kind: 'go', path: null }, null));
  assert.throws(() => newInvocation({ kind: 'go', path: 'relative' }, null));
});

test('failed rename preserves the old account/latest and staged new evidence; later mutation fails closed', async () => {
  const { root, journal } = await fixture();
  const before = newInvocation({ kind: 'go', path: null }, root);
  const after = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, before);
  const broken = new Journal(journal.root, {
    rename: async () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    },
  });
  await assert.rejects(broken.create(account, after), JournalError);
  assert.equal((await journal.latest(account))?.invocationId, before.invocationId);
  const staged = (await fs.readdir(journal.root)).filter((name) => name.endsWith('.tmp'));
  assert.equal(staged.length, 1);
  const retained = JSON.parse(await fs.readFile(path.join(journal.root, staged[0]!), 'utf8'));
  assert.equal(retained.latest, after.invocationId);
  assert.equal(retained.invocations.length, 2);
  await assert.rejects(journal.create(account, after), JournalError);
});

test('a writer held beyond the bounded wait is refused while readers see a complete committed account', async () => {
  const { root, journal } = await fixture();
  const a = newInvocation({ kind: 'go', path: null }, root);
  const b = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, a);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const slow = new Journal(journal.root, {
    rename: async (...args) => {
      entered();
      await gate;
      return fs.rename(...args);
    },
  });
  const writing = slow.create(account, b);
  await waiting;
  try {
    assert.equal((await journal.latest(account))?.invocationId, a.invocationId);
    await assert.rejects(
      journal.create(account, newInvocation({ kind: 'go', path: null }, root)),
      (e) => e instanceof JournalError && e.reason === 'busy'
    );
  } finally {
    release();
    await writing;
  }
  assert.equal((await journal.latest(account))?.invocationId, b.invocationId);
});

test('independent writer processes wait for a brief lock and preserve both committed updates', {
  timeout: 15000,
}, async (t) => {
  const { root, journal } = await fixture();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  const secondStart = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, entry);
  const module = new URL('../src/persistence/journal.ts', import.meta.url).href;
  const child = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import { Journal } from ${JSON.stringify(module)};
    import * as fs from 'node:fs/promises';
    import { once } from 'node:events';
    const [root, account, intent] = process.argv.slice(1);
    const journal = new Journal(root, { rename: async (...args) => {
      process.stdout.write('locked\\n');
      await once(process.stdin, 'data');
      return fs.rename(...args);
    }});
    await journal.create(account, JSON.parse(intent));
    process.stdin.destroy();
  `,
    journal.root,
    account,
    JSON.stringify(secondStart),
  ]);
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  let stderr = '';
  child.stderr.on('data', (bytes) => {
    stderr += bytes;
  });
  const exited = once(child, 'exit');
  const first = await Promise.race([
    once(child.stdout, 'data'),
    exited.then(() => {
      throw new Error(`Writer exited before holding the lock: ${stderr}`);
    }),
  ]);
  assert.match(String(first[0]), /locked/);
  assert.equal((await journal.latest(account))!.invocationId, entry.invocationId);
  let settled = false;
  const second = journal
    .update(account, entry.invocationId, (value) => {
      value.workerId = other;
    })
    .finally(() => {
      settled = true;
    });
  try {
    await delay(50);
    assert.equal(settled, false, 'the contender waits instead of cancelling active work');
  } finally {
    child.stdin.end('release');
  }
  await second;
  const [code] = await exited;
  assert.equal(code, 0, stderr);
  const result = await journal.load(account);
  assert.equal(result.latest, secondStart.invocationId);
  assert.deepEqual(
    result.invocations.find((value) => value.invocationId === secondStart.invocationId),
    secondStart
  );
  assert.equal(result.invocations.find((value) => value.invocationId === entry.invocationId)!.workerId, other);
});

test('corruption, wrong account, unknown fields and stale locks never reset saved history', async () => {
  const { root, journal } = await fixture();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, entry);
  const file = path.join(journal.root, `${account}.json`);
  const original = await fs.readFile(file, 'utf8');
  for (const broken of [
    '{',
    JSON.stringify({ ...JSON.parse(original), accountId: other }),
    JSON.stringify({ ...JSON.parse(original), receipt: 'must-not-be-stored-here' }),
    JSON.stringify({ ...JSON.parse(original), latest: other }),
  ]) {
    await fs.writeFile(file, broken);
    await assert.rejects(journal.load(account), JournalError);
    await assert.rejects(journal.create(account, entry), JournalError);
    assert.equal(await fs.readFile(file, 'utf8'), broken);
  }
  await fs.writeFile(file, original);
  await fs.writeFile(`${file}.lock`, '{}', { mode: 0o600 });
  await assert.rejects(journal.create(account, entry), (e) => e instanceof JournalError && e.reason === 'busy');
  assert.equal(await fs.readFile(file, 'utf8'), original);
});

test('journal storage refuses symlink and permissive-file escapes', async () => {
  const { root, journal } = await fixture();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, entry);
  const file = path.join(journal.root, `${account}.json`);
  const outside = path.join(root, 'outside.json');
  await fs.rename(file, outside);
  await fs.symlink(outside, file);
  await assert.rejects(journal.load(account), JournalError);
  await assert.rejects(journal.create(account, entry), JournalError);
  await fs.unlink(file);
  await fs.rename(outside, file);
  await fs.chmod(file, 0o644);
  await assert.rejects(journal.load(account), JournalError);
});

test('durable dispatch/output/upload identities cannot be erased or reset to unused', async () => {
  const { root, journal } = await fixture();
  const shared = await researchFixtures();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  entry.invocationId = shared.workflow.invocationId;
  entry.workflow = shared.workflow;
  entry.executions = [
    {
      taskId: shared.task.id,
      clientExecutionId: shared.dispatch.clientExecutionId,
      provider: 'openai',
      dispatch: shared.dispatch,
      state: 'started',
      providerRequestId: null,
      providerSessionId: null,
      outputFile: null,
      computation: { recordSha256: 'a'.repeat(64) },
      withheldOutput: true,
    },
  ];
  entry.uploads = [
    {
      id: fixtureId(904),
      taskId: shared.task.id,
      file: 'pending/result.txt',
      sha256: shared.blob.sha256,
      byteLength: shared.blob.byteLength,
      artifact: shared.blob,
      acknowledgedBytes: 1,
      finalized: false,
    },
  ];
  await journal.create(account, entry);
  for (const change of [
    (e: typeof entry) => {
      e.executions[0]!.computation = undefined;
    },
    (e: typeof entry) => {
      e.executions[0]!.computation = { recordSha256: 'b'.repeat(64) };
    },
    (e: typeof entry) => {
      e.executions[0]!.withheldOutput = false;
    },
    (e: typeof entry) => {
      e.executions[0]!.state = 'intent';
    },
    (e: typeof entry) => {
      e.executions = [];
    },
    (e: typeof entry) => {
      e.uploads = [];
    },
    (e: typeof entry) => {
      e.uploads[0]!.acknowledgedBytes = 0;
    },
    (e: typeof entry) => {
      e.invocationId = fixtureId(905);
    },
    (e: typeof entry) => {
      e.workflow!.revision++;
      e.workflow!.plan.models[0]!.modelId = 'changed-model';
      e.workflow!.tasks[0]!.model.modelId = 'changed-model';
    },
  ])
    await assert.rejects(journal.update(account, entry.invocationId, change), JournalError);
  await journal.update(account, entry.invocationId, (e) => {
    e.executions[0]!.state = 'returned';
    e.executions[0]!.outputFile = 'output/response.json';
  });
  await assert.rejects(
    journal.update(account, entry.invocationId, (e) => {
      e.executions[0]!.state = 'started';
    }),
    JournalError
  );
  assert.equal((await journal.latest(account))?.executions[0]?.outputFile, 'output/response.json');
});

test('workspace state cannot appear before real novelty, and secrets cannot enter invocation records', () => {
  const entry = newInvocation({ kind: 'go', path: null }, process.cwd());
  assert.equal(
    invocationSchema.safeParse({ ...entry, workspace: { path: process.cwd(), state: 'created' } }).success,
    false
  );
  assert.equal(invocationSchema.safeParse({ ...entry, apiKey: 'private' }).success, false);
  assert.throws(() => newInvocation({ kind: 'go', path: './x' }, 'relative'));
});

test('a private journal supports symlinked ancestors but rejects a symlinked final directory', async () => {
  const { root } = await fixture();
  const real = path.join(root, 'real');
  const link = path.join(root, 'alias');
  await fs.mkdir(real, { mode: 0o700 });
  await fs.symlink(real, link, 'dir');
  const journal = new Journal(path.join(link, 'state'));
  const entry = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, entry);
  assert.deepEqual(await journal.latest(account), entry);
  const unsafe = path.join(root, 'unsafe');
  await fs.symlink(journal.root, unsafe, 'dir');
  await assert.rejects(new Journal(unsafe).load(account), (e) => e instanceof JournalError && e.reason === 'unsafe');
});

test('a reader returns the old complete snapshot when a writer replaces its opened inode', async () => {
  const { root, journal } = await fixture();
  const old = newInvocation({ kind: 'go', path: null }, root);
  const next = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, old);
  const racingReader = new Journal(journal.root, {
    open: async (...args) => {
      const handle = await fs.open(...args);
      await journal.create(account, next);
      assert.equal((await handle.stat()).nlink, 0);
      return handle;
    },
  });
  assert.deepEqual(await racingReader.latest(account), old);
  assert.deepEqual(await journal.latest(account), next);
  await fs.link(path.join(journal.root, `${account}.json`), path.join(root, 'hardlink'));
  await assert.rejects(journal.latest(account), (e) => e instanceof JournalError && e.reason === 'unsafe');
});

test('directory and lock cleanup failures stay classified even when a write already committed', async () => {
  const { root, journal } = await fixture();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  const file = path.join(root, 'not-a-directory');
  await fs.writeFile(file, 'preserve');
  await assert.rejects(
    new Journal(path.join(file, 'state')).create(account, entry),
    (e) => e instanceof JournalError && e.reason === 'storage'
  );
  const brokenCleanup = new Journal(journal.root, {
    unlink: async () => {
      throw Object.assign(new Error('private path'), { code: 'EACCES' });
    },
  });
  await assert.rejects(
    brokenCleanup.create(account, entry),
    (e) => e instanceof JournalError && e.reason === 'storage'
  );
  assert.deepEqual(await journal.latest(account), entry, 'commit succeeded despite cleanup failure');
  await assert.rejects(
    journal.update(account, entry.invocationId, () => {}),
    (e) => e instanceof JournalError && e.reason === 'busy'
  );
});

test('collection journals preserve the exact count authorized at invocation', async () => {
  const { root, journal } = await fixture();
  const { operations } = await researchFixtures();
  const entry = newInvocation({ kind: 'seed', count: 5 }, root);
  entry.workflow = operations.startCollection.response.workflow as NonNullable<typeof entry.workflow>;
  entry.invocationId = entry.workflow.invocationId;
  entry.workflow.cycles.allowed = 100;
  await assert.rejects(journal.create(account, entry), (e) => e instanceof JournalError && e.reason === 'conflict');
});

test('one journal queues same-account concurrent updates and recovers its queue after a rejection', async () => {
  const { root, journal } = await fixture();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  await journal.create(account, entry);
  const seen: string[] = [];
  await Promise.all(
    [910, 911, 912].map((n) =>
      journal.update(account, entry.invocationId, (value) => {
        seen.push(value.workerId);
        value.workerId = fixtureId(n);
      })
    )
  );
  assert.deepEqual(seen, [entry.workerId, fixtureId(910), fixtureId(911)]);
  const rejected = journal.update(account, entry.invocationId, (value) => {
    value.invocationId = other;
  });
  const next = journal.update(account, entry.invocationId, (value) => {
    value.workerId = fixtureId(913);
  });
  await assert.rejects(rejected, JournalError);
  await next;
  assert.equal((await journal.latest(account))?.workerId, fixtureId(913));
});

test('workflow snapshots retain monotonic budgets, revealed targets and result identity', async () => {
  const { root, journal } = await fixture();
  const shared = await researchFixtures();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  entry.invocationId = shared.workflow.invocationId;
  entry.workflow = {
    ...shared.workflow,
    revision: 3,
    phase: 'archiving',
    cycles: { allowed: 6, consumed: 1 },
    runId: fixtureId(920),
    tasks: [],
    selection: { problemId: fixtureId(921), versionId: fixtureId(922), reservationId: fixtureId(923) },
    targetCard: { problemId: fixtureId(921), versionId: fixtureId(922), problemNo: 1, candidate: shared.candidate },
    results: [
      {
        id: fixtureId(924),
        taskId: fixtureId(925),
        kind: 'no_candidate',
        snapshotId: fixtureId(926),
        review: 'not_required',
      },
    ],
  } as NonNullable<typeof entry.workflow>;
  await journal.create(account, entry);
  for (const mutate of [
    (workflow: NonNullable<typeof entry.workflow>) => {
      workflow.lease!.expiresAt = '2026-01-01T00:01:40.000Z';
    },
    (workflow: NonNullable<typeof entry.workflow>) => {
      workflow.revision++;
      workflow.cycles.consumed = 0;
    },
    (workflow: NonNullable<typeof entry.workflow>) => {
      workflow.revision++;
      workflow.cycles.allowed = 3;
    },
    (workflow: NonNullable<typeof entry.workflow>) => {
      workflow.revision++;
      workflow.targetCard!.candidate.title = 'Changed revealed target';
    },
    (workflow: NonNullable<typeof entry.workflow>) => {
      workflow.revision++;
      workflow.results = [];
    },
    (workflow: NonNullable<typeof entry.workflow>) => {
      workflow.revision++;
      workflow.results[0]!.snapshotId = fixtureId(927);
    },
  ]) {
    const changed = structuredClone(entry);
    mutate(changed.workflow!);
    assert(invocationSchema.safeParse(changed).success, 'the rejected update is a valid DTO but invalid progress');
    await assert.rejects(
      journal.update(account, entry.invocationId, (value) => {
        value.workflow = changed.workflow;
      }),
      JournalError
    );
  }
  await journal.update(account, entry.invocationId, (value) => {
    value.workflow!.revision++;
    value.workflow!.cycles = { allowed: 9, consumed: 2 };
    value.workflow!.lease!.expiresAt = '2026-01-01T00:01:40.000Z';
  });
  assert.equal((await journal.latest(account))?.workflow?.cycles.allowed, 9);
});

test('same-revision recovery projections may clear a waiting lease but cannot replace it or change durable state', async () => {
  const { root, journal } = await fixture();
  const shared = await researchFixtures();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  entry.invocationId = shared.workflow.invocationId;
  entry.workflow = {
    ...shared.workflow,
    status: 'awaiting_search_continue',
    cycles: { allowed: 3, consumed: 3 },
    tasks: [],
    recovery: 'continue_search',
  };
  await journal.create(account, entry);
  await journal.update(account, entry.invocationId, (value) => {
    value.workflow!.lease = null;
    value.workflow!.recovery = 'acquire_lease';
  });
  assert.equal((await journal.latest(account))!.workflow!.revision, entry.workflow.revision);
  await assert.rejects(
    journal.update(account, entry.invocationId, (value) => {
      value.workflow!.lease = entry.workflow!.lease;
    }),
    JournalError
  );
  await assert.rejects(
    journal.update(account, entry.invocationId, (value) => {
      value.workflow!.cycles.allowed += 3;
    }),
    JournalError
  );
});

for (const profiled of [false, true])
  test(`journal restart preserves ${profiled ? 'profiled' : 'legacy'} plans and frozen mutation bodies`, async () => {
    const { root, journal } = await fixture();
    const shared = await researchProfileFixtures();
    const workflow = profiled ? shared.workflow : shared.legacy.workflow;
    const entry = newInvocation({ kind: 'go', path: null }, root);
    entry.invocationId = workflow.invocationId;
    entry.startKey = shared.legacy.operations.startGo.body.idempotencyKey;
    entry.workerId = shared.legacy.operations.startGo.body.workerId;
    entry.startRequest = researchOperations.startGo.body.parse(shared.legacy.operations.startGo.body);
    if (profiled) entry.startRequest.client = shared.client;
    entry.workflow = workflow;
    entry.operations = [
      {
        key: shared.legacy.operations.resume.body.idempotencyKey,
        label: 'retained-resume',
        operation: 'resume',
        params: shared.legacy.operations.resume.params,
        body: shared.legacy.operations.resume.body,
        state: 'pending',
        response: null,
      },
    ];
    await journal.create(account, entry);
    const reopened = new Journal(path.join(root, 'state'));
    const restored = (await reopened.load(account)).invocations[0]!;
    assert.deepEqual(restored.startRequest, entry.startRequest);
    assert.deepEqual(restored.workflow, workflow);
    assert.deepEqual(restored.operations, entry.operations);
    assert.equal('client' in (restored.operations![0]!.body as object), false);
    assert.equal('roleProfiles' in restored.workflow!.plan, profiled);
  });

test('harness provenance is optional, bounded and survives a reload; older executions still parse', async () => {
  const { root, journal } = await fixture();
  const shared = await researchFixtures();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  entry.invocationId = shared.workflow.invocationId;
  entry.workflow = shared.workflow;
  const execution = {
    taskId: shared.task.id,
    clientExecutionId: shared.dispatch.clientExecutionId,
    provider: 'openai' as const,
    dispatch: shared.dispatch,
    state: 'started' as const,
    providerRequestId: null,
    providerSessionId: null,
    outputFile: null,
  };
  entry.executions = [execution];
  await journal.create(account, entry);
  const harness = {
    harness: 'codex' as const,
    command: 'codex',
    path: '/synthetic/bin/codex',
    version: '0.163.0',
    preparedVersion: '0.164.0',
    initializedVersion: null,
  };
  await journal.update(account, entry.invocationId, (value) => {
    value.executions[0]!.harness = harness;
  });
  assert.deepEqual((await journal.latest(account))!.executions[0]!.harness, harness);
  for (const invalid of [
    { ...harness, version: 'has spaces' },
    { ...harness, harness: 'other' },
  ])
    assert.equal(
      invocationSchema.safeParse({ ...entry, executions: [{ ...execution, harness: invalid }] }).success,
      false
    );
});

test('confirmed interrupted executions reload without granting another start or changing historical unknown rows', async () => {
  const { root, journal } = await fixture();
  const shared = await researchFixtures();
  const entry = newInvocation({ kind: 'go', path: null }, root);
  entry.invocationId = shared.workflow.invocationId;
  entry.workflow = shared.workflow;
  entry.executions = [
    {
      taskId: shared.task.id,
      clientExecutionId: shared.dispatch.clientExecutionId,
      provider: 'openai',
      dispatch: shared.dispatch,
      state: 'started',
      providerRequestId: null,
      providerSessionId: null,
      outputFile: null,
    },
  ];
  await journal.create(account, entry);
  await journal.update(account, entry.invocationId, (value) => {
    value.executions[0]!.state = 'interrupted';
    value.executions[0]!.outputFile = 'outputs/retained.json';
  });
  const kept = await journal.latest(account);
  assert.equal(kept!.executions[0]!.state, 'interrupted');
  await assert.rejects(
    journal.update(account, entry.invocationId, (value) => {
      value.executions[0]!.state = 'started';
    }),
    JournalError
  );
  assert.deepEqual(await new Journal(path.join(root, 'state')).latest(account), kept);
  const historical = structuredClone(entry);
  historical.executions[0]!.state = 'unknown';
  assert.equal(invocationSchema.parse(historical).executions[0]!.state, 'unknown');
});
