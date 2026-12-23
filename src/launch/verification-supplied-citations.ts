import { z } from 'zod';
import { verifyClaimScopeSchema } from '@coldharvest/contracts/go-v2';
import { sanitizeTerminalText } from '../text.ts';
import { pinnedCitationUrl } from './verification-citations.ts';
import { expressionTable, type ExpressionTable } from './verification-drift.ts';

/**
 * `ch verify --proof … --citations FILE.json`: the published theorems a supplied proof assumes, each tied to the
 * premises of the main theorem it supplies. They become the statement's `scope`, as a drafted statement's cited
 * hypotheses do: the review reads each cited edition, and the result is labelled as resting on them.
 */
const premise = z.union([z.string().trim().min(1).max(500), z.int().min(1).max(256)]);
const suppliedCitationsSchema = z.strictObject({
  /** What is proved, given the cited theorems: one plain sentence, published with the check. */
  checked: z.string(),
  premises: z
    .array(
      z.strictObject({
        /** The premise's name in the main theorem (or its position, from 1); several when one theorem supplies them. */
        premise: z.union([premise, z.array(premise).min(1).max(32)]),
        paper: z.string(),
        theorem: z.string(),
        edition: z.string(),
        url: z.string(),
        statement: z.string(),
      })
    )
    .min(1)
    .max(8),
});
export type SuppliedCitations = z.infer<typeof suppliedCitationsSchema>;
export type ClaimScope = z.infer<typeof verifyClaimScopeSchema>;

export const citationsForm =
  '{"checked": "what is proved, given the cited theorems", "premises": [{"premise": "hName", "paper": "authors, title, journal", "theorem": "Theorem 1.1", "edition": "arXiv v1", "url": "https://arxiv.org/pdf/…v1", "statement": "what the cited theorem says"}]}';

/** Half of what one answer of the review may hold (`verifyOutputBytes`). */
const maxScopeBytes = 32 * 1024;

/** Something in the citations that has to be fixed, in words for the person. */
export class SuppliedCitationsError extends Error {}

const tooLong = () =>
  new SuppliedCitationsError(
    'is too long for the review to answer: keep it under ' + maxScopeBytes / 1024 + ' KiB in all'
  );

const shown = (value: unknown) => sanitizeTerminalText(String(value), { maxLength: 200 });
const named = (item: SuppliedCitations['premises'][number]) => [item.premise].flat();

/** Where a schema refused the citations, by field, and why. */
function schemaCause(error: z.ZodError) {
  const issue = error.issues[0]!;
  const at = issue.path.map((part) => (typeof part === 'number' ? '[' + part + ']' : '.' + String(part))).join('');
  return (at ? at.replace(/^\./u, '') + ': ' : '') + shown(issue.message);
}

/** The scope with stand-in positions: every rule of the published form but the premises' own positions. */
const scopeOf = (citations: SuppliedCitations, binders: (at: number) => number[]) =>
  verifyClaimScopeSchema.safeParse({
    checked: citations.checked,
    omissions: [],
    hypotheses: citations.premises.map(({ premise: _premise, ...citation }, at) => ({
      binders: binders(at),
      ...citation,
    })),
  });

/** Reads the citations file: its form, its limits, and that each link names one edition the review can fetch. */
export function parseSuppliedCitations(text: string): SuppliedCitations {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/u, ''));
  } catch (error) {
    throw new SuppliedCitationsError('is not JSON (' + shown((error as Error).message) + ')');
  }
  const parsed = suppliedCitationsSchema.safeParse(json);
  if (!parsed.success)
    throw new SuppliedCitationsError('does not have the form it needs: ' + schemaCause(parsed.error));
  const scope = scopeOf(parsed.data, (at) => [at + 1]);
  if (!scope.success)
    throw new SuppliedCitationsError(
      'does not have the form it needs: ' + schemaCause(scope.error).replace(/^hypotheses/u, 'premises')
    );
  if (Buffer.byteLength(JSON.stringify(scope.data)) > maxScopeBytes) throw tooLong();
  for (const item of parsed.data.premises)
    if (!pinnedCitationUrl(item))
      throw new SuppliedCitationsError(
        'gives ' +
          shown(named(item).join(', ')) +
          ' a link the review cannot fetch as one edition: ' +
          shown(item.url) +
          '. Give a public https link, and for arXiv one version, the same in "url" and "edition"'
      );
  const names = parsed.data.premises.flatMap(named);
  const twice = names.find((name, at) => names.indexOf(name) !== at);
  if (twice !== undefined)
    throw new SuppliedCitationsError(
      'names the premise ' + shown(twice) + ' twice. One entry can name several premises, never one premise twice'
    );
  return parsed.data;
}

