import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { verifyClaimScopeSchema } from '@coldharvest/contracts/go-v2';
import { LookupUnavailable, publicReference, readPublicLookup, type LookupReader } from './novelty-http.ts';
import { arxivHistoryRevision, citedPaperHtmlText } from './publish/paper.ts';
import { citedPaperText } from './publish/paper-pdf.ts';

import { declarationAt, firstBoundary } from './verification-citation-headings.ts';
import {
  type CitedLabel,
  citedLabels,
  kindBefore,
  kindNear,
  labelEnd,
  maxCitedLabels,
  unnumberedDeclarations,
} from './verification-citation-locators.ts';
import { citedDefinitions } from './verification-definitions.ts';

type Citation = z.infer<typeof verifyClaimScopeSchema>['hypotheses'][number];
export const citationSources = z
  .array(
    z.strictObject({
      citationUrl: z.string(),
      source: z
        .strictObject({
          url: z.string(),
          sha256: z.string().regex(/^[a-f0-9]{64}$/u),
          // Up to three occurrences of one label, or the declaration of each label a plural locator names.
          excerpts: z.array(z.string()).min(1).max(maxCitedLabels),
          documentHeader: z.string().optional(),
          definitions: z
            .array(z.strictObject({ term: z.string(), passage: z.string().nullable() }))
            .max(10)
            .optional(),
          unsearchedTerms: z.array(z.string()).optional(),
        })
        .nullable(),
      /** Why a null source was not read. Absent on evidence saved before the reason was kept. */
      unread: z.string().optional(),
    })
  )
  .max(8);

type Occurrence = { pos: number; end: number; declaration: boolean; lineStart: boolean };

