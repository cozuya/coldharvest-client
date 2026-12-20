// V3 (CH-119): the approved main file is the client's, not the formalizer's to rewrite. CH-119's statement was
// approved with a legacy header (`import Mathlib`) and `<;> group` inside a definition's proof fields. The final
// `--wfail` build refuses both (a module-system warning and two linter warnings), so the formalizer had to change
// them, and could not see that the module header makes Lean build other auxiliary proof lemmas from those
// definitions, so another exact table: the request named the approved source only by its hash.
//
// The client prepares generated statements with `proofMainSource` before review (CH-186214). It rechecks the
// exact table before proof, deriving a separate table only for older conversions. The rule, checked before any
// build: the main file is that text with its one `sorry` replaced by the proof. Import lines may be added to its
// header, helper declarations may be written just before the main theorem (after every approved definition, so they
// cannot change one), and the tactic proofs (`by` blocks) inside definitions may change to fix a warning. The final
// check compares the elaborated tables exactly, so such a fix must leave them as approved.
import { auditVerificationSource } from './verification-snapshot.ts';

/** The approved main file, cut where the formalizer may write. */
type Layout = {
  /** The header's commands (`module` and imports), one per line, in order. */
  headerCommands: string[];
  /** From the end of the header up to the main theorem's block. */
  body: string;
  /**
   * The main theorem's block, with its doc comment, up to its `sorry` (without the space before it), or up to its `:=`
   * when a `by` opens the proof (#156 V3-4).
   */
  theorem: string;
  /** Where its declaration (attributes, modifiers, `theorem`) starts in `theorem`: code, never a comment. */
  declarationAt: number;
  /** Everything after the `sorry`, without the space around it. */
  tail: string;
};

const headerLine = /^[ \t]*(?:module|(?:public[ \t]+)?(?:meta[ \t]+)?import[ \t]+[^\s]+)\s*$/u;
const identifierPart = "[\\p{L}\\p{N}_'!?]";
const byToken = new RegExp(`(?<!${identifierPart}|\\.)by(?!${identifierPart})`, 'u');
/** Packages of the pinned toolchain built for the module system: a legacy file importing them gets a warning. */
/** The version of `proofMainSource`'s conversion, recorded with every table derived from it. */
export const moduleConversion = 'module-v1';
const modulePackages = /^(?:Mathlib|Batteries|Aesop|Qq|Plausible|ProofWidgets|ImportGraph|LeanSearchClient)(?:\.|$)/u;

export function codeOf(source: string): string | null {
  try {
    const { code } = auditVerificationSource(Buffer.from(source), true);
    // Comments and literals are blanked in place, so offsets agree with the source.
    return code.length === source.length ? code : null;
  } catch {
    return null;
  }
}

type HeaderCommand = { text: string; start: number };

/**
 * Where the header ends: after its last `module` or import line, with the blank and comment lines before it. Each
 * command is read from the code (comments blanked) with its offset in the source.
 */
function headerEnd(code: string): { end: number; commands: HeaderCommand[] } {
  let at = 0;
  let end = 0;
  const commands: HeaderCommand[] = [];
  while (at < code.length) {
    const next = code.indexOf('\n', at);
    const stop = next === -1 ? code.length : next + 1;
    const line = code.slice(at, stop);
    if (headerLine.test(line)) {
      const indent = /^[ \t]*/u.exec(line)![0].length;
      commands.push({ text: line.trim().replace(/[ \t]+/gu, ' '), start: at + indent });
      end = stop;
    } else if (line.trim()) break;
    at = stop;
  }
  return { end, commands };
}

/**
 * The main file every proof round starts from. A legacy header importing a module-system package (the pinned
 * Mathlib) cannot pass the final `--wfail` build, so it gains `module` before its first command, each import becomes
 * public, and the rest of the file goes in `@[expose] public section`, which keeps every definition public and
 * unfoldable for Verification.lean. Comments and line endings are kept. Any other approved file is used as it is.
 */
/** The text the module-form conversion adds, each at an offset of the original, in order. */
function moduleInsertions(statement: string, anyImports: boolean): { at: number; text: string }[] {
  const code = codeOf(statement);
  if (code === null) return [];
  const { end, commands } = headerEnd(code);
  if (commands.some(({ text }) => text === 'module')) return [];
  // #192 W8b: a supplied legacy file with no imports (the prelude alone) gains its module header too.
  if (!commands.length) return anyImports ? [{ at: 0, text: 'module\n\n@[expose] public section\n\n' }] : [];
  const imports = commands.map(({ text }) => /^(?:public )?(?:meta )?import (\S+)$/u.exec(text)?.[1] ?? '');
  // #192 W8b: a supplied file in legacy form is converted whatever it imports (its Verification.lean imports the
  // main module), and only into a copy for the person to review.
  if (!anyImports && !imports.some((name) => modulePackages.test(name))) return [];
  const newline = statement.slice(0, end).endsWith('\r\n') ? '\r\n' : '\n';
  const insertions = commands.flatMap(({ text, start }, index) => {
    const added = (index === 0 ? 'module' + newline : '') + (text.startsWith('public ') ? '' : 'public ');
    return added ? [{ at: start, text: added }] : [];
  });
  const header = statement.slice(commands.at(-1)!.start, end);
  insertions.push({
    at: end,
    text: (header.endsWith('\n') ? '' : newline) + newline + '@[expose] public section' + newline,
  });
  return insertions;
}

