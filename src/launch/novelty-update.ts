import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  confirmedSuppliedPapers,
  isSuppliedPaperAddress,
  noveltyPaperReadLimit,
  noveltyPaperRowLimit,
  noveltySuppliedPaperCharacterLimit,
  participantPaperQuery,
  sha256Schema,
  suppliedPaperAddresses,
  type NoveltyCheck,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { EXIT } from '../exit-codes.ts';
import { privateDirectory, readPrivateBytes, writeExclusive } from '../providers/storage.ts';
import { sanitizeTerminalText } from '../text.ts';
import type { LocalUi } from '../ui/local.ts';
import { providerName } from '../ui/names.ts';
import { addressDoi } from './novelty-doi.ts';
import { hasTextLayer, keepPaperText, readPaperText } from './novelty-pdf.ts';
import { noveltyDeliverySourceKeys } from './novelty-source.ts';
import { unreadAddresses, unreadShape } from './novelty-unread.ts';
import {
  readSuppliedDocument,
  readSuppliedPdf,
  sandboxDocument,
  SuppliedFileError,
  type DocumentReader,
  type PathPlace,
  type SuppliedDocument,
} from './supplied-file.ts';
import {
  addsTo,
  pagesGiven,
  suppliedHistory,
  wrongCopies,
  type SuppliedPages,
  type SuppliedRow,
} from './supplied-history.ts';
import {
  documentTitle,
  pageOverLimit,
  pageRanges,
  pageWithoutText,
  pagesOf,
  rangesLeftOut,
  rangesNamed,
  rangesOf,
  suppliedText,
  titlePage,
  type PageRange,
  type PaperFile,
  type SuppliedText,
} from './supplied-paper.ts';
import { maskedText, masksOf, type Masks } from './supplied-masks.ts';

/**
 * `novelty CH-N --update`: a person supplies their own copy of a paper an earlier check named but could not read in
 * full, and a new check reads it. The PDF is read on this machine. The text of the pages confirmed goes to the
 * provider that runs the check and into this checker's private state; the service gets the paper's address, the page
 * numbers and the text's digest. The file, its path and its name go nowhere.
 */

/** A supplied paper's text, under every address it was named by. */
export type SuppliedPaper = SuppliedText & { readonly addresses: readonly string[]; readonly textSha256: string };

/**
 * The public record of each supplied paper, one row per address: never its text, its file or the file's name. It has no
 * `cut` mark: a supplied text is always whole pages, and `pageRanges` names them.
 */
export const suppliedRows = (papers: readonly SuppliedPaper[]): SuppliedRow[] =>
  papers.flatMap(({ addresses, textSha256, ranges, pages, text }) =>
    addresses.map((url) => ({
      kind: 'supplied' as const,
      url,
      textSha256,
      pageRanges: ranges.map(({ from, to }) => ({ from, to })),
      pages: pages.given,
      totalPages: pages.total,
      characters: text.length,
    }))
  );

export type UnreadPaper = {
  readonly url: string;
  readonly title: string | null;
  /** The pages the checks have had of it, when they had some; null when they had none. */
  readonly part: { readonly pages: number; readonly total: number } | null;
  /** The providers that did not accept the last copy supplied as this paper, where one did not. */
  readonly objectors?: readonly string[];
};

/** Whether a public row may name a supplied paper by this address. */
const suppliable = (url: string) =>
  url.startsWith('https:') && unreadShape(url).kind !== 'not_source' && isSuppliedPaperAddress(url);

/**
 * The papers a result's checks named and could not read in full. `listed`: those that matter to its verdict, as the
 * newest check to name each found it, the newest check's first; one that a person supplied a copy of, as all the checks
 * together leave it (`suppliedHistory`). `named`: every one, which a person may still name. `titles`: what the checks
 * call each of them.
 */
