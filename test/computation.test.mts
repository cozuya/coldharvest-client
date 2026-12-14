import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { researchNextFixtures, researchProfileFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import {
  canonicalTransportJson,
  computationLogSchema,
  omittedEvidenceEntrySchema,
  profileObservationSchema,
  provablyUncalled,
  transportDigest,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import {
  ComputationRecorder,
  parseClaudeBashResult,
  parseCodexExecOutput,
  retainScratch,
  sandboxHostPaths,
  scratchToken,
  observeScratch,
  utf8Prefix,
} from '../src/providers/computation.ts';
import { ProfileBudget } from '../src/providers/profile-budget.ts';
// Issue 28 B04 diagnostics accompany each observation; these cases compare the counted totals.
const counted = async (observation: Promise<{ diagnostics?: unknown }>) => {
  const { diagnostics: _diagnostics, ...totals } = await observation;
  return totals;
};
import {
  publicComputation,
  readComputationEvidence,
  recoverComputationBytes,
  uploadComputationLog,
  uploadPrivateComputation,
} from '../src/workflow/computation-evidence.ts';
import { nextCritiqueInput } from '../src/workflow/round.ts';
import { validateRequest } from '../src/providers/storage.ts';
import { providerLimits } from '../src/providers/types.ts';
import { EvidenceStore } from '../src/persistence/evidence.ts';
import { JournalError } from '../src/persistence/journal.ts';
import { privateInputTexts } from '../src/providers/storage.ts';
import { containsEncodedText } from '../src/providers/private-text.ts';
import { archiveUnknownComputation, readOriginalComputationFile } from '../src/workflow/computation-recovery.ts';
import { ServiceError } from '../src/service/messages.ts';
import { stagingPrefix } from '../src/persistence/atomic-file.ts';
import { sandboxRuntimeRoot } from '../src/providers/codex-sandbox.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const temporary = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-computation-'));
  roots.push(root);
  return root;
};
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
async function solveProfile(limits: Record<string, number> = {}): Promise<ExecutionProfile> {
  const next = await researchNextFixtures('on');
  const profile = structuredClone(next.solveProfile) as ExecutionProfile & { computation: any };
  Object.assign(profile.computation.limits, limits);
  return profile;
}

test('Codex unified-exec and Claude Code Bash results parse into exit status, duration and output', () => {
  assert.deepEqual(
    parseCodexExecOutput(
      'Chunk ID: a\nWall time: 0.3004 seconds\nProcess exited with code 3\nOriginal token count: 2\nOutput:\nx\n'
    ),
    { exitCode: 3, durationMs: 300, session: null, output: 'x\n', finished: true, truncated: false }
  );
  assert.deepEqual(
    parseCodexExecOutput(
      'Chunk ID: b\nWall time: 0.3 seconds\nProcess running with session ID 7956\nOutput:\nstarted\n'
    ),
    { exitCode: null, durationMs: null, session: '7956', output: 'started\n', finished: false, truncated: false }
  );
  // A refused call has no header: the whole text is the observed result of a command that never ran.
  assert.deepEqual(parseCodexExecOutput('approval policy is Never; reject command'), {
    exitCode: null,
    durationMs: null,
    session: null,
    output: 'approval policy is Never; reject command',
    finished: true,
    truncated: false,
  });
  assert.deepEqual(parseClaudeBashResult('42\n', false), { exitCode: null, output: '42\n', truncated: false });
  assert.deepEqual(parseClaudeBashResult('No matches found', false), {
    exitCode: null,
    output: 'No matches found',
    truncated: false,
  });
  assert.deepEqual(parseClaudeBashResult('Exit code 2\nboom', true), { exitCode: 2, output: 'boom', truncated: false });
  assert.deepEqual(parseClaudeBashResult([{ type: 'text', text: 'denied' }], true), {
    exitCode: null,
    output: 'denied',
    truncated: false,
  });
  assert.equal(parseClaudeBashResult('<persisted-output>\nOutput too large (2.6MB).', false).truncated, true);
  assert.equal(parseClaudeBashResult('Exit code 1\nx\n... [30000 characters truncated] ...\ny', true).truncated, true);
});

test('UTF-8 prefixes never split a character; working directories become scratch tokens or null', () => {
  assert.equal(utf8Prefix('aé漢', 3), 'aé');
  assert.equal(utf8Prefix('aé漢', 2), 'a');
  assert.equal(scratchToken('/s/x', undefined), '<scratch>');
  assert.equal(scratchToken('/s/x', 'work/a'), '<scratch>/work/a');
  assert.equal(scratchToken('/s/x', '/s/x/work'), '<scratch>/work');
  assert.equal(scratchToken('/s/x', '../y'), null);
  assert.equal(scratchToken('/s/x', '..cache'), '<scratch>/..cache');
  assert.equal(scratchToken('/s/x', '..build/out'), '<scratch>/..build/out');
  assert.equal(scratchToken('/s/x', '..'), null);
  assert.equal(scratchToken('/s/x', '/etc'), null);
  assert.equal(scratchToken('/s/x', 'a/.git'), null);
  assert.equal(scratchToken('/s/x', 7), null);
});

test('the recorder bounds text and output, counts past capacity, and stops on observed limits', async () => {
  const recorder = new ComputationRecorder(
    await solveProfile({ maxCommands: 2, commandOutputBytes: 4, totalOutputBytes: 6, commandWallMs: 100 })
  );
  const long = 'x'.repeat(9000);
  recorder.start('a', long, '<scratch>', 0);
  recorder.record('a', 'abcdef', { exitCode: 0, durationMs: 5, finished: true }, 5);
  recorder.start('a', long, '<scratch>', 6); // a repeated frame is the same command
  recorder.start('b', 'echo', null, 10);
  recorder.record('b', 'zzzz', { exitCode: 1, finished: true }, 20);
  const record = recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  assert.equal(record.commands[0]!.command.length, 8192);
  assert.equal(record.commands[0]!.commandTruncated, true);
  assert.equal(record.commands[0]!.commandBytes, 9000);
  assert.equal(record.commands[0]!.commandSha256, sha256(long));
  assert.deepEqual(
    record.commands.map((c) => [c.output, c.truncated, c.exitCode, c.durationMs]),
    [
      ['abcd', true, 0, 5],
      ['zz', true, 1, null],
    ]
  );
  assert.equal(recorder.budget, null);
  recorder.start('c', 'third', null, 30);
  assert.equal(recorder.budget, 'commands');
  assert.deepEqual(recorder.counters(), {
    commands: 3,
    failedCommands: null,
    commandWallMs: null,
    maxCommandWallMs: null,
    outputBytes: 6,
    truncatedOutputs: 2,
    scratchBytes: null,
    producedFiles: null,
    budget: 'commands',
  });
  // Queue time cannot prove a running command overrun; a native duration can.
  const slow = new ComputationRecorder(await solveProfile({ commandWallMs: 100 }));
  slow.start('a', 'sleep', null, 0);
  assert.equal(slow.check(50), null);
  assert.equal(slow.check(101), null);
  slow.record('a', '', { finished: true, durationMs: 101 }, 1000);
  assert.equal(slow.budget, 'command_wall_time');
  // Capacity: commands past 256 are counted, never dropped silently.
  const many = new ComputationRecorder(await solveProfile());
  for (let i = 0; i < 260; i++) many.start(`c${i}`, 'true', null, i);
  const kept = many.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  assert.equal(kept.commands.length, 256);
  assert.equal(kept.omittedCommands, 4);
  assert.equal(many.budget, 'commands');
  assert.equal(many.counters().failedCommands, null);
  assert.equal(many.counters().truncatedOutputs, null);
  // Unified exec: write_stdin continues the command whose session is still running.
  const session = new ComputationRecorder(await solveProfile());
  session.start('x', 'make', '<scratch>', 0);
  session.record('x', 'part ', { finished: false, session: '9' }, 1);
  session.continueAs('9', 'x');
  session.continuation('y', '9');
  session.record('y', 'done', { exitCode: 0, durationMs: 1, finished: true }, 40);
  assert.deepEqual(
    session.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }).commands.map((c) => [c.output, c.durationMs]),
    [['part done', null]]
  );
  session.continuation('z', 'unknown');
  session.record('z', 'Unknown session', { finished: true }, 41);
  assert.equal(session.commandCount, 1);
});

test('failed command totals stay unknown for refused, unfinished and unobserved exits', async () => {
  for (const result of [
    { finished: false },
    { finished: true, exitCode: null },
    { finished: true, exitCode: 0 },
    { finished: true, exitCode: 1 },
  ]) {
    const recorder = new ComputationRecorder(await solveProfile());
    recorder.start('a', 'synthetic command', null);
    recorder.record('a', 'retained output', result);
    assert.equal(
      recorder.counters().failedCommands,
      !result.finished || result.exitCode == null ? null : result.exitCode === 0 ? 0 : 1
    );
  }
});

test('nonempty stdin is retained, privacy checked and budgeted while polls preserve process output', async () => {
  const secret = 'SYNTHETIC PRIVATE STDIN';
  const recorder = new ComputationRecorder(await solveProfile({ maxCommands: 2 }), [secret]);
  recorder.start('shell', 'bash', '<scratch>');
  recorder.record('shell', 'ready\n', { finished: false, session: '7' });
  recorder.continueAs('7', 'shell');
  recorder.continuation('input', '7', secret);
  recorder.continuation('input', '7', secret);
  recorder.record('input', 'first\n', { finished: false, session: '7' });
  recorder.continuation('poll', '7');
  recorder.record('poll', 'done\n', { finished: true, exitCode: 0 });
  const record = recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  assert.equal(record.privateEcho, true);
  assert.equal(record.commands.length, 2);
  assert.equal(record.commands[0]!.output, 'ready\nfirst\ndone\n');
  assert.equal(record.commands[1]!.command, `write_stdin ${JSON.stringify({ session_id: '7', chars: secret })}`);
  assert.equal(recorder.commandCount, 2);
  recorder.continuation('extra', '7', 'another input');
  assert.equal(recorder.budget, 'commands');
});

