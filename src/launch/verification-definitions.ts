import { declarationAt, firstBoundary } from './verification-citation-headings.ts';

// Definitions must come from the retrieved edition. The claim and theorem only supply search terms.
const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const identifier = '(?:[A-Z]\\.)?\\d+(?:\\.\\d+)*[a-z]?';
const maxDefinitions = 10;
const passageLimit = 900;

function passageAt(text: string, at: number, section: boolean) {
  const separator = Math.max(text.lastIndexOf('\n\n', at - 1), text.lastIndexOf('. ', at - 1));
  const start = Math.max(separator < 0 ? 0 : separator + 2, at - 90);
  // Include a following paragraph (a heading can stand alone). Stop before another numbered result.
  const following = text.slice(at + 1, at + passageLimit);
  let nextHeading = firstBoundary(following);
  // A section may open directly with a numbered definition. Include that first declaration.
  if (section && nextHeading < following.length && !following.slice(0, nextHeading).trimEnd().includes('\n')) {
    const body = nextHeading + 1;
    nextHeading = body + firstBoundary(following.slice(body));
  }
  // HTML paragraphs, list items and display math introduce blank lines inside a single definition.
  const end = at + 1 + nextHeading;
  return text
    .slice(Math.min(start, at), Math.min(start + passageLimit, end))
    .trim()
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '');
}

function termPattern(term: string) {
  // Category names often use the plural while the paper defines a single object.
  const singular = term.replace(/(?<!s)s$/iu, '');
  return escapePattern(singular).replace(/ /gu, '\\s+') + (singular !== term ? 's?' : '');
}

const termKey = (term: string) => (term.length <= 3 ? term : term.toLowerCase());

