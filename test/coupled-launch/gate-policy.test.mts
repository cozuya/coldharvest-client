import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateRoutes } from '../../scripts/gate-policy.mts';
import { longHaulDrafts, longHaulExecutionDeadlineMs } from '../../scripts/long-haul-plan.mts';
import { launchServer } from '../helpers/coupled-server.mts';
test('the pinned server stages cheap routes in all canary roles', async () => {
  const s = await launchServer();
  const drafts = s.stageLaunchPolicyDrafts(
    gateRoutes('cheap').map((model) => ({
      model: { ...model, capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'] },
      thinking: 'provider_default',
      computation: s.defaultLaunchComputation(),
    })),
    'live-gate-cheap'
  );
  const models = drafts.find((draft: any) => draft.kind === 'models')!.content;
  assert.equal(models.revision, 'live-gate-cheap');
  const routes = (list: any[]) => list.map((route: any) => [route.model.modelId, route.model.effort, route.model.mode]);
  assert.deepEqual(routes(models.frontier), [
    ['gpt-6-luna', 'low', 'subscription'],
    ['claude-haiku-5-5', 'low', 'subscription'],
  ]);
  // Server #50 B12a: the server stages the Claude Code screen/resolver route at medium.
  assert.deepEqual(routes(models.retrieval), [
    ['gpt-6-luna', 'low', 'subscription'],
    ['claude-haiku-5-5', 'medium', 'subscription'],
  ]);
});

test('the pinned server validates scripted long-haul drafts without changing the standard drafts', async () => {
  const s = await launchServer();
  const original = s.stageLaunchPolicyDrafts(
    gateRoutes('cheap').map((model) => ({
      model: { ...model, capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'] },
      thinking: 'provider_default',
      computation: s.defaultLaunchComputation(),
    })),
    'live-gate-long-haul'
  );
  const before = structuredClone(original);
  const drafts = longHaulDrafts(original);
  assert.deepEqual(original, before);
  for (const draft of drafts) {
    if (draft.kind === 'models') {
      const models = s.launchModelsPolicySchema.parse(draft.content);
      assert.equal(models.budgets.solve.deadlineMs, longHaulExecutionDeadlineMs);
      assert.deepEqual(
        models.frontier.map((route: any) => route.model.modelId),
        ['gpt-6-luna', 'claude-haiku-5-5']
      );
    } else {
      const prompt = s.launchPromptPolicySchema.parse(draft.content);
      if (prompt.role === 'solve_preparation') {
        assert.match(prompt.instructions, /45 SEPARATE/);
        assert.match(prompt.solveInstructions!, /time.sleep\(60\)/);
      }
    }
  }
});
