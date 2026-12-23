import { idSchema, verifyTargetQuerySchema } from '@coldharvest/contracts/go-v2';
import { sanitizeTerminalText } from '../text.ts';

/** Prefixes omit the UUID's separators so every extra character narrows the selection. */
export const isVerificationPrefix = (value: string) => /^[a-f0-9]{8,32}$/iu.test(value);

const compactId = (id: string) => id.replaceAll('-', '').toLowerCase();

export function verificationPrefixMatches<T extends { attemptId: string }>(entries: readonly T[], prefix: string): T[] {
  const normalized = prefix.toLowerCase();
  return entries.filter(({ attemptId }) => compactId(attemptId).startsWith(normalized));
}

type Numbered = {
  problem: { target: string; targetId: string };
  formerTargets?: readonly string[] | undefined;
  numberedAt?: string | undefined;
  unlistedAt?: string | undefined;
};
/**
 * The attempts a `CH-N` selector names: those whose target is CH-N now (#156). A target no longer public keeps the
 * number it had, which may be another target's now, so its attempts are named only by their IDs. Rows that give CH-N
 * to two targets (one not read since the 2026-12-09 renumbering, or both read before a later one) select nothing
 * (`uncertain`).
 * A number a target had before selects nothing: `renumbered` is the number it has now, for the caller to name.
 */
export function attemptsForTarget<T extends Numbered>(
  entries: readonly T[],
  target: string
): { entries: T[]; renumbered: string | null; uncertain: boolean } {
  const named = entries.filter((entry) => !entry.unlistedAt && entry.problem.target === target);
  if (new Set(named.map((entry) => entry.problem.targetId)).size > 1)
    return { entries: [], renumbered: null, uncertain: true };
  if (named.length) return { entries: named, renumbered: null, uncertain: false };
  const now = [
    ...new Set(
      entries
        .filter((entry) => !entry.unlistedAt && entry.formerTargets?.includes(target))
        .map((entry) => entry.problem.target)
    ),
  ];
  return { entries: [], renumbered: now.length === 1 ? now[0]! : null, uncertain: false };
}

/**
 * #156: the last line when a `CH-N` selector names nothing because the number moved (`ch verify CH-40` → run it as
 * CH-220193) or cannot be trusted yet. Null when the selector simply names nothing.
 */
export function targetSelectorLine(
  selector: string,
  numbered: ReturnType<typeof attemptsForTarget>,
  command: string,
  /** Options that follow the new number in the command given. */
  rest = ''
): string | null {
  if (numbered.entries.length) return null;
  if (numbered.uncertain)
    return (
      selector +
      ' may now be another problem’s number: not every target’s number could be read from the service. Use the attempt ID, or try again.'
    );
  return numbered.renumbered
    ? selector + ' is now ' + numbered.renumbered + '. Run ' + command + ' ' + numbered.renumbered + rest
    : null;
}

type Attempt = Numbered & { attemptId: string };

/**
 * #179 W8g: whether a `CH-N`, attempt ID or prefix names none of these attempts. An attempt made on another machine is
 * missing from this one's index until the service's attempt list is read again (`NoveltyIndex.refresh`). A number
 * that moved, or one that cannot be trusted yet, names something: `targetSelectorLine` says which number to use.
 */
export function namesNoAttempt(entries: readonly Attempt[], selector: string): boolean {
  if (entries.some(({ attemptId }) => attemptId === selector)) return false;
  if (/^CH-/u.test(selector)) {
    const numbered = attemptsForTarget(entries, selector);
    return !numbered.entries.length && !numbered.uncertain && !numbered.renumbered;
  }
  return !isVerificationPrefix(selector) || !verificationPrefixMatches(entries, selector).length;
}

