// #156: attempts solved under the local-development profile are copied into a release profile, never moved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { adoptBeforeCommand, offerDevelopmentAdoption, type AdoptionOptions } from '../src/launch/adoption.ts';
import { NoveltyIndexError } from '../src/launch/novelty-index.ts';
import { PromptCancelled } from '../src/ui/local.ts';
import {
  LaunchJournal,
  LaunchJournalError,
  localLaunchHistory,
  newLaunchInvocation,
  ownInvocations,
  type LaunchInvocation,
} from '../src/launch/journal.ts';
import { LaunchServiceError } from '../src/launch/service.ts';
import { workflowFixture } from './helpers/launch-fixtures.mts';

const finished = (invocationId: string, patch: Parameters<typeof workflowFixture>[0] = {}) =>
  workflowFixture({
    invocationId,
    phase: 'finished',
    status: 'completed',
    lease: null,
    archive: 'complete',
    closeReason: 'research_complete',
    ...patch,
  });

function attempt(createdAt: string, workflow: 'finished' | 'open' | 'none' = 'finished'): LaunchInvocation {
  const entry = { ...newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd'), createdAt };
  if (workflow === 'none') return entry;
  return {
    ...entry,
    workflow:
      workflow === 'finished' ? finished(entry.invocationId) : workflowFixture({ invocationId: entry.invocationId }),
  };
}

async function tree(root: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (directory: string): Promise<void> => {
    for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const file = path.join(directory, item.name);
      const info = await fs.lstat(file);
      hash.update(path.relative(root, file) + ':' + (info.mode & 0o7777) + ':' + info.mtimeMs + '\n');
      if (item.isDirectory()) await walk(file);
      else if (item.isFile()) hash.update(await fs.readFile(file));
      else if (item.isSymbolicLink()) hash.update(await fs.readlink(file));
    }
  };
  await walk(root);
  return hash.digest('hex');
}

async function privateFile(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, text, { mode: 0o600 });
}

const startRecord = (attemptId: string) =>
  JSON.stringify({
    attemptId,
    idempotencyKey: randomUUID(),
    planning: 'observations-v1',
    protocol: 'go-v2',
    resultRevisionId: randomUUID(),
    routes: [{ mode: 'subscription', provider: 'openai' }],
  });

function serviceFor(held: Map<string, ReturnType<typeof finished>>, refuse: Record<string, string> = {}) {
  const calls: string[] = [];
  return {
    calls,
    async call(operation: string, params: { workflowId: string }) {
      calls.push(operation + ':' + params.workflowId);
      const code = refuse[params.workflowId];
      if (code) throw new LaunchServiceError(code as never, null, 'getWorkflow');
      const workflow = held.get(params.workflowId);
      if (!workflow) throw new LaunchServiceError('NOT_FOUND', null, 'getWorkflow');
      return { workflow };
    },
  };
}

function uiFor(answer: boolean | null) {
  const lines: string[] = [];
  const questions: string[] = [];
  return {
    lines,
    questions,
    async line(message: string) {
      lines.push(message);
    },
    async confirm(message: string) {
      questions.push(message);
      return answer;
    },
  };
}

async function fixture(t: test.TestContext, journalFolder = true) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-adoption-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.chmod(home, 0o700);
  const source = path.join(home, 'state', 'coldharvest', 'local-development');
  const target = path.join(home, 'state', 'coldharvest', 'release-example');
  const account = randomUUID();
  const sourceJournal = new LaunchJournal(path.join(source, 'launch-journals'));
  await fs.mkdir(sourceJournal.root, { recursive: true, mode: 0o700 });
  if (journalFolder) await fs.mkdir(path.join(target, 'launch-journals'), { recursive: true, mode: 0o700 });
  const journal = new LaunchJournal(path.join(target, 'launch-journals'));
  const receipts = {
    source: path.join(home, '.coldharvest.locks', 'publication-receipts'),
    target: path.join(home, '.coldharvest.locks', 'release-example', 'publication-receipts'),
  };
  const options = (
    ui: ReturnType<typeof uiFor>,
    service: ReturnType<typeof serviceFor>,
    extra: Partial<AdoptionOptions> = {}
  ): AdoptionOptions => ({
    source,
    target,
    receipts,
    accountId: account,
    journal,
    service: service as never,
    receipt: 'receipt',
    ui,
    commandName: 'ch',
    signal: new AbortController().signal,
    ...extra,
  });
  return { home, source, target, account, sourceJournal, journal, receipts, options };
}

