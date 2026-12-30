// Setup decisions are separate from Clack and credential persistence. No provider probes or API calls.
import { providerModeSchema, researchProviderSchema } from '@coldharvest/contracts/go-v1';
import type { z } from 'zod';
import { Accounts, providerKeySchema, type LocalAccount, type Preferences } from '../persistence/accounts.ts';
import { CONTRIBUTION_VERSION, BYOK_VERSION, SetupError } from './readiness.ts';
import type { HarnessPrompts } from '../launch/harness-setup.ts';

export const CONTRIBUTION_NOTICE =
  'Research uses your selected subscription or API access. Full results, partial work, code and checks are archived and normally public. Exact prompts and context stay private. Credentials are never uploaded to ColdHarvest. A local directory or private repository does not create a publication embargo.';
export const BYOK_NOTICE =
  'Keep about $30 available in your provider account; this is not a completion estimate. No balance was checked.';
type Provider = z.infer<typeof researchProviderSchema>;
type Mode = z.infer<typeof providerModeSchema>;
export interface SetupPrompts {
  notice(text: string): Promise<void>;
  consent(): Promise<boolean>;
  mode(provider: Provider, initial: Mode): Promise<Mode>;
  defaultProvider(enabled: Provider[], initial: Provider | null): Promise<Provider>;
  key(provider: Provider, hasStoredKey: boolean): Promise<string | null>;
  acknowledgeByok(): Promise<boolean>;
  /** The retained go-v1 setup's solver-seed question. #157: the launch setup no longer asks it (always on). */
  solverSeed(): Promise<boolean>;
  /**
   * go-v2 (#51): choices from a registry (work types, fields, provider access), with the stored selection as
   * the initial answer. #157: a terminal answers one work type (asked only while several are active), fields as
   * every field (`*`) or named ones, and at most one access mode per provider. A terminal always has it. A scripted caller that leaves it out answers
   * provider access through `mode`, one provider at a time, and keeps the stored work types and fields.
   */
  select?(
    question: 'workTypes' | 'fields' | 'access',
    options: readonly { value: string; label: string }[],
    initial: readonly string[]
  ): Promise<string[]>;
  /**
   * #134: the guided install of a missing or too old native harness. A terminal always has it; a scripted caller
   * that leaves it out gets no harness check.
   */
  harness?: HarnessPrompts;
  /**
   * #193: whether a run Opus 5.6 declines continues on the ordinary route (`question`, with `help` below it), asked only
   * when the plan includes Opus 5.6; `initial` is the saved answer (on until chosen). A caller that leaves it out keeps
   * the saved answer, or the default, on.
   */
  afterSolve?(question: string, help: string, initial: boolean): Promise<boolean>;
  refusalFallback?(question: string, help: string, initial: boolean): Promise<boolean>;
  /** 0.1.35: a person's own OpenAlex key: a new one, '' to remove the saved one, or null to leave it as it is. */
  openAlexKey?(saved: boolean): Promise<string | null>;
}
export async function configure(accounts: Accounts, account: LocalAccount, prompts: SetupPrompts): Promise<boolean> {
  const disclosures = { ...account.disclosures };
  if (disclosures.contribution !== CONTRIBUTION_VERSION) {
    await prompts.notice(CONTRIBUTION_NOTICE);
    if (!(await prompts.consent())) return false;
    disclosures.contribution = CONTRIBUTION_VERSION;
  }
  const initial = account.intent?.change ?? account.settings.preferences;
  const preferences: Preferences = {
    modes: {
      openai: providerModeSchema.parse(await prompts.mode('openai', initial.modes.openai)),
      anthropic: providerModeSchema.parse(await prompts.mode('anthropic', initial.modes.anthropic)),
    },
    defaultProvider: null,
  };
  const enabled = researchProviderSchema.options.filter((p) => preferences.modes[p] !== 'disabled');
  preferences.defaultProvider =
    enabled.length === 1
      ? enabled[0]!
      : enabled.length === 2
        ? await prompts.defaultProvider(enabled, initial.defaultProvider)
        : null;
  if (preferences.defaultProvider !== null && !enabled.includes(preferences.defaultProvider))
    throw new SetupError('default');
  const keys = { ...account.keys };
  for (const provider of enabled) {
    if (preferences.modes[provider] === 'api_key') {
      const value = await prompts.key(provider, keys[provider] !== null);
      if (value !== null) keys[provider] = providerKeySchema.parse(value);
      if (!keys[provider]) throw new SetupError('key');
    }
  }
  if (enabled.some((p) => preferences.modes[p] === 'api_key') && disclosures.byok !== BYOK_VERSION) {
    await prompts.notice(BYOK_NOTICE);
    if (!(await prompts.acknowledgeByok())) return false;
    disclosures.byok = BYOK_VERSION;
  }
  preferences.solverSeed = (await prompts.solverSeed()) ? 'on' : 'off';
  await accounts.setup(account, preferences, keys, disclosures);
  return true;
}
