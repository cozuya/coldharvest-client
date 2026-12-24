import * as fs from 'node:fs/promises';
import path from 'node:path';
import type {
  NoveltyCheck,
  NoveltyTarget,
  noveltyCreditSchema,
  noveltyPublicNameSchema,
  noveltyRunStatusSchema,
  noveltyTargetResponseSchema,
  noveltyTargetResultsResponseSchema,
} from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import { EXIT } from '../exit-codes.ts';
import { TransportError } from '../http.ts';
import { publishImmutable } from '../persistence/atomic-file.ts';
import { privateDirectory } from '../providers/storage.ts';
import { sanitizeTerminalText } from '../text.ts';
import type { LocalUi } from '../ui/local.ts';
import { localNoveltyMarkdown } from './novelty-local-report.ts';
import { attemptsForTarget, type NoveltyIndexEntry } from './novelty-index.ts';
import { LaunchServiceError } from './service.ts';
import { othersResultsSignInLine, publicResultLines, publicResultQuery } from './verification-selector.ts';

/** HB31 (go-v2.75): a participant as the service names them publicly (a deleted profile has no handle). */
export type NoveltyPerson = z.infer<typeof noveltyPublicNameSchema>;
/** HB31 (go-v2.75): whom a check, or a run's novelty, is credited to; `mine` when that is the reader. */
export type NoveltyCredit = z.infer<typeof noveltyCreditSchema>;
type RunNoveltyStatus = z.infer<typeof noveltyRunStatusSchema>;
export type { NoveltyTarget };

/** HB31: a target the service found, and the reader's own public name, which the run page credits with the check. */
export type FoundNoveltyTarget = Pick<z.infer<typeof noveltyTargetResponseSchema>, 'target' | 'you'>;
export type NoveltyTargets = Pick<
  z.infer<typeof noveltyTargetResultsResponseSchema>,
  'targetNo' | 'results' | 'more' | 'you'
>;

/** HB31 (go-v2.75): `findNoveltyTarget` and `listNoveltyTargets`, present only for a go-v2.75 session. */
export type NoveltyOthers = {
  find(query: { run: string } | { result: string }, signal: AbortSignal): Promise<FoundNoveltyTarget>;
  list(targetRef: string, signal: AbortSignal): Promise<NoveltyTargets>;
};

type Lookup = {
  ui: Pick<LocalUi, 'line'>;
  others?: NoveltyOthers;
  signal: AbortSignal;
  commandName: string;
};

const date = (value: string) => value.slice(0, 10);
const name = (person: NoveltyPerson) => sanitizeTerminalText(person.label, { maxLength: 64 });
/** "you" when the service says the credit is the reader's; otherwise the public name. */
const credited = (by: NoveltyCredit) => (by.mine ? 'you' : name(by));

/** HB31: the line an older sign-in gets for another participant's result, before anything is read. */
export const olderSignInLine = (commandName: string) =>
  'This sign-in was made by an earlier version of ' +
  commandName +
  ', which cannot check other participants’ results for prior work. Run ' +
  commandName +
  ' login, then ' +
  commandName +
  ' novelty again. Nothing was started.';

/**
 * HB31: a run number, or a result ID that is none of this account's attempts, names a public result the service
 * looks up, as for verify. Null: the selector is the account's own. A number: the command's exit code.
 */
export async function findNoveltyOthers(
  selector: string | null,
  entries: readonly NoveltyIndexEntry[],
  options: Lookup,
  /** The selector is a run chosen from a `CH-N` listing, never an attempt prefix. */
  byRun = false
): Promise<FoundNoveltyTarget | number | null> {
  if (!selector) return null;
  const query = publicResultQuery(selector, entries, byRun);
  if (!query) return null;
  const { ui, others, signal, commandName } = options;
  const run = 'run' in query;
  // An older sign-in: a run number, or an ID that is none of the account's attempts, says to sign in again.
  if (!others) {
    await ui.line(olderSignInLine(commandName));
    return EXIT.setup;
  }
  try {
    const found = await others.find(query, signal);
    const { target } = found;
    if (run ? String(target.runNumber) !== selector : target.resultRevisionId !== selector)
      throw new LaunchServiceError('INVALID_RESPONSE', null);
    // go-v2.76: a guest's own run reads not_allowed, as the service refuses a guest's check.
    if (target.own && target.refusal === 'not_allowed') {
      await ui.line('Novelty checks need a signed-in account. Run ' + commandName + ' login');
      return EXIT.setup;
    }
    if (target.own || target.available) return found;
    if (target.refusal === 'not_allowed') {
      await ui.line(othersResultsSignInLine('novelty', commandName));
      return EXIT.setup;
    }
    await ui.line(
      'Nothing to check. Run ' +
        target.runNumber +
        ' (CH-' +
        target.targetNo +
        ') has no result that can be checked for prior work.'
    );
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof LaunchServiceError)) throw error;
    if (error.code === 'PROTOCOL_UNSUPPORTED') {
      await ui.line(olderSignInLine(commandName));
      return EXIT.setup;
    }
    if (error.code === 'NOT_FOUND') {
      await ui.line(
        run
          ? 'No public run ' + selector + ' was found.'
          : 'No public result, and none of your attempts on this machine or on the service, has this ID.'
      );
      // #156: a bare number is a run number; the account's own attempt on that catalog number is `CH-N`.
      if (run && attemptsForTarget(entries, 'CH-' + selector).entries.some((entry) => entry.eligibleResultId))
        await ui.line('To check your attempt on CH-' + selector + ', run ' + commandName + ' novelty CH-' + selector);
      return EXIT.usage;
    }
    if (error.code === 'FORBIDDEN') {
      await ui.line(othersResultsSignInLine('novelty', commandName));
      return EXIT.setup;
    }
    throw error;
  }
}

