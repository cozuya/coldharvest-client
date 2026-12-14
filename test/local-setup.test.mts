import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { researchFixtures, fixtureId } from '@coldharvest/contracts/go-v1/fixtures';
import { researchOperations, researchErrorStatus } from '@coldharvest/contracts/go-v1';
import { Accounts, type LocalAccount, type Preferences } from '../src/persistence/accounts.ts';
import { PrivateStoreError } from '../src/persistence/private-store.ts';
import { Journal, journalRoot, newInvocation } from '../src/persistence/journal.ts';
import { DevelopmentService } from '../src/development/service.ts';
import { configure, type SetupPrompts } from '../src/workflow/setup.ts';
import { login, startGo } from '../src/workflow/entry.ts';
import { CONTRIBUTION_VERSION, BYOK_VERSION, settingsIntent } from '../src/workflow/readiness.ts';
import { ServiceError } from '../src/service/messages.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { run } from './helpers/go-v1-app.mts';
import type { CliContext } from '../src/context.ts';
import type { HttpClient, HttpReply } from '../src/http.ts';
import { PromptCancelled } from '../src/ui/local.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;
const reply = (value: unknown, status = 200): HttpReply => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-local-setup-'));
  roots.push(root);
  const file = path.join(root, 'config', 'accounts.json');
  const accounts = new Accounts(file);
  const journal = new Journal(path.join(root, 'journal'));
  let output = '';
  const context: CliContext = {
    invocationCwd: root,
    commandName: 'ch',
    version: '0.0.0-dev.0',
    profile: LOCAL_DEVELOPMENT,
    env: { XDG_CONFIG_HOME: path.join(root, 'config-home'), XDG_STATE_HOME: path.join(root, 'state') },
    stdout: {
      write: (s) => {
        output += s;
      },
    },
    stderr: {
      write: (s) => {
        output += s;
      },
    },
  };
  return { root, file, accounts, journal, context, output: () => output };
}
async function connect(accounts: Accounts, prefs?: Preferences): Promise<LocalAccount> {
  const shared = await researchFixtures();
  const attempt = await accounts.loginAttempt('0.0.0-dev.0');
  const value = {
    ...shared.operations.devLogin.response,
    idempotencyKey: attempt.idempotencyKey,
    expiresAt: '2100-01-01T00:00:00.000Z',
    settings: prefs ? { revision: 1, preferences: prefs } : shared.settings,
  };
  return accounts.loggedIn(researchOperations.devLogin.response.parse(value));
}
const approved = { contribution: CONTRIBUTION_VERSION, byok: BYOK_VERSION };
const keys = { openai: 'synthetic-openai-key', anthropic: 'synthetic-anthropic-key' };

test('known destination conflicts fail before HTTP, provider calls or a new invocation', async () => {
  const f = await fixture();
  const preferences: Preferences = { modes: { openai: 'api_key', anthropic: 'disabled' }, defaultProvider: 'openai' };
  const account = await connect(f.accounts, preferences);
  await f.accounts.setup(account, preferences, keys, approved);
  const occupied = path.join(f.root, 'occupied'),
    linked = path.join(f.root, 'linked');
  await fs.mkdir(occupied);
  await fs.writeFile(path.join(occupied, 'keep'), 'original');
  await fs.symlink(occupied, linked);
  let calls = 0;
  for (const destination of [occupied, linked, path.join(f.root, 'missing-parent/results')]) {
    const code = await run(['go', destination], f.context, {
      accounts: f.accounts,
      signal: signal(),
      httpClient: {
        async request() {
          calls++;
          throw new Error('unexpected HTTP');
        },
      },
      executorFactory: () => {
        throw new Error('unexpected provider');
      },
    });
    assert.equal(code, 3, f.output());
  }
  assert(!f.output().includes('invocation was retained'));
  assert(!f.output().includes('saved workspace is missing'));
  assert.equal(calls, 0);
  assert.equal(await fs.readFile(path.join(occupied, 'keep'), 'utf8'), 'original');
  assert.deepEqual((await new Journal(journalRoot(f.context.env)).load(account.accountId)).invocations, []);
});

