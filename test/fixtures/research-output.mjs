// Deterministic external-provider answers. No workflow implementation is imported here.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
// Test-only barrier at the external-provider boundary. A sequential driver cannot
// finish either synthetic solve; no production scheduler or adapter is replaced.
export async function parallelSolveBarrier(file, request, enabled, signal) {
  if (!enabled || request.task.kind !== 'solve') return;
  const until = performance.now() + 15000;
  for (;;) {
    signal?.throwIfAborted();
    const calls = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.kind === 'dispatch' && row.role === 'solve');
    if (new Set(calls.map(row => row.provider)).size === 2) break;
    assert(performance.now() < until, 'both provider solves must enter concurrently');
    await delay(20, undefined, { signal });
  }
  await fs.appendFile(file, JSON.stringify({kind:'solve-overlap', executionId:request.executionId, provider:request.task.model.provider, at:Date.now()})+'\n');
}
export function researchOutput(request, outputs, providers = ['openai', 'anthropic']) {
  const provider = request.task.model.provider;
  // The novelty screen and the go-v1.7 target resolver share the screen model route.
  const screen = request.task.profile && ['novelty', 'target_resolution'].includes(request.task.kind);
  assert.equal(request.task.model.modelId, screen ? (provider === 'openai' ? 'gpt-6-luna' : 'claude-haiku-5-5') : `synthetic-${provider}`);
  // go-v1.8 joint-cap OpenAI API-key screens reason at effort low inside one cap (maxReasoningTokens null).
  assert.equal(request.task.model.effort, screen ? (provider === 'openai' && request.task.model.mode === 'api_key' && request.task.profile?.limits.maxReasoningTokens !== null ? 'none' : 'low') : 'high');
  const result = structuredClone(outputs.find(value => value.kind === request.task.kind));
  assert(result, 'known synthetic task');
  if (['execution-profile-v3', 'execution-profile-v4', 'execution-profile-v5', 'execution-profile-v6', 'execution-profile-v7'].includes(request.task.profile?.format) && result.retrieval && result.retrieval.materialLeads === undefined) result.retrieval.materialLeads = [];
  if ('problemVersionId' in result) result.problemVersionId = request.task.problemVersionId;
  if (result.kind === 'solve_preparation') result.preparedPrompt = 'SYNTHETIC_PRIVATE_SOLVE_PROMPT. Work independently on the supplied target.';
  if (result.kind === 'solve') {
    const expected = 'SYNTHETIC_PRIVATE_SOLVE_PROMPT. Work independently on the supplied target.';
    if (request.task.solveInput) {
      const bytes = Buffer.from(request.system);
      const component = kind => {
        const part = request.task.solveInput.components.find(value => value.kind === kind);
        assert(part, `assembled ${kind} component`);
        return bytes.subarray(part.offset, part.offset + part.byteLength).toString();
      };
      assert.equal(component('prepared_prompt'), expected);
      assert.equal(component('harness'), 'SYNTHETIC solve harness. Do not execute a provider.');
      if (request.task.solveInput.components.some(value => value.kind === 'seed'))
        assert.equal(component('seed'), 'SYNTHETIC solver seed text.');
    } else assert.equal(request.system, expected);
    assert(!request.user.includes('SYNTHETIC_RESULT_'));
    Object.assign(result, { snapshotId: null, resultKind: 'candidate_proof', claim: 'SYNTHETIC candidate argument, not certification.',
      scope: { coverage: 'full', description: 'SYNTHETIC full-statement claim.', assumptions: [] } });
  }
  if (result.kind === 'critique') {
    Object.assign(result, request.task.critiqueTarget);
    const input = JSON.parse(request.user);
    assert.equal(input.task.critiqueTarget.resultRevisionId, result.resultRevisionId);
    assert.equal(input.snapshotId, result.snapshotId);
    const other = providers.length === 1 ? provider : provider === 'openai' ? 'anthropic' : 'openai';
    if (['execution-profile-v2', 'execution-profile-v3', 'execution-profile-v4', 'execution-profile-v5', 'execution-profile-v6', 'execution-profile-v7'].includes(request.task.profile?.format)) {
      assert(input.evidence.some(file => file.source === 'snapshot' && file.relativePath === 'argument.txt' && file.text === `SYNTHETIC_RESULT_${other}`));
      assert.deepEqual(input.omittedEvidence, []);
    } else assert(input.files.some(file => file.path === 'argument.txt' && file.text === `SYNTHETIC_RESULT_${other}`));
    assert(!request.system.includes('SYNTHETIC_PRIVATE_SOLVE_PROMPT'));
    assert(!request.user.includes('SYNTHETIC_PRIVATE_SOLVE_PROMPT'));
    result.verdict = providers.length === 2 && provider === 'openai' ? 'blocking_objection' : 'supports';
    result.objections = result.verdict === 'blocking_objection' ? ['SYNTHETIC unresolved induction gap.'] : [];
  }
  return { result, files: result.kind === 'solve' ? [{ path: 'argument.txt', text: `SYNTHETIC_RESULT_${provider}` }] : [] };
}
