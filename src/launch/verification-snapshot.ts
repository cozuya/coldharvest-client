import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { pathsCollide, transportPathKey, verifyLeanSourcePathSchema } from '@coldharvest/contracts/go-v2';

export const maxVerificationSources = 256;
export const maxVerificationSourceBytes = 16 * 1024 * 1024;
const maxEntries = 4096;
export const maxVerificationSourceDepth = 24;
const dependencyRoots = new Set(
  [
    'Init',
    'Lean',
    'Std',
    'Lake',
    'Mathlib',
    'MathlibTest',
    'Batteries',
    'Aesop',
    'Qq',
    'Plausible',
    'ProofWidgets',
    'ImportGraph',
    'LeanSearchClient',
    'Cli',
  ].map(transportPathKey)
);
const checkedDirectories = new Set(['.lake', '.git', 'evidence']);

/** A source tree the checker refuses by its shape, as opposed to one it could not read. */
export class VerificationSourceTreeError extends Error {}

/** Only short ordinary Lean names in a public diagnostic. An escaped component can contain arbitrary text. */
export function diagnosticDeclaration(name: string) {
  return (
    name.length <= 90 &&
    !name.startsWith('_private.') &&
    /^[\p{L}_][\p{L}\p{M}\p{N}_'!?]*(?:\.[\p{L}_][\p{L}\p{M}\p{N}_'!?]*)*$/u.test(name)
  );
}

export type VerificationSource = {
  relativePath: string;
  module: string;
  bytes: Buffer;
  sha256: string;
};

export function assertVerificationSourceInventory(files: readonly { relativePath: string; byteLength: number }[]) {
  if (
    files.length > maxVerificationSources ||
    files.reduce((total, { byteLength }) => total + byteLength, 0) > maxVerificationSourceBytes
  )
    throw new VerificationSourceTreeError('The Lean source tree exceeds the project source bound.');
  if (files.some(({ relativePath }) => relativePath.split('/').length - 1 > maxVerificationSourceDepth))
    throw new VerificationSourceTreeError('The Lean source tree is too deep.');
  const paths = files.map(({ relativePath }) => relativePath);
  if (verificationSourcePathsCollide(paths))
    throw new VerificationSourceTreeError('The Lean source tree contains colliding paths.');
  for (const relativePath of paths) verificationModuleName(relativePath);
}

export function verificationSourcePathsCollide(paths: readonly string[]) {
  if (pathsCollide(paths)) return true;
  const spellings = new Map<string, string>();
  for (const relativePath of paths) {
    for (let end = relativePath.indexOf('/'); end !== -1; end = relativePath.indexOf('/', end + 1)) {
      const parent = relativePath.slice(0, end);
      const key = transportPathKey(parent);
      const seen = spellings.get(key);
      if (seen !== undefined && seen !== parent) return true;
      spellings.set(key, parent);
    }
  }
  return false;
}

export function verificationSha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isVerificationSourcePath(relativePath: string): boolean {
  return relativePath.endsWith('.lean') && !relativePath.split('/').some((part) => part.startsWith('.'));
}

export function verificationModuleName(relativePath: string): string {
  const portablePath = verifyLeanSourcePathSchema.parse(relativePath);
  if (portablePath.includes('/') && transportPathKey(portablePath.split('/')[0]!) === 'evidence')
    throw new VerificationSourceTreeError('The Lean project uses the reserved evidence directory.');
  const segments = portablePath.slice(0, -5).split('/');
  if (dependencyRoots.has(transportPathKey(segments[0]!)))
    throw new VerificationSourceTreeError('The Lean source path must name a project module.');
  if (segments.some((segment) => !/^[\p{L}_][\p{L}\p{M}\p{N}_]*$/u.test(segment)))
    throw new Error('The Lean source path must name a project module.');
  return segments.join('.');
}

async function readSource(absolutePath: string, remaining: number): Promise<Buffer> {
  const file = await fs.open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(remaining))
      throw new VerificationSourceTreeError('A Lean source is unsafe or exceeds the project source bound.');
    const bytes = Buffer.alloc(Number(before.size));
    let consumed = 0;
    while (consumed < bytes.length) {
      const { bytesRead } = await file.read(bytes, consumed, bytes.length - consumed, consumed);
      if (!bytesRead) throw new Error('A Lean source changed while being read.');
      consumed += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      throw new Error('A Lean source changed while being read.');
    return bytes;
  } finally {
    await file.close();
  }
}

