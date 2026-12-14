import { test } from 'node:test';
import assert from 'node:assert/strict';
import { researchNextFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { researchOperations } from '@coldharvest/contracts/go-v1';
import { initialRound } from '../src/workflow/round.ts';
import { selectTarget } from '../src/workflow/selection.ts';
import { noveltyTimingLines } from '../src/ui/novelty.ts';
import { fixtureId } from '@coldharvest/contracts/go-v1/fixtures';

test('the legacy sequential dual barrier reports a novelty halt when only its critique remains runnable', async () => {
  const next = await researchNextFixtures('on');
  const workflow: any = {
    ...next.solving,
    status: 'active',
    plan: { ...next.solving.plan, contractRevision: 'go-v1.3' },
    noveltyStanding: { verdict: 'prior_resolution_found' },
    tasks: [
      { ...next.solving.tasks[0], state: 'returned' },
      next.solving.tasks[1],
      { ...next.solving.tasks[0], id: fixtureId(998), kind: 'critique', state: 'ready', execution: null },
    ],
  };
  const result = await initialRound(
    {
      transfer: {
        session: { entry: async () => ({ workflow }), refresh: async () => workflow },
        recover: async () => ({}),
      },
      execute: async () => {
        throw new Error('old solve barrier still prevents critique dispatch');
      },
    } as any,
    { runId: workflow.runId, root: '/synthetic', publish: async () => ({ files: 1, withheld: 0 }) } as any,
    {} as any,
    new AbortController().signal
  );
  assert.equal(result.noveltyBlocked, true);
  assert.equal(result.files, 1);
});

for (const dual of [false, true])
  test(`the ${dual ? 'parallel' : 'solo'} scheduler halts an undispatched solve on an adverse standing`, async () => {
    const next = await researchNextFixtures('on');
    const workflow: any = { ...next.solving, status: 'active', noveltyStanding: { verdict: 'check_incomplete' } };
    if (!dual) {
      workflow.plan = { ...workflow.plan, models: workflow.plan.models.slice(0, 1) };
      workflow.tasks = workflow.tasks.slice(0, 1);
    }
    let published = 0;
    const result = await initialRound(
      {
        transfer: {
          session: { entry: async () => ({ workflow }), refresh: async () => workflow },
          recover: async () => ({}),
        },
        execute: async () => {
          throw new Error('known adverse standing must not dispatch');
        },
      } as any,
      {
        runId: workflow.runId,
        root: '/synthetic',
        publish: async () => {
          published++;
          return { files: 0, withheld: 0 };
        },
      } as any,
      {} as any,
      new AbortController().signal
    );
    assert.equal(result.noveltyBlocked, true);
    assert.equal(published, 1);
  });

test('an adverse standing observed while both lanes are issued lets both retained outcomes settle', async () => {
  const next = await researchNextFixtures('on');
  const workflow: any = structuredClone(next.solving);
  workflow.status = 'active';
  const started = Promise.withResolvers<void>(),
    firstDelivered = Promise.withResolvers<void>();
  const releases = workflow.tasks.map(() => Promise.withResolvers<void>());
  let calls = 0,
    delivered = 0;
  const running = initialRound(
    {
      transfer: {
        session: { entry: async () => ({ workflow }), refresh: async () => workflow },
        recover: async () => ({}),
      },
      execute: async (id: string, _user: string, signal: AbortSignal) => {
        const index = workflow.tasks.findIndex((task: any) => task.id === id);
        workflow.tasks[index].state = 'dispatched';
        if (++calls === 2) started.resolve();
        await releases[index].promise;
        assert.equal(signal.aborted, false);
        return { prepared: { taskId: id }, outcome: { state: 'returned' } };
      },
      deliver: async (prepared: any) => {
        workflow.tasks.find((task: any) => task.id === prepared.taskId).state = 'returned';
        if (++delivered === 1) firstDelivered.resolve();
        else workflow.status = 'completed';
        return workflow;
      },
    } as any,
    {
      runId: workflow.runId,
      root: '/synthetic',
      publish: async () => ({ files: 2, withheld: 0 }),
    } as any,
    { task: async () => {}, activity: async () => {}, received: async () => {} },
    new AbortController().signal
  );
  await started.promise;
  workflow.noveltyStanding = { verdict: 'check_incomplete' };
  releases[0].resolve();
  await firstDelivered.promise;
  releases[1].resolve();
  const result = await running;
  assert.equal(delivered, 2);
  assert.equal(calls, 2);
  assert.equal(result.workflow.status, 'completed');
  assert.equal(result.noveltyBlocked, undefined);
});

for (const phase of ['preparing', 'solving'] as const)
  for (const verdict of ['check_incomplete', 'prior_resolution_found'] as const)
    test(`an adverse current standing ${verdict} halts ${phase} without constructing a workspace or provider`, async () => {
      const next = await researchNextFixtures('on');
      const workflow = {
        ...next.solving,
        status: 'active',
        phase,
        tasks: next.solving.tasks.map((task) => ({
          ...task,
          kind: phase === 'preparing' ? 'solve_preparation' : 'solve',
          state: 'ready',
          execution: null,
        })),
        noveltyStanding: {
          format: 'novelty-standing-v1',
          problemVersionId: next.solving.targetCard!.versionId,
          assessmentId: fixtureId(990),
          priorAssessmentId: fixtureId(989),
          verdict,
          reason: 'Private inventory withheld',
          materialLeads: [],
          timing: {
            provenance: 'service_record',
            recordedAt: '2026-10-01T12:00:00.000Z',
            executionId: null,
            dispatchedAt: null,
            receivedAt: null,
            modelClaimedCheckedAt: null,
          },
        },
      };
      const events: any[] = [];
      const result = await selectTarget(
        {
          transfer: {
            session: { refresh: async () => workflow, authority: async () => ({}), entry: async () => ({ workflow }) },
          },
        } as any,
        {
          event: async (event) => {
            events.push(event);
          },
          continueSearch: async () => false,
        },
        new AbortController().signal,
        async () => {
          throw new Error('adverse standing must not prepare provider work');
        }
      );
      assert.equal(result.state, 'halted');
      assert.equal(events[0].kind, 'novelty_blocked');
      assert(
        noveltyTimingLines(events[0].noveltyStanding)
          .join('\n')
          .includes(verdict === 'check_incomplete' ? 'manual review' : 'further solving is blocked')
      );
    });

for (const phase of ['novelty'] as const)
  test(`parallel round publishes retained work and returns for a ${phase} recheck`, async () => {
    const next = await researchNextFixtures('on');
    const { workflow } = researchOperations.getWorkflow.response.parse({
      protocol: 'go-v1',
      workflow: { ...next.solving, phase },
    });
    assert.equal(workflow.plan.models.length, 2);
    let published = 0;
    const execution = {
      transfer: {
        session: { entry: async () => ({ workflow }), refresh: async () => workflow },
        recover: async () => ({}),
      },
      execute: async () => {
        throw new Error('a recheck must not dispatch solve work');
      },
    } as any;
    const workspace = {
      runId: workflow.runId,
      root: '/synthetic-workspace',
      publish: async () => {
        published++;
        return { files: 1, withheld: 0 };
      },
    } as any;
    const result = await initialRound(execution, workspace, {} as any, new AbortController().signal);
    assert.equal(result.workflow.phase, phase);
    assert.equal(result.files, 1);
    assert.equal(published, 1);
  });

test('round handoff uses the standing refreshed during publication, preserving completed status', async () => {
  const next = await researchNextFixtures('on');
  const workflow = { ...next.solving, status: 'completed' };
  let current: any = workflow;
  const execution = {
    transfer: {
      session: {
        entry: async () => ({ workflow: current }),
        refresh: async () => workflow,
      },
      recover: async () => ({}),
    },
  } as any;
  const workspace = {
    runId: workflow.runId,
    root: '/synthetic-workspace',
    publish: async () => {
      current = { ...workflow, noveltyStanding: { assessmentId: fixtureId(995), verdict: 'check_incomplete' } };
      return { files: 0, withheld: 0 };
    },
  } as any;
  const result = await initialRound(execution, workspace, {} as any, new AbortController().signal);
  assert.equal(result.workflow.status, 'completed');
  assert.equal(result.workflow.noveltyStanding?.verdict, 'check_incomplete');
});

for (const dual of [false, true])
  test(`the ${dual ? 'parallel' : 'solo'} scheduler rechecks a standing cleared during export`, async () => {
    const next = await researchNextFixtures('on');
    const workflow: any = {
      ...structuredClone(next.solving),
      status: 'active',
      noveltyStanding: { verdict: 'check_incomplete' },
    };
    if (!dual) {
      workflow.plan.models = workflow.plan.models.slice(0, 1);
      workflow.tasks = workflow.tasks.slice(0, 1);
    }
    const attempted: string[] = [];
    const result = await initialRound(
      {
        transfer: {
          session: { entry: async () => ({ workflow }), refresh: async () => workflow },
          recover: async () => ({}),
        },
        execute: async (id: string) => {
          attempted.push(id);
          return { prepared: { id }, outcome: {} };
        },
        deliver: async ({ id }: any) => {
          workflow.tasks.find((task: any) => task.id === id).state = 'returned';
          if (workflow.tasks.every((task: any) => task.state === 'returned')) workflow.status = 'completed';
          return workflow;
        },
      } as any,
      {
        runId: workflow.runId,
        root: '/synthetic',
        publish: async () => {
          workflow.noveltyStanding = { verdict: 'check_passed' };
          return { files: 1, withheld: 0 };
        },
      } as any,
      { task: async () => {}, activity: async () => {}, received: async () => {} },
      new AbortController().signal
    );
    assert.equal(result.noveltyBlocked, undefined);
    assert.equal(result.workflow.status, 'completed');
    assert.equal(attempted.length, dual ? 2 : 1);
    assert.equal(new Set(attempted).size, attempted.length);
  });