test('signed-out and known-expired entries make zero HTTP requests or setup/provider interactions', async () => {
  const f = await fixture();
  let calls = 0;
  const httpClient: HttpClient = {
    request: async () => {
      calls++;
      throw new Error('unexpected HTTP');
    },
  };
  const prompts = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error('unexpected setup/provider interaction');
      },
    }
  ) as SetupPrompts;
  for (const argv of [['go'], ['go', './results'], ['resume'], ['seed', '5']]) {
    assert.equal(await run(argv, f.context, { accounts: f.accounts, httpClient, prompts }), 3);
  }
  assert.equal(calls, 0);
  assert.match(f.output(), /Run ch login to begin\./);
  assert.equal(
    await fs.stat(path.join(f.root, 'results')).then(
      () => true,
      () => false
    ),
    false
  );
  const original = await connect(f.accounts);
  const data = JSON.parse(await fs.readFile(f.file, 'utf8'));
  data.accounts[0].expiresAt = '2020-01-01T00:00:00.000Z';
  await fs.writeFile(f.file, JSON.stringify(data));
  assert.equal(await run(['go'], f.context, { accounts: f.accounts, httpClient }), 3);
  assert.equal(calls, 0);
  assert(original.receipt);
});

test('development login persists its labelled receipt, keeps unknown calls idempotent and rejects production', async () => {
  const f = await fixture();
  const shared = await researchFixtures();
  const bodies: any[] = [];
  let lose = true;
  const service = new DevelopmentService(LOCAL_DEVELOPMENT, {
    request: async (url, message) => {
      assert.equal(url.href, 'http://127.0.0.1:3030/v1/dev/login');
      assert.equal(message.headers.authorization, undefined);
      const body = JSON.parse(Buffer.from(message.body!).toString());
      bodies.push(body);
      if (lose) {
        lose = false;
        throw new Error('lost reply');
      }
      return reply({
        ...shared.operations.devLogin.response,
        idempotencyKey: body.idempotencyKey,
        expiresAt: '2100-01-01T00:00:00.000Z',
      });
    },
  });
  await assert.rejects(login(f.accounts, service, '0.0.0-dev.0', signal()));
  assert.equal(await f.accounts.active(), null);
  const account = await login(new Accounts(f.file), service, 'new-client-version', signal());
  assert.deepEqual(
    bodies[0],
    bodies[1],
    'retry retains client version and operation key across process reconstruction'
  );
  assert.equal((await f.accounts.active())?.accountId, account.accountId);
  assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(f.file))).mode & 0o777, 0o700);
  assert.throws(
    () => new DevelopmentService({ kind: 'release', label: 'PRODUCTION', backendOrigin: 'https://coldharvest.com' }),
    ServiceError
  );
  let called = false;
  assert.equal(
    await run(
      ['login'],
      { ...f.context, profile: { kind: 'release', label: 'PRODUCTION', backendOrigin: 'https://coldharvest.com' } },
      {
        accounts: f.accounts,
        httpClient: {
          request: async () => {
            called = true;
            throw new Error();
          },
        },
      }
    ),
    3
  );
  assert.equal(called, false);
});

test('login advertises seed support while replaying a pre-upgrade pending login exactly', async () => {
  const f = await fixture();
  const attempt = await f.accounts.loginAttempt('new-client');
  assert.equal(attempt.client.contractRevision, 'go-v1.10');
  const state = JSON.parse(await fs.readFile(f.file, 'utf8'));
  delete state.loginAttempt.client.contractRevision;
  state.loginAttempt.client.version = 'old-client';
  await fs.writeFile(f.file, JSON.stringify(state));
  assert.deepEqual(await new Accounts(f.file).loginAttempt('new-client'), state.loginAttempt);
});

test('setup records one-time disclosures and explicit dual default without probing quota or balance', async () => {
  const f = await fixture();
  let account = await connect(f.accounts);
  const notices: string[] = [];
  let defaults = 0;
  let consents = 0;
  let advisories = 0;
  const prompts: SetupPrompts = {
    solverSeed: async () => true,
    notice: async (text) => {
      notices.push(text);
    },
    consent: async () => {
      consents++;
      return true;
    },
    mode: async () => 'api_key',
    defaultProvider: async (enabled) => {
      defaults++;
      assert.deepEqual(enabled, ['openai', 'anthropic']);
      return 'anthropic';
    },
    key: async (provider, stored) => (stored ? null : keys[provider]),
    acknowledgeByok: async () => {
      advisories++;
      return true;
    },
  };
  assert(await configure(f.accounts, account, prompts));
  account = (await f.accounts.active())!;
  assert.equal(account.intent?.change?.defaultProvider, 'anthropic');
  assert.deepEqual(account.keys, keys);
  assert(await configure(f.accounts, account, prompts));
  assert.equal(consents, 1);
  assert.equal(advisories, 1);
  assert.equal(defaults, 2);
  assert.equal(notices.filter((text) => text.includes('$30')).length, 1);
  assert.match(notices.join('\n'), /normally public/);
  assert.match(notices.join('\n'), /not a completion estimate/);
  account = (await f.accounts.active())!;
  await f.accounts.logout();
  assert.equal(await f.accounts.active(), null);
  account = await connect(f.accounts);
  assert.deepEqual(account.keys, keys);
  assert.equal(account.disclosures.byok, BYOK_VERSION);
});

