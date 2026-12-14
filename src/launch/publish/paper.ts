import { type CollectionEntry, type CollectionCredit, printedCollectionCredit } from './collection.ts';
import { parse, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';
import { publicReference, readPublicLookup, type LookupReader, type LookupReply } from '../novelty-http.ts';
import type { PublicationPaperEvidence } from './outreach.ts';
import { readPaperPdf, type PaperPdfReader } from './paper-pdf.ts';

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;
const printable = (value: string) => value.replace(/\s+/gu, ' ').trim();
const fullName = /^[\p{Lu}\p{Lt}][\p{L}\p{M}.'’\p{Pd}]*(?: [\p{L}\p{M}][\p{L}\p{M}.'’\p{Pd}]*)+$/u;
const attribute = (node: Element, name: string) => node.attrs.find((item) => item.name === name)?.value;
const inClass = (node: Element, name: string) => attribute(node, 'class')?.split(/\s+/).includes(name) === true;
const isAuthor = (node: Element) =>
  inClass(node, 'ltx_author') ||
  (inClass(node, 'ltx_creator') && inClass(node, 'ltx_role_author')) ||
  attribute(node, 'itemprop') === 'author';
const isMailbox = (node: Element) =>
  inClass(node, 'ltx_email') ||
  (inClass(node, 'ltx_contact') && inClass(node, 'ltx_role_email')) ||
  attribute(node, 'itemprop') === 'email' ||
  (node.tagName === 'a' && attribute(node, 'href')?.startsWith('mailto:'));
const isCitation = (node: Element) =>
  node.tagName === 'cite' ||
  node.tagName === 'aside' ||
  ['citation', 'comment', 'review'].includes(attribute(node, 'itemprop') ?? '') ||
  /\/(?:Comment|Review)(?:\s|$)/.test(attribute(node, 'itemtype') ?? '') ||
  inClass(node, 'ltx_bibliography') ||
  inClass(node, 'ltx_bibitem') ||
  ['related', 'recommended', 'recommendations', 'references', 'acknowledgments', 'comment', 'comments'].some((name) =>
    inClass(node, name)
  );
const isArticle = (node: Element) =>
  node.tagName === 'article' || /\/ScholarlyArticle(?:\s|$)/.test(attribute(node, 'itemtype') ?? '');
const isAuthorsContainer = (node: Element) => ['byline', 'authors', 'ltx_authors'].some((name) => inClass(node, name));
const isByline = (node: Element) => node.tagName === 'header' || isAuthorsContainer(node);
const isHidden = (node: Element) =>
  ['script', 'style', 'template'].includes(node.tagName) ||
  attribute(node, 'hidden') !== undefined ||
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/iu.test(
    attribute(node, 'style') ?? ''
  );

function visit(root: Node, collect: (element: Element) => false | void): void {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if ('tagName' in node && (isHidden(node) || collect(node) === false)) continue;
    if ('childNodes' in node)
      for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]!);
  }
}

function printedText(
  root: Node,
  omit?: (node: Element) => boolean | undefined,
  keepRows = false,
  formula?: (node: Element) => string | undefined
): string {
  const pending: (Node | null)[] = [root];
  const text: string[] = [];
  while (pending.length) {
    const node = pending.pop();
    if (!node) {
      text.push('\n');
      continue;
    }
    if ('tagName' in node && (isHidden(node) || omit?.(node))) continue;
    if (formula && 'tagName' in node) {
      const notation = formula(node);
      if (notation !== undefined) {
        text.push(notation);
        continue;
      }
    }
    if ('value' in node && node.nodeName === '#text')
      text.push(keepRows ? node.value.replace(/\s+/gu, ' ') : node.value);
    if (
      'tagName' in node &&
      (['br', 'div', 'li', 'p', 'section', 'header'].includes(node.tagName) ||
        ((formula || keepRows) && /^h[1-6]$/u.test(node.tagName)))
    ) {
      text.push(keepRows ? '\n' : ' ');
      if (keepRows && node.tagName !== 'br') pending.push(null);
    }
    if ('childNodes' in node)
      for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]!);
  }
  return keepRows ? text.join('') : printable(text.join(''));
}

