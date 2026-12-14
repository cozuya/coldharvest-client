// Account receipts and provider keys are local-only, never invocation/workspace manifest fields.
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  idSchema,
  instantSchema,
  clientSchema,
  loginResponseSchema,
  accountSettingsSchema,
  settingsIntentSchema,
  providerPreferencesSchema,
  canonicalTransportJson,
} from '@coldharvest/contracts/go-v1';
import { PrivateStore, PrivateStoreError } from './private-store.ts';
import type { ServiceResponse } from '../service/messages.ts';
import { clientCapabilities } from '../service/profiles.ts';

export const providerKeySchema = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[\x21-\x7e]+$/);
export const localAccountSchema = z.strictObject({
  accountId: idSchema,
  handle: z.string().min(1).max(200),
  receipt: loginResponseSchema.shape.receipt.nullable(),
  expiresAt: instantSchema.nullable(),
  // Informational only. Every admin action must still be authorized by the service.
  capabilities: loginResponseSchema.shape.capabilities,
  settings: accountSettingsSchema,
  intent: settingsIntentSchema.nullable(),
  keys: z.strictObject({ openai: providerKeySchema.nullable(), anthropic: providerKeySchema.nullable() }),
  disclosures: z.strictObject({ contribution: z.string().nullable(), byok: z.string().nullable() }),
});
export type LocalAccount = z.infer<typeof localAccountSchema>;
type StoredPreferences = LocalAccount['settings']['preferences'];
// An intent that omits the go-v1.4 seed answer keeps the stored one, so the comparison
// takes the stored answer for an omitted field instead of reporting a conflict.
function samePreferences(change: StoredPreferences, stored: StoredPreferences): boolean {
  const effective =
    change.solverSeed === undefined && stored.solverSeed !== undefined
      ? { ...change, solverSeed: stored.solverSeed }
      : change;
  return canonicalTransportJson(effective) === canonicalTransportJson(stored);
}
// Settings cached before go-v1.4 never recorded the seed answer, and a server may first report it
// (`unset`) without a new revision. At one revision, an absent answer on either side is not a conflict.
function sameSettings(a: LocalAccount['settings'], b: LocalAccount['settings']): boolean {
  return (
    a.revision === b.revision &&
    (samePreferences(a.preferences, b.preferences) || samePreferences(b.preferences, a.preferences))
  );
}
const stateSchema = z
  .strictObject({
    version: z.literal(1),
    active: idSchema.nullable(),
    accounts: z.array(localAccountSchema),
    loginAttempt: z.strictObject({ idempotencyKey: idSchema, client: clientSchema }).nullable(),
  })
  .superRefine((state, ctx) => {
    const ids = state.accounts.map((a) => a.accountId);
    if (new Set(ids).size !== ids.length || (state.active !== null && !ids.includes(state.active)))
      ctx.addIssue({ code: 'custom', message: 'Active account must exist uniquely.' });
  });
export type AccountState = z.infer<typeof stateSchema>;
export type Preferences = z.infer<typeof providerPreferencesSchema>;
export function accountFile(env: Readonly<NodeJS.ProcessEnv>): string {
  const configured = env.XDG_CONFIG_HOME;
  const root = configured && path.isAbsolute(configured) ? configured : path.join(os.homedir(), '.config');
  return path.join(root, 'coldharvest', 'local-development', 'accounts.json');
}
export class Accounts {
  private readonly store: PrivateStore<AccountState>;
  readonly location: string;
  constructor(file: string) {
    this.location = file;
    this.store = new PrivateStore(file, stateSchema, () => ({
      version: 1,
      active: null,
      accounts: [],
      loginAttempt: null,
    }));
  }
  async active(now = Date.now()): Promise<LocalAccount | null> {
    const state = await this.store.read();
    const value = state.accounts.find((a) => a.accountId === state.active);
    return value?.receipt && value.expiresAt && Date.parse(value.expiresAt) > now ? value : null;
  }
  async loginAttempt(version: string): Promise<NonNullable<AccountState['loginAttempt']>> {
    let attempt!: NonNullable<AccountState['loginAttempt']>;
    await this.store.update((state) => {
      // go-v1.4 login receives the server's seed answer too. Retain any older pending request exactly.
      state.loginAttempt ??= { idempotencyKey: randomUUID(), client: clientCapabilities(version) };
      attempt = structuredClone(state.loginAttempt);
    });
    return attempt;
  }
  async loggedIn(reply: ServiceResponse<'devLogin'>): Promise<LocalAccount> {
    let account!: LocalAccount;
    await this.store.update((state) => {
      if (state.loginAttempt?.idempotencyKey !== reply.idempotencyKey) throw new PrivateStoreError('conflict');
      const prior = state.accounts.find((a) => a.accountId === reply.participant.id);
      if (prior && reply.settings.revision === prior.settings.revision && !sameSettings(reply.settings, prior.settings))
        throw new PrivateStoreError('conflict');
      const settings = prior && prior.settings.revision > reply.settings.revision ? prior.settings : reply.settings;
      account = {
        accountId: reply.participant.id,
        handle: reply.participant.handle,
        receipt: reply.receipt,
        expiresAt: reply.expiresAt,
        capabilities: reply.capabilities,
        settings,
        intent: prior?.intent ?? null,
        keys: prior?.keys ?? { openai: null, anthropic: null },
        disclosures: prior?.disclosures ?? { contribution: null, byok: null },
      };
      state.accounts = [...state.accounts.filter((a) => a.accountId !== account.accountId), account];
      state.active = account.accountId;
      state.loginAttempt = null;
    });
    return account;
  }
  async setup(
    original: LocalAccount,
    preferences: Preferences,
    keys: LocalAccount['keys'],
    disclosures: LocalAccount['disclosures']
  ): Promise<void> {
    const chosen = providerPreferencesSchema.parse(preferences);
    await this.store.update((state) => {
      const account = state.accounts.find((a) => a.accountId === original.accountId);
      if (
        !account ||
        state.active !== account.accountId ||
        canonicalTransportJson(account) !== canonicalTransportJson(original)
      )
        throw new PrivateStoreError('conflict');
      account.intent =
        // A pending change may already be in flight. Reverting to the cached preferences is
        // still an explicit choice: retain its base revision until the old response reconciles.
        account.intent === null && samePreferences(chosen, account.settings.preferences)
          ? null
          : { baseRevision: account.settings.revision, change: chosen };
      account.keys = keys;
      account.disclosures = disclosures;
    });
  }
  async accepted(
    accountId: string,
    intent: z.infer<typeof settingsIntentSchema>,
    settings: z.infer<typeof accountSettingsSchema>
  ): Promise<void> {
    if (intent.change && !samePreferences(intent.change, settings.preferences)) throw new PrivateStoreError('conflict');
    await this.store.update((state) => {
      const account = state.accounts.find((a) => a.accountId === accountId);
      if (!account) throw new PrivateStoreError('conflict');
      if (settings.revision === account.settings.revision && !sameSettings(settings, account.settings))
        throw new PrivateStoreError('conflict');
      // A late start replay never rolls back a fresher login/settings cache or erases newer setup intent.
      if (settings.revision >= account.settings.revision) account.settings = settings;
      if (canonicalTransportJson(account.intent) === canonicalTransportJson(intent)) account.intent = null;
    });
  }
  async logout(): Promise<void> {
    await this.store.update((state) => {
      const account = state.accounts.find((a) => a.accountId === state.active);
      if (account) {
        account.receipt = null;
        account.expiresAt = null;
      }
      state.active = null;
      state.loginAttempt = null;
    });
  }
}