test('sole default is automatic; decline preserves login but blocks contribution; credits never fall back', async () => {
  const f = await fixture();
  let account = await connect(f.accounts);
  const prompts: SetupPrompts = {
    solverSeed: async () => false,
    notice: async () => {},
    consent: async () => false,
    mode: async () => {
      throw new Error('no preferences after decline');
    },
    defaultProvider: async () => {
      throw new Error('no default prompt');
    },
    key: async () => {
      throw new Error('no key prompt');
    },
    acknowledgeByok: async () => false,
  };
  assert.equal(await configure(f.accounts, account, prompts), false);
  assert(await f.accounts.active());
  assert.equal(await run(['go'], f.context, { accounts: f.accounts }), 3);
  prompts.consent = async () => true;
  prompts.mode = async (provider) => (provider === 'openai' ? 'credits' : 'disabled');
  assert(await configure(f.accounts, account, prompts));
  account = (await f.accounts.active())!;
  assert.equal(account.intent?.change?.defaultProvider, 'openai');
  let calls = 0;
  assert.equal(
    await run(['go'], f.context, {
      accounts: f.accounts,
      httpClient: {
        request: async () => {
          calls++;
          throw new Error();
        },
      },
    }),
    3
  );
  assert.equal(calls, 0);
  assert.match(f.output(), /CH credits are unavailable/);
});

test('unattended go retains never-answered seed provenance and never opens setup', async () => {
  const f = await fixture();
  const preferences: Preferences = {
    modes: { openai: 'subscription', anthropic: 'disabled' },
    defaultProvider: 'openai',
  };
  const account = await connect(f.accounts, preferences);
  await f.accounts.setup(account, preferences, account.keys, approved);
  let requests = 0;
  const prompts = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error('go must not prompt');
      },
    }
  ) as SetupPrompts;
  assert.equal(
    await run(['go'], f.context, {
      accounts: f.accounts,
      prompts,
      httpClient: {
        request: async (_url, message) => {
          requests++;
          assert.deepEqual(JSON.parse(Buffer.from(message.body!).toString()).settings, {
            baseRevision: 1,
            change: null,
          });
          return reply(
            {
              protocol: 'go-v1',
              requestId: fixtureId(999),
              error: {
                code: 'CAPABILITY_UNAVAILABLE',
                message: 'synthetic stop before execution',
                currentRevision: null,
                retryAfterSeconds: null,
              },
            },
            researchErrorStatus.CAPABILITY_UNAVAILABLE
          );
        },
      },
      executorFactory: () => {
        throw new Error('no provider work');
      },
    }),
    4
  );
  assert.equal(requests, 1);
  assert.equal((await f.accounts.active())!.settings.preferences.solverSeed, undefined);
  assert.equal((await f.accounts.active())!.intent, null);
});

test('setup saves explicit seed answers, and cancellation preserves the entire prior account', async () => {
  const f = await fixture();
  let account = await connect(f.accounts);
  assert.equal(account.settings.preferences.solverSeed, undefined);
  const prompts: SetupPrompts = {
    notice: async () => {},
    consent: async () => true,
    mode: async (provider) => (provider === 'openai' ? 'subscription' : 'disabled'),
    defaultProvider: async () => {
      throw new Error('sole provider');
    },
    key: async () => {
      throw new Error('subscription');
    },
    acknowledgeByok: async () => {
      throw new Error('subscription');
    },
    solverSeed: async () => true,
  };
  for (const answer of [true, false]) {
    prompts.solverSeed = async () => answer;
    assert(await configure(f.accounts, account, prompts));
    account = (await new Accounts(f.file).active())!;
    assert.equal(settingsIntent(account).change?.solverSeed, answer ? 'on' : 'off');
    assert.equal(account.settings.preferences.solverSeed, undefined, 'setup is only a local intent');
  }
  const before = await fs.readFile(f.file);
  prompts.solverSeed = async () => {
    throw new PromptCancelled();
  };
  await assert.rejects(configure(f.accounts, account, prompts), PromptCancelled);
  assert.deepEqual(await fs.readFile(f.file), before);
});

