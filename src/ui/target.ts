// go-v1.7 `target`: terminal wording for a resolver proposal. Every server and model string is untrusted
// terminal text: each line here is plain text that LocalUi sanitizes again before display, and the
// participant's raw description is never echoed into these status lines. Only the separate submitted-text echo
// (issue 46) shows it, exactly and once per submission, before it is sent.
import type { TargetProposal } from '@coldharvest/contracts/go-v1';
import { sanitizeTerminalText, textCells } from '../text.ts';
import { selectedReasons } from './selected.ts';
import type { TargetDecision, TargetRecoveryChoice } from '../workflow/target.ts';

/**
 * One entry per display block. `exact` blocks are the confirmed content itself: shown with their own line breaks,
 * leading indentation and spacing intact (never word-reflowed), so Yes authorizes exactly what was displayed.
 */
export type ProposalLine = { text: string; exact?: boolean };

// Yes binds the unmodified text by digest, so nothing in a confirmed block may be hidden: controls, bidi and other
// invisible (default-ignorable) characters are shown as visible tokens instead of being stripped.
const reveal = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu, (c) =>
    c === '\n' || c === '\t' ? c : `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`
  );
// Never truncated: every field shown is part of what Yes confirms, and the contract already bounds each field's length.
const whole = Number.MAX_SAFE_INTEGER;
const one = (value: string) => sanitizeTerminalText(reveal(value), { maxLength: whole });
const block = (label: string, value: string): ProposalLine[] => [
  { text: `${label}:` },
  { text: sanitizeTerminalText(reveal(value), { maxLength: whole, multiline: true }), exact: true },
];
// The same two renderings for the go-v2 proposal (`src/launch/proposal.ts`).
export { one as exactLine, block as exactBlock };

export function proposalLines(proposal: TargetProposal, remaining: number): ProposalLine[] {
  const lines: ProposalLine[] = [];
  if (proposal.outcome === 'resolved') {
    const target = proposal.target!,
      binding = proposal.binding!;
    lines.push({
      text: binding.created
        ? `Proposed new catalog problem CH-${binding.problemNo}, recorded from your description (difficulty not assessed): ${one(target.title)}`
        : `Proposed existing catalog problem CH-${binding.problemNo}: ${one(target.title)}`,
    });
    lines.push(...block('Exact statement', target.statement));
    lines.push(...block('Assumptions', target.assumptions));
    lines.push(...block('Resolution criterion', target.resolutionCriteria));
    lines.push({ text: `Scope: ${one(target.scope)}` });
    for (const source of target.sources)
      lines.push({
        text: `Source: ${one(source.title ?? 'Untitled source')} — ${one(source.url)}${source.locator ? ` (${one(source.locator)})` : ''}`,
      });
    const attempts = proposal.attempts!;
    lines.push({
      text: `Your earlier attempts on this problem: ${attempts.own}.${attempts.others ? ` Other recorded attempts: ${attempts.others}.` : ''}`,
    });
    const admission = proposal.admission!;
    lines.push({
      text:
        admission.state === 'eligible'
          ? 'Yes starts one new attempt on exactly this statement: a fresh prior-resolution screen, then the same independent solves and critiques as go. Nothing else will be attempted.'
          : `Yes records an attempt that will not start: ${selectedReasons[admission.reason!]}. Nothing else will be attempted.`,
    });
  } else {
    lines.push({
      text:
        proposal.outcome === 'ambiguous'
          ? 'Your description could mean more than one problem. Nothing has been chosen.'
          : 'Your description does not yet identify one exact problem. Nothing has been chosen.',
    });
    lines.push(...block(proposal.outcome === 'ambiguous' ? 'Question' : 'Missing', proposal.note!));
    for (const alternative of proposal.alternatives)
      lines.push(...block('Possible reading', `${alternative.summary}\nHow it differs: ${alternative.distinction}`));
    for (const match of proposal.matches)
      lines.push({ text: `Overlapping catalog problem CH-${match.problemNo}: ${one(match.title)}` });
  }
  if (proposal.outcome === 'resolved' && proposal.note) lines.push(...block('Resolver note', proposal.note));
  lines.push({
    text: remaining
      ? `You can edit and resubmit your description ${remaining} more time${remaining === 1 ? '' : 's'}.`
      : proposal.outcome === 'resolved'
        ? 'No more edits are allowed for this target; you can confirm or decline.'
        : 'No more edits are allowed for this target; you can only decline it.',
  });
  return lines;
}