test('adoption copies finished attempts with their evidence, checks, receipts and recovery, and leaves the source unchanged', async (t) => {
  const f = await fixture(t);
  const solved = attempt('2026-12-01T00:00:00.000Z');
  const elsewhere = attempt('2026-12-02T00:00:00.000Z');
  const open = attempt('2026-12-03T00:00:00.000Z', 'open');
  const unsent = attempt('2026-12-04T00:00:00.000Z', 'none');
  // Left unfinished locally, closed on the service when its data moved.
  const abandoned = attempt('2026-12-05T00:00:00.000Z', 'open');
  const foreign = attempt('2026-12-06T00:00:00.000Z');
  for (const entry of [solved, elsewhere, open, unsent, abandoned, foreign])
    await f.sourceJournal.create(f.account, entry);
  const closed = finished(abandoned.invocationId, {
    id: abandoned.workflow!.id,
    status: 'closed',
    closeReason: 'attempt_closed',
    revision: 2,
  });
  const held = new Map([
    [solved.workflow!.id, solved.workflow!],
    [open.workflow!.id, open.workflow!],
    [abandoned.workflow!.id, closed],
  ]);
  // The solve's evidence store; a delivered check with a scratch runtime link; one never delivered; one delivered
  // whose start this client cannot read back; and the attempt's private workspace of a check run without a folder.
  const evidence = path.join(f.source, 'launch-work', f.account, solved.invocationId, 'evidence');
  await privateFile(path.join(evidence, 'blobs', 'one'), 'input bytes');
  const checks = path.join(f.source, 'verification', f.account);
  await privateFile(path.join(checks, 'verify-Done01', 'start.json'), startRecord(solved.workflow!.id));
  await privateFile(path.join(checks, 'verify-Done01', 'published.json'), JSON.stringify({ id: randomUUID() }));
  await fs.mkdir(path.join(checks, 'verify-Done01', 'proof-1', 'scratch'), { recursive: true, mode: 0o700 });
  await fs.symlink('/synthetic/toolchain', path.join(checks, 'verify-Done01', 'proof-1', 'scratch', '.runtime'));
  await privateFile(path.join(checks, 'verify-Open01', 'start.json'), startRecord(solved.workflow!.id));
  await privateFile(
    path.join(checks, 'verify-Odd001', 'start.json'),
    JSON.stringify({ attemptId: solved.workflow!.id })
  );
  await privateFile(path.join(checks, 'verify-Odd001', 'published.json'), JSON.stringify({ id: randomUUID() }));
  await privateFile(path.join(checks, 'own', solved.workflow!.id, 'lean', 'evidence', 'Main.lean'), 'theorem');
  await privateFile(
    path.join(f.source, 'publication', f.account, 'recovery', 'publication-git-abc', 'publication-history.json'),
    '{}'
  );
  // Publication receipts: the adopted attempt's, and another attempt's that stays behind.
  await privateFile(path.join(f.receipts.source, `${f.account}.${solved.workflow!.id}.17.json`), '{"receipt":1}');
  await privateFile(path.join(f.receipts.source, `${f.account}.${randomUUID()}.18.json`), '{"receipt":2}');
  const before = await tree(f.source);
  const receiptsBefore = await tree(f.receipts.source);

  const ui = uiFor(true);
  const service = serviceFor(held, { [foreign.workflow!.id]: 'FORBIDDEN' });
  const summary = await offerDevelopmentAdoption(f.options(ui, service));
  assert.deepEqual(summary, { adopted: 2, notFound: 2, noAttempt: 1, stillOpen: 1, unreadable: 0 });
  assert.equal(ui.questions.length, 1);
  assert.match(ui.questions[0]!, /^5 attempts this account started under the local-development profile/);
  assert.deepEqual(ui.lines, [
    'Brought 2 attempts over from the local-development profile.',
    "2 attempts were not found on the service as this account's, left behind.",
    '1 attempt is still open on the service, left behind.',
    '1 start has no attempt recorded on this machine (refused, or never answered) and is not brought over.',
  ]);
  assert.equal(await tree(f.source), before, 'the local-development state is only read');
  assert.equal(await tree(f.receipts.source), receiptsBefore);

  const account = await f.journal.load(f.account);
  assert.equal(account.latest, null, 'an adopted attempt is never the latest');
  assert.deepEqual(
    account.invocations.map(({ invocationId, adoptedFrom }) => [invocationId, adoptedFrom]),
    [
      [solved.invocationId, 'local-development'],
      [abandoned.invocationId, 'local-development'],
    ]
  );
  assert.deepEqual(account.invocations[1]!.workflow, closed, 'an unfinished attempt comes over closed');
  assert.deepEqual(ownInvocations(account), []);
  const work = path.join(f.target, 'launch-work', f.account, solved.invocationId, 'evidence');
  assert.equal(await fs.readFile(path.join(work, 'blobs', 'one'), 'utf8'), 'input bytes');
  assert.equal((await fs.stat(work)).mode & 0o077, 0);
  assert.deepEqual(
    (await fs.readdir(path.join(f.target, 'verification', f.account))).sort(),
    ['own', 'verify-Done01'],
    'only a delivered check this client reads back comes over, with no staging folder left'
  );
  assert.equal(
    await fs.readlink(
      path.join(f.target, 'verification', f.account, 'verify-Done01', 'proof-1', 'scratch', '.runtime')
    ),
    '/synthetic/toolchain'
  );
  assert.equal(
    await fs.readFile(
      path.join(f.target, 'verification', f.account, 'own', solved.workflow!.id, 'lean', 'evidence', 'Main.lean'),
      'utf8'
    ),
    'theorem'
  );
  assert.deepEqual(await fs.readdir(f.receipts.target), [`${f.account}.${solved.workflow!.id}.17.json`]);
  const recovery = path.join(f.target, 'publication', f.account, 'recovery', 'publication-git-abc');
  assert.ok(await fs.stat(path.join(recovery, 'publication-history.json')));

  // A second run changes nothing and asks nothing: what is left behind is not offered again.
  const again = uiFor(true);
  const journalBytes = await fs.readFile(path.join(f.journal.root, f.account + '.json'));
  assert.equal(await offerDevelopmentAdoption(f.options(again, service)), null);
  assert.deepEqual(again.questions, []);
  assert.deepEqual(await fs.readFile(path.join(f.journal.root, f.account + '.json')), journalBytes);

  // A recovery journal this profile resolved and retired is not brought back by a later adoption.
  await fs.rm(recovery, { recursive: true });
  const later = attempt('2026-12-07T00:00:00.000Z');
  await f.sourceJournal.create(f.account, later);
  held.set(later.workflow!.id, later.workflow!);
  assert.equal((await offerDevelopmentAdoption(f.options(uiFor(true), service)))?.adopted, 1);
  await assert.rejects(fs.stat(recovery), { code: 'ENOENT' });

  // This profile's own next start becomes the latest; the adopted attempts are ordered by when they started.
  const own = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  await f.journal.create(f.account, own);
  assert.equal((await f.journal.latest(f.account))!.invocationId, own.invocationId);
  assert.deepEqual(
    (await localLaunchHistory(f.journal, f.account)).map((entry) => entry.invocationId),
    [solved.invocationId, abandoned.invocationId, later.invocationId, own.invocationId]
  );
});

