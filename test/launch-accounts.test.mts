// The go-v2 local account store: a pending login is replayed exactly as it was first sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { loginResponseSchema, researchContractRevision } from '@coldharvest/contracts/go-v2';
import { LaunchAccounts } from '../src/launch/accounts.ts';

const client = (version: string, contractRevision: string = researchContractRevision) => ({
  name: 'coldharvest' as const,
  version,
  contractRevision,
});

test('a pending login keeps the identity it was first sent with, also after an upgrade', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-accounts-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const first = await new LaunchAccounts(file).loginAttempt(client('1.0.0'));
  assert.equal(first.client.version, '1.0.0');
  // A newer build of the same contract revision replays the saved request: same key, same identity.
  const replay = await new LaunchAccounts(file).loginAttempt(client('1.0.1'));
  assert.deepEqual(replay, first);
  // A build of another contract revision cannot send that request at all. The file stays readable, and the
  // pending login is replaced by a new one.
  const later = await new LaunchAccounts(file).loginAttempt(client('2.0.0', 'synthetic-later-revision'));
  assert.notEqual(later.idempotencyKey, first.idempotencyKey);
  assert.deepEqual(later.client, client('2.0.0', 'synthetic-later-revision'));
  assert.equal(await new LaunchAccounts(file).active(), null);
  // Logging out forgets a pending login.
  await new LaunchAccounts(file).logout();
  const fresh = await new LaunchAccounts(file).loginAttempt(client('2.0.0', 'synthetic-later-revision'));
  assert.notEqual(fresh.idempotencyKey, later.idempotencyKey);
});

test('guest enrollment, restart and existing-account separation and local credential permissions survive a restart', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-guest-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const store = new LaunchAccounts(file);
  const staleAttempt = await store.loginAttempt(client('1.0.0'), null);
  const staleGrant = {
    deviceCode: 'chd_' + randomBytes(32).toString('base64url'),
    userCode: 'BCDFGHJK',
    verificationUri: 'http://localhost:3000/cli/authorize',
    verificationUriComplete: 'http://localhost:3000/cli/authorize?request=synthetic&research=account',
    interval: 5,
    expiresIn: 600,
  };
  await store.saveAuthorization(staleGrant, null, staleAttempt.idempotencyKey);
  // go-v2.61: the first request's interaction is kept with it, so a replay sends the same bytes, whatever starts it.
  const first = await store.guestAttempt(client('1.0.0'), undefined, 'non_interactive');
  assert.equal(first.interaction, 'non_interactive');
  assert.deepEqual(await new LaunchAccounts(file).guestAttempt(client('1.0.1'), undefined, 'terminal'), first);
  const guestId = randomUUID(),
    accountId = randomUUID();
  const reply = {
    protocol: 'go-v2',
    idempotencyKey: first.idempotencyKey,
    replayed: false,
    kind: 'local_development',
    participant: { id: guestId, handle: 'anonymous' },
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
  };
  await new LaunchAccounts(file).loggedGuestIn(loginResponseSchema.parse(reply));
  // An account-only authorization that predates guest enrollment cannot be reused.
  assert.equal((await store.browserAuthorization()).pending, null);
  await assert.rejects(store.saveAuthorization(staleGrant, null, staleAttempt.idempotencyKey), /conflict/);
  await assert.rejects(store.loginAttempt(client('1.0.0'), null), /conflict/);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const login = await new LaunchAccounts(file).loginAttempt(client('1.0.0'));
  const accountReply = loginResponseSchema.parse({
    ...reply,
    idempotencyKey: login.idempotencyKey,
    participant: { id: accountId, handle: 'fixture' },
    receipt: randomBytes(32).toString('base64url'),
  });
  assert.equal((await new LaunchAccounts(file).active())?.accountId, guestId);
  assert.equal((await new LaunchAccounts(file).loggedIn(accountReply)).accountId, accountId);
  assert.equal((await new LaunchAccounts(file).guestState())?.participantId, guestId);
  await assert.rejects(store.logout(reply.receipt), /conflict/);
  assert.equal((await store.active())?.receipt, accountReply.receipt);
  assert.equal((await new LaunchAccounts(file).activateGuest())?.receipt, reply.receipt);
  await assert.rejects(new LaunchAccounts(file).logout(), /conflict/);
  assert.equal((await new LaunchAccounts(file).active())?.receipt, reply.receipt);
  await new LaunchAccounts(file).logout(reply.receipt);
  assert.equal(await new LaunchAccounts(file).guestState(), null);
  assert.ok(!(await fs.readFile(file, 'utf8')).includes(reply.receipt));
});

