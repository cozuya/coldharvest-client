// Actual native adapters and paired HTTP/Mongo, entirely synthetic provider answers and private policy.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { nativeProfileFixture } from '../helpers/native-profiles.mts';
import { TaskExecution } from '../../src/workflow/execution.ts';
import { selectTarget, taskUserInput, type SelectionEvent } from '../../src/workflow/selection.ts';
import { SelectionUi } from '../../src/ui/selection.ts';
import { LocalUi } from '../../src/ui/local.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';
import { researchFixture } from '../helpers/research.mts';
import { researchGo } from '../../src/workflow/go.ts';
import { syncResearch } from '../../src/workflow/sync.ts';
import { resumeResearch } from '../../src/workflow/resume.ts';
import { login } from '../../src/workflow/entry.ts';
import { Accounts } from '../../src/persistence/accounts.ts';
import { Journal } from '../../src/persistence/journal.ts';
import { Workspace } from '../../src/persistence/workspace.ts';

async function stageEvidencePolicy(f: any) {
  const { db, publishSyntheticNextPolicy } = await coupledServer();
  const next = await publishSyntheticNextPolicy(f.store, 'synthetic-novelty-evidence');
  const prompt = await db.publishLocalPolicy(f.store, {
    kind: 'novelty',
    version: 'synthetic-evidence-v2',
    activate: false,
    content: Buffer.from(
      JSON.stringify({
        format: 'coldharvest.prior-resolution.v2',
        instructions: 'SYNTHETIC explicit material leads and full-text comparisons.',
        knownPartialResults: [],
      })
    ),
  });
  await db.publishLocalPolicy(f.store, {
    kind: 'models',
    version: 'synthetic-evidence-models',
    content: Buffer.from(
      JSON.stringify({
        ...next.draft,
        noveltyPrompt: { id: prompt.policy._id, sha256: prompt.policy.contentSha256 },
      })
    ),
  });
  return db;
}