export function proofMainSource(statement: string, anyImports = false): string {
  let converted = '';
  let at = 0;
  for (const insertion of moduleInsertions(statement, anyImports)) {
    converted += statement.slice(at, insertion.at) + insertion.text;
    at = insertion.at;
  }
  return converted + statement.slice(at);
}

/**
 * #179 (B2 panel): where a position Lean reports in `proofMainSource(statement)` is in `statement`, the file the
 * drafter wrote. Lines count from 1; a column counts code points, as Lean's do, and keeps Lean's base. A position in
 * added text is the original position after it; a column-less one maps its line.
 */
export function moduleSourcePosition(
  statement: string,
  line: number,
  column: number | null,
  anyImports = false
): { line: number; column: number | null } {
  const insertions = moduleInsertions(statement, anyImports);
  if (!insertions.length) return { line, column };
  const converted = proofMainSource(statement, anyImports);
  let offset = 0;
  for (let at = 1; at < line; at++) {
    const next = converted.indexOf('\n', offset);
    if (next < 0) return { line, column };
    offset = next + 1;
  }
  for (let left = column ?? 0; left > 0 && offset < converted.length && converted[offset] !== '\n'; left--)
    offset += converted.codePointAt(offset)! > 0xffff ? 2 : 1;
  let shift = 0;
  for (const { at, text } of insertions) {
    const start = at + shift;
    if (offset < start) break;
    shift += text.length;
    if (offset < start + text.length) offset = start + text.length;
  }
  const original = offset - shift;
  const before = statement.slice(0, original);
  const lineStart = before.lastIndexOf('\n') + 1;
  return {
    line: before.split('\n').length,
    column: column === null ? null : [...statement.slice(lineStart, original)].length,
  };
}

