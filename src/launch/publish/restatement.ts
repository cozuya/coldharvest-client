import { auditVerificationSource } from '../verification-snapshot.ts';
import { proofBoundary } from '../lean-proof-boundary.ts';
import { publicationExcerptBytes } from './source-excerpts.ts';

/** Preserve the checked file verbatim when its syntax does not admit an unambiguous excerpt. */
/** `legacy` reproduces the pre-#72 author input. `maskedStart` reproduces the
 * #72 short excerpt that began at the masked line start, for saved-draft recovery. */
export function publicationRestatement(
  bytes: Buffer,
  declaration: string,
  legacy = false,
  maskedStart = false
): string {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // The source audit masks quoted-name delimiters; Lean distinguishes «A.B»
  // from A.B. Do not infer declaration identity from the masked spelling.
  // The caller uses the certified type when we return the complete source.
  const { code, forbidden, quotedIdentifiers } = auditVerificationSource(bytes);
  if (forbidden || (!legacy && quotedIdentifiers) || /[«»]/u.test(declaration) || code.length !== source.length)
    return source.trimEnd();
  const scopes: string[] = [];
  const commands =
    /^[ \t]*(?:(?:public|private|protected|noncomputable)[ \t]+)*(namespace|section|end|theorem|lemma)\b(?:[ \t]+([^\s:({[⦃]+))?/gmu;
  for (const match of code.matchAll(commands)) {
    const [, kind, name] = match;
    if (kind === 'end') scopes.pop();
    else if (kind === 'namespace' || kind === 'section') scopes.push(kind === 'namespace' ? (name ?? '') : '');
    else if (
      name &&
      (name.startsWith('_root_.') ? name.slice(7) : [...scopes.filter(Boolean), name].join('.')) === declaration
    ) {
      const offset = match.index!;
      // A command can follow a comment closer on its line; the masked code shows
      // only spaces there. Then quote from the actual command token. Ordinary
      // indentation is kept, so unaffected excerpts stay byte-identical.
      const tokenStart = (start: number, indentation: number) =>
        legacy || maskedStart || /^[ \t]*$/u.test(source.slice(start, start + indentation))
          ? start
          : start + indentation;
      const commandStart = tokenStart(offset, /^[ \t]*/u.exec(match[0])![0].length);
      // Strip only a simple module header. Local definitions, variables, open
      // declarations and notation may all affect the meaning of the theorem.
      const prefix = code.slice(0, offset);
      const preamble =
        /^(?:module|(?:public +)?(?:import +[\w.]+|section(?: +[\w.]+)?)|namespace +[\w.]+|open scoped BigOperators)$/u;
      const prefixLines = prefix
        .split('\n')
        .map((line) => (legacy ? line.trim() : line.trim().replace(/[ \t]+/gu, ' ')))
        .filter(Boolean);
      const simpleContext = prefixLines.every((line) => preamble.test(line));
      // A short author-only excerpt is useful even when a simple local
      // definition or a long comment makes the contextual quotation too large.
      // Refuse unfamiliar command layouts rather than guessing a declaration.
      const localDefinition = /^(?:(?:private|local|noncomputable) )?def [\w.]+(?: : [\w.]+)? := [\w.]+$/u;
      const smallContextOmission =
        !legacy &&
        Buffer.byteLength(source) > publicationExcerptBytes &&
        prefixLines.every((line) => preamble.test(line) || localDefinition.test(line));
      if (!simpleContext && !smallContextOmission) return source.trimEnd();
      const rest = code.slice(offset + match[0].length);
      // A new top-level command ends the excerpt; unfamiliar layouts keep the whole source.
      const tail = rest.split(/\n(?=[^\s])/u, 1)[0]!;
      // Legacy author-input recovery may reproduce a paid excerpt when all
      // quoted names occur after the selected command. Never use a masked
      // quoted name in the selected declaration, enclosing context or body.
      if (
        legacy &&
        quotedIdentifiers &&
        auditVerificationSource(Buffer.from(source.slice(0, offset + match[0].length + tail.length))).quotedIdentifiers
      )
        return source.trimEnd();
      const boundary = proofBoundary(tail);
      if (
        boundary &&
        tail.startsWith(':=', boundary.start) &&
        /^[\s\p{L}\p{M}\p{N}_'.]+$/u.test(tail.slice(boundary.body)) &&
        !/^\s*(?:by|let|have|where|match)\b/u.test(tail.slice(boundary.body))
      ) {
        const context = /^([ \t]*)(?:(?:public +)?section|namespace|open)\b/mu.exec(prefix);
        const contextStart = context && tokenStart(context.index, context[1]!.length);
        const end = offset + match[0].length + boundary.start;
        const contextual = source.slice(contextStart ?? commandStart, end).trimEnd();
        if (simpleContext && (legacy || Buffer.byteLength(contextual) <= publicationExcerptBytes)) return contextual;
        if (smallContextOmission) {
          const excerpt =
            '-- Checked source excerpt for ' +
            declaration +
            '; preceding file context omitted.\n' +
            source.slice(commandStart, end).trimEnd();
          if (Buffer.byteLength(excerpt) <= publicationExcerptBytes) return excerpt;
        }
        return source.trimEnd();
      }
    }
  }
  return source.trimEnd();
}