/**
 * The display caps for the echo of a submitted description. The editor shows only one sliding row, so the echo is
 * the participant's view of what the resolver received. They never limit what is sent: the full text (at most
 * 32 KiB) is always submitted, and what is not shown is named in an explicit note. Both caps apply because a
 * terminal paste can use CR line breaks or be one very long line.
 */
export const submittedDisplayLines = 40;
export const submittedDisplayCharacters = 4000;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Echo of the exact text just submitted, before any request: a size header, then the text with the same reveal and
 * exact-display rendering as a proposal (every control or format character becomes a visible token; indentation and
 * line breaks are kept). LF, CRLF and CR all end a line (terminals commonly paste CR); a CR stays visible as a token.
 */
export function submittedLines(text: string): ProposalLine[] {
  const rows: { content: string; cr: boolean }[] = [];
  const breaks = /\r\n|\r|\n/g;
  for (let at = 0; ; ) {
    breaks.lastIndex = at;
    const next = breaks.exec(text);
    if (!next) {
      rows.push({ content: text.slice(at), cr: false });
      break;
    }
    rows.push({ content: text.slice(at, next.index), cr: next[0].includes('\r') });
    at = next.index + next[0].length;
    // A final line break ends the last line; it does not start an empty one.
    if (at === text.length) break;
  }
  const shown: string[] = [];
  let budget = submittedDisplayCharacters,
    cut = false,
    partial = false;
  for (const row of rows.slice(0, submittedDisplayLines)) {
    // The budget is in rendered terminal cells: a tab costs its expansion to the next 8-column stop, as in
    // LocalUi.exact. Units are whole grapheme clusters (combining marks stay with their base) with hidden
    // characters already shown as tokens; a partially shown line stops before the unit that would pass it.
    const tokens = [
      ...Array.from(graphemes.segment(row.content), ({ segment }) => reveal(segment)),
      ...(row.cr ? [reveal('\r')] : []),
    ];
    let line = '',
      column = 0;
    for (const token of tokens) {
      const width = token === '\t' ? 8 - (column % 8) : textCells(token);
      if (width > budget) {
        cut = true;
        break;
      }
      line += token;
      column += width;
      budget -= width;
    }
    if (cut) {
      // A row with nothing shown is counted as hidden, never displayed as a blank line.
      if (line) shown.push(line);
      partial = line !== '';
      break;
    }
    shown.push(line);
  }
  const hidden = rows.length - shown.length;
  const more = `${hidden} more line${hidden === 1 ? '' : 's'}`;
  const bytes = Buffer.byteLength(text);
  return [
    {
      text: `Submitted (${rows.length} line${rows.length === 1 ? '' : 's'}, ${bytes} byte${bytes === 1 ? '' : 's'}):`,
    },
    {
      text: sanitizeTerminalText(shown.join('\n'), { maxLength: whole, multiline: true }),
      exact: true,
    },
    ...(partial
      ? [
          {
            text: `(The rest of line ${shown.length}${hidden ? ` and ${more}` : ''} not shown; the full text was submitted.)`,
          },
        ]
      : hidden
        ? [{ text: `(${more} not shown; the full text was submitted.)` }]
        : []),
  ];
}

/** go-v1.8 (#46) choices after a resolver call ended without a proposal. */
export const recoveryLabels: Record<TargetRecoveryChoice, string> = {
  restart: 'Restart — resolve my same description again (counts as a submission)',
  withdraw: 'Withdraw — end this target without attempting anything',
  later: 'Later — leave it paused for now',
};

export const decisionLabels: Record<TargetDecision, string> = {
  confirm: 'Yes — attempt exactly this problem',
  revise: 'No — edit my description',
  decline: 'Decline — end without attempting anything',
};
