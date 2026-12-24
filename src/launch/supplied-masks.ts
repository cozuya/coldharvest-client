import { isIPv4, isIPv6 } from 'node:net';

/**
 * What is taken out of a person's copy of a paper before its text goes to the AI providers: email addresses, the
 * person's own name, the text they ask to hide, IP addresses beside what shows them to be one, and the lines that stand
 * on most pages. Nothing goes for how it is worded: a stamp and a sentence of the paper can use the same words, so
 * another person's name stays unless it is hidden by `--hide`, and the command says so.
 */
export const removedText = '[removed]';

// Every pattern here takes time in proportion to the text: a run of characters is only tried from its start.
const letter = String.raw`[\p{L}\p{M}\p{N}]`;
/** A hyphen as typed or as typeset, and the line it may break. */
const hyphen = String.raw`[-‐‑]\n?`;
const local = String.raw`(?<![\p{L}\p{M}\p{N}._%+'’‐‑-])(?<![-‐‑]\n)(?:[\p{L}\p{M}\p{N}._%+'’]|${hyphen})+`;
const severalLocals = String.raw`[{[(<][^{}[\]()<>@]{1,500}[}\])>]`;
const label = String.raw`(?:${letter}|${hyphen})+`;
const host = String.raw`${label}(?:\.${label})*\.\p{L}(?:${letter}|${hyphen})+`;
/**
 * An address as printed, one broken over two lines too, and several with one host (`{jo,ann}@example.edu`). One with
 * spaces around its `@` stays: a product of matrices in code (`X @ w.reshape`) looks the same. A line that begins with
 * `@` may be code (`@Nat.succ`, `@iff.mp`, `@app.route`), so with the line above it is an address only where its host
 * ends as few names in code do: another one stays rather than take a line of the paper's code.
 */
const hostEnd = String.raw`(?:edu|com|org|net|gov|(?:ac|co|edu)\.\p{Ll}{2}|de|uk|fr|ca|jp|nl|es|cn|br|pl|se|dk|cz|hu|ru|kr|il|au|eu)`;
const email = new RegExp(
  [
    String.raw`(?:${local}|${severalLocals})[@＠]\n?(?:${host}|${label}\n?\.\n?(?:\p{Ll}{2,24}|\p{Lu}{2,24})(?!\p{L}))`,
    String.raw`(?:${local}|[{[(<][^{}[\]()<>@\n]{1,500}[}\])>])\n[@＠](?:(?:[\p{Ll}\p{N}]|${hyphen})+\.)+${hostEnd}(?![-‐‑.]?[\p{L}\p{N}_])`,
  ].join('|'),
  'gu'
);
const clockTime = /(?<![\d:.])(?:[01]?\d|2[0-4]):[0-5]\d(?::[0-5]\d)?(?![\d:])/u;
const ipv4 = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/gu;
const ipv6 = /(?<![\p{L}\p{N}:])[\da-f:]{6,39}(?![\p{L}\p{N}:])/giu;
/** What a paper numbers its parts by, before the number: `Lemma 3.2.1.4`, `Sections 3.2.1.4 and 3.2.1.5`, `§3.2.1.4`. */
const numberedPart =
  /(?:\b(?:theorem|thm|lemma|lem|proposition|prop|corollary|cor|definition|def|remark|rem|example|ex|exercise|conjecture|claim|section|sec|subsection|chapter|appendix|table|figure|fig|algorithm|equation|eq|formula|step|case|problem|question|version|part|property|assumption|condition|note|item)s?\.?|§)(?:[\d.\s(),–-]|\b(?:and|or|to)\b)*$/iu;

type Span = readonly [from: number, to: number];

function* emails(text: string): Generator<Span> {
  for (const { 0: found, index } of text.matchAll(email)) yield [index, index + found.length];
}
/** IP addresses on a line that also has an email address, a time of day or the word "IP", never a part's number. */
function* ipAddresses(text: string): Generator<Span> {
  let start = 0;
  for (const line of text.split('\n')) {
    const found = [
      ...[...line.matchAll(ipv4)].filter(([address]) => isIPv4(address)),
      ...[...line.matchAll(ipv6)].filter(([address]) => isIPv6(address)),
    ];
    if (found.length) {
      const besideOne = line.search(email) >= 0 || clockTime.test(line);
      const word = line.search(/\bIP\b/iu);
      for (const { 0: address, index } of found) {
        // A heading's number stands before its words: `3.2.1.4 IP and PSPACE`.
        const heads = !line.slice(0, index).trim() && address.split('.').every((part) => Number(part) < 100);
        if (!(besideOne || (word >= 0 && !heads)) || numberedPart.test(line.slice(Math.max(0, index - 200), index)))
          continue;
        yield [start + index, start + index + address.length];
      }
    }
    start += line.length + 1;
  }
}

/**
 * Text as it is compared: in one case, without accents, with ligatures and full-width letters as plain ones, and one
 * kind of apostrophe and hyphen. `at` gives where in `text` each character of it came from; absent, it is the same place.
 */
