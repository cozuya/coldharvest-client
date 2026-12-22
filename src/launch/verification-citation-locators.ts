// How a citation's `theorem` names its result: "Theorem 1.2", "Theorems 1.2 and 4.2 (split case)", "Theorem II (final
// remark)", "Theorem A", or an unnumbered "Theorem, p. 289" or "Main Theorem".
const kinds = 'theorems?|thms?|lemmas?|lemmata|propositions?|props?|corollary|corollaries|cors?';
const numbered = '(?:[a-z]\\.)?\\d+(?:\\.\\d+)*[a-z]?';
/** The kind word just before a label in a paper. */
export const kindBefore = new RegExp('\\b(' + kinds + ')\\.?\\s*$', 'iu');
export const maxCitedLabels = 6;

export type CitedLabel = {
  label: string;
  /** The declaration kind's initial, which every supported abbreviation shares; undefined for a bare label. */
  kind: string | undefined;
  /** A Roman numeral or a letter, which only a kind word in front tells apart from the paper's prose. */
  named: boolean;
};
type CitedLabels = {
  labels: CitedLabel[];
  /** The paper's unnumbered result of this kind (no labels); `main`: the one it calls its main result. */
  unnumbered?: { kind: string; main: boolean };
};

const initial = (kind: string) => kind[0]!.toLowerCase();
// A whole Roman numeral or capital letter: “III.8.1”, “A′” and “A-1” are other labels than “III” and “A”.
const named = "(?:[IVXLC]+|[A-Z])(?![\\p{L}\\p{N}'’′])(?!\\.[\\p{L}\\p{N}])(?!-\\p{N})";
const namedAt = new RegExp('^' + named, 'u');
// A listed number. A year or a page (“p.158”) that follows the list is no label of it.
const numberAt = new RegExp(
  '^(?!\\d{4}(?!\\d|\\.\\d))(?!pp?\\.)' + numbered + "(?![\\p{L}\\p{N}'’′])(?!\\.[\\p{L}\\p{N}])",
  'iu'
);
const kindAt = new RegExp('^(' + kinds + ')(?!\\p{L})\\.?\\s*', 'iu');
const separator = /^\s*(?:,\s*and\b|,|;|&|and\b)\s*/iu;
const subpart = /^\s*\((?:[a-z]|[ivx]+|\d+)\)/u;
const range = /^\s*(?:[-–—]|to\b|through\b)\s*/iu;
// What still looks like a result after the list: a label in a form not read above.
const labelLike = /^(?!\d{4}(?!\d|\.\d))(?!pp?\.)(?:\p{L}?\.?\d|[IVXLC]+(?!\p{L})|\p{Lu}(?!\p{L}))/u;

function labelAt(text: string, kind: string | undefined): (CitedLabel & { length: number }) | null {
  const number = numberAt.exec(text)?.[0];
  const label = number ?? namedAt.exec(text)?.[0];
  return label ? { label, kind, named: !number, length: label.length } : null;
}

/** The labels of a plural locator; null when it names a range, or a result in a form that is not read. */
function listed(wording: string, kind: string): CitedLabel[] | null {
  const labels: CitedLabel[] = [];
  let rest = wording;
  for (;;) {
    // “Theorems 1.2 and Lemma 3.4”: a listed result can bring its own kind word.
    const own = kindAt.exec(rest);
    const at = own?.[0].length ?? 0;
    const found = labelAt(rest.slice(at), own ? initial(own[1]!) : kind);
    // The list ends at words that name no result; one named in another form leaves the whole locator unread.
    if (!found) return own || labelLike.test(rest) ? null : labels;
    const { length, ...label } = found;
    if (!labels.some((item) => item.label === label.label && item.kind === label.kind)) labels.push(label);
    rest = rest.slice(at + length).replace(subpart, '');
    const next = separator.exec(rest) ?? range.exec(rest);
    if (!next) return labels;
    rest = rest.slice(next[0].length);
    // A range does not say what it holds; a dash before a comment is none.
    if (range.test(next[0]) && labelLike.test(rest)) return null;
    if (range.test(next[0])) return labels;
  }
}

/** What a citation's theorem locator names. Null: no label of its own. `unsupported`: a range, or too many to supply. */
export function citedLabels(theorem: string): CitedLabels | 'unsupported' | null {
  const wording = theorem.trim();
  const plural = new RegExp('\\b(theorems|thms|lemmas|lemmata|propositions|props|corollaries|cors)\\.?\\s+', 'iu').exec(
    wording
  );
  const rest = plural && wording.slice(plural.index + plural[0].length);
  if (rest && labelLike.test(rest)) {
    const labels = listed(rest, initial(plural[1]!));
    return labels && labels.length <= maxCitedLabels ? { labels } : 'unsupported';
  }
  // A section or publication year can precede the actual theorem locator.
  const number = new RegExp('\\b(' + kinds + ')\\.?\\s+(' + numbered + ')\\b', 'iu').exec(wording);
  if (number) return { labels: [{ label: number[2]!, kind: initial(number[1]!), named: false }] };
  for (const match of wording.matchAll(new RegExp('\\b(' + kinds + ')\\.?\\s+', 'giu'))) {
    const label = namedAt.exec(wording.slice(match.index + match[0].length))?.[0];
    if (label) return { labels: [{ label, kind: initial(match[1]!), named: true }] };
  }
  const bare = /^((?:[a-z]\.)?\d+(?:\.\d+)*[a-z]?)\b/iu.exec(wording)?.[1];
  if (bare) return { labels: [{ label: bare, kind: undefined, named: false }] };
  const unnumbered = new RegExp(
    '^((?:(?:the|main|only|unnumbered)\\s+)*)(' + kinds + ')(?=$|\\s*[,;:(]|\\.(?:\\s|$)|\\s+(?:on|in|of|at|p\\.))',
    'iu'
  ).exec(wording);
  return unnumbered
    ? { labels: [], unnumbered: { kind: initial(unnumbered[2]!), main: /\bmain\b/iu.test(unnumbered[1]!) } }
    : null;
}

/** Where a paper declares an unnumbered result: its kind word opens a line ("THEOREM . Let …", "Main Theorem (…)"). */
export function unnumberedDeclarations(text: string, { kind, main }: NonNullable<CitedLabels['unnumbered']>) {
  const opening = new RegExp('(?:^|\\n) ?((main )?(' + kinds + ') ?)(?=[.:(\\n])(?!\\s*' + numbered + '\\b)', 'giu');
  return Array.from(text.matchAll(opening)).flatMap((match) => {
    const start = match.index + match[0].length - match[1]!.length;
    return initial(match[3]!) === kind && (!main || match[2]) ? [{ start, end: start + match[1]!.length }] : [];
  });
}
