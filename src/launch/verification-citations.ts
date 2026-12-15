import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { verifyClaimScopeSchema } from '@coldharvest/contracts/go-v2';
import { LookupUnavailable, publicReference, readPublicLookup, type LookupReader } from './novelty-http.ts';
import { arxivHistoryRevision, citedPaperHtmlText } from './publish/paper.ts';
import { citedPaperText } from './publish/paper-pdf.ts';

import { declarationAt, firstBoundary } from './verification-citation-headings.ts';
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
          excerpts: z.array(z.string()).min(1).max(3),
          documentHeader: z.string().optional(),
          definitions: z
            .array(z.strictObject({ term: z.string(), passage: z.string().nullable() }))
            .max(10)
            .optional(),
          unsearchedTerms: z.array(z.string()).optional(),
        })
        .nullable(),
    })
  )
  .max(8);

// The locator can occur in a cross-reference before the theorem itself. Give the reviewer
// several occurrences, with enough surrounding text to distinguish the statement from a mention.
function excerpts(text: string, theorem: string) {
  const normalized = text.replace(/[^\S\n]+/gu, ' ').replace(/\n+/gu, '\n');
  // A section or publication year can precede the actual theorem locator.
  const label = /\b(theorem|thm|lemma|proposition|prop|corollary|cor)\.?\s+((?:[a-z]\.)?\d+(?:\.\d+)*[a-z]?)\b/iu;
  const bare = /^((?:[a-z]\.)?\d+(?:\.\d+)*[a-z]?)\b/iu;
  const requested = label.exec(theorem);
  // All supported abbreviations share the initial of their declaration kind.
  const requestedKind = requested?.[1]?.[0]?.toLowerCase();
  const locator = requested?.[2] ?? bare.exec(theorem.trim())?.[1] ?? theorem.trim();
  const needle = locator.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const matches = normalized.matchAll(new RegExp('(?<![\\p{L}\\p{N}.])' + needle + '(?![\\p{L}\\p{N}]|\\.\\d)', 'giu'));
  const hits = Array.from(matches, (m) => m.index);
  const candidates = hits.map((pos) => {
    const prefix = /(theorem|thm|lemma|proposition|prop|corollary|cor)\.?\s*$/iu.exec(
      normalized.slice(Math.max(0, pos - 30), pos)
    );
    const start = pos - (prefix?.[0].length ?? 0);
    const lineStart = /(?:^|\n) ?$/u.test(normalized.slice(Math.max(0, start - 2), start));
    const declaration = declarationAt(normalized, start, pos + locator.length);
    const rightKind = !requestedKind || prefix?.[1]?.[0]?.toLowerCase() === requestedKind;
    return { pos, rightKind, labeled: Boolean(prefix), lineStart, declaration };
  });
  // Labeled declarations outrank any bare numeric match, even for a user-supplied numeric locator.
  candidates.sort(
    (a, b) =>
      Number(b.rightKind) - Number(a.rightKind) ||
      Number(b.labeled) - Number(a.labeled) ||
      Number(b.declaration) - Number(a.declaration) ||
      Number(b.lineStart) - Number(a.lineStart)
  );
  const positions = candidates.slice(0, 3).map(({ pos }) => pos);
  const chosen = candidates.find((c) => c.rightKind && c.declaration && (c.labeled || locator === theorem.trim()));
  const body = chosen ? normalized.slice(chosen.pos + locator.length, chosen.pos + 1600) : '';
  const statement = body.slice(0, firstBoundary(body));
  const passages = positions.map((pos) => {
    let start = Math.max(0, pos - 160);
    let end = pos + 1600;
    if (start && normalized.charCodeAt(start) >= 0xdc00 && normalized.charCodeAt(start) <= 0xdfff) start--;
    if (normalized.charCodeAt(end) >= 0xdc00 && normalized.charCodeAt(end) <= 0xdfff) end++;
    return normalized.slice(start, end);
  });
  return { statement, passages };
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

function pinnedCitationUrl(citation: Pick<Citation, 'url' | 'edition'>) {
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
          evidence.push({ citationUrl, source: null });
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
        const { passages, statement } = excerpts(text, theorem);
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
        else unavailable ??= 'The cited edition did not supply a readable statement at ' + theorem + '.';
      } else
        unavailable =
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
        unavailable = 'The cited edition was unavailable for independent review. ' + error.message;
        if (error.status === 401 || error.status === 403) refusal = unavailable;
      } else transient = true;
    }
    evidence.push({ citationUrl, source });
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
