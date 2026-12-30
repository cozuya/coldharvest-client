// #192 W8: `login --no-wait` issues the browser sign-in, prints its link and code, keeps it pending and exits; a later
// plain `login` polls that same code until its original expiry. A handed-off code that expired is not followed by a
// new one nobody would see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { loginResponseSchema, researchErrorStatus } from '@coldharvest/contracts/go-v2';
import type { HttpClient, HttpReply } from '../src/http.ts';
import { LaunchAccounts } from '../src/launch/accounts.ts';
import { launchCommand, type LaunchCommand } from '../src/launch/commands.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { EXIT } from '../src/exit-codes.ts';
import { parseArguments as parseArgs } from '../src/args.ts';

const json = (status: number, value: unknown): HttpReply => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
  mediaType: 'application/json',
  requestIdHeader: null,
});

const refusal = (code: keyof typeof researchErrorStatus) =>
  json(researchErrorStatus[code], {
    protocol: 'go-v2',
    requestId: randomUUID(),
    error: { code, message: 'Refused.', retryAfterSeconds: null, currentRevision: null },
  });
const loginReply = (idempotencyKey: string, id: string) =>
  loginResponseSchema.parse({
    protocol: 'go-v2',
    idempotencyKey,
    replayed: false,
    kind: 'local_development',
    participant: { id, handle: 'synthetic' },
    receipt: randomBytes(32).toString('base64url'),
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
  });

async function fixture(t: { after: (fn: () => Promise<void>) => void }, expiresIn = 600, interval = 1) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-handoff-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accounts = new LaunchAccounts(path.join(directory, 'launch-accounts.json'));
  let stdout = '';
  let stderr = '';
  const context = {
    commandName: 'ch' as const,
    // A sign-in names the client's release version.
    version: '0.0.0-fixture',
    invocationCwd: directory,
    profile: LOCAL_DEVELOPMENT,
    env: { HOME: directory, XDG_STATE_HOME: directory, XDG_CONFIG_HOME: path.join(directory, '.config') },
    stdout: { write: (text: string) => void (stdout += text) },
    stderr: { write: (text: string) => void (stderr += text) },
  };
  const grants: string[] = [];
  const polls: string[] = [];
  /** The device code the person approved in the browser, if any. */
  let approved: string | null = null;
  /** A guest's receipt sent with an authorization is refused, as when it expired. */
  let guestProofRefused = false;
  /** One poll is answered `slow_down` with this interval (seconds). */
  let slowDown: number | null = null;
  /** Every poll's request budget is refused, asking to wait this many seconds. */
  let throttle: number | null = null;
  /** A guest enrollment is refused (FORBIDDEN, as a hosted service with no published Terms) until this is false. */
  let refuseGuests = false;
  const guestLogins: string[] = [];
  /** The grant names a page for typing the code other than its link, as a sign-in without research intent does. */
  let codePage = false;
  const polledAt: number[] = [];
  const httpClient: HttpClient = {
    async request(url, message) {
      const body = message.body ? JSON.parse(Buffer.from(message.body).toString()) : null;
      if (url.pathname === '/v2/dev/account-authorization') {
        if (guestProofRefused && message.headers.authorization) return refusal('AUTH_EXPIRED');
        const deviceCode = `chd_${randomBytes(32).toString('base64url').slice(0, 43)}`;
        grants.push(deviceCode);
        const userCode = `BCDFGHJ${'BCD'[grants.length - 1]}`;
        return json(200, {
          deviceCode,
          userCode,
          // As the service issues it: a research sign-in names its full link as the page too.
          ...(() => {
            const complete = `http://127.0.0.1:3030/cli/authorize?request=${randomUUID()}&research=account`;
            return {
              verificationUri: codePage ? 'http://127.0.0.1:3030/cli/authorize' : complete,
              verificationUriComplete: complete,
            };
          })(),
          interval,
          expiresIn,
        });
      }
      if (url.pathname === '/v2/dev/guest') {
        guestLogins.push(body.idempotencyKey);
        return refuseGuests
          ? refusal('FORBIDDEN')
          : json(200, loginReply(body.idempotencyKey, '00000000-0000-4000-8000-00000000c0de'));
      }
      if (url.pathname === '/v2/dev/account-login') {
        polls.push(body.deviceCode);
        polledAt.push(Date.now());
        if (throttle !== null)
          return json(researchErrorStatus.RATE_LIMITED, {
            protocol: 'go-v2',
            requestId: randomUUID(),
            error: { code: 'RATE_LIMITED', message: 'Slow down.', retryAfterSeconds: throttle, currentRevision: null },
          });
        if (slowDown !== null) {
          const asked = slowDown;
          slowDown = null;
          return json(200, { error: 'slow_down', interval: asked });
        }
        if (approved === body.deviceCode)
          return json(200, { login: loginReply(body.idempotencyKey, '00000000-0000-4000-8000-00000000a11c') });
        return json(200, { error: 'authorization_pending', interval });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    },
  };
  const login = (argv: string[], signal?: AbortSignal) => {
    const parsed = parseArgs(['login', ...argv]);
    assert.equal(parsed.ok, true);
    return launchCommand((parsed as { command: LaunchCommand }).command, context, {
      httpClient,
      accounts,
      ...(signal ? { signal } : {}),
    });
  };
  return {
    accounts,
    grants,
    polls,
    login,
    approve: (deviceCode: string) => void (approved = deviceCode),
    refuseGuestProof: () => void (guestProofRefused = true),
    offerCodePage: () => void (codePage = true),
    refuseGuests: (refuse: boolean) => void (refuseGuests = refuse),
    throttle: (seconds: number) => void (throttle = seconds),
    guestLogins,
    slowDown: (seconds: number) => void (slowDown = seconds),
    polledAt,
    stdout: () => stdout,
    stderr: () => stderr,
    clear: () => {
      stdout = '';
      stderr = '';
    },
  };
}

