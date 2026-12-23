// Opt-in source-only qualification of the go-v2 client modules against the pinned go-v2.1 server (Fastify and
// an isolated Mongo database pair per case). The installed client never loads this helper or a server checkout.
// Policies are synthetic and staged only in the disposable database; no provider is called.
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { researchContractRevision, transportLimits } from '@coldharvest/contracts/go-v2';
import { createNodeHttpClient, type HttpClient } from '../../src/http.ts';
import { LaunchJournal, newLaunchInvocation } from '../../src/launch/journal.ts';
import { launchMutation, LaunchService } from '../../src/launch/service.ts';
import { LaunchSession } from '../../src/launch/session.ts';
import { launchEvidenceStore, LaunchTransfer } from '../../src/launch/transfer.ts';
import { launchServer } from './coupled-server.mts';
import { sharedMongo } from './coupled-mongo.mts';

export const launchClientIdentity = {
  name: 'coldharvest' as const,
  version: '0.0.0-coupled-fixture',
  contractRevision: researchContractRevision,
};
export type Exchange = { method: string; path: string; body: any; status: number };
export type LaunchFixture = Awaited<ReturnType<typeof fixture>>;
type Routes = { provider: 'openai' | 'anthropic'; mode: 'subscription' | 'api_key' }[];
export interface LaunchCoupledOptions {
  /** Stage a reviewed operator policy in this disposable fixture instead of the default synthetic drafts. */
  policyDrafts?: (server: Awaited<ReturnType<typeof launchServer>>, defaults: any[]) => any[];
  /** Rehearse imports into the fresh migrated destination before normal account/policy fixtures exist. */
  beforeSeed?: (context: {
    server: Awaited<ReturnType<typeof launchServer>>;
    store: any;
    port: number;
    cleanup: (action: () => Promise<unknown>) => void;
  }) => Promise<void>;
  /** The shared clock keeps running in real time (plus any `advance`), for clients in other processes. */
  wallClock?: boolean;
  /** Read website capabilities from the same migrated registry as the client. */
  website?: boolean;
  /** Use the supported isolated website launcher's explicit research configuration. */
  websiteResearch?: boolean;
  /**
   * #150: with `website`, every request arrives as the website proxy forwards it, from this client address (the
   * proxy secret and `x-forwarded-for`), so the server budgets it rather than exempting loopback.
   */
  provenAddress?: string;
  /** Activate the post-solve lanes for tests of the installed novelty command. */
  noveltyCheck?: boolean;
  helpers?: boolean;
  /** Activate the verification lanes in the disposable policy. */
  formalize?: boolean;
  /** Activate the publication lane in the disposable policy. */
  publish?: boolean;
  /** U3 (go-v2.44): publish this conversion to a $200-plan week in the disposable policy. */
  usageConversion?: unknown;
  /** The account's routes, the first provider being its default. Both subscription routes when omitted. */
  routes?: Routes;
  /**
   * Synthetic seed inventory parts on the menu (default 4). Since #157 every GO ranks the seed inventory and the
   * service ends one with nothing left, so the scout of an ordinary case ranks these; 0 leaves the inventory empty.
   */
  inventory?: number;
  /** Client-go S: changes to every synthetic inventory part, such as a missing locator a scout may retrieve for. */
  inventoryOverrides?: (base: any) => Record<string, unknown>;
}

/**
 * Synthetic seed inventory parts `numbers` in one website discipline (the seed maps its labels to those keys), as
 * the seed exporter writes them: open problems on the menu.
 */
async function insertInventory(
  server: Awaited<ReturnType<typeof launchServer>>,
  inventory: any,
  numbers: readonly number[],
  at: Date,
  discipline = 'Mathematics',
  overrides: (base: any) => Record<string, unknown> = () => ({})
) {
  const base = server.inventoryContent();
  await inventory.insertMany(
    numbers.map((n) =>
      server.inventoryPart({
        id: inventoryPartId(n),
        at,
        content: server.inventoryContent({
          itemId: `synthetic-source:problems/${n}`,
          title: inventoryTitle(n),
          statement: {
            text: `Is synthetic inventory problem ${n} true for every positive integer $n$?`,
            truncated: false,
          },
          fields: { ...base.fields, original: [discipline], keys: [discipline.toLowerCase()], unmapped: [] },
          status: { ...base.status, source: `synthetic-source:problems/${n}` },
          sources: [
            { source: 'synthetic-source', record: `problems/${n}`, url: `https://example.org/synthetic/problems/${n}` },
          ],
          edition: { ...base.edition, locator: `problems/${n}.md` },
          ...overrides(base),
        }),
      })
    )
  );
}
/** More seed inventory parts in a case's research database, in one discipline (`Physics`, `Chemistry`…). */
export const addInventory = (
  f: LaunchFixture,
  numbers: readonly number[],
  discipline: string,
  overrides?: (base: any) => Record<string, unknown>
) => insertInventory(f.server, f.collection('inventory'), numbers, new Date(), discipline, overrides);
/**
 * A top-level website discipline in the case's field registry, as setup and `--field` offer them (#157). Server
 * migration 0049 registers the catalog's thirty disciplines in every fresh database, so one of those is reused.
 */