test('private storage refuses permissive, linked, corrupt and staged credential files', async () => {
  const f = await fixture();
  await connect(f.accounts);
  await fs.chmod(f.file, 0o644);
  await assert.rejects(f.accounts.active(), PrivateStoreError);
  await fs.chmod(f.file, 0o600);
  const elsewhere = path.join(f.root, 'saved');
  await fs.rename(f.file, elsewhere);
  await fs.symlink(elsewhere, f.file);
  await assert.rejects(f.accounts.active(), PrivateStoreError);
  await fs.unlink(f.file);
  await fs.rename(elsewhere, f.file);
  const original = await fs.readFile(f.file, 'utf8');
  await fs.writeFile(f.file, '{');
  await assert.rejects(f.accounts.active(), PrivateStoreError);
  assert.equal(await fs.readFile(f.file, 'utf8'), '{');
  await fs.writeFile(f.file, original);
  await fs.writeFile(`${f.file}.retained.tmp`, 'retained synthetic bytes', { mode: 0o600 });
  await assert.rejects(f.accounts.loginAttempt('1'), PrivateStoreError);
  await assert.rejects(f.accounts.active(), PrivateStoreError);
  assert.equal(await fs.readFile(`${f.file}.retained.tmp`, 'utf8'), 'retained synthetic bytes');
});

async function workflowClient(preferences?: Preferences) {
  const shared = await researchFixtures();
  const calls: Array<{ path: string; body: any; headers: any }> = [];
  let workflow = structuredClone(shared.workflow);
  const client: HttpClient = {
    request: async (url, message) => {
      const body = JSON.parse(Buffer.from(message.body!).toString());
      calls.push({ path: url.pathname, body, headers: message.headers });
      if (url.pathname.endsWith('/pause')) {
        workflow = {
          ...workflow,
          revision: workflow.revision + 1,
          lease: null,
          status: 'paused',
          pauseReason: 'unsupported_capability',
          recovery: 'acquire_lease',
        };
      } else {
        const prefs = preferences ?? body.settings.change ?? shared.settings.preferences;
        workflow.invocationId = body.invocationId;
        workflow.lease!.workerId = body.workerId;
        workflow.plan.settings = { revision: 2, preferences: prefs };
        workflow.plan.models = (['openai', 'anthropic'] as const)
          .filter((p) => prefs.modes[p] !== 'disabled')
          .map((provider) => ({ ...shared.workflow.plan.models[0]!, provider, mode: prefs.modes[provider] }));
        workflow.tasks[0]!.model = workflow.plan.models.find((m) => m.provider === prefs.defaultProvider)!;
      }
      const value = {
        protocol: 'go-v1',
        idempotencyKey: body.idempotencyKey,
        replayed: false,
        workflow,
        ...(url.pathname.endsWith('/pause') ? {} : { kind: 'scout_task' }),
      };
      return reply(value);
    },
  };
  return { client, calls };
}

test('first request excludes secrets/paths, persists exact intent and pins both providers/default', async () => {
  const f = await fixture();
  let account = await connect(f.accounts);
  const prefs: Preferences = { modes: { openai: 'api_key', anthropic: 'subscription' }, defaultProvider: 'anthropic' };
  await f.accounts.setup(account, prefs, keys, approved);
  account = (await f.accounts.active())!;
  const { client, calls } = await workflowClient();
  const invocation = await startGo(
    f.accounts,
    f.journal,
    new DevelopmentService(LOCAL_DEVELOPMENT, client),
    account,
    '0.0.0-dev.0',
    f.root,
    'results',
    signal()
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, invocation.startRequest);
  // Both executor routes enforce profiles before advertising the new contract.
  assert.deepEqual(calls[0]!.body!.client, {
    name: 'coldharvest',
    version: '0.0.0-dev.0',
    contractRevision: 'go-v1.10',
  });
  assert.deepEqual(calls[0]!.body!.settings, { baseRevision: 1, change: prefs });
  assert.equal(invocation.workflow?.plan.settings.preferences.defaultProvider, 'anthropic');
  assert.equal(invocation.workflow?.plan.models.length, 2);
  const body = JSON.stringify(calls[0]!.body);
  assert(!body.includes(f.root));
  for (const key of Object.values(keys)) assert(!body.includes(key));
  assert(!body.includes(account.receipt!));
  assert(!body.includes('adminScout'));
  assert(!body.includes(account.accountId));
  assert.equal(calls[0]!.headers.authorization, `Bearer ${account.receipt}`);
  assert.equal((await f.accounts.active())?.intent, null);
  await assert.rejects(fs.stat(path.join(f.root, 'results')), { code: 'ENOENT' });
});

