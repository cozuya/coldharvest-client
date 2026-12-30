// The go-v2 local account: the development receipt, the settings the service last acknowledged and the
// provider keys. A separate file from the go-v1 account store, which stays readable and is never rewritten.
import { checkDefaultsSchema, type CheckDefaults } from './after-solve.ts';
import { type ModelAccessEntry, storedModelAccessSchema, withModelAccess } from './model-access.ts';
import { storedSolveRefusalsSchema, withSolveRefusal, type SolveRefusalEntry } from './solve-only.ts';
import { LOCAL_DEVELOPMENT, releaseStateFolder, type BuildProfile } from '../profile.ts';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  accountSettingsSchema,
  canonicalTransportJson,
  idSchema,
  instantSchema,
  loginResponseSchema,
  accountAuthorizationResponseSchema,
  interactionSchema,
} from '@coldharvest/contracts/go-v2';
import { accountFile, providerKeySchema } from '../persistence/accounts.ts';
import { PrivateStore, PrivateStoreError } from '../persistence/private-store.ts';
import { targetSourceSchema } from './target-source.ts';

export const launchAccountSchema = z.strictObject({
  accountId: idSchema,
  handle: z.string().min(1).max(200),
  receipt: loginResponseSchema.shape.receipt.nullable(),
  validUntil: instantSchema.nullable(),
  // Informational only. Every admin action is still authorized by the service.
  capabilities: loginResponseSchema.shape.capabilities,
  settings: accountSettingsSchema,
  keys: z.strictObject({ openai: providerKeySchema.nullable(), anthropic: providerKeySchema.nullable() }),
  /** The notices the participant accepted in `setup`, by version. */
  disclosures: z.strictObject({ contribution: z.string().nullable(), byok: z.string().nullable() }),
  /**
   * go-v2.14 (#93): where `go` looks for targets, as chosen in `setup` on this machine. Absent until chosen: a GO
   * start then asks for the recommended inventory.
   */
  targetSource: targetSourceSchema.optional(),
  claimedGuests: z.array(idSchema).max(10000).optional(),
  claimedIndexPending: z.boolean().optional(),
  /**
   * The contract revision this account's session was negotiated at: the revision its login was sent with. The
   * service binds what the session may send and read to it (go-v2.28: a spend minimum). Absent for a session an
   * earlier build logged in, which is treated as older.
   */
  sessionRevision: z.string().min(1).max(200).optional(),
  /** go-v2.55: what this machine's probes found about the preferred models of its plan (Mythos 5.2), with when. */
  modelAccess: storedModelAccessSchema.optional(),
  /** #193 (go-v2.69): the solve-only model's refusals this machine saw for the account, by target version. Private. */
  solveRefusals: storedSolveRefusalsSchema.optional(),
  /**
   * #193: whether a run Opus 5.6 declines continues at once on the ordinary route (Mythos 5.2 or Fable 5.2), as chosen
   * in `setup` on this machine. Absent until chosen: on.
   */
  refusalFallback: z.boolean().optional(),
});
export type LaunchAccount = z.infer<typeof launchAccountSchema>;
// The identity a login was sent with. The revision is stored as text, not as the current contract's literal:
// a file written by an older build must stay readable after an upgrade.
const sentClientSchema = z.strictObject({
  name: z.literal('coldharvest'),
  version: z.string().min(1).max(200),
  contractRevision: z.string().min(1).max(200),
});
type SentClient = z.infer<typeof sentClientSchema>;
export const launchAccountStateSchema = z
  .strictObject({
    version: z.literal(1),
    active: idSchema.nullable(),
    accounts: z.array(launchAccountSchema),
    /**
     * A login whose reply has not been stored yet, as it was first sent: its key and the client identity of
     * the build that sent it. A lost reply is replayed with the same bytes, also after an upgrade.
     */
    loginAttempt: z.strictObject({ idempotencyKey: idSchema, client: sentClientSchema }).nullable(),
    guest: z
      .strictObject({
        participantId: idSchema.nullable(),
        // go-v2.25: the Terms version the participant accepted before this guest was first requested.
        pending: z
          .strictObject({
            idempotencyKey: idSchema,
            client: sentClientSchema,
            acceptedTermsVersion: z
              .string()
              .regex(/^[A-Za-z0-9._-]{1,100}$/)
              .optional(),
            // go-v2.61 (#192): whether the command that first requested this guest ran in a terminal.
            interaction: interactionSchema.optional(),
          })
          .nullable(),
        claim: z.strictObject({ idempotencyKey: idSchema, accountId: idSchema }).optional(),
      })
      .optional(),
    authorization: accountAuthorizationResponseSchema.nullable().optional(),
    authorizationClaimGuestId: idSchema.nullable().optional(),
    /**
     * #192 W8: when the pending browser sign-in was issued, so polling it again keeps its original expiry, and whether
     * it was handed to a person to approve (a sign-in that does not wait). It applies only to the grant with this
     * device code; one left from an earlier grant means nothing.
     */
    authorizationIssued: z
      .strictObject({ deviceCode: z.string().min(1), expiresAt: instantSchema, handedOff: z.boolean() })
      .nullable()
      .optional(),
    browserLogin: z.boolean().optional(),
  })
  .superRefine((state, ctx) => {
    const ids = state.accounts.map((account) => account.accountId);
    if (new Set(ids).size !== ids.length || (state.active !== null && !ids.includes(state.active)))
      ctx.addIssue({ code: 'custom', message: 'The active account must exist uniquely.' });
    const claimed = state.accounts.flatMap((account) => account.claimedGuests ?? []);
    if (
      new Set(claimed).size !== claimed.length ||
      state.accounts.some((account) => account.claimedGuests?.includes(account.accountId)) ||
      (state.guest?.participantId && claimed.includes(state.guest.participantId))
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid confirmed guest history association.' });
    if (state.guest?.participantId && !ids.includes(state.guest.participantId))
      ctx.addIssue({ code: 'custom', message: 'Invalid guest enrollment.' });
  });
// Accept the unreleased file on read. Every write must still parse on 0.1.32.
const stateSchema = launchAccountStateSchema
  .safeExtend({ checkDefaults: checkDefaultsSchema.optional() })
  .transform(({ checkDefaults: _old, ...state }) => state);
type State = z.infer<typeof stateSchema>;
/**
 * A guest whose claim the server confirmed. Its receipt and keys were deleted or moved on confirmation; a command
 * that read the guest before then (a `setup` still answering in another terminal) cannot write them back.
 */
const claimed = (state: State, accountId: string) =>
  state.accounts.some((account) => account.claimedGuests?.includes(accountId));

/** What a guest attachment did with one of the guest's provider keys (see `attachedLogin`). */
export type GuestKeyOutcome = { provider: 'openai' | 'anthropic'; outcome: 'moved' | 'deleted' };

/** The go-v2 accounts file; a release build's is its own (see launchJournalRoot). */
export const launchAccountFile = (
  env: Readonly<NodeJS.ProcessEnv>,
  profile: Pick<BuildProfile, 'kind' | 'backendOrigin'> = LOCAL_DEVELOPMENT
) =>
  profile.kind === 'release'
    ? path.join(path.dirname(path.dirname(accountFile(env))), releaseStateFolder(profile), 'launch-accounts.json')
    : path.join(path.dirname(accountFile(env)), 'launch-accounts.json');

function applyLoginReply(
  state: State,
  reply: z.infer<typeof loginResponseSchema>,
  sessionRevision: string,
  activate = true
): LaunchAccount {
  const prior = state.accounts.find((value) => value.accountId === reply.participant.id);
  const account: LaunchAccount = {
    accountId: reply.participant.id,
    handle: reply.participant.handle,
    receipt: reply.receipt,
    validUntil: reply.validUntil,
    capabilities: reply.capabilities,
    // A cached revision newer than the reply's is kept: a late login replay never rolls settings back.
    settings: prior && prior.settings.revision > reply.settings.revision ? prior.settings : reply.settings,
    keys: prior?.keys ?? { openai: null, anthropic: null },
    disclosures: prior?.disclosures ?? { contribution: null, byok: null },
    ...(prior?.targetSource ? { targetSource: prior.targetSource } : {}),
    ...(prior?.claimedGuests ? { claimedGuests: prior.claimedGuests } : {}),
    ...(prior?.claimedIndexPending ? { claimedIndexPending: true } : {}),
    ...(prior?.modelAccess ? { modelAccess: prior.modelAccess } : {}),
    ...(prior?.solveRefusals ? { solveRefusals: prior.solveRefusals } : {}),
    ...(prior?.refusalFallback !== undefined ? { refusalFallback: prior.refusalFallback } : {}),
    sessionRevision,
  };
  state.accounts = [...state.accounts.filter((value) => value.accountId !== account.accountId), account];
  if (activate) state.active = account.accountId;
  return account;
}

export class LaunchAccounts {
  private readonly store: PrivateStore<State>;
  private readonly checks: PrivateStore<CheckDefaults>;
  /** A file of its own: an earlier client refuses an account file with a field it does not know. */
  private readonly openAlex: PrivateStore<{ key: string | null }>;
  private readonly waitForWriter: boolean;
  /** The key OPENALEX_API_KEY gives, which is used before a saved one and never stored. */
  private readonly openAlexEnv: string | null;
  constructor(file: string, options: { waitForWriter?: boolean; openAlexKey?: string | undefined } = {}) {
    this.waitForWriter = options.waitForWriter === true;
    const given = providerKeySchema.safeParse(options.openAlexKey?.trim());
    this.openAlexEnv = given.success ? given.data : null;
    this.openAlex = new PrivateStore(
      path.join(path.dirname(file), 'launch-openalex.json'),
      z.strictObject({ key: providerKeySchema.nullable() }),
      () => ({ key: null })
    );
    this.checks = new PrivateStore(
      path.join(path.dirname(file), 'launch-checks.json'),
      checkDefaultsSchema,
      () => ({})
    );
    this.store = new PrivateStore(file, stateSchema, () => ({
      version: 1,
      active: null,
      accounts: [],
      loginAttempt: null,
    }));
  }
  // Run slots share one account file. Like the journal, allow two seconds for a sibling's short write.
  // PrivateStore reports busy before a write acquires its lock. Never replay other failures or clear a lock.
  private async withWriterWait<T>(operation: () => Promise<T>): Promise<T> {
    const deadline = performance.now() + 2000;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        const remaining = deadline - performance.now();
        if (!this.waitForWriter || !(error instanceof PrivateStoreError) || error.reason !== 'busy' || remaining <= 0)
          throw error;
        await delay(Math.min(25, remaining));
      }
    }
  }
  private read() {
    return this.withWriterWait(() => this.store.read());
  }
  /**
   * Every change to the state. #192 W8: the issued record of a pending grant copies its device code, so it never
   * outlives that grant, whichever change discards it (sign-in, logout, a guest, a new grant).
   */
  private change(apply: (state: State) => void): Promise<void> {
    return this.withWriterWait(() =>
      this.store.update((state) => {
        apply(state);
        if (state.authorizationIssued && state.authorizationIssued.deviceCode !== state.authorization?.deviceCode)
          state.authorizationIssued = null;
      })
    );
  }
  /**
   * go-v2.46: every receipt and provider key this store keeps, for every account (signed out or not, the guest
   * included). Text that goes out as public research must hold none of them.
   */
  async retainedSecrets(): Promise<string[]> {
    const state = await this.read();
    return [
      this.openAlexEnv,
      (await this.withWriterWait(() => this.openAlex.read())).key,
      ...state.accounts.flatMap((account) => [account.receipt, account.keys.openai, account.keys.anthropic]),
      // A browser login still pending: its device code signs this machine in, and its user code and link approve it.
      state.authorization?.deviceCode,
      state.authorization?.userCode,
      state.authorization?.verificationUriComplete,
      state.authorizationIssued?.deviceCode,
      // A guest enrollment or login still pending: its key replays the request and recovers its session.
      state.guest?.pending?.idempotencyKey,
      state.loginAttempt?.idempotencyKey,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  }
  /**
   * What no published file may hold: the credentials in use and every other one kept on this machine, whichever
   * account it belongs to. A store that cannot be read stops the command that asks.
   */
  async privateTexts(account: LaunchAccount, receipt: string): Promise<string[]> {
    const own = Object.values(account.keys).filter((key): key is string => typeof key === 'string');
    return [...new Set([receipt, ...own, ...(await this.retainedSecrets())])];
  }
  /** A person's own OpenAlex key, for novelty checks alone, and where it comes from; null without one. */
  async openAlexKey(): Promise<{ key: string; from: 'environment' | 'saved' } | null> {
    if (this.openAlexEnv) return { key: this.openAlexEnv, from: 'environment' };
    const { key } = await this.withWriterWait(() => this.openAlex.read());
    return key === null ? null : { key, from: 'saved' };
  }
  async saveOpenAlexKey(key: string | null) {
    await this.withWriterWait(() =>
      this.openAlex.update(
        (saved) => {
          saved.key = key === null ? null : providerKeySchema.parse(key);
        },
        { setAsideUnreadable: true }
      )
    );
  }
  async checkDefaults(): Promise<CheckDefaults> {
    return this.withWriterWait(() => this.checks.read()).catch(() => ({}));
  }
  async saveCheckDefaults(answers: CheckDefaults) {
    await this.withWriterWait(() =>
      this.checks.update(
        (saved) => {
          Object.assign(saved, answers);
        },
        { setAsideUnreadable: true }
      )
    );
  }
  /** The signed-in account, or null. An expired receipt is still returned: the service decides. */
  async active(): Promise<LaunchAccount | null> {
    const state = await this.read();
    const account = state.accounts.find((value) => value.accountId === state.active);
    return account?.receipt ? account : null;
  }
  /**
   * The pending login, or a new one for this build. A pending login sent under another contract revision
   * cannot be sent by this build at all; it is replaced, which only means a new session.
   */
  async loginAttempt(
    client: SentClient,
    expectedGuestReceipt?: string | null
  ): Promise<NonNullable<State['loginAttempt']>> {
    let attempt!: NonNullable<State['loginAttempt']>;
    await this.change((state) => {
      const activeGuestReceipt =
        state.active && state.active === state.guest?.participantId
          ? (state.accounts.find((value) => value.accountId === state.active)?.receipt ?? null)
          : null;
      if (expectedGuestReceipt !== undefined && activeGuestReceipt !== expectedGuestReceipt)
        throw new PrivateStoreError('conflict');
      if (state.loginAttempt?.client.contractRevision !== client.contractRevision)
        state.loginAttempt = { idempotencyKey: randomUUID(), client };
      attempt = structuredClone(state.loginAttempt);
    });
    return attempt;
  }
  /**
   * Drops a pending login the service refused for good (its session has since expired or was revoked, or
   * the key is taken): replaying it could never succeed, and a new login only means a new session.
   */
  async forgetLogin(idempotencyKey: string): Promise<void> {
    await this.change((state) => {
      if (state.loginAttempt?.idempotencyKey === idempotencyKey) state.loginAttempt = null;
    });
  }
  async loggedIn(
    reply: z.infer<typeof loginResponseSchema>,
    browser = false,
    expectedDeviceCode: string | null = null,
    claimedGuest?: { guestParticipantId: string; idempotencyKey: string }
  ): Promise<LaunchAccount> {
    return (await this.attachedLogin(reply, browser, expectedDeviceCode, claimedGuest)).account;
  }
  /**
   * `loggedIn`, and for a server-confirmed guest claim what happened to each of the guest's provider keys: it
   * moved into the account's empty slot, or the account already had a key for that provider, which is kept, and
   * the guest's was deleted.
   */
  async attachedLogin(
    reply: z.infer<typeof loginResponseSchema>,
    browser = false,
    expectedDeviceCode: string | null = null,
    claimedGuest?: { guestParticipantId: string; idempotencyKey: string }
  ): Promise<{ account: LaunchAccount; guestKeys: GuestKeyOutcome[] }> {
    let account!: LaunchAccount;
    let guestKeys: GuestKeyOutcome[] = [];
    await this.change((state) => {
      guestKeys = [];
      if (
        state.loginAttempt?.idempotencyKey !== reply.idempotencyKey ||
        (state.authorization?.deviceCode ?? null) !== expectedDeviceCode
      )
        throw new PrivateStoreError('conflict');
      if (claimedGuest) {
        if (
          state.guest?.participantId !== claimedGuest.guestParticipantId ||
          state.guest.claim?.accountId !== reply.participant.id ||
          state.guest.claim.idempotencyKey !== claimedGuest.idempotencyKey
        )
          throw new PrivateStoreError('conflict');
        delete state.guest;
      } else if (state.guest?.participantId === reply.participant.id) {
        // New account: same id, old ordinary guest receipt replaced in place.
        delete state.guest;
      }
      account = applyLoginReply(state, reply, state.loginAttempt.client.contractRevision);
      if (claimedGuest) {
        // The server revoked every guest session in the claim, so the guest's receipt can no longer be used:
        // it is deleted, not kept. Each guest provider key moves into the account's own slot when that slot is
        // empty. When the account already has a key for that provider, the account's key is kept and the
        // guest's is deleted. Nothing of the guest's credentials is retained anywhere.
        const guestAccount = state.accounts.find((value) => value.accountId === claimedGuest.guestParticipantId);
        if (guestAccount) {
          guestAccount.receipt = null;
          guestAccount.validUntil = null;
          for (const provider of ['openai', 'anthropic'] as const) {
            const guestKey = guestAccount.keys[provider];
            guestAccount.keys[provider] = null;
            if (guestKey === null) continue;
            if (account.keys[provider] === null) {
              account.keys[provider] = guestKey;
              guestKeys.push({ provider, outcome: 'moved' });
            } else if (account.keys[provider] !== guestKey) guestKeys.push({ provider, outcome: 'deleted' });
          }
        }
        account.claimedGuests = [...new Set([...(account.claimedGuests ?? []), claimedGuest.guestParticipantId])];
        account.claimedIndexPending = true;
      }
      state.loginAttempt = null;
      state.authorization = null;
      state.authorizationClaimGuestId = null;
      state.browserLogin = browser;
    });
    return { account, guestKeys };
  }
  /** Only an authoritative atomic index rebuild for this exact association can mark it complete. */
  async claimedIndexReady(accountId: string, expected: readonly string[]) {
    await this.change((state) => {
      const account = state.accounts.find((value) => value.accountId === accountId);
      if (!account || canonicalTransportJson(account.claimedGuests ?? []) !== canonicalTransportJson(expected))
        throw new PrivateStoreError('conflict');
      account.claimedIndexPending = false;
    });
  }
  /** Existing ordinary guest receipt, even when a previous build signed in to another account. */
  async retainedGuest() {
    const state = await this.read();
    return (
      state.accounts.find((value) => value.accountId === state.guest?.participantId && value.receipt !== null) ?? null
    );
  }
  /**
   * Persist only the account-bound replay key; the original receipt stays in the ordinary account slot. A new claim
   * needs a browser grant begun with the guest proof, or (`development`) a standalone development login, which has
   * no browser grant.
   */
  /** Forgets a claim the service refused before acting on it (a development server without development claims). */
  async withdrawGuestClaim(accountId: string, idempotencyKey: string) {
    await this.change((state) => {
      const claim = state.guest?.claim;
      if (claim?.accountId === accountId && claim.idempotencyKey === idempotencyKey) delete state.guest!.claim;
    });
  }
  async guestClaimAttempt(
    reply: z.infer<typeof loginResponseSchema>,
    expectedDeviceCode: string | null,
    expectedGuest: Pick<LaunchAccount, 'accountId' | 'receipt'> | null,
    development = false
  ) {
    let attempt: { guestParticipantId: string; guestReceipt: string; idempotencyKey: string } | null = null;
    await this.change((state) => {
      if (
        state.loginAttempt?.idempotencyKey !== reply.idempotencyKey ||
        (state.authorization?.deviceCode ?? null) !== expectedDeviceCode
      )
        throw new PrivateStoreError('conflict');
      const guest = state.guest;
      const retained = state.accounts.find(
        (value) => value.accountId === guest?.participantId && value.receipt !== null
      );
      if (
        (retained?.accountId ?? null) !== (expectedGuest?.accountId ?? null) ||
        (retained?.receipt ?? null) !== (expectedGuest?.receipt ?? null)
      )
        throw new PrivateStoreError('conflict');
      if (!guest?.participantId || guest.participantId === reply.participant.id) return;
      const receipt = retained?.receipt;
      if (!receipt) throw new PrivateStoreError('conflict');
      if (guest.claim && guest.claim.accountId !== reply.participant.id) throw new PrivateStoreError('conflict');
      if (
        !guest.claim &&
        (development
          ? expectedDeviceCode !== null
          : !expectedDeviceCode || state.authorizationClaimGuestId !== guest.participantId)
      )
        throw new PrivateStoreError('conflict');
      guest.claim ??= { accountId: reply.participant.id, idempotencyKey: randomUUID() };
      attempt = {
        guestParticipantId: guest.participantId,
        guestReceipt: receipt,
        idempotencyKey: guest.claim.idempotencyKey,
      };
    });
    return attempt as { guestParticipantId: string; guestReceipt: string; idempotencyKey: string } | null;
  }
  async guestState() {
    return (await this.read()).guest ?? null;
  }
  async activateGuest(): Promise<LaunchAccount | null> {
    let account: LaunchAccount | null = null;
    await this.change((state) => {
      const existing = state.accounts.find((value) => value.accountId === state.guest?.participantId);
      if (existing?.receipt) {
        if (state.active !== existing.accountId) {
          state.authorization = null;
          state.authorizationClaimGuestId = null;
          state.loginAttempt = null;
        }
        state.active = existing.accountId;
        account = structuredClone(existing);
      }
    });
    return account;
  }
  /**
   * The guest login to send: a pending one exactly as it was first sent, or a new one that records the Terms
   * version the participant accepted, if any.
   */
  async guestAttempt(
    client: SentClient,
    acceptedTermsVersion?: string,
    interaction?: z.infer<typeof interactionSchema>
  ) {
    let attempt!: {
      idempotencyKey: string;
      client: SentClient;
      acceptedTermsVersion?: string | undefined;
      interaction?: z.infer<typeof interactionSchema> | undefined;
    };
    await this.change((state) => {
      state.guest ??= { participantId: null, pending: null };
      if (state.guest.participantId) throw new PrivateStoreError('conflict');
      state.guest.pending ??= {
        idempotencyKey: randomUUID(),
        client,
        ...(acceptedTermsVersion === undefined ? {} : { acceptedTermsVersion }),
        ...(interaction === undefined ? {} : { interaction }),
      };
      attempt = structuredClone(state.guest.pending);
    });
    return attempt;
  }
  async forgetGuestAttempt(idempotencyKey: string) {
    await this.change((state) => {
      if (state.guest?.participantId === null && state.guest.pending?.idempotencyKey === idempotencyKey)
        delete state.guest;
    });
  }
  async loggedGuestIn(reply: z.infer<typeof loginResponseSchema>) {
    let account!: LaunchAccount;
    await this.change((state) => {
      if (!state.guest || state.guest.pending?.idempotencyKey !== reply.idempotencyKey)
        throw new PrivateStoreError('conflict');
      const sessionRevision = state.guest.pending.client.contractRevision;
      state.guest.participantId = reply.participant.id;
      state.guest.pending = null;
      // If an account login completed while the guest enrollment was in flight,
      // retain the guest receipt without silently changing the selected account.
      const activate = state.active === null || state.active === reply.participant.id;
      if (activate) {
        // A prior account-only grant cannot attach this newly enrolled guest.
        state.authorization = null;
        state.authorizationClaimGuestId = null;
        state.loginAttempt = null;
      }
      account = applyLoginReply(state, reply, sessionRevision, activate);
    });
    if ((await this.active())?.accountId !== account.accountId) throw new PrivateStoreError('conflict');
    return account;
  }
  async browserAuthorization() {
    const state = await this.read();
    const issued =
      state.authorization && state.authorizationIssued?.deviceCode === state.authorization.deviceCode
        ? state.authorizationIssued
        : null;
    return {
      preferred: state.browserLogin === true,
      pending: state.authorization ?? null,
      claimGuestId: state.authorizationClaimGuestId ?? null,
      /** When the pending grant expires, if this install recorded it when the grant was issued. */
      expiresAt: issued?.expiresAt ?? null,
      /** Whether the pending grant was handed to a person to approve, with no command waiting for it. */
      handedOff: issued?.handedOff === true,
    };
  }
  async saveAuthorization(
    authorization: z.infer<typeof accountAuthorizationResponseSchema> | null,
    expectedDeviceCode: string | null,
    expectedAttempt: string,
    claimGuestId: string | null = null
  ) {
    await this.change((state) => {
      if (
        (state.authorization?.deviceCode ?? null) !== expectedDeviceCode ||
        state.loginAttempt?.idempotencyKey !== expectedAttempt
      )
        throw new PrivateStoreError('conflict');
      if (authorization && claimGuestId && state.guest?.participantId !== claimGuestId)
        throw new PrivateStoreError('conflict');
      state.authorization = authorization;
      state.authorizationClaimGuestId = authorization ? claimGuestId : null;
      // A new grant's expiry counts from its issue, here; a later poll keeps it.
      state.authorizationIssued = authorization
        ? {
            deviceCode: authorization.deviceCode,
            expiresAt: new Date(Date.now() + authorization.expiresIn * 1000).toISOString(),
            handedOff: false,
          }
        : null;
    });
  }
  /** #192 W8: this pending grant was handed to a person to approve; the command that issued it did not wait. */
  async handOffAuthorization(deviceCode: string) {
    await this.change((state) => {
      if (state.authorization?.deviceCode !== deviceCode || state.authorizationIssued?.deviceCode !== deviceCode)
        throw new PrivateStoreError('conflict');
      state.authorizationIssued.handedOff = true;
    });
  }
  /**
   * go-v2.55: keeps what a probe (or a run the plan refused) found about one preferred model, in place of any earlier
   * result for it. Nothing else of the account changes; an account that is gone or claimed keeps nothing.
   */
  async recordModelAccess(accountId: string, entry: ModelAccessEntry): Promise<void> {
    await this.change((state) => {
      const account = state.accounts.find((value) => value.accountId === accountId);
      if (!account || claimed(state, accountId)) throw new PrivateStoreError('conflict');
      account.modelAccess = withModelAccess(account.modelAccess, entry);
    });
  }
  /**
   * #193: keeps a refusal of the solve-only model for one target version, in place of an earlier one for it. Nothing
   * else of the account changes; an account that is gone or claimed keeps nothing.
   */
  async recordSolveRefusal(accountId: string, entry: SolveRefusalEntry): Promise<void> {
    await this.change((state) => {
      const account = state.accounts.find((value) => value.accountId === accountId);
      if (!account || claimed(state, accountId)) throw new PrivateStoreError('conflict');
      account.solveRefusals = withSolveRefusal(account.solveRefusals, entry);
    });
  }
  /** What `setup` changed for one account. A mutation's reply never moves settings to an older revision. */
  async update(
    accountId: string,
    change: Partial<
      Pick<LaunchAccount, 'settings' | 'keys' | 'disclosures' | 'validUntil' | 'targetSource' | 'refusalFallback'>
    >,
    /** #156 B1 #2: only while the account still holds this exact receipt (a consent given to that session). */
    receipt?: LaunchAccount['receipt']
  ): Promise<LaunchAccount> {
    let updated!: LaunchAccount;
    await this.change((state) => {
      const account = state.accounts.find((value) => value.accountId === accountId);
      if (!account || claimed(state, accountId)) throw new PrivateStoreError('conflict');
      if (receipt !== undefined && account.receipt !== receipt) throw new PrivateStoreError('conflict');
      if (change.settings) {
        if (
          change.settings.revision === account.settings.revision &&
          canonicalTransportJson(change.settings) !== canonicalTransportJson(account.settings)
        )
          throw new PrivateStoreError('conflict');
        if (change.settings.revision > account.settings.revision) account.settings = change.settings;
      }
      if (change.keys) account.keys = change.keys;
      if (change.disclosures) account.disclosures = change.disclosures;
      if (change.targetSource) account.targetSource = change.targetSource;
      if (change.refusalFallback !== undefined) account.refusalFallback = change.refusalFallback;
      if (change.validUntil !== undefined) account.validUntil = change.validUntil;
      updated = structuredClone(account);
    });
    return updated;
  }
  /**
   * The service's own current answer (the `session` read every command starts with) replaces the cache, also
   * with a lower revision: a development database that was recreated starts its revisions again, and a cache
   * that only ever moved forward would then refuse every start for good.
   */
  /**
   * Stores what the service said of the session `receipt` names. #156 K3-2: a sign-in elsewhere that replaced that
   * receipt meanwhile keeps its own session; the account is returned as it now is, for the caller to compare.
   */
  async refreshed(
    accountId: string,
    settings: LaunchAccount['settings'],
    validUntil: LaunchAccount['validUntil'],
    receipt: LaunchAccount['receipt']
  ): Promise<LaunchAccount> {
    let updated!: LaunchAccount;
    await this.change((state) => {
      const account = state.accounts.find((value) => value.accountId === accountId);
      if (!account || claimed(state, accountId)) throw new PrivateStoreError('conflict');
      if (account.receipt === receipt) {
        account.settings = settings;
        account.validUntil = validUntil;
      }
      updated = structuredClone(account);
    });
    return updated;
  }
  /** `expectedReceipt`: the active receipt the command read (and asked the service to end); another sign-in since conflicts. */
  async logout(confirmedGuestReceipt: string | null = null, expectedReceipt?: string | null): Promise<void> {
    await this.change((state) => {
      const account = state.accounts.find((value) => value.accountId === state.active);
      const activeGuest = account && account.accountId === state.guest?.participantId;
      if (
        (activeGuest && account.receipt !== confirmedGuestReceipt) ||
        (confirmedGuestReceipt !== null && (!activeGuest || account.receipt !== confirmedGuestReceipt)) ||
        (expectedReceipt !== undefined && (account?.receipt ?? null) !== expectedReceipt)
      )
        throw new PrivateStoreError('conflict');
      if (account) {
        account.receipt = null;
        account.validUntil = null;
      }
      state.active = null;
      state.loginAttempt = null;
      state.authorization = null;
      state.authorizationClaimGuestId = null;
      if (state.guest?.participantId === null || account?.accountId === state.guest?.participantId) delete state.guest;
    });
  }
}
