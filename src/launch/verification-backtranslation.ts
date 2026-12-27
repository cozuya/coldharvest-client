/**
 * go-v2.43 (VF2): the blind back-translation of a frozen Lean type and its judge.
 *
 * The translator is shown only the elaborated type and the comment-free Lean definitions it uses: never the declaration
 * name, scope, origin, context, claim or the drafter's words. A separate judge, shown the catalog problem, compares the
 * translation with it. Both run on the review lane's route. The approval needs the judge's verdict to equal the
 * reviewer's target verdict (`verificationBackTranslationApproves`).
 */
import type { z } from 'zod';
import {
  verifyBackjudgeOutputSchema,
  verifyBacktranslateOutputSchema,
  type VerificationLane,
  type VerifyBackTranslation,
  type verifyExecutionReceiptSchema,
} from '@coldharvest/contracts/go-v2';
import type { VerificationPhaseLane } from './verification-phase.ts';
import { diagnosticDeclaration, type VerificationSource } from './verification-snapshot.ts';

type Receipt = z.infer<typeof verifyExecutionReceiptSchema>;
export type BackTranslationDefinition = { name: string; source: string };

const maxDefinitions = 64;
const maxDefinitionSource = 20000;
const maxDefinitionName = 500;

/**
 * Lean source with every comment removed: nested block comments (doc comments included) and line comments. String and
 * character literals are kept as written.
 */
