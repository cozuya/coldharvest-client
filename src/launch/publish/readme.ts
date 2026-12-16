import { readablePublicationText } from './scope.ts';
import { RELEASE_ORIGIN } from '../../profile.ts';
import { expandedStatementFile, expandedStatementLink, leanSourceBlock } from '../verification-statement-text.ts';
import { posix } from 'node:path';
import type { Element, ElementContent, Root } from 'hast';
import GitHubSlugger, { slug } from 'github-slugger';
import { parseFragment } from 'parse5';
import remarkStringify from 'remark-stringify';
import { normalizeUri } from 'micromark-util-sanitize-uri';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';

export interface PublicationProof {
  statement: string;
  readableStatement?: string;
  instancePlaceholders?: boolean;
  restatementDeclaration?: string;
  restatementSignature?: string;
  restatementSignatureNameChecked?: boolean;
  declarations: readonly string[];
  usesNativeDecide: boolean;
  leanVersion: string;
  mathlibRevision: string;
  verifiedPlatform?: 'macOS arm64' | 'Linux x86-64';
  leanRevision?: string;
  mathlibRelease?: string;
}

const correspondenceFact =
  'Statement correspondence: a model assessed the Lean statement against the specific claim under review.';
const nativePrefix = 'Native evaluation (native_decide): ';
const nativeFact = (used: boolean) => nativePrefix + (used ? 'used.' : 'not used.');

export const previousPublicationReadmeOpening =
  'Write the surrounding mathematical prose in Markdown. Begin with an H1 working title and an introductory paragraph naming the source and explaining the question. The client supplies the public title and claim box from the approved verification. Do not draft a claim box. The client uses the target identity for the title and links the verification status to the full checked conclusion.';

export const previousPublicationSourceInstruction =
  'Credit a problem poser when the entry attribution identifies them. Label source links with a printed title or problem number. Put URLs in Markdown links, never inline code. Under “Proof overview” explain every substantive step of the accompanying PROOF.md in order as a top-level numbered list, including both directions and the passage to any informal conclusion.';

export const publicationSourceInstruction =
  'The client supplies any poser credit. Do not infer or supply poser names. Label source links with a printed title or problem number. Put URLs in Markdown links, never inline code. Under “Proof overview” explain every substantive step of the accompanying PROOF.md in order as a top-level numbered list, including both directions and the passage to any informal conclusion.';

// Keep the exact paid proposal-era prompt for recovery only.
export const editorialPublicationReadmeOpening =
  'Write the surrounding mathematical prose in Markdown. Propose a concise mathematical H1 title in plain text, without inline Markdown or math syntax, and immediately follow it with a plain Markdown blockquote containing a single plain-text line that begins “Proposed claim:”. The claim is one sentence of at most 230 characters and states the Lean-checked result, including its domain and any cited hypothesis. Then write an introductory paragraph naming the source and explaining the question. A separate scope review decides whether the proposed title, claim and surrounding prose appear publicly. The client owns the verification status and checked conclusion.';

/** The README's mathematical-section instruction. 0.1.10 names GitHub's `$$` form (CH-55532's draft used `\\[ \\]`, which fails). */
export const publicationMathInstruction =
  'Under “The question and what is proved”, introduce the mathematical objects, quote or paraphrase the question and explain it with display math (each displayed formula between lines holding only `$$`, which GitHub renders; it does not render `\\[ … \\]`) and a small example if available. The client supplies the status table, checked conclusion, omissions, assumptions and theorem citations. Do not write those sections or repeat the record’s omitted claims elsewhere. Keep additional mathematical observations in your commentary.';
/** The same instruction before 0.1.10, which saved drafts were written under. */
export const previousPublicationMathInstruction =
  'Under “The question and what is proved”, introduce the mathematical objects, quote or paraphrase the question and explain it with display math and a small example if available. The client supplies the status table, checked conclusion, omissions, assumptions and theorem citations. Do not write those sections or repeat the record’s omitted claims elsewhere. Keep additional mathematical observations in your commentary.';

/** Only fixed rule text and known command names may go back to the author through submit. */
export class PublicationDraftRule extends Error {
  readonly rule: `publish_${string}`;
  readonly fix: string;
  readonly document: string;
  constructor(rule: `publish_${string}`, message: string, fix = message, document = 'README.md') {
    super(message);
    this.rule = rule;
    this.fix = fix;
    this.document = document;
  }
}

/** A README rule the draft did not meet: said to the participant as a requirement, never as the model's instruction. */
export class PublicationReadmeRuleError extends Error {
  readonly rule: string;
  /** `message`: a complete participant-facing sentence, for a rule that is not one of the README's instructions. */
  constructor(rule: string, message?: string) {
    super(message ?? 'The drafted README did not meet a format rule: ' + readmeRuleWords(rule) + '.');
    this.name = 'PublicationReadmeRuleError';
    this.rule = rule;
  }
}

const imperativeRules: [RegExp, string][] = [
  [
    /^Explain the mathematics using display math/,
    'its mathematics section needs a displayed formula in GitHub’s $$ form',
  ],
  [/^Start the introduction with a paragraph/, 'its introduction must start with a paragraph'],
  [/^Label the original source/, 'the original source must be labelled with its title or problem number'],
  [
    /^Describe the verification in prose/,
    'the verification must be described in prose, naming the director only through the supplied byline',
  ],
  [/^Use a Markdown link for a URL/, 'a web address in the README must be a Markdown link'],
];

function readmeRuleWords(rule: string): string {
  const known = imperativeRules.find(([pattern]) => pattern.test(rule))?.[1];
  if (known) return known;
  // The other rules already state a requirement ("README.md must …"); the README is named once, above.
  const text = rule.replace(/\.$/, '').replace(/^(?:The publication )?README(?:\.md)? /, 'it ');
  return text.charAt(0).toLowerCase() + text.slice(1);
}

export const publicationReadmeInstructions = [
  [
    'Write mathematical prose for a reader arriving from a link. Begin with an H1 working title. If the title is only a numbered collection entry, use “# Topic: ” followed by a short plain-text noun phrase naming the mathematical objects (at most 80 characters, no claim or punctuation). The client keeps the entry number and may append this subject after review.',
    'Open the introduction with one bold sentence answering the question, including the domain and any material qualifications. Give the key idea in one or two sentences. State any partial, conditional or mismatched scope immediately. Save formal definitions for the next section. The client supplies the byline, source, verification status and navigation. Do not repeat them or draft a claim box.',
    'Make PROOF.md a self-contained argument. Show the difficult deductions and why they work, including the bridge from a computation or certificate to the conclusion when relevant. Leave the short numbered outline to the README.',
    'In PRIOR_ART.md compare the closest earlier results with the exact claim, including the cases covered and left open. Never infer an original publication year, edition or priority from a later printing. Keep the required search headline verbatim and distinguish coverage gaps from evidence.',
    'Keep the model credits and evidence identifiers in PROVENANCE.md. Explain limitations that affect verification or interpretation. Omit drafting instructions and commentary about the author input, context window or files supplied by hash.',
  ].join(' '),
  'Use these H2 headings in order: The question and what is proved; Proof overview; Encoding notes; Provenance. End with the supplied copyright in a separate paragraph.',
  publicationMathInstruction,
  publicationSourceInstruction,
  'Write a numbered proof outline consistent with PROOF.md. Under Encoding notes explain non-obvious encodings in the checked source and their relationship to the informal definitions. The client inserts the exact source code and expanded-type link.',
  'The client names the director from the byline. Name the recorded solver, reviewer, formalizer and novelty models in prose. The client writes the discovery and novelty summary from the selected verdict. Put all internal UUIDs in PROVENANCE.md. Omit the terms result revision, success standard, recorded coverage and negative control from the README. No priority claims.',
  'Worked examples for style (do not copy their facts): Gyires’ permanent inequality for 4×4 doubly stochastic matrices opens with the exact finite case and leaves general n open. Its trust section explains that evaluating a finite certificate trusts the compiler/runtime. https://github.com/cozuya/gyires-permanent-4x4',
  'In the CH-127 example the title answers Ghebleh’s Question 11 for every n ≥ 4. The introduction names the paper, the theorem gives the inversion jump, and the 4×4 example illustrates the general construction. https://github.com/cozuya/ch127-non-tight-bruhat-cover-in-A-n-2/blob/48581a0/README.md',
] as const;

const noveltyLabel = /^Lean-checked proof; no novelty claim(?:\.|\s|$)/i;
const trustLabel = /^Trust model(?:[.:]|(?=\s|$))/i;
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

const markdown = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkRehype, { allowDangerousHtml: true });

/**
 * Command names whose backslash a model's malformed tool-call JSON can lose: a harness that parses `"\qquad"` leniently
 * drops the backslash (the owner's CH-55532 README, `[u,v]=u^{-1}v^{-1}uv,qquad`). Whole words, inside math only.
 */
const bareLatexCommand =
  /(?<![\\A-Za-z])(qquad|quad|frac|dfrac|tfrac|cdots?|ldots|langle|rangle|infty|mathbb|mathcal|mathrm|mathbf|operatorname|sqrt|varepsilon|leq|geq|neq|subseteq|supseteq|mapsto|forall|exists|otimes|oplus|setminus|emptyset)(?![A-Za-z])/u;