test('an adoption stopped by the service keeps what it recorded and offers the rest again', async (t) => {
  // A release profile that has never started anything: its journal folder is created on the owner's yes.
  const f = await fixture(t, false);
  const first = attempt('2026-12-01T00:00:00.000Z');
  const second = attempt('2026-12-02T00:00:00.000Z');
  for (const entry of [first, second]) await f.sourceJournal.create(f.account, entry);
  await privateFile(
    path.join(f.source, 'publication', f.account, 'recovery', 'publication-git-abc', 'publication-history.json'),
    '{}'
  );
  const held = new Map([
    [first.workflow!.id, first.workflow!],
    [second.workflow!.id, second.workflow!],
  ]);
  await assert.rejects(
    offerDevelopmentAdoption(f.options(uiFor(true), serviceFor(held, { [second.workflow!.id]: 'UNAVAILABLE' }))),
    LaunchServiceError
  );
  // The recovery files came over before any attempt was recorded.
  assert.ok(await fs.stat(path.join(f.target, 'publication', f.account, 'recovery', 'publication-git-abc')));
  assert.deepEqual(
    (await f.journal.load(f.account)).invocations.map((entry) => entry.invocationId),
    [first.invocationId]
  );
  const retry = uiFor(true);
  assert.equal((await offerDevelopmentAdoption(f.options(retry, serviceFor(held))))?.adopted, 1);
  assert.match(retry.questions[0]!, /^1 attempt this account started/);
});

