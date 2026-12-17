// go-v2.62 (#192): `logout` asks the service to end its session, once and best effort, then signs out here whatever
// the answer, and says which it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { loginResponseSchema, researchContractRevision, researchErrorStatus } from '@coldharvest/contracts/go-v2';
import { TransportError, type HttpClient, type HttpReply } from '../src/http.ts';
import { LaunchAccounts } from '../src/launch/accounts.ts';
import { launchCommand } from '../src/launch/commands.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { EXIT } from '../src/exit-codes.ts';

const json = (status: number, value: unknown): HttpReply => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});
const refusal = (code: keyof typeof researchErrorStatus, retryAfterSeconds: number | null = null) =>
  json(researchErrorStatus[code], {
    protocol: 'go-v2',
    requestId: randomUUID(),
    error: { code, message: 'Refused.', retryAfterSeconds, currentRevision: null },
  });

async function signedIn(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-logout-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const accounts = new LaunchAccounts(file);
  const attempt = await accounts.loginAttempt({
    name: 'coldharvest',
    version: 'fixture',
    contractRevision: researchContractRevision,
  });
  const receipt = randomBytes(32).toString('base64url');
  await accounts.loggedIn(
    loginResponseSchema.parse({
      protocol: 'go-v2',
      idempotencyKey: attempt.idempotencyKey,
      replayed: false,
      kind: 'local_development',
      participant: { id: randomUUID(), handle: 'fixture' },
      receipt,
      validUntil: '2100-01-01T00:00:00.000Z',
      settings: {
        revision: 1,
        preferences: {
          workTypes: ['open_problem'],
          fields: { selection: 'all_active' },
          providers: [],
          defaultProvider: null,
          solverSeed: 'unset',
        },
      },
      capabilities: { adminScout: false },
    })
  );
  let output = '';
  const stream = { write: (text: string) => void (output += text) };
  const context = {
    commandName: 'ch' as const,
    version: 'fixture',
    invocationCwd: directory,
    profile: LOCAL_DEVELOPMENT,
    env: { HOME: directory, XDG_STATE_HOME: directory, XDG_CONFIG_HOME: path.join(directory, '.config') },
    stdout: stream,
    stderr: stream,
  };
  const sent: { url: string; method: string; authorization: string | undefined; body: unknown }[] = [];
  const logout = (answer: () => HttpReply | Promise<HttpReply>) => {
    const httpClient: HttpClient = {
      async request(url, message) {
        sent.push({
          url: url.pathname,
          method: message.method,
          authorization: message.headers?.authorization,
          body: message.body ? JSON.parse(Buffer.from(message.body).toString()) : null,
        });
        return await answer();
      },
    };
    return launchCommand({ kind: 'logout' }, context, { httpClient, accounts });
  };
  return { accounts, receipt, sent, logout, output: () => output };
}

test('go-v2.62: logout ends the session on the server first, then signs out here', async (t) => {
  const f = await signedIn(t);
  const code = await f.logout(() => json(200, { protocol: 'go-v2', revoked: true, alreadyEnded: false }));
  assert.equal(code, EXIT.ok);
  assert.deepEqual(f.sent, [
    {
      url: '/v2/session/revoke',
      method: 'POST',
      authorization: `Bearer ${f.receipt}`,
      body: {
        protocol: 'go-v2',
        client: { name: 'coldharvest', version: 'fixture', contractRevision: researchContractRevision },
      },
    },
  ]);
  assert.equal(await f.accounts.active(), null);
  assert.match(f.output(), /Local development receipt removed\./);
  assert.match(f.output(), /The server ended this session\./);
  // Signed out, a second logout has no session to end and sends nothing.
  assert.equal(await f.logout(() => assert.fail('no request')), EXIT.ok);
  assert.equal(f.sent.length, 1);
});

for (const [name, answer, line] of [
  [
    'a session the server had already ended',
    () => json(200, { protocol: 'go-v2', revoked: true, alreadyEnded: true }),
    /The server session had already ended\./,
  ],
  ['a receipt the server no longer accepts', () => refusal('AUTH_REVOKED'), /The server session had already ended\./],
  [
    'an older server without the operation',
    () => ({ status: 404, body: Buffer.from('Not Found'), mediaType: 'text/plain', requestIdHeader: null }),
    /could not be ended now; unless used again, it expires at 2100-01-01T00:00:00\.000Z\./,
  ],
  ['a client the server does not support for it', () => refusal('PROTOCOL_UNSUPPORTED'), /could not be ended now/],
  ['a maintenance window', () => refusal('IN_MAINTENANCE'), /could not be ended now/],
  // A refused budget is an answer, not a wait: logout sends its request once.
  ['a refused request budget', () => refusal('RATE_LIMITED', 30), /could not be ended now/],
  [
    'no connection',
    () => {
      throw new TransportError('network', 'ECONNREFUSED');
    },
    /could not be ended now/,
  ],
] as const)
  test(`go-v2.62: logout still signs out here after ${name}, and says so`, async (t) => {
    const f = await signedIn(t);
    assert.equal(await f.logout(answer as () => HttpReply), EXIT.ok);
    assert.equal(f.sent.length, 1);
    assert.equal(await f.accounts.active(), null);
    assert.match(f.output(), /Local development receipt removed\./);
    assert.match(f.output(), line);
    assert.doesNotMatch(f.output(), /The server ended this session/);
  });

test('go-v2.62: logout signs out only the session it asked the server to end; a sign-in meanwhile is kept', async (t) => {
  const f = await signedIn(t);
  const newer = randomBytes(32).toString('base64url');
  const outcome = await f
    .logout(async () => {
      // Another terminal signs in while the request is in flight.
      const attempt = await f.accounts.loginAttempt({
        name: 'coldharvest',
        version: 'fixture',
        contractRevision: researchContractRevision,
      });
      await f.accounts.loggedIn(
        loginResponseSchema.parse({
          protocol: 'go-v2',
          idempotencyKey: attempt.idempotencyKey,
          replayed: false,
          kind: 'local_development',
          participant: { id: randomUUID(), handle: 'newer' },
          receipt: newer,
          validUntil: '2100-01-01T00:00:00.000Z',
          settings: {
            revision: 1,
            preferences: {
              workTypes: ['open_problem'],
              fields: { selection: 'all_active' },
              providers: [],
              defaultProvider: null,
              solverSeed: 'unset',
            },
          },
          capabilities: { adminScout: false },
        })
      );
      return json(200, { protocol: 'go-v2', revoked: true, alreadyEnded: false });
    })
    .catch((error: unknown) => error);
  assert.notEqual(outcome, EXIT.ok);
  assert.equal((await f.accounts.active())?.receipt, newer);
  assert.doesNotMatch(f.output(), /Local development receipt removed/);
});