export function unreadPapers(checks: readonly NoveltyCheck[]): {
  listed: UnreadPaper[];
  named: string[];
  titles: ReadonlyMap<string, string>;
} {
  const latest = new Map<string, UnreadPaper | null>();
  const named = new Set<string>();
  const titles = new Map<string, string>();
  const newestFirst = [...checks].sort((left, right) => right.checkedAt.localeCompare(left.checkedAt));
  for (const check of newestFirst) {
    const { lookups, papers = [], problem } = check.input;
    const outputs = check.providers.flatMap(({ delivery }) => delivery.output ?? []);
    const cited = outputs.flatMap(({ sources }) => sources);
    const gaps = new Set(outputs.flatMap(({ coverage }) => coverage.flatMap(({ url }) => url ?? [])));
    const rows = new Map(papers.map((row) => [row.url, row]));
    const confirmed = new Set(confirmedSuppliedPapers(check));
    const requested = lookups.find((row) => row.service === 'Source links' && row.query === participantPaperQuery)
      ?.results[0]?.url;
    const material = new Set([
      ...(requested ? [requested] : []),
      ...outputs.flatMap((output) => unreadAddresses(output, noveltyDeliverySourceKeys(problem))),
      ...papers.flatMap((row) =>
        row.kind === 'unreadable' || (row.kind === 'read' ? row.cut : !confirmed.has(row.url)) ? [row.url] : []
      ),
    ]);
    for (const url of new Set([...material, ...gaps, ...cited.map((source) => source.url), ...rows.keys()])) {
      if (!suppliable(url)) continue;
      const row = rows.get(url);
      const title =
        cited.find((entry) => entry.url === url)?.title ??
        lookups.flatMap(({ results }) => results).find((result) => result.url === url)?.title;
      if (title && !titles.has(url)) titles.set(url, title);
      const read =
        !gaps.has(url) &&
        (row?.kind === 'read'
          ? !row.cut
          : row?.kind === 'supplied'
            ? confirmed.has(url)
            : cited.some((entry) => entry.url === url && entry.access === 'full_text'));
      if (!read) named.add(url);
      if (latest.has(url)) continue;
      latest.set(
        url,
        read || !material.has(url)
          ? null
          : {
              url,
              title: title ?? null,
              part: row?.kind === 'read' ? { pages: row.pages, total: row.totalPages } : null,
            }
      );
    }
  }
  // A copy settles its paper, or leaves it unread, whatever the newest check happens to name.
  for (const url of new Set(newestFirst.flatMap(({ input }) => suppliedPaperAddresses(input.papers)))) {
    const { copies, missed, objectors, confirmed, accepted, read } = suppliedHistory(checks, url);
    if (!suppliable(url)) continue;
    if (!read) named.add(url);
    // Unless a check missed a part of a copy, or one was confirmed for some provider and not another, the newest check's
    // word stands.
    if (!read && !missed.length && !(confirmed && objectors.length)) {
      const paper = latest.get(url);
      if (paper && objectors.length) latest.set(url, { ...paper, part: null, objectors });
      continue;
    }
    const total = copies.at(-1)!.totalPages;
    const pages = pagesGiven(copies, total).size;
    latest.set(
      url,
      read
        ? null
        : {
            url,
            title: titles.get(url) ?? null,
            part: accepted && !objectors.length ? { pages, total } : null,
            ...(objectors.length && { objectors }),
          }
    );
  }
  return {
    listed: [...latest.values()].filter((paper) => paper !== null),
    named: [...named],
    titles,
  };
}

/** Whether a check ended with a paper unread that could change its verdict and that a person may supply. */
export const missesPaper = (check: NoveltyCheck) => {
  const keys = noveltyDeliverySourceKeys(check.input.problem);
  const matters = new Set(
    check.providers.flatMap(({ delivery }) => (delivery.output ? unreadAddresses(delivery.output, keys) : []))
  );
  return unreadPapers([check]).listed.some(({ url }) => matters.has(url));
};

/**
 * Whether a publisher's address holds this DOI, whole (`/doi/10.1234/x`, `/doi/pdf/10.1234/x.pdf`, `/doi/10.1234/x/full`).
 * Some publishers put their own number for the article after it, and then its title (`/doi/10.1093/x/5054321`,
 * `/doi/10.1063/5.001/2846/A-title`). A DOI may hold a slash, so any other piece after it is another paper's
 * (`10.1234/book/ch-2`), and a resolver's address names its own DOI alone (`addressDoi`).
 */