export function stripLeanComments(
  source: string,
  /** Blank the contents of string and character literals (keeping their lines), for finding commands. */
  maskLiterals = false
) {
  const literal = (text: string) => (maskLiterals ? text.replace(/[^\n]/g, ' ') : text);
  let out = '';
  for (let at = 0; at < source.length; ) {
    const two = source.slice(at, at + 2);
    if (two === '/-') {
      let depth = 1;
      at += 2;
      while (at < source.length && depth) {
        const next = source.slice(at, at + 2);
        if (next === '/-') {
          depth++;
          at += 2;
        } else if (next === '-/') {
          depth--;
          at += 2;
        } else at++;
      }
      out += ' ';
      continue;
    }
    if (two === '--') {
      while (at < source.length && source[at] !== '\n') at++;
      continue;
    }
    const char = source[at]!;
    // A character literal ('"' or '\\'') is not the start of a string; a prime inside a name (n') is neither.
    if (char === "'" && !/[\w']/.test(source[at - 1] ?? '')) {
      const length = source[at + 1] === '\\' ? 4 : 3;
      if (source[at + length - 1] === "'") {
        out += literal(source.slice(at, at + length));
        at += length;
        continue;
      }
    }
    // A raw string (r"…", r#"…"#) ends only at a quote followed by as many hashes as it opened with.
    const raw = /^r(#*)"/.exec(source.slice(at, at + 64));
    if (raw && !/[\w'.]/.test(source[at - 1] ?? '')) {
      const close = source.indexOf('"' + raw[1], at + raw[0].length);
      const end = close < 0 ? source.length : close + 1 + raw[1]!.length;
      out += literal(source.slice(at, end));
      at = end;
      continue;
    }
    if (char === '"') {
      let end = at + 1;
      while (end < source.length && source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
      out += literal(source.slice(at, end + 1));
      at = end + 1;
      continue;
    }
    out += char;
    at++;
  }
  return out;
}

/** Declarations whose source is sent when the frozen type uses them; members of the first group are their own. */
const containers = new Set(['structure', 'inductive', 'class']);
const defining = new Set(['def', 'abbrev', 'opaque', 'instance', 'theorem', 'lemma', ...containers]);
const modifiers =
  /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|partial|unsafe|nonrec|public|scoped|local|meta)\s+)*/;
/** Commands that start a declaration or scope wherever they are indented (none of them can occur inside a term). */
const declaration =
  /^(def|abbrev|structure|inductive|class|opaque|theorem|lemma|instance|axiom|example|namespace|section|end|mutual|attribute|variable|include|omit|universe|notation|infix|infixl|infixr|prefix|postfix|macro|macro_rules|syntax|elab)(?![\p{L}\p{N}_'!?])/u;
/** Commands that change what a definition's source means without appearing in it. */
const contextual = new Set([
  'notation',
  'infix',
  'infixl',
  'infixr',
  'prefix',
  'postfix',
  'macro',
  'macro_rules',
  'syntax',
  'elab',
]);
/** Other commands, which end a declaration they are not indented under. */
const command =
  /^(#|@\[|set_option\b|open\b|export\b|run_cmd\b|deriving\s+instance\b|initialize\b|import\b|public\s+import\b)/;
/** A declaration or command keyword where a term is expected (outside the declaration's own header keyword). */
const commandInside =
  /(?<![\w.'"])(def|abbrev|structure|inductive|class|opaque|theorem|lemma|instance|axiom|example|namespace|section|end|mutual|variable|universe|notation|macro|syntax|elab|open|set_option)(?![\w.'!?])|(?<![\w.'"])#(check|eval|print|reduce|exit|guard|guard_msgs|guard_expr|synth|lint|help|where|find|simp|norm_num|conv|time|count_heartbeats|adaptation_note|align|noalign|explode|kerneldef|leansearch|loogle|moogle|search|with_exporting|version|output|test|html|widget|eval_expr|sample|show)(?![\w'!?])/;
/** Recursors and other declarations Lean generates for a structure, inductive type or class. */
const containerGenerated =
  /^(mk|rec|recOn|casesOn|noConfusion|noConfusionType|below|brecOn|binductionOn|ibelow|ctorIdx|toCtorIdx|ext|ext_iff|_.*)$/;
/** Lines at the left margin that continue the declaration above them. */
const continuation = /^(\||deriving\b|where\b|with\b|termination_by\b|decreasing_by\b|:=|\)|\]|\})/;
/** Names Lean generates beside a definition (equation lemmas, matchers, abstracted proofs, compilation units). */
const generated = /^(_.*|match_\d+|proof_\d+|eq_\d+|eq_def|eq_unfold|induct|mutual_induct)$/;

/**
 * The statement's file and the project modules it imports, transitively (a module `A.B` is the file `A/B.lean`; one
 * that is not a project file is a library's). Other files in the project, such as earlier statements of the same
 * attempt, may declare the same names and are not read. Null when the statement's file is not among the sources.
 */
function statementModules(sources: readonly { relativePath: string; text: string }[], statementPath: string) {
  const byPath = new Map(sources.map((source) => [source.relativePath.replaceAll('\\', '/'), source]));
  const start = byPath.get(statementPath.replaceAll('\\', '/'));
  if (!start) return null;
  const reached = new Set([start]);
  const pending = [start];
  while (pending.length) {
    const { text } = pending.pop()!;
    for (const line of stripLeanComments(text).split('\n')) {
      const command = /^(?:(?:public|private|meta)\s+)*import\s+(?:all\s+)?(.+)$/.exec(line.trim());
      for (const module of command?.[1]!.trim().split(/\s+/) ?? []) {
        const file = byPath.get(module.replace(/[«»]/g, '').replaceAll('.', '/') + '.lean');
        if (file && !reached.has(file)) {
          reached.add(file);
          pending.push(file);
        }
      }
    }
  }
  return [...reached].sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
}

/** The constants a frozen expr-table-v1 type representation lists as the project definitions it uses, or null. */
export function representedDefinitions(typeRepresentation: string): string[] | null {
  try {
    const table = JSON.parse(typeRepresentation) as {
      format?: unknown;
      theorem?: unknown;
      definitions?: unknown;
      nodes?: unknown;
    };
    if (table.format !== 'expr-table-v1' || !Array.isArray(table.definitions) || !Array.isArray(table.nodes))
      return null;
    // The table must be whole: the theorem and every definition's type and value refer to its nodes.
    const node = (index: unknown) =>
      Number.isInteger(index) && (index as number) >= 0 && (index as number) < (table.nodes as unknown[]).length;
    if (!Array.isArray(table.theorem) || table.theorem.length !== 2 || !node(table.theorem[1])) return null;
    if (
      !table.definitions.every(
        (entry) =>
          Array.isArray(entry) &&
          entry.length === 4 &&
          typeof entry[0] === 'string' &&
          node(entry[2]) &&
          (entry[3] === null || node(entry[3]))
      )
    )
      return null;
    const names = table.definitions.map((entry) => (entry as unknown[])[0]);
    // `reprStr` of a name: a backtick, «» around unusual components; a private name keeps its declared name last.
    return (names as string[]).map((name) => name.replace(/^`/, '').replace(/^_private\.(?:[^.]+\.)*?0\./, ''));
  } catch {
    return null;
  }
}

/** A Lean identifier character: a name continues through letters, digits, `_`, `'`, `!` and `?`. */
const nameChar = String.raw`\p{L}\p{N}_'!?`;
const escapeName = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * A command that changes which variables are in scope, or ends a scope, anywhere in a line. Escaped identifiers
 * (`«include»`) are blanked before a line is searched.
 */
const scopeCommandToken = new RegExp(
  `(?<![${nameChar}.])(variable|include|omit|end|section|namespace)(?![${nameChar}])`,
  'gu'
);
const escapedNames = /«[^»\n]*»/gu;
/** A line that ends with `in`: the command after it applies to that one command only. */
const endsWithIn = new RegExp(`(?<![${nameChar}.])in\\s*$`, 'u');

/** One binder group of a `variable` command: its names, its type and, when sent, how it is written. */
type Binder = {
  open: string;
  close: string;
  names: string[];
  /** The type, with literals blanked (for finding the variables it mentions). */
  type: string;
  /** The type as written. */
  typeSource: string;
  instance: boolean;
  source: string;
};
const closing: Record<string, string> = { '(': ')', '{': '}', '[': ']', '⦃': '⦄' };
const identifier = new RegExp(`^(?:[\\p{L}_][${nameChar}]*|_)$`, 'u');

/**
 * The binder groups of a `variable` command (its text after the keyword, as written and with literals blanked), or
 * null when it is anything else: a binder update without a type (`variable {n}`), a group that does not close, text
 * between groups.
 */
function variableBinders(source: string, masked: string): Binder[] | null {
  const binders: Binder[] = [];
  for (let at = 0; at < masked.length; ) {
    const char = masked[at]!;
    if (/\s/u.test(char)) {
      at++;
      continue;
    }
    if (!closing[char]) return null;
    const stack: string[] = [];
    let end = at;
    for (; end < masked.length; end++) {
      const inner = masked[end]!;
      if (closing[inner]) stack.push(inner);
      else if (Object.values(closing).includes(inner)) {
        if (closing[stack.pop() ?? ''] !== inner) return null;
        if (!stack.length) break;
      }
    }
    if (stack.length || end >= masked.length) return null;
    const inner = masked.slice(at + 1, end);
    // The group's own colon: at its top level, and not the start of `:=`.
    let depth = 0,
      colon = -1;
    for (let i = 0; i < inner.length && colon < 0; i++) {
      const c = inner[i]!;
      if (closing[c]) depth++;
      else if (Object.values(closing).includes(c)) depth--;
      else if (c === ':' && depth === 0 && inner[i + 1] !== '=') colon = i;
    }
    const instance = char === '[';
    const names = colon < 0 ? [] : inner.slice(0, colon).trim().split(/\s+/u);
    if (!instance && (colon < 0 || !names.every((name) => identifier.test(name)))) return null;
    if (instance && colon >= 0 && (names.length !== 1 || !identifier.test(names[0]!))) return null;
    binders.push({
      open: char,
      close: masked[end]!,
      names,
      type: colon < 0 ? inner : inner.slice(colon + 1),
      typeSource: source.slice(at + 1, end).slice(colon < 0 ? 0 : colon + 1),
      instance,
      source: source.slice(at, end + 1),
    });
    at = end + 1;
  }
  return binders.length ? binders : null;
}

type BinderInfo = 'default' | 'implicit' | 'strictImplicit' | 'instImplicit';
/** A leading binder of a definition's elaborated type: its plain name (null for a generated one) and binder info. */
type Leading = { name: string | null; info: BinderInfo };
const bracketInfo: Record<string, BinderInfo> = {
  '(': 'default',
  '{': 'implicit',
  '⦃': 'strictImplicit',
  '[': 'instImplicit',
};

/**
 * The leading binders of each definition's elaborated type in a frozen expr-table-v1 representation, by the same
 * names `representedDefinitions` gives. Null when the table cannot be read.
 */
function representedBinders(typeRepresentation: string): Map<string, Leading[]> | null {
  try {
    const table = JSON.parse(typeRepresentation) as { definitions: unknown[][]; nodes: unknown[][] };
    const names = representedDefinitions(typeRepresentation);
    if (!names) return null;
    const binders = new Map<string, Leading[]>();
    table.definitions.forEach((entry, at) => {
      const leading: Leading[] = [];
      let index = entry[2] as number;
      // A reference outside the table, or a chain that does not end, leaves the definition's binders unknown.
      for (let steps = 0; ; steps++) {
        const node = Number.isInteger(index) && index >= 0 ? table.nodes[index] : undefined;
        if (!Array.isArray(node) || typeof node[0] !== 'string' || steps >= 10_000) return;
        if (node[0] === 'metadata') {
          index = node[2] as number;
          continue;
        }
        if (node[0] !== 'forall') break;
        // A binder whose domain is not in the table is not a whole type.
        if (!Number.isInteger(node[2]) || (node[2] as number) < 0 || (node[2] as number) >= index) return;
        const domain = table.nodes[node[2] as number];
        if (!Array.isArray(domain) || typeof domain[0] !== 'string') return;
        if (typeof node[1] !== 'string' || typeof node[4] !== 'string') return;
        const info = /^Lean\.BinderInfo\.(default|implicit|strictImplicit|instImplicit)$/u.exec(node[4])?.[1] as
          | BinderInfo
          | undefined;
        if (!info) return;
        // `reprStr` of a plain name is a backtick and the name; a generated (hygienic) one is a constructor expression.
        const plain = /^`([^`.\s]+)$/u.exec(node[1])?.[1]?.replace(/^«(.*)»$/u, '$1') ?? null;
        if (plain === null && info === 'instImplicit' && !/^Lean\.Name\.mkNum (?:`inst|\(.+\)) [0-9]+$/u.test(node[1]))
          return;
        leading.push({ name: plain, info });
        index = node[3] as number;
      }
      binders.set(names[at]!, leading);
    });
    return binders;
  } catch {
    return null;
  }
}

/**
 * The binders a declaration's own header declares, up to its type or value: the bracket groups after its name. Null
 * when they are not plain binder groups (a pattern, a binder without a type).
 */
function headerBinders(masked: string, keyword: string): { binders: Leading[]; declared: string } | null {
  const after = masked.slice(masked.indexOf(keyword) + keyword.length).replace(/^\s*[^\s(){}\[\]⦃:,]+/u, '');
  let at = 0;
  for (;;) {
    while (at < after.length && /\s/u.test(after[at]!)) at++;
    if (!bracketInfo[after[at] ?? '']) break;
    let depth = 0;
    for (; at < after.length; at++) {
      if (bracketInfo[after[at]!]) depth++;
      else if (/[)}\]⦄]/u.test(after[at]!) && --depth === 0) break;
    }
    if (depth !== 0) return null;
    at++;
  }
  const groups = after.slice(0, at).trim();
  // The declared type and value after the header, where the type may bind names of its own.
  const declared = after.slice(at);
  if (!groups) return { binders: [], declared };
  const parsed = variableBinders(groups, groups);
  if (!parsed) return null;
  return {
    // An anonymous binder (`_`, or an instance without a name) has a generated name in the compiler's table.
    binders: parsed.flatMap((binder): Leading[] =>
      binder.names.length
        ? binder.names.map((name) => ({ name: name === '_' ? null : name, info: bracketInfo[binder.open]! }))
        : [{ name: null, info: bracketInfo[binder.open]! }]
    ),
    declared,
  };
}

/**
 * A declaration's written type: the text after its header's colon up to its value (`:=` outside brackets), or
 * through the end when that is not clear (a `let` or `have` in it, or no `:=`). Null when the type is not written.
 */
function declaredType(declared: string): string | null {
  const text = declared.trimStart();
  if (!text.startsWith(':') || text.startsWith(':=')) return null;
  let depth = 0;
  for (let at = 1; at < text.length; at++) {
    const c = text[at]!;
    if (closing[c]) depth++;
    else if (Object.values(closing).includes(c)) depth--;
    else if (c === ':' && text[at + 1] === '=' && depth === 0) {
      const type = text.slice(1, at);
      return /(?<![\p{L}\p{N}_'!?.])(?:let|have)(?![\p{L}\p{N}_'!?])/u.test(type) ? text.slice(1) : type;
    }
  }
  return text.slice(1);
}

/**
 * A written type that Lean completes itself, so its binders need not be written in it: a hole (`_` other than an
 * anonymous binder's name, `?x`), an elaborator (`type_of% f`; not the `%` of a remainder), a tactic block or an
 * anonymous hypothesis.
 */
const elaboratedType = new RegExp(
  `(?<![${nameChar}]|(?:[∀Π∃λ({⦃[]|(?<![${nameChar}])(?:forall|exists|fun))\\s*)_(?![${nameChar}])|\\?[\\p{L}_]|[${nameChar}]%|(?<![${nameChar}])by(?![${nameChar}])|‹|\\$\\(`,
  'u'
);

/**
 * Whether a type writes a binder of this name: in a binder group (`(n : …)`) or after `∀`, `forall`, `Π`, `∃`,
 * `exists`, `λ` or `fun`.
 */
function bindsName(type: string, name: string): boolean {
  const token = `(?:[\\p{L}_][${nameChar}]*|«[^»\\n]*»)`;
  const own = `(?<![${nameChar}«])(?:${escapeName(name)}|«${escapeName(name)}»)(?![${nameChar}»])`;
  return (
    new RegExp(`[({⦃[]\\s*(?:${token}\\s+)*${own}(?:\\s+${token})*\\s*:(?!=)`, 'u').test(type) ||
    new RegExp(`(?:[∀Π∃λ]|(?<![${nameChar}])(?:forall|exists|fun)(?![${nameChar}]))[^,]*?${own}`, 'u').test(type)
  );
}

/**
 * The `variable` command for exactly the section variables the compiler included in a definition, or null when it
 * included none. Lean puts the included variables first, in their declared order, then the declaration's own header
 * binders, so the definition's elaborated type is split there: the split must be the only one under which its first
 * binders are in-scope variables (by name and binder info, in order) and the rest begin with its own header. `false`
 * when that is not so, or a variable name is bound twice in scope: which binders the definition has is not known here.
 */
function includedVariables(
  context: readonly Binder[],
  leading: readonly Leading[] | undefined,
  own: { binders: readonly Leading[]; declared: string } | null
): string | null | false {
  if (!leading || !own) return false;
  // An anonymous variable (`variable (_ : α)`) is not matched to a generated binder here.
  if (context.some((binder) => binder.names.includes('_'))) return false;
  const header = own.binders;
  const variables = context.flatMap((binder) =>
    binder.names.length
      ? binder.names.map((name) => ({ binder, name: name as string | null, info: bracketInfo[binder.open]! }))
      : [{ binder, name: null as string | null, info: bracketInfo[binder.open]! }]
  );
  const named = variables.flatMap(({ name }) => (name ? [name] : []));
  if (new Set(named).size !== named.length) return false;
  // A generated name is matched only to an unnamed binder, a plain one only to its own name.
  const same = (a: Leading, b: Leading) => a.info === b.info && a.name === b.name;
  // Lean can omit section variables, but never reorders the ones it includes. Find the earliest possible
  // match for each successive binder and the splits at which the declaration's own header could start.
  const earliest: number[] = [];
  const splits: number[] = [];
  let from = 0;
  for (let k = 0; k <= leading.length; k++) {
    if (header.every((binder, i) => leading[k + i] !== undefined && same(binder, leading[k + i]!))) splits.push(k);
    if (k === leading.length) break;
    while (from < variables.length && !same(variables[from]!, leading[k]!)) from++;
    if (from === variables.length) break;
    earliest.push(from++);
  }
  // The longest split is Lean's unless the declared type could give a shorter one's extra binders itself: a binder of
  // that name written in it, or a type Lean infers (which may be another definition's, binders and all). Then which
  // binders are the variables is not known here.
  const longest = splits.at(-1);
  if (longest === undefined) return false;
  if (splits.length > 1) {
    const type = declaredType(own.declared);
    if (type === null || elaboratedType.test(type)) return false;
    for (const binder of leading.slice(splits[0]! + header.length, longest + header.length))
      if (binder.name === null ? /\[/u.test(type) : bindsName(type, binder.name)) return false;
  }
  if (!longest) return null;
  // The latest possible match bounds every other choice from the right. Only equal bounds give a unique
  // subsequence. This handles several anonymous instances without guessing which class an identifier denotes
  // (namespaces, open commands and notation can all change that), or trusting Lean's generated name numbers.
  let last = variables.length - 1;
  for (let i = longest - 1; i >= 0; i--) {
    while (last >= 0 && !same(variables[last]!, leading[i]!)) last--;
    if (last !== earliest[i]) return false;
    last--;
  }
  const included = earliest.slice(0, longest).map((index) => variables[index]!);
  const groups = context.flatMap((binder) => {
    const used = included.filter((variable) => variable.binder === binder);
    if (!used.length) return [];
    if (used.length === Math.max(1, binder.names.length)) return [binder.source];
    // Only the names Lean includes of a group that binds several.
    return [binder.open + used.map(({ name }) => name).join(' ') + ' :' + binder.typeSource + binder.close];
  });
  return 'variable ' + groups.join(' ');
}

/**
 * The project definitions a frozen type uses, identified by the compiler (the definitions its expr-table-v1 type
 * representation lists) and sent as their source, without comments, in source order. A definition ends at the next
 * declaration or scope command, or at any other command at the left margin (`#check`, `set_option`, …). A definition
 * under `variable` commands is sent with exactly the variables the compiler included in it (read from the leading
 * binders of its elaborated type in the table), as one `variable` command before its source. `complete` is false when any constant the type uses has no exact source here (an anonymous instance, a
 * declaration this reader cannot delimit), when a used definition's meaning depends on what its source and variables
 * do not show (a notation, `include`, `omit`, a command-local or unreadable `variable`, a variable name bound twice),
 * or when it cannot be sent within the contract's bounds: its translation could agree by accident, so none is
 * requested.
 */
export function backTranslationDefinitions(
  sources: readonly { relativePath: string; text: string }[],
  typeRepresentation: string,
  declarationName: string,
  /** The statement's file among `sources`: only it and the project modules it imports, transitively, are read. */
  statementPath: string
): { definitions: BackTranslationDefinition[]; complete: boolean; unclearVariables?: string[] } {
  const used = representedDefinitions(typeRepresentation);
  const elaborated = representedBinders(typeRepresentation);
  if (!used || !elaborated) return { definitions: [], complete: false };
  const imported = statementModules(sources, statementPath);
  if (!imported) return { definitions: [], complete: false };
  type Scope = { kind: 'namespace' | 'section' | 'mutual' | 'file'; name: string; binders: Binder[]; opaque: boolean };
  const found: (BackTranslationDefinition & {
    container: boolean;
    contextual: boolean;
    ambiguous: boolean;
    /** The definition's own source with literals blanked, for finding the variables it mentions. */
    masked: string;
    /** The binders in scope where it is declared, outermost first (shared, not copied). */
    scope: readonly Binder[];
    keyword: string;
  })[] = [];
  let notations = false;
  for (const { text } of imported) {
    // A scope's `variable` binders. `include`, `omit`, a command-local `variable` (`variable … in`, or after a line
    // ending in `in`) or one this reader cannot read makes every definition under the scope unsendable.
    const file: Scope = { kind: 'file', name: '', binders: [], opaque: false };
    const firstHere = found.length;
    // A scope command after another command on the same line: where it takes effect is not known here.
    let inline = false;
    const scopes: Scope[] = [];
    const inScope = () => [file, ...scopes];
    let current: {
      name: string;
      container: boolean;
      contextual: boolean;
      scope: readonly Binder[];
      indent: number;
      ambiguous?: true;
      keyword: string;
      lines: string[];
      masked: string[];
      /** A `variable` command being read, whose binders this scope keeps once it ends. */
      variables?: Scope;
      commandLocal?: boolean;
    } | null = null;
    const close = () => {
      if (current?.variables) {
        const masked = current.masked.join('\n');
        const at = masked.indexOf('variable') + 'variable'.length;
        const binders =
          current.ambiguous || current.commandLocal || endsWithIn.test(masked)
            ? null
            : variableBinders(current.lines.join('\n').slice(at), masked.slice(at));
        if (binders) current.variables.binders = [...current.variables.binders, ...binders];
        else current.variables.opaque = true;
        current = null;
        return;
      }
      if (current)
        found.push({
          name: current.name,
          container: current.container,
          contextual: current.contextual,
          scope: current.scope,
          // Lean allows several commands on a line, or a command indented under a declaration: a declaration keyword
          // or a `#` command anywhere after the header means where this one ends is not known here.
          ambiguous:
            !!current.ambiguous ||
            commandInside.test(
              current.masked.join('\n').slice(current.masked[0]!.indexOf(current.keyword) + current.keyword.length)
            ),
          source: current.lines.join('\n').trim(),
          masked: current.masked.join('\n'),
          keyword: current.keyword,
        });
      current = null;
    };
    // Commands are found in a view with literals blanked, so a string's text is never read as one; the source sent is
    // the original.
    const original = stripLeanComments(text).split('\n');
    const view = stripLeanComments(text, true).split('\n');
    let previous = '';
    for (const [at, line] of view.entries()) {
      const trimmed = line.trim();
      const head = trimmed.replace(modifiers, '');
      const indent = line.length - line.trimStart().length;
      const keyword = declaration.exec(head)?.[1];
      // `variable`, `include` or `omit` other than as the command a line starts with (after another command on the
      // same line): which definitions it applies to is not known here.
      // A command after its modifiers (`noncomputable section`) starts where they end.
      const start = indent + trimmed.length - head.length;
      for (const match of line.replace(escapedNames, (name) => ' '.repeat(name.length)).matchAll(scopeCommandToken))
        if (match.index !== start || keyword !== match[1]) inline = true;
      const before = previous;
      if (trimmed !== '') previous = line;
      if (keyword === undefined) {
        const open = current as { indent: number; ambiguous?: true; lines: string[]; masked: string[] } | null;
        // A declaration's body is indented under it. A line that is not (other than a continuation) ends it: a known
        // command cleanly; anything else may be a body written at the margin, so the declaration is not sent.
        if (trimmed !== '' && open && indent <= open.indent && !continuation.test(trimmed)) {
          if (!command.test(trimmed)) open.ambiguous = true;
          close();
        } else {
          open?.lines.push(original[at]!);
          open?.masked.push(line);
        }
        continue;
      }
      close();
      const rest = head.slice(keyword.length).trim();
      // An explicit universe list (`F.{u}`) is not part of the name.
      const word = (/^[^\s(){}\[\]:,]+/.exec(rest)?.[0] ?? '').replace(/\.$/, '');
      // `namespace A.B` opens A and then B; `end A.B` (or `end B`, then `end A`) closes them.
      const parts = word ? word.split('.') : [''];
      if (keyword === 'namespace')
        for (const name of parts) scopes.push({ kind: 'namespace', name, binders: [], opaque: false });
      else if (keyword === 'section')
        for (const name of parts) scopes.push({ kind: 'section', name, binders: [], opaque: false });
      else if (keyword === 'mutual') scopes.push({ kind: 'mutual', name: '', binders: [], opaque: false });
      else if (keyword === 'end') scopes.splice(Math.max(0, scopes.length - parts.length));
      else if (keyword === 'variable')
        current = {
          name: '',
          container: false,
          contextual: false,
          scope: [],
          indent,
          keyword,
          lines: [original[at]!],
          masked: [line],
          variables: scopes.at(-1) ?? file,
          commandLocal: endsWithIn.test(before),
        };
      else if (keyword === 'include' || keyword === 'omit') (scopes.at(-1) ?? file).opaque = true;
      else if (contextual.has(keyword)) notations = true;
      else if (defining.has(keyword) && word && !(keyword === 'instance' && /^\(priority/.test(rest))) {
        const name = word.startsWith('_root_.')
          ? word.slice('_root_.'.length)
          : [...scopes.filter((scope) => scope.kind === 'namespace').map((scope) => scope.name), word].join('.');
        current = {
          name,
          container: containers.has(keyword),
          contextual: inScope().some((scope) => scope.opaque),
          scope: inScope().flatMap((scope) => scope.binders),
          indent,
          keyword,
          lines: [original[at]!],
          masked: [line],
        };
      }
    }
    close();
    // Only an inline scope command reaches back: an ordinary one affects the declarations after it (`contextual`).
    if (inline) for (const definition of found.slice(firstHere)) definition.contextual = true;
  }
  const selected = new Set<number>();
  let complete = true;
  for (const name of used) {
    if (name === declarationName) continue;
    const exact = found.flatMap((definition, at) => (definition.name === name ? [at] : []));
    // Two declarations with this name (private ones in different modules, or one in a module this statement does not
    // import): which one the compiler used is not known here.
    if (exact.length > 1) complete = false;
    if (exact.length === 1) {
      selected.add(exact[0]!);
      continue;
    }
    const member = (owner: string) => (name.startsWith(owner + '.') ? name.slice(owner.length + 1) : null);
    // Names Lean generates beside the theorem itself are shown in its elaborated type.
    const own = member(declarationName);
    if (own !== null && generated.test(own)) continue;
    // A name Lean generates beside a sent definition, or a constructor, field or recursor its source declares.
    const owner = found.findIndex((definition) => {
      const suffix = member(definition.name);
      if (suffix === null || suffix.includes('.')) return false;
      if (generated.test(suffix)) return true;
      return (
        definition.container &&
        (containerGenerated.test(suffix) ||
          new RegExp('(^|\\n)\\s*(\\|\\s*)?' + escapeName(suffix) + '(\\s|:|$)').test(
            definition.source.split('\n').slice(1).join('\n')
          ) ||
          new RegExp('\\b' + escapeName(suffix) + '\\s*::').test(definition.source))
      );
    });
    if (owner >= 0) selected.add(owner);
    else complete = false;
  }
  // The variables are attached only now, to what is sent, so an unused declaration never copies them.
  const definitions: BackTranslationDefinition[] = [];
  const unclearVariables: string[] = [];
  for (const [at, definition] of found.entries()) {
    if (!selected.has(at)) continue;
    if (definition.contextual || definition.ambiguous) {
      complete = false;
      continue;
    }
    const variables = definition.scope.length
      ? includedVariables(
          definition.scope,
          elaborated.get(definition.name),
          headerBinders(definition.masked, definition.keyword)
        )
      : null;
    if (variables === false) {
      complete = false;
      if (diagnosticDeclaration(definition.name) && unclearVariables.length < 3) unclearVariables.push(definition.name);
      continue;
    }
    const length = definition.source.length + (variables ? variables.length + 2 : 0);
    if (length > maxDefinitionSource) {
      complete = false;
      continue;
    }
    definitions.push({
      name: definition.name,
      source: variables ? variables + '\n\n' + definition.source : definition.source,
    });
  }
  // A project notation could change what a sent definition's source means; a type without project definitions sends none.
  complete &&=
    (!notations || definitions.length === 0) &&
    definitions.length <= maxDefinitions &&
    definitions.every(({ name, source }) => name.length <= maxDefinitionName && !/--|\/-/.test(source));
  return { definitions: complete ? definitions : [], complete, ...(unclearVariables.length && { unclearVariables }) };
}

/** Apply the same extraction to a staged advisory check and to the independently frozen statement. */
export function stagedBackTranslationDefinitions(
  sources: readonly VerificationSource[],
  typeRepresentation: string,
  frozen: { declaration: string; relativePath: string }
) {
  return backTranslationDefinitions(
    sources
      .filter(({ relativePath }) => relativePath.endsWith('.lean'))
      .map(({ relativePath, bytes }) => ({ relativePath, text: bytes.toString('utf8') })),
    typeRepresentation,
    frozen.declaration,
    frozen.relativePath
  );
}

/** A bounded diagnostic for the drafter or the user. Never included in a translation request. */
export function backTranslationFailure({ unclearVariables }: ReturnType<typeof backTranslationDefinitions>) {
  return (
    'The blind translator needs the full definitions used by the Lean statement.' +
    (unclearVariables?.length
      ? ' Write the section binders directly on ' +
        unclearVariables.join(', ') +
        ', keeping their order, types and visibility.'
      : ' Use named definitions with explicit parameters or write them inline. Remove local notation, include and omit. Keep each definition under 20,000 characters and use at most 64.')
  );
}

/** The review lane's route, under each new phase and output role. */
/**
 * #179 (CH-55329): the project definitions a frozen type uses, then the pinned library's predicates it uses (read by the
 * audit from the exact pinned sources: a class with its fields and their premises, a Prop-valued definition), without
 * comments and within the contract's bounds. A translator shown only a library predicate's name can read more into it
 * than it says (`IsMulTorsionFree` assumes the two elements commute). A library declaration that cannot be sent whole,
 * or that does not itself declare the name (one `to_additive` generates shares its original's source), is left out:
 * they are aids to reading, never needed for `complete`.
 */
/** A library declaration's name, after its attributes and modifiers: what its kind and header declare. */
const libraryHeader =
  /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|partial|unsafe|nonrec)\s+)*(?:def|abbrev|class(?:\s+inductive)?|structure|inductive)\s+([^\s(){}[\]⦃⦄:]+)/u;

export function withLibraryDefinitions<T extends { definitions: BackTranslationDefinition[]; complete: boolean }>(
  resolved: T,
  library: readonly BackTranslationDefinition[]
): T {
  if (!resolved.complete) return resolved;
  const names = new Set(resolved.definitions.map(({ name }) => name));
  const definitions = [...resolved.definitions];
  for (const { name, source } of library) {
    if (definitions.length >= maxDefinitions) break;
    if (names.has(name) || name.length > maxDefinitionName) continue;
    const text = stripLeanComments(source)
      .split('\n')
      .map((line) => line.trimEnd())
      // A removed comment leaves its line blank.
      .filter(Boolean)
      .join('\n')
      .trim();
    // #179 (B2 panel): the header, not any mention: a `to_additive` attribute names the copy its original generates.
    const header = libraryHeader.exec(text)?.[1]?.replace(/^_root_\./u, '');
    const declares = !!header && (name === header || name.endsWith('.' + header));
    if (!text || text.length > maxDefinitionSource || /--|\/-/u.test(text) || !declares) continue;
    names.add(name);
    definitions.push({ name, source: text });
  }
  return { ...resolved, definitions };
}

export function backTranslationLanes(review: VerificationLane): {
  translate: VerificationPhaseLane;
  judge: VerificationPhaseLane;
} {
  const { phase: _phase, outputRole: _role, ...route } = review;
  return {
    translate: { ...route, phase: 'backtranslate', outputRole: 'verify_backtranslate' },
    judge: { ...route, phase: 'backjudge', outputRole: 'verify_backjudge' },
  };
}

export function parsedTranslation(output: unknown) {
  const parsed = verifyBacktranslateOutputSchema.safeParse(output);
  return parsed.success ? parsed.data.statement : null;
}

export function parsedJudgement(output: unknown) {
  const parsed = verifyBackjudgeOutputSchema.safeParse(output);
  return parsed.success ? { verdict: parsed.data.verdict, reason: parsed.data.reason } : null;
}

/** The recorded back-translation: a failed call keeps its receipt with null fields; no judge reads a failed translation. */
export function backTranslationRecord(
  typeSha256: string,
  translated: { receipt: Receipt; output: unknown },
  judged: { receipt: Receipt; output: unknown } | null
): VerifyBackTranslation {
  const statement = parsedTranslation(translated.output);
  const judgement = judged && parsedJudgement(judged.output);
  return {
    typeSha256,
    translation: { ...translated.receipt, statement },
    judge:
      statement === null || !judged
        ? null
        : { ...judged.receipt, verdict: judgement?.verdict ?? null, reason: judgement?.reason ?? null },
  };
}

/**
 * go-v2.66 (CH-5741): the record of a blind check a provider refused says so (`stopped`) on the call that gave
 * nothing: the translation without a statement, or else the judge without a verdict. Only a go-v2.66 session records it.
 */
export function withBlindStop(record: VerifyBackTranslation): VerifyBackTranslation {
  if (record.translation.statement === null)
    return { ...record, translation: { ...record.translation, stopped: 'provider_refusal' } };
  if (record.judge && !record.judge.verdict)
    return { ...record, judge: { ...record.judge, stopped: 'provider_refusal' } };
  return record;
}

/** The back-translation's receipts, which are billed with the review. */
export function backTranslationReceipts(backTranslation: VerifyBackTranslation | null | undefined): Receipt[] {
  if (!backTranslation) return [];
  const { statement: _statement, stopped: _stopped, ...translation } = backTranslation.translation;
  if (!backTranslation.judge) return [translation];
  const { verdict: _verdict, reason: _reason, stopped: _judgeStopped, ...judge } = backTranslation.judge;
  return [translation, judge];
}
