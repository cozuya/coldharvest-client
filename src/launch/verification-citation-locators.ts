// How a citation's `theorem` names its result: "Theorem 1.2", "Theorems 1.2 and 4.2 (split case)", "Theorem II (final
// remark)", "Theorem A and Lemma 3", or an unnumbered "Theorem, p. 289" or "Main Theorem". A reference is read whole or
// not at all: when anything after its labels still names a result, the citation is left unread.
const kinds = 'theorems?|thms?|lemmas?|lemmata|propositions?|props?|corollary|corollaries|cors?';
const plurals = /^(?:theorems|thms|lemmas|lemmata|propositions|props|corollaries|cors)$/iu;
const numbered = '(?:[a-z]\\.)?\\d+(?:\\.\\d+)*[a-z]?';
/** What may not follow a label: it would be another one, such as “A′”, “II-1” or “III.8.1” for “A”, “II” or “III”. */
export const labelEnd = "(?![\\p{L}\\p{N}]|['’′](?!s\\b)|\\.[\\p{L}\\p{N}]|[-–—]\\p{N})";
/** The kind word just before a label in a paper. */
export const kindBefore = new RegExp('\\b(' + kinds + ')\\.?\\s*$', 'iu');
export const maxCitedLabels = 6;
const kindWord = new RegExp('^(?:' + kinds + ')$', 'iu');
// What else a paper numbers, often in one sequence with its theorems.
const otherWord =
  /^(?:definitions?|defs?|remarks?|examples?|conjectures?|claims?|questions?|problems?|exercises?|facts?|observations?|notations?|axioms?|assumptions?|hypothes[ie]s|sections?|secs?|chapters?|figures?|figs?|tables?|equations?|eqs?|algorithms?|steps?|cases?|parts?|pages?|see|by|and)$/iu;

/**
 * What a paper calls the result a number belongs to: its kind's initial, before the number or after it (“1.2 Theorem.”);
 * `other` for anything else it numbers; `unknown` for a word not known here, as in a paper in another language (“Satz
 * 1.2”); null for a number alone.
 */
