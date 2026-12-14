// #41 B05: a `run` reply and its preview are bound to exactly the named catalog problem, and a selected attempt
// that stopped before any run still reports its archive state.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { researchSelectedFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { invocationSchema, newInvocation } from '../src/persistence/journal.ts';
import { problemHistory, runBindsProblem } from '../src/workflow/selected.ts';
import { problemPreviewLines } from '../src/ui/selected.ts';
import { ServiceError } from '../src/service/messages.ts';
import { LocalUi } from '../src/ui/local.ts';
import { ResearchUi } from '../src/ui/research.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';

const capture = () => {
  let text = '';
  const sink = {
    write: (value: string) => {
      text += value;
    },
  };
  const ui = new LocalUi({
    invocationCwd: '/tmp',
    commandName: 'ch',
    version: 'test',
    profile: LOCAL_DEVELOPMENT,
    env: {},
    stdout: sink,
    stderr: sink,
  } as any);
  return { ui, text: () => text };
};

test('run replies bind exactly the named problem by number or ID', async () => {
  const { operations } = await researchSelectedFixtures();
  const workflow = operations.startRun.response.workflow;
  const problem = workflow.selected!.problem!;
  assert(runBindsProblem({ kind: 'number', problemNo: problem.problemNo }, workflow));
  assert(runBindsProblem({ kind: 'id', problemId: problem.problemId }, workflow));
  assert(!runBindsProblem({ kind: 'number', problemNo: problem.problemNo + 1 }, workflow));
  assert(
    !runBindsProblem({ kind: 'id', problemId: operations.startTarget.response.workflow.id }, workflow),
    'a different problem ID never matches'
  );
  // A target workflow is never a run on a named catalog problem, even when it names the same problem.
  assert(
    !runBindsProblem({ kind: 'number', problemNo: problem.problemNo }, operations.confirmTarget.response.workflow)
  );
});

test('the journal refuses a run workflow for a different problem than its first request named', async () => {
  const { operations } = await researchSelectedFixtures();
  const entry = newInvocation({ kind: 'run' }, '/tmp');
  const request = {
    ...operations.startRun.body,
    idempotencyKey: entry.startKey,
    invocationId: entry.invocationId,
    workerId: entry.workerId,
  };
  const workflow = { ...operations.startRun.response.workflow, invocationId: entry.invocationId };
  const bound = { ...entry, startRequest: request, workflow };
  assert(invocationSchema.safeParse(bound).success, JSON.stringify(invocationSchema.safeParse(bound).error?.issues));
  const other = { ...bound, startRequest: { ...request, problem: { kind: 'number' as const, problemNo: 2 } } };
  const parsed = invocationSchema.safeParse(other);
  assert(!parsed.success);
  assert(parsed.error.issues.some((issue) => /bound to exactly the problem/.test(issue.message)));
});

test('the preview refuses a history reply about another problem and keeps statement line breaks', async () => {
  const { operations } = await researchSelectedFixtures();
  const history = operations.getProblemHistory.response;
  const service = { call: async () => history } as any;
  const signal = new AbortController().signal;
  assert.equal(
    (await problemHistory(service, 'receipt', { kind: 'number', problemNo: history.problem.problemNo }, signal)).problem
      .problemId,
    history.problem.problemId
  );
  await assert.rejects(
    problemHistory(service, 'receipt', { kind: 'number', problemNo: history.problem.problemNo + 1 }, signal),
    (error) => error instanceof ServiceError && error.code === 'INVALID_RESPONSE'
  );
  const lines = problemPreviewLines({
    ...history,
    problem: { ...history.problem, statement: 'First paragraph.\nSecond paragraph.' },
  });
  assert(lines.some((line) => line.text === 'First paragraph.\nSecond paragraph.'));
});