test('real Fastify/Mongo: the frozen go-v1.4 decoder accepts ordinary reads and new receipts after reassessment', {
  timeout: 180_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const archive = fileURLToPath(new URL('../../vendor/coldharvest-contracts-go-v1.4.tgz', import.meta.url));
      assert.equal(
        createHash('sha256')
          .update(await fs.readFile(archive))
          .digest('hex'),
        'fbc87e6edec5e7b982312c75aa0bd8a43a93b23801c8a5f067b01c7f52441e7d'
      );
      const extracted = path.join(f.scratch, 'original-contract');
      await fs.mkdir(extracted);
      execFileSync('tar', ['-xzf', archive, '-C', extracted], { timeout: 10_000 });
      const packageRoot = path.join(extracted, 'package');
      await fs.mkdir(path.join(packageRoot, 'node_modules'));
      await fs.symlink(
        await fs.realpath(fileURLToPath(new URL('../../node_modules/zod', import.meta.url))),
        path.join(packageRoot, 'node_modules', 'zod')
      );
      const legacy = await import(pathToFileURL(path.join(packageRoot, 'dist', 'go-v1', 'index.js')).href);
      const { db, githubParticipant } = await coupledServer();
      const { session, transfer } = await f.start('openai', false);
      const fixture = await researchFixture(f, async (_request, research) => {
        if (research.result.kind === 'solve') {
          research.result.resultKind = 'partial_progress';
          research.result.scope = { coverage: 'partial', description: 'SYNTHETIC legacy result', assumptions: [] };
        }
        return { research };
      });
      const finished = await researchGo(session, fixture.factory, fixture.view, f.signal);
      assert.equal(finished.workflow.plan.contractRevision, 'go-v1.4');
      const recovered = await transfer.recover(f.signal);
      assert.equal((await session.entry()).workflow!.noveltyStanding, undefined, 'legacy pass has no structured head');
      const prior = await db.inTransaction(f.store, (tx: any) =>
        db.currentNoveltyAssessment(f.store, finished.workflow.targetCard!.versionId, tx)
      );
      const actor = { ...githubParticipant('Synthetic-Legacy-Reviewer'), roles: ['moderator'], githubUserId: '424297' };
      await db.collectionOf(f.store, 'participants').insertOne(actor);
      const evidence = await db.inTransaction(f.store, (tx: any) =>
        db.storeArtifactContentInSession(
          f.store,
          {
            ownerParticipantId: actor._id,
            originRunId: null,
            originExecutionId: null,
            kind: 'source',
            mediaType: 'text/plain',
            visibility: 'private',
            content: Buffer.from('SYNTHETIC review evidence'),
          },
          tx
        )
      );
      await db.reassessNoveltyAsOperator(f.store, actor._id, {
        idempotencyKey: randomUUID(),
        problemVersionId: prior.target.id,
        priorAssessmentId: prior._id,
        verdict: 'check_incomplete',
        reason: 'SYNTHETIC later material uncertainty',
        evidenceArtifactIds: [evidence._id],
        materialLeads: [],
        resolvedLeadIds: [],
      });
      const workspace = await Workspace.open(finished.workspace!, session.accountId);
      await workspace.publish(transfer, recovered, f.signal);
      const observed = JSON.parse(
        await fs.readFile(path.join(workspace.root, '.ch/novelty/000000000001.json'), 'utf8')
      );
      assert.equal(
        observed.verdict,
        'check_incomplete',
        'publication sees the first head arriving after archive recovery'
      );
      const accounts = new Accounts(path.join(f.scratch, 'empty-client-account.json'));
      const account = await login(accounts, session.service, 'synthetic-journal-less', f.signal);
      const journal = new Journal(path.join(f.scratch, 'empty-client-journal'));
      const resumed = await resumeResearch(
        journal,
        session.service,
        accounts,
        account,
        () => {
          throw new Error('Terminal journal-less resume must never construct a provider');
        },
        fixture.view,
        f.signal
      );
      assert.equal(resumed!.workflow.id, finished.workflow.id);
      assert.equal(resumed!.workflow.noveltyStanding!.verdict, 'check_incomplete');
      assert.equal((await journal.load(account.accountId)).invocations.length, 0);
      const params = { workflowId: finished.workflow.id };
      const ordinary = await session.service.call('getWorkflow', params, undefined, session.receipt, f.signal);
      legacy.researchOperations.getWorkflow.response.parse(ordinary);
      legacy.researchOperations.latestWorkflow.response.parse(
        await session.service.call('latestWorkflow', {}, undefined, session.receipt, f.signal)
      );
      const explicit = await session.service.call('getWorkflow', params, undefined, session.receipt, f.signal, {
        includeNoveltyStanding: '1',
      });
      assert.equal(explicit.workflow.noveltyStanding!.verdict, 'check_incomplete');
      assert.throws(() => legacy.researchOperations.getWorkflow.response.parse(explicit));
      const receipt = await session.service.call(
        'resume',
        params,
        {
          ...session.mutation(randomUUID()),
          workflowRevision: ordinary.workflow.revision,
          workerId: randomUUID(),
          client: { name: 'coldharvest', version: 'synthetic-old', contractRevision: 'go-v1.4' },
        },
        session.receipt,
        f.signal
      );
      legacy.researchOperations.resume.response.parse(receipt);
      assert.equal(receipt.workflow.status, 'completed');
      assert.equal(fixture.calls.length, 4);
    },
    { legacyNext: true }
  );
});

