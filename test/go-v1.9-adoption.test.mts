// #48 B07: the client adopts go-v1.9. New work advertises go-v1.9 and older pinned plans resume under their own
// revision. execution-profile-v6 belongs to the compact and file-budget families and adds the native command allowance
// (owner decision 2: 400 for new plans, 200 kept for old ones): task-budget-v3 status, 512 retained command records
// (computation-log-v4), and the aggregate provider-request ledger on v6 subscription receipts. Synthetic data only.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  budgetObservationV3Schema,
  commandReserves,
  computationLogV4Capacity,
  canonicalTransportJson,
  invocationPlanSchema,
  profileObservationSchema,
  usageLedgerObservationSchema,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import { researchCommandAllowanceFixtures, researchSelectedFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { clientCapabilities, planClientRevision, supportsPlan } from '../src/service/profiles.ts';
import {
  commandAllowanceProfile,
  compactProfile,
  fileBudgetProfile,
  reliableProfile,
} from '../src/providers/profile-format.ts';
import { ComputationRecorder } from '../src/providers/computation.ts';
import { BudgetStatus } from '../src/providers/budget-status.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
import { executionControl } from '../src/providers/native-control.ts';
import {
  ensureUsageLedger,
  ledgerObservation,
  replayCapture,
  unavailableLedgerObservation,
  UsageLedger,
} from '../src/providers/usage-ledger.ts';
import { fileBudgetLine, verifyFileBudgetGuidance } from '../src/workflow/file-budget-guidance.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.chmod(root, 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

const allowance = await researchCommandAllowanceFixtures();
const plan19 = allowance.workflow.plan;
const v6 = allowance.solve as Extract<ExecutionProfile, { format: 'execution-profile-v6' }>;
const selected = await researchSelectedFixtures();
const plan18 = selected.operations.restartTarget.response.workflow.plan;
const v5 = plan18.roleProfiles!.find(
  (profile) => profile.role === 'solve' && 'computation' in profile && profile.computation
)! as Extract<ExecutionProfile, { format: 'execution-profile-v5' }>;
const nothingRetained = { unsafePath: 0, fileLimit: 0, sizeLimit: 0 };
// Starts `count` synthetic commands; command text is a fixed synthetic string.
const startCommands = (recorder: ComputationRecorder, count: number) => {
  for (let index = 0; index < count; index++) recorder.start(`call_${index}`, `echo synthetic ${index}`, null);
};

test('go-v1.9 plans resume under go-v1.9 (new work advertises go-v1.10); go-v1.8 and earlier plans resume under their own revision', () => {
  assert.equal(clientCapabilities('0.0.0-dev.0').contractRevision, 'go-v1.10');
  assert.equal(plan19.contractRevision, 'go-v1.9');
  assert.equal(planClientRevision(plan19), 'go-v1.9');
  assert.equal(supportsPlan(plan19), true);
  assert.equal(planClientRevision(plan18), 'go-v1.8');
  assert.equal(supportsPlan(plan18), true);
  for (const revision of ['go-v1.4', 'go-v1.5', 'go-v1.6', 'go-v1.7', 'go-v1.8'] as const)
    assert.equal(planClientRevision({ contractRevision: revision }), revision);
});

test('execution-profile-v6 is compact, reliable and a file budget; only v6 has the command allowance', () => {
  assert.equal(v6.format, 'execution-profile-v6');
  assert.deepEqual(
    [compactProfile(v6), reliableProfile(v6), fileBudgetProfile(v6), commandAllowanceProfile(v6)],
    [true, true, true, true]
  );
  assert.deepEqual(
    [compactProfile(v5), reliableProfile(v5), fileBudgetProfile(v5), commandAllowanceProfile(v5)],
    [true, true, true, false]
  );
  assert.equal(commandAllowanceProfile(undefined), false);
});

test('decision 2: new plans select 400 commands, old plans keep 200, and nothing above 400 decodes', () => {
  assert.equal(v6.computation!.limits.maxCommands, 400);
  assert.equal(v5.computation!.limits.maxCommands, 200, 'a go-v1.8 plan keeps its pinned 200');
  assert.equal(invocationPlanSchema.safeParse(plan18).success, true, 'the go-v1.8 plan still decodes unchanged');
  const withCommands = (maxCommands: number) => ({
    ...plan19,
    roleProfiles: plan19.roleProfiles!.map((profile) =>
      profile.role === v6.role && 'computation' in profile && profile.computation
        ? {
            ...profile,
            computation: { ...profile.computation, limits: { ...profile.computation.limits, maxCommands } },
          }
        : profile
    ),
  });
  assert.equal(invocationPlanSchema.safeParse(withCommands(400)).success, true);
  assert.equal(invocationPlanSchema.safeParse(withCommands(401)).success, false, 'the allowance is at most 400');
});

test('decision 2: the 401st command start is an overrun; earlier starts are within the allowance', () => {
  const within = new ComputationRecorder(v6);
  startCommands(within, 400);
  assert.equal(within.check(), null, 'exactly 400 starts stay within the allowance');
  assert.equal(within.commandCount, 400);
  const over = new ComputationRecorder(v6);
  startCommands(over, 401);
  assert.equal(over.check(), 'commands', 'the 401st start ends the attempt');
  assert.equal(over.counters().commands, 401);
  // An old plan keeps its own boundary: its 201st start is the overrun.
  const old = new ComputationRecorder(v5);
  startCommands(old, 200);
  assert.equal(old.check(), null);
  startCommands(old, 201);
  assert.equal(old.check(), 'commands');
});

test('decision 2: overrun evidence is salvaged truthfully up to 512 records (v4); old records keep 256 (v3)', () => {
  assert.equal(computationLogV4Capacity.commands, 512);
  const recorder = new ComputationRecorder(v6);
  startCommands(recorder, 530);
  const record = recorder.toRecord([], nothingRetained);
  assert.equal(record.format, 'coldharvest-computation-record-v4');
  assert.equal(record.commands.length, 512, 'parallel starts past the allowance stay as overrun evidence');
  assert.equal(record.omittedCommands, 18, 'starts beyond the log capacity are counted, never silently dropped');
  assert.deepEqual(
    record.commands.slice(0, 2).map((entry) => entry.sequence),
    [1, 2]
  );
  assert.equal(recorder.counters().commands, 530, 'the count states every start, retained or not');
  const old = new ComputationRecorder(v5);
  startCommands(old, 300);
  const oldRecord = old.toRecord([], nothingRetained);
  assert.equal(oldRecord.format, 'coldharvest-computation-record-v3');
  assert.equal(oldRecord.commands.length, 256);
  assert.equal(oldRecord.omittedCommands, 44);
});

test('decision 2: task-budget-v3 keeps 40 starts of finalization headroom; v5 keeps task-budget-v2', async () => {
  assert.deepEqual(commandReserves(400), { checkpointAt: 300, finalizeAt: 360 });
  assert.deepEqual(commandReserves(200), { checkpointAt: 150, finalizeAt: 160 });
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-allowance-'));
  roots.push(parent);
  const status = (await BudgetStatus.create(v6, path.join(parent, 'coldharvest-status')))!;
  assert(await status.write(0, null, false, 0));
  let shown = JSON.parse(await fs.readFile(status.file, 'utf8'));
  assert.equal(shown.format, 'coldharvest-budget-status-v3');
  assert.deepEqual(
    [shown.commandLimit, shown.observedCommands, shown.availableCommands, shown.commandReserves],
    [400, 0, 400, { checkpointAt: 300, finalizeAt: 360 }]
  );
  assert.match(shown.note, /command limits still end the attempt/);
  const advice: string[] = [];
  for (const commands of [299, 300, 359, 360, 400, 401]) {
    const observation = (await status.write(1000, { files: 1, complete: true }, true, commands))!;
    budgetObservationV3Schema.parse(observation);
    assert.equal(observation.format, 'task-budget-v3');
    advice.push(observation.advice);
  }
  assert.deepEqual(advice, ['continue', 'checkpoint', 'checkpoint', 'stop', 'stop', 'stop']);
  shown = JSON.parse(await fs.readFile(status.file, 'utf8'));
  assert.equal(shown.availableCommands, 0, 'an overrun never reports a negative allowance');
  // Command advice never lowers file advice: files past their finalization reserve stop even with few commands.
  const files = (await status.write(2000, { files: 1792, complete: true }, true, 1))!;
  assert.equal(files.advice, 'stop');
  await status.close();
  const older = (await BudgetStatus.create(v5, path.join(parent, 'coldharvest-status-v5')))!;
  const legacy = (await older.write(1000, { files: 1, complete: true }, true, 399))!;
  assert.equal(legacy.format, 'task-budget-v2', 'a go-v1.8 solve keeps its own status format');
  assert.equal(JSON.parse(await fs.readFile(older.file, 'utf8')).format, 'coldharvest-budget-status-v2');
  await older.close();
});

// #54 B08 (#48 note): allowances of 3 or fewer keep the frozen formula. The status samples and the operator line state
// its exact reserves: 1 advises stop from the first sample (its one start is kept for the final report), 2 and 3 have no
// finalization window beyond the checkpoint. Advice only; only start allowance + 1 ends the attempt.
test('small command allowances: status samples and the operator line state the defined reserves', async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-small-allowance-'));
  roots.push(parent);
  const expected: Record<number, [number, number, string[]]> = {
    1: [0, 0, ['stop', 'stop', 'stop']],
    2: [1, 1, ['continue', 'stop', 'stop']],
    3: [2, 2, ['continue', 'continue', 'stop']],
  };
  for (const [n, [checkpointAt, finalizeAt, advice]] of Object.entries(expected)) {
    const maxCommands = Number(n);
    const profile = structuredClone(v6);
    profile.computation!.limits.maxCommands = maxCommands;
    assert.deepEqual(commandReserves(maxCommands), { checkpointAt, finalizeAt });
    const status = (await BudgetStatus.create(profile, path.join(parent, `coldharvest-status-${n}`)))!;
    const seen: string[] = [];
    for (const commands of [0, 1, 2]) {
      const observation = (await status.write(1000, { files: 1, complete: true }, true, commands))!;
      budgetObservationV3Schema.parse(observation);
      seen.push(observation.advice);
    }
    assert.deepEqual(seen, advice, `allowance ${n}`);
    await status.close();
    assert.match(
      fileBudgetLine({ kind: 'solve', profile })!,
      new RegExp(
        `Command allowance: ${n} command starts \\(status advice checkpoint at ${checkpointAt}, stop at ${finalizeAt}\\); command start number ${maxCommands + 1} ends the attempt\\.$`
      )
    );
  }
});