/**
 * What a bound variable refers to: a parameter of the theorem by its position, or a `let` by the parameters its value
 * mentions.
 */
type Scope = readonly (number | readonly number[])[];
/** A term, read under the binders in its scope. */
type Term = { index: number; scope: Scope };
/** A leading binder of the main theorem: its name as written and its type. */
type Leading = { name: string | null; type: Term };

/** The local reading of a table is bounded: what is left undecided there is the review's to judge. */
class Work {
  left = 200_000;
  step() {
    if (--this.left < 0) throw new WorkLimit();
  }
}
class WorkLimit extends Error {}

/** A definition without arguments or universe parameters, read as its value: a statement can be given a name. */
function definedAs(table: ExpressionTable, node: readonly unknown[]): number | null {
  if (node[0] !== 'const') return null;
  const row = table.definitions.find(([name]) => name === node[1]);
  return row && !row[1].length && row[3] !== null && table.nodes[row[3]] ? row[3] : null;
}

/**
 * The leading binders, through `let`s and definitions without arguments, as the audit counts them; then what is left,
 * as written and as its definition says.
 */
function telescope(table: ExpressionTable) {
  const binders: Leading[] = [];
  let scope: Scope = [];
  let index = table.theorem[1];
  let conclusions: Term[] = [{ index, scope }];
  const work = new Work();
  // A definition is written before it is used, so the walk ends; the bound is for a table that is not Lean's.
  for (let steps = 0; steps < 10_000; steps++) {
    const node = table.nodes[index]!;
    if (node[0] === 'metadata') index = node[2] as number;
    else if (node[0] === 'let') {
      scope = [...scope, mentioned(table, { index: node[3] as number, scope }, work)];
      index = node[4] as number;
      conclusions.push({ index, scope });
    } else if (node[0] === 'forall') {
      // Lean's `reprStr` of a plain name is a backtick and the name; a generated name is a constructor expression.
      const name = /^`([^`]+)$/u.exec(String(node[1]))?.[1]?.replace(/[«»]/gu, '') ?? null;
      binders.push({ name, type: { index: node[2] as number, scope } });
      scope = [...scope, binders.length];
      index = node[3] as number;
      conclusions = [{ index, scope }];
    } else {
      const value = definedAs(table, node);
      if (value === null) break;
      index = value;
      scope = [];
      conclusions.push({ index, scope });
    }
  }
  return { binders, conclusions };
}

const childrenOf = (node: readonly unknown[]): [index: number, under: 0 | 1][] =>
  node[0] === 'app'
    ? [
        [node[1] as number, 0],
        [node[2] as number, 0],
      ]
    : node[0] === 'forall' || node[0] === 'lam'
      ? [
          [node[2] as number, 0],
          [node[3] as number, 1],
        ]
      : node[0] === 'let'
        ? [
            [node[2] as number, 0],
            [node[3] as number, 0],
            [node[4] as number, 1],
          ]
        : node[0] === 'metadata'
          ? [[node[2] as number, 0]]
          : node[0] === 'proj'
            ? [[node[3] as number, 0]]
            : [];

/** The parameters of the theorem a term mentions, by position; those found so far where the work runs out. */
function mentioned(table: ExpressionTable, { index, scope }: Term, work: Work): number[] {
  const found = new Set<number>();
  const seen = new Set<string>();
  const pending: [number, number][] = [[index, 0]];
  while (pending.length && work.left-- > 0) {
    const [at, depth] = pending.pop()!;
    if (seen.has(at + ' ' + depth)) continue;
    seen.add(at + ' ' + depth);
    const node = table.nodes[at]!;
    if (node[0] === 'bvar' && (node[1] as number) >= depth)
      for (const position of [scope.at(depth - (node[1] as number) - 1) ?? []].flat()) found.add(position);
    for (const [child, under] of childrenOf(node)) pending.push([child, depth + under]);
  }
  return [...found].sort((a, b) => a - b);
}

/** A variable of a premise's own `∀`, and the parameter of the theorem it stands for, once that is known. */
type Variable = { type: number; scope: PremiseScope; value: number | null };
type PremiseScope = readonly (Scope[number] | Variable)[];