for (const phase of ['inventory', 'read'] as const)
  test(`scratch capture pins parents during a ${phase} directory swap`, {
    skip: process.platform !== 'linux' && process.platform !== 'darwin' && 'requires directory handle paths',
  }, async () => {
    const root = await temporary();
    const scratch = path.join(root, 'scratch');
    const child = path.join(scratch, 'child');
    const outside = path.join(root, 'outside');
    await fs.mkdir(child, { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(child, 'value'), 'ordinary computation');
    await fs.writeFile(path.join(outside, 'value'), 'SYNTHETIC OUTSIDE SECRET');
    let swapped = false;
    const swap = async () => {
      if (swapped) return;
      swapped = true;
      await fs.rename(child, path.join(root, 'original-child'));
      await fs.symlink(outside, child);
    };
    const childInode = (await fs.stat(child, { bigint: true })).ino;
    const open = filesystem.open;
    const opendir = filesystem.opendir;
    // Darwin also opens the file during the inventory to count its resource fork.
    let valueOpens = 0;
    filesystem.open = async (...args: Parameters<typeof filesystem.open>) => {
      if (
        phase === 'read' &&
        String(args[0]).endsWith('/value') &&
        ++valueOpens === (process.platform === 'darwin' ? 2 : 1)
      )
        await swap();
      return open(...args);
    };
    filesystem.opendir = async (...args: Parameters<typeof filesystem.opendir>) => {
      if (phase === 'inventory' && (await fs.stat(args[0], { bigint: true })).ino === childInode) await swap();
      return opendir(...args);
    };
    syncBuiltinESMExports();
    try {
      const destination = path.join(root, 'retained');
      const result = await retainScratch(scratch, destination, { maxFiles: 128, maxFileBytes: 100 });
      assert.equal(swapped, true);
      for (const file of result.files)
        assert.equal(await fs.readFile(path.join(destination, file.path), 'utf8'), 'ordinary computation');
      if (phase === 'inventory') assert.equal(result.incomplete, true);
      else assert.equal(result.files.length, 1);
    } finally {
      filesystem.open = open;
      filesystem.opendir = opendir;
      syncBuiltinESMExports();
    }
  });

test('produced scratch files are retained by byte order, without following links, within their bounds', async () => {
  const root = await temporary();
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(path.join(scratch, 'b'), { recursive: true });
  await fs.writeFile(path.join(scratch, 'b', 'z.txt'), 'zz');
  await fs.writeFile(path.join(scratch, 'a.txt'), 'a');
  await fs.writeFile(path.join(scratch, 'big.bin'), 'x'.repeat(10));
  await fs.writeFile(path.join(scratch, 'trailing.'), 'unsafe');
  await fs.mkdir(path.join(scratch, '.git'));
  await fs.writeFile(path.join(scratch, '.git', 'HEAD'), 'ref');
  await fs.symlink('/etc', path.join(scratch, 'etc-link'));
  const destination = path.join(root, 'evidence', 'computation', 'files');
  const retained = await retainScratch(scratch, destination, { maxFiles: 1, maxFileBytes: 4 });
  assert.deepEqual(retained.files, [{ path: 'a.txt', sha256: sha256('a'), byteLength: 1 }]);
  assert.deepEqual(retained.omittedFiles, { unsafePath: 3, fileLimit: 1, sizeLimit: 1 });
  assert.equal(retained.producedFiles, 6);
  assert.equal(retained.scratchBytes, 1 + 2 + 10 + 6 + 3);
  assert.equal(await fs.readFile(path.join(destination, 'a.txt'), 'utf8'), 'a');
});

test('proof salvage keeps source ahead of compiler outputs while charging the whole scratch', async () => {
  const root = await temporary();
  const scratch = path.join(root, 'work');
  await fs.mkdir(scratch);
  for (const name of ['.ch-lean-check', 'Main.lean', 'Main.olean', 'Verification.lean'])
    await fs.writeFile(path.join(scratch, name), 'ok');
  const result = await retainScratch(
    [{ directory: scratch, prefix: 'work', kind: 'research' }],
    path.join(root, 'saved'),
    { maxFiles: 32, maxFileBytes: 8, salvageFiles: 2, retainedBytes: 4 },
    undefined,
    true,
    undefined,
    (relative) => ['Main.lean', 'Verification.lean'].includes(relative)
  );
  assert.deepEqual(
    result.files.map(({ path }) => path),
    ['work/Main.lean', 'work/Verification.lean']
  );
  assert.equal(result.observedProducedFiles, 4);
  assert.equal(result.observedScratchBytes, 8);
});

test('observations state submission for go-v1.4 profiles and carry the computation block once a sandbox is known', async () => {
  const legacy = (await researchProfileFixtures('openai', 'subscription')).profile;
  assert.equal('providerSubmission' in new ProfileBudget(legacy).snapshot(null), false);
  const plain = (await researchNextFixtures('on')).profiles.find((profile) => profile.role === 'critique')!;
  const critique = new ProfileBudget(plain).snapshot(null);
  assert.equal(critique.providerSubmission, 'not_submitted');
  assert.equal(critique.computation, undefined);

  const budget = new ProfileBudget(await solveProfile({ maxFiles: 1 }));
  const rejected = budget.snapshot(null);
  assert.equal(rejected.computation, undefined); // no sandbox was reached
  assert(
    provablyUncalled({
      observedModelId: null,
      providerRequestId: null,
      providerSessionId: null,
      observedTools: [],
      usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costMicrousd: null },
      profile: rejected,
    })
  );
  budget.sandbox = {
    harness: 'codex',
    harnessVersion: '0.164.0',
    engine: 'codex-permission-profile',
    networkDenied: true,
    readConfinement: 'deny_list',
    profileSha256: 'e'.repeat(64),
  };
  budget.providerSubmission = 'submitted';
  budget.computation!.start('a', 'ls', '<scratch>', budget.startedAt);
  budget.computation!.record('a', 'x', { exitCode: 0, durationMs: 1, finished: true }, budget.startedAt + 1);
  budget.computation!.finish(10, 2);
  assert.equal(budget.check(), 'computation_budget');
  budget.finish();
  const observation = profileObservationSchema.parse(budget.snapshot(null));
  assert.equal(observation.termination, 'computation_budget');
  assert.equal(observation.providerSubmission, 'submitted');
  assert.deepEqual(observation.computation, {
    mode: 'native_sandbox',
    sandbox: budget.sandbox,
    enforcement: {
      commands: 'observed',
      commandWallTime: 'observed',
      scratchBytes: 'observed',
      outputBytes: 'observed',
      files: 'observed',
    },
    commands: 1,
    failedCommands: 0,
    commandWallMs: 1,
    maxCommandWallMs: 1,
    outputBytes: 1,
    truncatedOutputs: 0,
    scratchBytes: 10,
    producedFiles: 2,
    budget: 'files',
  });
  assert(budget.hasBudgetFailure());
});

test('the computation log references one idempotent upload per output and file, and a changed record is a gap', async () => {
  const directory = await temporary();
  const record = {
    format: 'coldharvest-computation-record-v1' as const,
    hostPaths: [],
    commands: [
      {
        sequence: 1,
        command: 'python3 check.py',
        commandTruncated: false,
        commandBytes: 16,
        commandSha256: sha256('python3 check.py'),
        cwd: '<scratch>',
        exitCode: 0,
        durationMs: 12,
        output: 'ok\n',
        truncated: false,
      },
    ],
    omittedCommands: 0,
    files: [{ path: 'out/result.txt', sha256: sha256('42'), byteLength: 2 }],
    omittedFiles: { unsafePath: 1, fileLimit: 0, sizeLimit: 0 },
  };
  const text = canonicalTransportJson(record);
  await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
  await fs.chmod(directory, 0o700);
  await fs.mkdir(path.join(directory, 'computation', 'files', 'out'), { recursive: true });
  await fs.writeFile(path.join(directory, 'computation', 'files', 'out', 'result.txt'), '42');
  const evidence = (await readComputationEvidence(directory, { recordSha256: sha256(text) }))!;
  const uploads = new Map<string, { id: string; sha256: string; byteLength: number }>();
  const transfer = {
    store: { put: async (bytes: Buffer) => ({ file: 'f', sha256: sha256(bytes), byteLength: bytes.length, bytes }) },
    upload: async (_taskId: string, label: string, retained: any, purpose: string) => {
      assert.equal(purpose, 'research_output');
      if (!uploads.has(label))
        uploads.set(label, { id: randomUUID(), sha256: retained.sha256, byteLength: retained.byteLength });
      return uploads.get(label)!;
    },
  };
  const prepared = {
    request: { executionId: randomUUID(), task: { id: randomUUID(), model: { provider: 'openai' } } },
  } as any;
  const authority = { kind: 'issued_dispatch', executionId: randomUUID(), dispatchId: randomUUID() } as const;
  const first = await uploadComputationLog(
    transfer as any,
    prepared,
    evidence,
    authority,
    new AbortController().signal
  );
  const again = await uploadComputationLog(
    transfer as any,
    prepared,
    evidence,
    authority,
    new AbortController().signal
  );
  assert.deepEqual(again, first);
  assert.equal(uploads.size, 3); // one output, one file, the log — retries reuse the same labels
  const logLabel = `computation:${prepared.request.executionId}:log`;
  assert(first);
  assert.deepEqual(first.log, uploads.get(logLabel));
  const { output: _output, ...command } = record.commands[0]!;
  const id = prepared.request.executionId;
  const log = computationLogSchema.parse({
    format: 'computation-log-v1',
    mode: 'native_sandbox',
    commands: [{ ...command, output: { combined: uploads.get(`computation:${id}:command:1`) } }],
    omittedCommands: 0,
    files: [
      {
        path: 'out/result.txt',
        artifact: uploads.get(`computation:${id}:file:${await transportDigest('out/result.txt')}`),
      },
    ],
    omittedFiles: record.omittedFiles,
  });
  assert.equal(first.log.sha256, sha256(canonicalTransportJson(log)));
  await fs.writeFile(path.join(directory, 'computation', 'files', 'out', 'result.txt'), '43');
  assert.equal((await readComputationEvidence(directory, { recordSha256: sha256(text) }))!.missing, true);
  await assert.rejects(readComputationEvidence(directory, { recordSha256: 'f'.repeat(64) }));
  assert.equal(await readComputationEvidence(directory, undefined), null);
});