test('a sign-in whose service names another page for the code offers that page, as given', async (t) => {
  const f = await fixture(t);
  f.offerCodePage();
  assert.equal(await f.login(['--no-wait', '--json']), EXIT.ok);
  const handed = JSON.parse(f.stdout());
  assert.equal(handed.codeUrl, 'http://127.0.0.1:3030/cli/authorize');
  assert.match(
    f.stderr(),
    /If the link does not open, go to http:\/\/127\.0\.0\.1:3030\/cli\/authorize and enter the code\./
  );
});

test('login --no-wait hands the sign-in to a person and exits; again, it shows the same code', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.login(['--no-wait', '--json']), EXIT.ok);
  const handed = JSON.parse(f.stdout());
  // A research sign-in keeps its sign-up intent in the link: no other page is offered for the code.
  assert.deepEqual(Object.keys(handed).sort(), ['action', 'expiresAt', 'url', 'userCode']);
  assert.equal(handed.action, 'ask_human');
  assert.match(handed.url, /^http:\/\/127\.0\.0\.1:3030\/cli\/authorize\?request=/);
  assert.doesNotMatch(f.stderr(), /If the link does not open/);
  assert.equal(handed.userCode, 'BCDFGHJB');
  assert.ok(Math.abs(Date.parse(handed.expiresAt) - (Date.now() + 600_000)) < 10_000);
  // The human lines go to stderr; the device code, which signs this machine in, is printed nowhere.
  assert.match(f.stderr(), /Terminal code: BCDFGHJB/);
  assert.match(f.stderr(), /Once it is approved, run ch login to finish signing in\./);
  assert.ok(!f.stdout().includes(f.grants[0]!) && !f.stderr().includes(f.grants[0]!));
  assert.equal(f.polls.length, 0);
  const pending = await f.accounts.browserAuthorization();
  assert.equal(pending.pending?.deviceCode, f.grants[0]);
  assert.equal(pending.handedOff, true);
  assert.equal(pending.expiresAt, handed.expiresAt);
  // A second hand-off before that code expires issues nothing new.
  f.clear();
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  assert.equal(f.grants.length, 1);
  assert.match(f.stdout(), /Terminal code: BCDFGHJB/);
  assert.match(f.stdout(), new RegExp(`The code expires at ${handed.expiresAt.replace(/\./g, '\\.')}\\.`));
});

test('a plain login polls the handed-off code only until its original expiry, then stops without a new code', async (t) => {
  const f = await fixture(t, 3);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  const { expiresAt } = await f.accounts.browserAuthorization();
  f.clear();
  const started = Date.now();
  assert.equal(await f.login([]), EXIT.setup);
  // It polled the same device code, and stopped at the expiry the code was issued with, not 3 s after this login.
  assert.ok(f.polls.length >= 1 && f.polls.every((code) => code === f.grants[0]));
  assert.ok(Date.now() - started < 3_000 + 1_500);
  assert.ok(Date.now() >= Date.parse(expiresAt!));
  assert.equal(f.grants.length, 1);
  assert.match(
    f.stdout(),
    /The sign-in code BCDFGHJB expired before it was approved\. Nothing was signed in; run ch login/
  );
  assert.equal((await f.accounts.browserAuthorization()).pending, null);
  assert.equal(await f.accounts.active(), null);
});

