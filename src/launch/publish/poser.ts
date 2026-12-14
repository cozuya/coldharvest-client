import type { z } from 'zod';
import type { targetCardSchema } from '@coldharvest/contracts/go-v2';

export const publicationPoserMaxLength = 200;
const unsafePoserCharacters = /[\p{Cc}\p{Bidi_Control}]/u;
const visibleNameCharacter = /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u;

export function validatePublicationPoserName(input: string): string | undefined {
  if (unsafePoserCharacters.test(input)) return 'Remove control characters from the name, or press Enter to skip.';
  if (input.trim().length > publicationPoserMaxLength) return 'Enter a shorter name, or press Enter to skip.';
  if (input.trim() && !visibleNameCharacter.test(input)) return 'Enter a visible name, or press Enter to skip.';
  return undefined;
}

type PoserTarget = Pick<z.infer<typeof targetCardSchema>, 'versionId' | 'workType' | 'typeDetails'>;

/** A target card is already pinned to the selected attempt's target version. */
export function publicationPoserAttribution(card: PoserTarget) {
  if (card.workType !== 'open_problem') return;
  const value = card.typeDetails.attributedProblemAuthors;
  // Keep the original spelling until publication has checked it against its privacy exclusions.
  const names = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && visibleNameCharacter.test(item))
    : [];
  return { targetVersionId: card.versionId, names };
}

/** Names are one line of display text, including when used in a draft's To header. */
export function publicationPoserDisplayName(name: string) {
  return name
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(
      new RegExp(unsafePoserCharacters, 'gu'),
      (character) => '\\u{' + character.codePointAt(0)!.toString(16) + '}'
    );
}

export function publicationPoserCredit(displayNames: readonly string[]): string {
  return displayNames.length ? 'Poser of the target problem: ' + displayNames.join(' and ') + '.' : '';
}
