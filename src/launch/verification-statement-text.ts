import { isUtf8 } from 'node:buffer';
import { auditVerificationSource, verificationSha256 } from './verification-snapshot.ts';

/** Display a self-contained source declaration. For a larger file or an unfamiliar Lean command,
 * the exact type is the reliable fallback. Comments and literals in the audit keep source offsets. */
export function readableVerificationStatement(bytes: Buffer, declaration: string, expanded: string): string {
  if (!isUtf8(bytes)) return expanded;
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const { code, forbidden } = auditVerificationSource(bytes, true);
  if (forbidden) return expanded;
  const header = /^(?:(?:public|private|protected|noncomputable)[ \t]+)*(?:theorem|lemma)[ \t]+([^\s:({[⦃]+)/mu.exec(
    code
  );
  if (!header) return expanded;
  const prefix = code.slice(0, header.index);
  const scopes: string[] = [];
  let start = header.index;
  for (const line of prefix.matchAll(/[^\n]+/gu)) {
    const text = line[0].trim();
    if (!text || /^(?:module|(?:public\s+)?import\s+[\w.]+)$/u.test(text)) continue;
    // Preserve context that Lean can generalize into binders, or that resolves names and notation.
    if (!/^(?:namespace|section|open|variable|include|omit)\b/u.test(text)) return expanded;
    if (start === header.index) start = line.index;
    const scope = /^namespace\s+([\w.]+)$/u.exec(text);
    if (text.startsWith('namespace') && !scope) return expanded;
    if (scope) scopes.push(scope[1]!);
  }
  const name = header[1]!;
  const full = name.startsWith('_root_.') ? name.slice(7) : [...scopes, name].join('.');
  if (full !== declaration) return expanded;

  const rest = code.slice(header.index);
  // A type can contain many let assignments. A placeholder ends the heading only if it is the
  // first such placeholder and all following lines merely close namespaces or sections.
  const proof = /:=\s*(?:by\s+)?sorry\b/u.exec(rest);
  if (
    !proof ||
    !rest
      .slice(proof.index + proof[0].length)
      .split('\n')
      .every((line) => /^(?:end(?:\s+[\w.]+)?)?$/u.test(line.trim()))
  )
    return expanded;
  const before = rest.slice(0, proof.index);
  // In the supported draft form each inner assignment belongs to a single let binder.
  // A preceding proof, an equation-style declaration, or another command is ambiguous.
  const command = /\b(?:theorem|lemma|def|abbrev|example|structure|inductive|where|sorry)\b/u;
  if (
    command.test(before.slice(header[0].length)) ||
    before
      .split('\n')
      .some((line) => line.includes(':=') && !/^\s+let\s+[^:=]*(?::(?!=)[^=]*)?:=(?![\s\S]*:=)/u.test(line))
  )
    return expanded;
  return source.slice(start, header.index + proof.index).trim();
}

export const expandedStatementFile = 'evidence/checked-type.txt';
export const resultStatementFile = (checkId: string) => 'verify/statements/' + checkId + '.txt';

export function leanSourceBlock(source: string): string {
  const runs = source.match(/`+/gu) ?? [];
  const fence = '`'.repeat(runs.reduce((n, run) => Math.max(n, run.length + 1), 3));
  return fence + 'lean\n' + source.replaceAll('\r\n', '\n').trimEnd() + '\n' + fence;
}

export function expandedStatementLink(
  file: string,
  expanded: string,
  rendering: 'expanded' | 'approved' | 'recorded' | 'placeholders' = 'expanded'
): string {
  const label = {
    expanded: 'Full expanded Lean type',
    approved: 'Approved Lean type',
    recorded: 'Recorded Lean type',
    placeholders: 'Lean type with canonical instance placeholders',
  }[rendering];
  return '[' + label + '](' + file + ') · SHA-256 `' + verificationSha256(expanded) + '`';
}