test('authoritative readiness mismatch pauses intact; stale intentional settings are never silently rebased', async () => {
  const f = await fixture();
  let account = await connect(f.accounts);
  await f.accounts.setup(
    account,
    account.settings.preferences as Preferences,
    { openai: null, anthropic: null },
    approved
  );
  account = (await f.accounts.active())!;
  const serverPrefs: Preferences = {
    modes: { openai: 'subscription', anthropic: 'api_key' },
    defaultProvider: 'anthropic',
  };
  const { client, calls } = await workflowClient(serverPrefs);
  await assert.rejects(
    startGo(
      f.accounts,
      f.journal,
      new DevelopmentService(LOCAL_DEVELOPMENT, client),
      account,
      '1',
      f.root,
      null,
      signal()
    )
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.body!.settings.change, null);
  const invocation = (await f.journal.latest(account.accountId))!;
  assert.equal(invocation.workflow?.status, 'paused');
  assert.equal(invocation.workflow?.plan.models.length, 2);
  account = (await f.accounts.active())!;
  await f.accounts.setup(
    account,
    { modes: { openai: 'subscription', anthropic: 'disabled' }, defaultProvider: 'openai' },
    account.keys,
    approved
  );
  account = (await f.accounts.active())!;
  const saved = settingsIntent(account);
  const conflict: HttpClient = {
    request: async () =>
      reply(
        {
          protocol: 'go-v1',
          requestId: fixtureId(999),
          error: {
            code: 'SETTINGS_CONFLICT',
            message: 'synthetic private key must not echo',
            currentRevision: 3,
            retryAfterSeconds: null,
          },
        },
        409
      ),
  };
  await assert.rejects(
    startGo(
      f.accounts,
      f.journal,
      new DevelopmentService(LOCAL_DEVELOPMENT, conflict),
      account,
      '1',
      f.root,
      null,
      signal()
    ),
    (e) => e instanceof ServiceError && e.code === 'SETTINGS_CONFLICT'
  );
  assert.deepEqual((await f.accounts.active())?.intent, saved);
  assert.equal((await f.journal.latest(account.accountId))?.workflow, null);
});

test('forged cached admin capability adds no authority and raw server errors are redacted', async () => {
  const f = await fixture();
  const account = await connect(f.accounts);
  const data = JSON.parse(await fs.readFile(f.file, 'utf8'));
  data.accounts[0].capabilities.adminScout = true;
  await fs.writeFile(f.file, JSON.stringify(data));
  let count = 0;
  const denial: HttpClient = {
    request: async (_url, message) => {
      count++;
      assert(!Buffer.from(message.body!).toString().includes('adminScout'));
      return reply(
        {
          protocol: 'go-v1',
          requestId: fixtureId(999),
          error: {
            code: 'FORBIDDEN',
            message: 'synthetic-secret-receipt',
            currentRevision: null,
            retryAfterSeconds: null,
          },
        },
        403
      );
    },
  };
  const shared = await researchFixtures();
  await assert.rejects(
    new DevelopmentService(LOCAL_DEVELOPMENT, denial).call(
      'startCollection',
      {},
      shared.operations.startCollection.body as any,
      account.receipt,
      signal()
    ),
    (e) => e instanceof ServiceError && e.code === 'FORBIDDEN'
  );
  assert.equal(count, 1);
  assert.equal(await run(['login'], f.context, { accounts: f.accounts, httpClient: denial }), 4);
  assert(!f.output().includes('synthetic-secret-receipt'));
});