test('a screened-out attempt reports its pending archive and never claims a solve round', async () => {
  const { operations } = await researchSelectedFixtures();
  const admitted = operations.startRun.response.workflow;
  const screened = {
    ...admitted,
    status: 'completed',
    phase: 'finished',
    lease: null,
    archive: 'pending',
    recovery: 'sync_only',
    selected: { ...admitted.selected!, admission: 'screened_out', reason: 'prior_resolution_found' },
  };
  const { ui, text } = capture();
  await new ResearchUi(ui).handoff({ workflow: screened, files: 0, withheld: 2, workspace: null } as any);
  await ui.close();
  assert.match(text(), /Central archive: pending\./);
  assert.match(text(), /2 artifacts remain in private storage/);
  assert.match(text(), /Sync transfers the retained evidence/);
  assert.doesNotMatch(text(), /Initial round/);
  assert.doesNotMatch(text(), /second solve round/);
});

test("run accepts the CH-<n> label and history names each attempt's results and workspace", async () => {
  const { parseArguments } = await import('../src/args.ts');
  assert.deepEqual(parseArguments(['run', 'CH-12']), {
    ok: true,
    command: { kind: 'run', problem: { kind: 'number', problemNo: 12 }, fresh: false },
  });
  assert.deepEqual(parseArguments(['run', 'ch-12']), {
    ok: true,
    command: { kind: 'run', problem: { kind: 'number', problemNo: 12 }, fresh: false },
  });
  assert.equal(parseArguments(['run', 'CH-0']).ok, false);
  assert.equal(parseArguments(['run', 'CH-12x']).ok, false);
  const { operations } = await researchSelectedFixtures();
  const history = operations.getProblemHistory.response;
  const attempt = history.attempts[0]!;
  const runId = '00000000-0000-4000-8000-0000000000aa';
  const result = {
    id: runId,
    taskId: runId,
    kind: 'partial_result' as const,
    snapshotId: runId,
    review: 'supports' as const,
  };
  const many = {
    ...history,
    attempts: [{ ...attempt, runId, status: 'completed' as const, phase: 'finished' as const, results: [result] }],
    counts: { own: 5, others: 0 },
  };
  // Without a recorded workspace no location is invented; a recorded one (even a custom go path) is named exactly,
  // by run ID: a retired pre-solve run of the same workflow never names the attempt's results.
  const unknown = problemPreviewLines(many as any);
  const line = unknown.find((value) => value.text.endsWith('run: completed (partial result, review supports)'));
  assert(line && line.path === undefined, JSON.stringify(unknown));
  assert(!JSON.stringify(unknown).includes('coldharvest-'));
  const retiredRunId = '00000000-0000-4000-8000-0000000000bb';
  const recorded = new Map([
    [runId, '/home/synthetic/my results'],
    [retiredRunId, '/home/synthetic/retired'],
  ]);
  const named = problemPreviewLines(many as any, recorded).find((value) => value.text === line.text)!;
  assert.equal(named.path, '/home/synthetic/my results');
  assert(unknown.some((value) => value.text === '(Showing the newest 1 of 5.)'));
  // The path is rendered exactly by the path renderer, never word-wrapped into the line.
  const { ui, text } = capture();
  await ui.path(named.path!, '  Results:');
  await ui.close();
  assert(text().includes('"/home/synthetic/my results"'), text());
});

test('recorded workspaces are keyed by run: a retired pre-solve run never shadows its replacement', async () => {
  const { recordedWorkspaces } = await import('../src/ui/selected.ts');
  const { operations } = await researchSelectedFixtures();
  const workflow = operations.startRun.response.workflow;
  const current = { ...workflow, runId: '00000000-0000-4000-8000-0000000000c1' };
  const retired = { ...workflow, runId: '00000000-0000-4000-8000-0000000000c2' };
  const map = recordedWorkspaces([
    {
      workflow: current,
      workspace: { path: '/synthetic/current', state: 'created' },
      retired: [
        { workflow: retired, workspace: { path: '/synthetic/retired', state: 'created' } },
        {
          workflow: { ...workflow, runId: '00000000-0000-4000-8000-0000000000c3' },
          workspace: { path: '/synthetic/planned', state: 'planned' },
        },
      ],
    } as any,
  ]);
  assert.deepEqual(
    [...map.entries()].sort(),
    [
      [current.runId, '/synthetic/current'],
      [retired.runId, '/synthetic/retired'],
    ].sort(),
    'one entry per run; a planned (never created) workspace is not named'
  );
});
