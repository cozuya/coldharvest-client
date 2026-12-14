// Opt-in source-only qualification. The installed client never loads this helper or a server checkout.
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { canonicalTransportJson, transportLimits } from '@coldharvest/contracts/go-v1';
import { DevelopmentService } from '../../src/development/service.ts';
import { createNodeHttpClient, type HttpClient } from '../../src/http.ts';
import { Journal, newInvocation } from '../../src/persistence/journal.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { EvidenceTransfer } from '../../src/workflow/transfer.ts';
import { EvidenceStore } from '../../src/persistence/evidence.ts';
import { coupledServer } from './coupled-server.mts';
import { sharedMongo } from './coupled-mongo.mts';
import { CoupledProfile } from './coupled-profile.mts';

export async function withCoupled(
  t: TestContext,
  work: (fixture: any) => Promise<void>,
  options: {
    adminScout?: boolean;
    profiles?: boolean;
    next?: boolean;
    legacyNext?: boolean;
    // Issue 28 B07: the staged go-v1.6 policy (local-models.v5) and a go-v1.6 client.
    compact?: boolean;
    // #41 B06: the staged resolver-capable policy (local-models.v6) for go-v1.7 `target`.
    target?: boolean;
    // #46 B09: the go-v1.8 local-models.v7 policy (every route on; computation off) for go-v1.8 starts (history).
    v7?: boolean;
    // #48 B07: the go-v1.9 local-models.v8 policy (every route on; computation off) for go-v1.9 starts (history).
    v8?: boolean;
    // #54 B05: the go-v1.10 local-models.v9 policy (every route on; computation off) for go-v1.10 starts.
    v9?: boolean;
    wallClock?: boolean;
  } = {}
) {
  const profileTiming = new CoupledProfile(t.name);
  const {
    root,
    db,
    readConfig,
    createApp,
    historicalOwner,
    githubParticipant,
    publishSyntheticLocalPolicies,
    publishSyntheticProfilePolicy,
    publishSyntheticNextPolicy,
  } = await profileTiming.measure('load', coupledServer);
  const shared = await sharedMongo();
  let databases: string[] = [];
  const controller = new AbortController();
  const abort = () => controller.abort();
  t.signal.addEventListener('abort', abort, { once: true });
  if (t.signal.aborted) abort();
  // File workers run cases serially: Date.now and the optional fsync profiler are process-local.
  const fixtureWork = async ({ config, environment, signal }: any) => {
    const target = db.localDatabaseTarget({
      mongoPort: config.mongoPort,
      testInstance: environment.CH_TEST_INSTANCE,
    });
    if (target.kind !== 'test') throw new Error('Coupled fixtures require an isolated test database pair.');
    databases = [target.structured, target.private];
    const client = db.createTargetClient(target);
    let clock = new Date();
    const startedAt = performance.now();
    // Long installed commands run in separate processes with real clocks. Let only
    // those explicit fixtures advance naturally; virtual-clock cases stay isolated.
    const now = () => new Date(clock.getTime() + (options.wallClock ? performance.now() - startedAt : 0));
    // The real fixed-loopback client and server share a host clock. Keep virtual
    // lease expiry consistent on both sides within this isolated worker process.
    t.mock.method(Date, 'now', () => now().getTime());
    const store = db.openStore(client, target, { now });
    const scratch = await fs.mkdtemp(path.join(shared.directory, 'ch-coupled-'));
    const probe = await fs.open(path.join(scratch, 'sync-probe'), 'wx');
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const originalSync = prototype.sync;
    const timedSync = function (this: fs.FileHandle) {
      return profileTiming.operation('fsync', () => originalSync.call(this));
    };
    if (process.env.COLDHARVEST_TEST_PROFILE) prototype.sync = timedSync;
    let app: any;
    try {
      await profileTiming.measure('migrations', () =>
        db.applyMigrations(client, target, db.loadMigrations(), { signal })
      );
      const seedStarted = performance.now();
      const owner = historicalOwner();
      await db.collectionOf(store, 'participants').insertOne(owner);
      await publishSyntheticLocalPolicies(store);
      // A new immutable synthetic model policy uses the adapter-supported effort. Model IDs
      // remain synthetic; every provider request is handled by a deterministic local fixture.
      await db.inTransaction(store, async (session: any) => {
        const content = Buffer.from(
          canonicalTransportJson({
            format: 'coldharvest.local-models.v1',
            providers: Object.fromEntries(
              ['openai', 'anthropic'].map((provider) => [
                provider,
                {
                  modelId: `synthetic-${provider}`,
                  effort: 'high',
                  capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
                },
              ])
            ),
          })
        );
        const artifact = await db.storeArtifactContentInSession(
          store,
          {
            content,
            mediaType: 'application/json',
            visibility: 'private',
            kind: 'other',
            ownerParticipantId: null,
            originRunId: null,
            originExecutionId: null,
          },
          session
        );
        const policy = await db.insertValidated(
          store,
          'policies',
          {
            _id: randomUUID(),
            schemaVersion: 1,
            createdAt: clock,
            kind: 'models',
            version: 'coupled-fixture-v1',
            contentSha256: artifact.sha256,
            fullPolicyArtifactId: artifact._id,
            effectiveAt: clock,
            retiredAt: null,
          },
          session
        );
        await db
          .collectionOf(store, 'local_policy_selectors')
          .updateOne(
            { _id: 'models' },
            { $set: { policyId: policy._id, updatedAt: clock }, $inc: { revision: 1 } },
            { session }
          );
      });
      if (options.profiles) await publishSyntheticProfilePolicy(store);
      if (
        options.next ||
        options.legacyNext ||
        options.compact ||
        options.target ||
        options.v7 ||
        options.v8 ||
        options.v9
      )
        await publishSyntheticNextPolicy(
          store,
          undefined,
          { openai: false, anthropic: false },
          options.v9
            ? 'v9'
            : options.v8
              ? 'v8'
              : options.v7
                ? 'v7'
                : options.target
                  ? 'target'
                  : options.compact
                    ? 'compact'
                    : !options.legacyNext
        );
      profileTiming.phases.seed = performance.now() - seedStarted;
      const setupStarted = performance.now();
      const secret = path.join(scratch, 'secret'),
        archive = path.join(scratch, 'archive');
      await fs.writeFile(secret, randomBytes(32), { mode: 0o600 });
      await fs.mkdir(archive, { mode: 0o700 });
      // The bound ephemeral port is filled in before the first request; Host validation stays real.
      const settings = {
        ...readConfig({
          ...environment,
          CH_DEV_PARTICIPANT_ID: owner._id,
          CH_DEV_ADMIN_SCOUT: options.adminScout === false ? 'false' : 'true',
          CH_DEV_SESSION_SECRET_FILE: secret,
          CH_ARTIFACT_ROOT: archive,
        }),
      };
      const serverExchanges: {
        method: string;
        path: string;
        status: number;
        at: number;
        executionId?: string;
        artifactSha256?: string;
      }[] = [];
      let httpPort = 0;
      const restart = async () => {
        await app?.close();
        app = createApp(
          settings,
          {
            store,
            async probe() {
              await client.db('admin').command({ ping: 1 });
            },
            async close() {},
          },
          false
        );
        app.addHook('onResponse', async (request: any, reply: any) => {
          let body = request.body;
          if (Buffer.isBuffer(body) && request.headers['content-type'] === 'application/json') {
            try {
              body = JSON.parse(body.toString('utf8'));
            } catch {
              body = null;
            }
          }
          serverExchanges.push({
            method: request.method,
            path: request.url,
            status: reply.statusCode,
            at: Date.now(),
            ...(body?.clientExecutionId ? { executionId: body.clientExecutionId } : {}),
            ...(body?.artifact?.sha256 ? { artifactSha256: body.artifact.sha256 } : {}),
          });
        });
        await app.listen({ host: settings.host, port: 0 });
        httpPort = app.server.address().port;
        settings.port = httpPort;
      };
      await restart();
      const exchanges: { method: string; path: string; body: unknown; status: number }[] = [];
      const network = createNodeHttpClient({ timeoutMs: 10000, maxBodyBytes: transportLimits.chunkBytes });
      let lose: ((exchange: (typeof exchanges)[number]) => boolean) | undefined;
      let failBefore: ((pathname: string) => boolean) | undefined;
      const http: HttpClient = {
        async request(url, message, abort) {
          if (url.origin !== 'http://127.0.0.1:3030') throw new Error('Unexpected client destination.');
          if (failBefore?.(url.pathname)) {
            failBefore = undefined;
            throw new Error('Synthetic interruption before request reached server.');
          }
          const local = new URL(url);
          local.port = String(httpPort);
          const result = await profileTiming.operation('http', () => network.request(local, message, abort));
          const exchange = {
            method: message.method,
            path: url.pathname,
            body:
              message.body && message.headers['content-type'] === 'application/json'
                ? JSON.parse(Buffer.from(message.body).toString())
                : null,
            status: result.status,
          };
          exchanges.push(exchange);
          if (lose?.(exchange)) {
            lose = undefined;
            throw new Error('Synthetic lost response after server commit.');
          }
          return result;
        },
      };
      const profile = {
        kind: 'development' as const,
        label: 'LOCAL DEVELOPMENT' as const,
        backendOrigin: 'http://127.0.0.1:3030',
        version: '0.0.0-dev.0',
      };
      const service = new DevelopmentService(profile, http);
      const mutation = () => ({ protocol: 'go-v1' as const, idempotencyKey: randomUUID() });
      const login = await service.call(
        'devLogin',
        {},
        { ...mutation(), client: { name: 'coldharvest' as const, version: 'coupled-fixture' } },
        null,
        signal
      );
      const start = async (
        provider: 'anthropic' | 'openai' = 'anthropic',
        both = false,
        mode: 'api_key' | 'subscription' = 'api_key'
      ) => {
        const journal = new Journal(path.join(scratch, `journal-${randomUUID()}`));
        const invocation = newInvocation({ kind: 'go', path: null }, scratch);
        const fresh = await service.call(
          'devLogin',
          {},
          { ...mutation(), client: { name: 'coldharvest' as const, version: 'coupled-fixture' } },
          null,
          signal
        );
        const request = {
          ...mutation(),
          invocationId: invocation.invocationId,
          workerId: invocation.workerId,
          client: {
            name: 'coldharvest' as const,
            version: 'coupled-fixture',
            ...(options.legacyNext
              ? { contractRevision: 'go-v1.4' as const }
              : options.v9
                ? { contractRevision: 'go-v1.10' as const }
                : options.v8
                  ? { contractRevision: 'go-v1.9' as const }
                  : options.v7
                    ? { contractRevision: 'go-v1.8' as const }
                    : options.target
                      ? { contractRevision: 'go-v1.7' as const }
                      : options.compact
                        ? { contractRevision: 'go-v1.6' as const }
                        : options.next
                          ? { contractRevision: 'go-v1.5' as const }
                          : options.profiles
                            ? { contractRevision: 'go-v1.3' as const }
                            : {}),
          },
          settings: {
            baseRevision: fresh.settings.revision,
            change: {
              modes: {
                openai: both || provider === 'openai' ? mode : ('disabled' as const),
                anthropic: both || provider === 'anthropic' ? mode : ('disabled' as const),
              },
              defaultProvider: provider,
            },
          },
        };
        invocation.startKey = request.idempotencyKey;
        invocation.startRequest = request;
        await journal.create(login.participant.id, invocation);
        const result = await service.call('startGo', {}, request, login.receipt, signal);
        await journal.update(login.participant.id, invocation.invocationId, (value) => {
          value.workflow = result.workflow;
        });
        const session = new ResearchSession(
          journal,
          service,
          login.participant.id,
          login.receipt,
          invocation.invocationId
        );
        const transfer = new EvidenceTransfer(
          session,
          new EvidenceStore(path.join(scratch, 'evidence'), login.participant.id, invocation.invocationId)
        );
        return { session, transfer, workflow: result.workflow };
      };
      profileTiming.phases.serverSetup = performance.now() - setupStarted;
      await profileTiming.measure('workflow', () =>
        work({
          root,
          scratch,
          store,
          db,
          service,
          http,
          login,
          signal,
          exchanges,
          serverExchanges,
          get port() {
            return httpPort;
          },
          start,
          restart,
          newAccount: async () => {
            const participant = githubParticipant('Synthetic-Other');
            await db.collectionOf(store, 'participants').insertOne(participant);
            settings.developmentIdentity!.participantId = participant._id;
            await restart();
            return participant._id;
          },
          loseNext: (predicate: typeof lose) => {
            lose = predicate;
          },
          failBeforeNext: (predicate: typeof failBefore) => {
            failBefore = predicate;
          },
          advance: (ms: number) => {
            clock = new Date(clock.getTime() + ms);
          },
          mutation,
        })
      );
    } finally {
      if (prototype.sync === timedSync) prototype.sync = originalSync;
      // Settle every cleanup action even if closing the app or dropping a database fails.
      await profileTiming.measure('caseCleanup', async () => {
        const errors: unknown[] = [];
        for (const action of [
          () => app?.close(),
          ...databases.map((name) => () => client.db(name).dropDatabase()),
          () => client.close(),
          () => fs.rm(scratch, { recursive: true, force: true }),
        ]) {
          try {
            await action();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length) throw new AggregateError(errors, 'Coupled case cleanup failed.');
      });
    }
  };
  const instance = randomBytes(6).toString('hex');
  const environment = {
    NODE_ENV: 'test',
    CH_TEST_INSTANCE: instance,
    CH_PORT: '1',
    CH_MONGO_PORT: String(shared.port),
  };
  const pending = fixtureWork({ config: readConfig(environment), environment, signal: controller.signal });
  // Node timeouts do not await the test callback. Drain it before removing any resources.
  t.after(async () => {
    abort();
    try {
      await pending;
    } catch {
      /* Original test failure is reported by node:test. */
    }
    t.signal.removeEventListener('abort', abort);
    await profileTiming.report({ databases, mongo: 'shared' });
  });
  await pending;
}