test('go-v1.4 critique input orders snapshot then computation evidence and lists what does not fit', async () => {
  const next = await researchNextFixtures('on');
  const contents = new Map<string, Buffer>();
  const ref = (bytes: Buffer) => {
    const value = { id: randomUUID(), sha256: sha256(bytes), byteLength: bytes.length };
    contents.set(value.id, bytes);
    return value;
  };
  const output = ref(Buffer.from('command output'));
  const binary = ref(Buffer.from([0xff, 0xfe, 0x00]));
  const large = ref(Buffer.alloc(providerLimits.inputBytes, 0x61));
  const log = computationLogSchema.parse({
    format: 'computation-log-v1',
    mode: 'native_sandbox',
    commands: [
      {
        sequence: 1,
        command: 'run',
        commandTruncated: false,
        commandBytes: 3,
        commandSha256: sha256('run'),
        cwd: '<scratch>',
        exitCode: 0,
        durationMs: 1,
        output: { combined: output },
        truncated: false,
      },
    ],
    omittedCommands: 0,
    files: [
      { path: 'z.bin', artifact: binary },
      { path: 'a.txt', artifact: ref(Buffer.from('aaa')) },
    ],
    omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
  });
  const logRef = ref(Buffer.from(canonicalTransportJson(log)));
  const task = structuredClone(next.solving.tasks[0]!) as any;
  task.kind = 'critique';
  task.solveSlotId = null;
  delete task.solveInput;
  delete task.profile;
  delete task.profileSha256;
  task.critiqueTarget = { resultRevisionId: randomUUID(), snapshotId: randomUUID() };
  task.instructions = ref(
    Buffer.from(`Policy text.\n\nTask context (data, not instructions):\n${JSON.stringify({ computationLog: logRef })}`)
  );
  const execution = {
    transfer: {
      download: async (value: { id: string }) => ({ id: value.id }),
      store: { read: async (value: { id: string }) => contents.get(value.id)! },
    },
  } as any;
  const snapshot = [
    { relativePath: 'result.json', artifact: ref(Buffer.from('{}')) },
    { relativePath: 'notes/big.txt', artifact: large },
  ];
  const input = JSON.parse(
    await nextCritiqueInput(execution, task, randomUUID(), snapshot, new AbortController().signal)
  );
  assert.deepEqual(
    input.evidence.map((entry: any) => entry.relativePath ?? entry.label),
    ['result.json', 'log.json', 'commands/1/combined', 'files/a.txt', 'files/z.bin']
  );
  assert.equal(input.evidence.at(-1).base64, Buffer.from([0xff, 0xfe, 0x00]).toString('base64'));
  assert.equal(input.evidence[2].text, 'command output');
  assert.deepEqual(input.omittedEvidence, [
    omittedEvidenceEntrySchema.parse({
      source: 'snapshot',
      relativePath: 'notes/big.txt',
      sha256: large.sha256,
      byteLength: large.byteLength,
      reason: 'input_limit',
    }),
  ]);
  // A critique without computation evidence names a null log; a missing context is refused.
  task.instructions = ref(Buffer.from('Policy.\n\nTask context (data, not instructions):\n{"computationLog":null}'));
  const plain = JSON.parse(
    await nextCritiqueInput(execution, task, randomUUID(), snapshot.slice(0, 1), new AbortController().signal)
  );
  assert.deepEqual(
    plain.evidence.map((entry: any) => entry.relativePath),
    ['result.json']
  );
  task.instructions = ref(Buffer.from('Policy only.'));
  await assert.rejects(nextCritiqueInput(execution, task, randomUUID(), snapshot, new AbortController().signal));

  // A valid quote-heavy file fits a single encoding but not the actual request's escaped user string.
  const quotes = ref(Buffer.from('"'.repeat(3 * 1024 * 1024)));
  const instructions = 'Private instructions.\n\nTask context (data, not instructions):\n{"computationLog":null}';
  task.instructions = ref(Buffer.from(instructions));
  const sized = await nextCritiqueInput(
    execution,
    task,
    randomUUID(),
    [{ relativePath: 'quotes.txt', artifact: quotes }],
    new AbortController().signal
  );
  validateRequest({ executionId: randomUUID(), task, system: instructions, user: sized });
  assert.equal(JSON.parse(sized).omittedEvidence[0].relativePath, 'quotes.txt');

  task.instructions = ref(
    Buffer.from('Policy.\n\nTask context (data, not instructions):\n{"computationLog":{"id":"bad"}}')
  );
  await assert.rejects(nextCritiqueInput(execution, task, randomUUID(), [], new AbortController().signal), {
    code: 'INVALID_RESPONSE',
  });

  const invalid = ref(Buffer.from('not JSON'));
  task.instructions = ref(
    Buffer.from(`Policy.\n\nTask context (data, not instructions):\n${JSON.stringify({ computationLog: invalid })}`)
  );
  await assert.rejects(nextCritiqueInput(execution, task, randomUUID(), [], new AbortController().signal), {
    code: 'INVALID_RESPONSE',
  });
});

test('private prompt echoes are detected before command and output truncation, including across polls', async () => {
  const prompt = 'Synthetic private instruction '.repeat(500);
  const profile = await solveProfile({ commandOutputBytes: 4 });
  const command = new ComputationRecorder(profile, [prompt]);
  command.start('a', `printf '%s' '${prompt}' >/dev/null`, '<scratch>', 0);
  const omitted = { unsafePath: 0, fileLimit: 0, sizeLimit: 0 };
  assert.equal(command.toRecord([], omitted).privateEcho, true);
  assert(!command.toRecord([], omitted).commands[0]!.command.includes(prompt));
  const output = new ComputationRecorder(profile, [prompt]);
  output.start('a', 'read input', '<scratch>', 0);
  output.record('a', prompt.slice(0, 500), { finished: false, session: '1' }, 1);
  output.continueAs('1', 'a');
  output.continuation('b', '1');
  output.record('b', prompt.slice(500), { finished: true, durationMs: 1 }, 2);
  assert.equal(output.toRecord([], omitted).privateEcho, true);
  assert.equal(output.toRecord([], omitted).commands[0]!.output.length, 4);
});

test('an empty command is retained truthfully as a private evidence gap', async () => {
  const recorder = new ComputationRecorder(await solveProfile());
  recorder.start('empty', '', null, 0);
  recorder.record('empty', 'empty command refused', { finished: true, exitCode: 1 }, 1);
  const record = recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  assert.equal(record.unrepresentableCommands, true);
  assert.equal(record.commands[0]!.commandBytes, 0);
  assert.equal(record.commands[0]!.commandSha256, sha256(''));
  assert.equal(record.commands[0]!.commandTruncated, false);
});

test('yielded sessions keep unknown durations and do not age after the last running observation', async () => {
  const recorder = new ComputationRecorder(await solveProfile({ commandWallMs: 100 }));
  recorder.start('a', 'short process', '<scratch>', 0);
  recorder.record('a', 'started', { finished: false, session: '7' }, 10);
  recorder.continueAs('7', 'a');
  assert.equal(recorder.check(1000), null); // process could have exited without another poll
  assert.equal(recorder.wallTimeEnforcement, 'unenforced');
  recorder.continuation('b', '7');
  recorder.record('b', 'done', { finished: true, durationMs: 1, exitCode: 0 }, 1001);
  assert.equal(recorder.check(1001), null);
  assert.equal(recorder.counters().commandWallMs, null);
  const interrupted = new ComputationRecorder(await solveProfile({ commandWallMs: 100 }));
  interrupted.start('a', 'interrupted', null, 0);
  interrupted.stop(50);
  assert.equal(interrupted.check(1000), null); // retention time cannot become command time
});

test('continued sessions cannot infer runtime from queued or polling frame times', async () => {
  const recorder = new ComputationRecorder(await solveProfile({ commandWallMs: 100 }));
  recorder.start('a', 'long process', null, 0);
  recorder.record('a', '', { finished: false, session: '7' }, 10);
  recorder.continueAs('7', 'a');
  recorder.continuation('b', '7');
  recorder.record('b', '', { finished: false, session: '7' }, 101);
  assert.equal(recorder.budget, null);
});

test('native Codex truncation is retained even below client output caps', async () => {
  const result = parseCodexExecOutput(
    'Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nfirst\n…123 tokens truncated…\nlast'
  );
  assert.equal(result.truncated, true);
  const recorder = new ComputationRecorder(await solveProfile());
  recorder.start('a', 'print lots', null, 0);
  recorder.record('a', result.output, result, 100);
  assert.equal(recorder.counters().truncatedOutputs, 1);
});

test('case-folding collisions are omitted before they can poison the immutable computation log', async () => {
  const root = await temporary(),
    scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch);
  for (const name of ['Makefile', 'makefile', 'ß.txt', 'ss.txt']) await fs.writeFile(path.join(scratch, name), name);
  // Case-insensitive filesystems may coalesce these writes before the inventory
  // sees them. Both groups must retain one file; only distinct directory entries
  // can be counted as collisions omitted by the client.
  const names = await fs.readdir(scratch);
  const retained = await retainScratch(scratch, path.join(root, 'evidence'), { maxFiles: 128, maxFileBytes: 100 });
  assert.deepEqual(
    retained.files.map((file) => file.path),
    ['Makefile', names.includes('ss.txt') ? 'ss.txt' : 'ß.txt']
  );
  assert.equal(retained.omittedFiles.unsafePath, names.length - 2);
  assert.equal(retained.producedFiles, names.length);
  assert.equal(retained.incomplete, false);
});

test('byte-named files and subtrees count toward scratch limits without lossy public paths', {
  skip: process.platform !== 'linux' && 'byte-named native scratch is Linux-only',
}, async () => {
  const root = await temporary();
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch);
  const raw = (bytes: number[]) => Buffer.concat([Buffer.from(scratch + '/'), Buffer.from(bytes)]);
  await fs.writeFile(raw([0xff]), 'x'.repeat(20));
  await fs.mkdir(raw([0xfe]));
  await fs.writeFile(Buffer.concat([raw([0xfe]), Buffer.from('/inside')]), 'y'.repeat(30));
  // A real replacement-character name must not alias either invalid byte name.
  await fs.writeFile(path.join(scratch, '\ufffd'), 'z');
  assert.deepEqual(await counted(observeScratch(scratch, { scratchBytes: 100, maxFiles: 128 })), {
    bytes: 51,
    files: 3,
    complete: true,
    bounded: false,
  });
  for (const limits of [
    { scratchBytes: 10, maxFiles: 128 },
    { scratchBytes: 100, maxFiles: 1 },
  ]) {
    const recorder = new ComputationRecorder(await solveProfile(limits));
    recorder.observe(await observeScratch(scratch, limits));
    assert.equal(recorder.budget, limits.maxFiles === 1 ? 'files' : 'scratch_bytes');
  }
  // Issue 28 B04: every byte-named entry is counted in totals, roots and types, but no lossy name becomes a
  // directory group or sample path.
  const named = (await observeScratch(scratch, { scratchBytes: 100, maxFiles: 128 })).diagnostics!;
  assert.deepEqual(
    [named.files, named.bytes, named.roots, named.types],
    [3, 51, [{ root: 'research', files: 3, bytes: 51 }], [{ type: 'regular', files: 3, bytes: 51 }]]
  );
  assert.deepEqual(named.directories, [{ root: 'research', path: null, files: 1, bytes: 1 }]);
  assert.deepEqual(named.samples, [{ root: 'research', path: '\ufffd', type: 'regular', bytes: 1 }]);
  const retained = await retainScratch(scratch, path.join(root, 'kept'), { maxFiles: 128, maxFileBytes: 100 });
  assert.equal(retained.scratchBytes, 51);
  assert.deepEqual(retained.diagnostics, named);
  assert.equal(retained.producedFiles, 3);
  assert.equal(retained.omittedFiles.unsafePath, 2);
  assert.equal(retained.files.length, 1);
  assert.equal(retained.files[0]!.path, '\ufffd');
  assert.equal(await fs.readFile(raw([0xff]), 'utf8'), 'x'.repeat(20));
});

test('recovery reports byte-named subtrees as retained local gaps instead of absent trees', {
  skip: process.platform !== 'linux' && 'fixture requires non-UTF-8 filenames',
}, async () => {
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  await store.initialize();
  const id = randomUUID();
  const directory = path.join(store.root, 'executions', id);
  const scratch = path.join(store.root, 'scratch', id);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  const child = Buffer.concat([Buffer.from(scratch + '/'), Buffer.from([0xff])]);
  await fs.mkdir(child);
  const file = Buffer.concat([child, Buffer.from('/research')]);
  await fs.writeFile(file, 'retained useful research');
  const uploads: Buffer[] = [];
  const transfer = {
    store,
    session: { entry: async () => ({ uploads: [] }) },
    upload: async (_task: string, _label: string, retained: any, purpose: string) => {
      assert.equal(purpose, 'private_input');
      uploads.push(await store.read(retained));
      return { id: randomUUID(), sha256: retained.sha256, byteLength: retained.byteLength };
    },
  } as any;
  const next = await researchNextFixtures('on');
  const prepared = { directory, request: { executionId: id, task: next.solving.tasks[0] } } as any;
  const authority = { kind: 'continuation_input', executionId: randomUUID(), dispatchId: randomUUID() } as const;
  assert.equal(await archiveUnknownComputation(transfer, prepared, authority, new AbortController().signal), true);
  const inventory = uploads
    .map((bytes) => JSON.parse(bytes.toString()))
    .find((value) => value.format === 'computation-recovery-v1');
  assert.equal(inventory.incomplete, true);
  assert.equal(inventory.omitted, 1);
  assert.deepEqual(inventory.files, []);
  assert.equal(await fs.readFile(file, 'utf8'), 'retained useful research');
});