for (const phase of ['preparing', 'solving'])
  test(`real Fastify/Mongo: adverse standing stops selection and server-side ${phase} dispatch without provider work`, {
    timeout: 180_000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const db = await stageEvidencePolicy(f);
        const { session, transfer } = await f.start('openai', false);
        const fixture = await researchFixture(f);
        const execution = new TaskExecution(transfer, fixture.factory);
        for (const role of ['scout', 'novelty', ...(phase === 'solving' ? ['solve_preparation'] : [])]) {
          const task = (await session.refresh(f.signal)).tasks[0];
          assert.equal(task.kind, role);
          const returned = await execution.execute(task.id, taskUserInput(task), f.signal);
          await execution.deliver(returned.prepared, returned.outcome, f.signal);
        }
        const w = await session.refresh(f.signal);
        assert.equal(w.phase, phase);
        const { githubParticipant } = await coupledServer();
        const actor = {
          ...githubParticipant('Synthetic-Preparation-Reviewer'),
          githubUserId: '424298',
          roles: ['moderator'],
        };
        await db.collectionOf(f.store, 'participants').insertOne(actor);
        const evidence = await db.inTransaction(f.store, (tx: any) =>
          db.storeArtifactContentInSession(
            f.store,
            {
              ownerParticipantId: actor._id,
              originRunId: null,
              originExecutionId: null,
              kind: 'source',
              mediaType: 'text/plain',
              visibility: 'private',
              content: Buffer.from('SYNTHETIC review evidence'),
            },
            tx
          )
        );
        await db.reassessNoveltyAsOperator(f.store, actor._id, {
          idempotencyKey: randomUUID(),
          problemVersionId: w.targetCard!.versionId,
          priorAssessmentId: w.noveltyStanding!.assessmentId,
          verdict: 'check_incomplete',
          reason: 'SYNTHETIC manual comparison still needed',
          evidenceArtifactIds: [evidence._id],
          materialLeads: [],
          resolvedLeadIds: [],
        });
        const selected = await selectTarget(execution, fixture.view, f.signal, async () => {
          throw new Error('adverse standing must halt selection');
        });
        assert.equal(selected.state, 'halted');
        await assert.rejects(execution.execute(w.tasks[0].id, taskUserInput(w.tasks[0]), f.signal), {
          code: 'INVALID_TRANSITION',
          operation: 'dispatch',
        });
        const stopped = await researchGo(session, fixture.factory, fixture.view, f.signal);
        assert.equal(stopped.workflow.status, 'paused');
        assert.equal(stopped.workflow.lease, null);
        assert.equal(stopped.workflow.pauseReason, 'participant_interrupted');
        assert(!fixture.output().includes('Continuing the authorized initial round'));
        assert.equal(stopped.workflow.noveltyStanding!.verdict, 'check_incomplete');
        assert.equal(fixture.calls.length, phase === 'solving' ? 3 : 2);
        assert.equal(await db.collectionOf(f.store, 'executions').countDocuments(), fixture.calls.length);
      },
      { next: true }
    );
  });

test('real Fastify/Mongo: post-run reassessment refresh and transfer-only export preserve completion, receipts and proof bytes', {
  timeout: 180_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const db = await stageEvidencePolicy(f);
      const { session } = await f.start('openai', false);
      const fixture = await researchFixture(f, async (_request, research) => {
        if (research.result.kind === 'solve') {
          research.result.resultKind = 'partial_progress';
          research.result.scope = { coverage: 'partial', description: 'SYNTHETIC retained lemma', assumptions: [] };
        }
        return { research };
      });
      const finished = await researchGo(session, fixture.factory, fixture.view, f.signal);
      assert.equal(finished.workflow.status, 'completed');
      assert(finished.workspace);
      const before = await session.entry();
      const result = finished.workflow.results[0]!;
      const proof = path.join(
        finished.workspace,
        'research',
        result.taskId,
        'snapshots',
        result.snapshotId,
        'argument.txt'
      );
      const bytes = await fs.readFile(proof);
      const calls = fixture.calls.length;
      const count = await db.collectionOf(f.store, 'executions').countDocuments();
      const prior = await db.collectionOf(f.store, 'assessments').findOne({
        _id: finished.workflow.noveltyStanding!.assessmentId,
      });
      const { githubParticipant } = await coupledServer();
      const actor = {
        ...githubParticipant('Synthetic-Reassessment-Operator'),
        roles: ['moderator'],
        githubUserId: '424299',
      };
      await db.collectionOf(f.store, 'participants').insertOne(actor);
      const evidence = await db.inTransaction(f.store, (tx: any) =>
        db.storeArtifactContentInSession(
          f.store,
          {
            ownerParticipantId: actor._id,
            originRunId: null,
            originExecutionId: null,
            kind: 'source',
            mediaType: 'text/plain',
            visibility: 'private',
            content: Buffer.from('SYNTHETIC_PRIVATE_OPERATOR_EVIDENCE'),
          },
          tx
        )
      );
      const lead = {
        id: 'later-paper',
        source: {
          url: 'https://example.org/synthetic/private-paper',
          title: 'SYNTHETIC private material paper',
          role: 'prior_art',
          locator: 'Theorem 7',
        },
        access: 'abstract_only',
        disposition: 'unresolved',
        comparison: null,
      };
      const request = {
        idempotencyKey: randomUUID(),
        problemVersionId: prior.target.id,
        priorAssessmentId: prior._id,
        verdict: 'check_incomplete',
        reason: 'SYNTHETIC_PRIVATE_OPERATOR_REASON',
        evidenceArtifactIds: [evidence._id],
        materialLeads: [lead],
        resolvedLeadIds: [],
      };
      const changed = await db.reassessNoveltyAsOperator(f.store, actor._id, request);
      await f.restart();
      const sync = () =>
        syncResearch(
          session.journal,
          session.service,
          session.accountId,
          session.receipt,
          f.signal,
          finished.workspace!
        );
      assert.equal((await sync()).state, 'synced');
      const current = (await session.entry()).workflow!;
      assert.equal(current.status, 'completed');
      assert.equal(current.revision, finished.workflow.revision);
      assert.equal(current.noveltyStanding!.assessmentId, changed.assessment._id);
      assert.equal(current.noveltyStanding!.verdict, 'check_incomplete');
      assert.deepEqual(await fs.readFile(proof), bytes);
      assert.deepEqual((await session.entry()).operations, before.operations);
      const folder = path.join(finished.workspace, '.ch', 'novelty');
      const observations = (await fs.readdir(folder)).filter((name) => /^\d{12}\.json$/.test(name)).sort();
      const latest = await fs.readFile(path.join(folder, observations.at(-1)!), 'utf8');
      assert.equal(JSON.parse(latest).verdict, 'check_incomplete');
      assert(!latest.includes(request.reason));
      assert(!latest.includes(lead.source.url));
      const old = await fs.readFile(path.join(folder, observations[0]!), 'utf8');
      assert.equal(JSON.parse(old).verdict, 'check_passed');
      await db.reassessNoveltyAsOperator(f.store, actor._id, {
        ...request,
        idempotencyKey: randomUUID(),
        priorAssessmentId: changed.assessment._id,
        verdict: 'check_passed',
        resolvedLeadIds: [lead.id],
        materialLeads: [
          {
            ...lead,
            access: 'full_text',
            disposition: 'different_statement',
            comparison: 'SYNTHETIC exact comparison resolves the uncertainty.',
          },
        ],
      });
      assert.equal((await sync()).state, 'synced');
      assert.equal((await session.entry()).workflow!.noveltyStanding!.verdict, 'check_passed');
      assert.equal(await fs.readFile(path.join(folder, observations[0]!), 'utf8'), old);
      assert.deepEqual(await fs.readFile(proof), bytes);
      assert.equal(fixture.calls.length, calls);
      assert.equal(await db.collectionOf(f.store, 'executions').countDocuments(), count);
      assert.equal((await db.reassessNoveltyAsOperator(f.store, actor._id, request)).replayed, true);
    },
    { next: true }
  );
});