export async function captureVerificationSources(directory: string): Promise<VerificationSource[]> {
  if (
    !path.isAbsolute(directory) ||
    (await fs.realpath(directory)) !== directory ||
    !(await fs.lstat(directory)).isDirectory()
  )
    throw new VerificationSourceTreeError('Lean source must be in the owned verification directory.');
  const files: VerificationSource[] = [];
  let bytes = 0;
  let entries = 0;
  const walk = async (relativeDirectory: string, depth: number) => {
    if (depth > maxVerificationSourceDepth) throw new VerificationSourceTreeError('The Lean source tree is too deep.');
    const absoluteDirectory = path.join(directory, relativeDirectory);
    if ((await fs.realpath(absoluteDirectory)) !== absoluteDirectory)
      throw new VerificationSourceTreeError('The Lean source tree contains a linked directory.');
    const cursor = await fs.opendir(absoluteDirectory);
    for await (const entry of cursor) {
      if (++entries > maxEntries) throw new VerificationSourceTreeError('The Lean source tree has too many entries.');
      if (checkedDirectories.has(entry.name) && relativeDirectory === '') continue;
      const relativePath = path.posix.join(relativeDirectory, entry.name);
      if (entry.isSymbolicLink()) throw new VerificationSourceTreeError('The Lean source tree contains a link.');
      if (entry.isDirectory()) {
        await walk(relativePath, depth + 1);
      } else if (relativePath.endsWith('.lean')) {
        if (files.length >= maxVerificationSources)
          throw new VerificationSourceTreeError('The Lean source tree has too many modules.');
        let module: string;
        try {
          module = verificationModuleName(relativePath);
        } catch (error) {
          if (error instanceof VerificationSourceTreeError) throw error;
          throw new VerificationSourceTreeError('The Lean source path must name a project module.');
        }
        const absolutePath = path.join(directory, relativePath);
        if ((await fs.realpath(absolutePath)) !== absolutePath)
          throw new VerificationSourceTreeError('The Lean source is outside the project.');
        const source = await readSource(absolutePath, maxVerificationSourceBytes - bytes);
        bytes += source.length;
        files.push({ relativePath, module, bytes: source, sha256: verificationSha256(source) });
      }
    }
  };
  await walk('', 0);
  assertVerificationSourceInventory(
    files.map(({ relativePath, bytes }) => ({ relativePath, byteLength: bytes.byteLength }))
  );
  return files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}

export function sameVerificationSources(
  expected: readonly VerificationSource[],
  actual: readonly VerificationSource[]
): boolean {
  return (
    expected.length === actual.length &&
    expected.every(
      ({ relativePath, sha256 }, i) => relativePath === actual[i]?.relativePath && sha256 === actual[i]?.sha256
    )
  );
}

