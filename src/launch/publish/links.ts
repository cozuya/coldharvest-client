import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import {
  PublicationReferenceRefusal,
  inspectPublicationEscapes,
  isPublicationCredentialPlaceholder,
  isPublicationSignatureParameter,
} from './privacy.ts';

const nestedWebLink = /(?:\bhttps?:\/\/|(?<![\w:/])\/\/)(?:\$\{[A-Za-z_]\w*\}|[^\s<>"'{}])+/gi;
const relativeRedirect = /^(?:\/(?!\/)|\.{1,2}\/|[?#]|[a-z0-9_.~%-]+[/?#])[^\s]*$/i;
const plain = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;

const sensitiveParameter =
  /^(?:authorization|auth|[a-z0-9]*token|jwt|key|apikey|accesskey|clientsecret|secret|password|passwd|(?:php|j)?sess(?:ion)?id|sessionkey)$/i;

function hasSensitiveParameterName(key: string): boolean {
  return isPublicationSignatureParameter(key) || sensitiveParameter.test(key.replace(/[_-]/g, ''));
}

type ReferencePurpose = 'source' | 'destination';
type CheckReference = (value: string) => void;

const shellVariable = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/;

function hasCredentialParameter(key: string, value: string, purpose: ReferencePurpose): boolean {
  return (
    !!value &&
    hasSensitiveParameterName(key) &&
    (purpose === 'destination' || (!isPublicationCredentialPlaceholder(value) && !shellVariable.test(value)))
  );
}

function decodeUrlPart(value: string): string {
  return new URLSearchParams('value=' + value.replace(/&/g, '%26').replace(/\+/g, '%2B')).get('value')!;
}

function checkUrlPart(value: string, check: (value: string) => void, remainingLayers = 8): string {
  for (let depth = 0; depth <= remainingLayers; depth++) {
    check(value);
    const decoded = decodeUrlPart(value);
    if (decoded === value) return value;
    value = decoded;
  }
  throw new Error('URL contains too many encoding layers.');
}

export function sourceUrl(
  value: string,
  check: CheckReference,
  purpose: ReferencePurpose = 'destination',
  depth = 0
): string {
  if (depth > 8) throw new Error('Publication outreach requires a shareable URL without credentials or private text.');
  if (!plain.test(value) || /\s/u.test(value)) throw new Error('The source question needs a valid web URL.');
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('The source question needs a valid web URL.');
  const fragment = url.hash.slice(1);
  const fragmentParams = new URLSearchParams(fragment);
  const fragmentQuery = fragment.indexOf('?');
  // Use the URL parser's tolerant percent decoding while keeping path separators and plus signs literal.
  const inspectPart = (part: string) => {
    const decoded = checkUrlPart(part, check);
    for (const [link] of decoded.matchAll(nestedWebLink)) {
      sourceUrl(link.startsWith('//') ? url.protocol + link : link, check, purpose, depth + 1);
    }
    return decoded;
  };
  try {
    checkUrlPart(value, check);
    if (value !== url.href) checkUrlPart(url.href, check);
    const path = inspectPart(url.pathname);
    inspectPart(url.hash);
    for (const parameter of path.matchAll(/;([a-z0-9_-]+)=([^;/]+?)(?=[;/]|$)/gi)) {
      if (hasCredentialParameter(parameter[1]!, parameter[2]!, purpose)) throw new Error();
    }
    const routeParams = fragmentQuery < 0 ? [] : new URLSearchParams(fragment.slice(fragmentQuery + 1));
    for (const [key, content] of [...url.searchParams, ...fragmentParams, ...routeParams]) {
      const decodedKey = inspectPart(key);
      const decoded = inspectPart(content);
      if (hasCredentialParameter(decodedKey, decoded, purpose)) throw new Error();
      // A query value can be a same-site redirect rather than a literal string.
      if (relativeRedirect.test(decoded)) {
        const target = URL.parse(decoded, url.origin + url.pathname);
        if (target) sourceUrl(target.href, check, purpose, depth + 1);
      }
    }
  } catch {
    throw new Error('Publication outreach requires a shareable URL without credentials or private text.');
  }
  return url.href;
}

function linkWithoutDelimiters(link: string): string {
  let extraParens = 0;
  let extraBrackets = 0;
  for (const char of link) {
    if (char === ')') extraParens++;
    if (char === '(') extraParens--;
    if (char === ']') extraBrackets++;
    if (char === '[') extraBrackets--;
  }
  const sentenceEnd = link.match(/[.,;!?]+$/)?.[0] ?? '';
  if (sentenceEnd) {
    const before = link.at(-sentenceEnd.length - 1);
    if ((before === ')' && extraParens > 0) || (before === ']' && extraBrackets > 0))
      link = link.slice(0, -sentenceEnd.length);
  }
  while (true) {
    const last = link.at(-1);
    if (last === ')' && extraParens > 0) extraParens--;
    else if (last === ']' && extraBrackets > 0) extraBrackets--;
    else if (last !== '`') return link.replace(/[.,;!?]+$/, '');
    link = link.slice(0, -1);
  }
}

export { PublicationReferenceRefusal } from './privacy.ts';

function checkPublicationWebReference(value: string, check: CheckReference, purpose: ReferencePurpose): void {
  // Resolve markup destinations for local checking only. No network request is made.
  const url = URL.parse(value, 'https://publication.invalid/');
  check(value);
  let privateText = false;
  const scan: CheckReference = (part) => {
    try {
      check(part);
    } catch (error) {
      privateText = true;
      throw error;
    }
  };
  try {
    const decoded = decodeUrlPart(value);
    if (decoded !== value) checkUrlPart(decoded, scan, 7);
    if (!url) throw new Error();
    if (url.protocol === 'http:' || url.protocol === 'https:') sourceUrl(url.href, scan, purpose);
  } catch {
    throw new PublicationReferenceRefusal(value, privateText ? 'private' : 'address');
  }
}

export function publicationReferenceCheck(
  check: CheckReference,
  purpose: ReferencePurpose = 'destination'
): CheckReference {
  return (value) => checkPublicationWebReference(value, check, purpose);
}

const publicationMarkdown = unified().use(remarkParse).use(remarkGfm);

function codeBlockLineEnding(view: string, start: number | undefined, end: number | undefined): string | undefined {
  if (start === undefined || end === undefined) return undefined;
  const raw = view.slice(start, end);
  const lastBreak = /(?:\r\n|\r|\n)([^\r\n]*)(?![\s\S])/.exec(raw);
  if (lastBreak && (/^[ \t>]*(?:`{3,}|~{3,})[ \t]*$/.test(lastBreak[1]!) || !lastBreak[1])) {
    return lastBreak[0].slice(0, lastBreak[0].length - lastBreak[1]!.length);
  }
  return /^(?:\r\n|\r|\n)/.exec(view.slice(end, end + 2))?.[0];
}

type MarkdownDisplayNode = {
  type: string;
  children?: readonly MarkdownDisplayNode[];
  value?: string;
  alt?: string | null | undefined;
};
const displayBlocks = new Set(['paragraph', 'heading', 'code', 'tableCell', 'thematicBreak']);

function markdownDisplayText(nodes: readonly MarkdownDisplayNode[], checkReference: CheckReference): string {
  const pending: (MarkdownDisplayNode | string)[] = [...nodes].reverse();
  const output: string[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === 'string') {
      output.push(node);
      continue;
    }
    if (displayBlocks.has(node.type)) pending.push('\n');
    if (node.children) {
      for (let index = node.children.length - 1; index >= 0; index--) pending.push(node.children[index]!);
    } else if (node.type === 'break') {
      output.push(' ');
    } else if (node.type === 'html') {
      checkPublicationHtmlLinks(node.value ?? '', checkReference, (text) => output.push(text));
    } else if (node.type === 'text') {
      output.push((node.value ?? '').replace(/[ \t]*\r?\n[ \t]*/g, ' '));
    } else if (node.type === 'code' || node.type === 'inlineCode') {
      output.push(node.value ?? '');
    } else if (node.alt) output.push(node.alt);
  }
  return output.join('');
}

export function checkPublicationWebLinks(
  value: string,
  checkReference: CheckReference,
  inspectCode?: (code: string, language?: string, lineEnding?: string) => void,
  checkRendered?: (text: string) => void
): void {
  inspectPublicationEscapes(value, (view) => {
    const { children } = publicationMarkdown.parse(view);
    if (checkRendered) checkRendered(markdownDisplayText(children, checkReference));
    const pending = [...children];
    while (pending.length) {
      const node = pending.pop()!;
      if ('url' in node) checkReference(node.url);
      if ('title' in node && node.title) checkPublicationPlainWebLinks(node.title, checkReference);
      if ('alt' in node && node.alt) checkPublicationPlainWebLinks(node.alt, checkReference);
      if ('label' in node && node.label) checkPublicationPlainWebLinks(node.label, checkReference);
      if ('identifier' in node) checkPublicationPlainWebLinks(node.identifier, checkReference);
      if (node.type === 'code') {
        if (node.lang) checkPublicationPlainWebLinks(node.lang, checkReference);
        if (node.meta) checkPublicationPlainWebLinks(node.meta, checkReference);
        inspectCode?.(
          node.value,
          node.lang ?? undefined,
          codeBlockLineEnding(view, node.position?.start.offset, node.position?.end.offset)
        );
      }
      if (node.type === 'inlineCode') inspectCode?.(node.value);
      if (node.type === 'text' || node.type === 'code' || node.type === 'inlineCode' || node.type === 'html')
        checkPublicationPlainWebLinks(node.value, checkReference);
      if ('children' in node) for (const child of node.children) pending.push(child);
    }
  });
}

export function checkPublicationPlainWebLinks(text: string, checkReference: CheckReference): void {
  for (const [match] of text.matchAll(nestedWebLink)) {
    const link = linkWithoutDelimiters(match);
    // A malformed token in prose can be source syntax, such as a Lean subtype.
    if (!URL.parse(link.startsWith('//') ? 'https:' + link : link)) continue;
    checkReference(link);
  }
}

const referenceBoundary = /[\s<>"']/;
const referenceLimit = 256 * 1024;

/** Check complete URL tokens while retaining only the unfinished token across file reads. */
export function streamPublicationWebLinks(checkReference: CheckReference): (chunk?: string) => void {
  let tail = '';
  return (chunk) => {
    const text = tail + (chunk ?? '');
    let end = text.length;
    if (chunk !== undefined) {
      while (end > 0 && !referenceBoundary.test(text[end - 1]!)) end--;
    }
    checkPublicationPlainWebLinks(text.slice(0, end), checkReference);
    tail = text.slice(end);
    if (tail.length > referenceLimit) {
      if (!tail.matchAll(nestedWebLink).next().done)
        throw new Error('Publication refused because an attachment URL could not be inspected safely.');
      // Keep enough context for a URL opener split across chunks in a long non-URL token.
      tail = tail.slice(-16);
    }
  };
}

/** The HTML source-set grammar keeps commas inside each URL token. */
function* imageSourceReferences(value: string): Generator<string> {
  const whitespace = /[\t\n\f\r ]/;
  let index = 0;
  while (index < value.length) {
    while (index < value.length && (whitespace.test(value[index]!) || value[index] === ',')) index++;
    const start = index;
    while (index < value.length && !whitespace.test(value[index]!)) index++;
    let end = index;
    while (end > start && value[end - 1] === ',') end--;
    if (end > start) yield value.slice(start, end);
    if (end < index) continue;

    // Descriptors end at a comma outside parentheses.
    let depth = 0;
    for (; index < value.length; index++) {
      const char = value[index];
      if (char === ',' && depth === 0) break;
      if (char === '(') depth++;
      if (char === ')' && depth > 0) depth--;
    }
  }
}

// HTML resource and navigation attributes containing one URL. Source sets and URL lists have their own grammar.
const htmlUrlAttributes = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'poster',
  'cite',
  'background',
  'longdesc',
  'usemap',
  'manifest',
  'profile',
  'codebase',
  'classid',
  'icon',
]);

// HTML declarative refresh allows a delay, separator and optional URL= prefix.
function refreshTarget(content: string): string | undefined {
  const delimiter = /^[\t\n\f\r ]*[0-9.]+(?=[\t\n\f\r ,;])[\t\n\f\r ]*[;,]?[\t\n\f\r ]*/.exec(content);
  if (!delimiter) return undefined;
  const target = content.slice(delimiter[0].length).replace(/^url[\t\n\f\r ]*=[\t\n\f\r ]*/i, '');
  const quote = target[0];
  return quote === '"' || quote === "'" ? target.slice(1).split(quote, 1)[0] : target;
}

export function checkPublicationHtmlLinks(
  value: string,
  checkReference: CheckReference,
  checkRendered?: (text: string) => void
): void {
  inspectPublicationEscapes(value, (view) => {
    if (!/<\/?[a-z][a-z0-9:-]*(?:[\s/>])/i.test(view)) return;
    const rendered: string[] = [];
    type Child = DefaultTreeAdapterTypes.ChildNode;
    const pending: { node: Child; visible: boolean; depth: number }[] = [];
    const append = (children: Child[], visible: boolean, depth: number) => {
      for (let index = children.length - 1; index >= 0; index--)
        pending.push({ node: children[index]!, visible, depth });
    };
    append(parseFragment(view).childNodes, true, 0);
    while (pending.length) {
      const { node, visible, depth } = pending.pop()!;
      if (checkRendered && visible && 'value' in node) rendered.push(node.value);
      // Template fragments are inert for rendered text but can store resource destinations.
      if ('content' in node) append(node.content.childNodes, false, depth);
      else if ('childNodes' in node) append(node.childNodes, visible, depth);
      if (!('attrs' in node)) continue;
      for (const { name, value } of node.attrs) {
        if (htmlUrlAttributes.has(name) || (node.tagName === 'object' && name === 'data')) checkReference(value);
        if (name === 'ping' || (node.tagName === 'object' && name === 'archive')) {
          for (const reference of value.split(/\s+/)) if (reference) checkReference(reference);
        }
        if (name === 'srcset' || name === 'imagesrcset') {
          for (const reference of imageSourceReferences(value)) checkReference(reference);
        }
        if (
          name === 'content' &&
          node.tagName === 'meta' &&
          node.attrs.some((attribute) => attribute.name === 'http-equiv' && attribute.value.toLowerCase() === 'refresh')
        ) {
          const target = refreshTarget(value);
          if (target) checkReference(target);
        }
        if (name === 'srcdoc' && node.tagName === 'iframe') {
          if (depth >= 8) throw new Error('Publication refused because embedded HTML exceeds the inspection depth.');
          append(parseFragment(value).childNodes, false, depth + 1);
        }
      }
    }
    checkRendered?.(rendered.join(''));
  });
}