test('a declined or unanswerable offer copies nothing and is not repeated for the same attempts', async (t) => {
  const f = await fixture(t);
  const first = attempt('2026-12-01T00:00:00.000Z');
  await f.sourceJournal.create(f.account, first);
  const service = serviceFor(new Map([[first.workflow!.id, first.workflow!]]));
  // Without a terminal to ask in, it says how and copies nothing.
  const quiet = uiFor(null);
  assert.equal(await offerDevelopmentAdoption(f.options(quiet, service)), null);
  assert.deepEqual(quiet.lines, [
    '1 attempt started under the local-development profile can be brought into this profile. Run ch publish in a terminal to do it.',
  ]);
  const declined = uiFor(false);
  assert.equal(await offerDevelopmentAdoption(f.options(declined, service)), null);
  assert.equal(declined.questions.length, 1);
  assert.deepEqual((await f.journal.load(f.account)).invocations, []);
  assert.deepEqual(service.calls, [], 'nothing is asked of the service before the owner agrees');
  const later = uiFor(true);
  assert.equal(await offerDevelopmentAdoption(f.options(later, service)), null);
  assert.deepEqual(later.questions, []);
  // A new attempt is offered, with the one declined before.
  const second = attempt('2026-12-02T00:00:00.000Z');
  await f.sourceJournal.create(f.account, second);
  const offered = uiFor(true);
  const summary = await offerDevelopmentAdoption(
    f.options(
      offered,
      serviceFor(
        new Map([
          [first.workflow!.id, first.workflow!],
          [second.workflow!.id, second.workflow!],
        ])
      )
    )
  );
  assert.equal(offered.questions.length, 1);
  assert.equal(summary?.adopted, 2);
  // Storage a command refuses (a Windows drive under WSL) receives nothing.
  const third = attempt('2026-12-03T00:00:00.000Z');
  await f.sourceJournal.create(f.account, third);
  const refused = await offerDevelopmentAdoption(
    f.options(uiFor(true), serviceFor(new Map([[third.workflow!.id, third.workflow!]])), {
      storageAllowed: async () => false,
    })
  );
  assert.equal(refused, null);
  assert.equal((await f.journal.load(f.account)).invocations.length, 2);
});

test('the source journal is refused only while a write may still finish', async (t) => {
  const f = await fixture(t);
  const first = attempt('2026-12-01T00:00:00.000Z');
  await f.sourceJournal.create(f.account, first);
  const service = serviceFor(new Map([[first.workflow!.id, first.workflow!]]));
  // A recovered write's kept bytes are history: the journal is read.
  await privateFile(path.join(f.sourceJournal.root, `${f.account}.json.x.tmp.y.partial`), 'partial');
  const offered = uiFor(false);
  await offerDevelopmentAdoption(f.options(offered, service));
  assert.equal(offered.questions.length, 1);
  // A held lock may still be finished.
  await privateFile(path.join(f.sourceJournal.root, `${f.account}.json.lock`), '{}');
  const busy = uiFor(true);
  assert.equal(await offerDevelopmentAdoption(f.options(busy, service)), null);
  assert.deepEqual(busy.lines, [
    'The local-development journal on this machine has an unfinished write, so its attempts cannot be brought into this profile.',
  ]);
  await fs.rm(path.join(f.sourceJournal.root, `${f.account}.json.lock`));
  // A damaged journal is said; none at all is offered nothing.
  await fs.writeFile(path.join(f.sourceJournal.root, f.account + '.json'), '{"version":2', { mode: 0o600 });
  const damaged = uiFor(true);
  assert.equal(await offerDevelopmentAdoption(f.options(damaged, service)), null);
  assert.deepEqual(damaged.lines, [
    'The local-development journal on this machine could not be read, so its attempts cannot be brought into this profile.',
  ]);
  await fs.rm(path.join(f.sourceJournal.root, f.account + '.json'));
  const none = uiFor(true);
  assert.equal(await offerDevelopmentAdoption(f.options(none, service)), null);
  assert.deepEqual([...none.lines, ...none.questions], []);
});

