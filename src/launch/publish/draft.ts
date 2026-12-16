import { publicationDocumentPaths } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import {
  announcementDraft,
  latexBackslashLoss,
  mathDelimiterUse,
  PublicationDraftRule,
  verifyPublicationMarkdown,
} from './readme.ts';

const authoredText = z
  .string()
  .min(1)
  .refine((text) => text.trim().length > 0);
const requiredDocuments = Object.fromEntries(publicationDocumentPaths.map((path) => [path, authoredText])) as Record<
  (typeof publicationDocumentPaths)[number],
  typeof authoredText
>;
export const authoredOutput = z.strictObject({
  slug: z.string(),
  documents: z.strictObject({ ...requiredDocuments, NOTICE: authoredText.nullable() }),
});

const citation = z.strictObject({
  'cff-version': z.literal('1.2.0'),
  title: authoredText,
  message: authoredText,
  authors: z
    .array(z.strictObject({ 'family-names': authoredText, 'given-names': authoredText.optional() }))
    .min(1)
    .refine((authors) => new Set(authors.map((author) => JSON.stringify(author))).size === authors.length),
  license: z.literal('Apache-2.0').optional(),
});

// Check the original JSON after parsing so duplicate keys cannot change what a YAML reader sees.
export function parsePublicationCitation(text: string) {
  const parsed: unknown = JSON.parse(text);
  const objects: Set<string>[] = [];
  const property = /\s*:/y;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    const value = token[0];
    if (value === '{') {
      objects.push(new Set());
    } else if (value === '}') {
      objects.pop();
    } else {
      property.lastIndex = token.index + value.length;
      if (!property.test(text)) continue;
      const name = JSON.parse(value) as string;
      const keys = objects.at(-1)!;
      if (keys.has(name)) throw new Error('Duplicate citation property.');
      keys.add(name);
    }
  }
  return citation.parse(parsed);
}

type Attribution = { author: string; copyright: string };

/** The author gets the same rules at submit and after settlement. Neither pass changes any document bytes. */
export function publicationManuscript(
  documents: Omit<z.infer<typeof authoredOutput>['documents'], 'NOTICE'>,
  { author, copyright }: Attribution
) {
  verifyPublicationMarkdown(documents, copyright);
  let primary: z.infer<typeof citation>['authors'][number] | undefined;
  try {
    primary = parsePublicationCitation(documents['CITATION.cff']).authors[0];
  } catch {
    throw new PublicationDraftRule(
      'publish_citation_format',
      'The model must supply a valid CITATION.cff for the authenticated GitHub account.',
      'Supply a minimal CFF 1.2.0 JSON object with title, message and authors. Use only the instructed fields and no duplicate keys or authors.',
      'CITATION.cff'
    );
  }
  if (!primary || [primary['given-names'], primary['family-names']].filter(Boolean).join(' ') !== author)
    throw new PublicationDraftRule(
      'publish_citation_author',
      'CITATION.cff must credit the authenticated GitHub account as its first author.',
      'The first author’s given-names (if any) and family-names joined by one space must match the supplied author exactly.',
      'CITATION.cff'
    );
  const lost = latexBackslashLoss(documents);
  if (lost) {
    const detail = lost.found.startsWith('U+') ? 'a ' + lost.found + ' control character' : lost.found;
    throw new PublicationDraftRule(
      'publish_latex_escape',
      'A formula in ' + lost.document + ' lost a LaTeX backslash (' + detail + ') when the model returned it.',
      'A formula lost a LaTeX backslash (' +
        detail +
        '). In the tool’s JSON, write each LaTeX backslash as `\\\\` (for example `\\\\qquad`, `\\\\frac`, `\\\\theta`).',
      lost.document
    );
  }
  // The README's own display-math rule speaks first; this one covers inline math and every other document.
  const announcement = announcementDraft(documents['README.md'], copyright);
  const delimited = mathDelimiterUse(documents);
  if (delimited)
    throw new PublicationDraftRule(
      'publish_math_delimiter',
      delimited.document + ' writes math between ' + delimited.delimiters + ', which GitHub shows as raw text.',
      delimited.document +
        ' has ' +
        (delimited.count === 1 ? 'a formula' : delimited.count + ' formulas') +
        ' between ' +
        delimited.delimiters +
        ', which GitHub shows as raw text. Write inline math as $…$ and each displayed formula between lines holding only $$, in every .md document.',
      delimited.document
    );
  return announcement;
}

/** The prepared author request holds the bindings. A synthetic route check asks for placeholders only. */
export function publicationSubmissionCheck(user: string) {
  const line = /^Current date: [^\n]+\n\nTask input \(JSON\):\n([^\n]+)/u.exec(user)?.[1];
  if (!line) throw new Error('Missing publication task input.');
  const input = JSON.parse(line) as unknown;
  if (z.object({ routeCheck: z.literal(true) }).safeParse(input).success) return null;
  const attribution = z.object({ author: authoredText, copyright: authoredText }).parse(input);
  return (output: Record<string, unknown>) => {
    // The transport schema and output bindings have already checked the normalized envelope.
    const parsed = authoredOutput.shape.documents.safeParse(output.documents);
    if (!parsed.success)
      return {
        issue: { path: 'documents', rule: 'publish_documents' },
        reply:
          'rejected\ndocuments: publish_documents\nSupply nonblank text for every required document and submit the complete draft again.',
      };
    const { NOTICE: _notice, ...documents } = parsed.data;
    try {
      publicationManuscript(documents, attribution);
    } catch (error) {
      // A deeply nested document can exhaust the renderer's stack. Never echo its exception or
      // let a malformed draft take the submit server down with it.
      if (!(error instanceof PublicationDraftRule))
        return {
          issue: { path: 'documents', rule: 'publish_markdown' },
          reply:
            'rejected\ndocuments: publish_markdown\nCould not parse the Markdown. Simplify deeply nested lists or quotes and submit the complete draft again.',
        };
      return {
        issue: { path: 'documents.' + error.document, rule: error.rule },
        reply:
          'rejected\n' +
          error.document +
          ': ' +
          error.rule +
          '\n' +
          error.fix +
          ' Submit the complete corrected draft again.',
      };
    }
    return undefined;
  };
}