test('a v6 solve requires the server command-allowance and round-trip guidance in its exact input', () => {
  const input = (spec: unknown) => {
    const harness = Buffer.from('SYNTHETIC harness');
    const part = Buffer.from(`Capabilities:\n${JSON.stringify(spec)}`);
    const bytes = Buffer.concat([harness, Buffer.from('\n\n'), part]);
    const solveInput = {
      format: 'solve-input-v1',
      components: [
        { kind: 'harness', offset: 0, byteLength: harness.length, sha256: 'a'.repeat(64) },
        { kind: 'capability', offset: harness.length + 2, byteLength: part.length, sha256: 'b'.repeat(64) },
      ],
    } as any;
    return { solveInput, bytes };
  };
  const limits = v6.computation!.limits;
  const fileBudget = { reserves: { checkpointAt: 1536, finalizeAt: 1792 }, instructions: ['SYNTHETIC file line.'] };
  const good = {
    computation: v6.computation,
    fileBudget,
    commandAllowance: { reserves: commandReserves(400), instructions: ['SYNTHETIC command line.'] },
    roundTrips: { instructions: ['SYNTHETIC wait line.', 'SYNTHETIC summary line.'] },
  };
  const task = { kind: 'solve' as const, profile: v6 };
  const ok = input(good);
  assert.deepEqual(verifyFileBudgetGuidance({ ...task, solveInput: ok.solveInput }, ok.bytes), {
    maxFiles: limits.maxFiles,
    salvageFiles: limits.salvageFiles,
    retainedBytes: limits.retainedBytes,
    reserves: fileBudget.reserves,
    instructions: 1,
    commands: {
      maxCommands: 400,
      reserves: { checkpointAt: 300, finalizeAt: 360 },
      instructions: 1,
      roundTripInstructions: 2,
    },
  });
  for (const spec of [
    { ...good, commandAllowance: undefined },
    { ...good, commandAllowance: { ...good.commandAllowance, reserves: commandReserves(200) } },
    { ...good, commandAllowance: { ...good.commandAllowance, instructions: [] } },
    { ...good, roundTrips: undefined },
    { ...good, roundTrips: { instructions: [''] } },
  ]) {
    const bad = input(spec);
    assert.throws(() => verifyFileBudgetGuidance({ ...task, solveInput: bad.solveInput }, bad.bytes), {
      code: 'INVALID_RESPONSE',
    });
  }
  // A go-v1.8 v5 solve needs no command guidance and states none.
  const old = input({ computation: v5.computation, fileBudget });
  assert.equal(
    verifyFileBudgetGuidance({ kind: 'solve', profile: v5, solveInput: old.solveInput }, old.bytes)!.commands,
    null
  );
  assert.match(
    fileBudgetLine(task)!,
    /Command allowance: 400 command starts .*checkpoint at 300, stop at 360\); command start number 401 ends the attempt\.$/
  );
  assert.doesNotMatch(fileBudgetLine({ kind: 'solve', profile: v5 })!, /Command allowance/);
});