function folded(text: string): { text: string; at?: number[] } {
  if (!/[^\0-\x7f]/u.test(text)) return { text: text.toLowerCase() };
  const at: number[] = [];
  const parts: string[] = [];
  let from = 0;
  for (const point of text) {
    const plain =
      point < '\x80'
        ? point.toLowerCase()
        : point
            .normalize('NFKD')
            .toUpperCase()
            .toLowerCase()
            .replace(/[\u0300-\u036f\u00ad\u200b-\u200d\ufeff]/gu, '')
            .normalize('NFC')
            .replace(/[‘’ʼ]/gu, "'")
            .replace(/[‐‑–]/gu, '-');
    for (let index = 0; index < plain.length; index++) at.push(from);
    parts.push(plain);
    from += point.length;
  }
  at.push(from);
  return { text: parts.join(''), at };
}

/** Scripts written without spaces, or with endings joined to a name: one stands beside other letters. */
const joined =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** A text to find however its letters are set, and broken over two lines, between its words or inside one. */
type Wanted = { readonly pattern: RegExp; readonly hidden: string | null };
const escaped = (character: string) => character.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
function wanted(text: string, hidden: string | null): Wanted {
  const pattern = folded(text)
    .text.trim()
    .split(/\s+/u)
    .map((word) => {
      const characters = [...word];
      const newLine = String.raw`[^\S\n]*\n[^\S\n]*`;
      return characters.reduce((whole, character, index) => {
        const before = characters[index - 1];
        if (before === undefined) return escaped(character);
        // `L` above `i` is a letter with its index: only a long word breaks over a line without a hyphen, one that has
        // its own there, and one in a script that breaks anywhere.
        const anywhere = characters.length >= 6 || (joined.test(before) && joined.test(character));
        const mark = before === '-' ? '' : anywhere ? '-?' : '-';
        return `${whole}(?:${mark}${newLine})?${escaped(character)}`;
      }, '');
    })
    .reduce((whole, word) => whole + (whole.endsWith(',') ? String.raw`\s*` : String.raw`\s+`) + word);
  return { pattern: new RegExp(pattern, 'gu'), hidden };
}
/** Whether two neighbors are of one word or one number: `Li` in `Linear` is no name; `byLi`, set without a space, is. */
const sameWord = (left: string, right: string) =>
  (/\p{N}/u.test(left) && /\p{N}/u.test(right)) ||
  (/\p{L}|\p{M}/u.test(left) &&
    /\p{L}|\p{M}/u.test(right) &&
    !joined.test(left) &&
    !joined.test(right) &&
    !(/\p{Ll}/u.test(left) && /\p{Lu}/u.test(right)));

/** What to look for in a copy's pages beside email and IP addresses. */
export type Masks = {
  readonly wanted: readonly Wanted[];
  /** The person's own names that are a name alone, as a stamp prints it, to show the person what is looked for. */
  readonly names: readonly string[];
  /** The texts given with `--hide`. */
  readonly hidden: readonly string[];
};
/**
 * A name and nothing beside it: its words are letters, or an initial. What else an account's name may hold (`Jo Example
 * (ACME)`, `Dr. Jo Example`) is not on a stamp, and no list of it is whole: the person is told instead.
 */
const nameAlone = /^(?:\p{L}\.|\p{L}[\p{L}\p{M}'’-]*)(?: (?:\p{L}\.|\p{L}[\p{L}\p{M}'’-]*))+$/u;
/** `names`: the person's own full names, found with the last name first too (`Example, Jo`). */
export function masksOf(names: readonly string[] = [], hidden: readonly string[] = []): Masks {
  const forms = names.flatMap((name) => {
    const words = name.trim().split(/\s+/u);
    return words.map((_, at) =>
      at ? words.slice(at).join(' ') + ', ' + words.slice(0, at).join(' ') : words.join(' ')
    );
  });
  return {
    wanted: [...forms.map((form) => wanted(form, null)), ...hidden.map((text) => wanted(text, text))],
    names: names
      .filter((name) => nameAlone.test(name))
      .filter((name, at, alone) => alone.findIndex((other) => plain(other) === plain(name)) === at),
    hidden,
  };
}

function* wantedTexts(text: string, masks: Masks, found: Set<string>): Generator<Span> {
  if (!masks.wanted.length) return;
  const { text: compared, at } = folded(text);
  const place = (index: number) => at?.[index] ?? index;
  for (const { pattern, hidden } of masks.wanted) {
    // Each turn begins further on than the last, whatever is found: from inside a character of two units (an emoji), a
    // pattern steps back to its start, and would find the same place for ever.
    for (let begin = 0; begin < compared.length; begin++) {
      pattern.lastIndex = begin;
      const match = pattern.exec(compared);
      if (!match) break;
      if (match.index < begin) continue;
      begin = match.index;
      const from = place(match.index);
      const to = place(match.index + match[0].length);
      const before = /.$/su.exec(text.slice(Math.max(0, from - 2), from))?.[0] ?? '';
      const after = /^./su.exec(text.slice(to, to + 2))?.[0] ?? '';
      const first = /^./su.exec(text.slice(from, to))?.[0] ?? '';
      const last = /.$/su.exec(text.slice(from, to))?.[0] ?? '';
      if (sameWord(before, first) || sameWord(last, after)) continue;
      if (hidden !== null) found.add(hidden);
      yield [from, to];
    }
  }
}