for (const provider of ['openai', 'anthropic'] as const)
  test(`real Fastify/Mongo ${provider}: v2 material evidence, trusted date display and lost novelty ACK keep one execution`, {
    timeout: 180_000,
  }, async (t) => {
    await withCoupled(
      t,
      async (f) => {
        const db = await stageEvidencePolicy(f);
        const { session, transfer } = await f.start(provider, false, 'subscription');
        const native = await nativeProfileFixture(f);
        const output = native.scenario.outputs.find((value: any) => value.kind === 'novelty');
        output.retrieval.checkedAt = '2099-01-01T00:00:00.000Z';
        output.retrieval.sources[0].retrievedAt = '1900-01-01T00:00:00.000Z';
        await native.save();
        let execution = new TaskExecution(transfer, native.factory);
        let receipt: any;
        for (const role of ['scout', 'novelty']) {
          const task = (await session.refresh(f.signal)).tasks[0];
          assert.equal(task.kind, role);
          const result = await execution.execute(task.id, taskUserInput(task), f.signal);
          assert.equal(result.outcome.failure, null);
          if (role === 'novelty') {
            assert.deepEqual((result.outcome.research!.result as any).retrieval.materialLeads, []);
            f.loseNext((row: any) => row.path.endsWith('/complete') && row.status === 200);
            await assert.rejects(
              execution.deliver(result.prepared, result.outcome, f.signal),
              /Synthetic lost response/
            );
            receipt = (await session.entry()).operations.find(
              (operation: any) => operation.label === `complete:${result.prepared.request.executionId}`
            );
            assert.equal(receipt.state, 'pending');
            await f.restart();
            execution = new TaskExecution(transfer, () => {
              throw new Error('Retained receipt replay cannot invoke a provider');
            });
            assert.deepEqual((await execution.sync(f.signal)).failures, []);
            const acknowledged = (await session.entry()).operations.find(
              (operation: any) => operation.label === receipt.label
            );
            assert.equal(acknowledged.state, 'acknowledged');
            assert.deepEqual(acknowledged.body, receipt.body);
          } else await execution.deliver(result.prepared, result.outcome, f.signal);
        }
        let text = '';
        const local = new LocalUi({
          invocationCwd: f.scratch,
          commandName: 'ch',
          version: 'test',
          profile: LOCAL_DEVELOPMENT,
          env: {},
          stdout: {
            write: (value) => {
              text += value;
            },
          },
          stderr: {
            write: (value) => {
              text += value;
            },
          },
        });
        const ui = new SelectionUi(local);
        const events: SelectionEvent[] = [];
        const view = {
          event: async (event: SelectionEvent) => {
            events.push(event);
            await ui.event(event);
          },
          continueSearch: async () => {
            throw new Error('No target consent prompt');
          },
        };
        const selected = await selectTarget(execution, view, f.signal, async (_workspace, workflow) => workflow);
        assert.equal(selected.state, 'selected');
        if (selected.state !== 'selected') throw new Error('Expected target');
        const standing = selected.value.noveltyStanding!;
        assert.equal(standing.timing.modelClaimedCheckedAt, '2099-01-01T00:00:00.000Z');
        assert.equal(standing.timing.recordedAt, f.store.now().toISOString());
        assert(text.includes(`Service recorded: ${standing.timing.recordedAt}`));
        assert(text.includes('Model-reported check date (unverified): 2099-01-01T00:00:00.000Z'));
        assert(text.includes('do not establish when each cited source was fetched'));
        assert(!text.includes('SYNTHETIC explicit material leads'));
        assert.equal(events.filter((event) => event.kind === 'selected').length, 1);
        assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 2);
        assert.equal(await db.collectionOf(f.store, 'executions').countDocuments(), 2);
        assert.equal(selected.value.phase, 'preparing');
        await local.close();
      },
      { next: true }
    );
  });

