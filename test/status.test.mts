import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { researchFixtures, researchNextFixtures, researchCompactFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { StatusBoard } from '../src/ui/status.ts';
import { SelectionUi } from '../src/ui/selection.ts';
import { ResearchUi } from '../src/ui/research.ts';
import { LocalUi } from '../src/ui/local.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { textCells } from '../src/text.ts';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UsageLedger } from '../src/providers/usage-ledger.ts';
import { buildUsageReport } from '../src/providers/usage-report.ts';
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const visible = (text: string) => text.replace(ANSI, '').replaceAll('\r', '');
function terminal(columns = 60, isTTY = true, rows = 80) {
  const writes: string[] = [];
  return { writes, stream: { columns, rows, isTTY, write: (text: string) => writes.push(text) } };
}
test('live redraw overwrites the region in one synchronized write and keeps the cursor hidden', () => {
  const { writes, stream } = terminal();
  const board = new StatusBoard(stream);
  board.openStep('Ranking candidates');
  const second = board.openStep('Checking inputs');
  try {
    board.resume();
    assert.equal(writes.length, 1);
    assert.match(writes[0]!, /^\x1b\[\?2026h\x1b\[\?25l/);
    board.resume();
    assert.equal(writes.length, 2);
    const frame = writes[1]!;
    assert.match(frame, /^\x1b\[\?2026h.*\x1b\[\?2026l$/s);
    assert.match(frame, /\r\x1b\[3A\x1b\[2K/);
    assert.doesNotMatch(frame, /\x1b\[(?:\?25h|J)/);
    board.closeStep(second);
    board.resume();
    assert.equal(writes.length, 3);
    assert.match(writes[2]!, /\x1b\[J\x1b\[\?2026l$/);
    assert.doesNotMatch(writes[2]!, /\x1b\[\?25h/);
    board.suspend();
    assert.equal(writes.length, 4);
    assert.match(writes[3]!, /\x1b\[\?25h$/);
  } finally {
    board.close();
  }
});

test('a long verification stage shows elapsed time while it is active and clears on completion', () => {
  let now = 0;
  const { writes, stream } = terminal();
  const board = new StatusBoard(stream, () => now);
  const id = board.openStep('Checking the proof…');
  now = 72_400;
  board.resume();
  assert.match(visible(writes.join('')), /Checking the proof… · 1m 12s/);
  board.suspend();
  board.closeStep(id);
  assert.equal(board.canRender(), false);
  board.close();
});

const shared = await researchFixtures();
const task = shared.workflow.tasks[0]!;
const identity = {
  executionId: 'private-execution',
  taskId: task.id,
  requestedModel: task.model.modelId,
  requestedEffort: task.model.effort,
  effectiveModel: task.model.modelId,
  effectiveEffort: 'high',
  sessionId: 'PRIVATE_SESSION',
  requestId: 'PRIVATE_REQUEST',
};
test('a failed lane freezes its elapsed time while the healthy lane keeps running', () => {
  const t = terminal(120);
  let now = 0;
  const board = new StatusBoard(t.stream, () => now);
  const failed = { ...task, model: { ...task.model, provider: 'openai' as const } };
  const healthy = { ...task, id: 'healthy', model: { ...task.model, provider: 'anthropic' as const } };
  try {
    board.task(failed);
    board.task(healthy);
    board.event(failed, { kind: 'activity', activity: 'retrieval', toolCalls: 0 });
    board.event(healthy, { kind: 'activity', activity: 'retrieval', toolCalls: 0 });
    now = 5000;
    board.interrupted(failed);
    now = 65000;
    board.resume();
    const output = visible(t.writes.at(-1)!);
    assert.match(output, /OpenAI: scouting \| needs recovery \| 5s/);
    assert.match(output, /Anthropic: scouting \| retrieving sources \| 1m 5s/);
  } finally {
    board.close();
  }
});
for (const isTTY of [false, true])
  test(`lane interruption updates the terminal presentation (TTY=${isTTY})`, async () => {
    const t = terminal(120, isTTY);
    const ui = new LocalUi({
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: { TERM: 'xterm' },
      stdout: t.stream,
      stderr: t.stream,
    });
    const view = new ResearchUi(ui);
    try {
      await view.task(task);
      await view.activity(task, { kind: 'activity', activity: 'retrieval', toolCalls: 0 });
      await view.laneInterrupted(task);
      assert.match(visible(t.writes.join('')), /needs recovery/);
      if (isTTY) {
        assert.match(visible(t.writes.at(-1)!), /needs recovery/);
        assert(!visible(t.writes.at(-1)!).includes('retrieving sources'));
      }
    } finally {
      await ui.close();
    }
  });
test('provider rows retain both participants, truthful identity, elapsed time and resize clearing', () => {
  const t = terminal();
  let now = 1000;
  const board = new StatusBoard(t.stream, () => now);
  try {
    board.plan([
      { ...task.model, provider: 'openai' },
      { ...task.model, provider: 'anthropic', modelId: '研究'.repeat(20) },
    ]);
    board.task(task);
    board.resume();
    assert.match(visible(t.writes.at(-1)!), /effective[\s│|]+unconfirmed/);
    now += 65000;
    board.event(task, { kind: 'identity', identity });
    board.received(task, {
      identity,
      state: 'returned',
      failure: null,
      research: {
        result: shared.outputs.find((value) => value.kind === 'scout')!,
        files: [{ path: 'private.txt', text: 'PRIVATE_RESEARCH' }],
      },
      observedTools: [],
      usage: null,
      directory: '/PRIVATE_DIRECTORY',
    });
    now += 65000;
    board.resume();
    const frame = visible(t.writes.at(-1)!);
    assert.match(frame, /OpenAI:/);
    assert.match(frame, /Anthropic:/);
    assert.match(frame, /1m 5s/);
    assert(frame.includes(task.model.modelId));
    assert(
      !/PRIVATE_SESSION|PRIVATE_REQUEST|private-execution|PRIVATE_RESEARCH|PRIVATE_DIRECTORY/.test(t.writes.join(''))
    );
    for (const line of frame.trimEnd().split('\n')) assert(textCells(line) < 60);
    const rows = frame
      .trimEnd()
      .split('\n')
      .reduce((sum, line) => sum + Math.ceil(textCells(line) / 20), 0);
    t.stream.columns = 20;
    t.writes.length = 0;
    board.suspend();
    assert.equal(t.writes[0], `\r\x1b[${rows}A\x1b[J\x1b[?25h`);
    board.resume();
    for (const line of visible(t.writes.at(-1)!).trimEnd().split('\n')) assert(textCells(line) < 20);
  } finally {
    board.close();
  }
  assert(t.writes.at(-1)!.endsWith('\x1b[?25h'));
});
test('status regions never exceed the viewport, including after height and width resize', () => {
  const t = terminal(20, true, 24);
  const board = new StatusBoard(t.stream);
  try {
    for (const provider of ['openai', 'anthropic'] as const)
      board.task({ ...task, model: { ...task.model, provider } });
    for (const direction of ['upload', 'download'] as const)
      board.transfer({ artifactId: 'synthetic', direction, bytes: 200, total: 500, complete: false });
    assert.equal(board.canRender(), false);
    board.resume();
    board.resume();
    assert.deepEqual(t.writes, [], 'unreachable rows must never enter scrollback');
    t.stream.rows = 80;
    board.resume();
    assert.match(t.writes.at(-1)!, /\x1b\[\?25l/);
    t.stream.rows = 8;
    t.stream.columns = 60;
    board.suspend();
    assert.match(t.writes.at(-1)!, /\x1b\[7A/);
    const previous = t.writes.length;
    board.resume();
    assert.equal(t.writes.length, previous, 'short split terminals fall back without repeated redraws');
    t.stream.rows = 40;
    board.resume();
    const frame = visible(t.writes.at(-1)!);
    assert(frame.trimEnd().split('\n').length < t.stream.rows);
    assert.match(frame, /OpenAI:/);
    assert.match(frame, /Anthropic:/);
  } finally {
    board.close();
  }
});
for (const isTTY of [false, true])
  test(`provider identity echoes stay private in status and received output (TTY=${isTTY})`, async () => {
    const t = terminal(60, isTTY);
    const ui = new LocalUi({
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: { TERM: 'xterm' },
      stdout: t.stream,
      stderr: t.stream,
    });
    const view = new ResearchUi(ui);
    const reported = {
      ...identity,
      effectiveModel: 'PRIVATE_MODEL_ECHO',
      effectiveEffort: 'PRIVATE_EFFORT_ECHO\nprivate prompt',
    };
    try {
      await view.task(task);
      await view.activity(task, { kind: 'identity', identity: reported });
      await view.received(task, {
        identity: reported,
        state: 'rejected_before_execution',
        failure: 'model_rollback',
        research: null,
        observedTools: [],
        usage: null,
        directory: '/PRIVATE_DIRECTORY',
      });
    } finally {
      await ui.close();
    }
    const output = visible(t.writes.join(''))
      .replace(/[│|]\s*/g, '')
      .replace(/\s+/g, ' ');
    assert(!/PRIVATE_|private prompt/.test(output));
    assert.match(output, /unrecognized \(private evidence\)/);
    assert.match(output, /different/);
    assert.equal(reported.effectiveEffort, 'PRIVATE_EFFORT_ECHO\nprivate prompt', 'private evidence is unchanged');
  });
test('file progress counts unique finalized/verified files and never equates all bytes with completion', () => {
  const t = terminal(100);
  const board = new StatusBoard(t.stream);
  try {
    const upload = { artifactId: 'private-id', direction: 'upload' as const, bytes: 50, total: 50, complete: false };
    assert.equal(board.transfer(upload), null);
    board.resume();
    assert.match(visible(t.writes.at(-1)!), /50\/50 known bytes acknowledged; 0\/1 artifacts finalized/);
    assert.match(board.transfer({ ...upload, complete: true })!, /1\/1 artifacts finalized/);
    assert.equal(board.transfer({ ...upload, complete: true }), null);
    board.transfer({ ...upload, artifactId: 'private-next', bytes: 10, complete: false });
    board.transfer({ ...upload, direction: 'download', complete: false });
    board.resume();
    const output = visible(t.writes.at(-1)!);
    assert.match(output, /60\/100 known bytes acknowledged; 1\/2 artifacts finalized/);
    assert.match(output, /50\/50 known bytes read; 0\/1 files verified/);
    assert(!/%|ETA|private-id|private-next|archive complete/i.test(output));
  } finally {
    board.close();
  }
});
test('one owner serializes concurrent output and progress inside requests without deadlock', async () => {
  const t = terminal(60, false);
  const ui = new LocalUi({
    invocationCwd: '/tmp',
    commandName: 'ch',
    version: 'test',
    profile: LOCAL_DEVELOPMENT,
    env: {},
    stdout: t.stream,
    stderr: t.stream,
  });
  try {
    await Promise.all([ui.line('first'), ui.line('second')]);
    await ui.request('transferring', 'finished', async () => {
      await ui.progress({ artifactId: 'secret', direction: 'upload', bytes: 7, total: 7, complete: false });
      await ui.line('durable finding');
      await ui.progress({ artifactId: 'secret', direction: 'upload', bytes: 7, total: 7, complete: true });
    });
    await ui.task(task);
    for (let i = 0; i < 10; i++) await ui.activity(task, { kind: 'activity', activity: 'retrieval', toolCalls: i });
    await ui.line('paragraph one\n\nparagraph two', 1000, true);
    await ui.line('untrusted\nspoof\x1b[31m');
  } finally {
    await ui.close();
  }
  const output = t.writes.join('');
  assert.equal(output.match(/ColdHarvest/g)?.length, 1);
  assert(output.indexOf('first') < output.indexOf('second'));
  assert(output.indexOf('durable finding') < output.indexOf('finished'));
  assert.equal(output.match(/— retrieving sources/g)?.length, 1);
  assert.match(output, /paragraph one\n\nparagraph two/);
  assert.match(output, /untrusted spoof/);
  assert(!output.includes('\x1b'));
  assert(!output.includes('secret'));
});
const hasScript = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
for (const mode of ['prompt', 'interrupt', 'ascii', 'short', 'abandon-no', 'abandon-yes', 'abandon-cancel'] as const)
  test(`live status real PTY: ${mode}`, {
    timeout: 15000,
    skip: !hasScript && 'needs util-linux script',
  }, async () => {
    const helper = fileURLToPath(new URL('./helpers/status-terminal.mts', import.meta.url));
    const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const child = spawn(
      'script',
      [
        '-qefc',
        `stty cols ${mode === 'short' ? 20 : 60} rows ${mode === 'short' ? 8 : 40}; exec ${quote(process.execPath)} ${quote(helper)} ${mode}`,
        '/dev/null',
      ],
      {
        env: { ...process.env, CI: '', TERM: mode === 'ascii' ? 'linux' : 'xterm', NO_COLOR: '1', FORCE_COLOR: '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    let text = '',
      sent = false,
      waitingTranscript = '';
    let inputTimer: NodeJS.Timeout | undefined;
    child.stdout.on('data', (bytes) => {
      text += String(bytes);
      if (
        !sent &&
        (mode.startsWith('abandon')
          ? text.includes('Abandon the unknown') && text.includes('No')
          : mode === 'interrupt'
            ? text.includes('WAITING_FOR_INTERRUPT')
            : text.includes('Search up to three more candidates?') && text.includes('Continue'))
      ) {
        sent = true;
        if (mode === 'prompt') {
          const start = text.length;
          inputTimer = setTimeout(() => {
            waitingTranscript = text.slice(start);
            child.stdin.write('\r');
          }, 1200);
        } else
          child.stdin.write(
            mode === 'interrupt' || mode === 'abandon-cancel' ? '\x03' : mode === 'abandon-yes' ? 'y\r' : '\r'
          );
      }
    });
    child.stderr.on('data', (bytes) => {
      text += String(bytes);
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 10000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      assert.equal(code, mode === 'interrupt' ? 130 : 0, text);
      if (mode !== 'short') assert(sent);
      if (mode === 'prompt') {
        assert(
          !/OpenAI|Anthropic/.test(waitingTranscript),
          'status timer is suspended while the prompt owns the terminal'
        );
        assert.match(text.slice(text.lastIndexOf('CHOICE:stop')), /OpenAI/, 'provider status resumes after the prompt');
      }
      if (mode === 'short') assert(!/\x1b\[\?25l/.test(text), 'durable fallback never hides the cursor');
      else assert.match(text, /\x1b\[\?25h/);
      assert(!/\x1b\[[\d;]*m/.test(text), 'NO_COLOR suppresses SGR styling');
      if (mode === 'ascii') assert(!/[│┌└●◆◇]/.test(text));
      assert(!/PRIVATE_SESSION|PRIVATE_REQUEST/.test(text));
      if (mode === 'short') {
        assert.match(text, /SHORT_READY/);
        assert.match(text, /SHORT_DONE/);
        const waiting = text.slice(text.indexOf('SHORT_READY'), text.indexOf('SHORT_DONE'));
        assert(!/\x1b\[\?25l/.test(waiting), 'no overflowing frame is redrawn during the refresh interval');
        assert.match(
          visible(text)
            .replace(/[│|]\s*/g, '')
            .replace(/\s+/g, ' '),
          /retrieving sources/
        );
      } else if (mode.startsWith('abandon')) {
        const plain = visible(text)
          .replace(/[│|]\s*/g, '')
          .replace(/\s+/g, ' ');
        assert.match(plain, /may have been billed without a visible result/);
        assert.match(plain, /does not cancel or repeat the remote call/);
        assert.match(
          text,
          new RegExp(`ABANDON:${mode === 'abandon-yes' ? 'true' : mode === 'abandon-cancel' ? 'cancelled' : 'false'}`)
        );
      } else if (mode !== 'interrupt') assert.match(text, /CHOICE:stop/);
    } finally {
      clearTimeout(timer);
      clearTimeout(inputTimer);
      child.stdin.end();
      if (child.exitCode === null) child.kill('SIGTERM');
    }
  });

for (const seed of ['on', 'off', 'unset', 'historical'] as const)
  for (const isTTY of [false, true])
    test(`plan summary reports the invocation seed ${seed} (TTY=${isTTY})`, async () => {
      const t = terminal(100, isTTY);
      const ui = new LocalUi({
        invocationCwd: '/tmp',
        commandName: 'ch',
        version: 'test',
        profile: LOCAL_DEVELOPMENT,
        env: { TERM: 'xterm' },
        stdout: t.stream,
        stderr: t.stream,
      });
      const plan = seed === 'historical' ? shared.workflow.plan : (await researchNextFixtures(seed)).plan;
      try {
        await new SelectionUi(ui).plan(plan);
      } finally {
        await ui.close();
      }
      const output = visible(t.writes.join(''));
      const expected = seed === 'unset' ? 'off (never answered)' : seed === 'historical' ? 'off (legacy plan)' : seed;
      assert(output.includes(`Solver seed: ${expected}.`), output);
      assert(!output.includes('SYNTHETIC_SOLVER_SEED'));
    });

test('collection status includes only its default participant while research includes both', async () => {
  for (const command of ['go', 'seed'] as const) {
    const t = terminal();
    const ui = new LocalUi({
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: { TERM: 'xterm' },
      stdout: t.stream,
      stderr: t.stream,
    });
    const plan = structuredClone(shared.workflow.plan);
    plan.authorization.command = command;
    plan.authorization.initialSolveRound = command === 'go' ? 1 : null;
    plan.authorization.requiredCritiques = command === 'go';
    plan.settings.preferences.modes = { openai: 'api_key', anthropic: 'api_key' };
    plan.settings.preferences.defaultProvider = 'anthropic';
    plan.models = [
      { ...task.model, provider: 'openai', mode: 'api_key' },
      { ...task.model, provider: 'anthropic', mode: 'api_key' },
    ];
    try {
      await new SelectionUi(ui).plan(plan);
    } finally {
      await ui.close();
    }
    const output = visible(t.writes.join(''));
    assert.match(output, /Anthropic: waiting/);
    assert.equal(output.includes('OpenAI: waiting'), command === 'go');
    assert.equal(output.includes('Solver seed:'), command === 'go');
  }
});

for (const [failure, message] of [
  ['tool_limit', 'tool-call limit reached'],
  ['turn_limit', 'provider turn limit reached'],
  ['timeout', 'task execution deadline reached'],
  ['output_limit', 'output-size or provider output limit reached'],
  ['continuation_limit', 'HTTP continuation limit reached'],
] as const)
  test(`terminal stop messages distinguish ${failure} and preserve private evidence`, async () => {
    const t = terminal(160, false);
    const ui = new LocalUi({
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: {},
      invocationCwd: '/tmp',
      commandName: 'coldharvest',
      stdout: t.stream,
      stderr: t.stream,
    });
    const view = new ResearchUi(ui);
    try {
      await view.task(task);
      await view.activity(task, { kind: 'stop', reason: failure });
      await view.received(task, {
        identity,
        state: 'unknown',
        failure,
        research: null,
        observedTools: [],
        usage: null,
        directory: '/PRIVATE_DIRECTORY',
      });
    } finally {
      await ui.close();
    }
    const output = visible(t.writes.join(''));
    assert(output.includes(`stopped (${message})`));
    assert(output.includes('Available work was retained locally.'));
    assert(output.includes('Central failure acknowledgment is pending.'));
    assert(!/PRIVATE_|private prompt/.test(output));
  });
for (const isTTY of [false, true])
  test(`a named capability failure is shown with its control and observed version (TTY=${isTTY})`, async () => {
    const t = terminal(120, isTTY);
    const ui = new LocalUi({
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: { TERM: 'xterm' },
      stdout: t.stream,
      stderr: t.stream,
    });
    const view = new ResearchUi(ui);
    try {
      await view.task(task);
      await view.received(task, {
        identity,
        state: 'rejected_before_execution',
        failure: 'unsupported_capability',
        research: null,
        observedTools: [],
        usage: null,
        detail: 'Codex 0.165.0: missing or mismatched thread/start raw retrieval events',
        directory: '/PRIVATE_DIRECTORY',
      });
    } finally {
      await ui.close();
    }
    const output = visible(t.writes.join(''))
      .replace(/[│|]\s*/g, '')
      .replace(/\s+/g, ' ');
    assert.match(
      output,
      /Capability check: Codex 0\.165\.0: missing or mismatched thread\/start raw retrieval events\./
    );
    assert.match(output, /stopped \(unsupported capability\)/);
    assert(!/PRIVATE_/.test(output));
  });

for (const [code, state] of [
  ['CONTENT_CONFLICT', 'was rejected'],
  ['INVALID_RESPONSE', 'remains unconfirmed'],
] as const)
  test(`terminal receipt status distinguishes ${code} from a provider stop`, async () => {
    const { receiptStatus } = await import('../src/ui/receipt-status.ts');
    const { ServiceError } = await import('../src/service/messages.ts');
    assert.equal(receiptStatus(new ServiceError(code, null, 'getTask')), null);
    assert.equal(receiptStatus(new ServiceError('WORKFLOW_ACTIVE')), null);
    const t = terminal(160, false);
    const ui = new LocalUi({
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: {},
      invocationCwd: '/tmp',
      commandName: 'coldharvest',
      stdout: t.stream,
      stderr: t.stream,
    });
    try {
      await ui.line(receiptStatus(new ServiceError(code, null, 'failure'))!);
    } finally {
      await ui.close();
    }
    const output = visible(t.writes.join(''));
    assert(output.includes(`Evidence acknowledgment ${state} (${code}).`));
    assert(output.includes('preserve the local evidence'));
    assert(!output.includes('provider outage'));
  });

for (const state of ['interrupted', 'unknown', 'local_limit'] as const)
  test(`new terminal status distinguishes ${state} without exposing native identifiers`, async () => {
    const f = await researchCompactFixtures();
    const t = terminal(160, false);
    const ui = new LocalUi({
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: {},
      invocationCwd: '/tmp',
      commandName: 'coldharvest',
      stdout: t.stream,
      stderr: t.stream,
    });
    const control = {
      ...f.observation.profile!.control!,
      localStop: state === 'local_limit' ? ('other_limit' as const) : ('none' as const),
    };
    if (state !== 'interrupted') control.terminal = null;
    const view = new ResearchUi(ui);
    try {
      await view.task(task);
      await view.received(task, {
        identity,
        state: state === 'interrupted' ? 'interrupted' : 'unknown',
        failure: 'output_limit',
        research: null,
        observedTools: [],
        usage: null,
        directory: '/PRIVATE_DIRECTORY',
        profile: { ...f.observation.profile!, control },
      });
    } finally {
      await ui.close();
    }
    const output = visible(t.writes.join(''));
    assert.match(
      output,
      state === 'local_limit' ? /local output capture limit reached/ : /provider output or context limit reached/
    );
    assert.match(output, /Central failure acknowledgment is pending/);
    assert.match(
      output,
      state === 'interrupted' ? /bound native terminal event was observed/ : /provider outcome remains uncertain/
    );
    assert(!/PRIVATE_|private-execution/.test(output));
  });

test('received output shows the private spend-so-far view from a retained usage report', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'spend-view-'));
  const t = terminal(200, false);
  const ui = new LocalUi({
    invocationCwd: '/tmp',
    commandName: 'ch',
    version: 'test',
    profile: LOCAL_DEVELOPMENT,
    env: { TERM: 'xterm' },
    stdout: t.stream,
    stderr: t.stream,
  });
  const view = new ResearchUi(ui);
  try {
    const ledger = new UsageLedger('codex');
    ledger.observe({
      method: 'rawResponse/completed',
      params: {
        threadId: 't',
        turnId: 'u',
        responseId: 'r1',
        usage: {
          inputTokens: 1_000_000,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 1_000_000,
        },
      },
    });
    ledger.observe({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } });
    const ledgerBytes = Buffer.from(JSON.stringify(ledger.report()));
    const report = buildUsageReport(ledger.report(), ledgerBytes, 'gpt-6.1-sol', 'gpt-6.1-sol');
    await fs.writeFile(path.join(directory, 'usage-ledger.json'), ledgerBytes, { mode: 0o600 });
    await fs.writeFile(path.join(directory, 'usage-report.json'), JSON.stringify(report), { mode: 0o600 });
    await view.task(task);
    await view.received(task, {
      identity,
      state: 'returned',
      failure: null,
      research: null,
      observedTools: [],
      usage: null,
      directory,
    });
  } finally {
    await ui.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
  const output = visible(t.writes.join('')).replace(/\s+/g, ' ');
  // 1,000,000 prompt tokens above the 272K threshold: $4/M long-context input rate.
  assert.match(output, /Spend so far: \$4\.00 — subscription API-equivalent estimate at Standard rates/);
  assert.match(output, /Requests: 1 responses \(0 unpriced, 1 long-context\)/);
  // The block names its provider and role.
  assert.match(output, /(OpenAI|Anthropic) [a-z -]+ — Spend so far: /);
});
