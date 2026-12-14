import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { withCoupled } from '../helpers/coupled.mts';
import { researchFixture } from '../helpers/research.mts';
import { startGo } from '../../src/workflow/entry.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import path from 'node:path';
import type { HttpClient } from '../../src/http.ts';
import { run } from '../helpers/go-v1-app.mts';
import { resumeResearch } from '../../src/workflow/resume.ts';
import { researchGo } from '../../src/workflow/go.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { ready, exhausted } from '../helpers/resume-fixture.mts';

for (const gap of ['quarantined', 'missing', 'quarantined unknown'] as const)
  test(`real Fastify/Mongo: resume preserves ${gap} evidence and obeys the acknowledged outcome`, {
    timeout: 180000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      let first = true;
      const fixture = await researchFixture(f, async (_request, research) => {
        if (!first) return { research };
        first = false;
        return gap === 'quarantined unknown' ? new Response('SYNTHETIC unknown failure', { status: 503 }) : exhausted();
      });
      const { account, journal, options } = await ready(f, fixture);
      let affected = '',
        preserved: Buffer | undefined;
      const factory: typeof fixture.factory = (task, root) => {
        const normal = fixture.factory(task, root);
        return {
          ...normal,
          async dispatch(...args) {
            const outcome = await normal.dispatch(...args);
            if (!affected) {
              const directory = args[0].directory;
              if (gap === 'missing') {
                const receipt = JSON.parse(await fs.readFile(path.join(directory, 'outcome.json'), 'utf8'));
                assert(receipt.captures.length > 0);
                affected = path.join(directory, receipt.captures[0].name);
                preserved = await fs.readFile(affected);
                await fs.unlink(affected);
              } else {
                affected = path.join(directory, 'response-1.pending.sse');
                preserved = Buffer.from('SYNTHETIC undecodable private capture');
                await fs.writeFile(affected, preserved, { mode: 0o600 });
              }
            }
            return outcome;
          },
        };
      };
      assert.equal(await run(['go'], fixture.context, { ...options, executorFactory: factory }), 4, fixture.output());
      const initial = (await journal.latest(account.accountId))!;
      const id = initial.executions[0]!.clientExecutionId;
      assert(
        initial.operations?.some(
          (operation) => operation.label === `failure:${id}` && operation.state === 'acknowledged'
        )
      );
      const outputBoundary = fixture.output().length;
      assert.equal(
        await run(['resume'], fixture.context, options),
        gap === 'quarantined unknown' ? 4 : 0,
        fixture.output()
      );
      assert.equal(
        fixture.calls.filter((value) => value.request.task.kind === 'scout').length,
        gap === 'quarantined unknown' ? 1 : 2
      );
      const resumed = (await journal.latest(account.accountId))!;
      assert(resumed.executions[0]![gap === 'missing' ? 'missingCapture' : 'quarantinedCapture']);
      assert.match(
        fixture.output().slice(outputBoundary),
        gap === 'missing' ? /research archive is incomplete/ : /raw bytes are not centrally archived/
      );
      if (gap === 'missing') await assert.rejects(fs.stat(affected), { code: 'ENOENT' });
      else assert.deepEqual(await fs.readFile(affected), preserved);
    });
  });
test('real Fastify/Mongo: completed archive recovery renews its transfer-only lease past the original expiry', {
  timeout: 180000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    let transfer: EvidenceTransfer,
      holding = false,
      resuming = false,
      waited = false;
    let holdHeartbeat = false,
      heldExpiry: number | null = null,
      renewedExpiry: number | null = null;
    const releaseHeartbeat = Promise.withResolvers<void>();
    const fixture = await researchFixture(f, async (request, research) => {
      if (request.task.kind === 'solve') {
        holding = true;
        try {
          await assert.rejects(
            transfer.upload(
              request.task.id,
              'SYNTHETIC delayed research evidence',
              await transfer.store.put(Buffer.from('SYNTHETIC delayed evidence')),
              'research_output',
              () => transfer.session.authority(f.signal),
              f.signal
            ),
            /SYNTHETIC unavailable chunk/
          );
        } finally {
          holding = false;
        }
      }
      return { research };
    });
    const { account, accounts, journal } = await ready(f, fixture);
    const entry = await startGo(
      accounts,
      journal,
      f.service,
      (await accounts.active())!,
      fixture.context.version,
      f.scratch,
      null,
      f.signal
    );
    const session = new ResearchSession(
      journal,
      f.service,
      account.accountId,
      account.receipt!,
      entry.invocationId,
      entry.workerId
    );
    transfer = new EvidenceTransfer(
      session,
      new EvidenceStore(path.join(path.dirname(journal.root), 'evidence'), account.accountId, entry.invocationId)
    );
    const original = f.http.request.bind(f.http);
    f.http.request = async (url: URL, message: Parameters<HttpClient['request']>[1], signal: AbortSignal) => {
      if (holding && message.method === 'PUT') throw new Error('SYNTHETIC unavailable chunk');
      if (resuming && !waited && message.method === 'GET' && /^\/v1\/artifacts\/[^/]+$/.test(url.pathname)) {
        const workflow = await session.refresh(signal);
        if (workflow.lease && workflow.lease.workerId !== entry.workerId) {
          waited = true;
          const before = f.exchanges.filter((exchange: any) => exchange.path.endsWith('/heartbeat')).length;
          // Hold a heartbeat computed before the clock advance, then deliver it
          // afterward. Its acknowledgment alone cannot prove a later expiry.
          holdHeartbeat = true;
          try {
            for (let i = 0; i < 500 && heldExpiry === null; i++) await delay(10, undefined, { signal });
            assert.equal(heldExpiry, Date.parse(workflow.lease.expiresAt));
            f.advance(80000);
            releaseHeartbeat.resolve();
            const pastOriginalExpiry = Date.now() + 20000;
            for (let i = 0; i < 500 && (renewedExpiry ?? 0) <= pastOriginalExpiry; i++)
              await delay(10, undefined, { signal });
            assert(
              (renewedExpiry ?? 0) > pastOriginalExpiry,
              'completed archive transfer must extend its lease beyond the next clock advance'
            );
            assert(f.exchanges.filter((exchange: any) => exchange.path.endsWith('/heartbeat')).length >= before + 2);
            f.advance(20000);
          } finally {
            releaseHeartbeat.resolve();
          }
        }
      }
      const reply = await original(url, message, signal);
      if (message.method === 'POST' && url.pathname.endsWith('/heartbeat') && reply.status === 200) {
        renewedExpiry = Date.parse(JSON.parse(Buffer.from(reply.body).toString()).workflow.lease.expiresAt);
        if (holdHeartbeat) {
          holdHeartbeat = false;
          heldExpiry = renewedExpiry;
          await releaseHeartbeat.promise;
        }
      }
      return reply;
    };
    const result = await researchGo(session, fixture.factory, fixture.view, f.signal);
    assert.equal(result.workflow.status, 'completed');
    assert.equal(result.workflow.archive, 'pending');
    const calls = fixture.calls.length;
    f.advance(120000);
    resuming = true;
    const recovered = await resumeResearch(
      journal,
      f.service,
      accounts,
      (await accounts.active())!,
      fixture.factory,
      fixture.view,
      f.signal,
      20
    );
    assert(waited);
    assert.equal(recovered!.workflow.archive, 'complete');
    assert.equal(recovered!.workflow.lease, null);
    assert.equal(fixture.calls.length, calls);
    assert(
      (await session.entry()).uploads.find((upload) => upload.label === 'SYNTHETIC delayed research evidence')!
        .finalized
    );
  });
});