test('account switches isolate secrets and late acceptance preserves newer setup intent', async () => {
  const f = await fixture();
  const first = await connect(f.accounts);
  const firstPrefs: Preferences = {
    modes: { openai: 'api_key', anthropic: 'subscription' },
    defaultProvider: 'anthropic',
  };
  await f.accounts.setup(first, firstPrefs, keys, approved);
  const configured = (await f.accounts.active())!;
  await assert.rejects(
    f.accounts.accepted(first.accountId, { baseRevision: 1, change: null }, { revision: 1, preferences: firstPrefs }),
    PrivateStoreError
  );
  const intent = settingsIntent(configured);
  const newer: Preferences = {
    modes: { openai: 'subscription', anthropic: 'subscription' },
    defaultProvider: 'openai',
  };
  await f.accounts.setup(configured, newer, keys, approved);
  await f.accounts.accepted(first.accountId, intent, { revision: 2, preferences: firstPrefs });
  assert.deepEqual((await f.accounts.active())?.intent?.change, newer);
  await assert.rejects(f.accounts.setup(configured, firstPrefs, keys, approved), PrivateStoreError);
  const shared = await researchFixtures();
  const attempt = await f.accounts.loginAttempt('0.0.0-dev.0');
  const second = await f.accounts.loggedIn(
    researchOperations.devLogin.response.parse({
      ...shared.operations.devLogin.response,
      idempotencyKey: attempt.idempotencyKey,
      expiresAt: '2100-01-01T00:00:00.000Z',
      participant: { id: fixtureId(999), handle: 'second-synthetic-account' },
    })
  );
  assert.deepEqual(second.keys, { openai: null, anthropic: null });
  assert.deepEqual(second.disclosures, { contribution: null, byok: null });
  await f.accounts.logout();
  const reconnected = await connect(f.accounts);
  assert.deepEqual(reconnected.keys, keys);
  assert.deepEqual(reconnected.intent?.change, newer);
});

test('a lost first workflow response retains the exact private request without a workspace', async () => {
  const f = await fixture();
  const first = await connect(f.accounts);
  await f.accounts.setup(first, first.settings.preferences, first.keys, approved);
  const account = (await f.accounts.active())!;
  let sent: unknown;
  const service = new DevelopmentService(LOCAL_DEVELOPMENT, {
    request: async (_url, message) => {
      sent = JSON.parse(Buffer.from(message.body!).toString());
      throw new Error('synthetic connection loss');
    },
  });
  await assert.rejects(
    startGo(f.accounts, f.journal, service, account, '0.0.0-dev.0', f.root, 'future-result', signal())
  );
  const fresh = new Journal(path.join(f.root, 'journal'));
  const history = await fresh.load(account.accountId);
  assert.equal(history.invocations.length, 1);
  assert.deepEqual(history.invocations[0]!.startRequest, sent);
  assert.equal(history.invocations[0]!.workflow, null);
  await assert.rejects(fs.stat(path.join(f.root, 'future-result')), { code: 'ENOENT' });
});

test('explicit funding-route reversion survives an older accepted response and restart', async () => {
  const f = await fixture();
  const subscription: Preferences = {
    modes: { openai: 'subscription', anthropic: 'disabled' },
    defaultProvider: 'openai',
  };
  const initial = await connect(f.accounts, subscription);
  const api: Preferences = { ...subscription, modes: { openai: 'api_key', anthropic: 'disabled' } };
  await f.accounts.setup(initial, api, keys, approved);
  const awaiting = (await f.accounts.active())!;
  const sent = settingsIntent(awaiting);
  await f.accounts.setup(awaiting, subscription, keys, approved);
  const reverted = (await new Accounts(f.file).active())!;
  assert.deepEqual(settingsIntent(reverted), { baseRevision: 1, change: subscription });
  await f.accounts.accepted(initial.accountId, sent, { revision: 2, preferences: api });
  const fresh = new Accounts(f.file);
  const after = (await fresh.active())!;
  assert.deepEqual(after.settings, { revision: 2, preferences: api });
  assert.deepEqual(settingsIntent(after), { baseRevision: 1, change: subscription });
  // An old revision stays explicit for server CAS; setup can deliberately reconcile it.
  await fresh.setup(after, subscription, keys, approved);
  const reconciled = settingsIntent((await fresh.active())!);
  assert.deepEqual(reconciled, { baseRevision: 2, change: subscription });
  await fresh.accepted(initial.accountId, reconciled, { revision: 3, preferences: subscription });
  assert.equal((await fresh.active())?.intent, null);
});

test('valid development handles cannot inject terminal controls before consent', async () => {
  const f = await fixture();
  const shared = await researchFixtures();
  const controls = String.fromCharCode(27);
  const httpClient: HttpClient = {
    request: async (_url, message) =>
      reply({
        ...shared.operations.devLogin.response,
        idempotencyKey: JSON.parse(Buffer.from(message.body!).toString()).idempotencyKey,
        expiresAt: '2100-01-01T00:00:00.000Z',
        participant: {
          ...shared.operations.devLogin.response.participant,
          handle: `operator${controls}[2J${controls}]52;c;payload${String.fromCharCode(7)}\nspoof`,
        },
      }),
  };
  assert.equal(await run(['login'], f.context, { accounts: f.accounts, httpClient }), 0);
  assert(!f.output().includes(controls));
  assert(!f.output().includes(String.fromCharCode(7)));
  assert.match(f.output(), /Account: operator/);
  assert(!f.output().includes('\nspoof'));
  const tty = { ...f.context, stdout: { ...f.context.stdout, isTTY: true, columns: 60 } };
  assert.equal(await run(['login'], tty, { accounts: f.accounts, httpClient }), 0);
  assert(!f.output().includes(`${controls}]52`));
  assert(!f.output().includes(`${controls}[2J`));
});