/** #179 W8g: why a selector names nothing, once the service's attempt list has been read too. */
export function noAttemptLine(selector: string): string {
  if (/^CH-/u.test(selector)) return 'None of your attempts is on ' + selector + ', on this machine or on the service.';
  return isVerificationPrefix(selector)
    ? 'This prefix matches none of your attempts, on this machine or on the service. Check the ID or use a full attempt ID.'
    : 'None of your attempts has this ID, on this machine or on the service.';
}

/**
 * HW-C2 (verify), HB31 (novelty): the public result a selector names for the service to look up: a run number, or a
 * result ID that is none of this account's attempts. An all-digit prefix of 8 or more digits that names one of the
 * account's attempts is that attempt, unless it is a run chosen from a `CH-N` listing (`byRun`). Null: the selector
 * is the account's own (an attempt ID, a prefix or a CH number).
 */
export function publicResultQuery(
  selector: string,
  entries: readonly { attemptId: string }[],
  byRun = false
): { run: string } | { result: string } | null {
  if (
    verifyTargetQuerySchema.safeParse({ run: selector }).success &&
    (byRun || !isVerificationPrefix(selector) || !verificationPrefixMatches(entries, selector).length)
  )
    return { run: selector };
  return idSchema.safeParse(selector).success && !entries.some((entry) => entry.attemptId === selector)
    ? { result: selector }
    : null;
}

/** HW-C2, HB31: what checking another participant's result asks of the account, in the command's own words. */
export function othersResultsSignInLine(command: 'verify' | 'novelty', commandName: string) {
  return (
    (command === 'verify'
      ? "Verifying other participants' results"
      : "Checking other participants' results for prior work") +
    ' needs a signed-in account. Run ' +
    commandName +
    ' login'
  );
}

type ListedResult = { runNumber: number; own: boolean; solver: { label: string } };

/**
 * go-v2.66 (A2), HB31: the listing `verify CH-N` and `novelty CH-N` show before anything is chosen, newest run first.
 * `detail` is what the command says about each run; `older` is the command that names an unlisted run.
 */
export function publicResultLines<T extends ListedResult>(
  selector: string,
  listed: { results: readonly T[]; more: boolean },
  detail: (row: T) => string,
  older: string,
  /** The sign-in line, when a run listed is refused to this session. */
  signIn: string | null
): string[] {
  return [
    'Public results on ' + selector + ', newest run first:',
    ...listed.results.map(
      (row) =>
        '  Run ' +
        row.runNumber +
        ' · ' +
        (row.own ? 'yours' : 'solved by ' + sanitizeTerminalText(row.solver.label, { maxLength: 64 })) +
        ' · ' +
        detail(row)
    ),
    ...(listed.more ? ['  Older runs are not listed; name one by its run number: ' + older] : []),
    ...(signIn ? [signIn] : []),
  ];
}

export function verificationHintSelector(
  attempt: Attempt,
  entries: readonly (Attempt & { verified: readonly unknown[] | null })[]
): string {
  if (
    entries.some(({ verified }) => verified === null) ||
    !entries.some(({ attemptId }) => attemptId === attempt.attemptId)
  )
    return attempt.attemptId;
  // #156: CH-N only when it names this attempt alone, by the rule the commands select with.
  const named = attemptsForTarget(entries, attempt.problem.target).entries;
  if (named.length === 1 && named[0]!.attemptId === attempt.attemptId) return attempt.problem.target;
  const compact = compactId(attempt.attemptId);
  for (let length = 8; length <= compact.length; length++) {
    const prefix = compact.slice(0, length);
    if (verificationPrefixMatches(entries, prefix).length === 1) return prefix;
  }
  return attempt.attemptId;
}

/** Publication's compact-ID inventory also includes private receipts and journals.
 * Without reading that inventory, print the full ID instead of a compact hint. */
export function publicationDraftHintSelector(...args: Parameters<typeof verificationHintSelector>) {
  const hint = verificationHintSelector(...args);
  return isVerificationPrefix(hint) ? args[0].attemptId : hint;
}