test('unreadable entries preserve accessible files and make inventory gaps explicit', {
  skip: process.getuid?.() === 0,
}, async () => {
  const root = await temporary(),
    scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch);
  const closed = path.join(scratch, 'closed');
  const blocked = path.join(scratch, 'blocked.txt');
  await fs.mkdir(closed);
  await fs.writeFile(path.join(closed, 'hidden.txt'), 'hidden');
  await fs.writeFile(blocked, 'blocked');
  await fs.writeFile(path.join(scratch, 'useful.txt'), 'useful');
  await fs.chmod(closed, 0);
  await fs.chmod(blocked, 0);
  try {
    const retained = await retainScratch(scratch, path.join(root, 'evidence'), { maxFiles: 128, maxFileBytes: 100 });
    assert.deepEqual(
      retained.files.map((file) => file.path),
      ['useful.txt']
    );
    assert.equal(retained.omittedFiles.unsafePath, 2);
    assert.equal(retained.incomplete, true);
    assert.equal(retained.scratchBytes, null);
    assert.equal(retained.producedFiles, null);
  } finally {
    await fs.chmod(closed, 0o700);
    await fs.chmod(blocked, 0o600);
  }
});

test('withheld computation keeps the private record and every accessible file under idempotent labels', async () => {
  const recorder = new ComputationRecorder(await solveProfile(), ['private text']);
  recorder.start('a', 'echo private text', null, 0);
  const record = recorder.toRecord([{ path: 'result.txt', sha256: sha256('useful'), byteLength: 6 }], {
    unsafePath: 0,
    fileLimit: 0,
    sizeLimit: 0,
  });
  const evidence = { record, missing: false, files: [{ path: 'result.txt', bytes: Buffer.from('useful') }] };
  const uploads = new Map();
  const transfer = {
    store: { put: async (bytes: Buffer) => bytes },
    upload: async (_task: string, label: string, bytes: Buffer, purpose: string, authority: any) => {
      assert.equal(purpose, 'private_input');
      assert.equal((await authority()).kind, 'continuation_input');
      uploads.set(label, bytes);
    },
  };
  const prepared = {
    request: { executionId: randomUUID(), task: { id: randomUUID(), model: { provider: 'openai' } } },
  } as any;
  const authority = { kind: 'issued_dispatch', executionId: randomUUID(), dispatchId: randomUUID() } as const;
  for (let attempt = 0; attempt < 2; attempt++)
    await uploadPrivateComputation(transfer as any, prepared, evidence, authority, new AbortController().signal);
  assert.equal(uploads.size, 2);
  assert([...uploads.values()].some((bytes) => bytes.toString() === 'useful'));
  await assert.rejects(
    uploadComputationLog(transfer as any, prepared, evidence, authority, new AbortController().signal)
  );
});

test('several queued calls never turn frame latency into command runtime', async () => {
  for (const nativeDuration of [null, 70]) {
    const recorder = new ComputationRecorder(await solveProfile({ commandWallMs: 100 }));
    recorder.start('a', 'first queued command', null, 0);
    recorder.start('b', 'second queued command', null, 0);
    recorder.record('a', 'first', { finished: true, durationMs: nativeDuration }, 70);
    assert.equal(recorder.check(120), null);
    recorder.record('b', 'second', { finished: true, durationMs: nativeDuration }, 140);
    assert.equal(recorder.check(140), null);
    assert.equal(recorder.counters().maxCommandWallMs, nativeDuration);
    assert.equal(recorder.wallTimeEnforcement, nativeDuration === null ? 'unenforced' : 'observed');
  }
});

test('private record read admits the worst-case JSON expansion of bounded command output', async () => {
  const directory = await temporary();
  const recorder = new ComputationRecorder(await solveProfile());
  for (let i = 0; i < 64; i++) {
    recorder.start(String(i), 'binary output', null);
    recorder.record(String(i), '\0'.repeat(256 * 1024), { finished: true, durationMs: 1 });
  }
  const text = canonicalTransportJson(recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }));
  assert(Buffer.byteLength(text) > providerLimits.streamBytes);
  await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
  const evidence = await readComputationEvidence(directory, { recordSha256: sha256(text) });
  assert.equal(evidence!.record.commands.length, 64);
  assert.equal(evidence!.record.commands[63]!.output.length, 256 * 1024);
  assert.equal(evidence!.missing, false);
});

test('a produced file is not recorded as retained when its durable flush fails', async () => {
  const root = await temporary(),
    scratch = path.join(root, 'scratch'),
    destination = path.join(root, 'evidence');
  await fs.mkdir(scratch);
  await fs.writeFile(path.join(scratch, 'answer.txt'), 'retained answer');
  const originalOpen = filesystem.open;
  filesystem.open = async (...args: Parameters<typeof filesystem.open>) => {
    const handle = await originalOpen(...args);
    if (String(args[0]).startsWith(destination + path.sep) && args[1] === 'wx')
      handle.sync = async () => {
        throw new Error('synthetic durability failure');
      };
    return handle;
  };
  syncBuiltinESMExports();
  try {
    const result = await retainScratch(scratch, destination, { maxFiles: 128, maxFileBytes: 100 });
    assert.equal(result.incomplete, true);
    assert.deepEqual(result.files, []);
    assert.equal(result.scratchBytes, null);
    const record = new ComputationRecorder(await solveProfile()).toRecord(
      result.files,
      result.omittedFiles,
      result.incomplete
    );
    const text = canonicalTransportJson(record);
    await fs.mkdir(destination, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(destination, 'computation.json'), text, { mode: 0o600 });
    assert.equal((await readComputationEvidence(destination, { recordSha256: sha256(text) }))!.missing, true);
  } finally {
    filesystem.open = originalOpen;
    syncBuiltinESMExports();
  }
});

test('empty-file trees, deep trees and cancellation leave bounded explicit capture gaps', async () => {
  const root = await temporary(),
    scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch);
  for (let index = 0; index < 4100; index++) await fs.writeFile(path.join(scratch, String(index)), '');
  const retained = await retainScratch(scratch, path.join(root, 'retained'), { maxFiles: 2, maxFileBytes: 100 });
  assert.equal(retained.files.length, 2);
  assert.equal(retained.incomplete, true);
  assert.equal(retained.producedFiles, null);
  assert(retained.omittedFiles.unsafePath > 0);
  assert(retained.omittedFiles.fileLimit <= 4096);
  // Live monitoring stops at the first proven overrun: more non-directory entries than the limit.
  const live = await observeScratch(scratch, { scratchBytes: 100, maxFiles: 2 });
  assert.deepEqual(await counted(Promise.resolve(live)), { bytes: 0, files: 3, complete: false, bounded: false });
  const unbounded = await observeScratch(scratch, { scratchBytes: 100, maxFiles: 128 });
  assert.equal(unbounded.complete, false);
  assert.equal(unbounded.files, 129);
  const monitored = new ComputationRecorder(await solveProfile({ maxFiles: 2 }));
  monitored.observe(live);
  assert.equal(monitored.budget, 'files');
  const budget = new ComputationRecorder(await solveProfile({ maxFiles: 2 }));
  budget.finish(retained.scratchBytes, retained.producedFiles, {
    scratchBytes: retained.observedScratchBytes,
    producedFiles: retained.observedProducedFiles,
  });
  assert.equal(budget.budget, 'files');
  assert(budget.counters().producedFiles! > 2);
  const disk = new ComputationRecorder(await solveProfile({ scratchBytes: 10 }));
  disk.scratch(20);
  disk.finish(null, null);
  assert.equal(disk.counters().scratchBytes, 20);
  assert.equal(disk.budget, 'scratch_bytes');

  const deepRoot = path.join(root, 'deep');
  let deep = deepRoot;
  for (let index = 0; index < 40; index++) deep = path.join(deep, 'd');
  await fs.mkdir(deep, { recursive: true });
  await fs.writeFile(path.join(deep, 'too-deep'), 'data');
  const depthLimited = await retainScratch(deepRoot, path.join(root, 'depth-retained'), {
    maxFiles: 2,
    maxFileBytes: 100,
  });
  assert.equal(depthLimited.incomplete, true);
  assert.equal(depthLimited.files.length, 0);
  assert.deepEqual(await counted(observeScratch(deepRoot, { scratchBytes: 100, maxFiles: 2 })), {
    bytes: 0,
    files: 0,
    complete: false,
    bounded: true,
  });

  const cancelled = AbortSignal.abort();
  const stopped = await retainScratch(
    scratch,
    path.join(root, 'cancelled'),
    { maxFiles: 2, maxFileBytes: 100 },
    cancelled
  );
  assert.equal(stopped.incomplete, true);
  assert.equal(stopped.files.length, 0);
  const aborted = await observeScratch(scratch, { scratchBytes: 100, maxFiles: 2 }, cancelled);
  assert.equal(aborted.complete, false);
  assert.equal(aborted.bounded, false);
});

