import { sanitizeTerminalText } from '../text.ts';

/** Display names of the research providers. Raw provider keys are never shown to a participant. */
export const providerNames = { openai: 'OpenAI', anthropic: 'Anthropic' } as const;

/** The display name of a provider key; an unknown key is shown sanitized rather than dropped. */
export function providerName(provider: string): string {
  return Object.hasOwn(providerNames, provider)
    ? providerNames[provider as keyof typeof providerNames]
    : sanitizeTerminalText(provider, { maxLength: 40 });
}