function holdsDoi(address: string, doi: string): boolean {
  if (addressDoi(address)) return false;
  try {
    const location = decodeURIComponent(new URL(address).pathname).toLowerCase();
    const at = location.indexOf('/' + doi);
    return (
      at >= 0 &&
      /^(?:\.pdf)?(?:\/(?:full|fulltext|pdf|epdf|html|abstract|abs|summary|meta|references|\d{4,}(?:\/[^/]+)?)?)?\/?$/u.test(
        location.slice(at + doi.length + 1)
      )
    );
  } catch {
    return false;
  }
}
/** The address, exactly as a check wrote it, of the paper a person names by address or DOI; null when none did. */
export function paperNamed(typed: string, named: readonly string[]): string | null {
  const value = typed.trim();
  const href = /^https?:/iu.test(value) ? URL.parse(value)?.href : undefined;
  const exact = named.find((address) => address === value || address === href);
  if (exact) return exact;
  const doi = addressDoi(value);
  if (!doi) return null;
  const same = named.filter((address) => addressDoi(address) === doi);
  return (
    same.find((address) => address.startsWith('https://doi.org/')) ??
    same[0] ??
    named.find((a) => holdsDoi(a, doi)) ??
    null
  );
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const plainLine = (value: string, maxLength: number) =>
  sanitizeTerminalText(value.replace(/\s+/gu, ' '), { maxLength });

const limitText = noveltySuppliedPaperCharacterLimit.toLocaleString('en-US') + ' characters';
const pagesNamed = (pages: readonly number[]) =>
  (pages.length === 1 ? 'page ' : 'pages ') + rangesNamed(rangesOf(pages));

/**
 * Which pages go to the checker, and which of those asked for (or of the whole paper) do not, and why. `before`: the
 * pages an earlier check had of a file of this length.
 */
function pagesLine(
  document: Reading,
  { ranges, pages }: SuppliedText,
  before: ReadonlySet<number>,
  asked?: readonly PageRange[]
): string {
  if (pages.given === pages.total)
    return pages.total === 1 ? 'Its one page will be read.' : `All ${pages.total} pages will be read.`;
  const left = pagesOf(rangesLeftOut(asked ?? [{ from: 1, to: pages.total }], ranges));
  const empty = left.filter((page) => pageWithoutText(document.pages[page - 1]!));
  const had = asked ? [] : left.filter((page) => before.has(page));
  const long = left.filter((page) => !empty.includes(page) && !had.includes(page));
  const lines = [`${pages.given} of ${pages.total} pages will be read: ${pagesNamed(pagesOf(ranges))}.`];
  const title = titlePage(document.pages);
  if (asked && !pagesOf(asked).includes(title) && pagesOf(ranges).includes(title))
    lines.push(`Page ${title} goes with them, so the checker can tell which paper it is.`);
  if (had.length) lines.push(`An earlier check already had ${pagesNamed(had)}.`);
  if (long.length)
    lines.push(
      asked
        ? `One check reads at most ${limitText} of a paper, so it leaves out ${pagesNamed(long)}. To have the rest read, run another check with --pages ${rangesOf(
            long
          )
            .map(({ from, to }) => (from === to ? from : from + '-' + to))
            .join(',')}.`
        : `The paper is too long to read in one check (at most ${limitText}), so these are its opening pages and those closest to this result.`
    );
  if (empty.length)
    lines.push(
      `${empty.length === 1 ? '1 page has' : empty.length + ' pages have'} no text (${rangesNamed(rangesOf(empty))}), so the check can’t count this file as read in full. If ${empty.length === 1 ? 'it is' : 'they are'} just blank, another copy won’t change that.`
    );
  return lines.join(' ');
}

type Reading = SuppliedDocument;
/** The longest file the public record can describe. */
const documentPageLimit = 5000;
/** The text of a document's pages for this result, or why there is none to give. */
function chosenText(
  { pages, tooLong }: Reading,
  subject: string,
  before: ReadonlySet<number>,
  only?: readonly PageRange[]
): SuppliedText {
  if (pages.length > documentPageLimit)
    throw new SuppliedFileError(
      `This PDF has ${pages.length.toLocaleString('en-US')} pages. A file can have at most ${documentPageLimit.toLocaleString('en-US')}.`
    );
  const last = only?.at(-1)?.to ?? 0;
  if (last > pages.length)
    throw new SuppliedFileError(
      `This PDF has ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}, so there is no page ${last}.`
    );
  // Only whole pages are given, so one page past the limit refuses the file, unless other pages of it were asked for.
  const asked = only && new Set(pagesOf(only));
  const over =
    tooLong.find((page) => !asked || asked.has(page)) ??
    pageOverLimit(
      asked ? pages.map((page, index) => (asked.has(index + 1) ? page : '')) : pages,
      noveltySuppliedPaperCharacterLimit
    );
  if (over !== null)
    throw new SuppliedFileError(
      `Page ${over} has more text than one check can read (${limitText}), so this file can’t be used. You can supply a copy without that page.`
    );
  const given = suppliedText(pages, subject, noveltySuppliedPaperCharacterLimit, only, before);
  if (!given || !hasTextLayer(given.text.replace(/^\[page \d+\]$/gmu, '')))
    throw new SuppliedFileError(
      only
        ? 'These pages hold no text: they look scanned, and ColdHarvest cannot read images.'
        : 'This PDF holds no text: it looks like a scan, and ColdHarvest cannot read images.'
    );
  return given;
}

const namesOf = (providers: readonly string[]) => providers.map(providerName).join(' and ');
/** Said of a paper whose last copy a provider did not accept as that paper: only that provider can settle it. */
const objectorsLine = (providers: readonly string[]) =>
  `${namesOf(providers)} did not accept the last copy as this paper, so it stays listed as unread until ${namesOf(providers)} ${providers.length === 1 ? 'does' : 'do'}. Include ${namesOf(providers)} in this check.`;
/**
 * Why a check of these pages cannot settle a paper that earlier checks had pages of and still missed a part of, or null
 * when it can: the pages must add to all those checks had. `rest`: the pages with text that none of them had.
 */
function settlesNothing(
  document: Reading,
  { text, ranges, pages }: SuppliedText,
  missed: readonly SuppliedPages[]
): { line: string; rest: number[] } | null {
  const given = { textSha256: sha256(text), pageRanges: [...ranges], pages: pages.given, totalPages: pages.total };
  if (!missed.length || addsTo(given, missed)) return null;
  const before = pagesGiven(missed, pages.total);
  const rest = document.pages.flatMap((page, index) =>
    pageWithoutText(page) || before.has(index + 1) ? [] : [index + 1]
  );
  if (missed.some(({ totalPages }) => totalPages !== pages.total))
    return {
      line: 'An earlier check had a file with a different number of pages, so this paper stays listed as unread unless one check reads this whole file.',
      rest: [],
    };
  return {
    line: rest.length
      ? `Earlier checks already had these pages and still missed a part, so this paper will stay listed as unread. Not read yet: ${pagesNamed(rest)}.`
      : 'Earlier checks already had every page with text and still missed a part, so this paper will stay listed as unread.',
    rest,
  };
}

export type PaperSupply = PathPlace & {
  readonly ui: Pick<LocalUi, 'line'> & Partial<Pick<LocalUi, 'choose' | 'inputText'>>;
  readonly signal: AbortSignal;
  /** The result's stored checks, which name the papers. */
  readonly checks: readonly NoveltyCheck[];
  /** The result as people name it: `CH-12`, or `Run 34`. */
  readonly result: string;
  /** What the result says, whose words choose the pages of a long paper. */
  readonly subject: string;
  /** This command with the result named, for the lines that say what to run: `ch novelty CH-12`. */
  readonly command: string;
  readonly files: readonly PaperFile[];
  readonly yes: boolean;
  /** Whether this check can settle an unread paper; another participant's beside the solver's own cannot. */
  readonly settles?: boolean;
  readonly reader?: DocumentReader | undefined;
  /** What to take out of each file's text beside email and IP addresses. */
  readonly masks?: Masks;
  /** Shows a step while a file is read (a book can take most of a minute). */
  readonly stage?: <T>(label: string, work: () => Promise<T>) => Promise<T>;
};

const nothingStarted = ' Nothing was started.';
const placesOf = (count: number) => `${count} ${count === 1 ? 'place' : 'places'}`;
const tooMany = `One check reads at most ${noveltyPaperReadLimit} papers.`;

/** The papers of one check, and which of the texts to hide were found in their files. */
export type SuppliedNow = { readonly papers: readonly SuppliedPaper[]; readonly found: readonly string[] };
/** The papers a person supplies for one check, each confirmed; or the command's exit code when there are none. */
export async function papersToSupply(options: PaperSupply): Promise<SuppliedNow | { code: number }> {
  const { ui, signal, checks, files, yes, command, settles = true, reader = sandboxDocument } = options;
  const { masks = masksOf() } = options;
  const { listed, named, titles } = unreadPapers(checks);
  if (!checks.length) {
    await ui.line(
      `${options.result} has no novelty check yet. Run ${command} first: its report names the papers it could not read.`
    );
    return { code: EXIT.usage };
  }
  if (!files.length && !named.length) {
    await ui.line(`The novelty checks of ${options.result} name no paper they could not read in full.`);
    await ui.line(`To have a check look for another paper, run ${command} --doi <DOI>`);
    return { code: EXIT.ok };
  }
  const missing = await reader.missing(signal);
  if (missing) {
    await ui.line(missing);
    await ui.line('Without it your copy cannot be read.' + nothingStarted);
    return { code: EXIT.setup };
  }
  const papers: SuppliedPaper[] = [];
  const found = new Set<string>();
  const supplied = (address: string) => papers.some(({ addresses }) => addresses.includes(address));
  const keep = (addresses: readonly string[], given: SuppliedText, document: Reading) => {
    const textSha256 = sha256(given.text);
    // One paper under two addresses is given once, headed by both.
    const same = papers.findIndex((paper) => paper.textSha256 === textSha256);
    // The public record names one file for one text.
    if (same >= 0 && papers[same]!.pages.total !== given.pages.total)
      throw new SuppliedFileError(
        `These pages hold the same text as your copy of ${plainLine(papers[same]!.addresses[0]!, 200)}, but the files have different numbers of pages. One check can take only one of them.`
      );
    if (same < 0) papers.push({ ...given, addresses, textSha256 });
    else papers[same] = { ...papers[same]!, addresses: [...papers[same]!.addresses, ...addresses] };
    for (const text of document.found) found.add(text);
  };
  const rowsLeft = () => noveltyPaperRowLimit - papers.reduce((rows, { addresses }) => rows + addresses.length, 0);
  const full = () => papers.length >= noveltyPaperReadLimit || rowsLeft() <= 0;
  /** The addresses the command line names, each with its own file. */
  const typedAddresses = new Set<string>();
  /**
   * The other addresses an earlier check had this file for (one as long): a reading settles only the addresses its text
   * was sent for, so more pages of the file go under all of them again.
   */
  const together = (address: string, copies: readonly SuppliedRow[], totalPages: number) => {
    const same = copies.filter((copy) => copy.totalPages === totalPages);
    const texts = new Set(same.flatMap((copy) => (copy.url === address ? [copy.textSha256] : [])));
    return [...new Set(same.flatMap((copy) => (texts.has(copy.textSha256) ? [copy.url] : [])))]
      .filter((url) => url !== address && !supplied(url) && !typedAddresses.has(url) && named.includes(url))
      .slice(0, Math.max(0, rowsLeft() - 1));
  };
  const unknown = (typed: string) => {
    const doi = addressDoi(typed);
    return (
      `No check of ${options.result} names ${plainLine(typed, 200)} as a paper it could not read in full, so your copy cannot be used yet. ` +
      (doi
        ? `Run ${command} --doi ${plainLine(doi, 200)} first. If that check cannot read it, supply your copy then.`
        : 'Give its address as the check’s report has it, or its DOI.')
    );
  };
  const { stage = (_label, work) => work() } = options;
  /** `named`: the addresses the file may be of. One given for two of them must read the same for both. */
  const read = async (typed: string, named: Iterable<string>): Promise<Reading> => {
    const bytes = await readSuppliedPdf(typed, options);
    return stage('Reading your PDF on this computer…', () =>
      readSuppliedDocument(bytes, reader, signal, { masks, titles: [...named].map((url) => titles.get(url)) })
    );
  };
  const titleLine = (document: Reading) => {
    const found = documentTitle(document.pages, document.title);
    return 'title' in found
      ? `Title in the file: ${plainLine(found.title, 200)}`
      : `The file begins: ${plainLine(found.begins, 160)}`;
  };
  /** What was taken out of the file's text before anything else is done with it. */
  const removedLine = ({ masked, deleted }: Reading) =>
    `Masked in the text: ${placesOf(masked)}. Deleted because they stand on most pages: ${deleted} ${deleted === 1 ? 'line' : 'lines'}.`;
  /** Shows what the file is and which pages go, and asks; false for another file, null without a terminal. */
  const confirmed = async (
    address: string,
    document: Reading,
    first: readonly PageRange[] | undefined
  ): Promise<boolean | null> => {
    let only = first;
    await ui.line(titleLine(document));
    await ui.line(removedLine(document));
    const { copies, missed, objectors } = suppliedHistory(checks, address);
    const before = pagesGiven(missed, document.pages.length);
    const addresses = [address, ...together(address, copies, document.pages.length)];
    if (addresses.length > 1)
      await ui.line(
        `An earlier check had this file for ${addresses
          .slice(1)
          .map((url) => plainLine(url, 300))
          .join(' and ')} as well, so it goes under ${addresses.length === 2 ? 'that address' : 'those addresses'} too.`
      );
    if (settles && objectors.length) await ui.line(objectorsLine(objectors));
    while (true) {
      let given: SuppliedText | null = null;
      try {
        given = chosenText(document, options.subject, before, only);
      } catch (error) {
        if (!(error instanceof SuppliedFileError)) throw error;
        if (yes || !only) throw error;
        await ui.line(error.message);
      }
      if (given) await ui.line(pagesLine(document, given, before, only));
      const nothing = given && settles ? settlesNothing(document, given, missed) : null;
      if (nothing) await ui.line(nothing.line);
      if (yes) {
        keep(addresses, given!, document);
        return true;
      }
      const answer = given
        ? await ui.choose?.(
            'Is this the paper, and are these the pages to read?',
            [
              { value: 'yes', label: 'Yes, read these pages' },
              { value: 'pages', label: 'Choose other pages' },
              { value: 'no', label: 'No, use another file' },
            ],
            nothing ? (nothing.rest.length ? 'pages' : 'no') : 'yes',
            signal
          )
        : 'pages';
      if (answer === null || answer === undefined) return null;
      if (answer === 'no') return false;
      if (answer === 'yes') {
        keep(addresses, given!, document);
        return true;
      }
      const total = document.pages.length;
      const typed = await ui.inputText?.(
        `Which pages, of ${total}? For example 40-62, or 3, 40-62. Count from the PDF’s first page.`,
        '',
        (value) => {
          const asked = pageRanges(value);
          if (!asked) return 'Type page numbers such as 40-62, or 3, 40-62.';
          return asked.at(-1)!.to > total ? `This PDF has ${total} ${total === 1 ? 'page' : 'pages'}.` : undefined;
        },
        signal
      );
      if (typed === null || typed === undefined) return null;
      only = pageRanges(typed)!;
    }
  };
  const interactiveOnly = async () => {
    await ui.line(
      yes || !files.length
        ? `Use an interactive terminal, or name each paper and your PDF of it: ${command} --update --paper <address or DOI> --file <path to the PDF>${masks.hidden.length ? ' --hide <text>' : ''} --yes`
        : 'Use --yes to confirm these papers without an interactive terminal.'
    );
    return { code: EXIT.usage };
  };

  // Named on the command line: each is checked before any question, so one mistake asks nothing.
  if (files.length) {
    try {
      const addresses = new Map<PaperFile, string>();
      for (const file of files) {
        const address = paperNamed(file.paper, named);
        if (!address) throw new SuppliedFileError(unknown(file.paper));
        if ([...addresses.values()].includes(address))
          throw new SuppliedFileError(`--paper names ${plainLine(address, 200)} twice.`);
        addresses.set(file, address);
        typedAddresses.add(address);
      }
      const documents = new Map<PaperFile, Reading>();
      for (const file of files) documents.set(file, await read(file.file, typedAddresses));
      // The same pages of the same file are one text, however many addresses name it.
      const texts = new Set(
        files.map((file) => sha256(documents.get(file)!.pages.join('\f')) + JSON.stringify(file.pages ?? null))
      );
      if (texts.size > noveltyPaperReadLimit) throw new SuppliedFileError(tooMany);
      for (const file of files) {
        const address = addresses.get(file)!;
        await ui.line(`Paper: ${plainLine(address, 300)}`);
        const answer = await confirmed(address, documents.get(file)!, file.pages);
        if (answer === null) return interactiveOnly();
        if (!answer) {
          await ui.line('Run the command again with the right file.' + nothingStarted);
          return { code: EXIT.ok };
        }
      }
      if (papers.length > noveltyPaperReadLimit) throw new SuppliedFileError(tooMany);
    } catch (error) {
      if (!(error instanceof SuppliedFileError)) throw error;
      await ui.line(error.message + nothingStarted);
      return { code: EXIT.usage };
    }
    return { papers, found: [...found] };
  }
  if (yes) return interactiveOnly();

  while (!full()) {
    const open = listed.filter(({ url }) => !supplied(url));
    if (papers.length && !open.length) break;
    const choice = await ui.choose?.(
      papers.length ? 'Do you have a copy of another paper?' : 'Which paper do you have a copy of?',
      [
        ...(papers.length ? [{ value: 'done', label: 'No, go on with the check' }] : []),
        ...open.map(({ url, title, part, objectors }) => ({
          value: 'paper:' + url,
          label: plainLine(title ?? url, 96),
          hint:
            plainLine(url, 200) +
            (objectors
              ? ` · ${namesOf(objectors)} did not accept the last copy as this paper`
              : part
                ? ` · ${part.pages} of its ${part.total} pages were read`
                : ' · not opened'),
        })),
        { value: 'other', label: 'Another paper a check named, by its address or DOI' },
      ],
      papers.length ? 'done' : open.length ? 'paper:' + open[0]!.url : 'other',
      signal
    );
    if (choice === null || choice === undefined) {
      for (const { url, title } of open)
        await ui.line(`Not read in full: ${title ? plainLine(title, 120) + ' · ' : ''}${plainLine(url, 300)}`);
      return interactiveOnly();
    }
    if (choice === 'done') break;
    let address = choice.startsWith('paper:') ? choice.slice('paper:'.length) : null;
    if (!address) {
      const typed = await ui.inputText?.('Its address or DOI. Press Enter to go back.', '', () => undefined, signal);
      if (!typed?.trim()) continue;
      address = paperNamed(typed, named);
      if (!address || supplied(address)) {
        await ui.line(address ? 'You have already supplied that paper.' : unknown(typed));
        continue;
      }
    }
    while (true) {
      const typed = await ui.inputText?.(
        'Where is your PDF of it? Drag the file here or type its path. Press Enter to go back.',
        '',
        () => undefined,
        signal
      );
      if (!typed?.trim()) break;
      try {
        if (await confirmed(address, await read(typed, [address]), undefined)) break;
      } catch (error) {
        if (!(error instanceof SuppliedFileError)) throw error;
        await ui.line(error.message);
      }
    }
  }
  return { papers, found: [...found] };
}

/**
 * Said before the question that starts the check, in short what the approved Privacy text says of a supplied paper. A
 * change to what leaves this computer, or to what is public, needs that text changed first.
 */
export const suppliedPrivacyLines = [
  'The text of these pages goes only to the AI providers running the check. ColdHarvest never receives your file, its name or its full text.',
  'The public page will show the paper’s title and address, its page count, which pages were read and how much text, a fingerprint of that text, and the AI’s note on whether it is the right paper.',
  'The check’s report is public too, and may quote a sentence or two of the paper.',
  'The text is kept on this computer, and later checks of this result here will use it again.',
] as const;
/**
 * Said before every question that starts a check with a person's copy: `ch` cannot tell whose name a page holds. It shows
 * the name looked for, on the person's own screen alone, since a stamp may print it otherwise.
 */
export const printedNamesLine = ({ names }: Pick<Masks, 'names'>) =>
  `Names printed on the pages, such as a download stamp, may go to the AI providers with the text. ch removes the email addresses it recognizes${names.length ? ` and your own name (${names.map((name) => `"${name}"`).join(', ')})` : ''}. For any other name, add --hide "NAME".`;
/**
 * Said after it where this computer has no name of the person's, or none that a stamp would print as it stands, until a
 * text they hide is found on the pages.
 */
export const noOwnNameLine =
  'ch couldn’t use the name on this computer’s account, so your own name may stay in the text. Add --hide "YOUR NAME" to remove it.';
/**
 * Said first when the result is another participant's: whose check may change what. Not while the solver has no usable
 * check of their own, when anyone's counts in full.
 */
export const othersUpdateLine =
  'This is another participant’s result. Anything this check finds will count on their page, with your name. If it finds nothing, the novelty status and the papers listed as unread stay as they are: only the solver’s own check can clear those.';

/** The most copies kept for one result, newest first: more than one check is given, so a fourth paper drops none. */
const rememberedLimit = 24;
const savedPaperSchema = z.strictObject({
  addresses: z.array(z.string().max(2048)).min(1).max(noveltyPaperRowLimit),
  textSha256: sha256Schema,
  ranges: z.array(z.strictObject({ from: z.int().positive(), to: z.int().positive() })).min(1),
  pages: z.strictObject({ total: z.int().positive(), given: z.int().positive() }),
  cut: z.boolean(),
});
const savedSchema = z.strictObject({
  version: z.literal(1),
  papers: z.array(savedPaperSchema).max(rememberedLimit),
});
const savedDirectory = 'supplied';

/** Keeps each paper's text in this checker's private state, where the check that starts reads it. */
export async function keepSuppliedTexts(root: string, papers: readonly SuppliedPaper[]): Promise<void> {
  for (const { textSha256, text } of papers) await keepPaperText(root, textSha256, text);
}

/** Remembers a result's supplied papers here, so a later check of it is given them again. Never the file or its name. */
export async function rememberPapers(
  root: string,
  resultRevisionId: string,
  papers: readonly Omit<SuppliedPaper, 'text'>[]
): Promise<void> {
  await privateDirectory(root, true);
  const directory = path.join(await fs.realpath(root), savedDirectory);
  await privateDirectory(directory, true);
  const saved = savedSchema.parse({
    version: 1,
    papers: papers.map(({ addresses, textSha256, ranges, pages, cut }) => ({
      addresses,
      textSha256,
      ranges,
      pages,
      cut,
    })),
  });
  // Written whole under a temporary name, then put in place of the last one.
  const temporary = resultRevisionId + '.' + randomUUID() + '.tmp';
  await writeExclusive(directory, temporary, JSON.stringify(saved));
  await fs
    .rename(path.join(directory, temporary), path.join(directory, resultRevisionId + '.json'))
    .catch(async (error) => {
      await fs.rm(path.join(directory, temporary), { force: true });
      throw error;
    });
}

async function savedPapers(root: string, resultRevisionId: string) {
  try {
    const directory = path.join(await fs.realpath(root), savedDirectory);
    const name = resultRevisionId + '.json';
    const bytes = await readPrivateBytes(directory, name, 256 * 1024);
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    }
    const saved = savedSchema.safeParse(data);
    if (saved.success) return saved.data.papers;
    // A damaged index cannot supply a copy or prevent settlement of a rejected one.
    await fs.rename(path.join(directory, name), path.join(directory, name + '.invalid-' + randomUUID()));
    return [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The papers supplied here for this result before, each whose text is still kept whole. */
export async function rememberedPapers(root: string, resultRevisionId: string): Promise<SuppliedPaper[]> {
  const saved = await savedPapers(root, resultRevisionId);
  const papers: SuppliedPaper[] = [];
  for (const paper of saved) {
    const text = await readPaperText(root, paper.textSha256);
    if (text !== null) papers.push({ ...paper, text });
  }
  return papers;
}

/** A result's copies from before, as a check may be given them. */
export type KeptCopies = {
  readonly papers: readonly SuppliedPaper[];
  /** Each of them, with how many places in it were masked just now and which `--hide` texts were found. */
  readonly copies: readonly { paper: SuppliedPaper; masked: number; found: readonly string[] }[];
  /** Those too long for one check with these places masked. */
  readonly unfit: readonly SuppliedPaper[];
};
/** A name to hide may stand in a copy from before too: each is masked again, as a file supplied now is. */
export function keptCopies(before: readonly SuppliedPaper[], masks: Masks): KeptCopies {
  const copies = before.map((paper) => {
    let masked = 0;
    const found: string[] = [];
    const text = paper.text
      .split(/^(\[page \d+\]\n)/mu)
      .map((part, index) => {
        // The marks between the pages are not the paper's.
        if (index % 2) return part;
        const done = maskedText(part, masks);
        masked += done.masked;
        found.push(...done.found);
        return done.masked ? done.text.replace(/^(?=--- )/gmu, ' ') : part;
      })
      .join('');
    return { paper: masked ? { ...paper, text, textSha256: sha256(text) } : paper, masked, found };
  });
  const fit = copies.filter(({ paper }) => paper.text.length <= noveltySuppliedPaperCharacterLimit);
  return {
    papers: fit.map(({ paper }) => paper),
    copies: fit,
    unfit: copies.filter((copy) => !fit.includes(copy)).map(({ paper }) => paper),
  };
}

/**
 * Remembers a result's copies once a check was given `given` of them: those supplied now, then those kept here, one
 * that another terminal kept since the question included. What was masked for this check stays masked.
 */
export async function rememberGiven(
  root: string,
  resultRevisionId: string,
  { now, given, masks }: { now: readonly SuppliedPaper[]; given: readonly SuppliedPaper[]; masks: Masks }
): Promise<void> {
  const held = await rememberedPapers(root, resultRevisionId);
  const before = keptCopies(held, masks);
  // One too long with its places masked stays as it was: it is given to no check until it is supplied again.
  const unfit = held.filter((paper) => before.unfit.some(({ addresses }) => addresses[0] === paper.addresses[0]));
  const papers = everyCopy(now, [...before.papers, ...unfit], given);
  if (JSON.stringify(papers) === JSON.stringify(held)) return;
  await keepSuppliedTexts(root, papers);
  await rememberPapers(root, resultRevisionId, papers);
}

/**
 * Forgets each copy here that a check took for another paper and no report of it for the one named: a later check would
 * only be given the wrong paper again.
 */
export async function forgetWrongCopies(root: string, check: NoveltyCheck): Promise<void> {
  const judged = check.providers.flatMap(({ delivery }) => delivery.output?.suppliedPapers ?? []);
  const wrong = wrongCopies(judged);
  const texts = new Map(
    (check.input.papers ?? []).flatMap((row) => (row.kind === 'supplied' ? [[row.url, row] as const] : []))
  );
  if (!wrong.size) return;
  // The digest in the index is enough, even if the text itself is temporarily unreadable.
  const before = await savedPapers(root, check.resultRevisionId);
  const papers = before.flatMap((paper) => {
    const addresses = paper.addresses.filter(
      (address) => !wrong.has(address) || texts.get(address)?.textSha256 !== paper.textSha256
    );
    return addresses.length ? [{ ...paper, addresses }] : [];
  });
  if (JSON.stringify(papers) !== JSON.stringify(before)) await rememberPapers(root, check.resultRevisionId, papers);
}

/**
 * Those supplied now, then those remembered under other addresses, within these limits. The public record names one file
 * for one text, so of two files with the same text a check is given the first; what is kept (`apart`) holds both.
 */
function withRemembered(
  now: readonly SuppliedPaper[],
  before: readonly SuppliedPaper[],
  limits: { readonly papers: number; readonly rows: number; readonly apart?: boolean }
): SuppliedPaper[] {
  const papers = now.map((paper) => ({ ...paper }));
  let rows = papers.reduce((sum, { addresses }) => sum + addresses.length, 0);
  const named = new Set(papers.flatMap(({ addresses }) => addresses));
  for (const paper of before) {
    const addresses = paper.addresses.filter((address) => !named.has(address)).slice(0, limits.rows - rows);
    if (!addresses.length) continue;
    const alike = papers.filter(({ textSha256 }) => textSha256 === paper.textSha256);
    const same = alike.find(({ pages }) => pages.total === paper.pages.total);
    if (alike.length && !same && !limits.apart) continue;
    if (same) same.addresses = [...same.addresses, ...addresses].slice(0, noveltyPaperRowLimit);
    else if (papers.length < limits.papers) papers.push({ ...paper, addresses });
    else continue;
    rows += addresses.length;
  }
  return papers;
}
/**
 * The papers of one check: those supplied now, then those remembered, within its limits. A paper the person asked it to
 * look for (`--doi`) is read from their copy where one is remembered, else it keeps a place among those the check reads.
 */
export function papersOfCheck(
  now: readonly SuppliedPaper[],
  before: readonly SuppliedPaper[],
  doi: string | null = null
): SuppliedPaper[] {
  const asked = addressDoi(doi);
  const isAsked = ({ addresses }: SuppliedPaper) => addresses.some((address) => addressDoi(address) === asked);
  const held = asked ? before.filter(isAsked) : [];
  const room = asked && !held.length ? 1 : 0;
  return withRemembered(now, [...held, ...before.filter((paper) => !held.includes(paper))], {
    papers: noveltyPaperReadLimit - room,
    rows: noveltyPaperRowLimit - room,
  });
}
const has = (papers: readonly SuppliedPaper[], paper: SuppliedPaper) =>
  papers.some(({ addresses }) => addresses.some((address) => paper.addresses.includes(address)));
/**
 * Every copy to remember for a result once a check was given `given` of them: those it had no room for come first, so
 * the next check reads them.
 */
export function everyCopy(
  now: readonly SuppliedPaper[],
  before: readonly SuppliedPaper[],
  given: readonly SuppliedPaper[]
): SuppliedPaper[] {
  const all = withRemembered(now, before, { papers: rememberedLimit, rows: Number.MAX_SAFE_INTEGER, apart: true });
  // Another copy of the same paper, kept while this check waited to start, was not given.
  const wasGiven = (paper: SuppliedPaper) =>
    has(
      given.filter(({ textSha256 }) => textSha256 === paper.textSha256),
      paper
    );
  return [...all.filter((paper) => !wasGiven(paper)), ...all.filter(wasGiven)];
}

/**
 * Said before the question that starts a check: which copies from before it is given, which it is not and why, what was
 * masked in them, and what may still be printed on the pages of any copy it is given.
 */
export function rememberedLines(
  { papers: now, found }: SuppliedNow,
  kept: KeptCopies,
  doi: string | null,
  masks: Masks
): string[] {
  const before = kept.papers;
  const own = papersOfCheck(now, before, doi);
  const nameOf = ({ addresses }: SuppliedPaper) => plainLine(addresses[0]!, 300);
  const again = own.filter((paper) => !has(now, paper));
  // What a copy held that this check is not given (another replaces it, or it has no room) is not counted.
  const given = again.flatMap(
    (paper) => kept.copies.find((copy) => copy.paper.textSha256 === paper.textSha256 && has([copy.paper], paper)) ?? []
  );
  const masked = given.reduce((sum, copy) => sum + copy.masked, 0);
  const hidden = new Set([...found, ...given.flatMap((copy) => copy.found)]);
  return [
    ...again.map(
      (paper) =>
        `Your copy of ${nameOf(paper)} from before will be read again (${paper.cut ? 'pages ' + rangesNamed(paper.ranges) + ' of ' + paper.pages.total : 'the whole paper'}). Its text goes only to the AI providers running the check.`
    ),
    ...before
      .filter((paper) => !has(own, paper))
      .map(
        (paper) =>
          (own.some(({ textSha256 }) => textSha256 === paper.textSha256)
            ? 'One check takes only one of two files with the same text'
            : `One check reads at most ${noveltyPaperReadLimit} papers, under ${noveltyPaperRowLimit} addresses`) +
          `, so your copy of ${nameOf(paper)} from before is not read this time.`
      ),
    ...kept.unfit.map(
      (paper) =>
        `Your copy of ${nameOf(paper)} from before is too long for one check with these texts masked, so it is not read this time. Supply it again with --update.`
    ),
    ...(masked ? [`Masked in your copies from before: ${placesOf(masked)}.`] : []),
    ...(own.length
      ? masks.hidden
          .filter((text) => !hidden.has(text))
          .map((text) => `“${plainLine(text, 200)}” is on none of the pages, so --hide masked nothing for it.`)
      : masks.hidden.length
        ? ['This check is given no copy of yours, so --hide has nothing to mask.']
        : []),
    ...(own.length ? [printedNamesLine(masks), ...(masks.names.length || hidden.size ? [] : [noOwnNameLine])] : []),
  ];
}