test('interrupt during receipt persistence keeps the receipt and exits 130 without setup', async (t) => {
  const f = await fixture();
  const shared = await researchFixtures();
  const controller = new AbortController();
  const original = f.accounts.loggedIn.bind(f.accounts);
  t.mock.method(f.accounts, 'loggedIn', async (...args: Parameters<Accounts['loggedIn']>) => {
    const value = await original(...args);
    controller.abort();
    return value;
  });
  let calls = 0;
  const httpClient: HttpClient = {
    request: async (_url, message) => {
      calls++;
      return reply({
        ...shared.operations.devLogin.response,
        idempotencyKey: JSON.parse(Buffer.from(message.body!).toString()).idempotencyKey,
        expiresAt: '2100-01-01T00:00:00.000Z',
      });
    },
  };
  const prompts = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error('setup must not run after cancellation');
      },
    }
  ) as SetupPrompts;
  assert.equal(
    await run(['login'], f.context, { accounts: f.accounts, httpClient, prompts, signal: controller.signal }),
    130
  );
  assert((await f.accounts.active())?.receipt);
  assert.equal(calls, 1);
  assert(!f.output().includes('Development receipt saved.'));
  assert.match(f.output(), /Cancelled/);
});

test('delayed login cannot roll back accepted settings and same-revision divergence is retained as conflict', async () => {
  const f = await fixture();
  const account = await connect(f.accounts);
  const attempt = await f.accounts.loginAttempt('0.0.0-dev.0');
  const shared = await researchFixtures();
  const delayed = researchOperations.devLogin.response.parse({
    ...shared.operations.devLogin.response,
    idempotencyKey: attempt.idempotencyKey,
    expiresAt: '2100-01-01T00:00:00.000Z',
  });
  const newer: Preferences = {
    modes: { openai: 'subscription', anthropic: 'subscription' },
    defaultProvider: 'anthropic',
  };
  await f.accounts.accepted(account.accountId, { baseRevision: 1, change: newer }, { revision: 2, preferences: newer });
  await f.accounts.loggedIn(delayed);
  assert.deepEqual((await f.accounts.active())?.settings, { revision: 2, preferences: newer });
  const again = await f.accounts.loginAttempt('0.0.0-dev.0');
  const before = await fs.readFile(f.file, 'utf8');
  await assert.rejects(
    f.accounts.loggedIn({
      ...delayed,
      idempotencyKey: again.idempotencyKey,
      settings: { revision: 2, preferences: delayed.settings.preferences },
    }),
    PrivateStoreError
  );
  assert.equal(await fs.readFile(f.file, 'utf8'), before);
});

test('busy and stale account locks preserve bytes and give concrete locations; settings conflicts give reconciliation', async (t) => {
  const f = await fixture();
  const account = await connect(f.accounts);
  const lock = `${f.file}.lock`;
  await fs.writeFile(lock, JSON.stringify({ pid: 2147483647 }), { mode: 0o600 });
  await assert.rejects(f.accounts.active(), (e: unknown) => e instanceof PrivateStoreError && e.reason === 'busy');
  assert.equal(await run(['login'], f.context, { accounts: f.accounts }), 3);
  assert.match(f.output(), /Credential file:/);
  assert(f.output().includes(f.file));
  assert.match(f.output(), /lock/);
  assert.equal(await fs.readFile(lock, 'utf8'), JSON.stringify({ pid: 2147483647 }));
  await fs.unlink(lock); // fixture's own artificial lock only
  t.mock.method(f.accounts, 'active', async () => {
    throw new PrivateStoreError('conflict');
  });
  assert.equal(await run(['setup'], f.context, { accounts: f.accounts }), 3);
  assert.match(f.output(), /login, then setup to reconcile/);
  assert(account.receipt);
});