test('a handed-off code that expired is reported by a plain login, and replaced only by another hand-off', async (t) => {
  const f = await fixture(t, 1);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  f.clear();
  assert.equal(await f.login([]), EXIT.setup);
  assert.equal(f.polls.length, 0);
  assert.equal(f.grants.length, 1);
  assert.match(f.stdout(), /The sign-in code BCDFGHJB expired at .+ before it was approved\. Nothing was signed in/);
  assert.equal((await f.accounts.browserAuthorization()).pending, null);
  // A new hand-off after the old one expired starts fresh.
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  f.clear();
  assert.equal(await f.login(['--no-wait', '--json']), EXIT.ok);
  assert.equal(f.grants.length, 3);
  assert.equal(JSON.parse(f.stdout()).userCode, 'BCDFGHJD');
  assert.match(f.stderr(), /The sign-in code BCDFGHJC expired before it was approved\. Starting a new sign-in\./);
});

test('a plain login stopped while it polls leaves the handed-off code pending, to be finished later', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  const before = await f.accounts.browserAuthorization();
  const controller = new AbortController();
  const stopped = f.login([], controller.signal);
  while (!f.polls.length) await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  assert.equal(await stopped, EXIT.interrupted);
  const after = await f.accounts.browserAuthorization();
  assert.equal(after.pending?.deviceCode, f.grants[0]);
  assert.equal(after.expiresAt, before.expiresAt);
  assert.equal(after.handedOff, true);
});

test('login takes --json only with --no-wait', () => {
  assert.deepEqual(parseArgs(['login', '--no-wait']), { ok: true, command: { kind: 'login', noWait: true } });
  assert.deepEqual(parseArgs(['login', '--no-wait', '--json']), {
    ok: true,
    command: { kind: 'login', noWait: true, json: true },
  });
  assert.equal(parseArgs(['login', '--json']).ok, false);
  assert.equal(parseArgs(['setup', '--no-wait']).ok, false);
});

test('a handed-off grant is finished as issued: a retained guest whose proof was refused does not discard it', async (t) => {
  const f = await fixture(t);
  // This machine keeps a guest whose receipt the service no longer accepts.
  const guest = await f.accounts.guestAttempt({
    name: 'coldharvest',
    version: '0.0.0-fixture',
    contractRevision: 'go-v2.62',
  });
  const guestLogin = loginReply(guest.idempotencyKey, randomUUID());
  await f.accounts.loggedGuestIn(guestLogin);
  f.refuseGuestProof();
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  assert.equal(f.grants.length, 1);
  assert.equal((await f.accounts.browserAuthorization()).claimGuestId, null);
  f.approve(f.grants[0]!);
  f.clear();
  const started = Date.now();
  assert.equal(await f.login([]), EXIT.ok, f.stdout());
  // The approved code is the one polled, at once (it may have been approved long ago), and no other is issued.
  assert.deepEqual(f.polls, [f.grants[0]]);
  assert.equal(f.grants.length, 1);
  assert.ok(Date.now() - started < 900, `${Date.now() - started} ms`);
  assert.doesNotMatch(f.stdout(), /predates guest attachment/);
  assert.equal((await f.accounts.active())?.accountId, '00000000-0000-4000-8000-00000000a11c');
  // The grant and its issued record are gone with the sign-in: no copy of the device code is kept.
  assert.equal((await f.accounts.retainedSecrets()).includes(f.grants[0]!), false);
  // What `publish` and `verify` screen for: this account's receipt and keys, and the other account's receipt as well.
  const active = (await f.accounts.active())!;
  const keyed = { ...active, keys: { ...active.keys, openai: 'a-key-of-this-account' } };
  const texts = await f.accounts.privateTexts(keyed, active.receipt!);
  for (const kept of [active.receipt!, guestLogin.receipt, 'a-key-of-this-account']) assert.ok(texts.includes(kept));
  assert.equal(new Set(texts).size, texts.length);
});