test('guest pending enrollment and device authorization have explicit recovery and compare-and-swap', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-guest-recovery-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accounts = new LaunchAccounts(path.join(directory, 'launch-accounts.json'));
  const old = await accounts.guestAttempt(client('1.0.0', 'unsupported'));
  await accounts.forgetGuestAttempt(old.idempotencyKey);
  const next = await accounts.guestAttempt(client('1.0.0'));
  assert.notEqual(next.idempotencyKey, old.idempotencyKey);
  await accounts.logout();
  assert.equal(await accounts.guestState(), null);
  const grant = (code: string) => ({
    deviceCode: 'chd_' + code,
    userCode: 'BCDFGHJK',
    verificationUri: 'http://localhost:3000/cli/authorize',
    verificationUriComplete: 'http://localhost:3000/cli/authorize?request=synthetic',
    interval: 5,
    expiresIn: 600,
  });
  const first = grant(randomBytes(32).toString('base64url')),
    second = grant(randomBytes(32).toString('base64url'));
  const attempt = await accounts.loginAttempt(client('1.0.0'));
  await accounts.saveAuthorization(first, null, attempt.idempotencyKey);
  await accounts.saveAuthorization(second, first.deviceCode, attempt.idempotencyKey);
  await assert.rejects(accounts.saveAuthorization(null, first.deviceCode, attempt.idempotencyKey), /conflict/);
  assert.deepEqual((await accounts.browserAuthorization()).pending, second);
  await accounts.logout();
  await assert.rejects(accounts.saveAuthorization(first, null, attempt.idempotencyKey), /conflict/);
});

