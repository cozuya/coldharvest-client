import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readLongHaulObservations } from '../scripts/long-haul-canary.mts';
import { computationLogPath } from '../src/launch/solve.ts';

test('captured-file qualification excludes the client log at the 512-produced-file boundary', async () => {
  const files = Array.from({ length: 511 }, (_, i) => ({
    executionId: 'execution',
    captureId: 'capture',
    runId: 'run',
    relativePath: `file-${i}.json`,
  }));
  files.push({ executionId: 'execution', captureId: 'capture', runId: 'run', relativePath: computationLogPath });
  const rows: Record<string, Record<string, any>[]> = {
    workflows: [{ _id: 'workflow', invocationId: 'invocation', archive: 'complete' }],
    execution_observations: [
      {
        workflowId: 'workflow',
        taskId: 'task',
        executionId: 'execution',
        role: 'solve',
        provider: 'anthropic',
        mode: 'subscription',
        model: 'claude-haiku-5-5',
        delivery: 'complete',
        counts: { elapsedMs: 2_700_000, searchCalls: 32, commands: 45, files: 512 },
      },
    ],
    task_operations: [{ _id: 'task', workflowId: 'workflow', profile: { role: 'solve', model: { effort: 'low' } } }],
    snapshots: [{ executionId: 'execution', captureId: 'capture', runId: 'run', entryCount: 512 }],
    run_files: files,
  };
  const collection = (name: string) => {
    const matching = (query: Record<string, unknown>) =>
      rows[name]!.filter((row) => Object.entries(query).every(([key, value]) => row[key] === value));
    return {
      findOne: async (query: Record<string, unknown>) => matching(query)[0] ?? null,
      find: (query: Record<string, unknown>) => ({ toArray: async () => matching(query) }),
    };
  };
  const [insufficient] = await readLongHaulObservations(collection, 'invocation', 2_700_000);
  assert.equal(insufficient!.verdict.evidence.capturedFiles, 511);
  assert.equal(insufficient!.verdict.passed, false);
  files.push({ executionId: 'execution', captureId: 'capture', runId: 'run', relativePath: 'file-511.json' });
  rows.snapshots![0]!.entryCount = 513;
  const [enough] = await readLongHaulObservations(collection, 'invocation', 2_700_000);
  assert.equal(enough!.verdict.evidence.capturedFiles, 512);
  assert.equal(enough!.verdict.passed, true);
});