test('a v6 subscription receipt states its aggregate ledger with its control evidence; v5 never does', () => {
  const control = executionControl(
    { executionId: '00000000-0000-4000-8000-000000000001' },
    { terminal: null, localProcess: 'stopped', localStop: 'none' },
    { termination: null } as any,
    []
  );
  const budget = new ProfileBudget(v6);
  assert.notEqual(budget.ledgerHarness, null, 'the fixture solve runs on a native subscription harness');
  // Before control evidence exists there is nothing to bind the ledger to.
  assert.equal('usageLedger' in budget.snapshot(null), false);
  budget.control = control;
  // Nothing submitted: an explicit unavailable statement, never an invented zero.
  const unsent = budget.snapshot(null);
  assert.deepEqual([unsent.usageLedger!.accounting, unsent.usageLedger!.reasons], ['unavailable', ['no_responses']]);
  assert.equal(unsent.usageLedger!.totals.output, null);
  // Submitted: the aggregate of the replayed private ledger, with no response identities.
  const ledger = new UsageLedger(budget.ledgerHarness!);
  if (budget.ledgerHarness === 'codex')
    ledger.observe({
      method: 'rawResponse/completed',
      params: {
        threadId: 'synthetic-thread',
        turnId: 'synthetic-turn',
        responseId: 'resp_synthetic',
        usage: {
          inputTokens: 1000,
          cachedInputTokens: 600,
          cacheWriteInputTokens: 400,
          outputTokens: 50,
          reasoningOutputTokens: 20,
          totalTokens: 1050,
        },
        usageMetadata: null,
      },
    });
  budget.providerSubmission = 'submitted';
  budget.usageLedger = ledgerObservation(ledger.report());
  const sent = budget.snapshot(null);
  assert.deepEqual(sent.usageLedger, budget.usageLedger);
  assert.equal(sent.usageLedger!.harness, budget.ledgerHarness);
  assert.doesNotMatch(JSON.stringify(sent.usageLedger), /resp_synthetic/);
  if (budget.ledgerHarness === 'codex') assert.equal(sent.usageLedger!.responses, 1);
  const parsed = profileObservationSchema.safeParse({ ...sent, providerSubmission: 'submitted' });
  assert.equal(
    parsed.error?.issues.some((issue) => issue.message.includes('usage ledger')),
    undefined,
    'the contract accepts the ledger beside the control evidence'
  );
  const older = new ProfileBudget(v5);
  older.control = control;
  older.providerSubmission = 'submitted';
  older.usageLedger = budget.usageLedger;
  assert.equal('usageLedger' in older.snapshot(null), false, 'a go-v1.8 receipt keeps its own shape');
});