/**
 * Whether `wanted` is `given`, up to bound names, when each variable in `given`'s scope stands for a parameter of the
 * theorem, which is then set.
 */
function matches(table: ExpressionTable, wanted: Term, given: number, scope: PremiseScope, work: Work): boolean {
  const seen = new Set<string>();
  const pending: [number, number, number][] = [[wanted.index, given, 0]];
  while (pending.length) {
    work.step();
    const [i, j, depth] = pending.pop()!;
    const key = i + ' ' + j + ' ' + depth;
    if (seen.has(key)) continue;
    seen.add(key);
    const x = table.nodes[i]!;
    const y = table.nodes[j]!;
    if (x[0] === 'metadata') pending.push([x[2] as number, j, depth]);
    else if (y[0] === 'metadata') pending.push([i, y[2] as number, depth]);
    else if (x[0] !== y[0]) return false;
    else if (x[0] === 'bvar') {
      const [m, n] = [(x[1] as number) - depth, (y[1] as number) - depth];
      if (m < 0 || n < 0) {
        if (m !== n) return false;
        continue;
      }
      const from = wanted.scope.at(-1 - m);
      const to = scope.at(-1 - n);
      if (typeof from !== 'number' || to === undefined) return false;
      if (typeof to === 'number' ? to !== from : !('type' in to) || (to.value ?? from) !== from) return false;
      if (typeof to !== 'number' && 'type' in to) to.value = from;
    } else {
      const own = (node: readonly unknown[]) => JSON.stringify(node[0] === 'proj' ? node.slice(0, 3) : node);
      const [a, b] = [childrenOf(x), childrenOf(y)];
      if ((!a.length || x[0] === 'proj') && own(x) !== own(y)) return false;
      a.forEach(([child, under], at) => pending.push([child, b[at]![0], depth + under]));
    }
  }
  return true;
}

/** The two sides of an `∧`, or null. */
function sides(table: ExpressionTable, node: readonly unknown[]): [number, number] | null {
  const inner = node[0] === 'app' ? table.nodes[node[1] as number]! : null;
  const head = inner?.[0] === 'app' ? table.nodes[inner[1] as number]! : null;
  return head?.[0] === 'const' && head[1] === '`And' ? [inner![2] as number, node[2] as number] : null;
}

function conjuncts(table: ExpressionTable, index: number, work: Work): number[] {
  const parts: number[] = [];
  const pending = [index];
  while (pending.length) {
    work.step();
    const at = pending.pop()!;
    const node = table.nodes[at]!;
    const both = sides(table, node);
    if (node[0] === 'metadata') pending.push(node[2] as number);
    else if (both) pending.push(...both);
    else parts.push(at);
  }
  return parts;
}

/**
 * Whether one use of a premise gives `wanted`: the premise, or a part of it, with each of its own variables and
 * hypotheses taken by a parameter of the theorem that has its type.
 */
function gives(table: ExpressionTable, binders: readonly Leading[], premise: Term, wanted: Term, work: Work): boolean {
  const pending: { index: number; scope: PremiseScope; variables: readonly Variable[] }[] = [
    { ...premise, variables: [] },
  ];
  while (pending.length) {
    work.step();
    const { index, scope, variables } = pending.pop()!;
    const node = table.nodes[index]!;
    if (node[0] === 'metadata') {
      pending.push({ index: node[2] as number, scope, variables });
      continue;
    }
    const both = sides(table, node);
    if (both) {
      for (const side of both) pending.push({ index: side, scope, variables });
      continue;
    }
    for (const variable of variables) variable.value = null;
    if (
      matches(table, wanted, index, scope, work) &&
      // From the last: a hypothesis can say which parameter an earlier variable stands for.
      [...variables].reverse().every((variable) =>
        binders.some(({ type }, at) => {
          if (variable.value !== null && variable.value !== at + 1) return false;
          const before = variables.map(({ value }) => value);
          if (matches(table, type, variable.type, variable.scope, work)) {
            variable.value = at + 1;
            return true;
          }
          variables.forEach((item, i) => (item.value = before[i]!));
          return false;
        })
      )
    )
      return true;
    const value = definedAs(table, node);
    if (value !== null) pending.push({ index: value, scope: [], variables });
    if (node[0] === 'forall') {
      const variable: Variable = { type: node[2] as number, scope, value: null };
      pending.push({
        index: node[3] as number,
        scope: [...scope, variable],
        variables: [...variables, variable],
      });
    }
  }
  return false;
}