test('scratch monitoring preserves a lower bound despite vanished or unreadable entries', async () => {
  const root = await temporary();
  for (const [name, text] of [
    ['vanished', 'gone'],
    ['blocked', ''],
    ['large', 'x'.repeat(20)],
  ])
    await fs.writeFile(path.join(root, name!), text!);
  const original = filesystem.lstat;
  let blocked = true;
  filesystem.lstat = (async (...args: Parameters<typeof filesystem.lstat>) => {
    if (String(args[0]).endsWith('/vanished')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    if (blocked && String(args[0]).endsWith('/blocked')) throw Object.assign(new Error('closed'), { code: 'EACCES' });
    return original(...args);
  }) as typeof filesystem.lstat;
  syncBuiltinESMExports();
  try {
    const limits = { scratchBytes: 10, maxFiles: 128 };
    assert.equal((await observeScratch(root, limits)).bytes, 20);
    const proven = new ComputationRecorder(await solveProfile(limits));
    proven.observe(await observeScratch(root, limits));
    assert.equal(proven.budget, 'scratch_bytes');
    assert.equal(proven.counters().scratchBytes, 20);
    const gap = await observeScratch(root, { ...limits, scratchBytes: 100 });
    assert.deepEqual(await counted(Promise.resolve(gap)), { bytes: 20, files: 1, complete: false, bounded: false });
    const unproven = new ComputationRecorder(await solveProfile({ scratchBytes: 100 }));
    unproven.observe(gap);
    assert.equal(unproven.counters().scratchBytes, null);
    assert.equal(unproven.budget, null);
    blocked = false;
    assert.deepEqual(await counted(observeScratch(root, { ...limits, scratchBytes: 100 })), {
      bytes: 20,
      files: 2,
      complete: true,
      bounded: false,
    });
  } finally {
    filesystem.lstat = original;
    syncBuiltinESMExports();
  }
});

test('a failed Codex continuation keeps the original command open for later exit and output', async () => {
  const recorder = new ComputationRecorder(await solveProfile());
  recorder.start('exec', 'work', '<scratch>');
  const start = parseCodexExecOutput('Wall time: 0.1 seconds\nProcess running with session ID 9\nOutput:\npart\n');
  recorder.record('exec', start.output, start);
  recorder.continueAs('9', 'exec');
  recorder.continuation('bad-poll', '9');
  const refused = parseCodexExecOutput('write_stdin failed: stdin is closed for this session\n', true);
  assert.equal(refused.finished, false);
  recorder.record('bad-poll', refused.output, refused);
  recorder.continuation('last-poll', '9');
  const done = parseCodexExecOutput('Wall time: 0.1 seconds\nProcess exited with code 1\nOutput:\nrest\n', true);
  recorder.record('last-poll', done.output, done);
  const saved = recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  assert.equal(saved.commands[0]!.output, 'part\nwrite_stdin failed: stdin is closed for this session\nrest\n');
  assert.equal(saved.commands[0]!.exitCode, 1);
  assert.equal(recorder.counters().failedCommands, 1);
});

for (const kind of ['fifo', 'symlink', 'oversize', 'growing'] as const)
  test('changed computation file: ' + kind + ' is bounded and recoverable', {
    skip: process.platform !== 'linux' && 'filesystem replacement fixture uses Linux',
    timeout: 5000,
  }, async () => {
    const directory = await temporary();
    const location = path.join(directory, 'computation/files/result');
    await fs.mkdir(path.dirname(location), { recursive: true });
    const identity = { path: 'result', sha256: sha256('42'), byteLength: 2 };
    const recorder = new ComputationRecorder(await solveProfile());
    const text = canonicalTransportJson(recorder.toRecord([identity], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }));
    await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
    if (kind === 'fifo') execFileSync('mkfifo', [location]);
    else if (kind === 'symlink') {
      await fs.writeFile(path.join(directory, 'target'), '42');
      await fs.symlink(path.join(directory, 'target'), location);
    } else {
      await fs.writeFile(location, '42');
      if (kind === 'oversize') await fs.truncate(location, 8 * 1024 * 1024);
    }
    const originalOpen = filesystem.open;
    let bytesRequested = 0;
    if (kind === 'growing') {
      filesystem.open = async (...args: Parameters<typeof filesystem.open>) => {
        const handle = await originalOpen(...args);
        if (args[0] === location) {
          const originalStat = handle.stat.bind(handle);
          handle.stat = (async (...args: any[]) => {
            const before = await (originalStat as any)(...args);
            await fs.appendFile(location, 'x'.repeat(1024 * 1024));
            return before;
          }) as typeof handle.stat;
          const originalRead = handle.read.bind(handle);
          handle.read = (async (...args: any[]) => {
            bytesRequested += args[2];
            return (originalRead as any)(...args);
          }) as typeof handle.read;
        }
        return handle;
      };
      syncBuiltinESMExports();
    }
    try {
      const binding = { recordSha256: sha256(text) };
      const missing = (await readComputationEvidence(directory, binding))!;
      assert.equal(missing.missing, true);
      assert.deepEqual(missing.files, []);
      if (kind === 'growing') assert.equal(bytesRequested, 3);
      const recovered = (await readComputationEvidence(directory, binding, async (wanted) => {
        assert.equal(wanted.sha256, identity.sha256);
        return Buffer.from('42');
      }))!;
      assert.equal(recovered.missing, false);
      assert.equal(recovered.files[0]!.bytes.toString(), '42');
    } finally {
      filesystem.open = originalOpen;
      syncBuiltinESMExports();
    }
  });

test('corrupt cached computation bytes remain intact and become a gap after remote recovery is attempted', async () => {
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  const retained = await store.put(Buffer.from('42'));
  await fs.writeFile(path.join(store.root, retained.file), '43');
  const artifact = { id: randomUUID(), sha256: retained.sha256, byteLength: retained.byteLength };
  let attempts = 0;
  const transfer = {
    store,
    session: { entry: async () => ({ uploads: [{ artifact, finalized: true }] }) },
    download: async () => {
      attempts++;
      throw new JournalError('corrupt');
    },
  } as any;
  assert.equal(await recoverComputationBytes(transfer, retained, new AbortController().signal), null);
  assert.equal(attempts, 1);
  assert.equal(await fs.readFile(path.join(store.root, retained.file), 'utf8'), '43');
  transfer.download = async () => {
    throw new Error('synthetic connection failure');
  };
  await assert.rejects(recoverComputationBytes(transfer, retained, new AbortController().signal), /connection failure/);
});

test('private solve components are detected independently using UTF-8 byte offsets', async () => {
  const next = await researchNextFixtures('on');
  const parts = ['Ω harness', '能力', 'Private seed only', 'Private prepared prompt only', 'Private context only'];
  const system = parts.join('\n\n');
  const task = structuredClone(next.solving.tasks[0]!) as any;
  let offset = 0;
  task.solveInput.components = task.solveInput.components.map((component: any, index: number) => {
    const text = parts[index]!;
    const value = { ...component, offset, byteLength: Buffer.byteLength(text), sha256: sha256(text) };
    offset += value.byteLength + 2;
    return value;
  });
  const texts = privateInputTexts({ executionId: randomUUID(), task, system, user: 'User context' });
  for (const part of parts) {
    assert(texts.includes(part));
    assert(containsEncodedText(JSON.stringify({ file: part }), texts));
    assert(!part.includes(system));
  }
});

test('a private computation record cached before upload registration recovers by digest alone', async () => {
  const directory = await temporary();
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  const recorder = new ComputationRecorder(await solveProfile());
  const bytes = Buffer.from(
    canonicalTransportJson(recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }))
  );
  await store.put(bytes);
  const transfer = { store, session: { entry: async () => ({ uploads: [] }) } } as any;
  const evidence = await readComputationEvidence(directory, { recordSha256: sha256(bytes) }, (identity) =>
    recoverComputationBytes(transfer, identity, new AbortController().signal)
  );
  assert.equal(evidence!.missing, false);
  assert.deepEqual(evidence!.record.commands, []);
});

test('runtime public paths conceal uid and encoded host cwd while private paths remain exact', async () => {
  const privatePath = 'runtime/claude-1234/-home-private-user-state-scratch-execution/session/tasks/1.output';
  const record = new ComputationRecorder(await solveProfile()).toRecord(
    [{ path: privatePath, sha256: sha256('kept'), byteLength: 4 }],
    { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }
  );
  let log: any;
  const transfer = {
    store: { put: async (bytes: Buffer) => ({ bytes, sha256: sha256(bytes), byteLength: bytes.length }) },
    upload: async (_task: string, label: string, retained: any) => {
      if (label.endsWith(':log')) log = JSON.parse(retained.bytes.toString());
      return { id: randomUUID(), sha256: retained.sha256, byteLength: retained.byteLength };
    },
  } as any;
  await uploadComputationLog(
    transfer,
    { request: { executionId: randomUUID(), task: { id: randomUUID(), model: { provider: 'anthropic' } } } } as any,
    { record, files: [{ path: privatePath, bytes: Buffer.from('kept') }], missing: false },
    { kind: 'issued_dispatch', executionId: randomUUID(), dispatchId: randomUUID() },
    new AbortController().signal
  );
  assert.equal(log.files[0].path, 'runtime/file-001');
  assert(!JSON.stringify(log).includes('private-user'));
  assert(!JSON.stringify(log).includes('1234'));
  assert.equal(record.files[0]!.path, privatePath);
});

for (const damaged of ['command', 'file', 'record', 'log'])
  test('readable computation originals survive a corrupt ' + damaged + ' upload cache', async () => {
    const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
    const recorder = new ComputationRecorder(await solveProfile());
    recorder.start('call', 'synthetic command', '<scratch>');
    recorder.record('call', 'command bytes', { finished: true, exitCode: 0, durationMs: 1 });
    const record = recorder.toRecord([{ path: 'file.txt', sha256: sha256('file bytes'), byteLength: 10 }], {
      unsafePath: 0,
      fileLimit: 0,
      sizeLimit: 0,
    });
    const evidence = { record, files: [{ path: 'file.txt', bytes: Buffer.from('file bytes') }], missing: false };
    const uploads = new Map<string, { ref: any; bytes: Buffer }>();
    const transfer = {
      store,
      upload: async (_task: string, label: string, retained: any) => {
        const bytes = await store.read(retained);
        if (!uploads.has(label))
          uploads.set(label, { bytes, ref: { id: randomUUID(), sha256: retained.sha256, byteLength: bytes.length } });
        return uploads.get(label)!.ref;
      },
    } as any;
    const prepared = {
      request: { executionId: randomUUID(), task: { id: randomUUID(), model: { provider: 'openai' } } },
    } as any;
    const authority = { kind: 'issued_dispatch', executionId: randomUUID(), dispatchId: randomUUID() } as const;
    const signal = new AbortController().signal;
    let bytes: Buffer = Buffer.from(
      damaged === 'command' ? 'command bytes' : damaged === 'file' ? 'file bytes' : canonicalTransportJson(record)
    );
    if (damaged === 'log') {
      assert(await uploadComputationLog(transfer, prepared, evidence, authority, signal));
      bytes = [...uploads.entries()].find(([label]) => label.endsWith(':log'))![1].bytes;
    }
    const cached = await store.put(bytes);
    const cachePath = path.join(store.root, cached.file);
    await fs.writeFile(cachePath, 'corrupt');
    if (damaged === 'record')
      assert.equal(await uploadPrivateComputation(transfer, prepared, evidence, authority, signal), true);
    else assert.equal(await uploadComputationLog(transfer, prepared, evidence, authority, signal), null);
    // Continue independent archival, including an inline command output whose separate cache is corrupt.
    assert.equal(
      await uploadPrivateComputation(transfer, prepared, evidence, authority, signal),
      ['file', 'record'].includes(damaged)
    );
    assert(
      [...uploads.values()].some(
        (value) => value.bytes.toString().includes('file bytes') || value.bytes.toString().includes('command bytes')
      )
    );
    assert.equal(await fs.readFile(cachePath, 'utf8'), 'corrupt');
    transfer.upload = async () => {
      throw new JournalError('conflict');
    };
    await assert.rejects(uploadPrivateComputation(transfer, prepared, evidence, authority, signal), {
      reason: 'conflict',
    });
  });