const forbidden = new Set([
  'admit',
  'axiom',
  'axioms',
  'constant',
  'constants',
  'unsafe',
  'implemented_by',
  'extern',
  'csimp',
  'sorryAx',
  'ofReduceBool',
  'trustCompiler',
  'stop',
  'opaque',
  'partial',
  'meta',
  'macro',
  'macro_rules',
  'syntax',
  'elab',
  'elab_rules',
  'notation',
  'notation3',
  'infix',
  'infixl',
  'infixr',
  'prefix',
  'postfix',
  'scoped',
  'run_cmd',
  'run_elab',
  'run_tac',
  'run_meta',
  'run_tacq',
  'run_io',
  'run_conv',
  'simproc',
  'dsimproc',
  'simproc_decl',
  'dsimproc_decl',
  'sevalproc',
  'whatsnew',
  'cbv_simproc',
  'cbv_simproc_decl',
  'grind_propagator',
  'binder_predicate',
  'tactic_extension',
  'unif_hint',
  'def_eval_config_item',
  'by_elab',
  'dbg_trace',
  'throwError',
  'initialize',
  'builtin_initialize',
  'instance',
  'attribute',
  'export',
  'set_option',
  'prelude',
  'proof_wanted',
  'debug',
]);
// Every `#` command declared by the pinned Lean, Mathlib and dependency sources, except `#check` and
// `#print`. Other `#` forms are term notation, such as Mathlib's `#s` for a Finset's cardinality.
const hashCommands = new Set([
  'adaptation_note',
  'aesop_rules',
  'aesop_stats',
  'allow_unused_tactic',
  'browse',
  'check_assertions',
  'check_copyright',
  'check_failure',
  'check_simp',
  'check_tactic',
  'check_tactic_failure',
  'check_title',
  'checkh',
  'clear_deprecations',
  'click_suggestions',
  'collapse',
  'computability',
  'conv',
  'copy',
  'count_heartbeats',
  'count_heartbeats!',
  'defeq_abuse',
  'deprecate',
  'discr_tree_key',
  'discr_tree_simp_key',
  'dlmf_tags',
  'dump_async_env_state',
  'ensure_defeq',
  'eval',
  'eval!',
  'exit',
  'explode',
  'expr_graph',
  'find',
  'find_home',
  'find_syntax',
  'go_to',
  'grind_lint',
  'guard',
  'guard_computable',
  'guard_expr',
  'guard_msgs',
  'guard_panic',
  'help',
  'html',
  'import_bumps',
  'import_diff',
  'import_path',
  'info_trees',
  'instances',
  'kerodon_tags',
  'leansearch',
  'lint',
  'list_linters',
  'lmfdb_tags',
  'log_keys',
  'long_instances',
  'long_names',
  'loogle',
  'min_imports',
  'minimize_imports',
  'norm_imports',
  'norm_num',
  'parse',
  'pibase_tags',
  'postprocess_traces',
  'pretty_current_imports',
  'print_fun_prop_theorems',
  'pull',
  'push',
  'push_discr_tree',
  'reduce',
  'redundant_imports',
  'reexport',
  'reset_min_imports',
  'rw??',
  'sample',
  'search',
  'show_deprecated_modules',
  'show_kind',
  'show_new_reserved',
  'show_unused',
  'simp',
  'stacks_tags',
  'statesearch',
  'string_diagram',
  'synth',
  'test',
  'time',
  'trans_imports',
  'transitivelyRequiredModules_test',
  'unfold?',
  'unused_transitive_imports',
  'version',
  'whats_new',
  'where',
  'whnf',
  'whnfR',
  'widget',
  'wikidata_tags',
  'with_exporting',
]);
const blank = (value: string) => value.replace(/[^\n]/g, ' ');

/** Lean 4.35 `isLetterLike` (Init/Meta/Defs.lean). */
function letterLike(c: number): boolean {
  return (
    (c >= 0x3b1 && c <= 0x3c9 && c !== 0x3bb) ||
    (c >= 0x391 && c <= 0x3a9 && c !== 0x3a0 && c !== 0x3a3) ||
    (c >= 0x3ca && c <= 0x3fb) ||
    (c >= 0x1f00 && c <= 0x1ffe) ||
    (c >= 0x2100 && c <= 0x214f) ||
    (c >= 0x1d49c && c <= 0x1d59f) ||
    (c >= 0xc0 && c <= 0xff && c !== 0xd7 && c !== 0xf7) ||
    (c >= 0x100 && c <= 0x17f)
  );
}

const asciiLetter = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** Lean 4.35 `isIdFirst`. */
function idFirst(c: number): boolean {
  return asciiLetter(c) || c === 0x5f || letterLike(c);
}

/** Lean 4.35 `isIdRest`, including `isSubScriptAlnum`. */
function idRest(c: number): boolean {
  return (
    idFirst(c) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x27 ||
    c === 0x21 ||
    c === 0x3f ||
    (c >= 0x2080 && c <= 0x209c) ||
    (c >= 0x1d62 && c <= 0x1d6a) ||
    c === 0x2c7c
  );
}

// `u`: a literal's character may lie outside the Basic Multilingual Plane (two UTF-16 units).
const charLiteral = /'(?:\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[^\n])|[^'\\\n])'/uy;

class UnsupportedLeanSyntax extends Error {
  readonly offset: number;
  constructor(offset: number) {
    super('Unsupported Lean string or comment syntax.');
    this.offset = offset;
  }
}