for (const blocked of ['lock', 'staging'] as const)
  test(`journal ${blocked} failure names recovery files and preserves every byte before HTTP`, async () => {
    const f = await fixture();
    const preferences: Preferences = { modes: { openai: 'api_key', anthropic: 'disabled' }, defaultProvider: 'openai' };
    const account = await connect(f.accounts, preferences);
    await f.accounts.setup(account, preferences, keys, approved);
    const journal = new Journal(journalRoot(f.context.env));
    await journal.create(account.accountId, newInvocation({ kind: 'go', path: null }, f.root));
    const file = path.join(journal.root, `${account.accountId}.json`);
    const committed = await fs.readFile(file);
    const pending = blocked === 'lock' ? `${file}.lock` : `${file}.${fixtureId(902)}.tmp`;
    const bytes = blocked === 'lock' ? Buffer.from('{"pid":2147483647}') : committed;
    await fs.writeFile(pending, bytes, { mode: 0o600 });
    let requests = 0;
    assert.equal(
      await run(['go'], f.context, {
        accounts: f.accounts,
        httpClient: {
          async request() {
            requests++;
            throw new Error('No HTTP before journal recovery.');
          },
        },
        executorFactory: () => {
          throw new Error('No provider before journal recovery.');
        },
      }),
      3,
      f.output()
    );
    assert.equal(requests, 0);
    assert(f.output().includes(file));
    assert(f.output().includes(`${file}.lock`));
    assert(f.output().includes(`${file}.<UUID>.tmp`));
    assert.match(f.output(), /journal recovery procedure/);
    assert.match(f.output(), /never remove a live writer/);
    assert.deepEqual(await fs.readFile(file), committed);
    assert.deepEqual(await fs.readFile(pending), bytes);
  });

test('an independent reader reports an in-flight staged credential write as busy, then reads committed state', async (t) => {
  const f = await fixture();
  const account = await connect(f.accounts);
  const probe = await fs.open(f.file, 'r');
  const prototype = Object.getPrototypeOf(probe);
  const sync = prototype.sync;
  await probe.close();
  let staged!: () => void;
  const staging = new Promise<void>((resolve) => {
    staged = resolve;
  });
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  t.mock.method(prototype, 'sync', async function (this: fs.FileHandle) {
    const names = await fs.readdir(path.dirname(f.file));
    if (!held && names.some((name) => name.endsWith('.tmp'))) {
      held = true;
      staged();
      await barrier;
    }
    return sync.call(this);
  });
  const writing = f.accounts.setup(account, account.settings.preferences, keys, approved);
  try {
    await staging;
    await assert.rejects(
      new Accounts(f.file).active(),
      (e: unknown) => e instanceof PrivateStoreError && e.reason === 'busy'
    );
  } finally {
    release();
    await writing;
  }
  assert.equal((await new Accounts(f.file).active())?.keys.openai, keys.openai);
});

test('credential reader accepts a staging file that was committed between enumeration and the second busy check', async (t) => {
  const f = await fixture();
  await connect(f.accounts);
  const temporary = `${f.file}.race.tmp`;
  const state = JSON.parse(await fs.readFile(f.file, 'utf8'));
  state.accounts[0].keys.openai = keys.openai;
  await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  const readdir = fs.readdir;
  let committed = false;
  const mock = t.mock.method(fs, 'readdir', async (...args: Parameters<typeof readdir>) => {
    const names = await readdir(...args);
    if (!committed && String(args[0]) === path.dirname(f.file)) {
      committed = true;
      await fs.rename(temporary, f.file);
    }
    return names;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await f.accounts.active())?.keys.openai, keys.openai);
    assert(committed);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const code of ['DEV_MODE_UNAVAILABLE', 'FORBIDDEN'] as const)
  test(`development login diagnoses ${code} without a misleading session/admin instruction`, async () => {
    const f = await fixture();
    const httpClient: HttpClient = {
      request: async () =>
        reply(
          {
            protocol: 'go-v1',
            requestId: fixtureId(999),
            error: { code, message: 'SYNTHETIC_PRIVATE_ERROR', currentRevision: null, retryAfterSeconds: null },
          },
          researchErrorStatus[code]
        ),
    };
    assert.equal(await run(['login'], f.context, { accounts: f.accounts, httpClient }), 4);
    assert.match(
      f.output(),
      code === 'DEV_MODE_UNAVAILABLE'
        ? /backend has not enabled development login/
        : /did not authorize this local request/
    );
    assert(!/admin operation|session|SYNTHETIC_PRIVATE_ERROR/.test(f.output()));
  });