export function kindNear(text: string, pos: number, end: number): string | null {
  const before = /(\p{L}+)\.?\s*\(?$/u.exec(text.slice(Math.max(0, pos - 30), pos))?.[1];
  const opens = /(?:^|\n) ?\(?$/u.test(text.slice(Math.max(0, pos - 3), pos));
  const after = opens ? /^\)?\.?[ \n]?(\p{L}+)/u.exec(text.slice(end, end + 30))?.[1] : undefined;
  if (after && kindWord.test(after)) return initial(after);
  if (before && kindWord.test(before)) return initial(before);
  if ((before && otherWord.test(before)) || (after && otherWord.test(after))) return 'other';
  return before && /^\p{Lu}\p{L}{2}/u.test(before) ? 'unknown' : null;
}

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
const year = '(?:1[5-9]|20)\\d\\d(?![\\p{L}\\p{N}]|\\.\\d)';
const kindAt = new RegExp('^(' + kinds + ')(?!\\p{L})\\.?\\s*', 'iu');
const numberAt = new RegExp('^(?!' + year + ')(?!pp?\\.)' + numbered + '(?![-–—]\\p{N})' + labelEnd, 'iu');
const namedAt = new RegExp('^(?:[IVXLC]+|[A-Z])' + labelEnd, 'u');
const separator = /^\s*(?:,\s*and\b|,|;|&|and\b)\s*/iu;
/** “1.2(a)”, “1.2 (i), (ii)”. */
const subparts = /^\s*\((?:[a-z]|[ivx]+|\d+)\)(?:\s*(?:,|&|and\b|or\b|[-–—])\s*\((?:[a-z]|[ivx]+)\))*/u;

// What a reference can say beside its results: where they are, its edition, a source in the paper's own list, or a
// condition such as “n ≥ 3”.
const elsewhere = new RegExp(
  '\\[[^\\]]*\\]|\\barxiv:\\S+|\\bv\\d+\\b|\\b\\d+(?:st|nd|rd|th)\\b|\\b\\p{L}\\s*[=≠<>≤≥]\\s*\\d+(?![.\\d])|\\b' +
    year +
    '|(?:§+|\\b(?:pp?|pages?|sections?|secs?|chapters?|ch|appendix|definitions?|defs?|remarks?|equations?|eqs?' +
    '|volumes?|vol|versions?|editions?|parts?|cases?|steps?)\\b)\\.?\\s*\\(?(?:' +
    numbered +
    '|[ivxlc]+|[a-z])(?!\\p{L}|\\s*[=≠<>≤≥])\\)?(?:\\s*[-–—]\\s*\\d+(?![.\\d]))?',
  'giu'
);
const anyLabel = '\\(?(?:\\p{L}?\\.?\\d|[IVXLC]+(?!\\p{L})|\\p{Lu}(?!\\p{L}))';
const anyKind = '(?<!\\p{L})(?i:' + kinds + ')(?!\\p{L})';
const labelLike = new RegExp('^' + anyLabel, 'u');
/** Another result: any label, however it is joined on, or a second kind word. */
const another = new RegExp(
  '(?<![\\p{L}\\p{N}.])' + anyLabel + '|(?:&|(?<!\\p{L})(?i:and|or))\\s+(?:(?i:the|its|main)\\s+)*' + anyKind,
  'u'
);
/** Whether the words after a reference's labels still name a result. */
const namesMore = (words: string) => another.test(words.replace(elsewhere, ' '));

function labelAt(text: string, kind: string | undefined): (CitedLabel & { length: number }) | null {
  const number = numberAt.exec(text)?.[0];
  const label = number ?? (kind && namedAt.exec(text)?.[0]);
  return label ? { label, kind, named: !number, length: label.length } : null;
}

/** The labels a reference lists from its first one on; `unsupported` when it names more than was read. */
function listed(wording: string, first: string | undefined): CitedLabels | 'unsupported' {
  const labels: CitedLabel[] = [];
  let kind = first && initial(first);
  let rest = wording;
  let tail = wording;
  for (;;) {
    // “Theorems 1 and Lemmas 2 and 3”: a kind word holds for the labels after it.
    const own = kindAt.exec(rest);
    const at = own?.[0].length ?? 0;
    const found = labelAt(rest.slice(at), own ? initial(own[1]!) : kind);
    if (!found) break;
    const { length, ...label } = found;
    if (!labels.some((item) => item.label === label.label && item.kind === label.kind)) labels.push(label);
    kind = label.kind;
    tail = rest.slice(at + length).replace(subparts, '');
    const next = separator.exec(tail);
    if (!next) break;
    rest = tail.slice(next[0].length);
  }
  return labels.length > maxCitedLabels || namesMore(tail) ? 'unsupported' : { labels };
}

/** What a citation's theorem locator names. Null: no label of its own. `unsupported`: not a reference read whole. */
export function citedLabels(theorem: string): CitedLabels | 'unsupported' | null {
  const wording = theorem.trim();
  // A section or publication year can precede the actual theorem locator.
  for (const match of wording.matchAll(new RegExp(anyKind + '\\.?\\s*', 'gu'))) {
    const kind = kindAt.exec(match[0])![1]!;
    const rest = wording.slice(match.index + match[0].length);
    if (!labelLike.test(rest)) continue;
    // “Theorem and Lemma 2”, “1.2 and Theorem 1.3”: the reference starts before this label.
    if (/(?:&|\b(?:and|or))\s*$/iu.test(wording.slice(0, match.index))) return 'unsupported';
    if (labelAt(rest, initial(kind))) return listed(rest, kind);
    // A label in another form, such as “III.8.1” or “(1.2)”, is only looked for as the whole reference is written.
    return plurals.test(kind) || namesMore(rest.replace(/^\(?[\p{L}\p{N}.'’′-]+\)?/u, '')) ? 'unsupported' : null;
  }
  if (labelAt(wording, undefined)) return listed(wording, undefined);
  const unnumbered = new RegExp(
    '^((?:(?:the|main|only|unnumbered)\\s+)*)(' + kinds + ')(?=$|\\s*[,;:(]|\\.(?:\\s|$)|\\s+(?:on|in|of|at|p\\.))',
    'iu'
  ).exec(wording);
  if (!unnumbered) return null;
  if (namesMore(wording.slice(unnumbered[0].length))) return 'unsupported';
  return { labels: [], unnumbered: { kind: initial(unnumbered[2]!), main: /\bmain\b/iu.test(unnumbered[1]!) } };
}

/** Where a paper declares an unnumbered result: its kind word opens a line ("THEOREM . Let …", "Main Theorem (…)"). */
export function unnumberedDeclarations(text: string, { kind, main }: NonNullable<CitedLabels['unnumbered']>) {
  const opening = new RegExp(
    '(?:^|\\n) ?((main )?(' +
      kinds +
      ') ?)(?=[.:(\\n])(?!\\s*' +
      numbered +
      '\\b)(?!\\((?:' +
      numbered +
      '|[ivxlc]+|[a-z])\\))',
    'giu'
  );
  return Array.from(text.matchAll(opening)).flatMap((match) => {
    const start = match.index + match[0].length - match[1]!.length;
    return initial(match[3]!) === kind && (!main || match[2]) ? [{ start, end: start + match[1]!.length }] : [];
  });
}