/** A text with each place found masked, how many places those were, and which `--hide` texts. Its line breaks stay. */
export function maskedText(text: string, masks: Masks): { text: string; masked: number; found: string[] } {
  const found = new Set<string>();
  const spans = [...emails(text), ...ipAddresses(text), ...wantedTexts(text, masks, found)].sort(
    ([left], [right]) => left - right
  );
  const merged: [number, number][] = [];
  for (const [from, to] of spans) {
    const last = merged.at(-1);
    if (last && from < last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  let left = 0;
  const parts: string[] = [];
  for (const [from, to] of merged) {
    parts.push(text.slice(left, from), removedText, text.slice(from, to).includes('\n') ? '\n' : '');
    left = to;
  }
  return { text: merged.length ? parts.join('') + text.slice(left) : text, masked: merged.length, found: [...found] };
}

export const letters = (piece: string) => piece.match(/\p{L}/gu)?.length ?? 0;
/** Letters and digits alone, to compare a title however it is set. */
export const plain = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Fewer letters may be a formula's own line (`otherwise`, `if and only if`), equal on many pages. */
const repeatedLetters = 12;
/** How near the top or the bottom of its page a line with a page number stands. */
const pageEdge = 3;
/**
 * What a line shares with those like it on other pages: its text, and its text without a page number, which stands at
 * its start or its end, in a line at the top or the bottom of the page, and counts up with the pages. A number that does
 * not (`Graph 3 has girth 4`) is the paper's own.
 */
function likenesses(line: string, page: number, atEdge: boolean): string[] {
  if (letters(line) < repeatedLetters) return [];
  const text = line.trim().replace(/\s+/gu, ' ');
  if (!atEdge) return [text];
  const first = /^(\d{1,4}) (.+)$/u.exec(text);
  const last = /^(.+?) (\d{1,4})((?: of |\s?\/\s?)\d{1,4})?$/u.exec(text);
  return [
    text,
    ...(first ? [`#${Number(first[1]) - page} ${first[2]}`] : []),
    ...(last ? [`${last[1]} #${Number(last[2]) - page}${last[3] ?? ''}`] : []),
  ];
}

/** No title is longer, whatever a file states. */
const titleLength = 400;
/** Whether these lines hold this title alone, over one line or a few together. */
function headedBy(title: string, lines: readonly string[]): boolean {
  const words = lines.map(plain).filter((line) => line);
  return words.some((_, start) => {
    let said = '';
    for (let at = start; at < words.length && said.length < title.length && title.startsWith(said); at++)
      said += (said && ' ') + words[at]!;
    return said === title;
  });
}

/**
 * The pages without the lines that stand on most of them (three at least), alike but for a page number, and how many
 * lines went. A line of the paper's title never goes. `titles` are what the file and the checks call it: one that the
 * first pages print as a title of its own tells the title from a running head. Where none does, either may be the title,
 * so the first page that holds such a line keeps it.
 */
export function withoutRepeated(
  pages: readonly string[],
  titles: readonly (string | null | undefined)[] = []
): { pages: string[]; deleted: number } {
  const lines = pages.map((page) => page.split('\n'));
  const kinds = lines.map((page, index) => {
    const filled = page.flatMap((line, at) => (line.trim() ? [at] : []));
    const edge = new Set([...filled.slice(0, pageEdge), ...filled.slice(-pageEdge)]);
    return page.map((line, at) => likenesses(line, index, edge.has(at)));
  });
  const seen = new Map<string, number>();
  for (const page of kinds) for (const kind of new Set(page.flat())) seen.set(kind, (seen.get(kind) ?? 0) + 1);
  const written = pages.filter((page) => page.trim()).length;
  const often = (kind: string) => seen.get(kind)! >= 3 && seen.get(kind)! > written / 2;
  const known = titles
    .map((title) => plain(title ?? ''))
    .filter((title) => letters(title) >= 5 && title.length <= titleLength);
  const printed = known.filter((title) => lines.slice(0, 3).some((page) => headedBy(title, page)));
  const holds = (whole: string, part: string) => ` ${whole} `.includes(` ${part} `);
  const ofTitle = (line: string) => {
    const said = plain(line.trim().replace(/^\d{1,4} | \d{1,4}$/gu, ''));
    // The title, or a part of it. A line with more than the title may be a stamp that names the paper: it goes as any
    // other does, and the first page keeps one where no page prints the title known alone.
    return known.some((title) => holds(title, said));
  };
  const first = new Set<string>();
  let deleted = 0;
  const kept = lines.map((page, index) =>
    page
      .filter((line, at) => {
        const like = kinds[index]![at]!.filter(often);
        if (!like.length || ofTitle(line)) return true;
        if (!printed.length && !like.some((kind) => first.has(kind))) {
          for (const kind of like) first.add(kind);
          return true;
        }
        deleted++;
        return false;
      })
      .join('\n')
  );
  return { pages: kept, deleted };
}