test('real Fastify/Mongo: unsupported prior-resolution claim stays retained with a rejected receipt and no solve or redispatch', {
  timeout: 180_000,
}, async (t) => {
  await withCoupled(
    t,
    async (f) => {
      const db = await stageEvidencePolicy(f);
      const { session, transfer } = await f.start('openai', false, 'subscription');
      const native = await nativeProfileFixture(f);
      const novelty = native.scenario.outputs.find((value: any) => value.kind === 'novelty');
      novelty.verdict = 'prior_resolution_found';
      novelty.retrieval.sources[0].matchesExactStatement = true;
      novelty.retrieval.materialLeads = [];
      await native.save();
      const execution = new TaskExecution(transfer, native.factory);
      const scout = (await session.refresh(f.signal)).tasks[0];
      const first = await execution.execute(scout.id, taskUserInput(scout), f.signal);
      await execution.deliver(first.prepared, first.outcome, f.signal);
      const task = (await session.refresh(f.signal)).tasks[0];
      const returned = await execution.execute(task.id, taskUserInput(task), f.signal);
      assert.equal(returned.outcome.failure, null);
      await assert.rejects(execution.deliver(returned.prepared, returned.outcome, f.signal), {
        code: 'CONTENT_CONFLICT',
        operation: 'complete',
      });
      const before = await session.entry();
      const receipt = before.operations.find(
        (operation: any) => operation.label === `complete:${returned.prepared.request.executionId}`
      );
      assert.equal(receipt.state, 'rejected');
      assert(
        before.uploads.some(
          (upload: any) => upload.label === `output:${returned.prepared.request.executionId}` && upload.artifact
        )
      );
      await f.restart();
      const recovery = new TaskExecution(transfer, () => {
        throw new Error('Rejected evidence recovery must not create a provider');
      });
      const sync = await recovery.sync(f.signal);
      assert(sync.failures.some((failure: any) => failure.error.code === 'CONTENT_CONFLICT'));
      const after = await session.refresh(f.signal);
      assert.equal(after.targetCard, null);
      assert.equal(after.noveltyStanding, undefined);
      assert.equal(await db.collectionOf(f.store, 'assessments').countDocuments({ 'payload.kind': 'novelty' }), 0);
      assert.equal(await db.collectionOf(f.store, 'executions').countDocuments(), 2);
      assert.equal((await native.audit()).filter((row) => row.kind === 'dispatch').length, 2);
      const inventory = await transfer.recover(f.signal);
      assert(inventory.entries.some((entry: any) => entry.taskId === task.id));
    },
    { next: true }
  );
});