test('the journal keeps adopted attempts finished, out of latest, and apart from its own starts', async (t) => {
  const f = await fixture(t);
  const own = newLaunchInvocation({ kind: 'go', path: null }, '/synthetic/cwd');
  await f.journal.create(f.account, own);
  const solved = { ...attempt('2026-12-01T00:00:00.000Z'), adoptedFrom: 'local-development' as const };
  const conflict = (error: unknown) => error instanceof LaunchJournalError && error.reason === 'conflict';
  await assert.rejects(f.journal.create(f.account, solved), conflict, 'an adopted attempt is not a start');
  await assert.rejects(f.journal.adopt(f.account, { ...solved, adoptedFrom: undefined }), conflict);
  const open = { ...attempt('2026-12-01T00:00:00.000Z', 'open'), adoptedFrom: 'local-development' as const };
  await assert.rejects(f.journal.adopt(f.account, open), conflict, 'only a finished attempt is adopted');
  assert.equal(await f.journal.adopt(f.account, solved), true);
  assert.equal(await f.journal.adopt(f.account, solved), false);
  // A record of this profile's own with the same identity is kept as it is.
  assert.equal(
    await f.journal.adopt(f.account, {
      ...own,
      workflow: finished(own.invocationId),
      adoptedFrom: 'local-development',
    }),
    false
  );
  const account = await f.journal.load(f.account);
  assert.equal(account.latest, own.invocationId);
  assert.deepEqual(
    ownInvocations(account).map((entry) => entry.invocationId),
    [own.invocationId]
  );
  // The adoption mark never changes on an update.
  await assert.rejects(
    f.journal.update(f.account, solved.invocationId, (entry) => {
      delete entry.adoptedFrom;
    }),
    conflict
  );
});

test('before verify or publish: a cancelled offer stops the command, and --yes is offered nothing', async (t) => {
  const f = await fixture(t);
  const first = attempt('2026-12-01T00:00:00.000Z');
  await f.sourceJournal.create(f.account, first);
  const service = serviceFor(new Map([[first.workflow!.id, first.workflow!]]));
  let refreshed = 0;
  const cancelling = {
    ...uiFor(true),
    async confirm(): Promise<boolean | null> {
      throw new PromptCancelled();
    },
  };
  // Escape at the offer ends the command (exit 130), before any paid work.
  await assert.rejects(
    adoptBeforeCommand({
      ...f.options(cancelling, service),
      yes: false,
      refreshIndex: async () => {
        refreshed++;
      },
    }),
    PromptCancelled
  );
  assert.equal(refreshed, 0);
  assert.deepEqual((await f.journal.load(f.account)).invocations, []);
  // `--yes` asks nothing: no offer, nothing copied.
  const yes = uiFor(true);
  await adoptBeforeCommand({ ...f.options(yes, service), yes: true, refreshIndex: async () => {} });
  assert.deepEqual([...yes.questions, ...yes.lines], []);
  assert.deepEqual((await f.journal.load(f.account)).invocations, []);
});

test('the run index takes in adopted attempts even after an adoption or a refresh stopped partway', async (t) => {
  const f = await fixture(t);
  const first = attempt('2026-12-01T00:00:00.000Z');
  const second = attempt('2026-12-02T00:00:00.000Z');
  for (const entry of [first, second]) await f.sourceJournal.create(f.account, entry);
  const held = new Map([[first.workflow!.id, first.workflow!]]);
  let refreshes = 0;
  let failRefresh = true;
  const refreshIndex = async () => {
    refreshes++;
    if (failRefresh) throw new Error('index busy');
  };
  // The first attempt is recorded, then the service fails on the second, and the refresh fails too.
  const stopped = uiFor(true);
  await adoptBeforeCommand({
    ...f.options(stopped, serviceFor(held, { [second.workflow!.id]: 'UNAVAILABLE' })),
    yes: false,
    refreshIndex,
  });
  assert.equal((await f.journal.load(f.account)).invocations.length, 1);
  assert.equal(refreshes, 1);
  assert.match(stopped.lines[0]!, /^Bringing the local-development attempts over did not finish/);
  assert.equal(
    stopped.lines[1],
    'The run index could not take in the attempts brought from the local-development profile yet; it is tried again next time.'
  );
  // A later command that offers nothing (here under --yes) still runs the owed refresh, once.
  failRefresh = false;
  const later = uiFor(true);
  await adoptBeforeCommand({ ...f.options(later, serviceFor(held)), yes: true, refreshIndex });
  assert.equal(refreshes, 2);
  await adoptBeforeCommand({ ...f.options(uiFor(true), serviceFor(held)), yes: true, refreshIndex });
  assert.equal(refreshes, 2, 'a finished refresh is not repeated');
});