const passageAt = (text: string, pos: number) => {
  let start = Math.max(0, pos - 160);
  let end = pos + 1600;
  if (start && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start--;
  if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end++;
  return text.slice(start, end);
};
const statementAt = (text: string, { pos, end }: Occurrence) => {
  const body = text.slice(end, pos + 1600);
  return body.slice(0, firstBoundary(body));
};

/**
 * Every place a label occurs, best first. A cited kind must be the paper's: “Theorem 1.2” is not read from an edition
 * that has only a Lemma 1.2 or a Section 1.2. A named label counts only behind its kind word, in its own case.
 */
function occurrences(text: string, { label, kind, named }: CitedLabel): Occurrence[] {
  const needle = label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const matches = text.matchAll(new RegExp('(?<![\\p{L}\\p{N}.])' + needle + labelEnd, named ? 'gu' : 'giu'));
  const candidates = Array.from(matches, ({ index: pos }) => {
    const prefix = kindBefore.exec(text.slice(Math.max(0, pos - 30), pos));
    const start = pos - (prefix?.[0].length ?? 0);
    const lineStart = /(?:^|\n) ?$/u.test(text.slice(Math.max(0, start - 2), start));
    const end = pos + label.length;
    const declaration = declarationAt(text, start, end);
    const near = kind ? kindNear(text, pos, end) : null;
    const rightKind = !kind || near === kind;
    return { pos, end, near, rightKind, labeled: Boolean(prefix), lineStart, declaration };
  }).filter(({ near, labeled, rightKind }) =>
    named ? labeled && rightKind : rightKind || near === null || near === 'unknown'
  );
  if (kind && !candidates.some(({ near, rightKind }) => rightKind || near === 'unknown')) return [];
  // Labeled declarations outrank any bare numeric match, even for a user-supplied numeric locator.
  candidates.sort(
    (a, b) =>
      Number(b.rightKind) - Number(a.rightKind) ||
      Number(b.labeled) - Number(a.labeled) ||
      Number(b.declaration) - Number(a.declaration) ||
      Number(b.lineStart) - Number(a.lineStart)
  );
  return candidates.map(({ pos, end, rightKind, labeled, lineStart, declaration }) => ({
    pos,
    end,
    lineStart,
    declaration: rightKind && declaration && (labeled || !kind),
  }));
}

// The locator can occur in a cross-reference before the theorem itself. Give the reviewer
// several occurrences, with enough surrounding text to distinguish the statement from a mention.
function excerpts(text: string, theorem: string): { statement: string; passages: string[]; missing?: string } {
  const normalized = text.replace(/[^\S\n]+/gu, ' ').replace(/\n+/gu, '\n');
  const cited = citedLabels(theorem);
  const missed = (reason = '') => ({ statement: '', passages: [], missing: theorem + (reason && ' (' + reason + ')') });
  if (cited === 'unsupported') return missed('not a form of reference that is read');
  const one = (found: Occurrence[]) => {
    const chosen = found.find(({ declaration }) => declaration);
    return {
      statement: chosen ? statementAt(normalized, chosen) : '',
      passages: found.slice(0, 3).map(({ pos }) => passageAt(normalized, pos)),
    };
  };
  if (cited && cited.labels.length > 1) {
    // Every result a plural locator names is part of the citation: one that is missing, or only mentioned, leaves it
    // unread rather than read in part. A declaration opens its line; a sentence can end in “… by Theorem 1.3.”
    const declared = cited.labels.map((label) =>
      occurrences(normalized, label).find(({ declaration, lineStart }) => declaration && lineStart)
    );
    const missing = cited.labels.filter((_, i) => !declared[i]).map(({ label }) => label);
    if (missing.length) return missed(missing.join(', '));
    return {
      statement: declared.map((found) => statementAt(normalized, found!)).join('\n'),
      passages: declared.map((found) => passageAt(normalized, found!.pos)),
    };
  }
  if (cited?.labels.length) {
    const [label] = cited.labels as [CitedLabel];
    const found = occurrences(normalized, label);
    // A numeral or a letter is too common to be read from a mention alone.
    return label.named && !found.some(({ declaration }) => declaration) ? missed() : one(found);
  }
  if (cited?.unnumbered) {
    const found = unnumberedDeclarations(normalized, cited.unnumbered)
      .filter(
        ({ start, end }) =>
          declarationAt(normalized, start, end) && !/\bthe\s*$/iu.test(normalized.slice(0, start).slice(-12))
      )
      .map(({ start, end }) => ({ pos: start, end, declaration: true, lineStart: true }));
    // A paper can state its main theorem twice, in the introduction and before the proof.
    if (found.length === 1 || (found.length && cited.unnumbered.main)) return one(found);
    // Nothing in the locator says which of several is meant, and a bare “Theorem” is found in every numbered one.
    if (!cited.unnumbered.main) return missed(found.length ? 'more than one is unnumbered' : '');
  }
  return one(occurrences(normalized, { label: theorem.trim(), kind: undefined, named: false }));
}

const arxivHost = (url: URL) => ['arxiv.org', 'www.arxiv.org', 'export.arxiv.org'].includes(url.hostname);
const arxivId = (url: URL) =>
  arxivHost(url) ? /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/u.exec(url.pathname)?.[1] : undefined;

// Give a new draft the edition of the actual theorem link in its archived proof.
export async function archivedCitationEditions(
  files: readonly { source: string }[],
  signal: AbortSignal,
  read: LookupReader = readPublicLookup
) {
  const references = new Map<string, string>();
  for (const { source } of files) {
    for (const match of source.matchAll(/\[([^\]\n]{1,1000})\]\((https:\/\/[^\s()]{1,2000})\)/giu)) {
      if (!/\b(?:theorem|thm|lemma|proposition|corollary)\b/iu.test(match[1]!)) continue;
      const url = publicReference(match[2]);
      const id = url && arxivId(url);
      if (!id || !/^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v[1-9]\d*)?$/iu.test(id)) continue;
      references.set(id, url.href);
      if (references.size === 4) break;
    }
    if (references.size === 4) break;
  }
  const editions = [];
  for (const [id, linkedUrl] of references) {
    let versioned = id;
    if (!/v\d+$/u.test(id)) {
      try {
        const reply = await read(new URL('https://arxiv.org/abs/' + id), {
          signal,
          accept: 'text/html',
          maxBytes: 512 * 1024,
        });
        if (arxivId(reply.url) !== id) continue;
        const revision = arxivHistoryRevision(reply.body.toString('utf8'), id);
        if (!revision) continue;
        versioned += revision;
      } catch {
        signal.throwIfAborted();
        continue;
      }
    }
    editions.push({ linkedUrl, edition: 'arXiv:' + versioned, url: 'https://arxiv.org/pdf/' + versioned });
  }
  return editions;
}

