// Shared server corpus through actual client executors, Fastify and isolated Mongo.
// These are scripted labels and provider frames, never a model accuracy/cost benchmark.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { candidateSchema } from '@coldharvest/contracts/go-v1';
import { withCoupled } from './coupled.mts';
import { nativeProfileFixture } from './native-profiles.mts';
import { apiProfileFixture } from './api-profiles.mts';
import { TaskExecution, type ExecutorFactory } from '../../src/workflow/execution.ts';
import { taskUserInput } from '../../src/workflow/selection.ts';

const bytes = await fs.readFile(new URL('../fixtures/prior-resolution-v1.json', import.meta.url));
export const corpusSha256 = createHash('sha256').update(bytes).digest('hex');
assert.equal(corpusSha256, 'c80c875b5a64a42d46549f74202dd61e9e66bfab6f71f3b84fb2b83e8877bdcc');
const corpus = JSON.parse(bytes.toString());
const date = '2026-10-28T00:00:00.000Z';

export function registerReplay(provider: 'openai' | 'anthropic', mode: 'subscription' | 'api_key') {
  for (const vector of corpus.cases)
    test(`shared prior-resolution replay: ${provider}/${mode}/${vector.id}`, {
      timeout: 120000,
    }, async (t) => {
      await withCoupled(
        t,
        async (f) => {
          const started = await f.start(provider, false, mode);
          const native = mode === 'subscription' ? await nativeProfileFixture(f) : null;
          const api = mode === 'api_key' ? await apiProfileFixture(f) : null;
          const outputs: any[] = native?.scenario.outputs ?? api!.outputs;
          const source = { ...corpus.sources[vector.source], role: 'original' };
          const candidate = candidateSchema.parse({
            ...outputs.find((o) => o.kind === 'scout').outcome.candidate,
            title: `CORPUS ${vector.id}`,
            statement: vector.target,
            assumptions: 'Use exactly the domain, hypotheses and quantifiers in the corpus target.',
            aliases: [],
            authors: [],
            firstPosed: { precision: 'unknown', value: null },
            scope: 'Finite supplied corpus evidence; no live scientific status asserted.',
            rationale: 'SYNTHETIC scout rationale must not enter the screen input.',
            sources: [
              vector.id.startsWith('problem17-')
                ? { ...corpus.sources['sedlar-conjecture'], role: 'original' }
                : source,
            ],
            canonicalSourceIds: [`corpus:${vector.id}`],
            questionLocator: vector.id,
          });
          outputs.find((o) => o.kind === 'scout').outcome = { kind: 'candidate', candidate };
          const valid = vector.scenario === 'classification';
          const result = outputs.find((o) => o.kind === 'novelty');
          Object.assign(result, {
            verdict: valid ? vector.expected : 'check_passed',
            explanation: vector.reason,
            retrieval: {
              checkedAt: date,
              checkScope: 'SCRIPTED finite evidence; no network lookup performed by this test.',
              sources: [
                {
                  ...source,
                  role: 'evidence',
                  retrievedAt: date,
                  finding: vector.evidence,
                  matchesExactStatement: vector.expected === 'prior_resolution_found',
                },
              ],
              unresolvedLeads: vector.materialLead ? [vector.materialLead] : [],
            },
          });
          if (vector.scenario === 'malformed') result.verdict = 'probably_open';
          if (vector.scenario === 'truncated') delete result.explanation;
          await native?.save();
          const baseFactory = native?.factory ?? api!.factory;
          let execution = new TaskExecution(started.transfer, baseFactory);
          const scout = started.workflow.tasks[0];
          const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
          assert.equal(first.outcome.failure, null);
          const task = (await execution.deliver(first.prepared, first.outcome, f.signal)).tasks[0]!;
          assert.equal(task.kind, 'novelty');
          const scenario = native?.scenario ?? api!.scenario;
          switch (vector.scenario) {
            case 'classification':
            case 'malformed':
            case 'truncated':
              break;
            case 'no_retrieval':
            case 'citation_only':
              scenario.mode = 'no_retrieval';
              break;
            case 'failed_retrieval':
              if (native) native.scenario.failedCalls = [0];
              else
                api!.scenario.transform = (events) => {
                  for (const event of events) {
                    if (event.item?.type === 'web_search_call' && event.item.status === 'completed')
                      event.item.status = 'failed';
                    for (const item of event.response?.output ?? [])
                      if (item.type === 'web_search_call') item.status = 'failed';
                    if (event.content_block?.type === 'web_search_tool_result')
                      event.content_block.content = { type: 'web_search_tool_result_error', error_code: 'unavailable' };
                  }
                  return events;
                };
              break;
            case 'tool_budget':
              scenario.toolCalls = 17;
              if (native) native.scenario.actions = Array(17).fill('search');
              break;
            case 'output_budget':
              if (native) {
                native.scenario.usageTotals = [{ inputTokens: 100, outputTokens: 4097, reasoningOutputTokens: 0 }];
                native.scenario.modelUsage = { [task.model.modelId]: { inputTokens: 100, outputTokens: 4097 } };
              } else api!.scenario.outputTokens = 4097;
              break;
            case 'task_timeout':
              break;
            default:
              assert.fail(vector.scenario);
          }
          await native?.save();
          const now = Date.now;
          let offset = 0;
          if (vector.scenario === 'task_timeout') t.mock.method(Date, 'now', () => now() + offset);
          const factory: ExecutorFactory = (task, root) => {
            const executor = baseFactory(task, root);
            const dispatch = executor.dispatch.bind(executor);
            executor.dispatch = async (prepared, signal, events, sink) => {
              try {
                return await dispatch(
                  prepared,
                  signal,
                  async (event, delivery) => {
                    if (
                      vector.scenario === 'task_timeout' &&
                      event.kind === 'activity' &&
                      event.activity === 'starting'
                    )
                      offset = 1_200_001;
                    await events?.(event, delivery);
                  },
                  sink
                );
              } finally {
                offset = 0;
              }
            };
            return executor;
          };
          execution = new TaskExecution(started.transfer, factory);
          const screenStarted = performance.now();
          const screen = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert(screen.prepared.request.system.includes(vector.target));
          assert(!screen.prepared.request.system.includes(candidate.rationale));
          assert.equal(screen.outcome.failure === null, valid);
          if (!valid) {
            const expected: Record<string, string> = {
              no_retrieval: 'unsupported_capability',
              citation_only: 'unsupported_capability',
              malformed: 'invalid_output',
              truncated: 'invalid_output',
              tool_budget: 'tool_limit',
              output_budget: 'output_budget',
              task_timeout: 'timeout',
            };
            if (expected[vector.scenario]) assert.equal(screen.outcome.failure, expected[vector.scenario]);
            // A terminal response can be returned and still fail validation/budget checks.
            // Only failure-free returned research may create a scientific assessment.
            assert(screen.outcome.failure);
          }
          const endpoint = valid ? '/complete' : '/failure';
          f.loseNext((row: any) => row.path.endsWith(endpoint) && row.status === 200);
          await assert.rejects(execution.deliver(screen.prepared, screen.outcome, f.signal));
          const sent = f.exchanges.findLast((row: any) => row.path.endsWith(endpoint));
          assert.equal(sent.status, 200);
          const calls = async () =>
            native ? (await native.audit()).filter((row) => row.kind === 'dispatch').length : api!.calls.length;
          const before = await calls();
          await f.restart();
          const recovered = new TaskExecution(started.transfer, () => {
            throw new Error('Replay may not probe or dispatch providers');
          });
          assert.deepEqual((await recovered.sync(f.signal)).failures, []);
          assert.equal(await calls(), before);
          const assessment = await f.db.collectionOf(f.store, 'assessments').findOne({ 'payload.kind': 'novelty' });
          const workflow = await started.session.refresh(f.signal);
          if (valid) {
            assert.equal(assessment.payload.verdict, vector.expected);
            assert.equal(workflow.tasks[0].kind, vector.expected === 'check_passed' ? 'solve_preparation' : 'scout');
            assert.equal(workflow.targetCard !== null, vector.expected === 'check_passed');
          } else {
            assert.equal(assessment, null);
            assert.equal(workflow.status, 'paused');
            assert.equal(workflow.targetCard, null);
          }
          assert.equal(await f.db.collectionOf(f.store, 'solve_slots').countDocuments(), 0);
          assert.equal(await f.db.collectionOf(f.store, 'executions').countDocuments({ taskId: task.id }), 1);
          const receipt = await f.db.collectionOf(f.store, 'local_dispatches').findOne({ _id: sent.body.executionId });
          assert.deepEqual(receipt.profileObservations[valid ? 'complete' : 'failure'], sent.body.observation);
          const row = {
            id: vector.id,
            provider,
            mode,
            expected: vector.expected,
            actual: valid ? assessment.payload.verdict : 'execution_failure',
            failure: screen.outcome.failure,
            observation: sent.body.observation,
            providerCalls: before,
            emulatorWallMs: Math.round(performance.now() - screenStarted),
            measurements: 'scripted usage and protocol clock; observed local emulator wall time',
            scientificAccuracy: 'not measured',
            liveCostGoal: 'unevaluated',
            corpusSha256,
          };
          t.diagnostic(JSON.stringify(row));
          if (process.env.COLDHARVEST_TEST_PROFILE)
            await fs.appendFile(
              path.join(process.env.COLDHARVEST_TEST_PROFILE, `replay-${provider}-${mode}.ndjson`),
              JSON.stringify(row) + '\n'
            );
        },
        { next: true }
      );
    });
}