test('produced-file publication links settle before bound and receiptless recovery', {
  skip: process.platform !== 'linux' && process.platform !== 'darwin' && 'requires directory handle paths',
}, async () => {
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  await store.initialize();
  const id = randomUUID(),
    directory = path.join(store.root, 'executions', id);
  const scratch = path.join(store.root, 'scratch', id),
    retained = path.join(directory, 'computation/files');
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(scratch, 'answer.txt'), 'complete evidence');
  const captured = await retainScratch(scratch, retained, { maxFiles: 128, maxFileBytes: 100 });
  const record = new ComputationRecorder(await solveProfile()).toRecord(captured.files, captured.omittedFiles);
  const text = canonicalTransportJson(record);
  await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
  const file = path.join(retained, 'answer.txt');
  const staged = path.join(retained, stagingPrefix('answer.txt') + randomUUID() + '.tmp');
  await fs.link(file, staged);
  const bound = await readComputationEvidence(directory, { recordSha256: sha256(text) });
  assert.equal(bound!.missing, false);
  assert.equal(bound!.files[0]!.bytes.toString(), 'complete evidence');
  await assert.rejects(fs.stat(staged), { code: 'ENOENT' });
  assert.equal((await fs.stat(file)).nlink, 1);
  await fs.link(file, staged);
  await fs.rm(path.join(directory, 'computation.json'));
  const partial = path.join(retained, stagingPrefix('unfinished.txt') + randomUUID() + '.tmp');
  await fs.writeFile(partial, 'partial evidence', { mode: 0o600 });
  const uploads = new Map<string, { bytes: Buffer; ref: any }>();
  const transfer = {
    store,
    session: { entry: async () => ({ uploads: [] }) },
    upload: async (_task: string, label: string, value: any, purpose: string) => {
      assert.equal(purpose, 'private_input');
      if (!uploads.has(label))
        uploads.set(label, {
          bytes: await store.read(value),
          ref: { id: randomUUID(), sha256: value.sha256, byteLength: value.byteLength },
        });
      return uploads.get(label)!.ref;
    },
  } as any;
  const prepared = {
    directory,
    request: { executionId: id, task: (await researchNextFixtures('on')).solving.tasks[0] },
  } as any;
  const authority = { kind: 'continuation_input', executionId: randomUUID(), dispatchId: randomUUID() } as const;
  assert.equal(
    await archiveUnknownComputation(transfer, prepared, authority, new AbortController().signal, true),
    false
  );
  assert([...uploads.values()].some((value) => value.bytes.toString() === 'complete evidence'));
  assert([...uploads.values()].some((value) => value.bytes.toString() === 'partial evidence'));
  await assert.rejects(fs.stat(staged), { code: 'ENOENT' });
  assert.equal(await fs.readFile(partial, 'utf8'), 'partial evidence');
  await assert.rejects(fs.stat(path.join(directory, 'outcome.json')), { code: 'ENOENT' });
  // An unrelated second link is not a publication crash and must not be removed or read.
  const outside = path.join(await temporary(), 'outside');
  await fs.writeFile(outside, 'unrelated hardlink');
  await fs.link(outside, path.join(retained, 'foreign.txt'));
  assert.equal(
    await archiveUnknownComputation(transfer, prepared, authority, new AbortController().signal, true),
    true
  );
  assert.equal((await fs.stat(outside)).nlink, 2);
  assert(![...uploads.values()].some((value) => value.bytes.toString() === 'unrelated hardlink'));
});

for (const torn of [false, true])
  test('unknown computation privately archives surviving scratch with torn record ' + torn, {
    skip: process.platform !== 'linux' && process.platform !== 'darwin' && 'requires directory handle paths',
  }, async () => {
    const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
    await store.initialize();
    const id = randomUUID();
    const directory = path.join(store.root, 'executions', id);
    const scratch = path.join(store.root, 'scratch', id);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(scratch, 'checkpoint.txt'), 'partial proof');
    await fs.writeFile(
      path.join(directory, 'sandbox.json'),
      JSON.stringify({ executionId: id, scratch, runtime: null }),
      { mode: 0o600 }
    );
    if (torn) await fs.writeFile(path.join(directory, 'computation.json'), '{', { mode: 0o600 });
    const uploads = new Map<string, { bytes: Buffer; ref: any }>();
    const transfer = {
      store,
      session: { entry: async () => ({ uploads: [] }) },
      upload: async (_task: string, label: string, retained: any, purpose: string) => {
        assert.equal(purpose, 'private_input');
        const bytes = await store.read(retained);
        if (uploads.has(label)) assert.deepEqual(uploads.get(label)!.bytes, bytes);
        else
          uploads.set(label, {
            bytes,
            ref: { id: randomUUID(), sha256: retained.sha256, byteLength: retained.byteLength },
          });
        return uploads.get(label)!.ref;
      },
    } as any;
    const next = await researchNextFixtures('on');
    const prepared = { directory, request: { executionId: id, task: next.solving.tasks[0] } } as any;
    const authority = { kind: 'continuation_input', executionId: randomUUID(), dispatchId: randomUUID() } as const;
    const signal = new AbortController().signal;
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal), torn);
      assert.equal(uploads.size, torn ? 3 : 2);
    }
    assert([...uploads.values()].some((value) => value.bytes.toString() === 'partial proof'));
    if (torn) {
      assert([...uploads.values()].some((value) => value.bytes.toString() === '{'));
      assert.equal(await fs.readFile(path.join(directory, 'computation.json'), 'utf8'), '{');
    } else {
      const otherRecord = new ComputationRecorder(await solveProfile()).toRecord([], {
        unsafePath: 0,
        fileLimit: 0,
        sizeLimit: 0,
      });
      await fs.writeFile(path.join(directory, 'computation.json'), canonicalTransportJson(otherRecord), {
        mode: 0o600,
      });
      await fs.writeFile(path.join(scratch, 'after-record.txt'), 'survivor absent from changed record');
      assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal, true), true);
      assert([...uploads.values()].some((value) => value.bytes.toString() === 'survivor absent from changed record'));
      await fs.rm(path.join(directory, 'computation.json'));
    }
    await assert.rejects(fs.stat(path.join(directory, 'outcome.json')), { code: 'ENOENT' });
    // A live command swapping a child directory for a symlink cannot redirect descriptor traversal.
    await fs.mkdir(path.join(scratch, 'child'));
    await fs.writeFile(path.join(scratch, 'child', 'original'), 'child data');
    const outside = await temporary();
    await fs.writeFile(path.join(outside, 'secret'), 'OUTSIDE-MARKER');
    const originalOpen = filesystem.open;
    let swapped = false;
    filesystem.open = async (...args: Parameters<typeof filesystem.open>) => {
      if (!swapped && String(args[0]).endsWith('/child')) {
        swapped = true;
        await fs.rename(path.join(scratch, 'child'), path.join(scratch, 'old-child'));
        await fs.symlink(outside, path.join(scratch, 'child'));
      }
      return originalOpen(...args);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal), true);
    } finally {
      filesystem.open = originalOpen;
      syncBuiltinESMExports();
    }
    assert(swapped);
    assert(![...uploads.values()].some((value) => value.bytes.includes('OUTSIDE-MARKER')));
    let deep = path.join(scratch, 'deep');
    for (let index = 0; index < 40; index++) deep = path.join(deep, 'd');
    await fs.mkdir(deep, { recursive: true });
    await fs.writeFile(path.join(deep, 'data'), 'DEEP-MARKER');
    assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal), true);
    assert(![...uploads.values()].some((value) => value.bytes.includes('DEEP-MARKER')));
    const inventories = [...uploads.entries()].filter(([label]) => label.includes(':inventory:'));
    assert(JSON.parse(inventories.at(-1)![1].bytes.toString()).omitted > 0);
    transfer.upload = async () => {
      throw new ServiceError('INVALID_RESPONSE');
    };
    await assert.rejects(archiveUnknownComputation(transfer, prepared, authority, signal), ServiceError);
  });

test('public computation protects scratch ancestors outside HOME and bounds deep protection maps', async () => {
  const scratch = '/srv/private-state/coldharvest/evidence/account-id/invocation-id/scratch/execution-id';
  const toolRoot = '/vol/private-data/researcher/lean-toolchains/pinned';
  const paths = await sandboxHostPaths({ scratch, verificationToolchain: { directory: toolRoot } }, ['/home/owner']);
  const recorder = new ComputationRecorder(await solveProfile());
  recorder.protect(paths);
  const parent = path.dirname(scratch);
  const invocation = path.dirname(parent);
  const output = `${parent}\n${invocation}/executions\n${path.dirname(invocation)}\n${toolRoot}/lean/bin\n`;
  recorder.start('a', 'dirname "$PWD"', '<scratch>');
  recorder.record('a', output, { finished: true, exitCode: 0 });
  const record = recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  const shown = publicComputation({ record, files: [], missing: false })!;
  assert(shown);
  assert.equal(shown.commands[0]!.output.toString(), '@\n@/executions\n@\n@/lean/bin\n');
  assert.equal(record.commands[0]!.output, output);
  const encoded = scratch.replace('account-id', '\\u0061ccount-id');
  assert.equal(
    publicComputation({ record, files: [{ path: 'encoded.json', bytes: Buffer.from(encoded) }], missing: false }),
    null
  );
  const deep = await sandboxHostPaths(
    { scratch: '/' + Array.from({ length: 150 }, (_, i) => 'dir' + i).join('/') },
    []
  );
  const bounded = new ComputationRecorder(await solveProfile());
  bounded.protect(deep);
  bounded.start('a', 'pwd', '<scratch>');
  const privateRecord = bounded.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 });
  assert.equal(privateRecord.encodedHostPath, true);
  assert.equal(publicComputation({ record: privateRecord, files: [], missing: false }), null);
});

