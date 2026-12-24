import {
  confirmedSuppliedPapers,
  sourceKey,
  type NoveltyCheck,
  type PostSolveNoveltyOutput,
} from '@coldharvest/contracts/go-v2';
import { noveltyDeliverySourceKeys } from './novelty-source.ts';
import { unreadAddresses } from './novelty-unread.ts';
import { pagesOf } from './supplied-paper.ts';

/**
 * go-v2.80: what the checks of a result made of the copies people supplied of one paper, read as the service reads them
 * (its `readSuppliedPapers`), so that a person is told before a check starts when it cannot settle the paper. The
 * service decides; nothing here changes a check or what is sent.
 */

export type SuppliedRow = Extract<NonNullable<NoveltyCheck['input']['papers']>[number], { kind: 'supplied' }>;
/** What decides whether a text adds to earlier ones: the text, its pages, and the length of the file they are from. */
export type SuppliedPages = Pick<SuppliedRow, 'textSha256' | 'pageRanges' | 'pages' | 'totalPages'>;

const rowsOf = (check: NoveltyCheck) => (check.input.papers ?? []).filter((paper) => paper.kind === 'supplied');
const keyOf = (url: string) => (URL.canParse(url) ? sourceKey(url) : url);
const whole = ({ pages, totalPages }: SuppliedPages) => pages === totalPages;

/** The pages these texts gave, of a file with this many pages: another file may number its pages otherwise. */
export const pagesGiven = (texts: readonly SuppliedPages[], totalPages: number) =>
  new Set(texts.filter((text) => text.totalPages === totalPages).flatMap(({ pageRanges }) => pagesOf(pageRanges)));

/**
 * Whether a text surely gives something that the earlier ones, all together, did not: the whole file for the first time,
 * or a page none of them gave of a file of the same length.
 */
export function addsTo(text: SuppliedPages, earlier: readonly SuppliedPages[]): boolean {
  if (earlier.some(({ textSha256 }) => textSha256 === text.textSha256)) return false;
  const comparable = earlier.filter(({ totalPages }) => totalPages === text.totalPages);
  if (whole(text)) return !comparable.some(whole);
  const given = pagesGiven(comparable, text.totalPages);
  return comparable.length === earlier.length && pagesOf(text.pageRanges).some((page) => !given.has(page));
}

/** The addresses whose copy one report took for another paper, and none for the paper named. */
export const wrongCopies = (judged: readonly { readonly url: string; readonly match: string }[]) =>
  new Set(
    judged.flatMap(({ url, match }) =>
      match === 'other_paper' && !judged.some((other) => other.url === url && other.match === 'named_paper')
        ? [url]
        : []
    )
  );

export type SuppliedHistory = {
  /** Every copy a check was given of the paper, under any of its addresses, oldest first. */
  readonly copies: readonly SuppliedRow[];
  /** Those of them after which a report still said that a part is missing. */
  readonly missed: readonly SuppliedRow[];
  /**
   * The providers that doubted a copy of the paper, under any of its addresses, and have not since accepted one supplied
   * for this address. It stays unread until each does.
   */
  readonly objectors: readonly string[];
  /** Whether a check had a copy of the paper that every report took for it: without one, no doubt disputes it. */
  readonly confirmed: boolean;
  /** Whether any report took a copy supplied for the paper, under any of its addresses, for the paper named. */
  readonly accepted: boolean;
  /** Whether a check has read this address in full since. */
  readonly read: boolean;
};

/** The history of the paper at this address over a result's stored checks. */
export function suppliedHistory(checks: readonly NoveltyCheck[], url: string): SuppliedHistory {
  const ordered = [...checks].sort((left, right) => left.checkedAt.localeCompare(right.checkedAt));
  // Addresses given one text that every report took for the paper named are one paper, in one check or in several, and so
  // are the spellings of one address.
  const paper = new Set([keyOf(url)]);
  const texts = new Set<string>();
  const rows = ordered.flatMap((check) => {
    const confirmed = new Set(confirmedSuppliedPapers(check));
    return rowsOf(check).filter((row) => confirmed.has(row.url));
  });
  for (let size = -1; size !== paper.size + texts.size; ) {
    size = paper.size + texts.size;
    for (const row of rows)
      if (paper.has(keyOf(row.url)) || texts.has(row.textSha256)) {
        paper.add(keyOf(row.url));
        texts.add(row.textSha256);
      }
  }
  const says = ({ suppliedPapers = [] }: PostSolveNoveltyOutput, address: string) =>
    suppliedPapers.find((judged) => judged.url === address)?.match;
  const copies: SuppliedRow[] = [];
  const missed: { at: number; row: SuppliedRow }[] = [];
  const doubted = new Map<string, number>();
  const accepted = new Map<string, number>();
  const readings: { at: number; row: SuppliedRow }[] = [];
  let believed = false;
  for (const [at, check] of ordered.entries()) {
    const given = rowsOf(check).filter((row) => paper.has(keyOf(row.url)));
    if (!given.length) continue;
    copies.push(...given);
    const originals = noveltyDeliverySourceKeys(check.input.problem);
    const reports = check.providers.flatMap(({ delivery }) =>
      delivery.output ? [{ provider: delivery.provider, output: delivery.output }] : []
    );
    const confirmed = new Set(confirmedSuppliedPapers(check));
    for (const { provider, output } of reports)
      for (const row of given)
        if (says(output, row.url) !== 'named_paper') doubted.set(provider, at);
        else if (keyOf(row.url) === keyOf(url)) accepted.set(provider, at);
    for (const row of given) {
      const believing = reports.filter(({ output }) => says(output, row.url) === 'named_paper');
      if (believing.length) believed = true;
      if (believing.some(({ output }) => unreadAddresses(output, originals).some((named) => paper.has(keyOf(named)))))
        missed.push({ at, row });
      else if (
        row.url === url &&
        confirmed.has(url) &&
        // Cited from less than its full text, it was not read in full either.
        reports.every(({ output }) =>
          output.sources.every((source) => source.access === 'full_text' || !paper.has(keyOf(source.url)))
        )
      )
        readings.push({ at, row });
    }
  }
  const objectors = [...doubted].flatMap(([provider, at]) => ((accepted.get(provider) ?? -1) > at ? [] : [provider]));
  return {
    copies,
    missed: missed.map(({ row }) => row),
    objectors,
    confirmed: rows.some((row) => paper.has(keyOf(row.url))),
    accepted: believed,
    read:
      !objectors.length &&
      readings.some(
        ({ at, row }) =>
          missed.every((miss) => at > miss.at) &&
          addsTo(
            row,
            missed.map((miss) => miss.row)
          )
      ),
  };
}