// B07-R1A (#48 B08): the receipt and the private ledger come from one replay of the closed capture. A capture that cannot
// be read back is stated as unknown (`capture_incomplete`), never as zero responses, and pins nothing private.
test('a v6 receipt ledger and the private ledger share one replay; an unreadable capture is unknown, never zero', async () => {
  const frames = [
    {
      method: 'rawResponse/completed',
      params: {
        threadId: 'synthetic-thread',
        turnId: 'synthetic-turn',
        responseId: 'resp_synthetic_1',
        usage: {
          inputTokens: 100,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 100,
          outputTokens: 10,
          reasoningOutputTokens: 0,
          totalTokens: 110,
        },
        usageMetadata: null,
      },
    },
    {
      method: 'turn/completed',
      params: { threadId: 'synthetic-thread', turn: { id: 'synthetic-turn', status: 'completed' } },
    },
  ];
  const capture = frames.map((frame) => `${JSON.stringify(frame)}\n`).join('');
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-receipt-ledger-'));
  roots.push(parent);
  // Unreadable: a capture other users could read fails the private-file checks.
  const unread = path.join(parent, 'unread');
  await fs.mkdir(unread, { mode: 0o700 });
  await fs.writeFile(path.join(unread, 'stdout.ndjson'), capture, { mode: 0o644 });
  const failed = await replayCapture(unread, 'codex');
  assert.equal(failed.read, false);
  const stated = unavailableLedgerObservation('codex', 'capture_incomplete');
  usageLedgerObservationSchema.parse(stated);
  assert.deepEqual([stated.accounting, stated.reasons], ['unavailable', ['capture_incomplete']]);
  assert.equal(stated.totals.output, null, 'unknown usage is null, never zero');
  await ensureUsageLedger(unread, 'codex', { model: null, requestedModel: null, replayed: failed });
  await assert.rejects(fs.access(path.join(unread, 'usage-ledger.json')), 'nothing private is pinned');
  // Once readable, receipt recovery still publishes the true private ledger.
  await fs.chmod(path.join(unread, 'stdout.ndjson'), 0o600);
  await ensureUsageLedger(unread, 'codex', { model: null, requestedModel: null });
  assert.equal(JSON.parse(await fs.readFile(path.join(unread, 'usage-ledger.json'), 'utf8')).responses.length, 1);
  // Readable: the private ledger publishes exactly the report the receipt stated, without a second read.
  const shared = path.join(parent, 'shared');
  await fs.mkdir(shared, { mode: 0o700 });
  await fs.writeFile(path.join(shared, 'stdout.ndjson'), capture, { mode: 0o600 });
  const replayed = await replayCapture(shared, 'codex');
  assert.equal(replayed.read, true);
  const receipt = ledgerObservation(replayed.report);
  assert.deepEqual([receipt.responses, receipt.accounting], [1, 'complete']);
  await fs.appendFile(path.join(shared, 'stdout.ndjson'), capture.replace('resp_synthetic_1', 'resp_synthetic_2'));
  await ensureUsageLedger(shared, 'codex', { model: null, requestedModel: null, replayed });
  assert.equal(
    await fs.readFile(path.join(shared, 'usage-ledger.json'), 'utf8'),
    canonicalTransportJson(replayed.report),
    'the private ledger is the replay the receipt stated'
  );
  // A report the contract would refuse degrades to an explicit unavailable statement that keeps its response count.
  const refused = ledgerObservation({
    ...replayed.report,
    totals: { ...replayed.report.totals, reasoning: (replayed.report.totals.output ?? 0) + 1 },
  });
  assert.deepEqual([refused.accounting, refused.reasons, refused.responses], ['unavailable', ['unreadable_frames'], 1]);
});
