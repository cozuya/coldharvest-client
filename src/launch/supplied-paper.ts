import { noveltySuppliedPageRangeLimit } from '@coldharvest/contracts/go-v2';
import { letters, plain, removedText } from './supplied-masks.ts';

/**
 * `novelty --update`: what a checker is given of a paper the person has a copy of. The text stays on this machine and
 * goes only to the checker, masked first (`supplied-masks.ts`), so what matters here is which of it: a paper too long to
 * give whole is given by its most relevant pages, each of them whole.
 */

/** Pages of one paper a checker is given, as the PDF counts them, from 1. */
export type PageRange = { readonly from: number; readonly to: number };
/** A paper to supply from the command line: how it is named, where its PDF is, and which pages (else chosen here). */
export type PaperFile = { readonly paper: string; readonly file: string; readonly pages?: readonly PageRange[] };
export type SuppliedText = {
  /** The pages given, each headed `[page N]`. */
  readonly text: string;
  readonly ranges: readonly PageRange[];
  readonly pages: { readonly total: number; readonly given: number };
  /** Whether any of the paper was left out, a page without text included. */
  readonly cut: boolean;
};

/**
 * Whether a page holds no letter but its page number's, or a mask's: blank, or an image such as a scan. It is never
 * given, nor named as read.
 */
export const pageWithoutText = (page: string) => {
  const text = page.replaceAll(removedText, '');
  return (
    !/\p{L}/u.test(text) ||
    /^[^\p{L}\p{N}]*(?:page\s*)?(?:\d+|[ivxlcdm]+)(?:\s*(?:of|\/)\s*\d+)?[^\p{L}\p{N}]*$/iu.test(text)
  );
};
/** The first page too long to be given whole, or null. */
export const pageOverLimit = (pages: readonly string[], limit: number): number | null => {
  const found = pages.findIndex((page, index) => block(index + 1, page).length > limit);
  return found < 0 ? null : found + 1;
};

const block = (number: number, page: string) =>
  // A line of the paper's own shaped like the header of a given text, or like a page mark, is indented, so it is never
  // read as one.
  '[page ' +
  number +
  ']\n' +
  page
    .toWellFormed()
    .trim()
    .replace(/^(?=--- |\[page \d+\]$)/gmu, ' ');
const ascending = (pages: Iterable<number>) => [...pages].sort((left, right) => left - right);
/** Pages as ranges, in order. */
export const rangesOf = (pages: Iterable<number>): PageRange[] => {
  const found: { from: number; to: number }[] = [];
  for (const page of ascending(pages)) {
    const last = found.at(-1);
    if (last?.to === page - 1) last.to = page;
    else found.push({ from: page, to: page });
  }
  return found;
};

/** Words of four letters and more, and numbered labels such as the `2.3.1` of a conjecture. */
const words = (text: string) =>
  (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/\p{L}{4,}|\d+(?:\.\d+)+/gu) ?? []
  ).map((word) => (word.length > 4 ? word.replace(/(?<=\p{L})s$/u, '') : word));
/** How a paper speaks of a problem: what it conjectures, asks or leaves open. */
const aboutProblem =
  /\b(?:conjectur\w*|open (?:problem|question)s?|(?:remains?|still) (?:open|unknown|unsolved|unproved|unproven)|counter-?examples?|(?:not|un)(?: been)? able to (?:prove|show|answer|settle))\b/iu;
const contentsLine = /(?:\. ?){3,}\s*\d+\s*$|\s{3,}\d+\s*$/u;

/** The first page that holds text: the title page, unless a blank or scanned cover comes before it. */
export const titlePage = (pages: readonly string[]) => pages.findIndex((page) => !pageWithoutText(page)) + 1;

/** The title page, the abstract and the table of contents: what the paper says it is about. */
function frontMatter(pages: readonly string[]): number[] {
  const front = new Set([titlePage(pages)]);
  const headed = (heading: RegExp, within: number) =>
    pages.slice(0, within).findIndex((page) => heading.test(page)) + 1;
  const abstract = headed(/^\W*(?:abstract|summary)\b/imu, 12);
  if (abstract) front.add(abstract);
  const contents = headed(/^\W*(?:table of )?contents\W*$/imu, 24);
  if (contents) {
    front.add(contents);
    for (let page = contents + 1; page <= Math.min(contents + 3, pages.length); page++) {
      if (pages[page - 1]!.split('\n').filter((line) => contentsLine.test(line)).length < 5) break;
      front.add(page);
    }
  }
  return [...front];
}

/** The pages that share a word with `subject`, the most telling first: a word counts for more the fewer pages hold it. */
function pageOrder(pages: readonly string[], subject: string): number[] {
  const terms = new Set(words(subject));
  const counts = pages.map((page) => {
    const count = new Map<string, number>();
    for (const word of words(page)) if (terms.has(word)) count.set(word, (count.get(word) ?? 0) + 1);
    return count;
  });
  const holding = new Map<string, number>();
  for (const count of counts) for (const word of count.keys()) holding.set(word, (holding.get(word) ?? 0) + 1);
  const scores = counts.map((count) => {
    let score = 0;
    for (const [word, times] of count)
      score += Math.sqrt(Math.min(times, 4)) * Math.log(1 + pages.length / holding.get(word)!);
    return score;
  });
  return pages
    .map((_, index) => index + 1)
    .filter((page) => scores[page - 1]! > 0)
    .sort((left, right) => scores[right - 1]! - scores[left - 1]! || left - right);
}