/** The one edition a citation names, as a public address the review can fetch; null when it names none. */
export function pinnedCitationUrl(citation: Pick<Citation, 'url' | 'edition'>) {
  const url = publicReference(citation.url);
  if (!url || !arxivHost(url)) return url;
  const id = arxivId(url);
  if (!id) return null;
  const urlVersion = /v([1-9]\d*)$/u.exec(id)?.[1];
  const editions = new Set(
    [...citation.edition.matchAll(/(?:\b(?:v(?:ersion)?\.?\s*|revision\s+)|(?<=\d)v)([1-9]\d*)\b/giu)].map((m) => m[1]!)
  );
  if (urlVersion) editions.add(urlVersion);
  if (editions.size !== 1) return null;
  const pinned = urlVersion ? id : id + 'v' + [...editions][0];
  url.pathname = (url.pathname.startsWith('/html/') ? '/html/' : '/pdf/') + pinned;
  return url;
}

export function citationEditionMatches(citation: Pick<Citation, 'url' | 'edition'>, resolved: string) {
  const expected = pinnedCitationUrl(citation);
  const actual = publicReference(resolved);
  if (!expected || !actual) return false;
  if (arxivHost(expected) || arxivHost(actual))
    return arxivId(expected) !== undefined && arxivId(expected) === arxivId(actual);
  return true; // The reviewer compares the publisher's locator and document header against the named edition.
}

export async function readCitationSources(
  hypotheses: readonly Citation[],
  signal: AbortSignal,
  read: LookupReader = readPublicLookup
) {
  const evidence: z.infer<typeof citationSources> = [];
  let unavailable: string | null = null;
  let retryMessage: string | null = null;
  // The stop a publisher's refusal set; it is the reported stop only if no later stop replaced it.
  let refusal: string | null = null;
  // A lookup that may succeed on a later try (a network or server failure): the citation is not final.
  let transient = false;
  for (const citation of hypotheses) {
    const { url: citationUrl, theorem } = citation;
    let source: (typeof evidence)[number]['source'] = null;
    // Why this citation was not read, kept with its evidence for the reviewer and the record.
    let unread: string | null = null;
    try {
      const url = pinnedCitationUrl(citation);
      if (url) {
        const reply = await read(url, {
          signal,
          maxBytes: 8 * 1024 * 1024,
          accept: 'application/pdf, text/html, text/plain',
        });
        if (!citationEditionMatches(citation, reply.url.href)) {
          unavailable = 'The retrieved source does not identify the cited edition.';
          evidence.push({ citationUrl, source: null, unread: unavailable });
          continue;
        }
        const type = String(reply.headers['content-type'] ?? '')
          .split(';')[0]
          ?.trim()
          .toLowerCase();
        const text = reply.body.subarray(0, 5).equals(Buffer.from('%PDF-'))
          ? await citedPaperText(reply.body, signal).catch(() => {
              signal.throwIfAborted();
              retryMessage =
                process.platform === 'darwin'
                  ? 'The confined PDFKit reader could not extract this citation. Check the PDF and the sandbox before retrying.'
                  : 'The local PDF reader could not extract this citation. Check Poppler and the sandbox before retrying.';
              throw new Error(retryMessage);
            })
          : type === 'text/plain'
            ? reply.body.toString('utf8')
            : type === 'text/html' || type === 'application/xhtml+xml'
              ? citedPaperHtmlText(reply.body.toString('utf8'))
              : '';
        const { passages, statement, missing } = excerpts(text, theorem);
        if (passages.length)
          source = {
            url: reply.url.href,
            sha256: createHash('sha256').update(reply.body).digest('hex'),
            excerpts: passages,
            ...citedDefinitions(text, statement, citation.statement),
            documentHeader: text
              .trimStart()
              .slice(0, 1400)
              .replace(/[\uD800-\uDBFF]$/u, ''),
          };
        else unread = 'The cited edition did not supply a readable statement at ' + (missing ?? theorem) + '.';
      } else
        unread = unavailable =
          'The citation lacks a usable public locator for the specified edition. An arXiv citation must identify one consistent revision.';
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof LookupUnavailable &&
        ((error.status !== null &&
          error.status >= 400 &&
          error.status < 500 &&
          ![408, 425, 429].includes(error.status)) ||
          error.message === 'Response exceeded the lookup size limit.')
      ) {
        unread = unavailable = 'The cited edition was unavailable for independent review. ' + error.message;
        if (error.status === 401 || error.status === 403) refusal = unavailable;
      } else transient = true;
    }
    if (unread) unavailable ??= unread;
    evidence.push({ citationUrl, source, ...(unread && { unread }) });
  }
  // A publisher refused the reported edition: a new draft can cite an open one.
  return {
    citations: evidence,
    unavailable,
    retryMessage,
    transient,
    refused: unavailable !== null && unavailable === refusal,
  };
}