/**
 * Whether every part of the claim is given at once by a cited premise, each part by a use of its own: `R x ∧ R y` under
 * `∀ n, R n` is still only the cited theorem. False where that takes too long to tell.
 */
function givenAtOnce(table: ExpressionTable, binders: readonly Leading[], conclusions: readonly Term[], cited: Term[]) {
  const work = new Work();
  try {
    return conclusions.some((conclusion) =>
      conjuncts(table, conclusion.index, work).every((index) =>
        cited.some((premise) => gives(table, binders, premise, { ...conclusion, index }, work))
      )
    );
  } catch (error) {
    if (error instanceof WorkLimit) return false;
    throw error;
  }
}

/**
 * The statement's scope: each citation bound to its premises' positions in the frozen type. Premises that give the
 * claim at once are refused here; one that says it in other words is the review's to refuse (`refusedPremises`).
 */
export function suppliedScope(
  citations: SuppliedCitations,
  typeRepresentation: string,
  declaration: string
): ClaimScope {
  let table: ExpressionTable | null = null;
  try {
    table = expressionTable(typeRepresentation);
  } catch {
    // Positions can still be used: the audit checks them against the theorem.
  }
  const { binders, conclusions } = table ? telescope(table) : { binders: [], conclusions: [] };
  const nameOf = (position: number) => binders[position - 1]?.name ?? 'number ' + position;
  const listed = binders.map((_, at) => nameOf(at + 1)).join(', ');
  const positions = citations.premises.map((item) =>
    named(item).map((name) => {
      if (typeof name === 'number') return name;
      const found = binders.flatMap((binder, at) => (binder.name === name.replace(/[«»]/gu, '') ? [at + 1] : []));
      if (found.length === 1) return found[0]!;
      throw new SuppliedCitationsError(
        'names the premise ' +
          shown(name) +
          ', which ' +
          (found.length ? 'names more than one parameter of ' : 'is not a parameter of ') +
          shown(declaration) +
          (listed ? ' (its parameters: ' + sanitizeTerminalText(listed, { maxLength: 600 }) + ')' : '') +
          '. Use the name in the theorem’s statement, or its position there, counted from 1'
      );
    })
  );
  const scope = scopeOf(citations, (at) => positions[at]!);
  if (!scope.success)
    throw new SuppliedCitationsError(
      scope.error.issues.some(({ message }) => message === 'verify_scope')
        ? 'names one premise of ' + shown(declaration) + ' twice'
        : 'does not have the form it needs: ' + schemaCause(scope.error)
    );
  // The review repeats all of it beside its own notes, within one answer.
  if (Buffer.byteLength(JSON.stringify(scope.data)) > maxScopeBytes) throw tooLong();
  if (!table) return scope.data;
  const read = table;
  const cited = positions.flat().flatMap((position) => binders[position - 1]?.type ?? []);
  if (givenAtOnce(read, binders, conclusions, cited))
    throw new SuppliedCitationsError(
      'cites a premise that is the claim of ' +
        shown(declaration) +
        ' itself, or gives it at once, so nothing would be proved. A cited theorem may support the proof, never be the claim'
    );
  // The witness takes a citation's premises on their own, so each parameter one mentions belongs to its entry.
  const work = new Work();
  for (const group of positions)
    for (const position of group) {
      const binder = binders[position - 1];
      if (!binder) continue;
      const missing = mentioned(read, binder.type, work).filter((used) => !group.includes(used));
      if (missing.length)
        throw new SuppliedCitationsError(
          'cites ' +
            shown(nameOf(position)) +
            ', which is about ' +
            shown(missing.map(nameOf).join(', ')) +
            ', a parameter of ' +
            shown(declaration) +
            ' that its entry does not name. State the premise for every value (∀ …), as its source does, or, when the source supplies that value too, name both in the entry: "premise": ' +
            shown(JSON.stringify([...missing, position].sort((a, b) => a - b).map((at) => binders[at - 1]!.name ?? at)))
        );
    }
  return scope.data;
}

/**
 * The citations file of a published check, from its scope: positions stand in for the names, which are not kept. Only
 * ASCII, so it can be pasted into a shell whatever the citations say.
 */
export function citationsFile(scope: ClaimScope): string {
  return JSON.stringify({
    checked: scope.checked,
    premises: scope.hypotheses.map(({ binders, ...citation }) => ({ premise: binders, ...citation })),
  }).replace(/[^\x20-\x7e]/gu, (char) =>
    char
      .split('')
      .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
      .join('')
  );
}