/**
 * The text a checker is given of `pages`, at most `limit` characters with its page marks: the whole paper when it
 * fits; else its front matter, then (up to half of the room) the pages where it speaks of a problem in the subject's
 * words, then those that say most about the subject. Each comes with the pages beside it, where a statement begins or
 * goes on. `only` names the pages instead; the title page goes with them, since a checker first decides from the text
 * which paper it is. Pages in `before` were read by an earlier check: of a long paper, the others go first. Every page
 * given is whole and holds text; null when no such page fits.
 */
export function suppliedText(
  pages: readonly string[],
  subject: string,
  limit: number,
  only?: readonly PageRange[],
  before: ReadonlySet<number> = new Set()
): SuppliedText | null {
  const blocks = pages.map((page, index) => (pageWithoutText(page) ? null : block(index + 1, page)));
  const readable = blocks.filter((page) => page !== null);
  const chosen = new Set<number>();
  let length = 0;
  let separate = 0;
  const take = (page: number) => {
    const text = blocks[page - 1];
    if (!text || chosen.has(page)) return;
    const cost = text.length + (chosen.size ? 2 : 0);
    // A page beside one already chosen widens its range, and one between two ranges joins them.
    const after = separate + 1 - Number(chosen.has(page - 1)) - Number(chosen.has(page + 1));
    if (length + cost > limit || after > noveltySuppliedPageRangeLimit) return;
    chosen.add(page);
    length += cost;
    separate = after;
  };
  const wanted = only && pagesOf(only);
  if (wanted) {
    // Pages a person named are given in order until one does not fit; no later page takes its place. The title page is
    // taken after the first of them, so it never keeps that one out.
    for (const [index, page] of ascending(wanted.filter((number) => blocks[number - 1])).entries()) {
      take(page);
      if (!chosen.has(page)) break;
      if (!index) take(titlePage(pages));
    }
  } else if (
    readable.join('\n\n').length <= limit &&
    rangesOf(blocks.flatMap((text, index) => (text ? [index + 1] : []))).length <= noveltySuppliedPageRangeLimit
  ) {
    for (let page = 1; page <= pages.length; page++) take(page);
  } else {
    for (const page of frontMatter(pages)) take(page);
    const order = pageOrder(pages, subject).filter((page) => !before.has(page));
    const speaking = order.filter((page) => aboutProblem.test(pages[page - 1]!));
    const half = length + (limit - length) / 2;
    const fresh = (page: number) => !before.has(page) && take(page);
    for (const page of speaking) if (length < half) fresh(page);
    for (const page of speaking) for (const near of [page + 1, page - 1]) if (length < half) fresh(near);
    for (const page of order) for (const near of [page, page + 1, page - 1]) fresh(near);
    // Room left over goes to the paper in its own order, pages not read before first.
    for (let page = 1; page <= pages.length; page++) fresh(page);
    for (let page = 1; page <= pages.length; page++) take(page);
  }
  if (!chosen.size) return null;
  return {
    text: ascending(chosen)
      .map((page) => blocks[page - 1]!)
      .join('\n\n'),
    ranges: rangesOf(chosen),
    pages: { total: pages.length, given: chosen.size },
    cut: chosen.size < pages.length,
  };
}

/** `40-62,70`: page ranges as typed, in order and merged; null when they are not that. */
export function pageRanges(typed: string): PageRange[] | null {
  const pages = new Set<number>();
  for (const part of typed.split(',')) {
    const match = /^\s*(\d{1,5})\s*(?:[-–]\s*(\d{1,5})\s*)?$/u.exec(part);
    const from = Number(match?.[1]);
    const to = Number(match?.[2] ?? match?.[1]);
    if (!match || from < 1 || to < from) return null;
    for (let page = from; page <= to; page++) pages.add(page);
  }
  const found = rangesOf(pages);
  // One range is left for the title page, which goes with them.
  return found.length < noveltySuppliedPageRangeLimit ? found : null;
}

/** Page ranges in a sentence: `1-3, 40-62 and 70`. */
export function rangesNamed(given: readonly PageRange[]): string {
  const named = given.map(({ from, to }) => (from === to ? String(from) : from + '-' + to));
  return named.length < 2 ? (named[0] ?? '') : named.slice(0, -1).join(', ') + ' and ' + named.at(-1)!;
}

/** Every page of these ranges, in order. */
export const pagesOf = (given: readonly PageRange[]): number[] =>
  given.flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, index) => from + index));

/** The pages of `asked` that `given` leaves out. */
export function rangesLeftOut(asked: readonly PageRange[], given: readonly PageRange[]): PageRange[] {
  const left = new Set(pagesOf(asked));
  for (const page of pagesOf(given)) left.delete(page);
  return rangesOf(left);
}

/**
 * How a person recognizes the paper in a file: the title the file states, when the paper's own first pages say it too
 * (what a file states is often its old name, or a template's), else how its text begins.
 */
export function documentTitle(pages: readonly string[], stated: string | null): { title: string } | { begins: string } {
  const title = stated?.replace(/\s+/gu, ' ').trim() ?? '';
  if (letters(title) >= 5 && plain(pages.slice(0, 3).join(' ')).includes(plain(title))) return { title };
  const first = pages.find((page) => letters(page) >= 5) ?? '';
  return { begins: first.replace(/\s+/gu, ' ').trim() };
}
