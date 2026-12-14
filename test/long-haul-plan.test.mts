import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { budgetAdvice } from '../src/providers/budget-status.ts';
import { providerLimits } from '../src/providers/types.ts';
import { finishLongHaulReport, type LongHaulReport } from '../scripts/long-haul-canary.mts';
import {
  longHaulInstructions,
  longHaulRequirements,
  longHaulExecutionDeadlineMs,
  longHaulVerdict,
  longHaulDrafts,
} from '../scripts/long-haul-plan.mts';
const evidence = {
  wallMs: 2_800_000,
  elapsedMs: 2_700_000,
  searchCalls: 32,
  commands: 45,
  files: 540,
  capturedFiles: 540,
  role: 'solve',
  provider: 'anthropic',
  mode: 'subscription',
  model: 'claude-haiku-5-5',
  effort: 'low',
  delivery: 'complete',
  archive: 'complete',
};
test('long-haul evidence needs real duration, cheap subscription, counted work and a completed archive', () => {
  assert.equal(longHaulVerdict(evidence).passed, true);
  assert.equal(longHaulVerdict({ ...evidence, elapsedMs: longHaulRequirements.maximumMs }).passed, true);
  for (const change of [
    { wallMs: 1000 },
    { elapsedMs: 1000 },
    { elapsedMs: longHaulRequirements.maximumMs + 1 },
    { searchCalls: 31 },
    { commands: 44 },
    { commands: null },
    { files: null },
    { files: 511 },
    { capturedFiles: 511 },
    { mode: 'api_key' },
    { model: 'claude-opus-5-5' },
    { effort: 'max' },
    { role: 'scout' },
    { delivery: 'failure' },
    { archive: 'pending' },
  ])
    assert.equal(longHaulVerdict({ ...evidence, ...change }).passed, false, JSON.stringify(change));
  assert.throws(() => longHaulVerdict({ ...evidence, elapsedMs: NaN }));
});
test('the scripted Python compiles without running any sleep, provider or filesystem work', () => {
  const code = longHaulInstructions.split('exact Python program:\n')[1]!.split('\n\nThen run')[0]!;
  const result = spawnSync('python3', ['-c', 'import sys; compile(sys.stdin.read(), "canary_step.py", "exec")'], {
    input: code,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => longHaulDrafts([]));
});

test('the effective execution deadline never advises stopping inside the long-haul acceptance window', () => {
  const effective = Math.min(providerLimits.timeoutMs, longHaulExecutionDeadlineMs);
  assert.equal(budgetAdvice(effective - longHaulRequirements.minimumMs, effective, null, null), 'continue');
  assert.notEqual(budgetAdvice(effective - longHaulRequirements.maximumMs, effective, null, null), 'stop');
});

test('long-haul final spend, including the last model, must be measurable and within the session room', () => {
  const step = {
    invocationId: 'run-invocation',
    status: 'completed',
    archive: 'complete',
    runId: 'run',
    targetId: 'target',
    code: 0,
    stopped: null,
    error: null,
    output: '',
    startReconciliation: null,
  };
  const report: LongHaulReport = {
    format: 'long-haul-canary-v1',
    evaluationTarget: 'open',
    route: 'anthropic',
    passed: true,
    failedAt: null,
    error: null,
    wallMs: 2_800_000,
    evaluation: {
      format: 'screen-evaluation-result-v2',
      targetId: 'open',
      route: 'anthropic',
      end: 'accepted',
      screens: [{ provider: 'anthropic', verdict: 'check_passed' }],
      detail: null,
    },
    run: step,
    observations: [{ executionId: 'execution', verdict: longHaulVerdict(evidence) }],
    spend: null,
  };
  assert.equal(finishLongHaulReport(report, { microusd: 100, measured: true }, 100).passed, true);
  for (const spend of [
    { microusd: 101, measured: true },
    { microusd: 0, measured: false },
  ]) {
    const checked = finishLongHaulReport(report, spend, 100);
    assert.equal(checked.passed, false);
    assert.equal(checked.failedAt, 'spend');
  }
  assert.equal(
    finishLongHaulReport({ ...report, passed: false, failedAt: 'evidence' }, { microusd: 0, measured: false }, 100)
      .failedAt,
    'evidence'
  );
});