test('a damaged run index is not replaced to take in adopted attempts', async (t) => {
  const f = await fixture(t);
  const first = attempt('2026-12-01T00:00:00.000Z');
  await f.sourceJournal.create(f.account, first);
  const ui = uiFor(true);
  let refreshes = 0;
  const refreshIndex = async () => {
    refreshes++;
    throw new NoveltyIndexError('corrupt');
  };
  await adoptBeforeCommand({
    ...f.options(ui, serviceFor(new Map([[first.workflow!.id, first.workflow!]]))),
    yes: false,
    refreshIndex,
  });
  assert.equal(
    ui.lines.at(-1),
    'The run index is damaged, so the attempts brought from the local-development profile are not listed yet. Run ch sync to repair it.'
  );
  // Still owed: the next command tries again.
  await adoptBeforeCommand({
    ...f.options(uiFor(true), serviceFor(new Map())),
    yes: true,
    refreshIndex,
  });
  assert.equal(refreshes, 2);
});

test('a refresh owed to one account is not settled by another, and a record that cannot be written leaves it owed', async (t) => {
  const f = await fixture(t);
  const first = attempt('2026-12-01T00:00:00.000Z');
  await f.sourceJournal.create(f.account, first);
  const service = serviceFor(new Map([[first.workflow!.id, first.workflow!]]));
  const refreshed: string[] = [];
  let fail = true;
  const refreshFor = (account: string) => async () => {
    refreshed.push(account);
    if (fail) throw new Error('index busy');
  };
  await adoptBeforeCommand({ ...f.options(uiFor(true), service), yes: false, refreshIndex: refreshFor(f.account) });
  fail = false;
  // Another account on this machine owes nothing and settles nothing.
  const other = randomUUID();
  await adoptBeforeCommand({
    ...f.options(uiFor(true), service, { accountId: other }),
    yes: true,
    refreshIndex: refreshFor(other),
  });
  assert.deepEqual(refreshed, [f.account]);
  // The refresh succeeds but its record cannot be written: the command goes on, and the refresh is owed still.
  await fs.chmod(f.target, 0o500);
  t.after(() => fs.chmod(f.target, 0o700).catch(() => {}));
  await adoptBeforeCommand({ ...f.options(uiFor(true), service), yes: true, refreshIndex: refreshFor(f.account) });
  await fs.chmod(f.target, 0o700);
  await adoptBeforeCommand({ ...f.options(uiFor(true), service), yes: true, refreshIndex: refreshFor(f.account) });
  await adoptBeforeCommand({ ...f.options(uiFor(true), service), yes: true, refreshIndex: refreshFor(f.account) });
  assert.deepEqual(refreshed, [f.account, f.account, f.account]);
});

test('a delivered check whose records others can read is not copied', async (t) => {
  const f = await fixture(t);
  const solved = attempt('2026-12-01T00:00:00.000Z');
  await f.sourceJournal.create(f.account, solved);
  const checks = path.join(f.source, 'verification', f.account);
  await privateFile(path.join(checks, 'verify-Open01', 'start.json'), startRecord(solved.workflow!.id));
  await privateFile(path.join(checks, 'verify-Open01', 'published.json'), JSON.stringify({ id: randomUUID() }));
  await fs.chmod(path.join(checks, 'verify-Open01', 'start.json'), 0o644);
  const summary = await offerDevelopmentAdoption(
    f.options(uiFor(true), serviceFor(new Map([[solved.workflow!.id, solved.workflow!]])))
  );
  assert.equal(summary?.adopted, 1);
  await assert.rejects(fs.stat(path.join(f.target, 'verification', f.account, 'verify-Open01')), { code: 'ENOENT' });
});