export function verificationSourceInstructions(statement: boolean) {
  // The statement text is unchanged byte for byte: saved statement preparations keep their identity.
  return statement
    ? 'These reserved words may not appear in Lean code anywhere, including as local names: ' +
        [...forbidden, 'native_decide', 'native'].join(', ') +
        '. The audit also reserves names starting with builtin_, register_, or declare_, eval%, and Lean # commands other than #check and #print. ' +
        'The phrases open scoped and #print axioms are permitted. Use only the supported @[simp] and @[expose] attributes. Use haveI, letI, or inferInstanceAs inside a proof for typeclass evidence. Rename local hypotheses such as constant.'
    : 'These reserved words may not appear in Lean code anywhere, including as local names: ' +
        [...[...forbidden].filter((name) => !proofInstance(name)), 'sorry'].join(', ') +
        '. The audit also reserves names starting with builtin_, register_, or declare_, eval%, and Lean # commands other than #check and #print. ' +
        'The phrases open scoped and #print axioms are permitted. Use only the supported @[simp] and @[expose] attributes. Proof files may declare typeclass instances with instance. Rename local hypotheses such as constant. ' +
        'check-lean.sh builds a file; it does not run this audit. The submit tool runs it on every Lean file in the working directory and refuses a submission that fails it.';
}

/** The final checker's cause for a source the audit refuses; the submit tool states the same words (V1). */
export function forbiddenSourceCause(
  relativePath: string,
  audit: { forbidden: string | null; line?: number | undefined; hint?: string | undefined }
): string {
  return relativePath + ':' + audit.line + ': Forbidden Lean source mechanism: ' + audit.forbidden + '. ' + audit.hint;
}
/**
 * Blank comments and string and character literals, keeping offsets in UTF-16 code units for
 * comparison with the compiler's declaration ranges. A linear scan that follows Lean's own
 * identifier rules wherever the meaning of a quote depends on the preceding character.
 */