function printedRows(root: Node, omit?: (node: Element) => boolean | undefined) {
  return printedText(root, omit, true).split('\n').map(printable).filter(Boolean);
}

function authorMetadata(document: Node) {
  const names: string[] = [];
  visit(document, (element): false | void => {
    if (element.tagName === 'body') return false;
    if (element.tagName === 'meta' && attribute(element, 'name')?.toLowerCase() === 'citation_author') {
      const name = printable(attribute(element, 'content') ?? '');
      if (name) names.push(name);
    }
  });
  return names;
}

function printedNameForms(hint: string): string[] {
  const name = printable(hint);
  const parts = name.split(/\s*,\s*/).filter(Boolean);
  if (parts.length !== 2) return name ? [name] : [];
  const [last, first] = parts as [string, string];
  return [name, first + ' ' + last, ...(parts.every((part) => part.includes(' ')) ? parts : [])];
}

const numericAffiliations = '[0-9¹²³⁰⁴⁵⁶⁷⁸⁹]+';
const removeAffiliations = (value: string) =>
  value.replace(new RegExp('^' + numericAffiliations + '(?=\\s|[,(*†‡]|$)', 'u'), '');

function printedNamePattern(name: string, flags: string) {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    '(?<![\\p{L}\\p{M}\\p{N}])' +
      literal +
      '(?=(?:' +
      numericAffiliations +
      ')(?:\\s|[,(*†‡]|$)|(?![\\p{L}\\p{M}\\p{N}]))',
    flags
  );
}

function namedInLine(line: string, name: string) {
  return printable(line).match(printedNamePattern(name, 'u'));
}

function printedNames(hints: readonly string[], lines: readonly string[]) {
  const names = new Map<string, number>();
  for (const hint of hints) {
    const list = printable(hint).split(/\s*,\s*/);
    // Two full names separated by a comma can also be one printed surname-first name.
    // Split that pair only when the individual printed spans interrupt the literal metadata value.
    const clearList =
      list.length > 2 ||
      (list.length === 2 &&
        !lines.some((line) => namedInLine(line, printable(hint)) || namedInLine(line, list[1] + ' ' + list[0])));
    if (clearList && list.every((name) => fullName.test(name))) {
      const matches = list.map((name) => ({ name, row: lines.findIndex((line) => namedInLine(line, name)) }));
      if (matches.every(({ row }) => row >= 0)) {
        for (const { name, row } of matches) names.set(name, row);
        continue;
      }
    }
    const matches = printedNameForms(hint).map((name) => ({
      name,
      row: lines.findIndex((line) => namedInLine(line, name)),
    }));
    // The first two alternatives are whole surname-first and given-name-first forms.
    // Only test for comma-separated coauthors if neither whole rendering is printed.
    const full = matches.slice(0, 2).find(({ row }) => row >= 0);
    for (const { name, row } of full ? [full] : matches.slice(2)) if (row >= 0) names.set(name, row);
  }
  return [...names].map(([name, row]) => ({ name, row }));
}

function afterPrintedName(line: string, name: string) {
  const match = namedInLine(line, name);
  return match ? line.slice(match.index! + name.length) : '';
}