export async function addDiscipline(f: LaunchFixture, key: string, label: string) {
  const registered = await f.collection('fields').findOne({ key });
  if (registered) return registered._id as string;
  const fixture = (await f.collection('fields').findOne({ key: 'mathematics' }))!;
  const id = randomUUID();
  await f
    .collection('fields')
    .insertOne({ ...fixture, _id: id, key, label, aliases: [], lookupKeys: [key], parentIds: [] });
  return id;
}
/** The id of the `n`th default inventory part (1-based). */
export const inventoryPartId = (n: number) => `synthetic-source:problems/${n}#main#a`;
/** Its title, as the promoted target carries it. */
export const inventoryTitle = (n: number) => `Synthetic inventory problem ${n}`;

async function fixture(
  t: TestContext,
  signal: AbortSignal,
  scratch: string,
  shared: { port: number },
  cleanup: (() => Promise<unknown>)[],
  options: LaunchCoupledOptions
) {
  const server = await launchServer();
  const target = server.launchTarget(shared.port, randomBytes(6).toString('hex')),
    client = server.launchClient(target);
  cleanup.push(
    () => client.close(),
    () => client.db(target.secrets).dropDatabase(),
    () => client.db(target.research).dropDatabase()
  );
  let clock = new Date();
  const startedAt = performance.now();
  // The real fixed-loopback client and the server share a host clock. Lease and session expiry stay
  // consistent on both sides of this isolated worker process. With `wallClock` that clock also runs: a
  // client in another process (the installed CLI) reads real time, and a frozen service clock would make
  // every lease it grants look expired to that client once the test had run for a lease's length.
  const now = () => new Date(clock.getTime() + (options.wallClock ? performance.now() - startedAt : 0));
  t.mock.method(Date, 'now', () => now().getTime());
  const store = server.openLaunchStore(client, target, { now });
  await server.applyLaunchMigrations(client, target);
  await options.beforeSeed?.({ server, store, port: shared.port, cleanup: (action) => void cleanup.push(action) });
  const fixtures = server.launchFixtures();
  const routes: Routes = options.routes ?? [
    { provider: 'openai', mode: 'subscription' },
    { provider: 'anthropic', mode: 'subscription' },
  ];
  const owner = await server.launchTransaction(store, async (tx: unknown) => {
    await server.insertLaunch(store, 'fields', fixtures.fields, tx);
    // Server de4b899 (#157): the registry offers only the website's top-level disciplines. The synthetic field stays
    // in an all-fields selection, as imported catalog fields do. Migration 0049 registers every discipline, Mathematics
    // included; this insert is for a database without it.
    if (!(await server.launchCollection(store, 'fields').findOne({ key: 'mathematics' }, { session: tx })))
      await server.insertLaunch(
        store,
        'fields',
        {
          ...fixtures.fields,
          _id: randomUUID(),
          key: 'mathematics',
          label: 'Mathematics',
          aliases: [],
          lookupKeys: ['mathematics'],
        },
        tx
      );
    return server.insertLaunch(
      store,
      'participants',
      {
        ...fixtures.participants,
        roles: ['participant', 'admin'],
        providers: routes,
        defaultProvider: routes[0]!.provider,
      },
      tx
    );
  });
  const parts = options.inventory ?? 4;
  if (parts > 0)
    await insertInventory(
      server,
      server.launchCollection(store, 'inventory'),
      Array.from({ length: parts }, (_, index) => index + 1),
      clock,
      undefined,
      options.inventoryOverrides
    );
  const defaults = server.stageLaunchPolicyDrafts(
    routes.map((choice) => ({
      model: {
        ...choice,
        modelId: `synthetic-${choice.provider}`,
        effort: 'high',
        capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
      },
      thinking: 'provider_default',
      computation: server.defaultLaunchComputation(),
    })),
    'synthetic-workflows',
    {
      noveltyCheck: options.noveltyCheck === true,
      helpers: options.helpers === true,
      formalize: options.formalize === true,
      publish: options.publish === true,
      ...(options.usageConversion ? { usageConversion: options.usageConversion } : {}),
    }
  );
  const drafts = options.policyDrafts?.(server, defaults) ?? defaults;
  await server.launchTransaction(store, async (tx: unknown) => {
    const policies = await server.publishLaunchPolicyDrafts(store, drafts, tx, owner._id);
    await server.insertLaunch(
      store,
      'policy_selectors',
      {
        ...server.documentBase(clock),
        key: 'launch',
        revision: 1,
        policyIds: policies.map((p: { _id: string }) => p._id),
        updatedAt: clock,
      },
      tx
    );
  });
  const secret = path.join(scratch, 'secret');
  await fs.writeFile(secret, randomBytes(32), { mode: 0o600 });
  const environment = {
    NODE_ENV: 'test',
    CH_TEST_INSTANCE: target.research.replace('coldharvest_test_', ''),
    CH_PORT: '1',
    CH_MONGO_PORT: String(shared.port),
  };
  const settings = {
    ...server.readConfig(environment),
    developmentIdentity: { participantId: owner._id, adminScout: true, secretFile: secret },
  };
  let website: ReturnType<typeof server.readWebsiteConfig> | undefined;
  let proxied: Record<string, string> = {};
  if (options.provenAddress !== undefined && !options.website) throw new Error('A proven address needs the website.');
  if (options.website) {
    await server.openWebsite(store);
    const proxySecretFile = path.join(scratch, 'website-proxy-secret');
    const proxySecret = randomBytes(32);
    await fs.writeFile(proxySecretFile, proxySecret, { mode: 0o600 });
    if (options.provenAddress !== undefined)
      proxied = { 'x-ch-proxy-secret': proxySecret.toString('base64url'), 'x-forwarded-for': options.provenAddress };
    if (options.websiteResearch) {
      const stack = server.stackEnvironment(
        {
          instance: environment.CH_TEST_INSTANCE,
          ports: { web: 3000, api: 3030, mongo: shared.port, emulator: 3041 },
          stateDirectory: scratch,
          webMode: 'development',
          environment: {
            CH_WEBSITE_RESEARCH_PARTICIPANT_ID: owner._id,
            CH_WEBSITE_RESEARCH_SESSION_SECRET_FILE: secret,
          },
        },
        proxySecretFile
      );
      Object.assign(settings, stack.config);
      website = stack.website;
    } else {
      website = server.readWebsiteConfig({
        ...environment,
        CH_WEBSITE_ENABLED: '1',
        CH_WEB_PROXY_SECRET_FILE: proxySecretFile,
      });
    }
  }
  let app: any,
    httpPort = 0;
  cleanup.push(async () => app?.close());
  // #164: `stop` takes the API down (its port then refuses connections) until `start` serves it again, on a new port.
  const stop = async () => {
    await app?.close();
    app = undefined;
  };
  const serveApp = async () => {
    app = server.createApp(settings, { store, async probe() {}, async close() {} }, false, website);
    await app.listen({ host: settings.host, port: 0 });
    httpPort = app.server.address().port;
    settings.port = httpPort;
  };
  const restart = async () => {
    await stop();
    await serveApp();
  };
  await restart();
  const exchanges: Exchange[] = [];
  const network = createNodeHttpClient({ timeoutMs: 10000, maxBodyBytes: transportLimits.chunkBytes });
  let lose: ((exchange: Exchange) => boolean) | undefined,
    failBefore: ((exchange: { method: string; path: string }) => boolean) | undefined,
    refuse:
      | {
          matches: (exchange: { method: string; path: string }) => boolean;
          seconds: number;
          left: number;
          done: number;
        }
      | undefined;
  const http: HttpClient = {
    async request(url, message, abort) {
      if (url.origin !== 'http://127.0.0.1:3030') throw new Error('Unexpected client destination.');
      if (failBefore?.({ method: message.method, path: url.pathname }))
        throw new Error('Synthetic interruption before the request reached the server.');
      // A spent request budget: the service refuses before any work, naming how long to wait (#150).
      if (refuse && refuse.left > 0 && refuse.matches({ method: message.method, path: url.pathname })) {
        refuse.left--;
        refuse.done++;
        const requestId = randomUUID();
        const error = { code: 'RATE_LIMITED', message: 'Too many requests.', currentRevision: null };
        return {
          status: 429,
          mediaType: 'application/json',
          requestIdHeader: requestId,
          body: Buffer.from(
            JSON.stringify({ protocol: 'go-v2', requestId, error: { ...error, retryAfterSeconds: refuse.seconds } })
          ),
        };
      }
      const local = new URL(url);
      local.port = String(httpPort);
      const result = await network.request(local, { ...message, headers: { ...message.headers, ...proxied } }, abort);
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
        throw new Error('Synthetic lost response after the server committed.');
      }
      return result;
    },
  };
  const service = new LaunchService(
    { kind: 'development', label: 'LOCAL DEVELOPMENT', backendOrigin: 'http://127.0.0.1:3030' },
    http
  );
  const login = () =>
    service.call('devLogin', {}, { ...launchMutation(randomUUID()), client: launchClientIdentity }, null, signal);
  const account = await login();
  /** A journaled invocation started over HTTP, with its session and transfer. */
  const start = async (command: 'go' | 'target' | 'seed' = 'go', extra: Record<string, unknown> = {}) => {
    const journal = new LaunchJournal(path.join(scratch, `journal-${randomUUID()}`));
    const invocation = newLaunchInvocation(
      command === 'seed'
        ? { kind: 'seed', count: 1 }
        : command === 'go'
          ? { kind: 'go', path: null }
          : { kind: command },
      scratch
    );
    const request = {
      ...launchMutation(invocation.startKey),
      client: launchClientIdentity,
      invocationId: invocation.invocationId,
      workerId: invocation.workerId,
      settings: { baseRevision: account.settings.revision, change: null },
      routes,
      ...(command === 'go'
        ? { scouting: null }
        : command === 'seed'
          ? { scouting: null, count: 1 }
          : { text: 'Synthetic target text.', screenProvider: null }),
      ...extra,
    };
    invocation.startRequest = request as typeof invocation.startRequest;
    await journal.create(account.participant.id, invocation);
    const operation = command === 'go' ? 'startGo' : command === 'seed' ? 'startCollection' : 'startTarget';
    const result = await service.call(operation, {}, request as never, account.receipt, signal);
    const session = new LaunchSession(
      journal,
      service,
      account.participant.id,
      account.receipt,
      invocation.invocationId,
      invocation.workerId
    );
    await session.adopt(result.workflow);
    const transfer = new LaunchTransfer(
      session,
      launchEvidenceStore(path.join(scratch, 'evidence'), account.participant.id, invocation.invocationId)
    );
    return { journal, session, transfer, workflow: result.workflow };
  };
  return {
    server,
    store,
    websiteOnly: options.website === true && !options.websiteResearch,
    scratch,
    /** #93: the case's isolated research database and its URI, for the seed exporter (`seed-inventory.mts`). */
    research: target.research,
    mongoUri: target.uri,
    /** Releases a resource with the case, before its databases are dropped. */
    cleanup: (action: () => Promise<unknown>) => void cleanup.push(action),
    service,
    http,
    account,
    login,
    start,
    restart,
    /** #164: the API is down until `serve`. */
    stop,
    serve: serveApp,
    signal,
    exchanges,
    routes,
    readWebsiteWorkTypes: () => app.inject({ authority: 'localhost:3000', url: '/api/research/v1/work-types' }),
    get port() {
      return httpPort;
    },
    /** The next matching exchange reaches the server and commits; its reply is lost. */
    loseNext(predicate: (exchange: Exchange) => boolean) {
      lose = predicate;
    },
    /** Matching requests never reach the server until cleared with `null`. */
    failBefore(predicate: ((exchange: { method: string; path: string }) => boolean) | null) {
      failBefore = predicate ?? undefined;
    },
    /**
     * The next `count` matching requests are refused as a spent request budget (429 RATE_LIMITED, `seconds` to wait)
     * without reaching the server. Returns how many have been refused so far.
     */
    refuseBefore(matches: (exchange: { method: string; path: string }) => boolean, seconds: number, count: number) {
      const state = { matches, seconds, left: count, done: 0 };
      refuse = state;
      return () => state.done;
    },
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    collection: (name: string) => server.launchCollection(store, name),
    /** HB32: both of the case's databases, for a scan of every record the service keeps. */
    databases: () => [client.db(target.research), client.db(target.secrets)],
  };
}
export async function withLaunchCoupled(
  t: TestContext,
  work: (fixture: LaunchFixture) => Promise<void>,
  options: LaunchCoupledOptions = {}
) {
  const shared = await sharedMongo();
  const controller = new AbortController();
  const abort = () => controller.abort();
  t.signal.addEventListener('abort', abort, { once: true });
  if (t.signal.aborted) abort();
  const scratch = await fs.mkdtemp(path.join(shared.directory, 'ch-launch-'));
  const run = async () => {
    // Resources register their cleanup as they are allocated, so a failed setup releases them too.
    const cleanup: (() => Promise<unknown>)[] = [() => fs.rm(scratch, { recursive: true, force: true })];
    try {
      await work(await fixture(t, controller.signal, scratch, shared, cleanup, options));
    } finally {
      const errors: unknown[] = [];
      for (const action of cleanup.reverse()) {
        try {
          await action();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Coupled case cleanup failed.');
    }
  };
  const pending = run();
  // Node timeouts do not await the test callback. Drain it before the runner removes shared resources.
  t.after(async () => {
    abort();
    try {
      await pending;
    } catch {
      /* The original failure is reported by node:test. */
    }
    t.signal.removeEventListener('abort', abort);
  });
  await pending;
}
