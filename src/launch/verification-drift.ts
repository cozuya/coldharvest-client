// V3 (CH-119): the final checker binds the approved theorem through its expression table (`expr-table-v1`): the
// elaborated type and every project definition it reaches, each definition's type and value. A proof whose main file
// changed one of them was refused with one sentence and no name, so the formalizer could not see what to restore.
// This compares two tables declaration by declaration, only to name what differs: acceptance stays an exact digest
// match. Node numbers differ between tables, so each node is named by a digest of its own content and its children's
// digests, and two declarations agree when their digests do.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sanitizeTerminalText } from '../text.ts';

const table = z.object({
  format: z.literal('expr-table-v1'),
  theorem: z.tuple([z.array(z.string()), z.int().nonnegative()]),
  definitions: z.array(
    z.tuple([z.string(), z.array(z.string()), z.int().nonnegative(), z.int().nonnegative().nullable()])
  ),
  nodes: z.array(z.array(z.unknown()).min(1)),
});

/** Positions of child node indices in each node kind, as the audit driver's `internExpression` writes them. */
const children: Record<string, readonly number[]> = {
  app: [1, 2],
  lam: [2, 3],
  forall: [2, 3],
  let: [2, 3, 4],
  metadata: [2],
  proj: [3],
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export type ExpressionTable = z.infer<typeof table>;

/** A frozen type's expression table, with every child node checked to come before its parent. Throws otherwise. */
export function expressionTable(text: string): ExpressionTable {
  const parsed = table.parse(JSON.parse(text));
  parsed.nodes.forEach((item, index) => {
    for (const at of children[String(item[0])] ?? []) {
      const child = item[at];
      if (typeof child !== 'number' || !Number.isInteger(child) || child < 0 || child >= index)
        throw new Error('malformed expression table');
    }
  });
  if (!parsed.nodes[parsed.theorem[1]]) throw new Error('malformed expression table');
  return parsed;
}

/** Every node's digest. */
function digests(nodes: readonly (readonly unknown[])[]): string[] {
  const named: string[] = [];
  nodes.forEach((item, index) => {
    const positions = children[String(item[0])] ?? [];
    const parts = item.map((part, at) => {
      if (!positions.includes(at)) return part;
      // The driver numbers nodes in dependency order, so a child always precedes its parent.
      if (typeof part !== 'number' || !Number.isInteger(part) || part < 0 || part >= index)
        throw new Error('malformed expression table');
      return named[part]!;
    });
    named.push(sha256(JSON.stringify(parts)));
  });
  return named;
}

type Entry = { type: string; value: string | null };
type Declarations = { theorem: string; definitions: Map<string, Entry> };

/** A type's digest with its universe parameters (as a list, so their order and names cannot run together). */
const withLevels = (digest: string, levels: readonly string[]) =>
  levels.length ? sha256(JSON.stringify([digest, levels])) : digest;

function declarations(text: string): Declarations {
  const parsed = table.parse(JSON.parse(text));
  const strict = digests(parsed.nodes);
  const at = (index: number) => {
    const digest = strict[index];
    if (digest === undefined) throw new Error('malformed expression table');
    return digest;
  };
  const definitions = new Map<string, Entry>();
  for (const [name, universes, type, value] of parsed.definitions) {
    // Two rows under one printed name cannot be told apart by name: nothing is named for such a table.
    if (definitions.has(name)) throw new Error('duplicate declaration name');
    definitions.set(name, { type: withLevels(at(type), universes), value: value === null ? null : at(value) });
  }
  return { theorem: withLevels(at(parsed.theorem[1]), parsed.theorem[0]), definitions };
}

/** The driver writes names with Lean's `reprStr`: a leading backquote, or `«…»` around unusual parts. */
const shownName = (name: string) => name.replace(/^`/u, '');

export type DeclarationDrift = {
  declaration: string;
  change: 'type' | 'value' | 'missing' | 'added';
  expected: string | null;
  actual: string | null;
};

/**
 * Each declaration whose type or value differs between the reference table and the checked one, by name, with the
 * reference (expected) and checked (actual) digests; `missing` and `added` for a declaration only one of them has.
 * The main theorem is listed first under its own name. Null when either table cannot be read or repeats a name.
 */
export function definitionDrift(expected: string, actual: string, theorem: string): DeclarationDrift[] | null {
  let before: Declarations, after: Declarations;
  try {
    before = declarations(expected);
    after = declarations(actual);
  } catch {
    return null;
  }
  const drift: DeclarationDrift[] = [];
  if (before.theorem !== after.theorem)
    drift.push({ declaration: theorem, change: 'type', expected: before.theorem, actual: after.theorem });
  const names = [...new Set([...before.definitions.keys(), ...after.definitions.keys()])].sort();
  for (const name of names) {
    const was = before.definitions.get(name);
    const now = after.definitions.get(name);
    const declaration = sanitizeTerminalText(shownName(name), { maxLength: 200 });
    if (!now) drift.push({ declaration, change: 'missing', expected: was!.type, actual: null });
    else if (!was) drift.push({ declaration, change: 'added', expected: null, actual: now.type });
    else if (was.type !== now.type) drift.push({ declaration, change: 'type', expected: was.type, actual: now.type });
    else if (was.value !== now.value)
      drift.push({ declaration, change: 'value', expected: was.value, actual: now.value });
  }
  return drift;
}

const short = (digest: string | null) => (digest === null ? 'none' : digest.slice(0, 12));

function described({ declaration, change, expected, actual }: DeclarationDrift) {
  if (change === 'missing') return declaration + ' (approved, missing here; type ' + short(expected) + ')';
  if (change === 'added') return declaration + ' (not approved; type ' + short(actual) + ')';
  return declaration + ' (' + change + ' expected ' + short(expected) + ', actual ' + short(actual) + ')';
}

export const driftHead = 'The elaborated main theorem type or its definitions changed.';

const driftAdvice =
  ' Restore the approved main file’s header and definitions verbatim. A warning fix inside a definition’s tactic proof must leave the elaborated definitions as approved.';

/**
 * The checker's cause for a table mismatch: each differing declaration with its expected and actual digests (their
 * first 12 hex digits), within the 2,000-character receipt limit, and what to restore.
 */
export function driftCause(drift: readonly DeclarationDrift[], limit = 2000): string {
  if (!drift.length) return driftHead;
  const items = drift.map(described);
  const head = driftHead + ' Differs: ';
  let listed = '';
  let shown = 0;
  for (const item of items) {
    const rest = items.length - shown - 1;
    const tail = rest > 0 ? '; … ' + rest + ' more' : '';
    if ((head + listed + (shown ? '; ' : '') + item + tail + '.' + driftAdvice).length > limit) break;
    listed += (shown ? '; ' : '') + item;
    shown++;
  }
  if (shown < items.length) listed += (shown ? '; ' : '') + '… ' + (items.length - shown) + ' more';
  return (head + listed + '.' + driftAdvice).slice(0, limit);
}

/** The definition an auxiliary proof row `D._proof_N` belongs to (`D`, as the table prints it), else null. */
export function auxiliaryProofOwner(name: string): string | null {
  const at = name.lastIndexOf('._proof_');
  return at > 1 && /^[0-9]+$/u.test(name.slice(at + '._proof_'.length)) ? name.slice(0, at) : null;
}

type Parsed = z.infer<typeof table>;

/** Whether a type, past its binders, is a sort: the type of a type former, never of a proof. */
function formsType(nodes: Parsed['nodes'], index: number): boolean {
  for (let at = index, steps = 0; steps <= nodes.length; steps++) {
    const node = nodes[at];
    if (!node || node[0] === 'sort') return true;
    const next = node[0] === 'forall' ? node[3] : node[0] === 'metadata' ? node[2] : node[0] === 'let' ? node[4] : null;
    if (typeof next !== 'number') return false;
    at = next;
  }
  return true;
}

/**
 * The rows of a table that are auxiliary proofs Lean made from a proof inside a definition. The table does not carry
 * a declaration's kind, so each safeguard it allows is required: the name is `D._proof_N`; the row has no value (the
 * driver drops theorem values); `D` is a row with a value (a definition); the row's type is not a sort (not a type
 * former); and no proper prefix of its name is a row without a value (an inductive type, whose constructors could be
 * named so).
 */
function auxiliaryProofRows(parsed: Parsed): Set<string> {
  const values = new Map(parsed.definitions.map(([name, , , value]) => [name, value]));
  const rows = new Set<string>();
  for (const [name, , type, value] of parsed.definitions) {
    const owner = auxiliaryProofOwner(name);
    if (value !== null || owner === null || values.get(owner) == null || formsType(parsed.nodes, type)) continue;
    const prefixes = [...name.matchAll(/\./gu)].map(({ index }) => name.slice(0, index));
    if (prefixes.some((prefix) => values.has(prefix) && values.get(prefix) === null)) continue;
    rows.add(name);
  }
  return rows;
}

/** Every node's digest with the given constants' names blinded. */
function blindDigests(nodes: Parsed['nodes'], blind: ReadonlySet<string>): string[] {
  const named: string[] = [];
  nodes.forEach((item) => {
    const positions = children[String(item[0])] ?? [];
    const parts = item.map((part, at) => (positions.includes(at) ? named[part as number]! : part));
    if (item[0] === 'const' && typeof item[1] === 'string' && blind.has(item[1])) parts[1] = 'auxiliary proof';
    named.push(sha256(JSON.stringify(parts)));
  });
  return named;
}

export type AuxiliaryProofDifference = { proofRows: string[]; citingDefinitions: string[] };

/**
 * V3 (CH-119), 2(a): whether the table derived from the client's module-form conversion of an approved statement
 * differs from the approved table only in auxiliary proof rows and in which of its own such rows a definition cites.
 * The main theorem's type, every other row's type and every value apart from those citations must match exactly. Both
 * tables are elaborated from the approved text, so no submission picks these names. Returns the difference (empty
 * when the tables agree), or null when anything else differs or either table cannot be read.
 */
export function auxiliaryProofDifference(approved: string, derived: string): AuxiliaryProofDifference | null {
  let before: Parsed, after: Parsed, strictBefore: Declarations, strictAfter: Declarations;
  try {
    before = table.parse(JSON.parse(approved));
    after = table.parse(JSON.parse(derived));
    strictBefore = declarations(approved);
    strictAfter = declarations(derived);
  } catch {
    return null;
  }
  if (strictBefore.theorem !== strictAfter.theorem) return null;
  const rowsBefore = auxiliaryProofRows(before);
  const rowsAfter = auxiliaryProofRows(after);
  const valueOf = (parsed: Parsed, name: string) => parsed.definitions.find(([row]) => row === name)![3]!;
  const ownBlind = (parsed: Parsed, rows: ReadonlySet<string>, name: string) =>
    blindDigests(parsed.nodes, new Set([...rows].filter((row) => auxiliaryProofOwner(row) === name)))[
      valueOf(parsed, name)
    ];
  const difference: AuxiliaryProofDifference = { proofRows: [], citingDefinitions: [] };
  const names = [...new Set([...strictBefore.definitions.keys(), ...strictAfter.definitions.keys()])].sort();
  for (const name of names) {
    const was = strictBefore.definitions.get(name);
    const now = strictAfter.definitions.get(name);
    if (rowsBefore.has(name) || rowsAfter.has(name)) {
      // An auxiliary proof row in one table must be one in the other table too, where it exists there.
      if ((was && !rowsBefore.has(name)) || (now && !rowsAfter.has(name))) return null;
      if (!was || !now || was.type !== now.type) difference.proofRows.push(shownName(name));
      continue;
    }
    if (!was || !now || was.type !== now.type) return null;
    if (was.value === now.value) continue;
    if (was.value === null || now.value === null) return null;
    if (ownBlind(before, rowsBefore, name) !== ownBlind(after, rowsAfter, name)) return null;
    difference.citingDefinitions.push(shownName(name));
  }
  return difference;
}