function inlineContact(text: string, sharedByline = false) {
  if ((text.match(/@/gu)?.length ?? 0) > 1) return undefined;
  if (sharedByline && !/^\s*(?:[(\p{Pd}:]|(?:e-?mail|contact)\s*:)/iu.test(text)) return undefined;
  return text.match(/^\s*(?:[(\p{Pd}:]\s*)?(?:(?:e-?mail|contact)\s*:\s*)?[^\s<>(),;]+@[^\s<>(),;]+/iu)?.[0];
}

function namedCorrespondence(rows: readonly string[], name: string): string | undefined {
  const addresses = new Set(
    rows.flatMap((line) => {
      if (!line.startsWith(name)) return [];
      const contact = inlineContact(afterPrintedName(line, name), true);
      return contact ? [contact.trim()] : [];
    })
  );
  return addresses.size === 1 ? [...addresses][0] : undefined;
}

function inPaperByline(node: Element, primary: Node): boolean {
  if (attribute(node, 'itemprop') !== 'author') return true;
  if (node.parentNode === primary || node.parentNode?.nodeName === 'body') return true;
  for (
    let ancestor = node.parentNode;
    ancestor && ancestor !== primary;
    ancestor = 'parentNode' in ancestor ? ancestor.parentNode : null
  ) {
    if ('tagName' in ancestor && isByline(ancestor)) return true;
  }
  return false;
}

function primaryPaper(document: Node): Node {
  const mains: Element[] = [];
  visit(document, (element): false | void => {
    if (isCitation(element)) return false;
    if (element.tagName === 'main') {
      mains.push(element);
      return false;
    }
  });
  if (mains.length > 1) throw new Error('The paper has more than one main content region.');
  const region = mains[0] ?? document;
  const articles: Element[] = [];
  visit(region, (element): false | void => {
    if (isCitation(element)) return false;
    if (isArticle(element)) {
      articles.push(element);
      return false;
    }
  });
  if (articles.length < 2) return articles[0] ?? region;
  const scholarly = articles.filter((article) =>
    /\/ScholarlyArticle(?:\s|$)/u.test(attribute(article, 'itemtype') ?? '')
  );
  if (scholarly.length === 1) return scholarly[0]!;
  const withBylines = (scholarly.length ? scholarly : articles).filter((article) => {
    let byline = false;
    visit(article, (element): false | void => {
      if (element !== article && (isCitation(element) || isArticle(element))) return false;
      if (isByline(element) && printedText(element, isCitation)) byline = true;
    });
    return byline;
  });
  if (withBylines.length === 1) return withBylines[0]!;
  throw new Error('The paper has more than one possible author byline.');
}

export function arxivHistoryRevision(html: string, paperId: string) {
  let documentId: string | undefined;
  let revision = 0;
  visit(parse(html), (node): false | void => {
    if (node.tagName === 'meta' && attribute(node, 'name') === 'citation_arxiv_id')
      documentId = attribute(node, 'content');
    if (inClass(node, 'submission-history')) {
      visit(node, (entry) => {
        if (entry.tagName !== 'strong') return;
        const version = /^\[v([1-9]\d{0,4})\]$/u.exec(printedText(entry));
        if (version) revision = Math.max(revision, Number(version[1]));
      });
      return false;
    }
  });
  return documentId === paperId && revision ? 'v' + revision : null;
}

export function citedPaperHtmlText(html: string) {
  return printedText(
    parse(html),
    (node) => node.tagName === 'nav',
    true,
    (node) => {
      if (node.tagName === 'math') return attribute(node, 'alttext')?.trim() || serializeOuter(node);
      if (node.tagName === 'sub' || node.tagName === 'sup') return serializeOuter(node);
      if (node.tagName === 'img') return attribute(node, 'alt')?.trim() || '[image without a text equivalent]';
      return undefined;
    }
  );
}

function requireByline(paper: PublicationPaperEvidence) {
  if (!paper.authors.length) throw new Error('Could not read a printed author byline in the project paper.');
  return paper;
}

function collectionPaper(
  credit: CollectionCredit,
  ...sources: (PublicationPaperEvidence | undefined)[]
): PublicationPaperEvidence {
  // An unlabeled compiler is not a fallback recipient for a confirmed collection.
  const names = credit.posers.length ? credit.posers : credit.editors;
  return {
    ...paperFromAuthors(
      names.map((name) => {
        const contacts = new Set<string>();
        for (const paper of sources) {
          if (!paper) continue;
          for (const author of paper.authors) {
            if (
              author.contact &&
              paper.text.slice(author.name.start, author.name.end).normalize('NFC') === name.normalize('NFC')
            )
              contacts.add(paper.text.slice(author.contact.start, author.contact.end));
          }
        }
        const [contact] = contacts;
        return contact && contacts.size === 1 ? { name, contact } : { name };
      })
    ),
    collectionCredit: credit,
  };
}

export function publicationPaperFromHtml(html: string, entry?: CollectionEntry): PublicationPaperEvidence {
  const document = parse(html);
  const primary = primaryPaper(document);
  const authors: { name: string; contact?: string }[] = [];
  const printedByline: string[] = [];
  const markedNames: string[] = [];
  const omit = (element: Element) => isCitation(element) || (element !== primary && isArticle(element));
  visit(primary, (element): false | void => {
    if (omit(element)) return false;
    if (isByline(element)) {
      const rows = printedRows(element, omit);
      printedByline.push(...rows);
      if (isAuthorsContainer(element)) {
        const omitMarked = (part: Element) =>
          omit(part) ||
          (part !== element &&
            (isAuthor(part) ||
              attribute(part, 'itemprop') === 'affiliation' ||
              ['affiliation', 'ltx_affiliation', 'ltx_role_affiliation'].some((name) => inClass(part, name))));
        for (const row of printedRows(element, omitMarked)) {
          for (const { name } of explicitBylineNames(['By ' + row])) markedNames.push(name);
        }
      }
    }
    if (!isAuthor(element) || !inPaperByline(element, primary)) return;
    const names = new Set<string>();
    const contacts = new Set<string>();
    visit(element, (part): false | void => {
      if (part !== element && (isAuthor(part) || omit(part))) return false;
      const person = inClass(part, 'ltx_personname') || attribute(part, 'itemprop') === 'name';
      if (isMailbox(part)) {
        const value = printedText(part);
        if (value.includes('@')) contacts.add(value);
        return false;
      }
      if (person) {
        const value = printedText(part, isMailbox);
        if (value) names.add(value);
      }
    });
    if (names.size === 0) {
      const name = printedText(
        element,
        (part) => part !== element && (isAuthor(part) || isMailbox(part) || omit(part))
      );
      if (fullName.test(name)) names.add(name);
    }
    if (names.size === 1) {
      const [name] = names;
      const contact =
        [...contacts].join(' ') ||
        printedRows(element, (part) => part !== element && (isAuthor(part) || omit(part)))
          .map((row) => inlineContact(afterPrintedName(row, name!)))
          .find(Boolean);
      authors.push({ name: name!, ...(contact ? { contact } : {}) });
      return false;
    }
  });
  for (const { name, tail, shared } of bylineAuthors(
    [...authors.map(({ name }) => name), ...authorMetadata(document)],
    [...new Set(printedByline)],
    { markedNames, preserveAuthorFields: true }
  )) {
    const contact = inlineContact(tail, shared);
    const recognized = authors.find((author) => author.name === name);
    if (recognized) {
      if (!recognized.contact && contact) recognized.contact = contact;
      continue;
    }
    authors.push({ name, ...(contact ? { contact } : {}) });
  }
  const correspondence = printedRows(primary, omit).flatMap((row) => {
    const entry = row.match(/^(?:correspondence|corresponding author|author contact)\s*:\s*(.+)$/iu)?.[1];
    return entry ? [entry] : [];
  });
  const paper = paperFromAuthors(
    authors.map((author) => {
      const contact = author.contact ?? namedCorrespondence(correspondence, author.name);
      return contact ? { ...author, contact } : author;
    })
  );
  if (entry) {
    const titles: string[] = [];
    const rows = printedText(primary, omit, true, (node) => {
      if (!/^h[1-6]$/u.test(node.tagName)) return;
      const title = printedText(node, omit);
      if (node.tagName === 'h1') titles.push(title);
      return '\n# ' + title + '\n';
    });
    const title =
      titles.length === 1
        ? titles[0]
        : !titles.length
          ? rows.trimStart().split('\n')[0]?.replace(/^# /u, '').trim()
          : undefined;
    const credit = printedCollectionCredit(entry, rows, rows, !!paper.authors.length, title);
    if (credit) return collectionPaper(credit, paper);
  }
  return requireByline(paper);
}

function explicitBylineNames(byline: readonly string[]) {
  const matches = byline.flatMap((line, row) => {
    const printed = line.match(/^(?:by\s+|authors?:\s*)(.+)$/iu)?.[1];
    if (!printed) return [];
    const parts = printed.split(/\s*,\s*(?:and\s+)?|\s+and\s+/iu);
    const names = parts.map((part) =>
      printable(
        part
          .replace(/\s*\([^()]*@[^()]*\)\s*$/u, '')
          .replace(new RegExp('(?:' + numericAffiliations + ')?[*†‡]?$', 'u'), '')
      )
    );
    return names.every((name) => fullName.test(name)) ? [names.map((name) => ({ name, row }))] : [];
  });
  return matches.length === 1 ? matches[0]! : [];
}

function bylineAuthors(
  hints: readonly string[],
  byline: readonly string[],
  options: { markedNames?: readonly string[]; preserveAuthorFields?: boolean } = {}
) {
  const explicit = explicitBylineNames(byline);
  const named = new Set(explicit.map(({ name }) => name));
  const positions: { name: string; row: number; start: number }[] = [];
  const add = (name: string, row: number) => {
    for (const match of byline[row]!.matchAll(printedNamePattern(name, 'gu'))) {
      const start = match.index;
      if (
        positions.some(
          (other) => other.row === row && start < other.start + other.name.length && other.start < start + name.length
        )
      )
        continue;
      positions.push({ name, row, start });
      return true;
    }
    return false;
  };
  const independentlyNamed = new Set(hints.flatMap((hint) => printedNameForms(hint).slice(0, 2)));
  const wholeNames = new Set<string>();
  const resolvedHints = hints.filter((hint) => {
    const name = printable(hint);
    const parts = name.split(/\s*,\s*/u);
    if (parts.length !== 2 || !parts.every((part) => fullName.test(part))) return true;
    if (parts.every((part) => independentlyNamed.has(part))) return false;
    // HTML citation_author fields identify individual authors. PDF metadata may combine an entire list.
    if (options.preserveAuthorFields) wholeNames.add(name);
    return true;
  });
  const metadata = printedNames(resolvedHints, byline).sort((left, right) => right.name.length - left.name.length);
  for (const { name, row } of metadata) {
    if (wholeNames.has(name)) add(name, row);
  }
  for (const { name, row } of explicit) add(name, row);
  for (const { name } of metadata) {
    if (!named.has(name) && !wholeNames.has(name)) byline.some((_, row) => add(name, row));
  }
  for (const name of options.markedNames ?? []) {
    if (!positions.some((author) => author.name === name)) byline.some((_, row) => add(name, row));
  }
  positions.sort((a, b) => a.row - b.row || a.start - b.start);
  return positions.map(({ name, row, start }, index) => {
    const next = positions[index + 1];
    const line = byline[row]!;
    const shared = positions[index - 1]?.row === row || next?.row === row;
    const tail = removeAffiliations(line.slice(start + name.length, next?.row === row ? next.start : line.length));
    return { name, row, shared, tail, marker: tail.match(/^\s*([*†‡])/u)?.[1] };
  });
}

function paperFromPdf(text: string, hints: readonly string[], laterContacts: string) {
  const lines = text.split(/\r?\n/u).map(printable);
  const headerEnd = lines.findIndex((line) => /^(?:abstract|introduction)\b/iu.test(line));
  const byline = lines.slice(0, headerEnd < 0 ? 30 : Math.min(30, headerEnd));
  // An unlabelled author list must occupy its own block between the title and the abstract.
  const lastHeadingRow = byline.findLastIndex(Boolean);
  const authorList = byline[lastHeadingRow];
  const separatedList =
    headerEnd === byline.length &&
    lastHeadingRow >= 2 &&
    lastHeadingRow < headerEnd - 1 &&
    !byline[lastHeadingRow - 1] &&
    byline.slice(0, lastHeadingRow - 1).some(Boolean) &&
    byline.slice(0, lastHeadingRow).filter(Boolean).length <= 5 &&
    authorList &&
    (fullName.test(authorList) || /\s+and\s+/iu.test(authorList));
  const explicitRow = explicitBylineNames(byline)[0]?.row;
  const authorRows = explicitRow === undefined ? byline : byline.map((line, row) => (row === explicitRow ? line : ''));
  const named = bylineAuthors(hints, authorRows);
  // An isolated row can supply missing coauthors only if it is consistent with the printed metadata matches.
  const supplement = explicitRow === undefined && separatedList && named.every(({ row }) => row === lastHeadingRow);
  const authors = supplement
    ? bylineAuthors(
        hints,
        byline.map((line, row) => (row === lastHeadingRow ? 'By ' + line : ''))
      )
    : named;
  const later: string[] = [];
  let correspondence = false;
  for (const raw of (text + '\f' + laterContacts).split(/\r?\n|\f/u)) {
    const line = printable(raw);
    if (/^correspondence\s*:?$/iu.test(line)) {
      correspondence = true;
      continue;
    }
    const namedContact = line.match(/^(?:correspondence|corresponding author|author contact)\s*:\s*(.+)$/iu)?.[1];
    if (namedContact) later.push(namedContact);
    else if (correspondence && line.includes('@')) later.push(line);
    else correspondence = false;
  }
  return paperFromAuthors(
    authors.map(({ name, row, shared, tail, marker }) => {
      const parts = name.split(/\s*,\s*/u);
      const ambiguousPair = parts.length === 2 && parts.every((part) => fullName.test(part));
      const printedName = byline[row]?.replace(/^(?:by\s+|authors?:\s*)/iu, '');
      const next = byline[row + 1];
      const adjacent =
        authors.length === 1 &&
        printedName === name &&
        next &&
        !byline.slice(1).some((line, at) => at + 1 !== row && fullName.test(line))
          ? inlineContact(next)
          : undefined;
      const notes =
        marker && authors.filter((author) => author.marker === marker).length === 1
          ? lines.filter((line) => line.startsWith(marker) && line.includes('@'))
          : [];
      const contact =
        (!ambiguousPair ? inlineContact(tail, shared) : undefined) ??
        (notes.length === 1 ? notes[0] : undefined) ??
        namedCorrespondence(later, name) ??
        (adjacent?.trim() === next?.trim() ? adjacent : undefined);
      return { name, ...(contact ? { contact } : {}) };
    })
  );
}

function paperFromAuthors(authors: readonly { name: string; contact?: string }[]): PublicationPaperEvidence {
  let text = '';
  const offsets = authors.map(({ name, contact }) => {
    const start = text.length;
    text += name + '\n';
    const item = { name: { start, end: start + name.length } };
    if (!contact) return item;
    const from = text.length;
    text += contact + '\n';
    return { ...item, contact: { start: from, end: from + contact.length } };
  });
  return { text, authors: offsets };
}

const arxivPaperId = (url: URL) =>
  url.hostname === 'arxiv.org' ? url.pathname.match(/^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?$/u)?.[1] : undefined;
const doiResolver = (url: URL) =>
  (url.hostname === 'doi.org' || url.hostname === 'dx.doi.org') && /^\/10\.\d{4,9}\/.+/u.test(url.pathname);
const samePaperAddress = (left: URL, right: URL) =>
  left.origin === right.origin && left.pathname === right.pathname && left.search === right.search;

function boundPublisherRedirect(requested: URL, reply: LookupReply): boolean {
  if (reply.url.origin !== requested.origin) return false;
  const matches = (reference: string) => {
    const canonical = publicReference(reference, reply.url);
    return canonical !== null && samePaperAddress(requested, canonical);
  };
  const link = reply.headers.link;
  if (typeof link === 'string') {
    for (const [, reference] of link.matchAll(
      /<([^<>]+)>\s*;\s*rel\s*=\s*(?:"canonical"|canonical)(?=\s*[,;]|\s*$)/giu
    )) {
      if (matches(reference!)) return true;
    }
  }
  const type = reply.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (type && type !== 'text/html' && type !== 'application/xhtml+xml') return false;
  if (reply.body.subarray(0, 5).toString() === '%PDF-') return false;
  let bound = false;
  visit(parse(new TextDecoder('utf-8', { fatal: true }).decode(reply.body)), (node): false | void => {
    if (bound || node.tagName === 'body') return false;
    if (node.tagName !== 'link' || !attribute(node, 'rel')?.split(/\s+/u).includes('canonical')) return;
    const reference = attribute(node, 'href');
    if (reference && matches(reference)) bound = true;
  });
  return bound;
}

export async function readPublicationPaper(
  url: string,
  signal: AbortSignal,
  read: LookupReader = readPublicLookup,
  pdf: PaperPdfReader = readPaperPdf,
  checkUrl?: (value: string) => void,
  observe?: (requested: URL, reply: LookupReply) => void,
  entry?: CollectionEntry
) {
  checkUrl?.(url);
  const source = publicReference(url);
  if (!source) throw new Error('The recorded paper has no usable public source address.');
  let identifier = arxivPaperId(source);
  const beforeRequest = (destination: URL) => {
    checkUrl?.(destination.href);
    if (!identifier) return;
    const resolved = arxivPaperId(destination);
    if (
      resolved !== identifier &&
      (!resolved || /v\d+$/u.test(identifier) || resolved.replace(/v\d+$/u, '') !== identifier)
    )
      throw new Error('The paper rendition did not resolve to the recorded arXiv paper and version.');
  };
  const fetchPaper: LookupReader = async (destination, options) => {
    beforeRequest(destination);
    const reply = await read(destination, { ...options, beforeRequest });
    beforeRequest(reply.url);
    if (reply.url.pathname === '/' && destination.pathname !== '/')
      throw new Error('The recorded paper address redirected to a homepage.');
    if (
      !identifier &&
      !doiResolver(source) &&
      !samePaperAddress(destination, reply.url) &&
      !boundPublisherRedirect(destination, reply)
    )
      throw new Error('The publisher redirect could not be bound to the recorded paper.');
    // Compare collection credits only within one edition when arXiv resolves a version.
    const resolved = arxivPaperId(reply.url);
    if (entry && identifier && resolved && /v\d+$/u.test(resolved)) identifier = resolved;
    observe?.(destination, reply);
    return reply;
  };
  let names: string[] = [];
  let collectionHtml: PublicationPaperEvidence | undefined;
  if (identifier) {
    const html = new URL('/html/' + identifier, source);
    let abstractRead = false;
    try {
      const reply = await fetchPaper(html, { signal, accept: 'text/html', maxBytes: 2 * 1024 * 1024 });
      const text = new TextDecoder('utf8', { fatal: true }).decode(reply.body);
      if (!reply.url.pathname.startsWith('/abs/')) {
        const paper = publicationPaperFromHtml(text, entry);
        if (
          (paper.collectionCredit?.posers.length && paper.collectionCredit.editors.length) ||
          (!paper.collectionCredit && !(entry?.knownCollection && entry.number))
        )
          return paper;
        collectionHtml = paper;
      } else {
        names = authorMetadata(parse(text));
        abstractRead = true;
      }
    } catch {
      signal.throwIfAborted();
    }
    if (!abstractRead && !collectionHtml?.collectionCredit?.editors.length) {
      try {
        const abs = await fetchPaper(new URL('/abs/' + identifier, source), {
          signal,
          accept: 'text/html',
          maxBytes: 1024 ** 2,
        });
        names = authorMetadata(parse(abs.body.toString('utf8')));
      } catch {
        signal.throwIfAborted();
      }
    }
    source.pathname = '/pdf/' + identifier;
  }
  try {
    const response = await fetchPaper(source, {
      signal,
      accept: 'text/html, application/pdf',
      maxBytes: 16 * 1024 * 1024,
    });
    const type = response.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
    if (type === 'application/pdf' || response.body.subarray(0, 5).toString() === '%PDF-') {
      const printed = await pdf(response.body, signal, !!entry && (!!entry.number || entry.knownCollection));
      const paper = paperFromPdf(printed.text, [...names, ...printed.authors], printed.contacts ?? '');
      // An edition can print its editor list on the title page after the cover.
      const full = printed.entries ?? printed.text;
      const front = /^(?:edited by\b|editors?\s*:)/imu.test(printed.text.trim())
        ? printed.text
        : full.split('\f', 3).join('\n').slice(0, 16000);
      const title = printed.text
        .trimStart()
        .split(/[\r\n\f]/u)[0]
        ?.trim();
      const htmlCredit = collectionHtml?.collectionCredit;
      const hasArticleByline = !!paper.authors.length || (!htmlCredit && !!collectionHtml?.authors.length);
      const credit = entry && printedCollectionCredit(entry, front, full, hasArticleByline, title, !!htmlCredit);
      if (credit) {
        return collectionPaper(
          {
            ...credit,
            posers: credit.posers.length ? credit.posers : (htmlCredit?.posers ?? []),
            editors: credit.editors.length ? credit.editors : (htmlCredit?.editors ?? []),
          },
          paper,
          collectionHtml
        );
      }
      return collectionHtml?.authors.length ? collectionHtml : requireByline(paper);
    }
    if (type && type !== 'text/html' && type !== 'application/xhtml+xml')
      throw new Error('The recorded source does not offer readable paper author information.');
    return publicationPaperFromHtml(new TextDecoder('utf-8', { fatal: true }).decode(response.body), entry);
  } catch (error) {
    signal.throwIfAborted();
    if (collectionHtml) return collectionHtml;
    throw error;
  }
}

export function publicationOutreachSources(sources: readonly PublicationPaperEvidence[]) {
  const readable = sources.filter((paper) => paper.authors.length);
  const posers = readable.filter((paper) => paper.collectionCredit?.posers.length);
  const articles = readable.filter((paper) => !paper.collectionCredit);
  const papers = posers.length ? posers : articles.length ? articles : readable;
  const credit =
    papers[0]?.collectionCredit ??
    sources.find((paper) => paper.collectionCredit && (!papers.length || paper.collectionCredit.editors.length))
      ?.collectionCredit;
  return { papers, ...(credit && { collectionCredit: credit }) };
}

export async function readPublicationPapers(
  urls: readonly string[],
  signal: AbortSignal,
  read: LookupReader = readPublicLookup,
  checkUrl?: (url: string) => void,
  entryFor?: (url: string) => CollectionEntry | undefined
) {
  const papers: PublicationPaperEvidence[] = [];
  const reachableUrls = new Set<string>();
  const equivalentUrls = new Map<string, string>();
  let unreadPapers = 0;
  /** #92 B6: the sources whose byline could not be read, so the terminal can name them. */
  const unreadUrls: string[] = [];
  let failedRedirect: unknown;
  for (const url of new Set(urls)) checkUrl?.(url);
  for (const url of new Set(urls)) {
    let rejectedRedirect: unknown;
    const validate = (value: string) => {
      try {
        checkUrl?.(value);
      } catch (error) {
        rejectedRedirect = error;
        throw error;
      }
    };
    const original = publicReference(url);
    const originalId = original ? arxivPaperId(original) : undefined;
    const doi = original && doiResolver(original);
    let doiReached = false;
    let publisherEquivalent: string | undefined;
    const observe = (destination: URL, reply: LookupReply) => {
      if (reply.status === 200 && original) {
        if (samePaperAddress(destination, original)) {
          if (doi && !samePaperAddress(reply.url, original)) doiReached = true;
          else if (samePaperAddress(reply.url, original) || originalId !== undefined) reachableUrls.add(url);
          else publisherEquivalent = reply.url.href;
        } else if (originalId && !reply.url.pathname.startsWith('/abs/')) equivalentUrls.set(url, reply.url.href);
      }
    };
    try {
      const paper = await readPublicationPaper(url, signal, read, undefined, validate, observe, entryFor?.(url));
      papers.push(paper);
      if (!paper.authors.length) {
        unreadPapers++;
        unreadUrls.push(url);
      }
      if (doiReached) reachableUrls.add(url);
      if (publisherEquivalent) equivalentUrls.set(url, publisherEquivalent);
    } catch {
      signal.throwIfAborted();
      if (rejectedRedirect) failedRedirect = rejectedRedirect;
      unreadPapers++;
      unreadUrls.push(url);
    }
  }
  if (failedRedirect && !papers.length && !reachableUrls.size && !equivalentUrls.size) throw failedRedirect;
  return { papers, unreadPapers, unreadUrls, reachableUrls, equivalentUrls };
}