// “Then f is called a local satellite.”, “F is termed …”, “is said to be …”, “we call F a …”: the term follows the
// naming words. Only the trigger is consumed, so an adjacent clause (“called proper and termed perfect”) is read too.
const naming =
  /\b(?:(?:is|are)\s+(?:called|termed|said\s+to\s+be)|we\s+call\s+(?:(?:it|them|this|these)(?=\s+(?:a|an|the)\s)|(?:this|these|such|a|an|the)\s+(?:(?:a|an)\s+)?[\p{L}-]+(?:\s+\p{L}[\p{L}\d′']{0,2}(?![\p{L}\d]))?|(?!(?:a|an|the)(?![\p{L}\d]))\p{L}[\p{L}\d′']{0,2})(?![\p{L}\d]))\s+(?=(?:(?:a|an|the)\s+)?([\p{L}][\p{L}-]*(?:-\s*\n\s*[\p{L}-]+)?(?:\s+[\p{L}][\p{L}-]*(?:-\s*\n\s*[\p{L}-]+)?){0,3}))/giu;
// A function word or a symbol (“a local satellite f such that”) ends the named term.
const namingStop = new Set(
  'a an the if and or of in on for with when where whenever whose which that it is are be to by as then provided such satisfying'.split(
    ' '
  )
);

function namedTerm(phrase: string) {
  const words = phrase.replace(/-\s*\n\s*/gu, '-').split(/\s+/u);
  const end = words.findIndex((word) => namingStop.has(word.toLowerCase()) || word.length <= 2);
  return (end < 0 ? words : words.slice(0, end)).join(' ');
}

const definitionHeading = /(?:^|\n)[ \t]*(?:definition|def)\.?\s+(?:[A-Z]\.)?\d+(?:\.\d+)*[a-z]?/giu;
const sectionHeading = /\n[ \t]*\d+(?:\.\d+)*\.?[ \t]+\p{Lu}[\p{L} –-]{0,65}[ \t]*(?=\n)/u;

// A naming sentence that closes a numbered definition is read from that definition's heading, when the
// passage from there still reaches the naming words.
function enclosingDefinition(text: string, at: number, end: number) {
  const lineStart = text.lastIndexOf('\n', Math.max(0, end - passageLimit + 90));
  const from = lineStart < 0 ? 0 : lineStart;
  let heading: number | null = null;
  for (const m of text.slice(from, at).matchAll(definitionHeading)) {
    const index = from + m.index + (m[0].startsWith('\n') ? 1 : 0);
    if (index >= end - passageLimit + 90 && declarationAt(text, index, from + m.index + m[0].length)) heading = index;
  }
  if (heading === null) return null;
  // The definition must still be open: no numbered result, proof or section starts before the naming words.
  const between = text.slice(heading + 1, at + 180);
  return heading + 1 + firstBoundary(between) > at && !sectionHeading.test(text.slice(heading + 1, at))
    ? heading
    : null;
}
type Dependency = {
  term: string;
  headingAt?: number;
  locator?: { kind: 'definition' | 'section'; id: string };
  // A naming sentence (“… is called a T”), used only when no other defining passage is found.
  namedAt?: number;
  namedInDefinition?: boolean;
};

function dependencies(statement: string, claim: string, paper: string) {
  const found = new Map<string, Dependency>();
  const add = (item: Dependency) => {
    const key = termKey(item.term);
    const prior = found.get(key);
    if (item.term.length > 100) return;
    if (!prior || (prior.headingAt === undefined && item.headingAt !== undefined))
      found.set(key, { ...prior, ...item });
    else if (
      item.namedAt !== undefined &&
      (prior.namedAt === undefined || (!prior.namedInDefinition && item.namedInDefinition))
    )
      found.set(key, { ...prior, namedAt: item.namedAt, namedInDefinition: item.namedInDefinition === true });
  };
  const text = (statement + '\n' + claim).replace(/\s+/gu, ' ');
  for (const m of text.matchAll(
    new RegExp('(?:\\b(Def(?:inition)?|Section|Sec)\\.?\\s*|(§)\\s*)(' + identifier + ')(?![\\p{L}\\d]|\\.\\d)', 'giu')
  )) {
    const kind = m[1]?.toLowerCase().startsWith('def') ? 'definition' : 'section';
    add({ term: (kind === 'definition' ? 'Definition ' : 'Section ') + m[3], locator: { kind, id: m[3]! } });
  }
  // A category may be printed in words or as the subscript of a hom-set.
  for (const m of text.matchAll(
    /\bcategor(?:y|ies) of (?:all )?((?:(?:abelian|directed|undirected|finite|infinite|topological|pointed|small|ordered|simple|relational) ){0,4}[\p{L}][\p{L}-]*)/giu
  ))
    add({ term: m[1]! });
  for (const m of text.matchAll(/\b(?:Hom|End|Aut)(?:_\{?|<sub>)?(\p{Lu}[\p{L}\d]*)/gu)) add({ term: m[1]! });
  for (const m of text.matchAll(/\b(?:category|class|notation) (?:of )?([\p{Lu}][\p{L}\d]*)\b/gu)) add({ term: m[1]! });
  // Discover the paper’s own terms in introductory prose as well as numbered headings.
  // Only keep a declared term if the theorem or cited claim actually uses it.
  const theoremWords = new Set(text.toLowerCase().match(/[\p{L}\d-]+/gu) ?? []);
  // The stored name of a term the theorem or claim uses, or null.
  const usedTerm = (term: string) => {
    term = term.trim().replace(/\s+/gu, ' ');
    if (
      !term ||
      term.length > 80 ||
      !term
        .split(' ')
        .every((word) => theoremWords.has(word.toLowerCase()) || theoremWords.has(word.toLowerCase() + 's')) ||
      !new RegExp(
        '(?<![\\p{L}\\d])' +
          (term.length <= 3 ? '(?-i:' + escapePattern(term) + ')' : escapePattern(term) + 's?') +
          '(?![\\p{L}\\d])',
        'iu'
      ).test(text)
    )
      return null;
    return found.get(term.toLowerCase() + 's')?.term ?? term;
  };
  const addPaperTerm = (term: string, headingAt?: number) => {
    const used = usedTerm(term);
    if (used !== null) add({ term: used, ...(headingAt !== undefined && { headingAt }) });
  };
  for (const m of paper.matchAll(
    /^[ \t]*(?:Definition|Notation)\s+(?:(?:[A-Z]\.)?\d+(?:\.\d+)*\.?\s*)?\(([\p{L}][\p{L}\d\s-]{0,65})\)/gimu
  )) {
    const paren = m[0].indexOf('(');
    // A subpart printed below a heading, e.g. “Definition 3.1.\n(a)”, is not its name.
    if (/\n\s*$/u.test(m[0].slice(0, paren)) && /^(?:[a-z]|[ivx]+)$/u.test(m[1]!)) continue;
    if (declarationAt(paper, m.index, m.index + paren)) addPaperTerm(m[1]!, m.index);
  }
  for (const m of paper.matchAll(
    /\b(?:a|an)\s+((?:[\p{L}-]{1,30}\s+){0,3}?[\p{L}-]{1,30})(?:\s+\p{L})?\s+(?:consists?\s+of|is\s+(?:defined|given)\s+(?:as|by)|is\s+(?:a|an)\s+(?:(?:ordered|finite)\s+)?(?:set|pair|tuple|structure|category|object|collection|class|map|function|relation|space|group))\b/giu
  ))
    addPaperTerm(m[1]!);
  // Capitalization alone is also used for attributions, e.g. “Theorem 1 (Smith)”.
  for (const m of paper.matchAll(/(?<![\p{L}\d])(\p{Lu}[\p{L}\d]{1,59})\s+(?:denotes?|stands?\s+for)\b/gu))
    addPaperTerm(m[1]!);
  for (const m of paper.matchAll(naming)) {
    // The whole named phrase must be the theorem's term: “graph homomorphism” never stands in for “graph”.
    const used = usedTerm(namedTerm(m[1]!));
    if (used === null) continue;
    const heading = enclosingDefinition(paper, m.index, m.index + m[0].length + m[1]!.length);
    add({ term: used, namedAt: heading ?? m.index, namedInDefinition: heading !== null });
  }
  for (const m of text.matchAll(/\b(?:assignment|map|functor) (?:from|to) (\p{Lu}[\p{L}\d]*)\b/gu))
    add({ term: m[1]! });
  return [...found.values()];
}

function definitionOffset(text: string, dependency: Dependency) {
  const found = explicitDefinitionOffset(text, dependency);
  return found ?? dependency.namedAt ?? null;
}

function explicitDefinitionOffset(text: string, { term, locator, headingAt }: Dependency) {
  if (headingAt !== undefined) return headingAt;
  if (locator) {
    const id = escapePattern(locator.id);
    // A cross-reference inside a sentence is not the place where the paper defines it.
    const label = locator.kind === 'definition' ? '(?:Definition|Def)\\.?' : '(?:(?:Section|Sec)\\.?|§)';
    const named = new RegExp('^[ \\t]*' + label + '\\s*' + id + '(?![\\p{L}\\d]|\\.\\d)', 'gimu');
    for (const m of text.matchAll(named)) if (declarationAt(text, m.index, m.index + m[0].length)) return m.index;
    if (locator.kind === 'definition') return null;
    // Default LaTeX can omit the period. Keep short titles and reject dotted leaders or sentence-like list items.
    const bare = new RegExp('^[ \\t]*' + id + '\\.?[ \\t]+([\\p{Lu}][\\p{L}\\d –-]{0,65})[ \\t]*$', 'gmu');
    const plausible = Array.from(text.matchAll(bare)).filter((m) => {
      const title = m[1]!.trim();
      return (
        title.split(/\s+/u).length <= 6 &&
        /\p{Ll}/u.test(title) &&
        !/\d$|\b(?:is|are|was|were|must|shall|supported|funded)\b/iu.test(title)
      );
    });
    return plausible.length === 1 ? plausible[0]!.index : null;
  }
  const name = term.length <= 3 ? '(?-i:' + escapePattern(term) + ')' : termPattern(term);
  const boundary = '(?<![\\p{L}\\d])';
  const end = '(?![\\p{L}\\d])';
  const phrases = [
    '(?:we\\s+)?(?:denote|designate)\\s+by\\s+' + name + '\\s+(?:the|a|an)\\b',
    '(?:we\\s+(?:shall\\s+)?(?:denote|define|write)|let)\\s+' +
      name +
      '\\s+(?:(?:to\\s+)?(?:be|denote|stand\\s+for)|for)\\b',
    '(?:by\\s+(?:(?:a|an|the)\\s+)?' + name + '\\s+we\\s+(?:mean|understand|denote))\\b',
    '(?:(?:a|an|the)\\s+)?' +
      name +
      '(?:\\s+\\p{L})?' +
      '\\s+(?:denotes?|stands?\\s+for|consists?\\s+of|is\\s+(?:defined|given)\\s+(?:as|by)|(?:is|are)\\s+(?:the\\s+categor(?:y|ies)|(?:a|an)\\s+(?:(?:ordered|directed|finite)\\s+)?(?:set|pair|tuple|structure|category|object|collection|class|map|function|relation|space|group)))\\b',
    '(?:we\\s+(?:denote\\s+by|write|use)\\s+' + name + '\\s+for|(?:denoted|written)\\s+(?:by\\s+)?' + name + end + ')',
  ];
  const pattern = new RegExp(boundary + '(?:' + phrases.join('|') + ')', 'gimu');
  return pattern.exec(text)?.index ?? null;
}

export function citedDefinitions(text: string, statement: string, claim: string) {
  text = text
    .replace(/\r\n?/gu, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/\n(?: *\n)+/gu, '\n\n');
  const terms = dependencies(statement, claim, text);
  const definitions = terms.slice(0, maxDefinitions).map((item) => {
    const at = definitionOffset(text, item);
    return { term: item.term, passage: at === null ? null : passageAt(text, at, item.locator?.kind === 'section') };
  });
  return {
    definitions,
    ...(terms.length > maxDefinitions && { unsearchedTerms: terms.slice(maxDefinitions).map(({ term }) => term) }),
  };
}