// Text and font arguments hold words, not commands: `\text{for all}` or `\mathtt{Nat.sqrt}` is not a lost command.
const latexTextCommand =
  /\\(?:text(?:rm|it|bf|sf|tt|up|sc|normal)?|math(?:rm|it|sf|tt)|mbox|hbox|operatorname\*?)\s*\{/gu;
/** The formula with each text argument (balanced braces) and `%` comment blanked to spaces, so tokens stay apart. */
function latexCommandsOnly(formula: string): string {
  const out = [...formula.replace(/(?<!\\)%.*$/gmu, (comment) => ' '.repeat(comment.length))];
  for (const match of formula.matchAll(latexTextCommand)) {
    let depth = 0;
    for (let at = match.index + match[0].length - 1; at < formula.length; at++) {
      if (formula[at] === '\\') {
        at++;
        continue;
      }
      if (formula[at] === '{') depth++;
      else if (formula[at] === '}' && --depth === 0) break;
      else if (depth) out[at] = ' ';
    }
  }
  return out.join('');
}
// A single-backslash command that starts a valid JSON escape is decoded instead: `\frac` and `\forall` → form feed,
// `\beta` and `\begin` → backspace, `\rho` and `\right` → carriage return, `\theta` and `\times` → tab. A form feed,
// a backspace or a lone CR has no other place in these documents. A tab does (indentation), so it counts only inside
// a formula and only before the rest of a `\t` command. A lost `\n…` (`\nu`, `\neq`) is a line feed and is not seen.
const lostEscape = /[\b\f]|\r(?!\n)/u;
const lostTabCommand =
  /\t(?:heta|au|imes|ilde|o(?![A-Za-z])|op(?![A-Za-z])|ext[a-z]*|riangle[a-z]*|frac|an(?![A-Za-z]))/u;

/**
 * Where a model-written Markdown document lost a LaTeX backslash, or null. The check stops publication; it never repairs
 * the text, which the digests and scope review bind. REPRODUCE.md is a placeholder the client replaces.
 */
export function latexBackslashLoss(
  documents: Readonly<Record<string, string>>
): { document: string; found: string } | null {
  for (const [document, source] of Object.entries(documents)) {
    if (!document.endsWith('.md') || document === 'REPRODUCE.md') continue;
    const control = lostEscape.exec(source);
    if (control)
      return { document, found: 'U+' + control[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') };
    const formulas: string[] = [];
    type Node = {
      type: string;
      lang?: string | null;
      value?: string;
      children?: Node[];
      position?: { start: { offset?: number }; end: { offset?: number } };
    };
    const visit = (node: Node) => {
      if (node.type === 'math' || (node.type === 'code' && node.lang === 'math')) formulas.push(node.value ?? '');
      else if (node.type === 'inlineMath') {
        // As readTree reads it: a single-dollar span that can be currency is text, not a formula.
        const start = node.position?.start.offset ?? 0;
        const end = node.position?.end.offset ?? 0;
        const raw = source.slice(start, end);
        const currency =
          /^\$(?!\$)/u.test(raw) &&
          (/^\$\s|\s\$$/u.test(raw) || /(?:^|[^\\])(?:\\\\)*\\\$$/u.test(raw) || /\d/u.test(source[end] ?? ''));
        // A leading LaTeX command such as \theta can itself have become the whitespace after "$".
        if (!currency || lostTabCommand.exec(raw)?.index === 1) formulas.push(node.value ?? '');
      }
      node.children?.forEach(visit);
    };
    visit(markdown.parse(source) as Node);
    for (const formula of formulas) {
      if (lostTabCommand.test(formula)) return { document, found: 'U+0009' };
      const bare = bareLatexCommand.exec(latexCommandsOnly(formula));
      if (bare) return { document, found: bare[1]! };
    }
  }
  return null;
}

// GitHub renders `$…$`, `$$` lines and ```math blocks. In Markdown `\(` and `\[` are escaped punctuation, so a
// formula between them shows as raw TeX in parentheses or brackets (CH-55532's PROOF.md: `\(n,m\ge3\)`).
const openInline = /(?<!\\)(?:\\\\)*\\\(/gu;
const closeInline = /(?<!\\)(?:\\\\)*\\\)/u;
const openDisplay = /(?<!\\)(?:\\\\)*\\\[/gu;
const closeDisplay = /(?<!\\)(?:\\\\)*\\\]/u;
// A delimited body is math when it holds a TeX command, a script, a relation, a plus or a line break, or when its
// letters stand alone, as variables do (`x`, `n,m`, `f(x)`, `A-B`). A run of letters is prose: an escaped `\(she/her\)`
// in a copyright credit, `\[sic\]` or a citation `\[1\]` shows as written. Unflagged: a bare `\(xy\)`.
const delimitedMath = (body: string) =>
  /\\[A-Za-z]|[\^_=<>+]|\n/u.test(body) || (/[A-Za-z]/u.test(body) && !/[A-Za-z]{2}/u.test(body));
const searchRecordHeading = /^Search record(?: \(verbatim\))?[.:]?$/iu;
const blankLine = /\r?\n[ \t>]*\r?\n/u;

type DelimiterNode = {
  type: string;
  depth?: number;
  value?: string;
  children?: DelimiterNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};
const nodeSpan = (node: DelimiterNode) => [node.position?.start.offset, node.position?.end.offset] as const;

/** As readTree reads it: a single-dollar span that can be currency is text. */
function currencySpan(source: string, start: number, end: number) {
  const raw = source.slice(start, end);
  return (
    /^\$(?!\$)/u.test(raw) &&
    (/^\$\s|\s\$$/u.test(raw) || /(?:^|[^\\])(?:\\\\)*\\\$$/u.test(raw) || /\d/u.test(source[end] ?? ''))
  );
}

/** The tree with currency dollars read as text: each such `$` pair is replaced by a plain letter and parsed again. */
function delimiterTree(source: string) {
  let text = source;
  for (let pass = 0; pass < 64; pass++) {
    const tree = markdown.parse(text) as DelimiterNode;
    const currency: [number, number][] = [];
    const find = (node: DelimiterNode) => {
      const [start, end] = nodeSpan(node);
      if (node.type === 'inlineMath' && start != null && end != null && currencySpan(text, start, end))
        currency.push([start, end]);
      node.children?.forEach(find);
    };
    find(tree);
    if (!currency.length) return tree;
    const units = text.split('');
    for (const [start, end] of currency) {
      units[start] = 'S';
      units[end - 1] = 'S';
    }
    text = units.join('');
  }
  return markdown.parse(text) as DelimiterNode;
}

/**
 * Where a model-written Markdown document puts a formula between `\(`…`\)` or `\[`…`\]`, which GitHub does not
 * render as math, or null. Code, code spans, existing math, link destinations and the record text of PRIOR_ART.md's
 * search record (the client rebuilds it from the supplied verbatim record; its footnotes are kept and read) are not
 * read. A pair stays within one Markdown block. Only fixed text is returned: the submit reply never quotes the draft.
 */
export function mathDelimiterUse(
  documents: Readonly<Record<string, string>>
): { document: string; delimiters: '\\( \\)' | '\\[ \\]' | '\\( \\) and \\[ \\]'; count: number } | null {
  for (const [document, source] of Object.entries(documents)) {
    if (!document.endsWith('.md') || document === 'REPRODUCE.md') continue;
    const masked: [number, number][] = [];
    const visit = (node: DelimiterNode) => {
      const [start, end] = nodeSpan(node);
      if (start == null || end == null) return node.children?.forEach(visit);
      if (
        ['code', 'inlineCode', 'math', 'inlineMath', 'html', 'definition', 'image', 'imageReference'].includes(
          node.type
        )
      ) {
        masked.push([start, end]);
        return;
      }
      if (node.type === 'link' || node.type === 'linkReference') {
        // The visible label is read; the destination and title are not.
        const children = (node.children ?? []).map(nodeSpan).filter(([a, b]) => a != null && b != null);
        if (!children.length) masked.push([start, end]);
        else {
          masked.push([start, children[0]![0]!]);
          masked.push([children.at(-1)![1]!, end]);
        }
      }
      node.children?.forEach(visit);
    };
    const tree = delimiterTree(source);
    visit(tree);
    const blocks = (tree.children ?? []).map(nodeSpan).filter(([a, b]) => a != null && b != null) as [number, number][];
    if (document === 'PRIOR_ART.md') {
      const children = tree.children ?? [];
      const headings = children.filter((node) => node.type === 'heading' && (node.depth ?? 9) <= 2);
      for (const [index, heading] of headings.entries()) {
        const label = (heading.children ?? []).map((child) => (child.type === 'text' ? child.value : '')).join('');
        if (!searchRecordHeading.test(label.trim())) continue;
        const from = nodeSpan(heading)[0] ?? 0;
        const to = (headings[index + 1] && nodeSpan(headings[index + 1]!)[0]) ?? source.length;
        // priorArtDraft keeps the section's footnote definitions in the published comparison.
        let at = from;
        for (const block of children) {
          const [start, end] = nodeSpan(block);
          if (block.type !== 'footnoteDefinition' || start == null || end == null || start < from || start >= to)
            continue;
          masked.push([at, start]);
          at = end;
        }
        masked.push([at, to]);
      }
    }
    // Offsets count UTF-16 code units; blank them in a code-unit copy, keeping line breaks.
    const units = source.split('');
    for (const [start, end] of masked)
      for (let at = start; at < end; at++) if (units[at] !== '\n' && units[at] !== '\r') units[at] = ' ';
    const text = units.join('');
    const kinds = new Set<string>();
    let count = 0;
    for (const [open, close, kind] of [
      [openInline, closeInline, '\\( \\)'],
      [openDisplay, closeDisplay, '\\[ \\]'],
    ] as const) {
      for (const opener of text.matchAll(open)) {
        const from = opener.index + opener[0].length;
        const block = blocks.find(([start, end]) => start <= from && from < end);
        if (!block) continue;
        const rest = text.slice(from, block[1]);
        const closer = close.exec(rest);
        if (!closer) continue;
        const body = rest.slice(0, closer.index + closer[0].length - 2);
        if (blankLine.test(body) || !delimitedMath(body)) continue;
        kinds.add(kind);
        count++;
      }
    }
    if (count)
      return {
        document,
        delimiters: kinds.size === 2 ? '\\( \\) and \\[ \\]' : kinds.has('\\( \\)') ? '\\( \\)' : '\\[ \\]',
        count,
      };
  }
  return null;
}

function readTree(source: string, document = 'README.md'): Root {
  const tree = markdown.parse(source);
  type Block = (typeof tree)['children'][number];
  const literals = new Set<number>();
  function inspect(node: Block | Extract<Block, { type: 'paragraph' }>['children'][number]): void {
    if ('children' in node) node.children.forEach(inspect);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start == null || end == null) return;
    if (node.type === 'math') {
      const raw = source.slice(start, end);
      // remark omits both fence lines from a closed block's value. An unclosed
      // fence keeps the last nonblank line, including a short or misnested closer.
      const bodyLines = node.value ? node.value.split(/\r\n?|\n/).length : 0;
      const linesAfterOpener = node.position!.end.line - node.position!.start.line;
      if (bodyLines >= linesAfterOpener || !/\n[ >\t]*\${2,}[ \t]*$/.test(raw) || node.meta)
        throw new PublicationDraftRule(
          'publish_display_fence',
          document + ' must close its display math on a separate line.',
          'Put each opening and closing `$$` on a line of its own.',
          document
        );
    }
    if (node.type !== 'inlineMath') return;
    const raw = source.slice(start, end);
    // A closing dollar after whitespace, an escape, or before a price digit can be currency.
    // Reparse ambiguous single dollars as literal text so links and HTML between them stay visible.
    if (
      /^\$(?!\$)/.test(raw) &&
      (/^\$\s|\s\$$/.test(raw) || /(?:^|[^\\])(?:\\\\)*\\\$$/.test(raw) || /\d/.test(source[end] ?? ''))
    ) {
      literals.add(start);
      literals.add(end - 1);
    }
  }
  tree.children.forEach(inspect);
  if (literals.size) {
    const fragments = [];
    const offsets = [...literals].sort((a, b) => a - b);
    let from = 0;
    for (const offset of offsets) {
      fragments.push(source.slice(from, offset), '&#36;');
      from = offset + 1;
    }
    fragments.push(source.slice(from));
    const rendered = markdown.runSync(markdown.parse(fragments.join('')));
    // Each encoded dollar occupies five characters instead of one. Restore
    // original offsets so the same parser can safely drive source edits.
    const starts = offsets.map((offset, i) => offset + i * 4);
    const original = (offset: number) => {
      let lo = 0,
        hi = starts.length;
      while (lo < hi) {
        const middle = (lo + hi) >>> 1;
        if (starts[middle]! < offset) lo = middle + 1;
        else hi = middle;
      }
      return lo > 0 && offset < starts[lo - 1]! + 5 ? offsets[lo - 1]! + 1 : offset - lo * 4;
    };
    function restore(node: Root | Root['children'][number] | ElementContent) {
      const { position } = node;
      if (position)
        node.position = {
          start: {
            ...position.start,
            ...(position.start.offset !== undefined && { offset: original(position.start.offset) }),
          },
          end: { ...position.end, ...(position.end.offset !== undefined && { offset: original(position.end.offset) }) },
        };
      if ('children' in node) node.children.forEach(restore);
    }
    restore(rendered);
    return rendered;
  }
  return markdown.runSync(tree);
}

function children(node: Root | Element, tag?: string): Element[] {
  const nodes: readonly Root['children'][number][] = node.children;
  return nodes.filter((child): child is Element => child.type === 'element' && (!tag || child.tagName === tag));
}

// GitHub keeps ASCII letters, digits and hyphens in the claim-box fragment.
export const checkedConclusionLink = '#coldharvest-what-lean-checks';
export const checkedConclusionAnchor = '<a name="' + checkedConclusionLink.slice(1) + '"></a>';

function anchorText(node: ElementContent, heading = false): string {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element' || (heading && node.properties.dataFootnoteRef)) return '';
  if (node.tagName === 'img') return String(node.properties.alt ?? '');
  return node.children.map((child) => anchorText(child, heading)).join('');
}

function normalizedFragment(fragment: string): string | null {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return null;
  }
}

// GitHub's plain view (?plain=1) addresses source lines, not rendered headings.
const plainLinePrefix = 'plain:';

function readmeFragment(href: string, fromReadme: boolean) {
  const index = href.indexOf('#');
  if (index < 0 || index === href.length - 1) return null;
  if (index === 0) return fromReadme ? href : null;
  if (href.startsWith('//') || /^[a-z][a-z\d+.-]*:/iu.test(href)) return null;
  const [encoded, query] = href.slice(0, index).split(/\?(.*)/su, 2) as [string, string | undefined];
  if (/\\|%2f|%5c/iu.test(encoded)) return null;
  try {
    const decoded = decodeURIComponent(encoded).replace(/^\//u, '');
    // In README itself, a query-only reference such as ?plain=1#L3 names README.
    if (posix.normalize(decoded) !== 'README.md' && !(fromReadme && encoded === '')) return null;
    const plain = query !== undefined && new URLSearchParams(query).getAll('plain').includes('1');
    return (plain ? plainLinePrefix : '') + href.slice(index);
  } catch {
    return null;
  }
}

function resolvesReadmeFragment(anchors: ReadonlySet<string>, fragment: string) {
  // A plain-view line number from an authored document refers to the author's own
  // draft. The client assembles README and later adds the checked statement, so no
  // line can be matched exactly; never resolve it as a rendered heading either.
  if (fragment.startsWith(plainLinePrefix)) return false;
  const normalized = normalizedFragment(fragment);
  return normalized !== null && anchors.has(normalized);
}

function inertFragmentLabel(value: string) {
  const leading = /^\s+/u.exec(value)?.[0] ?? '';
  return (
    Array.from(leading, (char) => '&#' + char.codePointAt(0) + ';').join('') +
    value
      .slice(leading.length)
      .split(/(\s+)/u)
      .map((token) => {
        if (/(?:https?:\/\/|www\.|@)/iu.test(token)) {
          // Entity-encoded punctuation alone can be autolinked by GFM after
          // decoding. Separate URL/email punctuation into inline nodes.
          return token
            .split(/([.:@]+)/u)
            .map((part, i) => {
              const encoded = Array.from(part, (char) => '&#' + char.codePointAt(0) + ';').join('');
              return i % 2 ? '*' + encoded + '*' : encoded;
            })
            .join('');
        }
        // Preserve the rendered label, including whitespace inside headings.
        return token.replace(/[!-/:-@\[-`{-~\r\n\t]/gu, (char) => '&#' + char.codePointAt(0) + ';');
      })
      .join('')
  );
}

function danglingLinkLabel(node: Element, source: string, document: string) {
  let text = '';
  let result = '';
  const flush = () => {
    result += inertFragmentLabel(text);
    text = '';
  };
  function collect(child: ElementContent) {
    if (child.type === 'text') {
      text += child.value;
      return;
    }
    // Raw tags (e.g. sup, del) cannot be discarded without changing meaning.
    // Reject before the splice, as the final document validator would.
    if (child.type === 'raw') throw new Error(document + ' must use Markdown links without raw HTML.');
    if (child.type !== 'element') return;
    if (child.tagName === 'br') {
      text += ' ';
      return;
    }
    if (
      child.properties.dataFootnoteRef &&
      child.position?.start.offset !== undefined &&
      child.position.end.offset !== undefined
    ) {
      flush();
      result += source.slice(child.position.start.offset, child.position.end.offset);
      return;
    }
    if (child.tagName === 'del') {
      // Preserve struck text AND any original footnote references inside it.
      // Flattening the children invents both mathematical digits and slugs.
      flush();
      result += '~~';
      child.children.forEach(collect);
      flush();
      result += '~~';
      return;
    }
    if (child.tagName === 'img') text += String(child.properties.alt ?? '');
    else child.children.forEach(collect);
  }
  node.children.forEach(collect);
  flush();
  return result;
}

// GFM finds literal autolinks in merged text, after character references and
// escapes are decoded. Only an inline node keeps a label from joining a neighbor.
const autolinkJoinable = /[\p{L}\p{M}\p{N}._+\-@:/]/u;
const labelUnit = /^(?:&#(\d+);|[^*~[\]&])/su;

function decodedUnit(unit: string) {
  const reference = /^&#(\d+);$/u.exec(unit);
  return reference ? String.fromCodePoint(Number(reference[1])) : unit;
}

/** Wrap an edge of a removed link's label in emphasis when the joined text could
 * form or extend a GFM autolink. A punctuation edge keeps the adjacent label
 * character so the delimiters stay flanking. */
function separatedLabel(label: string, before: string, after: string) {
  const units: string[] = [];
  const reference = /&#\d+;/uy;
  for (let index = 0; index < label.length; ) {
    reference.lastIndex = index;
    const unit = reference.exec(label)?.[0] ?? String.fromCodePoint(label.codePointAt(index)!);
    units.push(unit);
    index += unit.length;
  }
  const joinable = (unit: string | undefined) =>
    unit !== undefined && labelUnit.test(unit) && autolinkJoinable.test(decodedUnit(unit));
  const plain = (unit: string | undefined) => unit !== undefined && /^[\p{L}\p{M}\p{N}]$/u.test(unit);
  const run = (list: readonly string[]) => {
    const found: string[] = [];
    for (const unit of list) {
      if (!joinable(unit)) break;
      found.push(decodedUnit(unit));
    }
    return found.join('');
  };
  const links = /@|www\.|:\/\//iu;
  const lead = run(units);
  const tail = run([...units].reverse())
    .split('')
    .reverse()
    .join('');
  let first = 0;
  let last = units.length;
  if (before && lead && links.test(before + lead)) first = plain(units[0]) || !plain(units[1]) ? 1 : 2;
  if (after && tail && links.test(tail + after))
    last = plain(units.at(-1)) || !plain(units.at(-2)) ? units.length - 1 : units.length - 2;
  if (first === 0 && last === units.length) return label;
  const wrap = (part: string[]) => (part.length ? '*' + part.join('') + '*' : '');
  if (first >= last) return wrap(units);
  return wrap(units.slice(0, first)) + units.slice(first, last).join('') + wrap(units.slice(last));
}

function visibleDocumentText(node: Root | ElementContent): string {
  const text = (child: Root | ElementContent): string => {
    if (child.type === 'text') return child.value;
    if (child.type === 'element' && child.tagName === 'img') return String(child.properties.alt ?? '');
    if (child.type === 'element' && child.tagName === 'br') return ' ';
    return 'children' in child ? (child.children as ElementContent[]).map(text).join('') : '';
  };
  // Markdown drops trailing spaces at a line ending once a label becomes plain text.
  return text(node).replace(/\s+/gu, ' ').trim();
}

/** Each link's target and its span in the text visibleDocumentText compares, so a
 * surviving link is identified by where it is, not only by its target. */
function documentLinks(tree: Root, removed?: ReadonlySet<Element>): string[] {
  let raw = '';
  const spans: { start: number; end: number; href: string }[] = [];
  const walk = (node: Root | ElementContent) => {
    if (node.type === 'text') raw += node.value;
    else if (node.type === 'element' && node.tagName === 'img') raw += String(node.properties.alt ?? '');
    else if (node.type === 'element' && node.tagName === 'br') raw += ' ';
    else if ('children' in node) {
      const start = raw.length;
      for (const child of node.children as ElementContent[]) walk(child);
      if (node.type === 'element' && node.tagName === 'a' && !removed?.has(node))
        spans.push({ start, end: raw.length, href: String(node.properties.href) });
    }
  };
  walk(tree);
  // Map raw offsets to the collapsed, trimmed text: a whitespace run counts once.
  const collapsed: number[] = [];
  let length = 0;
  let space = false;
  let began = false;
  for (let index = 0; index < raw.length; index++) {
    collapsed.push(length);
    if (/\s/u.test(raw[index]!)) {
      if (began && !space) length++;
      space = true;
    } else {
      length++;
      space = false;
      began = true;
    }
  }
  collapsed.push(length);
  return spans.map(({ start, end, href }) => collapsed[start] + ':' + collapsed[end] + ':' + href);
}

function collectReadmeAnchors(anchorTree: Root) {
  const headings = new GitHubSlugger();
  const anchors = new Set([checkedConclusionLink]);
  function collectAnchors(parent: Root | Element) {
    for (const node of children(parent)) {
      const candidate =
        typeof node.properties.id === 'string'
          ? '#' + node.properties.id
          : /^h[1-6]$/u.test(node.tagName)
            ? '#' + headings.slug(anchorText(node, true).trim())
            : null;
      if (candidate) {
        const normalized = normalizedFragment(candidate);
        if (normalized) anchors.add(normalized);
      }
      collectAnchors(node);
    }
  }
  collectAnchors(anchorTree);
  return anchors;
}

export function publicationReadmeAnchors(source: string) {
  return collectReadmeAnchors(readTree(source));
}

/** Resolve fragments after the client assembles README. Companion documents
 * may refer to that same README through normalized package-relative paths. */
export function withoutDanglingReadmeLinks(
  source: string,
  readmeAnchors?: ReadonlySet<string>,
  document = 'README.md'
): string {
  const tree = readTree(source, document);
  const anchors = readmeAnchors ?? collectReadmeAnchors(tree);
  const missing: Element[] = [];
  function collectMissing(parent: Root | Element) {
    for (const node of children(parent)) {
      if (node.tagName === 'a' && node.position) {
        const fragment = readmeFragment(String(node.properties.href ?? ''), readmeAnchors === undefined);
        if (fragment && !resolvesReadmeFragment(anchors, fragment)) missing.push(node);
      }
      collectMissing(node);
    }
  }
  collectMissing(tree);
  return missing.length ? removeLinks(source, tree, missing, document) : source;
}

function removeLinks(source: string, tree: Root, missing: readonly Element[], document: string) {
  const original = source;
  for (const node of [...missing].sort((a, b) => b.position!.start.offset! - a.position!.start.offset!)) {
    const start = node.position!.start.offset!;
    const end = node.position!.end.offset!;
    // The adjacent runs of characters GFM could join into one literal autolink.
    const before = /[\p{L}\p{M}\p{N}._+\-@:/]*$/u.exec(original.slice(Math.max(0, start - 256), start))![0];
    const after = /^[\p{L}\p{M}\p{N}._+\-@:/]*/u.exec(original.slice(end, end + 256))![0];
    const plain = danglingLinkLabel(node, original, document);
    let label = separatedLabel(plain, before, after);
    if (label !== plain) {
      // Keep the emphasis only where its delimiters parse in this context.
      const pre = original.slice(Math.max(0, start - before.length - 1), start);
      const post = original.slice(end, end + after.length + 1);
      if (
        visibleDocumentText(readTree(pre + label + post, document)) !==
        visibleDocumentText(readTree(pre + plain + post, document))
      )
        label = plain;
    }
    source = source.slice(0, start) + label + source.slice(end);
  }
  // The removal keeps each label's visible text and adds, moves or retargets no link:
  // every surviving link keeps its target and its place in the text. A label that GFM
  // would still join to an adjacent autolink stops here, as the package validator would.
  // An adjacent literal URL may lose its automatic link.
  const result = readTree(source, document);
  const kept = documentLinks(tree, new Set(missing));
  if (
    documentLinks(result).some((href) => {
      const index = kept.indexOf(href);
      if (index < 0) return true;
      kept.splice(index, 1);
      return false;
    }) ||
    visibleDocumentText(result) !== visibleDocumentText(tree)
  )
    throw new Error(document + ' cannot remove a link to a missing section without changing adjacent text or links.');
  return source;
}

function stripAuthorAnchors(source: string): string {
  const tree = markdown.parse(source);
  type Block = (typeof tree)['children'][number];
  const edits: { start: number; end: number; replacement: string }[] = [];
  let strippedOpening = false;
  function walk(node: Block | Extract<Block, { type: 'paragraph' }>['children'][number]) {
    if (node.type === 'html') {
      const replacement = node.value.replace(/<a(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>|<\/a\s*>/giu, (tag) => {
        if (tag.startsWith('</')) {
          if (!strippedOpening) return tag;
          strippedOpening = false;
          return '';
        }
        const element = parseFragment(tag).childNodes[0];
        strippedOpening =
          !!element && 'attrs' in element && element.attrs.some(({ name }) => name === 'id' || name === 'name');
        return strippedOpening ? '' : tag;
      });
      if (replacement !== node.value)
        edits.push({ start: node.position!.start.offset!, end: node.position!.end.offset!, replacement });
    }
    if ('children' in node) node.children.forEach(walk);
  }
  tree.children.forEach(walk);
  for (const { start, end, replacement } of edits.reverse())
    source = source.slice(0, start) + replacement + source.slice(end);
  return source;
}

function leanCode(node: Element): Element | undefined {
  if (node.tagName !== 'pre') return undefined;
  const code = children(node, 'code')[0];
  const classes = code?.properties.className;
  return Array.isArray(classes) && classes.some((name) => /^language-lean4?$/i.test(String(name))) ? code : undefined;
}

/** Render the client-owned section from the checked evidence. */
export function publicationStatementSection(proof: PublicationProof): string {
  return (
    '## Checked Lean statement\n\n' +
    leanSourceBlock(proof.readableStatement ?? proof.statement) +
    '\n\n' +
    expandedStatementLink(
      expandedStatementFile,
      proof.statement,
      proof.instancePlaceholders ? 'placeholders' : 'expanded'
    )
  );
}

export function withCheckedStatement(readme: string, proof: PublicationProof): string {
  return withoutAuthoredLean(readme, true).trimEnd() + '\n\n' + publicationStatementSection(proof) + '\n';
}

// Older drafts could put their own Lean quotation in a list or blockquote.
function withoutAuthoredLean(readme: string, removeLegacyHeading = false): string {
  const tree = markdown.parse(readme);
  const ranges: [number, number][] = [];
  function collect(
    node:
      | (typeof tree)['children'][number]
      | Extract<(typeof tree)['children'][number], { type: 'paragraph' }>['children'][number]
  ): void {
    const reservedHeading =
      node.type === 'heading' &&
      node.depth > 1 &&
      node.children.length === 1 &&
      node.children[0]?.type === 'text' &&
      node.children[0].value.trim().toLowerCase() === 'checked lean statement';
    if (
      (removeLegacyHeading && reservedHeading) ||
      (node.type === 'code' && /^(?:lean|lean4)$/iu.test(node.lang ?? ''))
    ) {
      ranges.push([node.position!.start.offset!, node.position!.end.offset!]);
    } else if ('children' in node) node.children.forEach(collect);
  }
  tree.children.forEach(collect);
  let body = readme;
  for (const [start, end] of ranges.reverse()) body = body.slice(0, start) + body.slice(end);
  return body;
}

function visibleText(node: ElementContent, preserveBreaks = false): string {
  if (node.type === 'text') return preserveBreaks ? node.value.replace(/[\r\n]+/g, ' ') : node.value;
  if (node.type !== 'element' || ['del', 'img', 'pre'].includes(node.tagName)) return '';
  if (node.tagName === 'br') return preserveBreaks ? '\n' : ' ';
  if (node.properties.dataFootnoteRef || node.properties.dataFootnoteBackref !== undefined) return '';
  return node.children.map((child) => visibleText(child, preserveBreaks)).join('');
}

interface Table {
  header: string[];
  rows: string[][];
}

function readTable(table: Element): Table {
  const rowValues = (row: Element) => children(row).map((cell) => visibleText(cell).trim());
  const header = children(table, 'thead').flatMap((section) => children(section, 'tr').map(rowValues))[0] ?? [];
  const rows = children(table, 'tbody').flatMap((section) => children(section, 'tr').map(rowValues));
  return { header, rows };
}

const declarationHeader = /^Lean\s+declarations?(?:\s+in\s+(.+))?$/i;
const statusHeader = /^(?:proof\s+)?status$/i;

function verifyDeclaration(value: string, names: ReadonlySet<string>, namespace?: string): void {
  if (
    value.split(/,(?![^«»]*»)/u).some((part) => {
      const shown = part.trim();
      return !names.has(namespace && !shown.startsWith(namespace + '.') ? namespace + '.' + shown : shown);
    })
  )
    throw new Error('README.md status table references a declaration outside the verified inventory.');
}

function verifyStatusTable(tables: readonly Table[], declarations: readonly string[]): void {
  const names = new Set(declarations);
  const statuses = tables.flatMap((table) => {
    const headers = table.header;
    const statement = headers.findIndex((name) => /^statement$/i.test(name));
    const status = headers.findIndex((name) => statusHeader.test(name));
    const declaration = headers.findIndex((name) => declarationHeader.test(name));
    if (status < 0) {
      for (const [column, name] of headers.entries()) {
        const match = declarationHeader.exec(name);
        if (!match) continue;
        for (const row of table.rows) {
          const value = row[column] ?? '';
          if (value === '—' && !row.some((cell) => /^Formalized\b/i.test(cell))) continue;
          verifyDeclaration(value, names, match[1]);
        }
      }
      return [];
    }
    if (declaration < 0) {
      if (
        table.rows.some((row) =>
          row.some((value, index) => statusHeader.test(headers[index] ?? '') && /^formalized\b/i.test(normalize(value)))
        )
      ) {
        throw new Error('README.md must name a Lean declaration for every formalized status row.');
      }
      return [];
    }
    if (statement < 0) throw new Error('README.md must contain one Statement / Status / Lean declaration table.');
    if (
      headers.filter((name) => /^statement$/i.test(name)).length !== 1 ||
      headers.filter((name) => statusHeader.test(name)).length !== 1 ||
      headers.filter((name) => declarationHeader.test(name)).length !== 1
    )
      throw new Error('README.md status table repeats a required column.');
    const namespace = declarationHeader.exec(headers[declaration] ?? '')?.[1];
    return [{ table, statement, status, declaration, namespace }];
  });
  const inventory = statuses[0];
  if (statuses.length !== 1 || !inventory) {
    throw new Error('README.md must contain one Statement / Status / Lean declaration table.');
  }
  let formalized = false;
  for (const row of inventory.table.rows) {
    const values = row;
    const statement = values[inventory.statement];
    const status = values[inventory.status];
    const declaration = values[inventory.declaration];
    const isFormalized =
      status === 'Formalized' ||
      status === 'Formalized negative control' ||
      status === 'Formalized under cited hypothesis';
    const isInformal = /^Informal proof only(?:\s+\(.+\))?$/.test(status ?? '');
    if (
      !statement ||
      !declaration ||
      !(isFormalized || isInformal || status === 'Published theorem (cited)' || status === 'Not addressed')
    ) {
      throw new Error('README.md contains an invalid statement status row.');
    }
    if (isFormalized) formalized = true;
    if (!isFormalized && declaration === '—') continue;
    verifyDeclaration(declaration, names, inventory.namespace);
  }
  if (!formalized) throw new Error('README.md must identify a formalized statement.');
}

function verifyPins(tables: readonly Table[], proof: PublicationProof): void {
  const toolchains = tables.flatMap((table) => {
    const headers = table.header.map(normalize);
    const component = headers.findIndex((head) => /^Component$/i.test(head));
    const pin = headers.findIndex((head) => /^(?:Pin|Pinned version or revision)$/i.test(head));
    if (component < 0 || pin < 0) return [];
    if (
      headers.filter((name) => /^Component$/i.test(name)).length !== 1 ||
      headers.filter((name) => /^(?:Pin|Pinned version or revision)$/i.test(name)).length !== 1
    ) {
      throw new Error('README.md toolchain table repeats a required column.');
    }
    return [{ table, component, pin }];
  });
  const toolchain = toolchains[0];
  if (toolchains.length !== 1 || !toolchain) {
    throw new Error('README.md must list the pinned component versions in a toolchain table.');
  }
  const rows = toolchain.table.rows;
  const leanVersions = /^\d/.test(proof.leanVersion)
    ? [proof.leanVersion, `v${proof.leanVersion}`]
    : [proof.leanVersion];
  const leanPins = leanVersions.flatMap((version) =>
    proof.leanRevision ? [version, `${version}, ${proof.leanRevision}`] : [version]
  );
  const mathlibPins = proof.mathlibRelease
    ? [proof.mathlibRevision, `${proof.mathlibRelease}, ${proof.mathlibRevision}`]
    : [proof.mathlibRevision];
  for (const [component, expected] of [
    ['Lean', leanPins],
    ['Mathlib', mathlibPins],
  ] as const) {
    const entries = rows.filter(
      (row) => normalize(row[toolchain.component] ?? '').toLowerCase() === component.toLowerCase()
    );
    const pin = normalize(entries[0]?.[toolchain.pin] ?? '');
    if (!pin || entries.length !== 1 || !expected.includes(pin)) {
      throw new Error(`README.md must give the exact pinned ${component} identifier in its toolchain table.`);
    }
  }
}

const alertMarker = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+|$)/i;
function calloutText(quote: Element): string {
  return normalize(visibleText(quote)).replace(alertMarker, '');
}

function paragraphs(block: Element, conflictScan = false): string[] {
  if (['p', 'li', 'td', 'th'].includes(block.tagName) || (conflictScan && /^h[1-6]$/.test(block.tagName))) {
    const nested = children(block).filter((child) => ['p', 'ul', 'ol', 'blockquote'].includes(child.tagName));
    const rendered = block.children
      .map((node) => (node.type === 'element' && nested.includes(node) ? '\n' : visibleText(node, true)))
      .join('');
    const lines = rendered.split('\n').map((value, index) => {
      let line = normalize(value);
      if (index === 0 && conflictScan && block.tagName === 'p')
        line = line.replace(/^On statement correspondence ?:/iu, 'On correspondence:');
      return line.replace(alertMarker, '').replace(trustLabel, '').trim();
    });
    return [...lines.filter(Boolean), ...nested.flatMap((child) => paragraphs(child, conflictScan))];
  }
  return children(block).flatMap((child) => paragraphs(child, conflictScan));
}

function verifyTrust(blocks: readonly Element[], usesNativeDecide: boolean): void {
  const quoted = new Set(
    blocks.filter((block) => block.tagName === 'blockquote' && trustLabel.test(calloutText(block)))
  );
  let depth: number | undefined;
  for (const block of blocks) {
    if (/^h[1-6]$/.test(block.tagName)) {
      const level = Number(block.tagName[1]);
      if (/^trust model$/i.test(normalize(visibleText(block)))) depth = level;
      else if (depth !== undefined && level <= depth) depth = undefined;
    } else if (depth !== undefined) {
      if (block.tagName === 'blockquote') quoted.add(block);
    }
  }
  const calloutFacts = [...quoted].map((quote) => paragraphs(quote));
  const expected = nativeFact(usesNativeDecide);
  const complete = calloutFacts.some((facts) => facts.includes(correspondenceFact) && facts.includes(expected));
  // Embedded prose references have been removed from the conflict scan; check every remaining label.
  const labels = /\b(Statement correspondence|Native evaluation\s*\(native_decide\))\s*:\s*/gi;
  const conflicts = blocks
    .flatMap((block) => paragraphs(block, true))
    .some((line) => {
      for (const field of line.matchAll(labels)) {
        const fact = /^Statement/i.test(field[0]) ? correspondenceFact : expected;
        const value = fact.slice(fact.indexOf(':') + 1).trim();
        const suffix = line.slice(field.index + field[0].length);
        if (!suffix.startsWith(value)) return true;
      }
      return false;
    });
  if (!complete) throw new Error('README.md must disclose the trust model and any use of native_decide.');
  if (conflicts)
    throw new Error(
      'README.md contains a trust-model or native_decide field that disagrees with the checked evidence.'
    );
}

function hasLabel(node: ElementContent): boolean {
  if (node.type === 'text') return Boolean(node.value.trim());
  if (node.type !== 'element' || node.tagName === 'del') return false;
  return node.tagName === 'img' || node.children.some(hasLabel);
}

function verifyLink(node: Element, paths: ReadonlySet<string>, active: boolean, document = 'README.md'): boolean {
  const image = node.tagName === 'img';
  const link = String((image ? node.properties.src : node.properties.href) ?? '');
  if (/^https?:\/\//i.test(link) || (!image && (/^mailto:/i.test(link) || link.startsWith('#')))) return false;
  // An authority or scheme makes this an external URI regardless of its dot segments.
  if (link.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(link)) {
    throw new Error(document + ' links outside the staged package or to a missing file using an unsupported URI.');
  }
  const encodedPath = link.split(/[?#]/, 1)[0] ?? '';
  if (/\\|%2f|%5c/i.test(encodedPath)) throw new Error(document + ' contains a malformed package-relative link.');
  let path: string;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    throw new Error(document + ' contains a malformed package-relative link.');
  }
  if (link.startsWith('/')) path = path.slice(1);
  const target = posix.normalize(path).replace(/\/$/, '');
  const file = !/(?:\/|\/\.|\/\.\.)$/.test(path) && paths.has(target);
  const directory = !image && (target === '.' || [...paths].some((entry) => entry.startsWith(target + '/')));
  if (!file && !directory)
    throw new Error(document + ' links to a file outside the staged package or to a missing file.');
  return file && !image && active && hasLabel(node) && target === 'REPRODUCE.md';
}

export function literalPublicationCredit(readme: string, copyright: string, literal: string): string {
  // Keep the required credit readable even when a valid account name looks like a GFM autolink.
  const tree = markdown.runSync(markdown.parse(readme));
  for (const paragraph of children(tree, 'p').reverse()) {
    if (visibleText(paragraph).trim() !== copyright) continue;
    const from = paragraph.position?.start.offset,
      to = paragraph.position?.end.offset;
    if (from !== undefined && to !== undefined) readme = readme.slice(0, from) + literal + readme.slice(to);
  }
  return readme;
}

export function publicationHeadingText(readme: string): string {
  const first = children(readTree(readme))[0];
  if (first?.tagName !== 'h1') throw new Error('README.md must start with the problem title.');
  return normalize(visibleText(first));
}

export function publicationOpening(readme: string, opening: string, fallbackTitle?: string): string {
  // Use positions in the original Markdown. The validation parser may re-encode ambiguous math.
  const heading = markdown
    .parse(readme)
    .children.find((node) => node.type !== 'definition' && node.type !== 'footnoteDefinition');
  const offset = heading?.position?.end.offset;
  if (heading?.type !== 'heading' || heading.depth !== 1 || offset === undefined) {
    if (fallbackTitle) return '# ' + fallbackTitle + '\n\n' + opening + '\n\n' + readme;
    throw new Error('README.md must start with the problem title.');
  }
  return readme.slice(0, offset) + '\n\n' + opening + '\n\n' + readme.slice(offset).replace(/^(?:[ \t]*\r?\n)+/u, '');
}

export function publicationRunUrl(number?: number) {
  return number && Number.isSafeInteger(number) && number > 0 ? RELEASE_ORIGIN + '/run/' + number : null;
}

/** Select whole author paragraphs by their original offsets. Only a short, literal sentence can be
 * quoted in an email. Never flatten a linked claim, concatenate lines or trim away qualifications. */
function publicationQuote(source: string, bold: boolean) {
  const first = markdown.parse(source).children[0];
  if (first?.type !== 'paragraph') return;
  const node = bold ? first.children[0] : first;
  if (!node || (node.type !== 'strong' && node.type !== 'paragraph')) return;
  const start = node.children[0]?.position?.start.offset;
  const end = node.children.at(-1)?.position?.end.offset;
  if (
    start === undefined ||
    end === undefined ||
    // Definitions elsewhere in the manuscript can turn bracketed text into a link or footnote.
    node.children.some((child) => (child.type === 'text' ? /[[\]]/u.test(child.value) : child.type !== 'inlineMath'))
  )
    return;
  const text = source.slice(start, end);
  if (
    text.length > 420 ||
    !readablePublicationText(text) ||
    /[\r\n\t@“”]|:\/\/|\bwww\.|\b(?:we|our|my|us|you|your)\b/iu.test(text) ||
    /\bI\b/u.test(text) ||
    /(?<!\b\p{L})[.!?]\s+\p{Lu}/u.test(text) ||
    /^(?:Dear|From|Subject|To|Cc|Bcc|Reply-To)\b/iu.test(text) ||
    !/[.!?]$/u.test(text)
  )
    return;
  return text;
}

export function publicationAnswer(draft: ReturnType<typeof announcementDraft>) {
  // Never promote a historical unapproved claim box or proposed title to an outreach quote.
  return draft.claim || draft.proposal ? undefined : publicationQuote(draft.intro, true);
}

/** Keep the authored comparison intact. The client renders the search record from the selected
 * reports, even when a saved draft put it first or the author escaped its punctuation. */
export function priorArtDraft(source: string, headline?: string) {
  const blocks = markdown.parse(source).children;
  const headings = blocks.filter((node) => node.type === 'heading' && node.depth <= 2);
  const parts: string[] = [];
  let comparison: string | undefined;
  let start = 0;
  for (const [index, heading] of headings.entries()) {
    if (heading.type !== 'heading') continue;
    const label = heading.children
      .map((child) => (child.type === 'text' ? child.value : ''))
      .join('')
      .trim();
    const isComparison = /^Comparison with the checked claim[.:]?$/iu.test(label);
    const record = /^Search record(?: \(verbatim\))?[.:]?$/iu.test(label);
    if (!record && !isComparison && !(index === 0 && heading.depth === 1)) continue;
    const before = source.slice(start, heading.position!.start.offset!).trim();
    if (before) parts.push(before);
    start = heading.position!.end.offset!;
    if (record || isComparison) {
      const end = headings[index + 1]?.position?.start.offset ?? source.length;
      const body = source.slice(start, end).trim();
      if (isComparison && !comparison) comparison = body;
      else if (record) {
        // End-of-document definitions belong to the whole manuscript, even under a retired heading.
        for (const block of blocks) {
          if (block.type !== 'definition' && block.type !== 'footnoteDefinition') continue;
          const offset = block.position!.start.offset!;
          if (offset >= start && offset < end) parts.push(source.slice(offset, block.position!.end.offset!));
        }
      } else if (body) parts.push(body);
      start = end;
    }
  }
  const tail = source.slice(start).trim();
  if (tail) parts.push(tail);
  // Some older drafts included the complete record as a standalone block with no heading.
  const withoutRecord = (part: string) => {
    if (part === headline) return '';
    if (headline && part.startsWith(headline + '\n\n')) return part.slice(headline.length + 2);
    if (headline && part.endsWith('\n\n' + headline)) return part.slice(0, -headline.length - 2);
    return part;
  };
  if (comparison) comparison = withoutRecord(comparison);
  return {
    body: [comparison, ...parts.map(withoutRecord)].filter(Boolean).join('\n\n'),
    summary: comparison && publicationQuote(comparison, false),
  };
}

export function publicationCitationKey(link: string): string {
  // Compare the same HTTP resource after the Markdown renderer's URI encoding. Fragments identify passages within it.
  // Markdown percent-escapes the IPv6 host delimiters. Restore only a complete IPv6
  // authority, leaving brackets, escapes, and separators in the resource path alone.
  const url = new URL(link.replace(/^(https?:\/\/)%5b([0-9a-f:.]+)%5d(?=[:/?#]|$)/iu, '$1[$2]'));
  // Hash routes identify documents and revisions. Ordinary section anchors identify locations in one source.
  const paperAnchor =
    (url.origin === 'https://arxiv.org' || url.origin === 'https://www.arxiv.org') &&
    /^\/html\/(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v[1-9]\d*)?\/?$/iu.test(url.pathname) &&
    /^#[a-z][a-z\d.:_-]*$/iu.test(url.hash);
  if (paperAnchor || /^#(?:L[1-9]\d*(?:-L[1-9]\d*)?|section[-.]?\d+(?:[-.]\d+)*|page=\d+)$/iu.test(url.hash))
    url.hash = '';
  return normalizeUri(url.href).replace(/%[0-9a-f]{2}/giu, (escape) => escape.toUpperCase());
}

function validateCitation(node: Element, citations: ReadonlySet<string>, document: string) {
  const link = String((node.tagName === 'img' ? node.properties.src : node.properties.href) ?? '');
  if (/^mailto:/i.test(link)) throw new Error(document + ' contains a citation outside the recorded source URLs.');
  if (!/^https?:\/\//i.test(link)) return;
  if (!citations.has(publicationCitationKey(link)))
    throw new Error(document + ' contains a citation outside the recorded source URLs.');
}

export function validatePublicationDocumentLinks(
  source: string,
  paths: ReadonlySet<string>,
  document: string,
  citations?: ReadonlySet<string>
): void {
  function inspect(node: Root['children'][number]): void {
    if (node.type === 'raw') throw new Error(document + ' must use Markdown links without raw HTML.');
    if (node.type !== 'element') return;
    if (node.tagName === 'img' || node.tagName === 'a') {
      verifyLink(node, paths, true, document);
      if (citations) validateCitation(node, citations, document);
    }
    node.children.forEach(inspect);
  }
  readTree(source, document).children.forEach(inspect);
}

export function verifyPublicationMarkdown(documents: Readonly<Record<string, string>>, copyright: string): void {
  // Use the delivery parser for display fences in every retained manuscript, including the proof.
  for (const [name, text] of Object.entries(documents)) {
    if (name.endsWith('.md') && name !== 'README.md' && name !== 'REPRODUCE.md') readTree(text, name);
  }
  if (
    !children(readTree(documents['README.md']!), 'p').some((paragraph) => visibleText(paragraph).trim() === copyright)
  )
    throw new PublicationDraftRule(
      'publish_copyright',
      'The README must include the copyright line for the authenticated GitHub account.',
      'End the README with the exact supplied copyright as a standalone paragraph. Escape Markdown punctuation so it renders unchanged.'
    );
}

export function publicationTitle(
  readme: string,
  proof: PublicationProof,
  noveltyDate: string,
  paths: ReadonlySet<string>,
  citations?: ReadonlySet<string>,
  authoredReadme?: string
): string {
  const tree = readTree(readme);
  const blocks = children(tree);
  const tables: Table[] = [];
  const leanBlocks: string[] = [];
  let headingCount = 0;
  let guide = false;
  function inspect(node: Root['children'][number], active: boolean): void {
    if (node.type === 'raw') throw new Error('README.md must express its claims in Markdown without raw HTML.');
    if (node.type !== 'element') return;
    if (node.tagName === 'h1') headingCount++;
    if (node.tagName === 'table') tables.push(readTable(node));
    const code = leanCode(node);
    if (code) leanBlocks.push(visibleText(code).replaceAll('\r\n', '\n').replace(/\n$/, ''));
    if (node.tagName === 'a' || node.tagName === 'img') {
      if (verifyLink(node, paths, active)) guide = true;
      if (citations) validateCitation(node, citations, 'README.md');
    }
    for (const child of node.children) inspect(child, active && node.tagName !== 'del');
  }
  let anchors = 0;
  for (const [index, node] of blocks.entries()) {
    const next = blocks[index + 1];
    if (
      authoredReadme !== undefined &&
      node.tagName === 'p' &&
      node.children.length === 2 &&
      node.children.every((child) => child.type === 'raw') &&
      node.children.map((child) => (child.type === 'raw' ? child.value : '')).join('') === checkedConclusionAnchor &&
      next?.type === 'element' &&
      next.tagName === 'h3' &&
      visibleText(next) === 'What Lean checks' &&
      ++anchors === 1
    )
      continue;
    inspect(node, true);
  }
  for (const node of tree.children) if (node.type === 'raw') inspect(node, true);
  const first = blocks[0];
  const title = first?.tagName === 'h1' ? normalize(visibleText(first)) : '';
  if (!title) throw new Error('README.md must start with the problem title.');
  if (authoredReadme !== undefined) {
    if (headingCount !== 1) throw new Error('The publication README must contain exactly one top-level heading.');
    if (anchors !== 1) throw new Error('The publication README must contain the checked conclusion anchor.');
    const headings = blocks.filter((node) => node.tagName === 'h2').map((node) => visibleText(node));
    if (headings.length !== announcementSections.length || headings.some((h, i) => h !== announcementSections[i]))
      throw new Error('Missing or misplaced publication README section.');
    const expected = (proof.readableStatement ?? proof.statement).replaceAll('\r\n', '\n').trimEnd();
    if (
      leanBlocks.length !== 1 ||
      leanBlocks[0] !== expected ||
      !readme.includes(
        expandedStatementLink(
          expandedStatementFile,
          proof.statement,
          proof.instancePlaceholders ? 'placeholders' : 'expanded'
        )
      )
    )
      throw new Error('README.md must quote the exact checked Lean statement.');
    verifyPins(tables, proof);
    verifyStatusTable(tables, proof.declarations);
    if (!guide) throw new Error('README.md must link to REPRODUCE.md.');
    return title;
  }
  const statement = (proof.readableStatement ?? proof.statement).replaceAll('\r\n', '\n').trimEnd();
  if (!readme.includes(publicationStatementSection(proof)) || !statement.trim() || !leanBlocks.includes(statement))
    throw new Error('README.md must quote the exact checked Lean statement.');
  const callouts = blocks.filter((block) => block.tagName === 'blockquote');
  const day = new Date(`${noveltyDate}T00:00:00.000Z`);
  const readableDate = isNaN(day.getTime())
    ? ''
    : new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }).format(day);
  // This callout records only the search date. The model describes its
  // verdict and limitations separately in PRIOR_ART.md.
  const noveltyQuotes = callouts.filter((quote) => noveltyLabel.test(calloutText(quote)));
  const permittedDates = new Set(
    [noveltyDate, readableDate].flatMap((date) => ['Novelty check date: ' + date, 'The novelty search ran on ' + date])
  );
  const dateMarkup = (node: ElementContent): boolean =>
    node.type === 'text' ||
    (node.type === 'element' &&
      ['p', 'strong', 'em', 'code', 'br', 'a'].includes(node.tagName) &&
      node.children.every(dateMarkup));
  const validCallout = (quote: Element): boolean => {
    const body = calloutText(quote).replace(noveltyLabel, '').trim();
    const fields = body.replace(/\.$/, '').split(/\.\s+/);
    return quote.children.every(dateMarkup) && fields.every((field) => permittedDates.has(field));
  };
  if (
    !readableDate ||
    day.toISOString().slice(0, 10) !== noveltyDate ||
    !noveltyQuotes.length ||
    !noveltyQuotes.every(validCallout)
  ) {
    throw new Error('README.md must give the novelty check date in the no-novelty-claim callout.');
  }

  // Recorded result and scope text can quote field labels. The draft owns the trust assertions;
  // the rendered package above still supplies every link, declaration, citation and pin we check.
  verifyTrust(authoredReadme === undefined ? blocks : children(readTree(authoredReadme)), proof.usesNativeDecide);
  verifyPins(tables, proof);
  verifyStatusTable(tables, proof.declarations);
  if (!guide) throw new Error('README.md must link to the staged REPRODUCE.md guide.');
  return title;
}

export const announcementSections = [
  'The question and what is proved',
  'Proof overview',
  'Trust model',
  'Reproduce the verification',
  'Provenance',
  'Prior work',
  'License',
  'The checked Lean statement',
] as const;

const manuscriptSections = [
  announcementSections[0],
  announcementSections[1],
  'Encoding notes',
  announcementSections[4],
] as const;
const editorialTerms =
  /\b(?:success standard|recorded coverage|negative control|result revision(?: id)?|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/i;

const reservedField =
  /(?:Checked conclusion|Outside the Lean statement|Scope stated by the solver|Assumption stated by the solver|Original question assumptions):|director (?:is|was) not recorded/iu;
const trustField = /\b(?:statement correspondence|native evaluation\s*\(native_decide\))\s*:/iu;

// Remove only authored blocks. Match rendered headings (including emphasis or links) using their
// original source positions. Keep definitions, since other parts of a saved manuscript may use them.
function authorNarrative(source: string, copyright: string) {
  // Validate the whole original block before removing authored fences or anchors.
  const [, openingBlock] = markdown
    .parse(source)
    .children.filter((node) => node.type !== 'definition' && node.type !== 'footnoteDefinition');
  const firstParagraph =
    openingBlock?.type === 'blockquote' && openingBlock.children.length === 1 ? openingBlock.children[0] : undefined;
  const firstText =
    firstParagraph?.type === 'paragraph' && firstParagraph.children.length === 1
      ? firstParagraph.children[0]
      : undefined;
  const completeProposal =
    firstText?.type === 'text' && !/[\r\n]/u.test(firstText.value)
      ? normalize(firstText.value).match(/^Proposed claim: (.{1,230})$/iu)?.[1]
      : undefined;
  source = stripAuthorAnchors(withoutAuthoredLean(source));
  const tree = markdown.parse(source);
  const headingKey = (label: string) =>
    label
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, '');
  const reserved = new Set(
    [
      'what lean checks',
      checkedConclusionLink.slice(1),
      'checked conclusion',
      'what is argued informally',
      'outside the lean statement',
      'hypotheses',
      'assumptions',
      'scope and assumptions',
      'original question assumptions',
      'standing record',
      announcementSections[5],
      'Discovery and novelty-checking summary',
      'scope & assumptions',
      'cited published theorems',
      'references cited in the reviewed informal proof',
      'reviewed informal proof citations',
      'publications discussed in the prior-art review',
      'claim box',
      'trust model',
      'reproduce the verification',
      'license',
      'checked lean statement',
      'the checked lean statement',
    ].map(headingKey)
  );
  // Resolve references once with definitions from the entire manuscript. Positions still refer to the
  // original Markdown, including nested headings and definitions preceding the working title.
  const elements = new Map<number, Element>();
  function index(parent: Root | Element) {
    for (const el of children(parent)) {
      const offset = el.position?.start.offset;
      if (offset !== undefined && /^(?:h[1-6]|table|p)$/u.test(el.tagName)) elements.set(offset, el);
      index(el);
    }
  }
  const rendered = markdown.runSync(tree);
  index(rendered);
  let legacyStatementSection = false;
  let discardedIntroduction = false;
  const removed = new Set<Node>();
  const lastParagraph = tree.children.findLast((node) => node.type === 'paragraph');
  const workingTitle = tree.children.find((node) => node.type !== 'definition' && node.type !== 'footnoteDefinition');
  type Node = (typeof tree)['children'][number];
  function collect(nodes: readonly Node[], root: boolean) {
    let suppressed = 0;
    for (const node of nodes) {
      const el = elements.get(node.position!.start.offset!);
      if (node.type === 'heading' && el) {
        const label = anchorText(el, true);
        if (root && node.depth === 2 && label === 'The checked Lean statement') legacyStatementSection = true;
        if (node.depth <= suppressed || (root && node.depth === 2 && manuscriptSections.some((name) => name === label)))
          suppressed = 0;
        const collidesWithCheckedConclusion = '#' + slug(normalize(label)) === checkedConclusionLink;
        if (
          (collidesWithCheckedConclusion ||
            reserved.has(headingKey(label)) ||
            (node.depth === 1 && node !== workingTitle)) &&
          !suppressed
        ) {
          suppressed = node.depth;
          if (node === workingTitle && node.depth === 1) {
            discardedIntroduction = true;
            continue;
          }
        }
      }
      if (node.type === 'definition') continue;
      if (node.type === 'footnoteDefinition') {
        collect(node.children, false);
        continue;
      }
      if (node === lastParagraph && el && visibleText(el).trim() === copyright) continue;
      if (suppressed) removed.add(node);
      else if (node.type === 'table') {
        const table = el && readTable(el);
        // The client owns verification inventories. Recognize complete status
        // badges (including question-form headers), not mathematical sentences
        // such as "Formalized as Fin n" in a separate explanation.
        const badge =
          /^(?:formalized(?: under cited hypothes(?:is|es))?|lean[- ]checked(?: \(core claim\)| under (?:a )?cited hypothes(?:is|es))?|proved in lean)\??$/iu;
        if (
          table &&
          ((table.header.some((h) => /^(?:statement|claim|result|theorem|proposition|assertion)$/iu.test(h)) &&
            table.header.some((h) => /\bstatus$/iu.test(h))) ||
            table.header.some((value) => badge.test(normalize(value))) ||
            table.rows.some((row) => row.some((value) => badge.test(normalize(value)))))
        )
          removed.add(node);
      } else if (node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') {
        collect(node.children, false);
      }
    }
  }
  collect(tree.children, true);
  // Historical manuscripts put a plain claim box immediately after the working title.
  // Remove it in the same traversal as other owned sections so its definitions stay in order.
  const opening = children(rendered)[1];
  const box = opening?.tagName === 'blockquote' ? opening : undefined;
  const boxContent = box && children(box);
  const paragraph = boxContent?.[0];
  const proposedBox = paragraph?.tagName === 'p' && /^Proposed claim:/iu.test(normalize(visibleText(paragraph)));
  const proposal = proposedBox ? completeProposal : undefined;
  const legacyBox = legacyStatementSection ? box : undefined;
  const claim = proposal ?? (legacyBox ? normalize(visibleText(legacyBox)) : '');
  if (legacyBox || proposedBox) {
    const block = tree.children.find((node) => node.position?.start.offset === box?.position?.start.offset);
    if (block) removed.add(block);
  }
  // Splicing offsets inside a list item can move a surviving heading out of its list.
  // Re-serialize only a modified container; all other top-level blocks retain their Markdown.
  const writer = unified().use(remarkStringify).use(remarkGfm).use(remarkMath);
  type Definition = Extract<Node, { type: 'definition' | 'footnoteDefinition' }>;
  const seenDefinitions = new Set<string>();
  const lost: Definition[] = [];
  const changed = new Set<Node>();
  function prune(node: Node, insideRemoved: boolean): boolean {
    const discarded = insideRemoved || removed.has(node);
    if (node.type === 'definition' || node.type === 'footnoteDefinition') {
      const key = node.type + ':' + node.identifier;
      if (!seenDefinitions.has(key)) {
        seenDefinitions.add(key);
        if (discarded) lost.push(node);
      }
      if (discarded && node.type === 'footnoteDefinition') collect(node.children, false);
    }
    if (
      node.type === 'list' ||
      node.type === 'listItem' ||
      node.type === 'blockquote' ||
      node.type === 'footnoteDefinition'
    ) {
      const inherited = discarded && node.type !== 'footnoteDefinition';
      for (let i = 0; i < node.children.length; ) {
        const child = node.children[i]!;
        if (!prune(child, inherited)) {
          node.children.splice(i, 1);
          changed.add(node);
        } else {
          if (changed.has(child)) changed.add(node);
          i++;
        }
      }
      if (!node.children.length && changed.has(node)) return false;
    }
    return !discarded;
  }
  const edits: { start: number; end: number; replacement: string }[] = [];
  for (const node of tree.children) {
    const kept = prune(node, false);
    if (kept && !changed.has(node)) continue;
    const replacement = kept ? writer.stringify({ type: 'root', children: [node] }).trimEnd() : '';
    const start = node.position!.start.offset!;
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    edits.push({
      start: /^[ \t]*$/u.test(source.slice(lineStart, start)) ? lineStart : start,
      end: node.position!.end.offset!,
      replacement,
    });
  }
  for (const { start, end, replacement } of edits.reverse())
    source = source.slice(0, start) + replacement + source.slice(end);
  const lostDefinitions = lost.length ? [writer.stringify({ type: 'root', children: lost })] : [];
  return {
    readme: [...lostDefinitions, source].join('\n'),
    legacyStatementSection,
    discardedIntroduction,
    claim,
    proposal,
  };
}

export function announcementDraft(source: string, copyright: string) {
  const { readme, legacyStatementSection, discardedIntroduction, claim, proposal } = authorNarrative(source, copyright);
  const rendered = children(markdown.runSync(markdown.parse(readme)));
  const blocks = rendered.filter((block) => !block.properties.dataFootnotes);
  const heading = blocks[0];
  const intro = blocks[1];
  if (intro?.tagName === 'blockquote')
    throw new PublicationDraftRule(
      'publish_introduction',
      'Start the introduction with a paragraph. The client supplies the opening claim box.'
    );
  if (
    !heading ||
    heading.tagName !== 'h1' ||
    blocks.filter((b) => b.tagName === 'h1').length !== 1 ||
    (intro?.tagName !== 'p' && !(discardedIntroduction && intro?.tagName === 'h2'))
  )
    throw new PublicationDraftRule('publish_heading', 'README.md needs a working title and mathematical commentary.');
  const sections = blocks.filter((b) => b.tagName === 'h2');
  const withEncoding = sections.some((b) => visibleText(b) === 'Encoding notes');
  const expected = manuscriptSections.filter(
    (name) => withEncoding || !legacyStatementSection || name !== 'Encoding notes'
  );
  if (sections.length !== expected.length || sections.some((b, i) => visibleText(b) !== expected[i]))
    throw new PublicationDraftRule(
      'publish_sections',
      'README.md must supply the mathematical announcement sections in order.'
    );
  function checkProse(node: Element) {
    if (node === blocks.at(-1) || node.tagName === 'pre') return;
    const text = visibleText(node);
    if (node.tagName === 'code' && /https?:\/\//iu.test(text))
      throw new PublicationDraftRule(
        'publish_url',
        'Use a Markdown link for a URL in the announcement.',
        'Replace each URL in inline code with a Markdown link such as [paper title](https://…).'
      );
    if (node.tagName === 'a' && /\.tex(?:$|[:#])/iu.test(text.trim()))
      throw new PublicationDraftRule(
        'publish_source_label',
        'Label the original source with its title or problem number.'
      );
    if (['p', 'h3', 'li'].includes(node.tagName) && reservedField.test(text))
      throw new PublicationDraftRule(
        'publish_byline',
        'Describe the verification in prose and use the supplied byline for the director.'
      );
    children(node).forEach(checkProse);
  }
  const narrative = rendered.filter((block) => block !== heading);
  narrative.forEach(checkProse);
  if (narrative.some((b) => editorialTerms.test(visibleText(b))))
    throw new PublicationDraftRule(
      'publish_terminology',
      'README.md must describe the mathematics without internal publication terminology.'
    );
  if (narrative.flatMap((b) => paragraphs(b, true)).some((line) => trustField.test(line)))
    throw new PublicationDraftRule(
      'publish_trust',
      'An authored trust field disagrees with the checked evidence or duplicates a client-owned disclosure.'
    );
  const credit = blocks.at(-1);
  if (credit?.tagName !== 'p' || visibleText(credit).trim() !== copyright)
    throw new PublicationDraftRule(
      'publish_copyright_position',
      'README.md must end with the supplied copyright paragraph.'
    );
  const between = (start: number, end?: number) =>
    readme.slice(start, end).replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/gu, '');
  const body = sections.map((b, i) =>
    between(b.position!.end.offset!, (sections[i + 1] ?? credit).position!.start.offset!)
  );
  if (body.some((s) => !s))
    throw new PublicationDraftRule(
      'publish_empty_section',
      'Each authored README.md section needs its own explanation.'
    );
  if (!children(readTree(body[1]!), 'ol').length)
    throw new PublicationDraftRule(
      'publish_numbered_overview',
      'README.md needs a numbered proof overview.',
      'Use a top-level numbered list under “Proof overview” (1. …, 2. …).'
    );
  if (!withEncoding) body.splice(2, 0, '');
  // Display math a reader sees in the section counts, including a quoted question's formula or one in a list. A
  // footnote definition is not shown there, so its math does not count.
  type MathNode = { type: string; lang?: string | null; children?: MathNode[] };
  const shown = new Set(['root', 'blockquote', 'list', 'listItem']);
  const displays = (node: MathNode): boolean =>
    node.type === 'math' ||
    (node.type === 'code' && node.lang === 'math') ||
    (shown.has(node.type) && !!node.children?.some(displays));
  if (!displays(markdown.parse(body[0]!) as MathNode))
    throw new PublicationDraftRule(
      'publish_display_math',
      'Explain the mathematics using display math in the mathematical section.',
      'Under “The question and what is proved”, include a formula between lines containing only `$$`. GitHub does not render `\\[ … \\]`.'
    );
  const proposedTitle = normalize(visibleText(heading));
  // Only the explicit subject format is eligible for the reviewed README. Never promote
  // a saved working title or the old proposal/claim pair to a public title.
  const topic =
    !proposal && !discardedIntroduction && heading.children.every((child) => child.type === 'text')
      ? /^Topic: ([\p{L}][\p{L}\p{N}\p{M} ’'-]{1,79})$/u.exec(proposedTitle)?.[1]
      : undefined;
  return {
    ...(topic && !editorialTerms.test(topic) && !reservedField.test(topic) && !trustField.test(topic) && { topic }),
    // Keep non-rendering link/footnote definitions in their original relative order.
    definitions: readme.slice(0, heading.position!.start.offset!).trim(),
    claim,
    ...(!discardedIntroduction &&
      proposal &&
      readablePublicationText(proposal) &&
      readablePublicationText(proposedTitle) &&
      ![proposedTitle, proposal].some(
        (text) => editorialTerms.test(text) || reservedField.test(text) || trustField.test(text)
      ) &&
      heading.children.every((child) => child.type === 'text') && {
        proposal: { title: proposedTitle, claim: proposal },
      }),
    intro: between(heading.position!.end.offset!, sections[0]!.position!.start.offset!),
    tail: between(credit.position!.end.offset!),
    body,
  };
}