/**
 * HB31: a `CH-N` selector's public results, newest run first, for the listing and the choice. Null where the session
 * cannot list them, the problem is not public, or the read failed (said in one line): the account's own attempts are
 * then all there is, as before.
 */
export async function listNoveltyOthers(selector: string, options: Lookup): Promise<NoveltyTargets | null> {
  if (!options.others || !/^CH-[1-9][0-9]*$/u.test(selector)) return null;
  const targetNo = Number(selector.slice(3));
  try {
    const listed = await options.others.list(selector, options.signal);
    if (
      listed.targetNo !== targetNo ||
      listed.results.some((row) => row.targetNo !== targetNo) ||
      new Set(listed.results.map(({ runNumber }) => runNumber)).size !== listed.results.length
    )
      throw new LaunchServiceError('INVALID_RESPONSE', null);
    return listed;
  } catch (error) {
    // The listing is optional: a failed read (the network included, though not a cancellation) leaves the account's
    // own attempts, as before.
    if (!(error instanceof LaunchServiceError || error instanceof TransportError) || options.signal.aborted)
      throw error;
    if (!(error instanceof LaunchServiceError) || (error.code !== 'NOT_FOUND' && error.code !== 'PROTOCOL_UNSUPPORTED'))
      await options.ui.line("Couldn't read the public results on " + selector + '.');
    return null;
  }
}

/**
 * Whether the solver has no usable novelty check of their own, as the run page's status shows: nobody has checked it, or
 * another participant is credited for one that found nothing or did not finish, which never counts over the solver's.
 * Anyone's check then counts in full. False where that cannot be told (a find may stand beside the solver's own check; the
 * service may give no status): the notice about whose check changes what is then the safe one.
 */
export const solverUnchecked = ({ runNovelty }: Pick<NoveltyTarget, 'runNovelty'>) =>
  !!runNovelty &&
  !runNovelty.corrected &&
  (runNovelty.status === 'not_checked' ||
    (runNovelty.by !== null && (runNovelty.status === 'no_prior_found' || runNovelty.status === 'incomplete')));

/** HB31: the newest novelty check on a result, said before anything is spent ("by you" when it was the reader's). */
export function latestCheckText(target: Pick<NoveltyTarget, 'newest'>): string {
  const { newest } = target;
  if (!newest) return 'no novelty check on record';
  return (
    'newest novelty check ' +
    date(newest.checkedAt) +
    ' by ' +
    credited(newest.by) +
    (newest.usable ? '' : ' (no usable report)')
  );
}

/** HB31: the listing `novelty CH-N` shows before anything is chosen. */
export function noveltyListingLines(
  selector: string,
  listed: NoveltyTargets,
  commandName: string,
  /** The options the command shown repeats (`--doi <DOI>`, `--update`), each with its leading space. */
  options = ''
): string[] {
  return publicResultLines(
    selector,
    listed,
    (row) =>
      (!row.own && !row.available && row.refusal !== 'not_allowed' ? 'nothing to check · ' : '') + latestCheckText(row),
    commandName + ' novelty <run number>' + options,
    listed.results.some((row) => !row.own && row.refusal === 'not_allowed')
      ? othersResultsSignInLine('novelty', commandName)
      : null
  );
}

/** HB31: what is said about another participant's result before anything is spent: whose it is, and its last check. */
export function othersResultLines({ target, you }: FoundNoveltyTarget): string[] {
  const latest = latestCheckText(target);
  return [
    'Run ' + target.runNumber + ' · CH-' + target.targetNo + ' · solved by ' + name(target.solver),
    latest[0]!.toUpperCase() + latest.slice(1) + '.',
    'This check will be public: run ' +
      target.runNumber +
      '’s page credits it to you (' +
      sanitizeTerminalText(you.handle ?? you.label, { maxLength: 64 }) +
      ').',
  ];
}

/** The run page's novelty labels (the website's words, the owner's); a corrected status says so. */
const runNoveltyLabels: Record<RunNoveltyStatus, string> = {
  not_checked: 'Novelty not checked',
  stale: 'Stale check',
  incomplete: 'Novelty search incomplete',
  no_prior_found: 'No earlier record found',
  related_work: 'Related work',
  earlier_proof_found: 'Earlier record found',
};

/** HB31: the run's novelty as the service decides it once a check is stored, and whom it is credited to. */
export function runNoveltyLabel(target: Pick<NoveltyTarget, 'runNovelty'>): string | null {
  const { runNovelty } = target;
  if (!runNovelty) return null;
  return (
    runNoveltyLabels[runNovelty.status] +
    (runNovelty.corrected ? ' (corrected)' : '') +
    (runNovelty.by ? ' · credited to ' + credited(runNovelty.by) : '')
  );
}

/**
 * HB31: the readable report of a check of another participant's result, in this checker's own folder for that result
 * (never another participant's results folder or this machine's run index). One file per check; null if unwritten.
 */
export async function writeOthersReport(root: string, attemptId: string, check: NoveltyCheck): Promise<string | null> {
  try {
    await privateDirectory(root, true);
    const others = path.join(await fs.realpath(root), 'others');
    const folder = path.join(others, attemptId);
    await privateDirectory(others, true);
    await privateDirectory(folder, true);
    const file = 'novelty-' + check.id + '.md';
    // The check's local notes (kept beside it under `root`) are part of its readable report, as for one's own.
    const { text } = await localNoveltyMarkdown([check], root);
    // Published whole or not at all; a recovery that already wrote the same report keeps it.
    await publishImmutable(folder, file, Buffer.from(text));
    return path.join(folder, file);
  } catch {
    return null;
  }
}