function layout(source: string, declaration: string): Layout | null {
  const code = codeOf(source);
  if (code === null) return null;
  const sorries = [...code.matchAll(new RegExp(`(?<!${identifierPart}|\\.)sorry(?!${identifierPart})`, 'gu'))];
  if (sorries.length !== 1) return null;
  const sorry = sorries[0]!.index;
  const { end, commands } = headerEnd(code);
  // The main theorem: the last `theorem` or `lemma` command before the `sorry` whose name ends the declaration's
  // name.
  const theorems = [
    ...code
      .slice(0, sorry)
      .matchAll(
        /^[ \t]*(?:@\[[^\]\n]*\][ \t\n]*)?(?:(?:public|private|protected|noncomputable)[ \t]+)*(?:theorem|lemma)[ \t\n]+([^\s:({[]+)/gmu
      ),
  ];
  const main = theorems.at(-1);
  // A universe suffix (`t.{u}`) is not part of the name.
  const name = main?.[1]?.replace(/\.$/u, '').replace(/«|»/gu, '');
  if (!main || !name || !(declaration === name || declaration.endsWith('.' + name)) || main.index < end) return null;
  // The theorem's block starts on the line after the last code before it, so its doc comment belongs to it.
  const before = code.slice(0, main.index).trimEnd();
  const newline = before.length <= end ? end - 1 : code.indexOf('\n', before.length);
  if (before.length > end && newline < 0) return null;
  const block = newline + 1;
  if (block > main.index) return null;
  // #156 V3-4: an approved `by` that opens the proof (found in the code, comments blanked) belongs to the proof, so a
  // term-mode proof may replace `by sorry`.
  const opening = /:=\s*by\s*$/u.exec(code.slice(block, sorry));
  const statementEnd = opening ? block + opening.index + ':='.length : sorry;
  return {
    headerCommands: commands.map(({ text }) => text),
    body: source.slice(end, block),
    // The proof that replaces the `sorry` may start on the same line or the next: the space around it is its own.
    theorem: source.slice(block, statementEnd).trimEnd(),
    declarationAt: main.index + /^[ \t]*/u.exec(main[0])![0].length - block,
    tail: source.slice(sorry + 'sorry'.length).trim(),
  };
}

/**
 * The text with the tactic proofs inside it left out, line by line: a line with `by` keeps what precedes the proof,
 * and the more deeply indented lines after it (the rest of that proof) are dropped. Trailing spaces are ignored.
 */
function withoutTacticProofs(text: string): string[] {
  const code = (codeOf(text) ?? text).split('\n');
  const lines: string[] = [];
  let proofIndent: number | null = null;
  text.split('\n').forEach((line, index) => {
    const masked = code[index] ?? '';
    const indent = /^[ \t]*/u.exec(line)![0].length;
    if (proofIndent !== null) {
      if (!masked.trim() || indent > proofIndent) return;
      proofIndent = null;
    }
    const by = byToken.exec(masked);
    if (by) {
      lines.push(line.slice(0, by.index + 2).trimEnd());
      proofIndent = indent;
    } else lines.push(line.trimEnd());
  });
  return lines;
}

/** The approved commands in a stretch of source, each from a line that starts at column 0, named by its words. */
function declarationChunks(text: string): { name: string; text: string }[] {
  const code = codeOf(text) ?? text;
  const starts = [...code.matchAll(/^(?=\S)/gmu)].map((match) => match.index);
  const chunks: { name: string; text: string }[] = [];
  starts.forEach((start, index) => {
    const chunk = text.slice(start, starts[index + 1] ?? text.length);
    const words = code
      .slice(start, starts[index + 1] ?? text.length)
      .trim()
      .split(/\s+/u);
    const keyword = words.findIndex((word) =>
      /^(?:def|abbrev|theorem|lemma|structure|class|inductive|instance|example)$/u.test(word)
    );
    // Any other command (a section, namespace or open line) is named by its first line.
    const name =
      keyword >= 0
        ? words.slice(keyword, keyword + 2).join(' ')
        : code.slice(start).split('\n', 1)[0]!.trim().slice(0, 80);
    // A doc comment is blank in the code: it joins the declaration after it.
    if (chunks.length && !code.slice(starts[index - 1], start).trim()) chunks.at(-1)!.text += chunk;
    else chunks.push({ name, text: chunk });
  });
  return chunks.filter((chunk) => chunk.text.trim());
}

const startsWithLines = (lines: readonly string[], prefix: readonly string[]) =>
  prefix.every((line, index) => lines[index] === line);
const trimBlank = (lines: string[]) => {
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines;
};

/**
 * The main file's departures from the approved one (`approved` is `proofMainSource` of the approved statement), in
 * words the formalizer can act on; empty when it keeps the approved text. Null when the approved file has no
 * recognizable layout (then nothing is checked before the build).
 */
export function approvedMainFindings(
  approved: string,
  submitted: string,
  declaration: string,
  relativePath: string
): string[] | null {
  const expected = layout(approved, declaration);
  if (!expected) return null;
  const findings: string[] = [];
  const say = (text: string) => findings.push(relativePath + ': ' + text);
  const code = codeOf(submitted);
  if (code === null) return [relativePath + ': Lean source syntax could not be safely audited.'];
  const header = headerEnd(code);
  const end = header.end;
  const commands = header.commands.map(({ text }) => text);
  const added = commands.slice(expected.headerCommands.length);
  if (
    commands.slice(0, expected.headerCommands.length).join('\n') !== expected.headerCommands.join('\n') ||
    added.some((command) => !/^(?:public )?(?:meta )?import /u.test(command))
  )
    say(
      'its header must begin with the approved lines exactly (' +
        expected.headerCommands.join(' / ') +
        '); you may only add import lines after them.'
    );
  const rest = submitted.slice(end);
  // The theorem in the code, not a quotation of it in a comment or string (blanked in `code`).
  const inCode = (at: number) => !!code[end + at + expected.declarationAt]?.trim();
  let theoremAt = rest.lastIndexOf(expected.theorem);
  while (theoremAt >= 0 && !inCode(theoremAt))
    theoremAt = theoremAt ? rest.lastIndexOf(expected.theorem, theoremAt - 1) : -1;
  if (theoremAt < 0)
    say('the main theorem’s statement (with its doc comment) differs from the approved text. Keep it verbatim.');
  const before = withoutTacticProofs(theoremAt < 0 ? rest : rest.slice(0, theoremAt));
  if (!startsWithLines(before, trimBlank(withoutTacticProofs(expected.body)))) {
    const kept = before.join('\n');
    const changed = declarationChunks(expected.body)
      .filter((chunk) => !kept.includes(trimBlank(withoutTacticProofs(chunk.text)).join('\n')))
      .map((chunk) => chunk.name);
    say(
      changed.length
        ? 'these approved declarations differ from their approved text: ' +
            changed.join(', ') +
            '. Restore each one verbatim; only a warning fix inside a tactic proof (by block) may differ.'
        : 'the approved text after the header must come first, unchanged, before any added declaration.'
    );
  }
  if (!submitted.trimEnd().endsWith(expected.tail))
    say('the text after the main theorem’s proof differs from the approved file’s ending. Keep it verbatim.');
  return findings;
}
