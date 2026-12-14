// Poppler can put a cross-reference at the start of a physical line. Inspect the text on both sides.
export function declarationAt(text: string, start: number, end: number) {
  if (
    /\b(?:see|by|from|in|of|and|apply|applying|using|via|cf\.)\s*$/iu.test(text.slice(Math.max(0, start - 55), start))
  )
    return false;
  const following = text.slice(end, end + 180);
  if (/^[^\n]*\.{2,}\s*\d+/u.test(following)) return false;
  // “Theorem 2 (i)” refers to a subpart; “Theorem 2. (i) ...” introduces it.
  if (/^\s*\((?:[a-z]|[ivxlcdm]+|\d+)\)(?=\W|$)/u.test(following)) return false;
  // Punctuation is optional between a result number and its first mathematical variable.
  if (/^\s+\p{L}(?![\p{L}\d])/u.test(following)) return true;
  if (/^[ \t]*\n/u.test(following) || /^[.:](?:\s|$)/u.test(following)) return true;
  return /^(?:[.:][ \t]*(?:\n|[\p{Lu}\p{Sm}([“]|$)|\s*[\[(]|\s+[\p{Lu}\p{Sm}])/u.test(following);
}

// A following numbered declaration can carry a name or attribution before its body.
export function firstBoundary(text: string) {
  const proof =
    /(?:^|\s)(?:Proof|PROOF)[ \t]*[.:]|(?:^|\n)[ \t]*(?:Proof|PROOF)(?:\s+(?:of|for)\s+[^\n]{1,160}?[.:](?=\s|$)|[ \t]*(?:\n|$))/u.exec(
      text
    )?.index ?? text.length;
  const results =
    /\n[ \t]*(?:theorem|thm|lemma|corollary|cor|definition|def|notation|proposition|prop|remark|example|conjecture|section)\.?\s+(?:[A-Z]\.)?\d+(?:\.\d+)*[a-z]?/giu;
  for (const m of text.matchAll(results)) {
    if (m.index >= proof) break;
    if (declarationAt(text, m.index, m.index + m[0].length)) return m.index;
  }
  return proof;
}