test('public computation derivatives tokenize host paths and withhold encodings they cannot cover', async () => {
  const root = await temporary();
  const real = path.join(root, 'real-home');
  await fs.mkdir(path.join(real, 'state', 'scratch', 'exec-1'), { recursive: true });
  await fs.symlink(real, path.join(root, 'home'));
  const scratch = path.join(root, 'home', 'state', 'scratch', 'exec-1');
  const runtime = path.join(root, 'rt', 'r-exec-1');
  const paths = await sandboxHostPaths({ scratch, runtime }, [path.join(root, 'home'), undefined]);
  const codexPaths = await sandboxHostPaths({ scratch, runtimeRoot: path.dirname(runtime) }, []);
  assert(codexPaths.some((entry) => entry.token === '<runtime-root>' && entry.value === path.dirname(runtime)));
  const resolved = path.join(real, 'state', 'scratch', 'exec-1');
  assert.deepEqual(
    paths
      .filter((entry) => entry.token === '<scratch>')
      .map((entry) => entry.value)
      .sort(),
    [scratch, resolved].sort()
  );
  assert(
    paths.some((entry) => entry.token === '<scratch-name>' && entry.value === resolved.replace(/[^a-zA-Z0-9]/g, '-'))
  );
  // Longest first: a home prefix never splits the scratch path it contains.
  for (let index = 1; index < paths.length; index++)
    assert(Buffer.byteLength(paths[index - 1]!.value) >= Buffer.byteLength(paths[index]!.value));
  const recorder = new ComputationRecorder(await solveProfile({ commandOutputBytes: 1024 }));
  recorder.protect(paths);
  const command = `cd ${scratch} && python3 ${resolved}/a.py`;
  recorder.start('a', command, '<scratch>');
  // Output truncated at 1,024 bytes inside a host path: the partial tail cannot reveal the remainder.
  const output = `${'x'.repeat(1024 - 20)}${scratch}/a.py done`;
  recorder.record('a', output, { exitCode: 0, durationMs: 1, finished: true });
  recorder.start('b', 'cat log', '<scratch>');
  recorder.record('b', `${runtime}/claude-1/${resolved.replace(/[^a-zA-Z0-9]/g, '-')}/tasks/1.output\n`, {
    exitCode: 0,
    durationMs: 1,
    finished: true,
  });
  const record = recorder.toRecord([{ path: 'a.py', sha256: sha256(`open("${scratch}/x")`), byteLength: 0 }], {
    unsafePath: 0,
    fileLimit: 0,
    sizeLimit: 0,
  });
  const files = [{ path: 'a.py', bytes: Buffer.from(`open("${scratch}/x")`) }];
  const evidence = { record, files, missing: false };
  // The private record keeps the exact original command; its public form has its own length and digest.
  assert.equal(record.commands[0]!.command, command);
  assert.equal(record.commands[0]!.shown!.command, 'cd <scratch> && python3 <scratch>/a.py');
  const shown = publicComputation(evidence)!;
  assert.equal(shown.commands[0]!.command, 'cd <scratch> && python3 <scratch>/a.py');
  assert.equal(shown.commands[0]!.commandSha256, sha256('cd <scratch> && python3 <scratch>/a.py'));
  assert.equal(record.commands[0]!.truncated, true);
  assert.equal(shown.commands[0]!.output.toString(), 'x'.repeat(1004));
  assert.equal(shown.commands[1]!.output.toString(), '<runtime>/claude-1/<scratch-name>/tasks/1.output\n');
  // Produced files keep their exact length: the token is padded with separators naming the same path.
  assert.equal(shown.files[0]!.bytes.toString(), `open("<scratch>${'/'.repeat(Buffer.byteLength(scratch) - 9)}/x")`);
  assert.equal(shown.files[0]!.bytes.length, files[0]!.bytes.length);
  for (const text of [
    ...shown.commands.flatMap((c) => [c.command, c.output.toString()]),
    shown.files[0]!.bytes.toString(),
  ])
    assert(!text.includes(root), text);
  // Length-prefixed binary evidence stays structurally valid after redaction.
  const { serialize, deserialize } = await import('node:v8');
  const binary = publicComputation({
    ...evidence,
    files: [{ path: 'state.bin', bytes: serialize({ workdir: scratch, answer: 42 }) }],
  })!;
  const restored = deserialize(binary.files[0]!.bytes);
  assert.equal(restored.answer, 42);
  assert.match(restored.workdir, /^<scratch>\/+$/);
  // Provider truncation markers keep a head and tail: neither may carry a fragment of a host path.
  const marked = new ComputationRecorder(await solveProfile());
  marked.protect(paths);
  marked.start('c', 'find .', '<scratch>');
  marked.record(
    'c',
    `head ${scratch.slice(0, 30)}\u202612 tokens truncated\u2026${scratch.slice(30)}/x.py tail ` +
      `${resolved.slice(0, 25)}... [120 characters truncated] ...${resolved.slice(25)}/y.py end`,
    { exitCode: 0, durationMs: 1, finished: true, truncated: true }
  );
  const markedShown = publicComputation({
    record: marked.toRecord([], record.omittedFiles),
    files: [],
    missing: false,
  })!;
  assert.equal(
    markedShown.commands[0]!.output.toString(),
    'head \u202612 tokens truncated\u2026/x.py tail ... [120 characters truncated] .../y.py end'
  );
  // A cwd or produced-file path naming a host spelling has no public form: unavailable or aliased.
  const encoded = resolved.replace(/[^a-zA-Z0-9]/g, '-');
  const metadata = new ComputationRecorder(await solveProfile());
  metadata.protect(paths);
  metadata.start('d', 'ls', `<scratch>/${encoded}`);
  metadata.record('d', 'ok', { exitCode: 0, durationMs: 1, finished: true });
  const named = publicComputation(
    {
      record: metadata.toRecord([], record.omittedFiles),
      files: [
        { path: `scratch/.claude/projects/${encoded}/x.json`, bytes: Buffer.from('{}') },
        { path: 'scratch/file-001', bytes: Buffer.from('model file') },
        { path: 'runtime/claude-1/spool', bytes: Buffer.from('spool') },
      ],
      missing: false,
    },
    'anthropic'
  )!;
  assert.equal(named.commands[0]!.cwd, null);
  assert.deepEqual(
    named.files.map((file) => file.shownPath),
    ['scratch/file-001-2', 'scratch/file-001', 'runtime/file-003']
  );
  assert.deepEqual(
    named.files.map((file) => file.path),
    [`scratch/.claude/projects/${encoded}/x.json`, 'scratch/file-001', 'runtime/claude-1/spool']
  );
  assert(paths.some((entry) => entry.token === '<runtime-root>' && entry.value === path.dirname(runtime)));
  // A JSON-escaped host path has no exact spelling to replace: the whole public log is withheld.
  const escaped = {
    ...evidence,
    files: [{ path: 'a.json', bytes: Buffer.from(JSON.stringify(scratch).replaceAll('/', '\\/')) }],
  };
  assert.equal(publicComputation(escaped), null);
  // A record without its host-path list cannot be published at all.
  const { hostPaths: _paths, ...legacy } = record;
  assert.equal(publicComputation({ ...evidence, record: legacy }), null);
});

test('a lost retained copy is recovered only from its hash-bound original', {
  skip: process.platform !== 'linux' && process.platform !== 'darwin' && 'requires directory handle paths',
}, async () => {
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  await store.initialize();
  for (const provider of ['openai', 'anthropic'] as const) {
    const id = randomUUID();
    const directory = path.join(store.root, 'executions', id);
    const scratch = path.join(store.root, 'scratch', id);
    await fs.mkdir(path.join(scratch, 'out'), { recursive: true, mode: 0o700 });
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const runtime = provider === 'anthropic' ? path.join(sandboxRuntimeRoot(), `r-${id.slice(0, 8)}-gone`) : null;
    await fs.writeFile(path.join(directory, 'sandbox.json'), JSON.stringify({ executionId: id, scratch, runtime }), {
      mode: 0o600,
    });
    await fs.writeFile(path.join(scratch, 'out', 'answer.txt'), '42');
    const files = [
      {
        path: provider === 'openai' ? 'out/answer.txt' : 'scratch/out/answer.txt',
        sha256: sha256('42'),
        byteLength: 2,
      },
    ];
    if (runtime) {
      // A retired runtime copy is the original once the live runtime is removed.
      await fs.mkdir(path.join(directory, 'runtime', 'claude-1'), { recursive: true });
      await fs.writeFile(path.join(directory, 'runtime', 'claude-1', 'spool.txt'), 'spool');
      files.push({ path: 'runtime/claude-1/spool.txt', sha256: sha256('spool'), byteLength: 5 });
    }
    const record = new ComputationRecorder(await solveProfile()).toRecord(files, {
      unsafePath: 0,
      fileLimit: 0,
      sizeLimit: 0,
    });
    const text = canonicalTransportJson(record);
    await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
    const task = structuredClone((await researchNextFixtures('on')).solving.tasks[0]!) as any;
    task.model.provider = provider;
    const prepared = { directory, request: { executionId: id, task } } as any;
    const read = () =>
      readComputationEvidence(directory, { recordSha256: sha256(text) }, async (identity) =>
        identity.path !== undefined && identity.byteLength !== undefined
          ? readOriginalComputationFile(prepared, identity as any)
          : null
      );
    const recovered = (await read())!;
    assert.equal(recovered.missing, false);
    assert.deepEqual(
      recovered.files.map((file) => file.bytes.toString()),
      runtime ? ['42', 'spool'] : ['42']
    );
    // A changed original or a directory swapped for a link is not the bound file.
    await fs.writeFile(path.join(scratch, 'out', 'answer.txt'), '43');
    assert.equal((await read())!.missing, true);
    const elsewhere = await temporary();
    await fs.writeFile(path.join(elsewhere, 'answer.txt'), '42');
    await fs.rm(path.join(scratch, 'out'), { recursive: true });
    await fs.symlink(elsewhere, path.join(scratch, 'out'));
    assert.equal((await read())!.missing, true);
  }
});

test('receiptless recovery charges a copy and its original once, and archives staged records', {
  skip: process.platform !== 'linux' && process.platform !== 'darwin' && 'requires directory handle paths',
}, async (t) => {
  const store = new EvidenceStore(await temporary(), randomUUID(), randomUUID());
  await store.initialize();
  const id = randomUUID();
  const directory = path.join(store.root, 'executions', id);
  const scratch = path.join(store.root, 'scratch', id);
  await fs.mkdir(path.join(directory, 'computation', 'files'), { recursive: true, mode: 0o700 });
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(directory, 'sandbox.json'),
    JSON.stringify({ executionId: id, scratch, runtime: null }),
    {
      mode: 0o600,
    }
  );
  await fs.writeFile(path.join(directory, 'computation', 'files', 'a.txt'), 'alpha');
  await fs.writeFile(path.join(scratch, 'a.txt'), 'alpha');
  await fs.writeFile(path.join(scratch, 'b.txt'), 'beta');
  const uploads = new Map<string, { bytes: Buffer; ref: any }>();
  const transfer = {
    store,
    session: { entry: async () => ({ uploads: [] }) },
    upload: async (_task: string, label: string, retained: any, purpose: string) => {
      assert.equal(purpose, 'private_input');
      if (!uploads.has(label))
        uploads.set(label, {
          bytes: await store.read(retained),
          ref: { id: randomUUID(), sha256: retained.sha256, byteLength: retained.byteLength },
        });
      return uploads.get(label)!.ref;
    },
  } as any;
  const task = structuredClone((await researchNextFixtures('on')).solving.tasks[0]!) as any;
  task.model.provider = 'openai';
  task.profile.computation.limits.maxFiles = 2;
  const prepared = { directory, request: { executionId: id, task } } as any;
  const authority = { kind: 'continuation_input', executionId: randomUUID(), dispatchId: randomUUID() } as const;
  const signal = new AbortController().signal;
  const inventory = () =>
    JSON.parse(
      [...uploads.entries()]
        .filter(([label]) => label.includes(':inventory:'))
        .at(-1)![1]
        .bytes.toString()
    );
  for (let attempt = 0; attempt < 2; attempt++) {
    // Two produced files fit maxFiles 2, although three copies exist.
    assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal), false);
    const listed = inventory();
    assert.deepEqual(
      listed.files.map((file: any) => file.path),
      ['retained/a.txt', 'scratch/a.txt', 'scratch/b.txt']
    );
    assert.deepEqual(listed.files[0].artifact, listed.files[1].artifact);
    assert.equal(listed.omitted, 0);
    assert.equal([...uploads.values()].filter((value) => value.bytes.toString() === 'alpha').length, 1);
    assert([...uploads.values()].some((value) => value.bytes.toString() === 'beta'));
  }
  if (process.platform === 'darwin') {
    const retainedRoot = await fs.stat(path.join(directory, 'computation', 'files'), { bigint: true });
    const anchor = `/.vol/${retainedRoot.dev}/${retainedRoot.ino}`;
    const stat = filesystem.stat;
    const stub = t.mock.method(filesystem, 'stat', (...args: Parameters<typeof stat>) => {
      if (args[0] === anchor) throw Object.assign(new Error('transient lookup'), { code: 'EIO' });
      return stat(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal), true);
      assert.deepEqual(
        inventory().files.map((file: { path: string }) => file.path),
        ['scratch/a.txt', 'scratch/b.txt']
      );
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
  }
  // A different version of the same logical path is a distinct file and is charged.
  await fs.writeFile(path.join(scratch, 'a.txt'), 'alpha, edited after capture');
  assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal), true);
  assert.equal(inventory().omitted, 1);
  // A crash before publication linked the record leaves only its staging name: archive those bytes.
  await fs.writeFile(path.join(scratch, 'a.txt'), 'alpha');
  const staged = path.join(directory, stagingPrefix('computation.json') + randomUUID() + '.tmp');
  await fs.writeFile(staged, '{"format":"coldharvest-computation-record-v1","commands":[', { mode: 0o600 });
  assert.equal(await archiveUnknownComputation(transfer, prepared, authority, signal), true);
  assert(
    [...uploads.entries()].some(
      ([label, value]) => label.includes(':recovery:record:') && value.bytes.toString().startsWith('{"format"')
    )
  );
  assert.equal(await fs.readFile(staged, 'utf8'), '{"format":"coldharvest-computation-record-v1","commands":[');
  await assert.rejects(fs.stat(path.join(directory, 'computation.json')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(directory, 'outcome.json')), { code: 'ENOENT' });
});

