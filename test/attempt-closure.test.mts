// #54 B07: which stranded steps `resume` may offer to close. Only one interrupted, non-laned step with nothing left to
// reconcile qualifies; uncertain work, laned solve/review work and a go-v1.8+ resolver (its own Restart/Withdraw) never
// do. Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fixtures from '@coldharvest/contracts/go-v1/fixtures';
import { closableAttempt, closeStrandedAttempt, closureExplanation, pendingClosure } from '../src/workflow/closure.ts';

const base = (await fixtures.researchFixtures()).workflow as any;
function stranded(patch: (workflow: any) => void = () => {}) {
  const workflow = structuredClone(base);
  workflow.plan.contractRevision = 'go-v1.9';
  workflow.status = 'paused';
  workflow.phase = 'searching';
  workflow.command = 'go';
  workflow.recovery = 'reconcile_dispatch';
  const task = workflow.tasks[0];
  task.state = 'stopped';
  task.execution = { executionId: 'execution-1', dispatchId: 'dispatch-1' };
  workflow.tasks = [task];
  patch(workflow);
  return workflow;
}

test('one interrupted non-laned step is closable; its next step follows the command and phase', () => {
  const step = closableAttempt(stranded())!;
  assert.deepEqual([step.executionId, step.dispatchId, step.next], ['execution-1', 'dispatch-1', 'search']);
  assert.equal(closableAttempt(stranded((w) => (w.command = 'run')))!.next, 'end_attempt');
  assert.equal(closableAttempt(stranded((w) => (w.status = 'active')))!.next, 'search');
  // A pre-go-v1.8 resolver has no Restart/Withdraw of its own: closing withdraws the target.
  const resolver = stranded((w) => {
    w.plan.contractRevision = 'go-v1.7';
    w.phase = 'resolving';
  });
  assert.equal(closableAttempt(resolver)?.next, 'withdraw_target');
  assert.match(
    closureExplanation(closableAttempt(stranded())!),
    /^The latest scouting call was interrupted after it ran/
  );
});

test('uncertain, laned, finished or ambiguous work is never offered closure', () => {
  const cases: [string, (workflow: any) => void][] = [
    ['an unknown contract revision', (w) => (w.plan.contractRevision = 'go-v0')],
    ['a completed workflow', (w) => (w.status = 'completed')],
    ['nothing to reconcile', (w) => (w.recovery = null)],
    ['a laned solve', (w) => (w.phase = 'solving')],
    ['a laned review', (w) => (w.phase = 'reviewing')],
    ['a go-v1.8 resolver', (w) => (w.phase = 'resolving') && (w.plan.contractRevision = 'go-v1.8')],
    ['an uncertain dispatch', (w) => w.tasks.push({ ...w.tasks[0], id: 'other', state: 'unknown' })],
    ['a dispatched call', (w) => w.tasks.push({ ...w.tasks[0], id: 'other', state: 'dispatched' })],
    ['two stopped steps', (w) => w.tasks.push({ ...w.tasks[0], id: 'other' })],
    ['a step that never ran', (w) => (w.tasks[0].execution = null)],
  ];
  for (const [name, patch] of cases) assert.equal(closableAttempt(stranded(patch)), null, name);
});

test('a journaled closure awaiting its reply is found by its label', () => {
  const operation = (label: string, state: string) => ({ label, state }) as any;
  assert.equal(pendingClosure({ operations: [operation('close-attempt:e', 'pending')] } as any), 'close-attempt:e');
  assert.equal(pendingClosure({ operations: [operation('close-attempt:e', 'acknowledged')] } as any), null);
  assert.equal(pendingClosure({ operations: [operation('target-recovery:e', 'pending')] } as any), null);
  assert.equal(pendingClosure({} as any), null);
});

test('a real PTY explains the stranded step and never preselects closing', {
  skip: process.platform === 'win32',
}, async () => {
  const { pathToFileURL } = await import('node:url');
  const path = await import('node:path');
  const { runInPty, keys } = await import('./helpers/pty.mts');
  const href = (file: string) => JSON.stringify(pathToFileURL(path.resolve(file)).href);
  const script = `import { LocalUi } from ${href('src/ui/local.ts')};
import { ResearchUi } from ${href('src/ui/research.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
import { closureExplanation } from ${href('src/workflow/closure.ts')};
const ui = new LocalUi({ invocationCwd: process.cwd(), commandName: 'ch', version: 'test', profile: LOCAL_DEVELOPMENT, env: { TERM: 'xterm', NO_COLOR: '1' }, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
const view = new ResearchUi(ui);
const next = process.argv.at(-1);
const step = { task: { kind: next === 'search' ? 'scout' : 'novelty' }, executionId: 'e', dispatchId: 'd', next };
await view.closureNotice(closureExplanation(step));
view.closurePrompts = ui.closurePrompts();
const choice = await view.closurePrompts.close(step, new AbortController().signal);
await ui.line('CHOICE=' + choice);
await ui.close();
`;
  const transcript = (input: string, next = 'end_attempt') =>
    runInPty(script, [next], 'Close this interrupted attempt?', [keys(input)])
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replaceAll('\r', '')
      // Undo the terminal frame's wrapping so sentences read as one line.
      .replace(/\n│ {2}/g, ' ');
  const kept = transcript('\r');
  assert.match(kept, /The latest prior-resolution screen was interrupted after it ran/);
  assert.match(kept, /The attempt then ends with its evidence kept; no other problem is attempted\./);
  assert.match(kept, /Close this attempt \(sends nothing to a provider\)(?! and)/);
  assert.match(kept, /Leave it as it is for now/);
  assert.match(kept, /CHOICE=later/);
  assert.match(transcript('\x1b[A\r'), /CHOICE=close/);
  // A search's next cycle may call a provider: only the closure itself is described as sending nothing.
  const search = transcript('\r', 'search');
  assert.match(search, /The search then continues with its next authorized cycle/);
  assert.match(search, /Close this attempt \(sends nothing to a provider\) and continue the search/);
  assert.match(search, /CHOICE=later/);
});

// #54 B07-R2: a journaled closure is replay-only. If another resume settled it after this one found it pending, the
// session asks for a new body; nothing is built for the step stranded now, which nobody confirmed here.
test('a journaled closure settled elsewhere never builds a closure for another stranded step', async () => {
  const workflow = stranded();
  const labels: string[] = [];
  let prompted = 0;
  const session: any = {
    workerId: 'worker',
    refresh: async () => workflow,
    entry: async () => ({ workerId: 'worker', operations: [{ label: 'close-attempt:earlier', state: 'pending' }] }),
    mutation: (key: string) => ({ protocol: 'go-v1', idempotencyKey: key }),
    mutate: async (label: string, _operation: string, _params: unknown, build: (key: string) => Promise<unknown>) => {
      labels.push(label);
      // As ResearchSession.mutate does once the pending operation was rejected meanwhile.
      return build('new-key');
    },
  };
  const view = {
    closurePrompts: {
      close: async () => {
        prompted++;
        return 'close' as const;
      },
    },
  };
  assert.equal(await closeStrandedAttempt(session, view, new AbortController().signal), 'rejected');
  assert.deepEqual(labels, ['close-attempt:earlier']);
  assert.equal(prompted, 0, 'a replay never asks');
});
