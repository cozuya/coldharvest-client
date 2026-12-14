import type { z } from 'zod';
import { providerPreferencesSchema, settingsIntentSchema } from '@coldharvest/contracts/go-v1';
import type { LocalAccount, Preferences } from '../persistence/accounts.ts';

export const CONTRIBUTION_VERSION = '2026-10-21-v1';
export const BYOK_VERSION = '2026-10-21-v1';
export class SetupError extends Error {
  readonly reason: 'login' | 'consent' | 'providers' | 'default' | 'key' | 'credits' | 'conflict' | 'interactive';
  constructor(reason: SetupError['reason']) {
    super(`Local setup requires attention: ${reason}.`);
    this.reason = reason;
  }
}
export function settingsIntent(account: LocalAccount): z.infer<typeof settingsIntentSchema> {
  return structuredClone(account.intent ?? { baseRevision: account.settings.revision, change: null });
}
export function effectivePreferences(account: LocalAccount): Preferences {
  const value = account.intent?.change ?? account.settings.preferences;
  const parsed = providerPreferencesSchema.safeParse(value);
  if (!parsed.success) throw new SetupError('default');
  return parsed.data;
}
export function readiness(account: LocalAccount, preferences = effectivePreferences(account)): void {
  if (account.disclosures.contribution !== CONTRIBUTION_VERSION) throw new SetupError('consent');
  const enabled = (['openai', 'anthropic'] as const).filter((p) => preferences.modes[p] !== 'disabled');
  if (!enabled.length) throw new SetupError('providers');
  if (!preferences.defaultProvider || !enabled.includes(preferences.defaultProvider)) throw new SetupError('default');
  for (const provider of enabled) {
    const mode = preferences.modes[provider];
    if (mode === 'credits') throw new SetupError('credits');
    if (mode === 'api_key' && !account.keys[provider]) throw new SetupError('key');
    if (mode === 'api_key' && account.disclosures.byok !== BYOK_VERSION) throw new SetupError('consent');
  }
}