test('a cache write that can clear propagates; only a damaged immutable entry is a computation gap', async () => {
  const { cacheComputation } = await import('../src/workflow/computation-evidence.ts');
  for (const [reason, gap] of [
    ['storage', false],
    ['corrupt', true],
    ['unsafe', true],
  ] as const) {
    const transfer = {
      store: {
        put: async () => {
          throw new JournalError(reason);
        },
      },
    } as any;
    if (gap) assert.equal(await cacheComputation(transfer, Buffer.from('x')), null);
    else await assert.rejects(cacheComputation(transfer, Buffer.from('x')), { reason });
  }
});

test('live over-limit observations remain the reported measure after a smaller final capture', async () => {
  for (const order of ['bytes', 'files'] as const) {
    const recorder = new ComputationRecorder(await solveProfile({ scratchBytes: 10, maxFiles: 2 }));
    recorder.observe(
      order === 'bytes'
        ? { bytes: 20, files: 1, complete: true, bounded: false }
        : { bytes: 0, files: 3, complete: false, bounded: false }
    );
    // Termination cleanup removed the files before the final inventory, which is complete and empty.
    recorder.finish(0, 0);
    const counters = recorder.counters();
    assert.equal(counters.budget, order === 'bytes' ? 'scratch_bytes' : 'files');
    assert.equal(counters.scratchBytes, order === 'bytes' ? 20 : 0);
    assert.equal(counters.producedFiles, order === 'bytes' ? 0 : 3);
    // An incomplete final inventory keeps the proven lower bounds as well.
    const incomplete = new ComputationRecorder(await solveProfile({ scratchBytes: 10, maxFiles: 2 }));
    incomplete.observe({ bytes: 20, files: 3, complete: false, bounded: false });
    incomplete.finish(null, null, { scratchBytes: 1, producedFiles: 1 });
    assert.equal(incomplete.counters().scratchBytes, 20);
    assert.equal(incomplete.counters().producedFiles, 3);
  }
});

test('escaped host-path fragments at truncation edges are dropped, not published', async () => {
  const home = [{ value: '/home/private-owner', token: '~' as const }];
  const capped = new ComputationRecorder(await solveProfile({ commandOutputBytes: 20 }));
  capped.protect(home);
  capped.start('a', 'cat state.json', '<scratch>');
  capped.record('a', '"\\/home\\/private-owner\\/state"', { exitCode: 0, durationMs: 1, finished: true });
  const marked = new ComputationRecorder(await solveProfile());
  marked.protect(home);
  marked.start('b', 'cat log.json', '<scratch>');
  marked.record('b', 'path "\\/home\\/priv\u202612 tokens truncated\u2026ate-owner\\/x" end', {
    exitCode: 0,
    durationMs: 1,
    finished: true,
    truncated: true,
  });
  const omitted = { unsafePath: 0, fileLimit: 0, sizeLimit: 0 };
  const capShown = publicComputation({ record: capped.toRecord([], omitted), files: [], missing: false })!;
  const markShown = publicComputation({ record: marked.toRecord([], omitted), files: [], missing: false })!;
  assert.equal(capShown.commands[0]!.output.toString(), '"');
  assert.equal(markShown.commands[0]!.output.toString(), 'path "\u202612 tokens truncated\u2026" end');
  for (const text of [capShown.commands[0]!.output.toString(), markShown.commands[0]!.output.toString()])
    assert(!/priv|owner/.test(text), text);
});

test('a transient read error on local computation evidence propagates instead of becoming a gap', async () => {
  const directory = await temporary();
  await fs.chmod(directory, 0o700);
  await fs.mkdir(path.join(directory, 'computation', 'files'), { recursive: true });
  await fs.writeFile(path.join(directory, 'computation', 'files', 'kept.txt'), 'kept');
  const record = new ComputationRecorder(await solveProfile()).toRecord(
    [{ path: 'kept.txt', sha256: sha256('kept'), byteLength: 4 }],
    { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }
  );
  const text = canonicalTransportJson(record);
  await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
  const binding = { recordSha256: sha256(text) };
  const originalOpen = filesystem.open;
  for (const name of ['computation.json', 'kept.txt']) {
    let failed = false;
    filesystem.open = (async (...args: Parameters<typeof filesystem.open>) => {
      if (!failed && String(args[0]).endsWith('/' + name)) {
        failed = true;
        throw Object.assign(new Error('synthetic descriptor exhaustion'), { code: 'EMFILE' });
      }
      return originalOpen(...args);
    }) as typeof filesystem.open;
    syncBuiltinESMExports();
    try {
      await assert.rejects(readComputationEvidence(directory, binding), { code: 'EMFILE' });
    } finally {
      filesystem.open = originalOpen;
      syncBuiltinESMExports();
    }
    assert(failed);
    const retried = (await readComputationEvidence(directory, binding))!;
    assert.equal(retried.missing, false);
    assert.equal(retried.files[0]!.bytes.toString(), 'kept');
  }
  // A missing retained file is still an explicit gap, not an exception.
  await fs.rm(path.join(directory, 'computation', 'files', 'kept.txt'));
  assert.equal((await readComputationEvidence(directory, binding))!.missing, true);
});

test('a command whose escaped host path crosses the retained prefix withholds the public log', async () => {
  const home = [{ value: '/home/private-owner', token: '~' as const }];
  const omitted = { unsafePath: 0, fileLimit: 0, sizeLimit: 0 };
  const escaped = new ComputationRecorder(await solveProfile());
  escaped.protect(home);
  // The escaped spelling starts 8 bytes before the 8 KiB cut, so only `\\/home\\/p` would be retained.
  escaped.start('a', 'x'.repeat(8192 - 8) + '\\/home\\/private-owner\\/state', '<scratch>');
  escaped.record('a', 'ok', { exitCode: 0, durationMs: 1, finished: true });
  const record = escaped.toRecord([], omitted);
  assert.equal(record.commands[0]!.commandTruncated, true);
  assert.equal(record.encodedHostPath, true);
  assert.equal(publicComputation({ record, files: [], missing: false }), null);
  // A literal spelling crossing the same cut is replaced in the complete text first and publishes.
  const literal = new ComputationRecorder(await solveProfile());
  literal.protect(home);
  literal.start('a', 'x'.repeat(8192 - 8) + '/home/private-owner/state', '<scratch>');
  literal.record('a', 'ok', { exitCode: 0, durationMs: 1, finished: true });
  const plain = literal.toRecord([], omitted);
  assert.equal(plain.encodedHostPath, undefined);
  const shown = publicComputation({ record: plain, files: [], missing: false })!;
  assert.equal(shown.commands[0]!.command, 'x'.repeat(8192 - 8) + '~/state');
  assert.equal(shown.commands[0]!.commandTruncated, false);
});

test('cache recovery retries transient read errors and reports only damage as a gap', async () => {
  const emfile = () => Object.assign(new Error('synthetic descriptor exhaustion'), { code: 'EMFILE' });
  const identity = { sha256: sha256('kept'), byteLength: 4 };
  const signal = new AbortController().signal;
  const recovery = (find: () => Promise<unknown>, download?: () => Promise<unknown>) =>
    ({
      store: { find, read: async () => Buffer.from('kept') },
      session: {
        entry: async () => ({
          uploads: download ? [{ artifact: { id: randomUUID(), ...identity }, finalized: true }] : [],
        }),
      },
      download,
    }) as any;
  await assert.rejects(
    recoverComputationBytes(
      recovery(async () => {
        throw emfile();
      }),
      identity,
      signal
    ),
    { code: 'EMFILE' }
  );
  const damaged = async () => {
    throw new JournalError('corrupt');
  };
  assert.equal(await recoverComputationBytes(recovery(damaged), identity, signal), null);
  // The verified download path distinguishes a damaged cache entry from storage that can clear.
  await assert.rejects(
    recoverComputationBytes(
      recovery(damaged, async () => {
        throw Object.assign(new Error('synthetic I/O error'), { code: 'EIO' });
      }),
      identity,
      signal
    ),
    { code: 'EIO' }
  );
  await assert.rejects(
    recoverComputationBytes(
      recovery(damaged, async () => {
        throw new JournalError('storage');
      }),
      identity,
      signal
    ),
    { reason: 'storage' }
  );
  assert.equal(await recoverComputationBytes(recovery(damaged, damaged), identity, signal), null);
});

test('unaccounted native commands keep proven budget overruns and mark the inventory incomplete', async () => {
  for (const kind of ['commands', 'command_wall_time'] as const) {
    const recorder = new ComputationRecorder(await solveProfile({ maxCommands: 1, commandWallMs: 1 }));
    recorder.start('first', 'synthetic command', null);
    if (kind === 'commands') recorder.start('second', 'another command', null);
    recorder.record('first', '42', {
      finished: true,
      exitCode: 0,
      durationMs: kind === 'command_wall_time' ? 2 : 0,
    });
    recorder.unaccounted();
    assert.equal(recorder.check(), kind);
    const counters = recorder.counters();
    const observed = kind === 'commands' ? counters.commands : counters.maxCommandWallMs;
    assert.equal(observed, 2);
    assert.equal(counters.failedCommands, null);
    assert.equal(counters.truncatedOutputs, null);
    assert.equal(counters.commandWallMs, null);
    assert.equal(recorder.toRecord([], { unsafePath: 0, fileLimit: 0, sizeLimit: 0 }).captureIncomplete, true);
  }
});