function sourceCode(source: string): { code: string; quotedIdentifiers: boolean } {
  let quotedIdentifiers = false;
  let result = '';
  let depth = 0;
  let commentStart = 0;
  let index = 0;
  let previous = -1;
  const commentDelimiter = /\/-|-\//g;
  const emit = (end: number, visible: boolean) => {
    const text = source.slice(index, end);
    result += visible ? text : blank(text);
    if (end > index) previous = source.codePointAt(end - 1 - (/[\udc00-\udfff]/u.test(source[end - 1]!) ? 1 : 0))!;
    index = end;
  };
  while (index < source.length) {
    if (depth) {
      commentDelimiter.lastIndex = index;
      const delimiter = commentDelimiter.exec(source);
      if (!delimiter) throw new UnsupportedLeanSyntax(commentStart);
      depth += delimiter[0] === '/-' ? 1 : -1;
      emit(commentDelimiter.lastIndex, false);
      continue;
    }
    const c = source.codePointAt(index)!;
    const width = c > 0xffff ? 2 : 1;
    const afterIdentifier = previous >= 0 && idRest(previous);
    if (source.startsWith('/-', index)) {
      commentStart = index;
      depth++;
      // Lean recognizes top-level doc openers as three characters. A closer cannot overlap the opener.
      emit(index + (source[index + 2] === '-' || source[index + 2] === '!' ? 3 : 2), false);
    } else if (source.startsWith('--', index)) {
      const end = source.indexOf('\n', index);
      emit(end < 0 ? source.length : end, false);
    } else if (c === 0x22) {
      let end = index + 1;
      while (end < source.length && source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
      if (end >= source.length) throw new UnsupportedLeanSyntax(index);
      if (/[{}]/u.test(source.slice(index + 1, end))) throw new UnsupportedLeanSyntax(index);
      emit(end + 1, false);
    } else if (c === 0xab) {
      quotedIdentifiers = true;
      // An escaped identifier still names a constant, so its text stays visible to the audit.
      const end = source.indexOf('»', index + 1);
      if (end < 0) throw new UnsupportedLeanSyntax(index);
      result += ' ' + source.slice(index + 1, end) + ' ';
      index = end + 1;
      previous = 0x61;
    } else if (c === 0x27 && (!afterIdentifier || (previous >= 0x30 && previous <= 0x39))) {
      charLiteral.lastIndex = index;
      if (charLiteral.test(source)) emit(charLiteral.lastIndex, false);
      else emit(index + 1, true);
    } else if (c === 0x72 && !afterIdentifier && /^r#*"/u.test(source.slice(index, index + 260))) {
      const hashes = /^r(#*)"/u.exec(source.slice(index, index + 260))![1]!;
      const delimiter = '"' + hashes;
      const end = source.indexOf(delimiter, index + 2 + hashes.length);
      if (end < 0) throw new UnsupportedLeanSyntax(index);
      emit(end + delimiter.length, false);
    } else if (idFirst(c) && !afterIdentifier) {
      let end = index + width;
      while (end < source.length) {
        const next = source.codePointAt(end)!;
        if (!idRest(next)) break;
        end += next > 0xffff ? 2 : 1;
      }
      if (source[end - 1] === '!' && source[end] === '"') throw new UnsupportedLeanSyntax(index);
      emit(end, true);
    } else {
      emit(index + width, true);
    }
  }
  if (depth) throw new UnsupportedLeanSyntax(commentStart);
  return { code: result, quotedIdentifiers };
}

/**
 * Verify V3 (CH-119): a proof file may declare a top-level `instance`. It cannot change what the approved theorem
 * says: the final check binds the theorem's elaborated `Expr`, with every constant and every definition it uses
 * (`typeRepresentationSha256`), its printed type and its instance elision to the frozen statement, so an instance
 * that changed an operation in the statement would name a new constant there and fail; the Mathlib-level
 * restatement and the joint witness must use trusted constants only; and kernel replay with the axiom allowlist
 * bounds what any declaration can prove. A statement draft keeps the ban: there, a canonical instance is elided
 * from the display a reviewer approves, so a project instance could change what familiar notation means.
 */
const proofInstance = (name: string) => name === 'instance';

/**
 * #179 (CH-55329): what to do about an attribute the audit refuses, naming it as written (`@[ext]`,
 * `attribute [instance] f`) when it could be read.
 */
function attributeHint(written: WrittenAttribute | null, stagedStatement: boolean): string {
  const supported = (name: string) => name === 'simp' || name === 'expose';
  const unsupported = written?.names.filter((name) => !supported(name)) ?? [];
  const allowed = ': only the @[simp] and @[expose] attributes are supported';
  const refused = !written
    ? 'Remove the unsupported attribute' + allowed + '.'
    : written.command
      ? // The command itself is refused, whatever it names.
        'Remove the command ' + written.shown + allowed + ', written on a declaration.'
      : !unsupported.length
        ? 'Write ' +
          written.shown +
          ' as ' +
          written.names.map((name) => '@[' + name + ']').join(' ') +
          allowed +
          ', each in its own @[…].'
        : unsupported.length < written.names.length
          ? 'Remove ' + unsupported.join(', ') + ' from ' + written.shown + allowed + '.'
          : 'Remove ' + written.shown + allowed + '.';
  const named = (word: string) => written?.names.some((name) => name.split(' ').includes(word)) ?? false;
  if (named('ext'))
    return (
      refused +
      ' Instead of @[ext], state the extensionality lemma as an ordinary theorem whose conclusion is the equality (for example theorem T.ext {x y : T} (h : x.1 = y.1) : x = y), prove it directly, and apply it where the ext tactic used it.'
    );
  if (written && !named('instance')) return refused;
  return stagedStatement
    ? refused + ' For a typeclass instance, use haveI, letI or inferInstanceAs inside the proof.'
    : refused + ' Declare a typeclass instance with instance, or use haveI, letI or inferInstanceAs inside the proof.';
}

/**
 * An attribute as written from `index` (`@[…]`, or an `attribute […]` command) to its closing `]`: as shown (the
 * source, whitespace collapsed) and its top-level items read from the scan (comments and literals blanked, so a word in
 * a comment is never taken for an attribute).
 */
type WrittenAttribute = { shown: string; names: string[]; command: boolean };
function writtenAttribute(source: string, scan: string, index: number): WrittenAttribute | null {
  const opening = /@\[|attribute\s*\[/uy;
  opening.lastIndex = index;
  if (!opening.test(scan)) return null;
  const names: string[] = [];
  let depth = 0;
  let item = '';
  let end = -1;
  for (let at = opening.lastIndex; at < scan.length && at - index <= 160; at++) {
    const c = scan[at]!;
    if (c === ']' && depth === 0) {
      end = at;
      break;
    }
    if (c === ',' && depth === 0) {
      names.push(item);
      item = '';
      continue;
    }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth = Math.max(0, depth - 1);
    item += c;
  }
  if (end < 0) return null;
  names.push(item);
  const shown = source.slice(index, end + 1).replace(/\s+/gu, ' ');
  if (shown.length > 128 || /\p{Cc}/u.test(shown)) return null;
  return {
    shown,
    names: names.map((name) => name.replace(/\s+/gu, ' ').trim()).filter(Boolean),
    command: !scan.startsWith('@', index),
  };
}

function sourceRepairHint(name: string, stagedStatement: boolean, attribute: WrittenAttribute | null = null): string {
  if (name === 'instance') return 'Use haveI, letI or inferInstanceAs inside the proof for typeclass evidence.';
  if (name === 'attribute') return attributeHint(attribute, stagedStatement);
  if (name === 'admit' && stagedStatement) return 'Use sorry as the statement draft’s proof placeholder.';
  if (name === 'sorry' || name === 'admit') return 'Replace the placeholder with a proof.';
  if (name === 'native' || name === 'native_decide') return 'Remove native evaluation from the statement draft.';
  if (name === 'unsupported string or comment syntax')
    return 'Check delimiters and use supported plain string or comment syntax.';
  if (name === 'eval%') return 'Replace elaboration-time evaluation with an ordinary Lean term.';
  if (name.startsWith('#')) return 'Remove this command from the submitted Lean source.';
  return 'Remove the reserved mechanism. If the word names a local declaration, rename it.';
}

export function auditVerificationSource(
  bytes: Uint8Array,
  stagedStatement = false
): { code: string; quotedIdentifiers: boolean; forbidden: string | null; line?: number; hint?: string } {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let code: string;
  let quotedIdentifiers: boolean;
  let unsupported: number | undefined;
  let scan = '';
  const hit = (name: string, index: number) => ({
    code,
    quotedIdentifiers,
    // The public cause also contains a path and a hint. A model-controlled token may span the entire file.
    forbidden: name.length > 128 ? name.slice(0, 127) + '…' : name,
    hint: sourceRepairHint(name, stagedStatement, name === 'attribute' ? writtenAttribute(source, scan, index) : null),
    line: source.slice(0, index).split('\n').length,
  });
  try {
    ({ code, quotedIdentifiers } = sourceCode(source));
  } catch (error) {
    if (!(error instanceof UnsupportedLeanSyntax)) throw error;
    unsupported = error.offset;
    // A later malformed literal must not hide an earlier reserved word.
    ({ code, quotedIdentifiers } = sourceCode(source.slice(0, unsupported)));
  }
  scan = code.replace(/#print\s+axioms\b|\bopen\s+scoped\b/gu, blank);
  // Look for each lexical form, then report the first match in source order.
  const attribute = /@\[(?!\s*(?:simp|expose)\s*\])/u.exec(scan);
  let first = attribute ? { index: attribute.index, name: 'attribute' } : null;
  for (const match of scan.matchAll(/#\s*([A-Za-z_][A-Za-z0-9_]*[!?]*)/gu)) {
    if (first && match.index >= first.index) break;
    if ([...hashCommands].some((known) => match[1]!.startsWith(known.replace(/[!?]+$/u, '')))) {
      first = { index: match.index, name: match[0] };
      break;
    }
  }
  // Scan forward from token starts. Digits and punctuation can extend an identifier, but they
  // do not start one. Consume numeral literals separately and retain conservative ASCII boundaries
  // at Unicode modifiers such as Mathlib's `ᵒᵈ`.
  const token =
    /0(?:[bB][01_]+|[oO][0-7_]+|[xX][0-9a-fA-F_]+)|[0-9][0-9_]*(?:\.(?!\.)[0-9_]*)?(?:[eE][+-]?[0-9][0-9_]*)?|[A-Za-z_][A-Za-z0-9_'!?]*/gu;
  const percent = /\s*%/uy;
  for (const { 0: name, index } of scan.matchAll(token)) {
    if (first && index >= first.index) break;
    // Mathlib's `eval%` evaluates its argument while elaborating.
    percent.lastIndex = index + name.length;
    if (name === 'eval' && scan[index - 1] !== '.' && percent.test(scan)) return hit('eval%', index);
    if (
      (forbidden.has(name) && (stagedStatement || !proofInstance(name))) ||
      /^(?:builtin|register|declare)_/u.test(name) ||
      (!stagedStatement && name === 'sorry') ||
      // A statement draft runs no project code, so the build that freezes it is faithful to the source.
      (stagedStatement && (name === 'native_decide' || name === 'native'))
    )
      return hit(name, index);
  }
  if (first) return hit(first.name, first.index);
  if (unsupported !== undefined) return hit('unsupported string or comment syntax', unsupported);
  return { code, quotedIdentifiers, forbidden: null };
}