test('guest attachment persists account-bound replay before changing the local receipt', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-guest-claim-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const store = new LaunchAccounts(file);
  const enrollment = await store.guestAttempt(client('1.0.0'));
  const guest = loginResponseSchema.parse({
    protocol: 'go-v2',
    kind: 'local_development',
    idempotencyKey: enrollment.idempotencyKey,
    replayed: false,
    participant: { id: randomUUID(), handle: 'anonymous' },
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
  await store.loggedGuestIn(guest);
  const attempt = await store.loginAttempt(client('1.0.0'));
  const deviceCode = 'chd_' + randomBytes(32).toString('base64url');
  const grant = {
    deviceCode,
    userCode: 'BCDFGHJK',
    verificationUri: 'http://localhost:3000/cli/authorize',
    verificationUriComplete: 'http://localhost:3000/cli/authorize?request=synthetic&research=guest',
    interval: 5,
    expiresIn: 600,
  };
  await store.saveAuthorization(grant, null, attempt.idempotencyKey);
  const account = {
    ...guest,
    idempotencyKey: attempt.idempotencyKey,
    participant: { id: randomUUID(), handle: 'account' },
    receipt: randomBytes(32).toString('base64url'),
  };
  await assert.rejects(
    store.guestClaimAttempt(account, deviceCode, { accountId: guest.participant.id, receipt: guest.receipt }),
    /conflict/
  );
  await store.saveAuthorization(grant, deviceCode, attempt.idempotencyKey, guest.participant.id);
  const claim = await store.guestClaimAttempt(account, deviceCode, {
    accountId: guest.participant.id,
    receipt: guest.receipt,
  });
  assert.ok(claim);
  assert.equal(claim.guestReceipt, guest.receipt);
  const restart = new LaunchAccounts(file);
  assert.deepEqual(
    await restart.guestClaimAttempt(account, deviceCode, { accountId: guest.participant.id, receipt: guest.receipt }),
    claim
  );
  assert.equal((await restart.active())?.accountId, guest.participant.id);
  await assert.rejects(restart.guestClaimAttempt(account, deviceCode, null), /conflict/);
  await assert.rejects(
    restart.guestClaimAttempt({ ...account, participant: { id: randomUUID(), handle: 'different' } }, deviceCode, {
      accountId: guest.participant.id,
      receipt: guest.receipt,
    }),
    /conflict/
  );
  await restart.loggedIn(account, true, deviceCode, claim);
  assert.equal((await restart.active())?.accountId, account.participant.id);
  assert.equal(await restart.guestState(), null);
  assert.deepEqual((await restart.active())?.claimedGuests, [guest.participant.id]);
  assert.equal((await restart.active())?.claimedIndexPending, true);
  await assert.rejects(restart.claimedIndexReady(account.participant.id, []), /conflict/);
  await restart.claimedIndexReady(account.participant.id, [guest.participant.id]);
  assert.equal((await restart.active())?.claimedIndexPending, false);

  const next = await restart.loginAttempt(client('1.0.0'));
  await restart.loggedIn({ ...account, idempotencyKey: next.idempotencyKey });
  assert.deepEqual((await restart.active())?.claimedGuests, [guest.participant.id]);
  // The server revoked the guest receipt in the claim: it is deleted, not retained anywhere in the store.
  assert.ok(!(await fs.readFile(file, 'utf8')).includes(guest.receipt));
});

test('guest attachment moves a guest key into an empty account slot and deletes one the account already fills', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-guest-keys-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const store = new LaunchAccounts(file);
  const reply = (idempotencyKey: string, id: string, handle: string) =>
    loginResponseSchema.parse({
      protocol: 'go-v2',
      kind: 'local_development',
      idempotencyKey,
      replayed: false,
      participant: { id, handle },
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
  // The account already has an OpenAI key and no Anthropic key.
  const accountId = randomUUID();
  await store.loggedIn(reply((await store.loginAttempt(client('1.0.0'))).idempotencyKey, accountId, 'account'));
  // #156 K3-2: a refresh for a receipt that another sign-in has replaced leaves the newer session as it is.
  const before = (await store.active())!;
  await store.loggedIn(reply((await store.loginAttempt(client('1.0.0'))).idempotencyKey, accountId, 'account'));
  const stale = await store.refreshed(accountId, before.settings, '2000-01-01T00:00:00.000Z', before.receipt);
  assert.notEqual(stale.receipt, before.receipt);
  assert.equal(stale.validUntil, '2100-01-01T00:00:00.000Z');
  // #193: a sign-in again keeps this machine's record of Opus 5.6's refusals and the answer about continuing after one.
  await store.recordSolveRefusal(accountId, {
    model: 'claude-opus-5-6',
    targetVersionId: 'synthetic-version',
    targetNo: 7,
    refusedAt: new Date().toISOString(),
  });
  await store.update(accountId, { refusalFallback: false });
  await store.loggedIn(reply((await store.loginAttempt(client('1.0.0'))).idempotencyKey, accountId, 'account'));
  const signedInAgain = (await store.active())!;
  assert.equal(signedInAgain.refusalFallback, false);
  assert.deepEqual(
    signedInAgain.solveRefusals?.map((value) => value.targetVersionId),
    ['synthetic-version']
  );
  // #156 B1 #2: a change bound to a session's receipt is refused once another sign-in has replaced it.
  await assert.rejects(store.update(accountId, { disclosures: before.disclosures }, before.receipt), /conflict/);
  const accountKey = 'fixture-account-openai-' + randomUUID();
  await store.update(accountId, { keys: { openai: accountKey, anthropic: null } });
  await store.logout();
  // The guest saved a key for each provider.
  const guest = await store.loggedGuestIn(
    reply((await store.guestAttempt(client('1.0.0'))).idempotencyKey, randomUUID(), 'anonymous')
  );
  const guestOpenai = 'fixture-guest-openai-' + randomUUID();
  const guestAnthropic = 'fixture-guest-anthropic-' + randomUUID();
  await store.update(guest.accountId, { keys: { openai: guestOpenai, anthropic: guestAnthropic } });
  const attempt = await store.loginAttempt(client('1.0.0'), guest.receipt);
  const deviceCode = 'chd_' + randomBytes(32).toString('base64url');
  const grant = {
    deviceCode,
    userCode: 'BCDFGHJK',
    verificationUri: 'http://localhost:3000/cli/authorize',
    verificationUriComplete: 'http://localhost:3000/cli/authorize?request=synthetic&research=guest',
    interval: 5,
    expiresIn: 600,
  };
  await store.saveAuthorization(grant, null, attempt.idempotencyKey, guest.accountId);
  const recipient = reply(attempt.idempotencyKey, accountId, 'account');
  const claim = await store.guestClaimAttempt(recipient, deviceCode, {
    accountId: guest.accountId,
    receipt: guest.receipt,
  });
  assert.ok(claim);
  const { account, guestKeys } = await new LaunchAccounts(file).attachedLogin(recipient, true, deviceCode, claim);
  assert.deepEqual(account.keys, { openai: accountKey, anthropic: guestAnthropic });
  assert.deepEqual(guestKeys, [
    { provider: 'openai', outcome: 'deleted' },
    { provider: 'anthropic', outcome: 'moved' },
  ]);
  assert.deepEqual((await store.active())?.keys, { openai: accountKey, anthropic: guestAnthropic });
  // Nothing of the guest's credentials is retained: the revoked receipt and the deleted key are gone, and the
  // moved key is held once, in the account's own slot.
  const text = await fs.readFile(file, 'utf8');
  assert.ok(!text.includes(guest.receipt!));
  assert.ok(!text.includes(guestOpenai));
  assert.equal(text.split(guestAnthropic).length - 1, 1);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  // A setup that read the guest before the claim (another terminal) cannot write its keys back afterwards.
  await assert.rejects(store.update(guest.accountId, { keys: { openai: guestOpenai, anthropic: null } }), /conflict/);
  await assert.rejects(store.refreshed(guest.accountId, guest.settings, guest.validUntil, guest.receipt), /conflict/);
  assert.ok(!(await fs.readFile(file, 'utf8')).includes(guestOpenai));
});

test('J: a standalone development login claims the retained guest without a browser grant, durably', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-guest-dev-claim-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const store = new LaunchAccounts(file);
  const enrollment = await store.guestAttempt(client('1.0.0'));
  const settings = {
    revision: 1,
    preferences: {
      workTypes: ['open_problem'],
      fields: { selection: 'all_active' },
      providers: [],
      defaultProvider: null,
      solverSeed: 'unset',
    },
  };
  const guest = loginResponseSchema.parse({
    protocol: 'go-v2',
    kind: 'local_development',
    idempotencyKey: enrollment.idempotencyKey,
    replayed: false,
    participant: { id: randomUUID(), handle: 'anonymous' },
    receipt: randomBytes(32).toString('base64url'),
    validUntil: '2100-01-01T00:00:00.000Z',
    settings,
    capabilities: { adminScout: false },
  });
  await store.loggedGuestIn(guest);
  const attempt = await store.loginAttempt(client('1.0.0'));
  const account = loginResponseSchema.parse({
    ...guest,
    idempotencyKey: attempt.idempotencyKey,
    participant: { id: randomUUID(), handle: 'developer' },
    receipt: randomBytes(32).toString('base64url'),
  });
  const proof = { accountId: guest.participant.id, receipt: guest.receipt };
  // Without the development flag a new claim still needs a guest-bound browser grant.
  await assert.rejects(store.guestClaimAttempt(account, null, proof), /conflict/);
  const claim = await store.guestClaimAttempt(account, null, proof, true);
  assert.ok(claim);
  assert.deepEqual([claim.guestParticipantId, claim.guestReceipt], [guest.participant.id, guest.receipt]);
  // The pending claim survives a restart and is replayed with the same key; the guest receipt is kept until then.
  const restart = new LaunchAccounts(file);
  assert.deepEqual(await restart.guestClaimAttempt(account, null, proof, true), claim);
  assert.equal((await restart.retainedGuest())?.receipt, guest.receipt);
  // A development claim never pairs with a browser grant's device code.
  await assert.rejects(restart.guestClaimAttempt(account, 'chd_' + 'x'.repeat(43), proof, true), /conflict/);
  // A claim the server refused before acting (a development server without development claims) is withdrawn:
  // only that exact claim, and the next development login records a new one.
  await restart.withdrawGuestClaim(account.participant.id, randomUUID());
  assert.equal((await restart.guestState())?.claim?.idempotencyKey, claim.idempotencyKey);
  await restart.withdrawGuestClaim(account.participant.id, claim.idempotencyKey);
  assert.equal((await restart.guestState())?.claim, undefined);
  assert.equal((await restart.retainedGuest())?.receipt, guest.receipt);
  const renewed = await restart.guestClaimAttempt(account, null, proof, true);
  assert.notEqual(renewed!.idempotencyKey, claim.idempotencyKey);
  const { account: signedIn } = await restart.attachedLogin(account, false, null, renewed!);
  assert.equal(signedIn.accountId, account.participant.id);
  assert.deepEqual(signedIn.claimedGuests, [guest.participant.id]);
  assert.equal(await restart.guestState(), null);
  assert.equal(await restart.retainedGuest(), null);
});

test('parallel run commands wait for short account writes and leave a held lock in place', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-account-contention-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const lock = file + '.lock';
  const accounts = new LaunchAccounts(file, { waitForWriter: true });
  await fs.writeFile(lock, 'another writer', { mode: 0o600 });
  await assert.rejects(new LaunchAccounts(file).active(), { reason: 'busy' });
  const [active, first] = await Promise.all([
    accounts.active(),
    accounts.loginAttempt(client('1.0.0')),
    delay(100).then(() => fs.unlink(lock)),
  ]);
  assert.equal(active, null);
  assert.deepEqual(await new LaunchAccounts(file).loginAttempt(client('1.0.0')), first);
  await fs.writeFile(lock, 'still held', { mode: 0o600 });
  await assert.rejects(accounts.active(), { reason: 'busy' });
  assert.equal(await fs.readFile(lock, 'utf8'), 'still held');
});