test('#179: a pending guest enrollment that would now succeed does not discard a handed-off grant', async (t) => {
  const f = await fixture(t);
  // A guest enrollment was sent and its reply lost; the service refuses it for now.
  await f.accounts.guestAttempt({ name: 'coldharvest', version: '0.0.0-fixture', contractRevision: 'go-v2.62' });
  f.refuseGuests(true);
  assert.equal(await f.login(['--no-wait']), EXIT.ok, f.stdout() + f.stderr());
  assert.equal(f.guestLogins.length, 1);
  assert.equal(f.grants.length, 1);
  assert.equal((await f.accounts.browserAuthorization()).handedOff, true);
  // The person approves the code; the service would now accept the guest enrollment too.
  f.refuseGuests(false);
  f.approve(f.grants[0]!);
  f.clear();
  // Bounded: a new code nobody approves would be polled until it expires.
  assert.equal(await f.login([], AbortSignal.timeout(30_000)), EXIT.ok, f.stdout() + f.stderr());
  // The approved code is the one polled, and no other is issued; the guest enrollment is left pending, not recovered.
  assert.deepEqual(f.polls, [f.grants[0]]);
  assert.equal(f.grants.length, 1);
  assert.equal(f.guestLogins.length, 1);
  assert.equal((await f.accounts.active())?.accountId, '00000000-0000-4000-8000-00000000a11c');
  assert.equal((await f.accounts.guestState())?.participantId ?? null, null);
  // A later sign-in recovers the pending guest beside the account, without activating it, and goes on.
  f.clear();
  assert.equal(await f.login(['--no-wait']), EXIT.ok, f.stdout() + f.stderr());
  assert.equal(f.guestLogins.length, 2);
  assert.equal(f.grants.length, 2);
  assert.equal((await f.accounts.active())?.accountId, '00000000-0000-4000-8000-00000000a11c');
  assert.equal((await f.accounts.guestState())?.participantId, '00000000-0000-4000-8000-00000000c0de');
});

test('#179: a poll whose request budget is refused is not sent again past the grant’s expiry', async (t) => {
  const f = await fixture(t, 2);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  // The service asks every poll to wait 40 seconds, longer than the code lasts.
  f.throttle(40);
  f.clear();
  const started = Date.now();
  assert.equal(await f.login([], AbortSignal.timeout(60_000)), EXIT.setup, f.stdout() + f.stderr());
  // Stopped at once: the wait asked for ends past the code's expiry (2 s), so the code has expired.
  assert.ok(Date.now() - started < 5_000, `${Date.now() - started} ms`);
  assert.equal(f.polls.length, 1);
  assert.match(f.stdout() + f.stderr(), /expired before it was approved/);
});

test('#179: a throttled poll is sent again only while the grant lasts', async (t) => {
  const f = await fixture(t, 2);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  const expires = Date.parse((await f.accounts.browserAuthorization()).expiresAt!);
  // Each poll is asked to wait a second: it is sent again within the grant, never after it.
  f.throttle(1);
  f.clear();
  assert.equal(await f.login([], AbortSignal.timeout(60_000)), EXIT.setup, f.stdout() + f.stderr());
  assert.ok(f.polls.length >= 1);
  for (const at of f.polledAt) assert.ok(at < expires, `${at - expires} ms past expiry`);
  assert.match(f.stdout() + f.stderr(), /expired before it was approved/);
  assert.doesNotMatch(f.stdout() + f.stderr(), /RATE_LIMITED|request budget/i);
});

test('a resumed hand-off never polls past its expiry, however long the poll interval', async (t) => {
  const f = await fixture(t, 2, 5);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  f.clear();
  const started = Date.now();
  assert.equal(await f.login([]), EXIT.setup);
  assert.equal(f.polls.length, 1);
  assert.ok(Date.now() - started < 3_500, `${Date.now() - started} ms`);
  assert.match(f.stdout(), /expired before it was approved\. Nothing was signed in; run ch login --no-wait/);
});

test('logout discards a pending hand-off and every copy of its device code', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  assert.equal((await f.accounts.retainedSecrets()).includes(f.grants[0]!), true);
  await f.accounts.logout();
  assert.equal((await f.accounts.retainedSecrets()).includes(f.grants[0]!), false);
  assert.deepEqual(await f.accounts.browserAuthorization(), {
    preferred: (await f.accounts.browserAuthorization()).preferred,
    pending: null,
    claimGuestId: null,
    expiresAt: null,
    handedOff: false,
  });
});

test('a resumed hand-off waits the interval the service last asked for before polling again', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.login(['--no-wait']), EXIT.ok);
  f.approve(f.grants[0]!);
  f.slowDown(3);
  assert.equal(await f.login([]), EXIT.ok);
  assert.equal(f.polledAt.length, 2);
  assert.ok(f.polledAt[1]! - f.polledAt[0]! >= 2_900, `${f.polledAt[1]! - f.polledAt[0]!} ms`);
});
